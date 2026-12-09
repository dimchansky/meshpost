// Node-level fixtures for signaling adapter unit tests: an in-memory relay speaking the
// examples/ws-worker protocol, a hanging TCP server, a recording WebSocket constructor, a scripted
// fake Discovery, and small polling helpers. The real MQTT broker and Nostr relay used by the
// browser e2e suite are re-exported so unit tests run against the same servers.
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'

export { startMqttBroker } from '../../helpers/mqtt-broker.mjs'
export { startNostrRelay } from '../../helpers/nostr-relay.mjs'

const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll `fn` until it returns a truthy value; throws with `message` after `timeout` ms. */
export async function waitFor(fn, { timeout = 5_000, interval = 10, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`)
    await sleep(interval)
  }
}

/**
 * Scripted fake `Discovery` that records every callback. Methods are closures (no `this`) so
 * adapters may spread or copy the object.
 */
export function createPeer({ appId = 'unit-app', room = 'unit-room', self, password } = {}) {
  const rosters = []
  const received = []
  const statuses = []
  const errors = []
  const discovery = {
    appId,
    room,
    self: self ?? randomUUID(),
    ...(password !== undefined ? { password } : {}),
    roster(ids) {
      rosters.push([...ids])
    },
    receive(from, signal) {
      received.push({ from, signal })
    },
    status(state, reason) {
      statuses.push({ state, reason })
    },
    error(code, message) {
      errors.push({ code, message })
    }
  }
  return {
    discovery,
    id: discovery.self,
    rosters,
    received,
    statuses,
    errors,
    get roster() {
      return rosters.length ? rosters[rosters.length - 1] : []
    },
    get state() {
      return statuses.length ? statuses[statuses.length - 1].state : undefined
    },
    errorsOf(code) {
      return errors.filter((e) => e.code === code)
    },
    receivedFrom(from, kind) {
      return received.filter((r) => r.from === from && (!kind || r.signal.kind === kind))
    }
  }
}

/**
 * Node's built-in (undici) `WebSocket` never dispatches `close` for a connection that fails before
 * `open` (refused port, non-101 response, or `close()` while CONNECTING), and `close()` on such a
 * socket re-dispatches `error` synchronously. Browsers always follow a failed handshake with
 * `close` (code 1006) and never re-enter `onerror` from `close()`. This subclass restores the
 * browser semantics the e2e suite runs under, so failure paths can be unit-tested in Node.
 * Limitation: undici still re-enters `onerror` synchronously from `close()` while CONNECTING (the
 * adapters must tolerate that anyway, see the native-WebSocket test), and the synthetic close is
 * delivered to `onclose` only (the adapters do not use addEventListener('close')).
 */
export class BrowserLikeWebSocket extends globalThis.WebSocket {
  #opened = false
  #closeFired = false
  #closeCalled = false
  constructor(url, protocols) {
    super(url, protocols)
    this.addEventListener('open', () => {
      this.#opened = true
    })
    this.addEventListener('close', () => {
      this.#closeFired = true
    })
    this.addEventListener('error', () => {
      if (!this.#opened) this.#syntheticClose()
    })
  }
  #syntheticClose() {
    setTimeout(() => {
      if (this.#closeFired) return
      this.#closeFired = true
      this.onclose?.({ type: 'close', code: 1006, reason: '', wasClean: false })
    }, 0)
  }
  close(code, reason) {
    if (this.#opened) return code === undefined ? super.close() : super.close(code, reason)
    if (this.#closeCalled) return
    this.#closeCalled = true
    try {
      super.close()
    } catch {
      // Ignore: emulating a browser abort of a CONNECTING socket.
    }
    this.#syntheticClose()
  }
}

/** A `WebSocket` subclass that records every constructed socket and every outgoing frame. */
export function recordingWebSocket(Base = BrowserLikeWebSocket) {
  const sockets = []
  const sent = []
  class RecordingWebSocket extends Base {
    constructor(url, protocols) {
      super(url, protocols)
      this.recordedUrl = String(url)
      sockets.push(this)
    }
    send(data) {
      sent.push({ socket: this, url: this.recordedUrl, data })
      return super.send(data)
    }
    /** Send raw bytes bypassing the recorder (used to replay captured frames). */
    sendRaw(data) {
      return super.send(data)
    }
  }
  return { WebSocket: RecordingWebSocket, sockets, sent }
}

function acceptKey(key) {
  return createHash('sha1')
    .update(key + wsGuid)
    .digest('base64')
}

function encodeFrame(opcode, payload) {
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function encodeClose(code, reason = '') {
  const r = Buffer.from(reason, 'utf8')
  const body = Buffer.alloc(2 + r.length)
  body.writeUInt16BE(code, 0)
  r.copy(body, 2)
  return encodeFrame(0x8, body)
}

/** Parse masked client frames; returns the unconsumed remainder. */
function parseClientFrames(buf, onFrame) {
  let offset = 0
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f
    const masked = (buf[offset + 1] & 0x80) !== 0
    let len = buf[offset + 1] & 0x7f
    let pos = offset + 2
    if (len === 126) {
      if (pos + 2 > buf.length) break
      len = buf.readUInt16BE(pos)
      pos += 2
    } else if (len === 127) {
      if (pos + 8 > buf.length) break
      len = Number(buf.readBigUInt64BE(pos))
      pos += 8
    }
    const maskLen = masked ? 4 : 0
    if (pos + maskLen + len > buf.length) break
    const payload = Buffer.from(buf.subarray(pos + maskLen, pos + maskLen + len))
    if (masked) {
      const mask = buf.subarray(pos, pos + 4)
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
    }
    onFrame(opcode, payload)
    offset = pos + maskLen + len
  }
  return buf.subarray(offset)
}

/**
 * In-memory relay implementing the examples/ws-worker protocol (`?room=` query, `join`, `leave`,
 * `ping`/`pong`, roster broadcast, `signal` forwarding of either `signal` or `box`).
 */
export async function startWsRelay() {
  const sockets = new Set()
  const rooms = new Map() // roomKey -> Map(peerId -> client)
  const frames = [] // every parsed JSON frame received: { room, id, msg }
  const forwarded = [] // every frame the relay forwarded to a peer: { to, msg }
  const queryRooms = []
  let upgrades = 0
  let respondToPing = true
  let rejectUpgrades = false
  let forwardVerbatim = false

  const broadcastRoster = (roomKey) => {
    const members = rooms.get(roomKey)
    if (!members) return
    const peers = [...members.keys()]
    for (const client of members.values()) client.sendJson({ type: 'roster', peers })
  }

  const server = createServer((_req, res) => res.writeHead(404).end())
  server.on('upgrade', (req, socket) => {
    upgrades++
    if (rejectUpgrades) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const queryRoom = new URL(req.url, 'http://relay.local').searchParams.get('room') ?? ''
    queryRooms.push(queryRoom)
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
    )
    const client = {
      socket,
      id: null,
      sendJson(msg) {
        if (!socket.destroyed) socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(msg))))
      },
      closeWith(code, reason) {
        if (!socket.destroyed) {
          socket.write(encodeClose(code, reason))
          socket.end()
        }
      }
    }
    sockets.add(client)
    const leaveRoom = () => {
      if (client.id === null) return
      const members = rooms.get(queryRoom)
      if (members?.get(client.id) === client) {
        members.delete(client.id)
        if (members.size === 0) rooms.delete(queryRoom)
        else broadcastRoster(queryRoom)
      }
      client.id = null
    }
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = parseClientFrames(Buffer.concat([buf, chunk]), (opcode, payload) => {
        if (opcode === 0x8) {
          leaveRoom()
          if (!socket.destroyed) {
            socket.write(encodeFrame(0x8, payload.subarray(0, 2)))
            socket.end()
          }
          return
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeFrame(0xa, payload))
          return
        }
        if (opcode !== 0x1) return
        let msg
        try {
          msg = JSON.parse(payload.toString('utf8'))
        } catch {
          client.closeWith(1008, 'Invalid JSON')
          return
        }
        frames.push({ room: queryRoom, id: client.id, msg })
        if (msg.type === 'ping') {
          if (respondToPing) client.sendJson({ type: 'pong' })
        } else if (msg.type === 'leave') {
          leaveRoom()
          client.closeWith(1000, 'leave')
        } else if (msg.type === 'join') {
          if (client.id !== null || msg.room !== queryRoom || !uuidPattern.test(msg.id)) {
            client.closeWith(1008, 'Invalid join')
            return
          }
          let members = rooms.get(queryRoom)
          if (!members) rooms.set(queryRoom, (members = new Map()))
          if (members.has(msg.id)) {
            client.closeWith(1013, 'Duplicate peer ID or room full')
            return
          }
          client.id = msg.id
          members.set(msg.id, client)
          broadcastRoster(queryRoom)
        } else if (msg.type === 'signal' && client.id !== null) {
          const target = rooms.get(queryRoom)?.get(msg.to)
          if (!target || target === client) return
          const { type: _type, to: _to, ...rest } = msg
          const out = forwardVerbatim
            ? { type: 'signal', from: client.id, ...rest }
            : msg.box !== undefined
              ? { type: 'signal', from: client.id, box: msg.box }
              : { type: 'signal', from: client.id, signal: msg.signal }
          forwarded.push({ to: msg.to, msg: out })
          target.sendJson(out)
        }
      })
    })
    const cleanup = () => {
      sockets.delete(client)
      leaveRoom()
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `ws://127.0.0.1:${port}/ws`,
    port,
    frames,
    forwarded,
    queryRooms,
    rooms,
    get upgrades() {
      return upgrades
    },
    get openSockets() {
      return sockets.size
    },
    setRespondToPing(value) {
      respondToPing = value
    },
    setRejectUpgrades(value) {
      rejectUpgrades = value
    },
    /** Forward every field of a `signal` frame (the worker would strip/validate them). */
    setForwardVerbatim(value) {
      forwardVerbatim = value
    },
    /** Close every client socket with a WebSocket close frame (code + untrusted reason text). */
    dropAll(code = 4001, reason = 'untrusted-server-text') {
      for (const client of [...sockets]) client.closeWith(code, reason)
    },
    async close() {
      for (const client of sockets) client.socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** TCP server that accepts connections but never answers the HTTP upgrade (handshake hang). */
export async function startHangingServer() {
  const sockets = new Set()
  let connections = 0
  const server = createTcpServer((socket) => {
    connections++
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `ws://127.0.0.1:${port}/hang`,
    get connections() {
      return connections
    },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** A `ws://` URL on a local port that refuses connections. */
export async function refusedUrl(path = '/dead') {
  const server = createTcpServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return `ws://127.0.0.1:${port}${path}`
}

/** Parse an MQTT PUBLISH packet (QoS 0) into `{ topic, payload }`; returns null for other packets. */
export function parseMqttPublish(data) {
  const buf = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)
  if (buf.length < 2 || buf[0] >> 4 !== 3) return null
  let pos = 1
  let mult = 1
  let rem = 0
  for (;;) {
    const b = buf[pos++]
    rem += (b & 0x7f) * mult
    if ((b & 0x80) === 0) break
    mult *= 128
  }
  const tLen = buf.readUInt16BE(pos)
  const topic = buf.subarray(pos + 2, pos + 2 + tLen).toString('utf8')
  return { topic, payload: buf.subarray(pos + 2 + tLen, pos + rem) }
}

/** Run `fn` with `Date.now()` shifted by `offsetMs` (restored synchronously afterwards). */
export function withClockOffset(offsetMs, fn) {
  const realNow = Date.now
  Date.now = () => realNow() + offsetMs
  try {
    return fn()
  } finally {
    Date.now = realNow
  }
}

/** Swap `globalThis.BroadcastChannel` for the duration of `fn` (async-safe). */
export async function withBroadcastChannel(Ctor, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'BroadcastChannel')
  const prev = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = Ctor
  try {
    return await fn()
  } finally {
    if (had) globalThis.BroadcastChannel = prev
    else delete globalThis.BroadcastChannel
  }
}
