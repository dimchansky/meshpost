import { DurableObject } from 'cloudflare:workers'

const encoder = new TextEncoder()
const roomNamePattern = /^[a-zA-Z0-9_-]{1,64}$/
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const boxPattern = /^[A-Za-z0-9_-]+$/
const maxFrameChars = 128 * 1024
const maxBoxChars = 96 * 1024
const maxSdpChars = 64 * 1024
const maxMembersPerRoom = 64
const maxAttemptNumber = 0x7fffffff
const rateLimitBurst = 400
const rateLimitPerSec = 10
const unjoinedGraceMs = 10_000

function parseAllowedOrigins(raw) {
  if (typeof raw !== 'string') return []
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function jsonResponse(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  })
}

async function sha256Bytes(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return new Uint8Array(digest)
}

async function constantTimeEqual(a, b) {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)])
  return crypto.subtle.timingSafeEqual(hashA, hashB)
}

function isValidBox(box) {
  return (
    typeof box === 'string' &&
    box.length >= 38 &&
    box.length <= maxBoxChars &&
    box.length % 4 !== 1 &&
    boxPattern.test(box)
  )
}

function isValidSignal(signal) {
  if (!signal || typeof signal !== 'object') return false
  if (signal.kind === 'need') {
    return (
      signal.previous === null ||
      (typeof signal.previous === 'number' &&
        Number.isSafeInteger(signal.previous) &&
        signal.previous > 0 &&
        signal.previous <= maxAttemptNumber)
    )
  }
  if (signal.kind === 'ice') {
    return (
      typeof signal.attempt === 'number' &&
      Number.isSafeInteger(signal.attempt) &&
      signal.attempt > 0 &&
      signal.attempt <= maxAttemptNumber &&
      Array.isArray(signal.candidates) &&
      signal.candidates.length > 0 &&
      signal.candidates.length <= 32 &&
      signal.candidates.every(
        (c) =>
          c &&
          typeof c === 'object' &&
          typeof c.candidate === 'string' &&
          c.candidate.length <= 1024
      )
    )
  }
  return (
    (signal.kind === 'offer' || signal.kind === 'answer') &&
    typeof signal.attempt === 'number' &&
    Number.isSafeInteger(signal.attempt) &&
    signal.attempt > 0 &&
    signal.attempt <= maxAttemptNumber &&
    typeof signal.sdp === 'string' &&
    signal.sdp.length <= maxSdpChars
  )
}

/**
 * Per-room WebSocket signaling coordinator using Cloudflare Durable Objects WebSocket Hibernation.
 * - One Durable Object instance per hashed `room` key (`env.SIGNALING_ROOM.getByName(room)`).
 * - Zero billable DO duration while idle: keepalive pings (`{"type":"ping"}`) are answered at the edge
 *   via `setWebSocketAutoResponse` without waking the Durable Object.
 * - Full hibernation recovery via `serializeAttachment` / `deserializeAttachment`.
 */
export class SignalingRoom extends DurableObject {
  #buckets = new WeakMap()

  constructor(ctx, env) {
    super(ctx, env)
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}')
    )
  }

  #consumeToken(ws) {
    const now = Date.now()
    const bucket = this.#buckets.get(ws)
    if (!bucket) {
      this.#buckets.set(ws, { tokens: rateLimitBurst - 1, lastMs: now })
      return true
    }
    const elapsedSec = Math.max(0, now - bucket.lastMs) / 1000
    const refilled = Math.min(rateLimitBurst, bucket.tokens + elapsedSec * rateLimitPerSec)
    bucket.lastMs = now
    if (refilled < 1) {
      bucket.tokens = refilled
      return false
    }
    bucket.tokens = refilled - 1
    return true
  }

  async fetch(request) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return jsonResponse({ error: 'Expected Upgrade: websocket' }, 426)
    }
    const url = new URL(request.url)
    const room = url.searchParams.get('room') ?? ''
    if (!roomNamePattern.test(room)) {
      return jsonResponse({ error: 'Invalid or missing room parameter' }, 400)
    }
    const now = Date.now()
    if (this.ctx.getWebSockets().length >= maxMembersPerRoom) {
      for (const s of this.ctx.getWebSockets()) {
        const att = s.deserializeAttachment()
        const createdAt = typeof att?.at === 'number' ? att.at : 0
        if ((!att || att.id === null) && now - createdAt > unjoinedGraceMs) {
          this.#cleanupSocket(s, 1008, 'Join timeout')
        }
      }
      if (this.ctx.getWebSockets().length >= maxMembersPerRoom) {
        return jsonResponse({ error: 'Room full' }, 503)
      }
    }

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    server.serializeAttachment({ room, id: null, at: now })
    this.ctx.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  #broadcastRoster(excludeWs = null) {
    const sockets = this.ctx.getWebSockets()
    const peers = []
    const joinedSockets = []
    for (const s of sockets) {
      if (s === excludeWs) continue
      const att = s.deserializeAttachment()
      if (att && typeof att.id === 'string') {
        peers.push(att.id)
        joinedSockets.push(s)
      }
    }
    const payload = JSON.stringify({ type: 'roster', peers })
    for (const s of joinedSockets) {
      try {
        s.send(payload)
      } catch {
        // Ignore send errors on closing sockets.
      }
    }
  }

  #cleanupSocket(ws, code = 1000, reason = 'closed') {
    this.#buckets.delete(ws)
    const att = ws.deserializeAttachment()
    const hadId = Boolean(att && typeof att.id === 'string')
    try {
      ws.serializeAttachment({ room: att?.room ?? '', id: null, at: 0 })
    } catch {
      // Ignore attachment errors on already-closed sockets.
    }
    try {
      ws.close(code, reason)
    } catch {
      // Ignore close errors.
    }
    if (hadId) this.#broadcastRoster(ws)
  }

  async webSocketMessage(ws, message) {
    if (!this.#consumeToken(ws)) {
      this.#cleanupSocket(ws, 1008, 'Rate limit exceeded')
      return
    }
    if (typeof message !== 'string' || message.length > maxFrameChars) {
      this.#cleanupSocket(ws, 1009, 'Message too large')
      return
    }
    const att = ws.deserializeAttachment()
    if (!att || typeof att.room !== 'string') {
      this.#cleanupSocket(ws, 1008, 'Invalid session')
      return
    }

    let msg
    try {
      msg = JSON.parse(message)
    } catch {
      this.#cleanupSocket(ws, 1008, 'Invalid JSON')
      return
    }
    if (!msg || typeof msg !== 'object') {
      this.#cleanupSocket(ws, 1008, 'Invalid frame')
      return
    }

    if (msg.type === 'ping') {
      try {
        ws.send('{"type":"pong"}')
      } catch {
        // Ignore send errors.
      }
      return
    }

    if (msg.type === 'leave') {
      this.#cleanupSocket(ws, 1000, 'leave')
      return
    }

    if (att.id === null && msg.type !== 'join') {
      this.#cleanupSocket(ws, 1008, 'Join required')
      return
    }

    if (msg.type === 'join') {
      if (
        att.id !== null ||
        msg.room !== att.room ||
        typeof msg.id !== 'string' ||
        !uuidPattern.test(msg.id)
      ) {
        this.#cleanupSocket(ws, 1008, 'Invalid join')
        return
      }
      let joinedCount = 0
      for (const s of this.ctx.getWebSockets()) {
        if (s === ws) continue
        const other = s.deserializeAttachment()
        if (other && typeof other.id === 'string') {
          joinedCount++
          if (other.id === msg.id || joinedCount >= maxMembersPerRoom) {
            this.#cleanupSocket(ws, 1013, 'Duplicate peer ID or room full')
            return
          }
        }
      }
      ws.serializeAttachment({ room: att.room, id: msg.id, at: att.at ?? Date.now() })
      this.#broadcastRoster()
      return
    }

    if (msg.type === 'signal') {
      if (
        typeof att.id !== 'string' ||
        typeof msg.to !== 'string' ||
        !uuidPattern.test(msg.to) ||
        msg.to === att.id
      ) {
        return
      }
      const validPlain = msg.box === undefined && isValidSignal(msg.signal)
      const validBox = msg.signal === undefined && isValidBox(msg.box)
      if (!validPlain && !validBox) return

      for (const s of this.ctx.getWebSockets()) {
        if (s === ws) continue
        const other = s.deserializeAttachment()
        if (other && other.id === msg.to) {
          try {
            s.send(
              JSON.stringify(
                validBox
                  ? { type: 'signal', from: att.id, box: msg.box }
                  : { type: 'signal', from: att.id, signal: msg.signal }
              )
            )
          } catch {
            // Ignore send errors on closing sockets.
          }
          break
        }
      }
    }
  }

  async webSocketClose(ws) {
    this.#cleanupSocket(ws, 1000, 'closed')
  }

  async webSocketError(ws) {
    this.#cleanupSocket(ws, 1011, 'error')
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET') {
      return jsonResponse({ error: 'Method not allowed' }, 405)
    }

    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS)
    const origin = request.headers.get('Origin') || ''
    if (!origin || !allowedOrigins.includes(origin)) {
      return jsonResponse({ error: 'Origin not allowed' }, 403)
    }

    const url = new URL(request.url)
    if (typeof env.ACCESS_TOKEN === 'string' && env.ACCESS_TOKEN.length > 0) {
      const token = url.searchParams.get('token') ?? ''
      if (!token || !(await constantTimeEqual(token, env.ACCESS_TOKEN))) {
        return jsonResponse({ error: 'Invalid access token' }, 401)
      }
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return jsonResponse({ error: 'Expected Upgrade: websocket' }, 426)
    }

    const room = url.searchParams.get('room') ?? ''
    if (!roomNamePattern.test(room)) {
      return jsonResponse({ error: 'Invalid or missing room parameter' }, 400)
    }

    const stub = env.SIGNALING_ROOM.getByName(room)
    return stub.fetch(request)
  }
}
