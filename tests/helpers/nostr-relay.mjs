// Minimal zero-dependency NIP-01 WebSocket Nostr relay for offline E2E tests.
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function makeWsFrame(opcode, payload) {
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

function matchesFilter(ev, filter) {
  if (!filter || typeof filter !== 'object') return false
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(ev.kind)) return false
  if (typeof filter.since === 'number' && ev.created_at < filter.since) return false
  if (Array.isArray(filter['#t'])) {
    const wanted = new Set(filter['#t'])
    const evTags = Array.isArray(ev.tags) ? ev.tags : []
    const matched = evTags.some(
      (t) => Array.isArray(t) && t[0] === 't' && typeof t[1] === 'string' && wanted.has(t[1])
    )
    if (!matched) return false
  }
  return true
}

export async function startNostrRelay() {
  const clients = new Set()
  const sockets = new Set()
  const publishedEvents = []

  const server = createServer((_req, res) => res.writeHead(404).end())

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || !key) {
      socket.destroy()
      return
    }
    const accept = createHash('sha1')
      .update(key + wsGuid)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    sockets.add(socket)

    const client = {
      subs: new Map(), // subId -> filters[]
      send(arr) {
        if (!socket.destroyed) {
          socket.write(makeWsFrame(0x1, Buffer.from(JSON.stringify(arr), 'utf8')))
        }
      }
    }
    clients.add(client)

    let buf = Buffer.alloc(0)
    const cleanup = () => {
      clients.delete(client)
      sockets.delete(socket)
    }

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          off = 10
        }
        if (buf.length < off + 4 + len) return
        const mask = buf.subarray(off, off + 4)
        const payload = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i & 3]
        buf = buf.subarray(off + 4 + len)

        if (opcode === 0x8) {
          cleanup()
          socket.end()
          return
        }
        if (opcode !== 0x1) continue

        let msg
        try {
          msg = JSON.parse(payload.toString('utf8'))
        } catch {
          continue
        }
        if (!Array.isArray(msg) || typeof msg[0] !== 'string') continue

        const type = msg[0]
        if (type === 'REQ' && typeof msg[1] === 'string') {
          client.subs.set(msg[1], msg.slice(2))
          client.send(['EOSE', msg[1]])
        } else if (type === 'CLOSE' && typeof msg[1] === 'string') {
          client.subs.delete(msg[1])
        } else if (type === 'EVENT' && msg[1] && typeof msg[1] === 'object') {
          const ev = msg[1]
          const commitment = JSON.stringify([
            0,
            ev.pubkey,
            ev.created_at,
            ev.kind,
            ev.tags,
            ev.content
          ])
          const expectedId = createHash('sha256').update(commitment, 'utf8').digest('hex')
          if (ev.id !== expectedId) {
            client.send(['OK', ev.id ?? '', false, 'invalid: event id mismatch'])
            continue
          }
          publishedEvents.push(ev)
          client.send(['OK', ev.id, true, ''])
          for (const target of clients) {
            for (const [subId, filters] of target.subs) {
              if (filters.some((f) => matchesFilter(ev, f))) {
                target.send(['EVENT', subId, ev])
              }
            }
          }
        }
      }
    })

    socket.on('close', cleanup)
    socket.on('error', cleanup)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  return {
    url: `ws://127.0.0.1:${port}`,
    publishedEvents,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
