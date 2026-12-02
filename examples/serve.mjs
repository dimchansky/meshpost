// Local development server for the playground: serves the single-file HTML and relays
// room discovery/SDP over SSE + POST so any two browsers (even different engines or profiles)
// can find each other. Application data packets still travel peer-to-peer over WebRTC.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'

const file = new URL('../dist/playground.html', import.meta.url)
const roomName = /^[a-zA-Z0-9_-]{1,64}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const maxBodyBytes = 128 * 1024
const maxRooms = 256
const maxMembersPerRoom = 64

function isValidSignal(signal) {
  if (!signal || typeof signal !== 'object') return false
  if (signal.kind === 'need') {
    return (
      signal.previous === null ||
      (typeof signal.previous === 'number' &&
        Number.isSafeInteger(signal.previous) &&
        signal.previous > 0)
    )
  }
  return (
    (signal.kind === 'offer' || signal.kind === 'answer') &&
    typeof signal.attempt === 'number' &&
    Number.isSafeInteger(signal.attempt) &&
    signal.attempt > 0 &&
    typeof signal.sdp === 'string'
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

  if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const bytes = await readFile(file)
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(req.method === 'HEAD' ? undefined : bytes)
    } catch {
      res.writeHead(500).end('Run npm run demo first.')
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

const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.PORT ?? 4173)
server.listen(port, host, () => {
  const addr = server.address()
  const printableHost = host === '0.0.0.0' ? '127.0.0.1' : host
  console.log(`Meshpost playground: http://${printableHost}:${addr.port}`)
})
