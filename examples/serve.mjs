// Local development server for the playground: serves the single-file HTML and relays
// room discovery/SDP over WebSocket (/ws) and SSE + POST (/events, /signal) so any two browsers
// (even different engines or profiles) can find each other. Application data travels P2P over WebRTC.
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'

const file = new URL('../dist/playground.html', import.meta.url)
const nextFile = new URL('../dist/playground-next.html', import.meta.url)
const minimalChatFile = new URL('./minimal-chat.html', import.meta.url)
const distDir = new URL('../dist/', import.meta.url)
// Blank same-origin host page for library e2e tests (no app, no media elements, nothing clickable).
// The body fills the viewport so a user-activation click on `body` (autoplay) has a target.
const harnessHtml =
  '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
  '<title>meshpost test harness</title>\n' +
  '<style>html,body{margin:0;height:100%}</style>\n</head>\n<body></body>\n</html>\n'
const distModulePattern = /^\/dist\/([a-z0-9-]+\.js)$/
const roomName = /^[a-zA-Z0-9_-]{1,64}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const boxPattern = /^[A-Za-z0-9_-]+$/
const maxBodyBytes = 128 * 1024
const maxBoxChars = 96 * 1024
const maxSdpChars = 64 * 1024
const maxAttemptNumber = 0x7fffffff
const maxRooms = 256
const maxMembersPerRoom = 64

function isValidBox(box) {
  return (
    typeof box === 'string' &&
    box.length >= 38 &&
    box.length <= maxBoxChars &&
    box.length % 4 !== 1 &&
    boxPattern.test(box)
  )
}

function isValidAttempt(value) {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= maxAttemptNumber
  )
}

function isValidSignal(signal) {
  if (!signal || typeof signal !== 'object') return false
  if (signal.kind === 'need') {
    return signal.previous === null || isValidAttempt(signal.previous)
  }
  if (signal.kind === 'ice') {
    return (
      isValidAttempt(signal.attempt) &&
      Array.isArray(signal.candidates) &&
      signal.candidates.length > 0 &&
      signal.candidates.length <= 32 &&
      signal.candidates.every(
        (c) =>
          c &&
          typeof c === 'object' &&
          typeof c.candidate === 'string' &&
          c.candidate.length <= 1024 &&
          (c.sdpMid === undefined ||
            c.sdpMid === null ||
            (typeof c.sdpMid === 'string' && c.sdpMid.length <= 64)) &&
          (c.sdpMLineIndex === undefined ||
            c.sdpMLineIndex === null ||
            (typeof c.sdpMLineIndex === 'number' &&
              Number.isSafeInteger(c.sdpMLineIndex) &&
              c.sdpMLineIndex >= 0 &&
              c.sdpMLineIndex <= 65535))
      )
    )
  }
  return (
    (signal.kind === 'offer' || signal.kind === 'answer') &&
    isValidAttempt(signal.attempt) &&
    typeof signal.sdp === 'string' &&
    signal.sdp.length > 0 &&
    signal.sdp.length <= maxSdpChars
  )
}

/** @type {Map<string, Map<string, import('node:http').ServerResponse>>} */
const rooms = new Map()

function sendEvent(res, event, data) {
  if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function broadcastRoster(room) {
  const members = rooms.get(room)
  if (!members) return
  const ids = [...members.keys()]
  for (const res of members.values()) sendEvent(res, 'roster', ids)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBodyBytes) {
        reject(new Error('Body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

const server = createServer(async (req, res) => {
  let url
  try {
    url = new URL(req.url ?? '/', 'http://localhost')
  } catch {
    res.writeHead(400).end('Bad request')
    return
  }

  const appFile =
    url.pathname === '/'
      ? file
      : url.pathname === '/next' || url.pathname === '/next/'
        ? nextFile
        : null
  if (appFile && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const bytes = await readFile(appFile)
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(req.method === 'HEAD' ? undefined : bytes)
    } catch {
      res
        .writeHead(500)
        .end(
          appFile === nextFile
            ? 'Run npm run build:playground-next first.'
            : 'Run npm run demo first.'
        )
    }
    return
  }

  if (url.pathname === '/harness.html' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    })
    res.end(req.method === 'HEAD' ? undefined : harnessHtml)
    return
  }

  if (url.pathname === '/minimal-chat.html' && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const bytes = await readFile(minimalChatFile)
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(req.method === 'HEAD' ? undefined : bytes)
    } catch {
      res.writeHead(404).end('Not found')
    }
    return
  }

  const distMatch = distModulePattern.exec(url.pathname)
  if (distMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const bytes = await readFile(new URL(distMatch[1], distDir))
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      })
      res.end(req.method === 'HEAD' ? undefined : bytes)
    } catch {
      res.writeHead(404).end('Not found')
    }
    return
  }

  if (url.pathname === '/events' && req.method === 'GET') {
    const room = url.searchParams.get('room') ?? ''
    const id = url.searchParams.get('id') ?? ''
    if (!roomName.test(room) || !uuid.test(id)) {
      res.writeHead(400).end('Invalid room or id')
      return
    }
    let members = rooms.get(room)
    if (!members) {
      if (rooms.size >= maxRooms) {
        res.writeHead(503).end('Too many rooms')
        return
      }
      members = new Map()
      rooms.set(room, members)
    }
    if (members.has(id)) {
      res.writeHead(409).end('Peer ID already connected')
      return
    }
    if (members.size >= maxMembersPerRoom) {
      res.writeHead(503).end('Room full')
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    res.flushHeaders()
    members.set(id, res)
    broadcastRoster(room)

    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n')
    }, 20_000)

    req.on('close', () => {
      clearInterval(keepalive)
      const current = rooms.get(room)
      if (current?.get(id) === res) {
        current.delete(id)
        if (current.size === 0) rooms.delete(room)
        else broadcastRoster(room)
      }
    })
    return
  }

  if (url.pathname === '/signal' && req.method === 'POST') {
    try {
      const body = await readJson(req)
      if (
        !body ||
        typeof body.room !== 'string' ||
        typeof body.from !== 'string' ||
        typeof body.to !== 'string' ||
        !roomName.test(body.room) ||
        !uuid.test(body.from) ||
        !uuid.test(body.to) ||
        !isValidSignal(body.signal)
      ) {
        res.writeHead(400).end()
        return
      }
      const members = rooms.get(body.room)
      if (!members?.has(body.from)) {
        res.writeHead(403).end()
        return
      }
      const target = members.get(body.to)
      if (!target) {
        res.writeHead(404).end()
        return
      }
      sendEvent(target, 'signal', { from: body.from, signal: body.signal })
      res.writeHead(204).end()
    } catch {
      res.writeHead(400).end()
    }
    return
  }

  res.writeHead(404).end()
})

// Minimal zero-dependency RFC 6455 WebSocket signaling endpoint (/ws).
const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** @type {Map<string, Map<string, (msg: unknown) => void>>} */
const wsRooms = new Map()

function wsFrame(opcode, payload) {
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

function broadcastWsRoster(room) {
  const members = wsRooms.get(room)
  if (!members) return
  const peers = [...members.keys()]
  for (const send of members.values()) send({ type: 'roster', peers })
}

server.on('upgrade', (req, socket, head) => {
  let url
  try {
    url = new URL(req.url ?? '/', 'http://localhost')
  } catch {
    socket.destroy()
    return
  }
  const key = req.headers['sec-websocket-key']
  if (url.pathname !== '/ws' || typeof key !== 'string' || !key) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const accept = createHash('sha1')
    .update(key + wsGuid)
    .digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  )
  if (head.length > 0) socket.unshift(head)

  let joinedRoom = null
  let joinedId = null
  let closing = false
  let buf = Buffer.alloc(0)
  const sendJson = (msg) => {
    if (!socket.destroyed) socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(msg), 'utf8')))
  }
  const cleanup = () => {
    if (!joinedRoom || !joinedId) return
    const members = wsRooms.get(joinedRoom)
    if (members?.get(joinedId) === sendJson) {
      members.delete(joinedId)
      if (members.size === 0) wsRooms.delete(joinedRoom)
      else broadcastWsRoster(joinedRoom)
    }
    joinedRoom = null
    joinedId = null
  }
  const closeWs = (code = 1000) => {
    if (closing) return
    closing = true
    cleanup()
    if (!socket.destroyed) {
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(code, 0)
      socket.end(wsFrame(0x8, payload))
    }
  }

  socket.on('data', (chunk) => {
    if (closing) return
    if (buf.length + chunk.length > maxBodyBytes + 14) {
      closeWs(1009)
      return
    }
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const b0 = buf[0]
      const b1 = buf[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      if (!masked || !fin) {
        closeWs(1002)
        return
      }
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        const big = buf.readBigUInt64BE(2)
        if (big > BigInt(maxBodyBytes)) {
          closeWs(1009)
          return
        }
        len = Number(big)
        offset = 10
      }
      if (len > maxBodyBytes) {
        closeWs(1009)
        return
      }
      if (buf.length < offset + 4 + len) return
      const mask = buf.subarray(offset, offset + 4)
      const payload = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) payload[i] = buf[offset + 4 + i] ^ mask[i & 3]
      const nextStart = offset + 4 + len
      buf = nextStart === buf.length ? Buffer.alloc(0) : buf.subarray(nextStart)

      if (opcode === 0x8) {
        closeWs(1000)
        return
      }
      if (opcode === 0x9) {
        if (len > 125) {
          closeWs(1002)
          return
        }
        if (!socket.destroyed) socket.write(wsFrame(0xa, payload))
        continue
      }
      if (opcode === 0xa) continue
      if (opcode !== 0x1) continue

      let msg
      try {
        msg = JSON.parse(payload.toString('utf8'))
      } catch {
        continue
      }
      if (!msg || typeof msg !== 'object') continue

      if (msg.type === 'ping') {
        sendJson({ type: 'pong' })
      } else if (msg.type === 'leave') {
        closeWs(1000)
        return
      } else if (
        msg.type === 'join' &&
        typeof msg.room === 'string' &&
        roomName.test(msg.room) &&
        typeof msg.id === 'string' &&
        uuid.test(msg.id)
      ) {
        cleanup()
        let members = wsRooms.get(msg.room)
        if (!members) {
          if (wsRooms.size >= maxRooms) {
            closeWs(1013)
            return
          }
          members = new Map()
          wsRooms.set(msg.room, members)
        }
        if (members.has(msg.id) || members.size >= maxMembersPerRoom) {
          closeWs(1013)
          return
        }
        joinedRoom = msg.room
        joinedId = msg.id
        members.set(msg.id, sendJson)
        broadcastWsRoster(msg.room)
      } else if (
        msg.type === 'signal' &&
        joinedRoom &&
        joinedId &&
        typeof msg.to === 'string' &&
        uuid.test(msg.to)
      ) {
        const target = wsRooms.get(joinedRoom)?.get(msg.to)
        if (!target) continue
        if (msg.box === undefined && isValidSignal(msg.signal)) {
          target({ type: 'signal', from: joinedId, signal: msg.signal })
        } else if (msg.signal === undefined && isValidBox(msg.box)) {
          target({ type: 'signal', from: joinedId, box: msg.box })
        }
      }
    }
  })

  socket.on('close', cleanup)
  socket.on('error', cleanup)
})

const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.PORT ?? 4173)
server.listen(port, host, () => {
  const addr = server.address()
  const printableHost = host === '0.0.0.0' ? '127.0.0.1' : host
  console.log(`Meshpost playground: http://${printableHost}:${addr.port}`)
})
