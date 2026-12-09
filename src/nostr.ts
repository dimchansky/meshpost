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
import { fromBase64Url, toBase64Url } from './crypto.js'
import { createPresenceTracker, type RelayMessage } from './presence.js'
import {
  createRelayEnvelope,
  createRelayPool,
  normalizeWsRelayUrl,
  resolveSessionPassword,
  resolveSessionWebSocket,
  validateCommonSignalingOptions
} from './relay-core.js'
import { validatePositiveTimeout } from './limits.js'
import {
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
  /**
   * Derive the Nostr room tag cryptographically from the room `password` so room activity is hidden
   * from outsiders on shared relays. Defaults to `true` when `joinRoom(..., { password })` is set,
   * and `false` for open rooms. Set `false` explicitly to keep a room-name-derived tag (enabling
   * `'decrypt-failed'` wrong-password detection while keeping AES-256-GCM encryption mandatory).
   */
  privateTopic?: boolean
  /** Maximum time in milliseconds to wait for WebSocket open -> REQ -> EOSE per relay. @default 10000 */
  handshakeTimeoutMs?: number
  /** Optional custom `WebSocket` constructor for headless runtimes or custom transports. */
  WebSocket?: WebSocketConstructor
}

const wsOpen = 1
const encoder = new TextEncoder()

const ephemeralKind = 25050
const maxFrameChars = 128 * 1024
const maxContentChars = 96 * 1024
const maxSeenEventIds = 2048
/** How long a seen event id is remembered for de-duplication. */
const seenEventTtlMs = 120_000
/** A subscription also asks for events this far back (tolerates relay/peer clock skew). */
const subscriptionLookbackSec = 60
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
  validateCommonSignalingOptions(options)

  return (discovery: Discovery) => {
    const WsCtor = resolveSessionWebSocket(options.WebSocket)
    const appId = options.appId ?? discovery.appId
    const { privateTopic } = resolveSessionPassword(discovery.password, options.privateTopic)

    const { secretKey, pubkeyHex } = generateSessionKeypair()
    const baseScope = appId + ':' + discovery.room
    let roomTag = privateTopic ? '' : 'mp1_' + namespaceHash(baseScope)
    let inboxTag = privateTopic ? '' : roomTag + ':' + discovery.self
    const initialHelloMid = discovery.self.slice(0, 8) + ':h0'

    const seenEventIds = new Map<string, number>()
    const inFlightEventIds = new Set<string>()
    const subIdsBySocket = new Map<WebSocket, string>()
    let verifyWindowStart = 0
    let verifyCount = 0

    const envelope = createRelayEnvelope({
      discovery,
      transport: 'nostr',
      transportLabel: 'Nostr',
      ...(options.appId !== undefined ? { appId } : {})
    })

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
      const sealed = await envelope.sealJson(body, { transport: 'nostr', tag: targetTag }, fixedMid)
      if (!sealed || pool.isClosed()) return
      const content = envelope.isEncrypted ? toBase64Url(sealed.bytes) : sealed.plainJson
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

      if (envelope.isEncrypted) {
        const boxed = fromBase64Url(content)
        if (!boxed) {
          envelope.emitDecryptFailed()
          return
        }
        inFlightEventIds.add(eventId)
        void envelope
          .openEncrypted(
            boxed,
            { transport: 'nostr', tag: tTag },
            {
              isClosed: () => pool.isClosed() || seenEventIds.has(eventId),
              afterDecrypt() {
                if (!verifySchnorr(hexToBytes(sigHex), idBytes, hexToBytes(peerPubkeyHex))) {
                  return false
                }
                recordEventId(eventId)
                return true
              },
              onFinally() {
                inFlightEventIds.delete(eventId)
              }
            }
          )
          .then((data) => {
            if (data && !pool.isClosed()) presence.dispatch(data)
          })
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

      const data = envelope.parsePlaintext(content, now)
      if (data) presence.dispatch(data)
    }

    const shutdownSocket = (ws: WebSocket, subId: string | undefined, byeFrame?: string) => {
      try {
        if (ws.readyState === wsOpen) {
          if (byeFrame) ws.send(byeFrame)
          if (subId) ws.send(JSON.stringify(['CLOSE', subId]))
        }
        ws.close()
      } catch {
        // Ignore shutdown errors.
      }
    }

    const pool = createRelayPool({
      discovery,
      urls,
      handshakeTimeoutMs,
      offlineReason: 'All Nostr relays disconnected',
      envelope,
      privateTopic,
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
              since: Math.floor(Date.now() / 1000) - subscriptionLookbackSec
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
        roomTag = 'mp2_p_' + keys.privateId
        inboxTag = roomTag + ':' + discovery.self
      },
      onSweep(now, hasReadySockets) {
        presence.prune(now)
        for (const [evId, at] of seenEventIds) {
          if (now - at >= seenEventTtlMs) seenEventIds.delete(evId)
        }
        envelope.prune(now)
        if (hasReadySockets) void publishEvent({ type: 'heartbeat' })
      },
      sendSignal(to, signal) {
        void publishEvent({ type: 'signal', to, signal })
      },
      onClose(allSockets, readySockets) {
        const subIds = new Map(subIdsBySocket)
        subIdsBySocket.clear()
        const readySet = new Set(readySockets)
        for (const ws of allSockets) {
          if (!readySet.has(ws)) shutdownSocket(ws, subIds.get(ws))
        }
        envelope.flushBye({
          scope: roomTag ? { transport: 'nostr', tag: roomTag } : undefined,
          hasReadyTargets: readySockets.length > 0,
          onPlain(byeJson) {
            const frame = roomTag ? buildSignedFrame(roomTag, byeJson) : undefined
            for (const ws of readySockets) shutdownSocket(ws, subIds.get(ws), frame)
          },
          onEncrypted(boxed) {
            const frame = roomTag ? buildSignedFrame(roomTag, toBase64Url(boxed)) : undefined
            for (const ws of readySockets) shutdownSocket(ws, subIds.get(ws), frame)
          },
          onDoneNoBye() {
            for (const ws of readySockets) shutdownSocket(ws, subIds.get(ws))
          }
        })
      }
    })

    return pool.session
  }
}
