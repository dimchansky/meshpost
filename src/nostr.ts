import {
  bytesToHex,
  generateSessionKeypair,
  hex128Pattern,
  hex64Pattern,
  hexToBytes,
  schnorrSign,
  sha256,
  verifySchnorr
} from './bip340.js'
import {
  createReplayGuard,
  fromBase64Url,
  maxMidLength,
  openPayload,
  sealPayload,
  toBase64Url
} from './crypto.js'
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

/** Built-in public port-443 Nostr WebSocket relays used by default. */
export const defaultNostrRelays: readonly string[] = Object.freeze([
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net'
])

export interface NostrSignalingOptions {
  /** Nostr relay URLs (`wss://` or `ws://`) to connect to in parallel for redundancy. @default defaultNostrRelays */
  urls?: readonly string[]
  /** Application namespace mixed into the hashed room tag. */
  appId?: string
  /** Optional shared password to encrypt signaling payloads with AES-256-GCM (requires secure context). */
  password?: string
  /**
   * Derive the Nostr room tag cryptographically from `password` so room activity is hidden from outsiders
   * (disables `'decrypt-failed'` detection when a peer enters the wrong password).
   * @default false
   */
  privateTopic?: boolean
  /** Maximum time in milliseconds to wait for WebSocket open -> REQ -> EOSE per relay. @default 10000 */
  handshakeTimeoutMs?: number
  /** Optional custom `WebSocket` constructor for headless runtimes or custom transports. */
  WebSocket?: WebSocketConstructor
}

const wsOpen = 1
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const ephemeralKind = 25050
const maxFrameChars = 128 * 1024
const maxContentChars = 96 * 1024
const maxSeenEventIds = 2048
const maxDecryptQueueDepth = 64
const maxSchnorrVerifiesPerSec = 64
const maxCreatedAtSkewSec = 120
const defaultHandshakeTimeoutMs = 10_000
const keepaliveIntervalMs = 25_000
const appIdPattern = /^[a-zA-Z0-9._-]{1,64}$/

interface NostrEvent {
  readonly id: string
  readonly pubkey: string
  readonly created_at: number
  readonly kind: number
  readonly tags: ReadonlyArray<readonly string[]>
  readonly content: string
  readonly sig: string
}

/** @internal */
export function createSignedNostrEvent(
  secretKey: Uint8Array,
  pubkeyHex: string,
  kind: number,
  tags: ReadonlyArray<readonly string[]>,
  content: string,
  createdAt = Math.floor(Date.now() / 1000)
): NostrEvent {
  const commitment = JSON.stringify([0, pubkeyHex, createdAt, kind, tags, content])
  const idBytes = sha256(encoder.encode(commitment))
  const sigBytes = schnorrSign(idBytes, secretKey)
  return {
    id: bytesToHex(idBytes),
    pubkey: pubkeyHex,
    created_at: createdAt,
    kind,
    tags,
    content,
    sig: bytesToHex(sigBytes)
  }
}

function extractMatchingTags(rawTags: unknown): string | null {
  if (!Array.isArray(rawTags) || rawTags.length === 0 || rawTags.length > 8) return null
  let foundTag: string | null = null
  for (const item of rawTags) {
    if (!Array.isArray(item) || item.length === 0 || item.length > 4) return null
    for (const elem of item) {
      if (typeof elem !== 'string' || elem.length > 256) return null
    }
    if (item[0] === 't' && typeof item[1] === 'string' && foundTag === null) {
      foundTag = item[1]
    }
  }
  return foundTag
}

/**
 * Zero-backend port-443 signaling over public (or custom) NIP-01 Nostr relays.
 * Uses ephemeral events (`kind: 25050` — never persisted to disk by relays), pure-TS BIP-340 Schnorr
 * signatures, multi-relay redundancy, and `AES-256-GCM` E2E encryption when `password` is provided.
 */
export function nostrSignaling(options: NostrSignalingOptions = {}): Signaling {
  const rawUrls = [...(options.urls ?? defaultNostrRelays)]
  if (rawUrls.length === 0) throw new RangeError('At least one Nostr relay URL is required')
  const urls = rawUrls.map((u) =>
    normalizeWsRelayUrl(u, 'Invalid Nostr relay URL', 'Nostr relay URL must use ws: or wss:')
  )
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? defaultHandshakeTimeoutMs
  validatePositiveTimeout(handshakeTimeoutMs, 'Invalid Nostr handshake timeout')
  if (
    options.appId !== undefined &&
    (typeof options.appId !== 'string' || !appIdPattern.test(options.appId))
  ) {
    throw new TypeError('Invalid appId')
  }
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

    const { secretKey, pubkeyHex } = generateSessionKeypair()
    const baseScope = appId + ':' + discovery.room
    let roomTag = privateTopic ? '' : 'mp1_' + namespaceHash(baseScope)
    let inboxTag = privateTopic ? '' : roomTag + ':' + discovery.self
    const initialHelloMid = discovery.self.slice(0, 8) + ':h0'

    const seenEventIds = new Map<string, number>()
    const inFlightEventIds = new Set<string>()
    const replayGuard = createReplayGuard()
    const subIdsBySocket = new Map<WebSocket, string>()
    let subMapSnapshot = new Map<WebSocket, string>()
    let pendingDecryptCount = 0
    let verifyWindowStart = 0
    let verifyCount = 0

    const emitError = createErrorThrottle(discovery)
    const emitDecryptFailed = () =>
      emitError('decrypt-failed', 'Failed to decrypt Nostr signaling message')
    const emitClockSkew = () =>
      emitError('clock-skew', 'Nostr signaling message rejected due to system clock skew (>60s)')

    const recordEventId = (eventId: string, now = Date.now()) => {
      if (seenEventIds.size >= maxSeenEventIds) {
        const oldest = seenEventIds.keys().next().value
        if (oldest !== undefined) seenEventIds.delete(oldest)
      }
      seenEventIds.delete(eventId)
      seenEventIds.set(eventId, now)
    }

    const buildSignedFrame = (tag: string, content: string): string =>
      JSON.stringify([
        'EVENT',
        createSignedNostrEvent(secretKey, pubkeyHex, ephemeralKind, [['t', tag]], content)
      ])

    const presence = createPresenceTracker(discovery, (to) => {
      void publishEvent({ type: 'present', to })
    })

    const publishEvent = async (
      body: Omit<RelayMessage, 'from' | 'mid' | 'ts'>,
      targetSockets?: Iterable<WebSocket>,
      fixedMid?: string
    ) => {
      if (pool.isClosed() || !roomTag) return
      const targetTag = body.to ? roomTag + ':' + body.to : roomTag
      const mid = fixedMid ?? pool.nextMid()
      const plainJson = JSON.stringify({ ...body, from: discovery.self, mid, ts: Date.now() })
      let content: string
      try {
        const key = await pool.getKey()
        content = key
          ? toBase64Url(
              await sealPayload(key, encoder.encode(plainJson), 'meshpost/1/nostr:' + targetTag)
            )
          : plainJson
      } catch {
        return
      }
      if (pool.isClosed()) return
      const frame = buildSignedFrame(targetTag, content)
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

    const handleIncomingEvent = (rawEv: unknown) => {
      if (pool.isClosed() || !roomTag || !rawEv || typeof rawEv !== 'object') return
      const ev = rawEv as Record<string, unknown>
      if (
        ev.kind !== ephemeralKind ||
        typeof ev.id !== 'string' ||
        !hex64Pattern.test(ev.id) ||
        typeof ev.pubkey !== 'string' ||
        !hex64Pattern.test(ev.pubkey) ||
        ev.pubkey === pubkeyHex ||
        typeof ev.sig !== 'string' ||
        !hex128Pattern.test(ev.sig) ||
        typeof ev.created_at !== 'number' ||
        !Number.isSafeInteger(ev.created_at) ||
        Math.abs(Math.floor(Date.now() / 1000) - ev.created_at) > maxCreatedAtSkewSec ||
        typeof ev.content !== 'string' ||
        ev.content.length === 0 ||
        ev.content.length > maxContentChars
      ) {
        return
      }

      const tTag = extractMatchingTags(ev.tags)
      if (tTag !== roomTag && tTag !== inboxTag) return
      if (seenEventIds.has(ev.id) || inFlightEventIds.has(ev.id)) return

      const commitment = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])
      const idBytes = sha256(encoder.encode(commitment))
      if (bytesToHex(idBytes) !== ev.id) return

      const eventId = ev.id
      const sigHex = ev.sig
      const peerPubkeyHex = ev.pubkey
      const content = ev.content

      if (password !== undefined) {
        const boxed = fromBase64Url(content)
        if (!boxed) {
          emitDecryptFailed()
          return
        }
        if (pendingDecryptCount >= maxDecryptQueueDepth) return
        pendingDecryptCount++
        inFlightEventIds.add(eventId)
        void (async () => {
          try {
            const key = await pool.getKey()
            if (!key || pool.isClosed() || seenEventIds.has(eventId)) return
            const plain = await openPayload(key, boxed, 'meshpost/1/nostr:' + tTag)
            if (pool.isClosed()) return
            if (!plain) {
              emitDecryptFailed()
              return
            }
            if (!verifySchnorr(hexToBytes(sigHex), idBytes, hexToBytes(peerPubkeyHex))) return
            recordEventId(eventId)

            let data: Partial<RelayMessage> | null = null
            try {
              data = JSON.parse(decoder.decode(plain)) as Partial<RelayMessage> | null
            } catch {
              return
            }
            if (!data || !isUuid(data.from) || data.from === discovery.self) return
            if (data.to !== undefined && data.to !== discovery.self) return
            const check = replayGuard.checkAuthenticated(data.from, data)
            if (check === 'clock-skew') {
              emitClockSkew()
              return
            }
            if (check !== 'ok') return
            presence.dispatch(data)
          } catch {
            // Ignore unexpected errors.
          } finally {
            inFlightEventIds.delete(eventId)
            pendingDecryptCount--
          }
        })()
        return
      }

      const now = Date.now()
      if (now - verifyWindowStart >= 1_000) {
        verifyWindowStart = now
        verifyCount = 0
      }
      if (verifyCount >= maxSchnorrVerifiesPerSec) return
      verifyCount++
      if (!verifySchnorr(hexToBytes(sigHex), idBytes, hexToBytes(peerPubkeyHex))) return
      recordEventId(eventId, now)

      let data: Partial<RelayMessage> | null = null
      try {
        data = JSON.parse(content) as Partial<RelayMessage> | null
      } catch {
        return
      }
      if (!data || !isUuid(data.from) || data.from === discovery.self) return
      if (data.to !== undefined && data.to !== discovery.self) return
      if (
        data.mid !== undefined &&
        (typeof data.mid !== 'string' || data.mid.length === 0 || data.mid.length > maxMidLength)
      ) {
        return
      }
      if (typeof data.mid === 'string' && !replayGuard.recordMid(data.from + ':' + data.mid, now)) {
        return
      }
      presence.dispatch(data)
    }

    const pool = createRelayPool<string>({
      discovery,
      urls,
      handshakeTimeoutMs,
      offlineReason: 'All Nostr relays disconnected',
      password,
      privateTopic,
      baseScope,
      createSocket: (url) => new WsCtor(url),
      attachSocket(ws, controls) {
        const subId =
          'mp-' + discovery.self.slice(0, 8) + '-' + Math.random().toString(36).slice(2, 6)
        subIdsBySocket.set(ws, subId)
        let keepaliveTimer: ReturnType<typeof setInterval> | undefined
        let subscribed = false
        let awaitingKeepalive = false
        let lastFrameAt = Date.now()

        const sendJson = (payload: unknown): boolean => {
          if (ws.readyState !== wsOpen) return false
          try {
            ws.send(JSON.stringify(payload))
            return true
          } catch {
            controls.abort()
            return false
          }
        }

        ws.onopen = () => {
          if (pool.isClosed()) {
            controls.abort()
            return
          }
          lastFrameAt = Date.now()
          sendJson([
            'REQ',
            subId,
            {
              kinds: [ephemeralKind],
              '#t': [roomTag, inboxTag],
              since: Math.floor(Date.now() / 1000) - 60
            }
          ])
        }

        ws.onmessage = ({ data }) => {
          if (pool.isClosed() || typeof data !== 'string' || data.length > maxFrameChars) return
          lastFrameAt = Date.now()
          awaitingKeepalive = false
          let msg: unknown
          try {
            msg = JSON.parse(data)
          } catch {
            return
          }
          if (!Array.isArray(msg) || typeof msg[0] !== 'string') return

          const kind = msg[0]
          if (kind === 'EOSE' && msg[1] === subId) {
            if (!subscribed) {
              subscribed = true
              controls.markReady()
              keepaliveTimer = setInterval(() => {
                if (ws.readyState !== wsOpen) return
                if (awaitingKeepalive) {
                  controls.abort()
                  return
                }
                if (Date.now() - lastFrameAt >= keepaliveIntervalMs) {
                  awaitingKeepalive = true
                  sendJson([
                    'REQ',
                    subId,
                    {
                      kinds: [ephemeralKind],
                      '#t': [roomTag, inboxTag],
                      since: Math.floor(Date.now() / 1000)
                    }
                  ])
                }
              }, keepaliveIntervalMs)
            }
          } else if (kind === 'EVENT' && msg[1] === subId) {
            if (subscribed) handleIncomingEvent(msg[2])
          } else if (kind === 'CLOSED' && msg[1] === subId) {
            controls.abort()
          }
        }

        return () => {
          if (keepaliveTimer) clearInterval(keepaliveTimer)
          subIdsBySocket.delete(ws)
        }
      },
      onReady(ws, isInitial) {
        void publishEvent({ type: 'hello' }, [ws], isInitial ? initialHelloMid : undefined)
      },
      onPrivateKeys(keys) {
        roomTag = 'mp1_p_' + keys.privateId
        inboxTag = roomTag + ':' + discovery.self
      },
      onSweep(now, hasReadySockets) {
        presence.prune(now)
        for (const [evId, at] of seenEventIds) {
          if (now - at >= 120_000) seenEventIds.delete(evId)
        }
        replayGuard.prune(now)
        if (hasReadySockets) void publishEvent({ type: 'heartbeat' })
      },
      sendSignal(to, signal) {
        void publishEvent({ type: 'signal', to, signal })
      },
      buildPlainBye: (byeJson) => (roomTag ? buildSignedFrame(roomTag, byeJson) : undefined),
      buildEncryptedBye: (boxed) =>
        roomTag ? buildSignedFrame(roomTag, toBase64Url(boxed)) : undefined,
      byeAad: () => (roomTag ? 'meshpost/1/nostr:' + roomTag : undefined),
      onBeforeClose() {
        subMapSnapshot = new Map(subIdsBySocket)
        subIdsBySocket.clear()
      },
      shutdownSocket(ws, byeFrame) {
        try {
          if (ws.readyState === wsOpen) {
            if (byeFrame) ws.send(byeFrame)
            const subId = subMapSnapshot.get(ws)
            if (subId) ws.send(JSON.stringify(['CLOSE', subId]))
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
