import { propagateRoomCrypto } from './crypto.js'
import { maxSignalSdpChars } from './limits.js'
import { reportAsyncError } from './listeners.js'

/** Individual ICE candidate entry carried inside a Trickle ICE `'ice'` signal. */
export interface IceCandidatePayload {
  /** SDP candidate attribute string (`''` signals end-of-candidates). */
  readonly candidate: string
  /** Optional media stream identification tag. */
  readonly sdpMid?: string | null
  /** Optional zero-based media description index. */
  readonly sdpMLineIndex?: number | null
}

/** Discovery supplies peer IDs. Only the two endpoints interpret the signal payload. */
export type Signal =
  | { kind: 'need'; previous: number | null }
  | { kind: 'offer' | 'answer'; attempt: number; sdp: string }
  | { kind: 'ice'; attempt: number; candidates: readonly IceCandidatePayload[] }

/** Connection state reported by a signaling adapter. */
export type SignalingState = 'connecting' | 'online' | 'offline' | 'closed'

/** Structured error codes that a signaling adapter may report via `Discovery.error`. */
export type SignalingErrorCode = 'decrypt-failed' | 'clock-skew' | 'signaling-error'

/** Callbacks and room metadata passed by `joinRoom()` into a `Signaling` adapter factory. */
export interface Discovery {
  /** Application namespace isolating rooms across apps. */
  readonly appId: string
  /** Room name. */
  readonly room: string
  /** Local peer ID (UUID v4). */
  readonly self: string
  /** Optional shared room password, if configured in `joinRoom()`. */
  readonly password?: string
  /** Publish the current list of remote peer IDs present in the room. */
  roster(ids: readonly string[]): void
  /** Deliver an incoming signaling message from a peer already in the roster. */
  receive(from: string, signal: Signal): void
  /** Report a signaling state transition (with an optional human-readable reason). */
  status(state: SignalingState, reason?: string): void
  /** Optional: report a structured signaling error (e.g. `'decrypt-failed'`, `'clock-skew'`, or `'signaling-error'`). */
  error?(code: SignalingErrorCode, message?: string): void
}

/** Active signaling handle returned by a `Signaling` adapter factory. */
export interface SignalingSession {
  /** Set `true` if this adapter supports incremental Trickle ICE (`{ kind: 'ice' }`) messages. */
  readonly trickle?: boolean
  /**
   * Optional per-peer reachability check for composite adapters (such as `withLocalTabs`) whose
   * outer `SignalingState` reflects a primary transport while secondary local transports remain online.
   */
  canReach?(peerId: string): boolean
  /** Send a signal to a peer. Return `true` if accepted, or `false` if signaling is unavailable. */
  send(to: string, signal: Signal): boolean
  /** Shut down the signaling adapter and release all sockets/timers. */
  close(): void
}

/** Factory function that connects a room to a discovery and SDP exchange transport. */
export type Signaling = (discovery: Discovery) => SignalingSession

/** Constructor signature for custom or headless `WebSocket` implementations. */
export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocket

/** @internal */
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** @internal */
export const maxAttemptNumber = 0x7fffffff

/** Check whether a value is a lowercase hyphenated UUID string. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value)
}

/**
 * Generate an RFC 4122 v4 UUID even in non-secure contexts (e.g. plain HTTP LAN) where crypto.randomUUID is absent.
 * @internal
 */
export function randomUuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Deterministic 64-bit hex hash (works even in non-secure contexts such as file://).
 * @internal
 */
export function namespaceHash(input: string): string {
  let h1 = 0xdeadbeef ^ input.length
  let h2 = 0x41c6ce57 ^ input.length
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
}

function isIceCandidatePayload(value: unknown): value is IceCandidatePayload {
  if (!value || typeof value !== 'object') return false
  const c = value as Record<string, unknown>
  if (typeof c.candidate !== 'string' || c.candidate.length > 1024) return false
  if (
    c.sdpMid !== undefined &&
    c.sdpMid !== null &&
    (typeof c.sdpMid !== 'string' || c.sdpMid.length > 64)
  )
    return false
  if (
    c.sdpMLineIndex !== undefined &&
    c.sdpMLineIndex !== null &&
    (typeof c.sdpMLineIndex !== 'number' ||
      !Number.isSafeInteger(c.sdpMLineIndex) ||
      c.sdpMLineIndex < 0 ||
      c.sdpMLineIndex > 65535)
  )
    return false
  return true
}

/** Type guard validating a parsed signaling payload (`need`, `offer`, `answer`, or `ice`). */
export function isSignal(value: unknown): value is Signal {
  if (!value || typeof value !== 'object') return false
  if (!('kind' in value)) return false
  if (value.kind === 'need') {
    return (
      'previous' in value &&
      (value.previous === null ||
        (typeof value.previous === 'number' &&
          Number.isSafeInteger(value.previous) &&
          value.previous > 0 &&
          value.previous <= maxAttemptNumber))
    )
  }
  if (value.kind === 'ice') {
    return (
      'attempt' in value &&
      typeof value.attempt === 'number' &&
      Number.isSafeInteger(value.attempt) &&
      value.attempt > 0 &&
      value.attempt <= maxAttemptNumber &&
      'candidates' in value &&
      Array.isArray(value.candidates) &&
      value.candidates.length > 0 &&
      value.candidates.length <= 32 &&
      value.candidates.every(isIceCandidatePayload)
    )
  }
  return (
    (value.kind === 'offer' || value.kind === 'answer') &&
    'attempt' in value &&
    typeof value.attempt === 'number' &&
    Number.isSafeInteger(value.attempt) &&
    value.attempt > 0 &&
    value.attempt <= maxAttemptNumber &&
    'sdp' in value &&
    typeof value.sdp === 'string' &&
    value.sdp.length <= maxSignalSdpChars
  )
}

const localMdnsCandidatePattern =
  /^(?:a=)?candidate:\S+ (\d+) udp \d+ [a-z0-9.-]+\.local (\d+) typ host(?: |$)/i

/** Add a fallback for co-located endpoints when multicast DNS is unavailable.
 * Preserve the original candidate and its priority. Never transmit this local hint.
 */
export function withLoopbackFallback<T extends Signal>(signal: T): T {
  if (signal.kind === 'need') return signal
  if (signal.kind === 'ice') {
    let index = 0
    const out: IceCandidatePayload[] = []
    for (const item of signal.candidates) {
      out.push(item)
      const match = localMdnsCandidatePattern.exec(item.candidate)
      if (match) {
        out.push({
          candidate: `candidate:mp${++index} ${match[1]} udp 1 127.0.0.1 ${match[2]} typ host`,
          ...(item.sdpMid !== undefined ? { sdpMid: item.sdpMid } : {}),
          ...(item.sdpMLineIndex !== undefined ? { sdpMLineIndex: item.sdpMLineIndex } : {})
        })
      }
    }
    return index ? ({ ...signal, candidates: out } as T) : signal
  }
  const eol = signal.sdp.includes('\r\n') ? '\r\n' : '\n'
  let index = 0
  const lines: string[] = []
  for (const line of signal.sdp.split(eol)) {
    lines.push(line)
    const match = /^a=candidate:\S+ (\d+) udp \d+ [a-z0-9.-]+\.local (\d+) typ host(?: |$)/i.exec(
      line
    )
    if (match)
      lines.push(`a=candidate:mp${++index} ${match[1]} udp 1 127.0.0.1 ${match[2]} typ host`)
  }
  return index ? { ...signal, sdp: lines.join(eol) } : signal
}

/**
 * Decorate any `Signaling` adapter to observe per-session `SignalingState` transitions
 * (`'connecting'`, `'online'`, `'offline'`, `'closed'`) without altering `Room` or `Discovery`.
 *
 * - Deduplicates repeated consecutive states and isolates callback errors via `reportError`.
 * - Preserves `trickle` and `canReach` on the underlying `SignalingSession`.
 */
export function observeSignaling(
  adapter: Signaling,
  onChange: (state: SignalingState, reason?: string) => void
): Signaling {
  if (typeof adapter !== 'function') {
    throw new TypeError('Expected a signaling adapter function')
  }
  if (typeof onChange !== 'function') {
    throw new TypeError('Expected an onChange callback function')
  }
  return (discovery: Discovery): SignalingSession => {
    let lastState: SignalingState | undefined
    let closed = false

    const emit = (state: SignalingState, reason?: string) => {
      if (state === lastState) return
      lastState = state
      try {
        onChange(state, reason)
      } catch (error) {
        reportAsyncError(error)
      }
    }

    const childDiscovery: Discovery = {
      ...discovery,
      status(state, reason) {
        if (closed) return
        emit(state, reason)
        discovery.status(state, reason)
      }
    }
    propagateRoomCrypto(childDiscovery, discovery)
    const session = adapter(childDiscovery)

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
