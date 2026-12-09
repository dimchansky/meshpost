// Minimal zero-dependency MQTT 3.1.1 over WebSocket (RFC 6455) broker for deterministic tests.
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeWsFrame(opcode, payload) {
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

function parseWsFrames(buf, onFrame) {
  let offset = 0
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset]
    const b1 = buf[offset + 1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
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
    let payload = Buffer.from(buf.subarray(pos + maskLen, pos + maskLen + len))
    if (masked) {
      const mask = buf.subarray(pos, pos + 4)
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
    }
    onFrame(opcode, payload)
    offset = pos + maskLen + len
  }
  return offset === 0 ? buf : buf.subarray(offset)
}

function encodeRemainingLength(length) {
  const bytes = []
  let n = length
  do {
    let digit = n & 0x7f
    n >>>= 7
    if (n > 0) digit |= 0x80
    bytes.push(digit)
  } while (n > 0)
  return Buffer.from(bytes)
}

function buildPublish(topic, payload) {
  const t = Buffer.from(topic, 'utf8')
  const tLen = Buffer.alloc(2)
  tLen.writeUInt16BE(t.length, 0)
  const body = Buffer.concat([tLen, t, payload])
  return Buffer.concat([Buffer.from([0x30]), encodeRemainingLength(body.length), body])
}

export async function startMqttBroker(options = {}) {
  const { silent = false } = options
  /** @type {Map<string, Set<import('node:net').Socket>>} */
  const subscriptions = new Map()
  const sockets = new Set()
  const publishedTopics = new Set()

  const server = createServer((_req, res) => {
    res.writeHead(404).end()
  })

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1')
      .update(key + wsGuid)
      .digest('base64')
    const proto = req.headers['sec-websocket-protocol']
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`
    ]
    if (typeof proto === 'string' && proto.split(',').some((p) => p.trim() === 'mqtt')) {
      headers.push('Sec-WebSocket-Protocol: mqtt')
    }
    socket.write(headers.join('\r\n') + '\r\n\r\n')
    sockets.add(socket)

    const clientTopics = new Set()
    let wsBuf = Buffer.alloc(0)
    let mqttBuf = Buffer.alloc(0)

    const handleMqtt = (buf) => {
      let offset = 0
      while (offset + 2 <= buf.length) {
        const type = buf[offset] >>> 4
        let mult = 1
        let rem = 0
        let pos = offset + 1
        let done = false
        while (pos < buf.length) {
          const b = buf[pos++]
          rem += (b & 0x7f) * mult
          if ((b & 0x80) === 0) {
            done = true
            break
          }
          mult *= 128
        }
        if (!done || pos + rem > buf.length) break
        const end = pos + rem
        if (type === 1) {
          // CONNECT -> CONNACK (accepted), unless configured to simulate a hung broker.
          if (!silent) socket.write(encodeWsFrame(2, Buffer.from([0x20, 0x02, 0x00, 0x00])))
        } else if (type === 8 && rem >= 4) {
          // SUBSCRIBE -> parse all topic filters and return one SUBACK QoS byte per filter
          const pid0 = buf[pos]
          const pid1 = buf[pos + 1]
          let cursor = pos + 2
          const codes = []
          while (cursor + 3 <= end) {
            const tLen = buf.readUInt16BE(cursor)
            cursor += 2
            if (cursor + tLen + 1 > end) break
            const topic = buf.subarray(cursor, cursor + tLen).toString('utf8')
            cursor += tLen + 1 // skip requested QoS byte
            clientTopics.add(topic)
            if (!subscriptions.has(topic)) subscriptions.set(topic, new Set())
            subscriptions.get(topic).add(socket)
            codes.push(0x00)
          }
          const suback = Buffer.from([0x90, 2 + codes.length, pid0, pid1, ...codes])
          socket.write(encodeWsFrame(2, suback))
        } else if (type === 3 && rem >= 2) {
          // PUBLISH (QoS 0) -> fan out to all subscribers of topic
          const tLen = buf.readUInt16BE(pos)
          const topic = buf.subarray(pos + 2, pos + 2 + tLen).toString('utf8')
          publishedTopics.add(topic)
          const payload = buf.subarray(pos + 2 + tLen, end)
          const frame = encodeWsFrame(2, buildPublish(topic, payload))
          for (const sub of subscriptions.get(topic) ?? []) {
            if (!sub.destroyed) sub.write(frame)
          }
        } else if (type === 12) {
          // PINGREQ -> PINGRESP
          socket.write(encodeWsFrame(2, Buffer.from([0xd0, 0x00])))
        } else if (type === 14) {
          // DISCONNECT
          socket.end()
        }
        offset = end
      }
      return offset === 0 ? buf : buf.subarray(offset)
    }

    socket.on('data', (chunk) => {
      wsBuf = Buffer.concat([wsBuf, chunk])
      wsBuf = parseWsFrames(wsBuf, (opcode, payload) => {
        if (opcode === 8) socket.end()
        else if (opcode === 9) socket.write(encodeWsFrame(10, payload))
        else if (opcode === 2 || opcode === 1) {
          mqttBuf = handleMqtt(Buffer.concat([mqttBuf, payload]))
        }
      })
    })

    const cleanup = () => {
      sockets.delete(socket)
      for (const topic of clientTopics) {
        const subs = subscriptions.get(topic)
        subs?.delete(socket)
        if (subs?.size === 0) subscriptions.delete(topic)
      }
      clientTopics.clear()
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `ws://127.0.0.1:${port}/mqtt`,
    publishedTopics,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
