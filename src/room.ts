import { attachRoomCrypto, createRoomCrypto, toBase64Url } from './crypto.js'
import { isValidPeerIdentity, type PeerIdentity } from './identity.js'
import { createListeners, reportAsyncError } from './listeners.js'
import {
  createPeerLink,
  maxTrickleCandidates,
  streamTagPattern,
  type PeerLink,
  type PeerLinkDropEvent
} from './peer-link.js'
import { createSessionReclaim } from './room-reclaim.js'
import {
  isSignal,
  randomUuid,
  withLoopbackFallback,
  type Discovery,
  type IceCandidatePayload,
  type Signal,
  type Signaling,
  type SignalingErrorCode,
  type SignalingSession,
  type SignalingState
} from './signaling.js'

interface RoomInternals {
  isClosed(): boolean
  onClose(fn: () => void): () => void
  getRemoteStreams(): Array<[string, MediaStream, PeerStreamMeta]>
  isLocalStreamRegistered(stream: MediaStream, to?: string): boolean
}

const roomInternals = new WeakMap<Room, RoomInternals>()

/** @internal */
export function isRoomClosed(room: Room): boolean {
  const internal = roomInternals.get(room)
  return internal ? internal.isClosed() : room.signalingState === 'closed'
}

/** @internal */
export function onRoomClose(room: Room, fn: () => void): () => void {
  const internal = roomInternals.get(room)
  if (!internal) {
    if (room.signalingState === 'closed') {
      fn()
      return () => {}
    }
    if (typeof room.onSignalingChange !== 'function') return () => {}
    let active = true
    let off: (() => void) | undefined
    const unsubscribe = () => {
      if (!active) return
      active = false
      if (typeof off === 'function') off()
    }
    off = room.onSignalingChange((state) => {
      if (state === 'closed' && active) {
        unsubscribe()
        fn()
      }
    })
    if (!active && typeof off === 'function') off()
    return unsubscribe
  }
  return internal.onClose(fn)
}

/** @internal */
export function getRoomRemoteStreams(room: Room): Array<[string, MediaStream, PeerStreamMeta]> {
  return roomInternals.get(room)?.getRemoteStreams() ?? []
}

/** @internal */
export function isRoomStreamRegistered(room: Room, stream: MediaStream, to?: string): boolean {
  const internal = roomInternals.get(room)
  return internal ? internal.isLocalStreamRegistered(stream, to) : true
}

/** @internal */
export function bindRoomLifecycle(
  room: Room,
  onShutdown: () => void
): { readonly signal: AbortSignal; readonly isClosed: () => boolean; close(): void } {
  const controller = new AbortController()
  let closed = isRoomClosed(room)
  let offClose: (() => void) | undefined

  const close = () => {
    if (closed) return
    closed = true
    offClose?.()
    offClose = undefined
    controller.abort()
    onShutdown()
  }

  if (closed) {
    controller.abort()
    onShutdown()
  } else {
    const stop = onRoomClose(room, close)
    if (closed) stop()
    else offClose = stop
  }

  return {
    signal: controller.signal,
    isClosed: () => closed,
    close
  }
}

/** Built-in Cloudflare and Google public STUN servers used by default. */
export const defaultIceServers: readonly RTCIceServer[] = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun1.l.google.com:19302' })
])

/** Delivery guarantee for a packet: fast unordered (`'unreliable'`) or ordered reliable (`'reliable'`). */
export type Delivery = 'unreliable' | 'reliable'

/** Constructor signature for custom or headless WebRTC `RTCPeerConnection` implementations. */
export type RTCPeerConnectionConstructor = new (
  configuration?: RTCConfiguration
) => RTCPeerConnection

export interface RoomOptions {
  /** Signaling adapter used to discover peers and exchange WebRTC setup messages. */
  signaling: Signaling
  /** Application namespace isolating rooms across different apps. @default 'meshpost' */
  appId?: string
  /**
   * Optional non-empty shared room secret. Enables mandatory DTLS-fingerprint-bound `PeerLink`
   * mutual `HMAC-SHA256` authentication before any data, state, identity, reclaim token, or media
   * flows, plus `AES-256-GCM` encryption across all built-in signaling adapters (`privateTopic: true`
   * by default). Requires `crypto.subtle` and an RFC 8122-compliant WebRTC stack (see `SECURITY.md`).
   * Prefer a 128-bit random secret from `generateRoomSecret()`.
   */
  password?: string
  /** Custom WebRTC configuration. Keeps `defaultIceServers` unless `iceServers` is specified. */
  rtcConfig?: RTCConfiguration
  /** Additional TURN (or STUN) servers appended to `rtcConfig.iceServers` or `defaultIceServers`. */
  turnConfig?: readonly RTCIceServer[]
  /** Max time in milliseconds per connection attempt before retrying. @default 35000 */
  handshakeTimeoutMs?: number
  /** Soft cap in milliseconds for ICE candidate gathering on non-trickle adapters (such as `manualSignaling()`). @default 2500 */
  iceGatheringTimeoutMs?: number
  /** Maximum simultaneous peer connections in this room. @default 32 */
  maxPeers?: number
  /** Optional persistent WebCrypto ECDSA P-256 identity proven to peers over each WebRTC link. */
  identity?: PeerIdentity
  /**
   * Optional custom `RTCPeerConnection` constructor for headless runtimes (such as Node.js 22+) or tests.
   * Security requirement: for password-protected rooms and DTLS-bound `PeerIdentity` verification, the
   * injected WebRTC stack MUST enforce RFC 8122 DTLS certificate fingerprint verification against SDP
   * `a=fingerprint:` in both DTLS roles (native browsers and CI-verified pinned `werift@0.29.3`;
   * `werift@0.22.2` has a confirmed RFC 8122 defect, and other `werift` versions are excluded from
   * support without individual verification — see `SECURITY.md`).
   */
  RTCPeerConnection?: RTCPeerConnectionConstructor
}

export interface SendOptions {
  /** Optional target peer ID. Omit to broadcast to all connected peers. */
  to?: string
  /** Delivery mode for this packet. @default 'unreliable' */
  delivery?: Delivery
}

/** Immediate per-recipient outcome returned by `room.send()` and `channel.send()`. */
export type SendResult = 'accepted' | 'unavailable' | 'busy' | 'too-large'

/** Network path used by an active peer connection. */
export type PeerRoute = 'direct' | 'relay' | 'unknown'

/** Read-only connection statistics snapshot returned by `room.getStats()`. */
export interface PeerStats {
  /** Current round-trip ping in whole milliseconds, or `null` if not measured yet. */
  readonly rttMs: number | null
  /** `'direct'` for peer-to-peer, `'relay'` through a TURN server, or `'unknown'`. */
  readonly route: PeerRoute
  /** Total app payload bytes sent on this connection across both delivery modes. */
  readonly bytesSent: number
  /** Total app payload bytes received on this connection across both delivery modes. */
  readonly bytesReceived: number
  /** Bytes currently queued in the unreliable send buffer. */
  readonly bufferedUnreliable: number
  /** Bytes currently queued in the reliable send buffer. */
  readonly bufferedReliable: number
}

/** Structured error codes emitted via `room.onError()`. */
export type RoomErrorCode =
  | 'room-full'
  | 'ice-failed'
  | 'media-error'
  | 'auth-failed'
  | SignalingErrorCode

/** Structured diagnostic error emitted via `room.onError()`. */
export interface RoomError {
  readonly code: RoomErrorCode
  readonly message: string
  readonly peerId?: string
}

/** Options for subscribing to room or channel events. */
export interface ListenOptions {
  /** Automatically unsubscribe after the listener is invoked once. */
  once?: boolean
  /** Automatically unsubscribe when the given AbortSignal aborts. */
  signal?: AbortSignal
}

/** Options passed to `room.addStream(stream, options)`. */
export interface AddStreamOptions {
  /** Optional target peer ID. Omit to broadcast to all connected and future peers. */
  to?: string
  /** Optional semantic stream tag (`1..32` ASCII characters `[a-zA-Z0-9._-]`, e.g. `'voice'`, `'screen'`). */
  tag?: string
}

/** Options passed to `room.removeStream(stream, options)`. */
export interface RemoveStreamOptions {
  /** Optional target peer ID. Omit to detach from broadcast. */
  to?: string
}

/** Metadata describing an incoming remote `MediaStream` in `onPeerStream` and `onPeerStreamEnd`. */
export interface PeerStreamMeta {
  /** Semantic tag passed to `addStream(stream, { tag })` by the sender, if any. */
  readonly tag?: string
}

export interface Room {
  /** Local peer ID (random UUID v4). A page reload creates a new peer ID. */
  readonly id: string
  /** Local verified `userId` when `options.identity` was provided, or `null` if anonymous. */
  readonly userId: string | null
  /** Snapshot array of currently connected remote peer IDs. */
  readonly peers: readonly string[]
  /** Current state of the signaling adapter. */
  readonly signalingState: SignalingState
  /** Return the cryptographically verified `userId` of a connected remote peer, or `null` if anonymous or disconnected. */
  peerUserId(peerId: string): string | null
  /** Send a binary packet (max 16 KiB) synchronously. Returns a per-recipient result map. */
  send(bytes: Uint8Array, options?: SendOptions): ReadonlyMap<string, SendResult>
  /** Read current ping, route, byte counts, and buffer sizes for a connected peer, or `null` if unavailable. */
  getStats(peerId: string): Promise<PeerStats | null>
  /** Subscribe to incoming binary packets. Returns an unsubscribe function. */
  onPacket(
    fn: (from: string, bytes: Uint8Array, delivery: Delivery) => void,
    options?: ListenOptions
  ): () => void
  /** Subscribe to send-buffer drain events (fires after `'busy'` clears). Returns an unsubscribe function. */
  onDrain(fn: (id: string, delivery: Delivery) => void, options?: ListenOptions): () => void
  /** Subscribe to peer connection events. Returns an unsubscribe function. */
  onPeerJoin(fn: (id: string) => void, options?: ListenOptions): () => void
  /** Subscribe to peer disconnection events. Returns an unsubscribe function. */
  onPeerLeave(fn: (id: string) => void, options?: ListenOptions): () => void
  /** Subscribe to future signaling state changes. Returns an unsubscribe function. */
  onSignalingChange(
    fn: (state: SignalingState, reason?: string) => void,
    options?: ListenOptions
  ): () => void
  /** Subscribe to structured room and signaling errors. Returns an unsubscribe function. */
  onError(fn: (error: RoomError) => void, options?: ListenOptions): () => void
  /** Attach a local MediaStream to all connected/future peers (broadcast), or selectively to one peer (`to`), optionally carrying a semantic `tag`. */
  addStream(stream: MediaStream, toOrOptions?: string | AddStreamOptions): void
  /** Detach a previously added local MediaStream from broadcast (`to` omitted) or from one peer (`to`). Does not stop local tracks. */
  removeStream(stream: MediaStream, toOrOptions?: string | RemoveStreamOptions): void
  /** Hot-swap a track inside an already-added local MediaStream via `RTCRtpSender.replaceTrack()` without SDP renegotiation. Does not stop `oldTrack`. */
  replaceStreamTrack(
    stream: MediaStream,
    oldTrack: MediaStreamTrack,
    newTrack: MediaStreamTrack
  ): Promise<void>
  /** Subscribe to incoming remote MediaStreams. Fires strictly after `onPeerJoin`. */
  onPeerStream(
    fn: (peerId: string, stream: MediaStream, meta: PeerStreamMeta) => void,
    options?: ListenOptions
  ): () => void
  /** Subscribe to remote MediaStream removals (explicit removal or peer disconnect). */
  onPeerStreamEnd(
    fn: (peerId: string, stream: MediaStream, meta: PeerStreamMeta) => void,
    options?: ListenOptions
  ): () => void
  /** Leave the room, notify peers, and close all connections. Safe to call more than once. */
  leave(): void
}

const establishTimeout = 35_000
const gatherTimeoutDefault = 2_500
const maxPeersDefault = 32
const maxPendingPeersCap = 32
const maxAdvertisedOverflow = 256
const maxRejectedFull = 512
type Timer = ReturnType<typeof setTimeout>

interface Peer {
  readonly id: string
  readonly addedAt: number
  advertised: boolean
  receivedSignal: boolean
  previous: number | null
  failures: number
  iceFailedReported?: boolean
  authFailedReported?: boolean
  earlyIce?: { attempt: number; candidates: IceCandidatePayload[] }
  retry?: Timer
  link?: PeerLink
}

function parseStreamTarget(
  toOrOptions: string | AddStreamOptions | RemoveStreamOptions | undefined,
  allowTag: boolean
): { readonly to?: string; readonly tag?: string } {
  if (typeof toOrOptions === 'string') return { to: toOrOptions }
  if (toOrOptions === undefined) return {}
  if (!toOrOptions || typeof toOrOptions !== 'object' || Array.isArray(toOrOptions)) {
    throw new TypeError(allowTag ? 'Invalid addStream options' : 'Invalid removeStream options')
  }
  if (toOrOptions.to !== undefined && typeof toOrOptions.to !== 'string') {
    throw new TypeError('Invalid target peer ID')
  }
  const tag = allowTag ? (toOrOptions as AddStreamOptions).tag : undefined
  if (tag !== undefined && (typeof tag !== 'string' || !streamTagPattern.test(tag))) {
    throw new TypeError('Invalid stream tag')
  }
  return {
    ...(toOrOptions.to !== undefined ? { to: toOrOptions.to } : {}),
    ...(tag !== undefined ? { tag } : {})
  }
}

/** Generate a cryptographically random 128-bit room secret (22 base64url characters). */
export function generateRoomSecret(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)))
}

/** Start discovery immediately. Membership becomes observable as peer links open. */
export function joinRoom(name: string, options: RoomOptions): Room {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name))
    throw new TypeError('Invalid room name')
  const appId = options.appId ?? 'meshpost'
  if (typeof appId !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(appId))
    throw new TypeError('Invalid appId')
  const password = options.password
  if (password !== undefined && (typeof password !== 'string' || password.length === 0))
    throw new TypeError('Invalid password')
  const timeout = options.handshakeTimeoutMs ?? establishTimeout
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647)
    throw new RangeError('Invalid handshake timeout')
  const gatherTimeout =
    options.iceGatheringTimeoutMs ??
    Math.min(gatherTimeoutDefault, Math.max(1, Math.floor(timeout / 2)))
  if (!Number.isSafeInteger(gatherTimeout) || gatherTimeout <= 0 || gatherTimeout > 2_147_483_647)
    throw new RangeError('Invalid ICE gathering timeout')
  const maxPeers = options.maxPeers ?? maxPeersDefault
  if (!Number.isSafeInteger(maxPeers) || maxPeers <= 0)
    throw new RangeError('Invalid maxPeers limit')
  const identity = options.identity
  if (identity !== undefined && !isValidPeerIdentity(identity))
    throw new TypeError('Expected a valid PeerIdentity')
  if (options.RTCPeerConnection !== undefined && typeof options.RTCPeerConnection !== 'function')
    throw new TypeError('Invalid RTCPeerConnection constructor')
  const PeerConnection: RTCPeerConnectionConstructor | undefined =
    options.RTCPeerConnection ?? globalThis.RTCPeerConnection
  if (typeof PeerConnection !== 'function') {
    throw new Error(
      'RTCPeerConnection is not available in this runtime; pass options.RTCPeerConnection'
    )
  }
  const baseIceServers = options.rtcConfig?.iceServers ?? defaultIceServers
  const rtcConfig: RTCConfiguration = {
    ...options.rtcConfig,
    iceServers: [...baseIceServers, ...(options.turnConfig ?? [])]
  }
  // Fail fast on malformed browser RTC configuration instead of retrying silently.
  new PeerConnection(rtcConfig).close()

  // Fail fast in non-secure contexts when password protection is requested, and derive the
  // room master key once for all signaling adapters and PeerLink mutual authentication.
  const roomCrypto = password !== undefined ? createRoomCrypto(password, appId, name) : undefined
  const peerAuthKeyPromise = roomCrypto ? roomCrypto.derivePeerAuthKey() : undefined
  const maxPendingPeers = Math.min(maxPeers, maxPendingPeersCap)

  const needsRelay = rtcConfig.iceTransportPolicy === 'relay'
  const hasTurn =
    rtcConfig.iceServers?.some((server) => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
      return urls.some((u) => /^turns?:/i.test(u))
    }) ?? false

  const self = randomUuid()
  const peers = new Map<string, Peer>()
  const advertisedOverflow = new Set<string>()
  const rejectedFull = new Set<string>()
  const joins = createListeners<[string]>()
  const leaves = createListeners<[string]>()
  const packets = createListeners<[string, Uint8Array, Delivery]>()
  const drains = createListeners<[string, Delivery]>()
  const status = createListeners<[SignalingState, string?]>()
  const errors = createListeners<[RoomError]>()
  const peerStreamListeners = createListeners<[string, MediaStream, PeerStreamMeta]>()
  const peerStreamEndListeners = createListeners<[string, MediaStream, PeerStreamMeta]>()
  let state: SignalingState = 'connecting'
  // Start attempt numbers from an unpredictable positive offset so observers cannot guess them.
  let nextAttempt = (crypto.getRandomValues(new Uint32Array(1))[0]! & 0x0fffffff) + 1
  let stopped = false
  let signaling: SignalingSession | undefined
  let useTrickle = false

  const reclaim = createSessionReclaim({
    appId,
    roomName: name,
    self,
    roomCrypto,
    isStopped: () => stopped,
    sendUnloadLeaveNotices() {
      for (const peer of peers.values()) {
        peer.link?.sendUnloadLeave()
      }
    }
  })

  // Room-level desired local streams & tags (link-level SDP/senders live inside PeerLink).
  const broadcastStreams = new Set<MediaStream>()
  const peerStreams = new Map<string, Set<MediaStream>>()
  const localStreamTags = new Map<MediaStream, string>()
  const streamReplaceQueues = new WeakMap<MediaStream, Promise<void>>()

  const desiredStreamsFor = (peerId: string): Set<MediaStream> => {
    const set = new Set<MediaStream>(broadcastStreams)
    const targeted = peerStreams.get(peerId)
    if (targeted) {
      for (const s of targeted) set.add(s)
    }
    return set
  }

  const isStreamRegistered = (stream: MediaStream): boolean => {
    if (broadcastStreams.has(stream)) return true
    for (const set of peerStreams.values()) {
      if (set.has(stream)) return true
    }
    return false
  }

  const extendedGather =
    options.iceGatheringTimeoutMs === undefined
      ? Math.min(10_000, Math.floor(timeout / 2))
      : gatherTimeout

  const prepareRemoteSdp = (signal: Extract<Signal, { kind: 'offer' | 'answer' }>) =>
    rtcConfig.iceTransportPolicy === 'relay' ? signal.sdp : withLoopbackFallback(signal).sdp

  const prepareRemoteCandidates = (signal: Extract<Signal, { kind: 'ice' }>) =>
    rtcConfig.iceTransportPolicy === 'relay'
      ? signal.candidates
      : withLoopbackFallback(signal).candidates

  const canReachPeer = (id: string): boolean => {
    if (!signaling) return false
    return typeof signaling.canReach === 'function' ? signaling.canReach(id) : state === 'online'
  }

  const countPeers = () => {
    let readyCount = 0
    let pendingCount = 0
    for (const p of peers.values()) {
      if (p.link?.ready) readyCount++
      else pendingCount++
    }
    return { readyCount, pendingCount }
  }

  const markRejectedFull = (id: string): boolean => {
    if (rejectedFull.has(id)) return false
    if (rejectedFull.size >= maxRejectedFull) {
      const oldest = rejectedFull.values().next().value
      if (oldest !== undefined) rejectedFull.delete(oldest)
    }
    rejectedFull.add(id)
    return true
  }

  const queueOverflow = (id: string) => {
    if (advertisedOverflow.has(id)) {
      advertisedOverflow.delete(id)
      advertisedOverflow.add(id)
      return
    }
    if (advertisedOverflow.size >= maxAdvertisedOverflow) {
      const oldest = advertisedOverflow.values().next().value
      if (oldest !== undefined) advertisedOverflow.delete(oldest)
    }
    advertisedOverflow.add(id)
  }

  const findEvictablePendingPeer = (
    allowFailingSignaled: boolean,
    allowAnyPending = false,
    excludeId?: string
  ): Peer | undefined => {
    let bestSilent: Peer | undefined
    let bestFailing: Peer | undefined
    let bestOther: Peer | undefined
    for (const p of peers.values()) {
      if (p.link?.ready || p.id === excludeId) continue
      if (!p.receivedSignal) {
        if (
          !bestSilent ||
          p.failures > bestSilent.failures ||
          (p.failures === bestSilent.failures && p.addedAt < bestSilent.addedAt)
        ) {
          bestSilent = p
        }
      } else if (allowFailingSignaled && p.failures > 0) {
        if (
          !bestFailing ||
          p.failures > bestFailing.failures ||
          (p.failures === bestFailing.failures && p.addedAt < bestFailing.addedAt)
        ) {
          bestFailing = p
        }
      } else if (allowAnyPending) {
        if (
          !bestOther ||
          p.failures > bestOther.failures ||
          (p.failures === bestOther.failures && p.addedAt < bestOther.addedAt)
        ) {
          bestOther = p
        }
      }
    }
    return bestSilent ?? bestFailing ?? bestOther
  }

  const evictPendingPeer = (victim: Peer) => {
    clearTimeout(victim.retry)
    delete victim.retry
    const victimLink = victim.link
    if (victimLink) {
      delete victim.link
      victimLink.close({ flushLeave: false })
    }
    peers.delete(victim.id)
    if (victim.advertised) queueOverflow(victim.id)
  }

  const enforcePendingQuota = (excludeId?: string) => {
    while (countPeers().pendingCount > maxPendingPeers) {
      const victim =
        findEvictablePendingPeer(true, true, excludeId) ?? findEvictablePendingPeer(true, true)
      if (!victim) break
      evictPendingPeer(victim)
    }
  }

  const promoteFromOverflow = () => {
    if (stopped || advertisedOverflow.size === 0) return
    let { readyCount, pendingCount } = countPeers()
    if (readyCount >= maxPeers) return
    for (const id of [...advertisedOverflow]) {
      if (pendingCount >= maxPendingPeers) break
      advertisedOverflow.delete(id)
      if (id === self || peers.has(id) || reclaim.isSuperseded(id)) continue
      rejectedFull.delete(id)
      const peer: Peer = {
        id,
        addedAt: Date.now(),
        advertised: true,
        receivedSignal: false,
        previous: null,
        failures: 0
      }
      peers.set(id, peer)
      pendingCount++
      discover(peer)
    }
  }

  function retry(peer: Peer) {
    if (stopped || !canReachPeer(peer.id) || !peer.advertised || peer.retry || peer.link) return
    const base = Math.min(8000, 350 * 2 ** Math.min(peer.failures++, 5))
    const delay = Math.round(base * (0.75 + Math.random() * 0.5))
    peer.retry = setTimeout(() => {
      delete peer.retry
      discover(peer)
    }, delay)
  }

  function finishDrop(
    peer: Peer,
    link: PeerLink,
    endedStreams: ReadonlyArray<readonly [MediaStream, PeerStreamMeta]>,
    wasReady: boolean,
    shouldRetry: boolean,
    error?: PeerLinkDropEvent['error']
  ) {
    if (!peer.advertised) peers.delete(peer.id)
    for (const [stream, meta] of endedStreams) {
      peerStreamEndListeners.fire(peer.id, stream, meta)
    }
    if (wasReady) {
      leaves.fire(peer.id)
      // A ready peer transitioning back to pending must never push pendingCount above maxPendingPeers.
      if (!stopped && peer.advertised) enforcePendingQuota(peer.id)
    }
    if (
      !stopped &&
      !wasReady &&
      peer.advertised &&
      !peer.receivedSignal &&
      advertisedOverflow.size > 0
    ) {
      // Rotate out silent/unresponsive pending peers when waiting peers exist in overflow.
      clearTimeout(peer.retry)
      delete peer.retry
      peers.delete(peer.id)
      queueOverflow(peer.id)
      promoteFromOverflow()
    } else if (shouldRetry && peers.has(peer.id)) {
      retry(peer)
    }
    if (!stopped && (!peer.advertised || wasReady)) {
      promoteFromOverflow()
    }
    if (!stopped && !wasReady && error) {
      const flag = error.code === 'ice-failed' ? 'iceFailedReported' : 'authFailedReported'
      if (!peer[flag]) {
        peer[flag] = true
        errors.fire({ code: error.code, peerId: peer.id, message: error.message })
      }
    }
    void link
  }

  function drop(peer: Peer, link: PeerLink, flushLeave = false, shouldRetry = true) {
    if (peer.link !== link) return
    delete peer.link
    const wasReady = link.ready
    if (link.accepted) peer.previous = link.attempt
    if (peer.earlyIce?.attempt === link.attempt) delete peer.earlyIce
    const endedStreams = link.close({ flushLeave })
    finishDrop(peer, link, endedStreams, wasReady, shouldRetry)
  }

  function negotiate(peer: Peer, attempt: number, remoteOffer?: string) {
    if (stopped || !peer.advertised || !signaling || !peers.has(peer.id)) return
    let activePendingLinks = 0
    for (const p of peers.values()) {
      if (p.link && !p.link.ready && p.id !== peer.id) activePendingLinks++
    }
    if (activePendingLinks >= maxPendingPeers) {
      enforcePendingQuota(peer.id)
      if (!peers.has(peer.id)) return
      let remainingPendingLinks = 0
      for (const p of peers.values()) {
        if (p.link && !p.link.ready && p.id !== peer.id) remainingPendingLinks++
      }
      if (remainingPendingLinks >= maxPendingPeers) return
    }
    clearTimeout(peer.retry)
    delete peer.retry
    let link: PeerLink | undefined
    try {
      link = createPeerLink({
        appId,
        roomName: name,
        self,
        peerId: peer.id,
        attempt,
        PeerConnection: PeerConnection!,
        rtcConfig,
        useTrickle,
        needsRelay,
        hasTurn,
        timeoutMs: timeout,
        gatherTimeoutMs: gatherTimeout,
        extendedGatherMs: extendedGather,
        identity,
        peerAuthKeyPromise,
        localReclaimCommitPromise: reclaim.localCommitPromise,
        getPendingReclaim: reclaim.getPendingReclaim,
        getDesiredStreams: () => desiredStreamsFor(peer.id),
        getStreamTag: (stream) => localStreamTags.get(stream),
        onPublishSdp(kind, sdp) {
          return Boolean(signaling?.send(peer.id, { kind, attempt, sdp }))
        },
        onSendIce(candidates) {
          signaling?.send(peer.id, { kind: 'ice', attempt, candidates })
        },
        onReclaim(reclaimMatch) {
          if (stopped || peer.link !== link) return false
          const oldPeer = peers.get(reclaimMatch.id)
          const oldLink = oldPeer?.link
          if (oldPeer && oldLink?.reclaimCommit && oldLink.reclaimCommit === reclaimMatch.commit) {
            reclaim.markSuperseded(oldPeer.id)
            oldPeer.advertised = false
            clearTimeout(oldPeer.retry)
            delete oldPeer.retry
            drop(oldPeer, oldLink, false, false)
          }
          return !stopped && peer.link === link
        },
        onReady() {
          if (stopped || peer.link !== link) return
          if (countPeers().readyCount > maxPeers) {
            drop(peer, link!, true, false)
            if (markRejectedFull(peer.id)) {
              errors.fire({
                code: 'room-full',
                peerId: peer.id,
                message: 'Room reached maxPeers limit'
              })
            }
            return
          }
          peer.failures = 0
          peer.iceFailedReported = false
          peer.authFailedReported = false
          joins.fire(peer.id)
        },
        onDrop(event) {
          if (peer.link !== link) return
          delete peer.link
          const wasReady = link!.ready
          if (link!.accepted) peer.previous = link!.attempt
          if (peer.earlyIce?.attempt === link!.attempt) delete peer.earlyIce
          if (event.remoteLeave) peer.advertised = false
          finishDrop(peer, link!, event.endedStreams, wasReady, event.shouldRetry, event.error)
        },
        onPacket(bytes, delivery) {
          if (!stopped && peer.link === link) packets.fire(peer.id, bytes, delivery)
        },
        onDrain(delivery) {
          if (!stopped && peer.link === link) drains.fire(peer.id, delivery)
        },
        onStream(stream, meta) {
          if (!stopped && peer.link === link) peerStreamListeners.fire(peer.id, stream, meta)
        },
        onStreamEnd(stream, meta) {
          if (!stopped && peer.link === link) peerStreamEndListeners.fire(peer.id, stream, meta)
        },
        onMediaError(message) {
          if (!stopped && peer.link === link) {
            errors.fire({ code: 'media-error', peerId: peer.id, message })
          }
        }
      })
    } catch {
      retry(peer)
      return
    }
    peer.link = link
    let earlyCandidates: readonly IceCandidatePayload[] | undefined
    if (remoteOffer !== undefined && peer.earlyIce?.attempt === attempt) {
      earlyCandidates = peer.earlyIce.candidates
      delete peer.earlyIce
    }
    void link.start(remoteOffer, earlyCandidates)
  }

  function discover(peer: Peer) {
    if (
      stopped ||
      !signaling ||
      !peer.advertised ||
      !canReachPeer(peer.id) ||
      peer.link ||
      peer.retry
    )
      return
    if (self < peer.id) negotiate(peer, ++nextAttempt)
    else {
      signaling.send(peer.id, { kind: 'need', previous: peer.previous })
      retry(peer)
    }
  }

  function receive(id: string, signal: Signal) {
    if (!isSignal(signal) || stopped) return
    let peer = peers.get(id)
    if (!peer && advertisedOverflow.has(id) && id !== self && !reclaim.isSuperseded(id)) {
      const { readyCount, pendingCount } = countPeers()
      if (readyCount < maxPeers) {
        if (pendingCount >= maxPendingPeers) {
          const victim = findEvictablePendingPeer(true)
          if (victim) evictPendingPeer(victim)
        }
        if (countPeers().pendingCount < maxPendingPeers) {
          advertisedOverflow.delete(id)
          rejectedFull.delete(id)
          peer = {
            id,
            addedAt: Date.now(),
            advertised: true,
            receivedSignal: true,
            previous: null,
            failures: 0
          }
          peers.set(id, peer)
        }
      }
    }
    if (!peer?.advertised) return
    peer.receivedSignal = true
    const link = peer.link
    if (signal.kind === 'need') {
      if (self >= id) return
      if (link) {
        if (signal.previous === link.attempt) {
          drop(peer, link, false, false)
          discover(peer)
        } else {
          link.resendOfferIfPending()
        }
      } else {
        clearTimeout(peer.retry)
        delete peer.retry
        discover(peer)
      }
    } else if (signal.kind === 'offer') {
      const baseline = link?.attempt ?? peer.previous ?? 0
      if (self <= id || signal.attempt <= baseline) return
      // Reject extreme attempt jumps once a baseline exists to prevent attempt-space exhaustion DoS.
      if (baseline > 0 && signal.attempt - baseline > 1024) return
      if (link) drop(peer, link, false, false)
      negotiate(peer, signal.attempt, prepareRemoteSdp(signal))
    } else if (signal.kind === 'ice') {
      if (link && signal.attempt === link.attempt) {
        link.addRemoteCandidates(prepareRemoteCandidates(signal))
      } else {
        const baseline = link?.attempt ?? peer.previous ?? 0
        if (
          self > id &&
          signal.attempt > baseline &&
          (baseline === 0 || signal.attempt - baseline <= 1024)
        ) {
          if (!peer.earlyIce || signal.attempt > peer.earlyIce.attempt) {
            peer.earlyIce = { attempt: signal.attempt, candidates: [] }
          }
          if (peer.earlyIce.attempt === signal.attempt) {
            for (const item of prepareRemoteCandidates(signal)) {
              if (peer.earlyIce.candidates.length >= maxTrickleCandidates) break
              peer.earlyIce.candidates.push(item)
            }
          }
        }
      }
    } else if (signal.kind === 'answer' && self < id && link && link.attempt === signal.attempt) {
      link.applyAnswer(prepareRemoteSdp(signal))
    }
  }

  const rootDiscovery: Discovery = {
    appId,
    room: name,
    self,
    ...(password !== undefined ? { password } : {}),
    receive,
    status(next, reason) {
      if (stopped || next === state) return
      state = next
      if (next !== 'online') {
        for (const peer of peers.values()) {
          if (!canReachPeer(peer.id)) {
            clearTimeout(peer.retry)
            delete peer.retry
          }
        }
      }
      status.fire(next, reason)
      if (!stopped && state === 'online') {
        for (const peer of peers.values()) {
          if (peer.advertised && !peer.link && !peer.retry) {
            peer.failures = 0
            discover(peer)
          }
        }
      }
    },
    error(code, message) {
      if (
        stopped ||
        (code !== 'decrypt-failed' && code !== 'clock-skew' && code !== 'signaling-error')
      )
        return
      errors.fire({
        code,
        message:
          message ??
          (code === 'decrypt-failed'
            ? 'Failed to decrypt signaling message'
            : code === 'clock-skew'
              ? 'Signaling message rejected due to system clock skew (>60s)'
              : 'Signaling adapter error')
      })
    },
    roster(ids) {
      if (stopped) return
      const present = new Set<string>()
      for (const id of ids) {
        if (!reclaim.isSuperseded(id)) present.add(id)
      }
      for (const id of [...advertisedOverflow]) {
        if (!present.has(id) || peers.has(id)) advertisedOverflow.delete(id)
      }
      for (const id of [...rejectedFull]) {
        if (!present.has(id) || peers.has(id)) rejectedFull.delete(id)
      }
      for (const peer of peers.values()) {
        peer.advertised = present.has(peer.id)
        if (!peer.advertised) {
          clearTimeout(peer.retry)
          delete peer.retry
          if (!peer.link) peers.delete(peer.id)
        }
      }
      let { readyCount, pendingCount } = countPeers()
      const newlyRejected: string[] = []
      for (const id of present) {
        if (id === self) continue
        let peer = peers.get(id)
        if (!peer) {
          if (readyCount >= maxPeers || pendingCount >= maxPendingPeers) {
            if (readyCount < maxPeers) queueOverflow(id)
            if (markRejectedFull(id)) {
              newlyRejected.push(id)
            }
            continue
          }
          advertisedOverflow.delete(id)
          peer = {
            id,
            addedAt: Date.now(),
            advertised: true,
            receivedSignal: false,
            previous: null,
            failures: 0
          }
          peers.set(id, peer)
          pendingCount++
        }
        discover(peer)
      }
      for (const id of newlyRejected) {
        if (stopped) return
        errors.fire({ code: 'room-full', peerId: id, message: 'Room reached maxPeers limit' })
      }
    }
  }
  if (roomCrypto) attachRoomCrypto(rootDiscovery, roomCrypto)
  try {
    signaling = options.signaling(rootDiscovery)
  } catch (error) {
    roomCrypto?.dispose()
    throw error
  }

  reclaim.attachWindowListeners()

  useTrickle = signaling.trickle === true

  for (const peer of peers.values()) discover(peer)

  const closeHooks = new Set<() => void>()
  const connected = () => [...peers.values()].filter((p) => p.link?.ready).map((p) => p.id)

  const room: Room = {
    id: self,
    userId: identity?.userId ?? null,
    get peers() {
      return connected()
    },
    get signalingState() {
      return state
    },
    peerUserId(peerId) {
      if (stopped || peerId === self) return null
      const link = peers.get(peerId)?.link
      return link?.ready ? link.userId : null
    },
    onPacket: packets.add,
    onDrain: drains.add,
    onPeerJoin: joins.add,
    onPeerLeave: leaves.add,
    onSignalingChange: status.add,
    onError: errors.add,
    onPeerStream: peerStreamListeners.add,
    onPeerStreamEnd: peerStreamEndListeners.add,
    addStream(stream, toOrOptions) {
      if (stopped) throw new Error('Room is closed')
      if (!stream || typeof stream.getTracks !== 'function')
        throw new TypeError('Expected a MediaStream')
      const { to, tag } = parseStreamTarget(toOrOptions, true)
      if (to === self) return
      if (stream.getTracks().length === 0) return
      if (isStreamRegistered(stream)) {
        const existingTag = localStreamTags.get(stream)
        if (tag !== undefined && tag !== existingTag) {
          throw new Error(
            'Stream is already published with a different tag; remove all active registrations before changing its tag'
          )
        }
      }

      const targetLinks: PeerLink[] = []
      if (to === undefined) {
        for (const peer of peers.values()) {
          if (peer.link?.ready) targetLinks.push(peer.link)
        }
      } else {
        const link = peers.get(to)?.link
        if (link?.ready) targetLinks.push(link)
      }

      const attached: PeerLink[] = []
      try {
        for (const link of targetLinks) {
          if (link.attachStream(stream, false)) {
            attached.push(link)
          }
        }
      } catch (error) {
        for (const link of attached) {
          link.rollbackStream(stream)
        }
        throw error
      }

      if (tag !== undefined) localStreamTags.set(stream, tag)
      if (to === undefined) {
        broadcastStreams.add(stream)
      } else {
        let set = peerStreams.get(to)
        if (!set) {
          set = new Set()
          peerStreams.set(to, set)
        }
        set.add(stream)
      }

      for (const link of attached) {
        link.scheduleRenegotiate()
      }
    },
    removeStream(stream, toOrOptions) {
      const { to } = parseStreamTarget(toOrOptions, false)
      if (stopped || !stream) return
      if (to === undefined) {
        if (!broadcastStreams.delete(stream)) return
        if (!isStreamRegistered(stream)) localStreamTags.delete(stream)
        for (const peer of [...peers.values()]) {
          if (peerStreams.get(peer.id)?.has(stream)) continue
          peer.link?.detachStream(stream, true)
        }
        return
      }
      const set = peerStreams.get(to)
      if (!set?.delete(stream)) return
      if (set.size === 0) peerStreams.delete(to)
      if (!isStreamRegistered(stream)) localStreamTags.delete(stream)
      if (broadcastStreams.has(stream)) return
      peers.get(to)?.link?.detachStream(stream, true)
    },
    replaceStreamTrack(stream, oldTrack, newTrack) {
      if (stopped) return Promise.reject(new Error('Room is closed'))
      if (!stream || typeof stream.getTracks !== 'function')
        return Promise.reject(new TypeError('Expected a MediaStream'))
      if (
        !oldTrack ||
        typeof oldTrack.kind !== 'string' ||
        !newTrack ||
        typeof newTrack.kind !== 'string' ||
        oldTrack.kind !== newTrack.kind
      ) {
        return Promise.reject(new TypeError('Expected matching-kind MediaStreamTrack instances'))
      }
      if (!isStreamRegistered(stream)) {
        return Promise.reject(new Error('Stream is not attached to this room'))
      }

      const execute = async (): Promise<void> => {
        if (stopped) throw new Error('Room is closed')
        if (!isStreamRegistered(stream)) {
          throw new Error('Stream is not attached to this room')
        }
        const currentTracks = stream.getTracks()
        if (!currentTracks.includes(oldTrack)) {
          throw new Error('Track to replace is not present in this stream')
        }
        if (oldTrack === newTrack) return
        if (currentTracks.includes(newTrack)) {
          throw new Error('Replacement track is already present in this stream')
        }

        const maxConvergencePasses = 16

        const linksWithTrack = (
          track: MediaStreamTrack,
          exclude?: ReadonlySet<PeerLink>
        ): PeerLink[] => {
          const out: PeerLink[] = []
          for (const peer of peers.values()) {
            const link = peer.link
            if (link && !exclude?.has(link) && link.hasTrack(stream, track)) {
              out.push(link)
            }
          }
          return out
        }

        interface RollbackOutcome {
          readonly peerFailures: readonly unknown[]
          readonly localFailures: readonly unknown[]
          readonly streamDetached: boolean
        }

        const unregisterAndDetachStream = (): void => {
          broadcastStreams.delete(stream)
          for (const [peerId, set] of [...peerStreams.entries()]) {
            set.delete(stream)
            if (set.size === 0) peerStreams.delete(peerId)
          }
          localStreamTags.delete(stream)
          for (const peer of [...peers.values()]) {
            peer.link?.detachStream(stream, true)
          }
        }

        const restoreLocalStream = (): {
          readonly restored: boolean
          readonly errors: unknown[]
        } => {
          const localErrors: unknown[] = []
          try {
            if (!stream.getTracks().includes(oldTrack)) {
              stream.addTrack(oldTrack)
            }
          } catch (err) {
            localErrors.push(err)
          }
          try {
            if (stream.getTracks().includes(newTrack)) {
              stream.removeTrack(newTrack)
            }
          } catch (err) {
            localErrors.push(err)
          }
          let restored = false
          try {
            const finalTracks = stream.getTracks()
            restored = finalTracks.includes(oldTrack) && !finalTracks.includes(newTrack)
          } catch (err) {
            localErrors.push(err)
            restored = false
          }
          if (!restored && localErrors.length === 0) {
            localErrors.push(
              new Error(
                'Local MediaStream could not be restored to its pre-replacement track state'
              )
            )
          }
          return { restored, errors: localErrors }
        }

        const rollbackAll = async (
          restoreStream: boolean,
          precollectedLocalErrors: readonly unknown[] = [],
          alreadyCheckedRestore?: boolean
        ): Promise<RollbackOutcome> => {
          const localFailures: unknown[] = [...precollectedLocalErrors]
          let streamDetached = false

          // Restore local MediaStream synchronously first so any peer attached during rollback
          // immediately receives oldTrack instead of newTrack. If local restoration fails or
          // leaves the stream corrupted (missing oldTrack or still containing newTrack), remove
          // all broadcast/targeted registrations and detach the stream from all current peers so
          // late joiners and reconnects can never re-publish the corrupted stream or aborted newTrack.
          if (restoreStream) {
            const localOutcome = restoreLocalStream()
            localFailures.push(...localOutcome.errors)
            if (!localOutcome.restored) {
              unregisterAndDetachStream()
              streamDetached = true
            }
          } else if (alreadyCheckedRestore === false) {
            unregisterAndDetachStream()
            streamDetached = true
          }

          if (streamDetached) {
            return { peerFailures: [], localFailures, streamDetached: true }
          }

          const peerFailures: unknown[] = []
          const failedLinks = new Set<PeerLink>()
          for (let pass = 0; pass < maxConvergencePasses; pass++) {
            const links = linksWithTrack(newTrack, failedLinks)
            if (links.length === 0) break
            const results = await Promise.allSettled(
              links.map((link) =>
                link.replaceTrack(stream, newTrack, oldTrack, { silentError: true })
              )
            )
            for (let i = 0; i < results.length; i++) {
              const res = results[i]!
              const link = links[i]!
              if (res.status === 'rejected') {
                failedLinks.add(link)
                peerFailures.push(res.reason)
                const haltRes = link.haltTrack(stream, newTrack)
                if (haltRes.error !== undefined) {
                  peerFailures.push(haltRes.error)
                }
              }
            }
          }
          const remainingAfterLimit = linksWithTrack(newTrack)
          if (remainingAfterLimit.length > 0) {
            peerFailures.push(
              new Error(
                'Rollback did not converge within maximum passes; halted remaining unintended track transmission'
              )
            )
            for (const link of remainingAfterLimit) {
              while (link.hasTrack(stream, newTrack)) {
                const haltRes = link.haltTrack(stream, newTrack)
                if (haltRes.error !== undefined) {
                  peerFailures.push(haltRes.error)
                }
                if (!haltRes.halted) break
              }
            }
          }
          return { peerFailures, localFailures, streamDetached: false }
        }

        const throwCombined = (failures: readonly unknown[], outcome: RollbackOutcome): never => {
          const allRollbackErrors = [...outcome.localFailures, ...outcome.peerFailures]
          if (outcome.streamDetached) {
            throw new AggregateError(
              [...failures, ...allRollbackErrors],
              'Failed to replace media track and could not restore the local MediaStream; all broadcast and targeted registrations for this stream (and its tag) were cleared and detached from all peers — repair the stream and re-publish it with the original addStream() options (e.g. to/tag)'
            )
          }
          if (outcome.peerFailures.length > 0 && outcome.localFailures.length > 0) {
            throw new AggregateError(
              [...failures, ...allRollbackErrors],
              'Failed to replace media track; rollback failed on one or more peers and reported a local MediaStream error (unintended track transmission was halted; stream registration remains active)'
            )
          }
          if (outcome.peerFailures.length > 0) {
            throw new AggregateError(
              [...failures, ...outcome.peerFailures],
              'Failed to replace media track and peer rollback failed on one or more peers; unintended track transmission was halted while the stream registration remains active'
            )
          }
          if (outcome.localFailures.length > 0) {
            throw new AggregateError(
              [...failures, ...outcome.localFailures],
              'Failed to replace media track; active peers rolled back to the original track while local MediaStream cleanup reported an error (stream registration remains active)'
            )
          }
          throw failures.length === 1
            ? failures[0]
            : new AggregateError(
                failures,
                'Failed to replace media track on multiple peers; rolled back to the original track'
              )
        }

        const replaceOnLinks = async (links: readonly PeerLink[]): Promise<unknown[]> => {
          if (links.length === 0) return []
          const results = await Promise.allSettled(
            links.map((link) => link.replaceTrack(stream, oldTrack, newTrack))
          )
          const failures: unknown[] = []
          for (const res of results) {
            if (res.status === 'rejected') {
              failures.push(res.reason)
            }
          }
          return failures
        }

        const initialFailures = await replaceOnLinks(linksWithTrack(oldTrack))
        if (initialFailures.length > 0) {
          const outcome = await rollbackAll(false)
          throwCombined(initialFailures, outcome)
        }

        if (stopped) {
          const outcome = await rollbackAll(false)
          throwCombined([new Error('Room is closed')], outcome)
        }
        if (!isStreamRegistered(stream)) {
          const outcome = await rollbackAll(false)
          throwCombined([new Error('Stream is not attached to this room')], outcome)
        }

        // Update local MediaStream only after active peers succeeded. Add newTrack before
        // removing oldTrack so a TypeError or other failure in addTrack() never leaves stream
        // empty without oldTrack. If local cleanup fails to restore [oldTrack] without newTrack,
        // unregister and detach the corrupted stream so it can never re-publish newTrack.
        let addedNewTrack = false
        try {
          if (!stream.getTracks().includes(newTrack)) {
            stream.addTrack(newTrack)
            addedNewTrack = true
          }
          if (!stream.getTracks().includes(newTrack)) {
            throw new Error('Local MediaStream.addTrack() did not add the replacement track')
          }
          if (stream.getTracks().includes(oldTrack)) {
            stream.removeTrack(oldTrack)
          }
          const updatedTracks = stream.getTracks()
          if (!updatedTracks.includes(newTrack) || updatedTracks.includes(oldTrack)) {
            throw new Error('Local MediaStream did not apply the requested track replacement')
          }
        } catch (localErr) {
          const cleanupErrors: unknown[] = []
          if (addedNewTrack) {
            try {
              if (stream.getTracks().includes(newTrack)) {
                stream.removeTrack(newTrack)
              }
            } catch (cleanupErr) {
              cleanupErrors.push(cleanupErr)
            }
          }
          try {
            if (!stream.getTracks().includes(oldTrack)) {
              stream.addTrack(oldTrack)
            }
          } catch (cleanupErr) {
            cleanupErrors.push(cleanupErr)
          }
          let restored = false
          try {
            const finalTracks = stream.getTracks()
            restored = finalTracks.includes(oldTrack) && !finalTracks.includes(newTrack)
          } catch (inspectErr) {
            cleanupErrors.push(inspectErr)
            restored = false
          }
          if (!restored && cleanupErrors.length === 0) {
            cleanupErrors.push(
              new Error(
                'Local MediaStream could not be restored to its pre-replacement track state'
              )
            )
          }
          const outcome = await rollbackAll(false, cleanupErrors, restored)
          throwCombined([localErr], outcome)
        }

        let converged = false
        for (let pass = 0; pass < maxConvergencePasses; pass++) {
          if (stopped) {
            const outcome = await rollbackAll(true)
            throwCombined([new Error('Room is closed')], outcome)
          }
          if (!isStreamRegistered(stream)) {
            const outcome = await rollbackAll(true)
            throwCombined([new Error('Stream is not attached to this room')], outcome)
          }
          const remaining = linksWithTrack(oldTrack)
          if (remaining.length === 0) {
            converged = true
            break
          }
          const lateFailures = await replaceOnLinks(remaining)
          if (lateFailures.length > 0) {
            const outcome = await rollbackAll(true)
            throwCombined(lateFailures, outcome)
          }
        }
        if (!converged) {
          const outcome = await rollbackAll(true)
          throwCombined(
            [
              new Error(
                'Stream track replacement did not converge due to concurrent stream updates'
              )
            ],
            outcome
          )
        }
      }

      // Serialize replacements on the same MediaStream so concurrent calls cannot interleave or
      // silently publish multiple tracks from a stale oldTrack reference.
      const prev = streamReplaceQueues.get(stream) ?? Promise.resolve()
      const run = prev.catch(() => {}).then(execute)
      const tail = run.then(
        () => undefined,
        () => undefined
      )
      streamReplaceQueues.set(stream, tail)
      void tail.finally(() => {
        if (streamReplaceQueues.get(stream) === tail) streamReplaceQueues.delete(stream)
      })
      return run
    },
    async getStats(peerId) {
      if (stopped || peerId === self) return null
      return (await peers.get(peerId)?.link?.getStats()) ?? null
    },
    send(bytes, { to, delivery = 'unreliable' } = {}) {
      if (stopped) throw new Error('Room is closed')
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a Uint8Array')
      if (delivery !== 'unreliable' && delivery !== 'reliable')
        throw new TypeError('Invalid delivery mode')
      const result = new Map<string, SendResult>()
      const targets = to === undefined ? connected() : [to]
      for (const id of targets) {
        const link = peers.get(id)?.link
        result.set(id, link ? link.send(bytes, delivery) : 'unavailable')
      }
      return result
    },
    leave() {
      if (stopped) return
      stopped = true
      const wasClosed = state === 'closed'
      state = 'closed'
      for (const fn of [...closeHooks]) {
        closeHooks.delete(fn)
        try {
          fn()
        } catch (error) {
          reportAsyncError(error)
        }
      }
      reclaim.cleanup()
      roomCrypto?.dispose()
      signaling?.close()
      for (const peer of peers.values()) {
        peer.advertised = false
        clearTimeout(peer.retry)
        delete peer.retry
        if (peer.link) drop(peer, peer.link, true, false)
      }
      peers.clear()
      advertisedOverflow.clear()
      rejectedFull.clear()
      broadcastStreams.clear()
      peerStreams.clear()
      localStreamTags.clear()
      if (!wasClosed) status.fire('closed')
      for (const group of [
        joins,
        leaves,
        packets,
        drains,
        status,
        errors,
        peerStreamListeners,
        peerStreamEndListeners
      ])
        group.clear()
    }
  }

  roomInternals.set(room, {
    isClosed: () => stopped,
    onClose(fn) {
      if (stopped) {
        fn()
        return () => {}
      }
      closeHooks.add(fn)
      return () => {
        closeHooks.delete(fn)
      }
    },
    getRemoteStreams() {
      const out: Array<[string, MediaStream, PeerStreamMeta]> = []
      if (stopped) return out
      for (const peer of peers.values()) {
        const link = peer.link
        if (!link?.ready) continue
        for (const [stream, meta] of link.getRemoteStreams()) {
          out.push([peer.id, stream, meta])
        }
      }
      return out
    },
    isLocalStreamRegistered(stream, to) {
      if (stopped) return false
      return to === undefined
        ? broadcastStreams.has(stream)
        : (peerStreams.get(to)?.has(stream) ?? false)
    }
  })

  return room
}
