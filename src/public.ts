import { combineSignaling, withLocalTabsInternal } from './combine.js'
import { mqttSignaling } from './mqtt.js'
import { nostrSignaling } from './nostr.js'
import type {
  Discovery,
  Signaling,
  SignalingSession,
  SignalingState,
  WebSocketConstructor
} from './signaling.js'
import { optionalWsSignaling } from './ws.js'

const maxOptionalWsUrls = 8
const maxRawWsUrlItems = 64
const defaultWsHandshakeTimeoutMs = 4_000
const defaultPublicHandshakeTimeoutMs = 10_000

export type PublicTransportKind = 'ws' | 'mqtt' | 'nostr' | 'tabs'

export interface PublicTransportEvent {
  readonly transport: PublicTransportKind
  /** Normalized WebSocket relay URL when `transport === 'ws'`. */
  readonly url?: string
  readonly state: SignalingState
  readonly reason?: string
}

export interface PublicSignalingOptions {
  /**
   * Optional opportunistic WebSocket signaling URL(s) (`ws://` or `wss://`, max 8 unique URLs)
   * tried in parallel alongside public relays for low-latency discovery and instant rosters.
   * Empty array `[]` or `undefined` skips WebSocket relays.
   * Any unreachable or rejected (`403` / quota / blocked) URL closes silently without reconnect storms.
   */
  wsUrls?: string | readonly string[]
  /**
   * Public MQTT-over-WebSocket broker URLs, `true` for `defaultMqttRelays`, or `false` to disable MQTT.
   * @default true
   */
  mqtt?: boolean | readonly string[]
  /**
   * Public port-443 Nostr relay URLs, `true` for `defaultNostrRelays`, or `false` to disable Nostr.
   * @default true
   */
  nostr?: boolean | readonly string[]
  /**
   * Wrap the network transports with `withLocalTabs(...)` for instant same-browser tab discovery
   * while keeping `room.signalingState` tied to network connectivity.
   * @default true
   */
  localTabs?: boolean
  /**
   * Encrypt `wsUrls` signaling payloads end-to-end with AES-256-GCM when a room `password` is set.
   * (MQTT and Nostr always require `crypto.subtle` encryption when `password` is set.)
   * @default true
   */
  wsEncrypt?: boolean
  /**
   * Derive room topics/keys cryptographically from `password` across all enabled transports
   * so room activity is hidden on relays (requires a room `password`).
   * @default false
   */
  privateTopic?: boolean
  /** Optional application namespace override forwarded to MQTT and Nostr relays. */
  appId?: string
  /** Handshake timeout in milliseconds for opportunistic `wsUrls` relays. @default 4000 */
  wsHandshakeTimeoutMs?: number
  /** Handshake timeout in milliseconds for MQTT and Nostr relays. @default 10000 */
  handshakeTimeoutMs?: number
  /** Optional custom `WebSocket` constructor forwarded to WS, MQTT, and Nostr transports. */
  WebSocket?: WebSocketConstructor
  /**
   * Optional per-transport lifecycle observer (`'ws'`, `'mqtt'`, `'nostr'`, and `'tabs'` when
   * `localTabs: true` and `BroadcastChannel` is available). Fires on each child transport's state
   * transitions (`'connecting'`, `'online'`, `'offline'`, `'closed'`).
   *
   * Note: Per the WHATWG WebSocket specification, browsers intentionally hide HTTP status codes
   * (such as `403` origin rejections) and TLS handshake details behind opaque close code `1006`;
   * client-side handshake timeouts and non-`1006` close codes are reported in `reason`.
   */
  onTransportChange?: (event: PublicTransportEvent) => void
}

function validateTimeoutMs(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new RangeError(`Invalid ${label}`)
  }
}

function notifyTransport(
  callback: (event: PublicTransportEvent) => void,
  event: PublicTransportEvent
): void {
  try {
    callback(event)
  } catch (error) {
    if (typeof globalThis.reportError === 'function') {
      globalThis.reportError(error)
    } else {
      queueMicrotask(() => {
        throw error
      })
    }
  }
}

function observeTransport(
  adapter: Signaling,
  transport: PublicTransportKind,
  onTransportChange: (event: PublicTransportEvent) => void,
  url?: string
): Signaling {
  return (discovery: Discovery): SignalingSession => {
    let lastState: SignalingState | undefined
    let closed = false

    const emit = (state: SignalingState, reason?: string) => {
      if (state === lastState) return
      lastState = state
      notifyTransport(
        onTransportChange,
        Object.freeze({
          transport,
          ...(url !== undefined ? { url } : {}),
          state,
          ...(reason !== undefined ? { reason } : {})
        })
      )
    }

    const session = adapter({
      ...discovery,
      status(state, reason) {
        if (closed) return
        emit(state, reason)
        discovery.status(state, reason)
      }
    })

    if (!closed && lastState === undefined) {
      emit('connecting')
    }

    return {
      ...(session.trickle !== undefined ? { trickle: session.trickle } : {}),
      ...(session.canReach ? { canReach: (peerId: string) => session.canReach!(peerId) } : {}),
      send: (to, signal) => session.send(to, signal),
      close() {
        if (closed) return
        closed = true
        session.close()
        emit('closed')
      }
    }
  }
}

function normalizeWsUrls(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) return []
  if (typeof raw === 'string') {
    if (raw.length === 0) throw new TypeError('Invalid WebSocket signaling URL')
    return normalizeWsUrls([raw])
  }
  if (!Array.isArray(raw)) {
    throw new TypeError('wsUrls must be a URL string or an array of URL strings')
  }
  if (raw.length > maxRawWsUrlItems) {
    throw new RangeError(`Too many wsUrls (max ${maxOptionalWsUrls} unique URLs)`)
  }
  const deduped = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new TypeError('Invalid WebSocket signaling URL')
    }
    let parsed: URL
    try {
      parsed = new URL(item)
    } catch {
      throw new TypeError('Invalid WebSocket signaling URL')
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new TypeError('WebSocket signaling URL must use ws: or wss:')
    }
    deduped.add(parsed.toString())
    if (deduped.size > maxOptionalWsUrls) {
      throw new RangeError(`Too many wsUrls (max ${maxOptionalWsUrls} unique URLs)`)
    }
  }
  return [...deduped]
}

/**
 * Out-of-the-box composite signaling combining public MQTT + port-443 Nostr relays,
 * same-browser `BroadcastChannel` local tabs (`withLocalTabs`), and zero or more
 * app-supplied opportunistic WebSocket relays (`wsUrls`).
 */
export function publicSignaling(options: PublicSignalingOptions = {}): Signaling {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Invalid publicSignaling options')
  }
  const {
    wsUrls,
    mqtt = true,
    nostr = true,
    localTabs = true,
    wsEncrypt = true,
    privateTopic = false,
    appId,
    wsHandshakeTimeoutMs = defaultWsHandshakeTimeoutMs,
    handshakeTimeoutMs = defaultPublicHandshakeTimeoutMs,
    WebSocket: WsCtor,
    onTransportChange
  } = options

  if (typeof localTabs !== 'boolean') throw new TypeError('Invalid localTabs option')
  if (typeof wsEncrypt !== 'boolean') throw new TypeError('Invalid wsEncrypt option')
  if (typeof privateTopic !== 'boolean') throw new TypeError('Invalid privateTopic option')
  if (appId !== undefined && (typeof appId !== 'string' || appId.length === 0)) {
    throw new TypeError('Invalid appId option')
  }
  if (WsCtor !== undefined && typeof WsCtor !== 'function') {
    throw new TypeError('Invalid WebSocket constructor')
  }
  if (onTransportChange !== undefined && typeof onTransportChange !== 'function') {
    throw new TypeError('Invalid onTransportChange callback')
  }
  if (mqtt !== true && mqtt !== false && !Array.isArray(mqtt)) {
    throw new TypeError('mqtt option must be a boolean or an array of broker URLs')
  }
  if (nostr !== true && nostr !== false && !Array.isArray(nostr)) {
    throw new TypeError('nostr option must be a boolean or an array of relay URLs')
  }
  if (mqtt === false && nostr === false) {
    throw new RangeError(
      'publicSignaling requires at least one public relay transport (mqtt or nostr)'
    )
  }
  validateTimeoutMs(wsHandshakeTimeoutMs, 'wsHandshakeTimeoutMs')
  validateTimeoutMs(handshakeTimeoutMs, 'handshakeTimeoutMs')

  const normalizedWsUrls = normalizeWsUrls(wsUrls)
  const adapters: Signaling[] = []
  const maybeObserve = (adapter: Signaling, kind: PublicTransportKind, url?: string): Signaling =>
    onTransportChange ? observeTransport(adapter, kind, onTransportChange, url) : adapter

  for (const url of normalizedWsUrls) {
    adapters.push(
      maybeObserve(
        optionalWsSignaling(url, {
          handshakeTimeoutMs: wsHandshakeTimeoutMs,
          encrypt: wsEncrypt,
          privateTopic,
          ...(WsCtor !== undefined ? { WebSocket: WsCtor } : {})
        }),
        'ws',
        url
      )
    )
  }

  if (mqtt !== false) {
    adapters.push(
      maybeObserve(
        mqttSignaling({
          ...(Array.isArray(mqtt) ? { urls: mqtt } : {}),
          ...(appId !== undefined ? { appId } : {}),
          privateTopic,
          handshakeTimeoutMs,
          ...(WsCtor !== undefined ? { WebSocket: WsCtor } : {})
        }),
        'mqtt'
      )
    )
  }

  if (nostr !== false) {
    adapters.push(
      maybeObserve(
        nostrSignaling({
          ...(Array.isArray(nostr) ? { urls: nostr } : {}),
          ...(appId !== undefined ? { appId } : {}),
          privateTopic,
          handshakeTimeoutMs,
          ...(WsCtor !== undefined ? { WebSocket: WsCtor } : {})
        }),
        'nostr'
      )
    )
  }

  const network = combineSignaling(...adapters)
  const pooledNetwork: Signaling = (discovery: Discovery): SignalingSession => {
    let lastErrorMessage: string | undefined
    return network({
      ...discovery,
      status(state, reason) {
        discovery.status(state, reason)
        if (state === 'offline') {
          discovery.error?.(
            'signaling-error',
            reason ?? lastErrorMessage ?? 'Public signaling disconnected'
          )
        }
      },
      error(code, message) {
        if (code === 'signaling-error') {
          if (message) lastErrorMessage = message
          return
        }
        discovery.error?.(code, message)
      }
    })
  }
  return localTabs
    ? withLocalTabsInternal(
        pooledNetwork,
        onTransportChange ? (tabs) => observeTransport(tabs, 'tabs', onTransportChange) : undefined
      )
    : pooledNetwork
}
