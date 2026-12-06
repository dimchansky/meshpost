import { createReplayGuard, maxMidLength, openPayload, sealPayload } from './crypto.js'
import {
  createErrorThrottle,
  createPresenceTracker,
  createRelayPool,
  normalizeWsRelayUrl,
  validatePositiveTimeout,
  type RelayMessage
} from './relay-core.js'
import {
  isUuid,
  namespaceHash,
  type Discovery,
  type Signaling,
  type WebSocketConstructor
} from './signaling.js'

/** Built-in public MQTT-over-WebSocket relay URLs used by default. */
export const defaultMqttRelays: readonly string[] = Object.freeze([
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt'
])

export interface MqttSignalingOptions {
  /** MQTT-over-WebSocket broker URLs to connect to in parallel for redundancy. @default defaultMqttRelays */
  urls?: readonly string[]
  /** Application namespace mixed into the hashed room topic. */
  appId?: string
  /** Optional shared password to encrypt signaling payloads with AES-256-GCM (requires secure context). */
  password?: string
  /**
   * Derive the MQTT room topic cryptographically from `password` so room activity is hidden from outsiders
   * (disables `'decrypt-failed'` detection when a peer enters the wrong password).
   * @default false
   */
  privateTopic?: boolean
  /** Maximum time in milliseconds to wait for CONNECT -> CONNACK -> SUBACK per broker. @default 10000 */
  handshakeTimeoutMs?: number
  /** Optional custom `WebSocket` constructor for headless runtimes or custom transports. */
  WebSocket?: WebSocketConstructor
}

const wsOpen = 1
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const maxMqttBuffer = 128 * 1024
const defaultMqttHandshakeTimeoutMs = 10_000

function encodeRemainingLength(length: number): number[] {
  const bytes: number[] = []
  let n = length
  do {
    let digit = n & 0x7f
    n >>>= 7
    if (n > 0) digit |= 0x80
    bytes.push(digit)
  } while (n > 0)
  return bytes
}

function encodeString(text: string): Uint8Array {
  const body = encoder.encode(text)
  const out = new Uint8Array(2 + body.length)
  out[0] = (body.length >>> 8) & 0xff
  out[1] = body.length & 0xff
  out.set(body, 2)
  return out
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function buildPacket(typeAndFlags: number, ...parts: readonly Uint8Array[]): Uint8Array {
  let bodyLength = 0
  for (const part of parts) bodyLength += part.length
  const rem = encodeRemainingLength(bodyLength)
  const out = new Uint8Array(1 + rem.length + bodyLength)
  out[0] = typeAndFlags
  out.set(rem, 1)
  let offset = 1 + rem.length
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function buildConnect(clientId: string): Uint8Array {
  return buildPacket(
    0x10,
    encodeString('MQTT'),
    new Uint8Array([0x04, 0x02, 0x00, 60]),
    encodeString(clientId)
  )
}

function buildSubscribe(packetId: number, topics: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([(packetId >>> 8) & 0xff, packetId & 0xff])]
  for (const topic of topics) {
    parts.push(encodeString(topic), new Uint8Array([0x00]))
  }
  return buildPacket(0x82, ...parts)
}

function buildPublish(topic: string, payload: Uint8Array): Uint8Array {
  return buildPacket(0x30, encodeString(topic), payload)
}

const pingReq = new Uint8Array([0xc0, 0x00])
const disconnectPkt = new Uint8Array([0xe0, 0x00])

interface MqttFrameHandlers {
  onConnAck(code: number): void
  onSubAck(codes: Uint8Array): void
  onPingResp(): void
  onPublish(msg: { topic: string; payload: Uint8Array }): void
  onError(): void
}

function parseMqttFrames(buffer: Uint8Array, handlers: MqttFrameHandlers): Uint8Array {
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const header = buffer[offset]!
    let multiplier = 1
    let remLen = 0
    let pos = offset + 1
    let complete = false
    let malformed = false
    while (pos < buffer.length) {
      const digit = buffer[pos++]!
      remLen += (digit & 0x7f) * multiplier
      if ((digit & 0x80) === 0) {
        complete = true
        break
      }
      multiplier *= 128
      if (multiplier > 128 * 128 * 128) {
        malformed = true
        break
      }
    }
    if (malformed) {
      handlers.onError()
      return new Uint8Array(0)
    }
    if (!complete) break
    const end = pos + remLen
    if (end > buffer.length) break

    const type = header >>> 4
    if (type === 2 && remLen >= 2) {
      handlers.onConnAck(buffer[pos + 1]!)
    } else if (type === 9 && remLen >= 2) {
      handlers.onSubAck(buffer.subarray(pos + 2, end))
    } else if (type === 13) {
      handlers.onPingResp()
    } else if (type === 3 && remLen >= 2) {
      const topicLen = (buffer[pos]! << 8) | buffer[pos + 1]!
      let bodyStart = pos + 2 + topicLen
      const qos = (header >>> 1) & 0x03
      if (qos > 0) bodyStart += 2
      if (bodyStart <= end) {
        const topic = decoder.decode(buffer.subarray(pos + 2, pos + 2 + topicLen))
        handlers.onPublish({ topic, payload: buffer.subarray(bodyStart, end) })
      }
    }
    offset = end
  }
  return offset === 0
    ? buffer
    : offset === buffer.length
      ? new Uint8Array(0)
      : buffer.subarray(offset)
}

/**
 * Zero-backend signaling over public (or custom) MQTT-over-WebSocket brokers.
 * Connects to multiple brokers in parallel for redundancy, splits presence and unicast topics,
 * deduplicates multi-broker traffic, works even from `file://`, and optionally encrypts
 * handshakes with AES-256-GCM (+ topic AAD and timestamp anti-replay) when `password` is provided.
 */
export function mqttSignaling(options: MqttSignalingOptions = {}): Signaling {
  const rawUrls = [...(options.urls ?? defaultMqttRelays)]
  if (rawUrls.length === 0) throw new RangeError('At least one MQTT relay URL is required')
  const urls = rawUrls.map((u) =>
    normalizeWsRelayUrl(u, 'Invalid MQTT relay URL', 'MQTT relay URL must use ws: or wss:')
  )
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? defaultMqttHandshakeTimeoutMs
  validatePositiveTimeout(handshakeTimeoutMs, 'Invalid MQTT handshake timeout')
  if (
    options.password !== undefined &&
    (typeof options.password !== 'string' || options.password.length === 0)
  ) {
    throw new TypeError('Invalid password')
  }
  if (options.privateTopic !== undefined && typeof options.privateTopic !== 'boolean') {
    throw new TypeError('Invalid privateTopic option')
  }
  if (options.WebSocket !== undefined && typeof options.WebSocket !== 'function') {
    throw new TypeError('Invalid WebSocket constructor')
  }

  return (discovery: Discovery) => {
    const WsCtor: WebSocketConstructor | undefined = options.WebSocket ?? globalThis.WebSocket
    if (typeof WsCtor !== 'function') {
      throw new Error('WebSocket is not available in this runtime; pass options.WebSocket')
    }
    const appId = options.appId ?? discovery.appId
    const password = options.password ?? discovery.password
    const privateTopic = options.privateTopic ?? false
    if (privateTopic && password === undefined) {
      throw new TypeError('privateTopic requires a room password')
    }
    if (password !== undefined) {
      if (typeof password !== 'string' || password.length === 0) {
        throw new TypeError('Invalid password')
      }
      if (!globalThis.crypto?.subtle) {
        throw new Error('Password encryption requires a secure context (crypto.subtle)')
      }
    }

    const baseScope = appId + ':' + discovery.room
    let roomTopic = privateTopic ? '' : 'meshpost/1/' + namespaceHash(baseScope)
    let inboxTopic = privateTopic ? '' : roomTopic + '/' + discovery.self
    const initialHelloMid = discovery.self.slice(0, 8) + ':h0'
    const replayGuard = createReplayGuard()
    const emitError = createErrorThrottle(discovery)
    let nextPacketId = 1

    const presence = createPresenceTracker(discovery, (to) => {
      void publishRaw({ type: 'present', to })
    })

    const publishRaw = async (
      body: Omit<RelayMessage, 'from' | 'mid' | 'ts'>,
      targetSockets?: Iterable<WebSocket>,
      fixedMid?: string
    ) => {
      if (pool.isClosed() || !roomTopic) return
      const targetTopic = body.to ? roomTopic + '/' + body.to : roomTopic
      const mid = fixedMid ?? pool.nextMid()
      const plain = encoder.encode(
        JSON.stringify({ ...body, from: discovery.self, mid, ts: Date.now() })
      )
      let payload: Uint8Array
      try {
        const key = await pool.getKey()
        payload = key ? await sealPayload(key, plain, targetTopic) : plain
      } catch {
        return
      }
      if (pool.isClosed()) return
      const frame = buildPublish(targetTopic, payload)
      for (const ws of targetSockets ?? pool.readySockets) {
        if (ws.readyState === wsOpen) {
          try {
            ws.send(frame)
          } catch {
            // Socket closing; reconnect loop handles recovery.
          }
        }
      }
    }

    const handlePayload = async (msgTopic: string, raw: Uint8Array) => {
      if (pool.isClosed()) return
      let key: CryptoKey | undefined
      try {
        key = await pool.getKey()
      } catch {
        return
      }
      if (pool.isClosed()) return
      let plain: Uint8Array | null
      try {
        plain = key ? await openPayload(key, raw, msgTopic) : raw
      } catch {
        plain = null
      }
      if (pool.isClosed()) return
      if (!plain) {
        if (key) emitError('decrypt-failed', 'Failed to decrypt MQTT signaling message')
        return
      }
      let data: Partial<RelayMessage> | null = null
      try {
        data = JSON.parse(decoder.decode(plain)) as Partial<RelayMessage> | null
      } catch {
        return
      }
      if (!data || !isUuid(data.from) || data.from === discovery.self) return
      if (data.to !== undefined && data.to !== discovery.self) return
      if (key) {
        const check = replayGuard.checkAuthenticated(data.from, data)
        if (check === 'clock-skew') {
          emitError('clock-skew', 'MQTT signaling message rejected due to system clock skew (>60s)')
          return
        }
        if (check !== 'ok') return
      } else {
        if (
          data.mid !== undefined &&
          (typeof data.mid !== 'string' || data.mid.length === 0 || data.mid.length > maxMidLength)
        ) {
          return
        }
        if (typeof data.mid === 'string' && !replayGuard.recordMid(data.from + ':' + data.mid)) {
          return
        }
      }
      presence.dispatch(data)
    }

    const pool = createRelayPool<Uint8Array>({
      discovery,
      urls,
      handshakeTimeoutMs,
      offlineReason: 'All MQTT relays disconnected',
      password,
      privateTopic,
      baseScope,
      createSocket(url) {
        const ws = new WsCtor(url, ['mqtt'])
        ws.binaryType = 'arraybuffer'
        return ws
      },
      attachSocket(ws, controls) {
        let buffer: Uint8Array = new Uint8Array(0)
        let pingTimer: ReturnType<typeof setInterval> | undefined
        let awaitingPong = false
        let subscribed = false

        const sendFrame = (frame: Uint8Array) => {
          try {
            ws.send(frame)
          } catch {
            controls.abort()
          }
        }

        ws.onopen = () => {
          if (pool.isClosed()) {
            controls.abort()
            return
          }
          const clientId =
            'mp-' + discovery.self.slice(0, 8) + '-' + Math.random().toString(36).slice(2, 6)
          sendFrame(buildConnect(clientId))
        }

        ws.onmessage = ({ data }) => {
          if (pool.isClosed() || !(data instanceof ArrayBuffer)) return
          if (buffer.length + data.byteLength > maxMqttBuffer) {
            controls.abort()
            return
          }
          buffer = concatBytes(buffer, new Uint8Array(data))
          buffer = parseMqttFrames(buffer, {
            onConnAck(code) {
              if (pool.isClosed()) return
              if (code !== 0) {
                controls.abort()
                return
              }
              const id = nextPacketId
              nextPacketId = (nextPacketId % 65535) + 1
              sendFrame(buildSubscribe(id, [roomTopic, inboxTopic]))
            },
            onSubAck(codes) {
              if (pool.isClosed() || subscribed) return
              if (codes.length < 2 || codes.some((c) => c === 0x80)) {
                controls.abort()
                return
              }
              subscribed = true
              controls.markReady()
              pingTimer = setInterval(() => {
                if (ws.readyState !== wsOpen) return
                if (awaitingPong) {
                  controls.abort()
                  return
                }
                awaitingPong = true
                sendFrame(pingReq)
              }, 20_000)
            },
            onPingResp() {
              awaitingPong = false
            },
            onPublish(msg) {
              if (!subscribed) return
              if (msg.topic === roomTopic || msg.topic === inboxTopic) {
                void handlePayload(msg.topic, msg.payload)
              }
            },
            onError() {
              controls.abort()
            }
          })
        }

        return () => {
          if (pingTimer) clearInterval(pingTimer)
        }
      },
      onReady(ws, isInitial) {
        void publishRaw({ type: 'hello' }, [ws], isInitial ? initialHelloMid : undefined)
      },
      onPrivateKeys(keys) {
        roomTopic = 'meshpost/1/p/' + keys.privateId
        inboxTopic = roomTopic + '/' + discovery.self
      },
      onSweep(now, hasReadySockets) {
        presence.prune(now)
        replayGuard.prune(now)
        if (hasReadySockets) void publishRaw({ type: 'heartbeat' })
      },
      sendSignal(to, signal) {
        void publishRaw({ type: 'signal', to, signal })
      },
      buildPlainBye: (byeJson) =>
        roomTopic ? buildPublish(roomTopic, encoder.encode(byeJson)) : undefined,
      buildEncryptedBye: (boxed) => (roomTopic ? buildPublish(roomTopic, boxed) : undefined),
      byeAad: () => roomTopic || undefined,
      shutdownSocket(ws, byeFrame) {
        try {
          if (ws.readyState === wsOpen) {
            if (byeFrame) ws.send(byeFrame)
            ws.send(disconnectPkt)
          }
          ws.close()
        } catch {
          // Ignore shutdown errors.
        }
      }
    })

    return pool.session
  }
}
