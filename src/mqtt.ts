import {
  isSignal,
  isUuid,
  namespaceHash,
  type Discovery,
  type Signal,
  type Signaling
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
  /** Maximum time in milliseconds to wait for CONNECT -> CONNACK -> SUBACK per broker. @default 10000 */
  handshakeTimeoutMs?: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const maxMqttBuffer = 128 * 1024
const maxSeenPeers = 256
const maxSeenMids = 2048
const maxMidLength = 64
const replayWindowMs = 60_000
const midTtlMs = replayWindowMs * 2
const defaultMqttHandshakeTimeoutMs = 10_000
const decryptErrorCooldownMs = 15_000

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

function encodeMqttString(str: string): Uint8Array {
  const data = encoder.encode(str)
  const out = new Uint8Array(2 + data.length)
  out[0] = (data.length >>> 8) & 0xff
  out[1] = data.length & 0xff
  out.set(data, 2)
  return out
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function mqttPacket(header: number, body: Uint8Array): Uint8Array {
  const rem = encodeRemainingLength(body.length)
  const out = new Uint8Array(1 + rem.length + body.length)
  out[0] = header
  out.set(rem, 1)
  out.set(body, 1 + rem.length)
  return out
}

function buildConnect(clientId: string): Uint8Array {
  const proto = encodeMqttString('MQTT')
  const flags = new Uint8Array([
    4, // Protocol level 4 (MQTT 3.1.1)
    0x02, // Clean Session
    0,
    30 // Keep Alive = 30s
  ])
  return mqttPacket(0x10, concatBytes(proto, flags, encodeMqttString(clientId)))
}

function buildSubscribe(packetId: number, topics: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([(packetId >>> 8) & 0xff, packetId & 0xff])]
  const qos = new Uint8Array([0])
  for (const topic of topics) {
    parts.push(encodeMqttString(topic), qos)
  }
  return mqttPacket(0x82, concatBytes(...parts))
}

function buildPublish(topic: string, payload: Uint8Array): Uint8Array {
  return mqttPacket(0x30, concatBytes(encodeMqttString(topic), payload))
}

const pingReq = new Uint8Array([0xc0, 0x00])
const disconnectPkt = new Uint8Array([0xe0, 0x00])

interface ParsedPublish {
  topic: string
  payload: Uint8Array
}

interface FrameHandlers {
  onConnAck(code: number): void
  onSubAck(codes: Uint8Array): void
  onPingResp(): void
  onPublish(msg: ParsedPublish): void
  onError(): void
}

function parseMqttFrames(buffer: Uint8Array, handlers: FrameHandlers): Uint8Array {
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const header = buffer[offset]!
    const type = header >>> 4
    let multiplier = 1
    let remaining = 0
    let pos = offset + 1
    let done = false
    while (pos < buffer.length) {
      const encoded = buffer[pos++]!
      remaining += (encoded & 0x7f) * multiplier
      if ((encoded & 0x80) === 0) {
        done = true
        break
      }
      multiplier *= 128
      if (multiplier > 128 * 128 * 128) {
        handlers.onError()
        return new Uint8Array(0)
      }
    }
    if (!done) break
    if (remaining > maxMqttBuffer) {
      handlers.onError()
      return new Uint8Array(0)
    }
    if (pos + remaining > buffer.length) break
    const end = pos + remaining
    if (type === 2 && remaining >= 2) {
      handlers.onConnAck(buffer[pos + 1]!)
    } else if (type === 9 && remaining >= 3) {
      handlers.onSubAck(buffer.subarray(pos + 2, end))
    } else if (type === 13) {
      handlers.onPingResp()
    } else if (type === 3 && remaining >= 2) {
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

async function deriveKey(password: string, salt: string): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Password encryption requires a secure context (crypto.subtle)')
  const base = await subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveKey'
  ])
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: encoder.encode(salt), iterations: 100_000, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

async function sealPayload(key: CryptoKey, plain: Uint8Array, aad: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
      key,
      plain.buffer instanceof ArrayBuffer
        ? new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength)
        : Uint8Array.from(plain)
    )
  )
  return concatBytes(iv, cipher)
}

async function openPayload(
  key: CryptoKey,
  boxed: Uint8Array,
  aad: string
): Promise<Uint8Array | null> {
  if (boxed.length < 28) return null
  try {
    const iv = Uint8Array.from(boxed.subarray(0, 12))
    const cipher = Uint8Array.from(boxed.subarray(12))
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
        key,
        cipher
      )
    )
  } catch {
    return null
  }
}

interface MqttMessage {
  type: 'hello' | 'heartbeat' | 'present' | 'bye' | 'signal'
  from: string
  to?: string
  mid?: string
  ts?: number
  signal?: Signal
}

/**
 * Zero-backend signaling over public (or custom) MQTT-over-WebSocket brokers.
 * Connects to multiple brokers in parallel for redundancy, splits presence and unicast topics,
 * deduplicates multi-broker traffic, works even from `file://`, and optionally encrypts
 * handshakes with AES-256-GCM (+ topic AAD and timestamp anti-replay) when `password` is provided.
 */
export function mqttSignaling(options: MqttSignalingOptions = {}): Signaling {
  const urls = [...(options.urls ?? defaultMqttRelays)]
  if (urls.length === 0) throw new RangeError('At least one MQTT relay URL is required')
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? defaultMqttHandshakeTimeoutMs
  if (
    !Number.isSafeInteger(handshakeTimeoutMs) ||
    handshakeTimeoutMs <= 0 ||
    handshakeTimeoutMs > 2_147_483_647
  )
    throw new RangeError('Invalid MQTT handshake timeout')
  if (
    options.password !== undefined &&
    (typeof options.password !== 'string' || options.password.length === 0)
  )
    throw new TypeError('Invalid password')

  return (discovery: Discovery) => {
    const appId = options.appId ?? discovery.appId
    const password = options.password ?? discovery.password
    if (password !== undefined) {
      if (typeof password !== 'string' || password.length === 0)
        throw new TypeError('Invalid password')
      if (!globalThis.crypto?.subtle) {
        throw new Error('Password encryption requires a secure context (crypto.subtle)')
      }
    }
    const roomTopic = 'meshpost/1/' + namespaceHash(appId + ':' + discovery.room)
    const inboxTopic = roomTopic + '/' + discovery.self
    const initialHelloMid = discovery.self.slice(0, 8) + ':h0'
    const seen = new Map<string, number>()
    const seenMids = new Map<string, number>()
    const readySockets = new Set<WebSocket>()
    const allSockets = new Set<WebSocket>()
    const reconnectTimers = new Set<ReturnType<typeof setTimeout>>()
    let closed = false
    let reportedOnline = false
    let reportedOffline = false
    let initialPending = urls.length
    let nextPacketId = 1
    let msgSeq = 0
    let lastDecryptErrorAt = -Infinity
    let resolvedKey: CryptoKey | undefined
    const keyPromise: Promise<CryptoKey> | undefined =
      password !== undefined
        ? deriveKey(password, roomTopic).then((k) => {
            resolvedKey = k
            return k
          })
        : undefined

    const roster = () => discovery.roster([...seen.keys()])
    const touch = (id: string) => {
      const known = seen.has(id)
      if (!known && seen.size >= maxSeenPeers) {
        const oldest = seen.keys().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      seen.delete(id)
      seen.set(id, Date.now())
      if (!known) roster()
      return known
    }

    const recordMid = (mid: string): boolean => {
      const now = Date.now()
      const prev = seenMids.get(mid)
      if (prev !== undefined && now - prev < midTtlMs) return false
      if (seenMids.size >= maxSeenMids) {
        for (const [key, at] of seenMids) {
          if (now - at >= midTtlMs || seenMids.size >= maxSeenMids) {
            seenMids.delete(key)
            if (seenMids.size < maxSeenMids) break
          }
        }
      }
      seenMids.delete(mid)
      seenMids.set(mid, now)
      return true
    }

    const updateStatus = () => {
      if (closed) return
      const online = readySockets.size > 0
      if (online && !reportedOnline) {
        reportedOnline = true
        reportedOffline = false
        discovery.status('online')
      } else if (!online && (reportedOnline || (initialPending === 0 && !reportedOffline))) {
        reportedOnline = false
        reportedOffline = true
        const reason = 'All MQTT relays disconnected'
        discovery.status('offline', reason)
        discovery.error?.('signaling-error', reason)
      }
    }

    const publishRaw = async (
      body: Omit<MqttMessage, 'from' | 'mid' | 'ts'>,
      targetSockets?: Iterable<WebSocket>,
      fixedMid?: string
    ) => {
      if (closed) return
      const targetTopic = body.to ? roomTopic + '/' + body.to : roomTopic
      const mid = fixedMid ?? discovery.self.slice(0, 8) + ':' + ++msgSeq
      const plain = encoder.encode(
        JSON.stringify({ ...body, from: discovery.self, mid, ts: Date.now() })
      )
      let payload: Uint8Array
      try {
        const key = resolvedKey ?? (keyPromise ? await keyPromise : undefined)
        payload = key ? await sealPayload(key, plain, targetTopic) : plain
      } catch {
        return
      }
      if (closed) return
      const frame = buildPublish(targetTopic, payload)
      for (const ws of targetSockets ?? readySockets) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(frame)
          } catch {
            // Socket closing; reconnect loop handles recovery.
          }
        }
      }
    }

    const handlePayload = async (msgTopic: string, raw: Uint8Array) => {
      if (closed) return
      let key: CryptoKey | undefined
      try {
        key = resolvedKey ?? (keyPromise ? await keyPromise : undefined)
      } catch {
        return
      }
      if (closed) return
      let plain: Uint8Array | null
      try {
        plain = key ? await openPayload(key, raw, msgTopic) : raw
      } catch {
        plain = null
      }
      if (closed) return
      if (!plain) {
        if (key) {
          const now = Date.now()
          if (now - lastDecryptErrorAt >= decryptErrorCooldownMs) {
            lastDecryptErrorAt = now
            discovery.error?.('decrypt-failed', 'Failed to decrypt MQTT signaling message')
          }
        }
        return
      }
      let data: Partial<MqttMessage> | null = null
      try {
        data = JSON.parse(decoder.decode(plain)) as Partial<MqttMessage> | null
      } catch {
        return
      }
      if (!data || !isUuid(data.from) || data.from === discovery.self) return
      if (data.to !== undefined && data.to !== discovery.self) return
      if (
        data.mid !== undefined &&
        (typeof data.mid !== 'string' || data.mid.length === 0 || data.mid.length > maxMidLength)
      )
        return
      if (key) {
        if (typeof data.mid !== 'string') return
        if (typeof data.ts !== 'number' || Math.abs(Date.now() - data.ts) > replayWindowMs) return
      }
      if (typeof data.mid === 'string' && !recordMid(data.from + ':' + data.mid)) return
      switch (data.type) {
        case 'hello':
          touch(data.from)
          void publishRaw({ type: 'present', to: data.from })
          break
        case 'heartbeat':
          if (!touch(data.from)) void publishRaw({ type: 'present', to: data.from })
          break
        case 'present':
          touch(data.from)
          break
        case 'bye':
          if (seen.delete(data.from)) roster()
          break
        case 'signal':
          if (isSignal(data.signal)) {
            touch(data.from)
            discovery.receive(data.from, data.signal)
          }
          break
      }
    }

    const connectBroker = (url: string, attempt = 0, isInitial = true) => {
      if (closed) return
      let settledInitial = !isInitial
      const settleInitial = () => {
        if (!settledInitial) {
          settledInitial = true
          initialPending = Math.max(0, initialPending - 1)
        }
      }
      let ws: WebSocket
      try {
        ws = new WebSocket(url, ['mqtt'])
      } catch {
        settleInitial()
        updateStatus()
        return
      }
      ws.binaryType = 'arraybuffer'
      allSockets.add(ws)
      let buffer: Uint8Array = new Uint8Array(0)
      let pingTimer: ReturnType<typeof setInterval> | undefined
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined
      let awaitingPong = false
      let subscribed = false

      const abortSocket = () => {
        try {
          ws.close()
        } catch {
          // Ignore close errors.
        }
      }

      const sendFrame = (frame: Uint8Array) => {
        try {
          ws.send(frame)
        } catch {
          abortSocket()
        }
      }

      handshakeTimer = setTimeout(() => {
        if (!subscribed) abortSocket()
      }, handshakeTimeoutMs)

      const cleanup = () => {
        if (handshakeTimer) clearTimeout(handshakeTimer)
        if (pingTimer) clearInterval(pingTimer)
        allSockets.delete(ws)
        const wasReady = readySockets.delete(ws)
        settleInitial()
        if (wasReady || initialPending === 0) updateStatus()
        if (!closed) {
          const base = Math.min(15_000, 1_000 * 2 ** Math.min(attempt, 4))
          const delay = Math.round(base * (0.75 + Math.random() * 0.5))
          const timer = setTimeout(() => {
            reconnectTimers.delete(timer)
            connectBroker(url, attempt + 1, false)
          }, delay)
          reconnectTimers.add(timer)
        }
      }

      ws.onopen = () => {
        if (closed) {
          abortSocket()
          return
        }
        const clientId =
          'mp-' + discovery.self.slice(0, 8) + '-' + Math.random().toString(36).slice(2, 6)
        sendFrame(buildConnect(clientId))
      }

      ws.onmessage = ({ data }) => {
        if (closed || !(data instanceof ArrayBuffer)) return
        if (buffer.length + data.byteLength > maxMqttBuffer) {
          abortSocket()
          return
        }
        buffer = concatBytes(buffer, new Uint8Array(data))
        buffer = parseMqttFrames(buffer, {
          onConnAck(code) {
            if (closed) return
            if (code !== 0) {
              abortSocket()
              return
            }
            const id = nextPacketId
            nextPacketId = (nextPacketId % 65535) + 1
            sendFrame(buildSubscribe(id, [roomTopic, inboxTopic]))
          },
          onSubAck(codes) {
            if (closed || subscribed) return
            if (codes.length < 2 || codes.some((c) => c === 0x80)) {
              abortSocket()
              return
            }
            subscribed = true
            if (handshakeTimer) clearTimeout(handshakeTimer)
            handshakeTimer = undefined
            attempt = 0
            settleInitial()
            readySockets.add(ws)
            updateStatus()
            void publishRaw({ type: 'hello' }, [ws], isInitial ? initialHelloMid : undefined)
            pingTimer = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return
              if (awaitingPong) {
                abortSocket()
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
            abortSocket()
          }
        })
      }

      ws.onerror = abortSocket
      ws.onclose = cleanup
    }

    const leaseTimer = setInterval(() => {
      if (closed) return
      const now = Date.now()
      let changed = false
      for (const [id, last] of seen) {
        if (now - last > 30_000) {
          seen.delete(id)
          changed = true
        }
      }
      if (changed) roster()
      for (const [mid, at] of seenMids) {
        if (now - at >= midTtlMs) seenMids.delete(mid)
      }
      if (readySockets.size > 0) void publishRaw({ type: 'heartbeat' })
    }, 5_000)

    queueMicrotask(() => {
      if (closed) return
      for (const url of urls) connectBroker(url)
    })

    return {
      trickle: true,
      send(to, signal) {
        if (closed || readySockets.size === 0) return false
        void publishRaw({ type: 'signal', to, signal })
        return true
      },
      close() {
        if (closed) return
        closed = true
        clearInterval(leaseTimer)
        for (const timer of reconnectTimers) clearTimeout(timer)
        reconnectTimers.clear()
        const socketsToClose = [...allSockets]
        const readyToNotify = [...readySockets]
        allSockets.clear()
        readySockets.clear()

        const shutdownSocket = (ws: WebSocket, byeFrame?: Uint8Array) => {
          try {
            if (ws.readyState === WebSocket.OPEN) {
              if (byeFrame) ws.send(byeFrame)
              ws.send(disconnectPkt)
            }
            ws.close()
          } catch {
            // Ignore shutdown errors.
          }
        }

        const byePlain = encoder.encode(
          JSON.stringify({
            type: 'bye',
            from: discovery.self,
            mid: discovery.self.slice(0, 8) + ':' + ++msgSeq,
            ts: Date.now()
          })
        )

        if (!keyPromise) {
          const byeFrame = buildPublish(roomTopic, byePlain)
          for (const ws of socketsToClose) {
            shutdownSocket(ws, readyToNotify.includes(ws) ? byeFrame : undefined)
          }
        } else if (resolvedKey && readyToNotify.length > 0) {
          const nonReady = socketsToClose.filter((ws) => !readyToNotify.includes(ws))
          for (const ws of nonReady) shutdownSocket(ws)
          const fallbackTimer = setTimeout(() => {
            for (const ws of readyToNotify) shutdownSocket(ws)
          }, 250)
          void sealPayload(resolvedKey, byePlain, roomTopic)
            .then((boxed) => {
              clearTimeout(fallbackTimer)
              const byeFrame = buildPublish(roomTopic, boxed)
              for (const ws of readyToNotify) shutdownSocket(ws, byeFrame)
            })
            .catch(() => {
              clearTimeout(fallbackTimer)
              for (const ws of readyToNotify) shutdownSocket(ws)
            })
        } else {
          for (const ws of socketsToClose) shutdownSocket(ws)
        }
      }
    }
  }
}
