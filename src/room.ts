import { toBase64Url } from './crypto.js'
import {
  decodeCanonicalBase64Url,
  extractUniqueDtlsFingerprint,
  isValidPeerIdentity,
  sha256Base64Url,
  signIdentityProof,
  verifyIdentityProof,
  type PeerIdentity
} from './identity.js'
import {
  isSignal,
  isUuid,
  randomUuid,
  withLoopbackFallback,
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
  /** Optional non-empty shared password isolating and end-to-end encrypting room signaling. */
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
  /** Optional custom `RTCPeerConnection` constructor for headless runtimes (Node.js, Bun, Deno) or tests. */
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

function listeners<T extends unknown[]>() {
  type Entry = {
    fn: (...args: T) => void
    once: boolean
    off: () => void
  }
  const entries = new Set<Entry>()
  let closed = false
  return {
    add(fn: (...args: T) => void, options?: ListenOptions) {
      const signal = options?.signal
      if (closed || signal?.aborted) return () => {}
      const entry: Entry = {
        fn,
        once: Boolean(options?.once),
        off() {
          if (!entries.delete(entry)) return
          signal?.removeEventListener('abort', entry.off)
        }
      }
      entries.add(entry)
      signal?.addEventListener('abort', entry.off, { once: true })
      return entry.off
    },
    fire(...args: T) {
      for (const entry of [...entries]) {
        if (!entries.has(entry)) continue
        if (entry.once) entry.off()
        try {
          entry.fn(...args)
        } catch (error) {
          globalThis.reportError?.(error)
        }
      }
    },
    clear() {
      closed = true
      for (const entry of [...entries]) entry.off()
    }
  }
}

const maxPacket = 16 * 1024

interface RawStat {
  type?: unknown
  selectedCandidatePairId?: unknown
  selected?: unknown
  state?: unknown
  nominated?: unknown
  currentRoundTripTime?: unknown
  localCandidateId?: unknown
  remoteCandidateId?: unknown
  candidateType?: unknown
  bytesSent?: unknown
  bytesReceived?: unknown
}

function asStat(value: unknown): RawStat | undefined {
  return value && typeof value === 'object' ? (value as RawStat) : undefined
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function parsePeerStats(
  report: RTCStatsReport,
  bufferedUnreliable: number,
  bufferedReliable: number
): PeerStats {
  const byId = new Map<string, RawStat>()
  let bytesSent = 0
  let bytesReceived = 0
  let selectedId: string | undefined
  let selectedPair: RawStat | undefined
  let nominatedPair: RawStat | undefined
  let succeededPair: RawStat | undefined

  report.forEach((raw, id) => {
    const stat = asStat(raw)
    if (!stat) return
    byId.set(id, stat)
    if (stat.type === 'data-channel') {
      bytesSent += nonNegativeNumber(stat.bytesSent) ?? 0
      bytesReceived += nonNegativeNumber(stat.bytesReceived) ?? 0
    } else if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
      selectedId = stat.selectedCandidatePairId
    } else if (stat.type === 'candidate-pair') {
      if (stat.selected === true && !selectedPair) selectedPair = stat
      if (stat.state === 'succeeded') {
        if (stat.nominated === true && !nominatedPair) nominatedPair = stat
        if (!succeededPair) succeededPair = stat
      }
    }
  })

  let activePair: RawStat | undefined
  if (selectedId) {
    const pair = byId.get(selectedId)
    if (pair?.type === 'candidate-pair') activePair = pair
  }
  activePair ??= selectedPair ?? nominatedPair ?? succeededPair

  const rttSec = activePair ? nonNegativeNumber(activePair.currentRoundTripTime) : null
  const rttMs = rttSec !== null ? Math.round(rttSec * 1000) : null

  let route: PeerRoute = 'unknown'
  if (activePair) {
    const local =
      typeof activePair.localCandidateId === 'string'
        ? byId.get(activePair.localCandidateId)
        : undefined
    const remote =
      typeof activePair.remoteCandidateId === 'string'
        ? byId.get(activePair.remoteCandidateId)
        : undefined
    const localType =
      local?.type === 'local-candidate' && typeof local.candidateType === 'string'
        ? local.candidateType
        : undefined
    const remoteType =
      remote?.type === 'remote-candidate' && typeof remote.candidateType === 'string'
        ? remote.candidateType
        : undefined
    if (localType === 'relay' || remoteType === 'relay') route = 'relay'
    else if (localType && remoteType) route = 'direct'
  }

  return {
    rttMs,
    route,
    bytesSent,
    bytesReceived,
    bufferedUnreliable,
    bufferedReliable
  }
}
const bufferLimit = { unreliable: 64 * 1024, reliable: 256 * 1024 }
const establishTimeout = 35_000
const gatherTimeoutDefault = 2_500
const maxPeersDefault = 32
const disconnectGrace = 8_000
const leaveNotice = 'meshpost/1/leave'
const helloPrefix = 'meshpost/1/hello:'
const maxHelloBytes = 4096
const reclaimTtlMs = 60_000
const maxSupersededPeers = 128
const rtcControlPrefix = 'meshpost/1/rtc:'
const maxRtcControlBytes = 64 * 1024
const maxRtcQueueDepth = 16
const maxRemoteStreamsPerPeer = 32
const maxRemoteStreamTags = 64
const streamTagPattern = /^[a-zA-Z0-9._-]{1,32}$/
const emptyStreamMeta: PeerStreamMeta = Object.freeze({})

function buildStreamMeta(tag: string | undefined): PeerStreamMeta {
  return tag !== undefined ? Object.freeze({ tag }) : emptyStreamMeta
}

function parseIncomingStreamTags(raw: unknown): Array<[string, string]> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > maxRemoteStreamsPerPeer) return null
  const out: Array<[string, string]> = []
  for (const [id, tag] of entries) {
    if (
      id.length === 0 ||
      id.length > 128 ||
      id === '__proto__' ||
      id === 'constructor' ||
      id === 'prototype' ||
      typeof tag !== 'string' ||
      !streamTagPattern.test(tag)
    ) {
      return null
    }
    out.push([id, tag])
  }
  return out
}
const trickleBatchMs = 50
const trickleBatchSize = 16
const maxTrickleCandidates = 64
type Timer = ReturnType<typeof setTimeout>
type Link = {
  attempt: number
  pc: RTCPeerConnection
  channels: Record<Delivery, RTCDataChannel>
  channelsOpen: boolean
  helloSent: boolean
  helloReceived: boolean
  helloVerified: boolean
  ready: boolean
  accepted: boolean
  published: boolean
  answerApplied: boolean
  remoteDescApplied: boolean
  userId: string | null
  verifiedUserId: string | null
  reclaimCommit: string | null
  remoteReclaimCommit: string | null
  pendingReclaimMatch: { id: string; commit: string } | null
  pendingCandidates: IceCandidatePayload[]
  rtcQueue: Promise<void>
  rtcPending: number
  renegotiateQueued: boolean
  pendingStreamEnds: Set<string>
  senders: Map<MediaStream, RTCRtpSender[]>
  remoteStreams: Map<string, MediaStream>
  remoteStreamTags: Map<string, string>
  deadline?: Timer
  gather?: Timer
  iceFlush?: Timer
  grace?: Timer
}
type Peer = {
  id: string
  advertised: boolean
  previous: number | null
  failures: number
  iceFailedReported?: boolean
  authFailedReported?: boolean
  earlyIce?: { attempt: number; candidates: IceCandidatePayload[] }
  retry?: Timer
  link?: Link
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

  const needsRelay = rtcConfig.iceTransportPolicy === 'relay'
  const hasTurn =
    rtcConfig.iceServers?.some((server) => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
      return urls.some((u) => /^turns?:/i.test(u))
    }) ?? false

  const self = randomUuid()
  const peers = new Map<string, Peer>()
  const rejectedFull = new Set<string>()
  const supersededPeers = new Set<string>()
  const markSuperseded = (id: string) => {
    supersededPeers.delete(id)
    supersededPeers.add(id)
    if (supersededPeers.size > maxSupersededPeers) {
      const oldest = supersededPeers.values().next().value
      if (oldest !== undefined) supersededPeers.delete(oldest)
    }
  }
  const reclaimStorageKey = `meshpost/1/reclaim:${appId}:${name}`
  let pendingReclaim: { id: string; secret: string; ts: number } | null = null
  try {
    const raw = globalThis.sessionStorage?.getItem(reclaimStorageKey)
    if (raw) {
      globalThis.sessionStorage?.removeItem(reclaimStorageKey)
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if (
          typeof rec.id === 'string' &&
          isUuid(rec.id) &&
          rec.id !== self &&
          decodeCanonicalBase64Url(rec.secret, 22, 16) !== null &&
          typeof rec.ts === 'number' &&
          Number.isFinite(rec.ts) &&
          Math.abs(Date.now() - rec.ts) <= reclaimTtlMs
        ) {
          pendingReclaim = { id: rec.id, secret: rec.secret as string, ts: rec.ts }
        }
      }
    }
  } catch {
    // Ignore storage restrictions on opaque origins or non-browser runtimes.
  }
  const localReclaimSecret = globalThis.crypto?.subtle
    ? toBase64Url(crypto.getRandomValues(new Uint8Array(16)))
    : null
  const localReclaimCommitPromise = localReclaimSecret
    ? sha256Base64Url(`meshpost/1/reclaim:${self}:${localReclaimSecret}`)
    : Promise.resolve(null)
  const hasWindowEvents =
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    typeof window.removeEventListener === 'function'
  const onPageHide = (event: PageTransitionEvent) => {
    if (stopped) return
    if (!event.persisted) {
      for (const peer of peers.values()) {
        const reliable = peer.link?.channels.reliable
        if (reliable?.readyState === 'open') {
          try {
            reliable.send(leaveNotice)
          } catch {
            // Best-effort unload departure hint.
          }
        }
      }
    }
    if (localReclaimSecret) {
      try {
        globalThis.sessionStorage?.setItem(
          reclaimStorageKey,
          JSON.stringify({ id: self, secret: localReclaimSecret, ts: Date.now() })
        )
      } catch {
        // Ignore storage quota or security errors.
      }
    }
  }
  const onPageShow = () => {
    if (stopped) return
    try {
      globalThis.sessionStorage?.removeItem(reclaimStorageKey)
    } catch {
      // Ignore storage errors.
    }
  }
  const broadcastStreams = new Set<MediaStream>()
  const peerStreams = new Map<string, Set<MediaStream>>()
  const localStreamTags = new Map<MediaStream, string>()
  const joins = listeners<[string]>()
  const leaves = listeners<[string]>()
  const packets = listeners<[string, Uint8Array, Delivery]>()
  const drains = listeners<[string, Delivery]>()
  const status = listeners<[SignalingState, string?]>()
  const errors = listeners<[RoomError]>()
  const peerStreamListeners = listeners<[string, MediaStream, PeerStreamMeta]>()
  const peerStreamEndListeners = listeners<[string, MediaStream, PeerStreamMeta]>()
  let state: SignalingState = 'connecting'
  // Start attempt numbers from an unpredictable positive offset so observers cannot guess them.
  let nextAttempt = (crypto.getRandomValues(new Uint32Array(1))[0]! & 0x0fffffff) + 1
  let stopped = false
  let signaling: SignalingSession | undefined
  let useTrickle = false

  const prepareRemoteSdp = (signal: Extract<Signal, { kind: 'offer' | 'answer' }>) =>
    rtcConfig.iceTransportPolicy === 'relay' ? signal.sdp : withLoopbackFallback(signal).sdp

  const prepareRemoteCandidates = (signal: Extract<Signal, { kind: 'ice' }>) =>
    rtcConfig.iceTransportPolicy === 'relay'
      ? signal.candidates
      : withLoopbackFallback(signal).candidates

  const applyRemoteCandidates = (
    peer: Peer,
    link: Link,
    candidates: readonly IceCandidatePayload[]
  ) => {
    for (const item of candidates) {
      if (stopped || peer.link !== link) return
      void link.pc.addIceCandidate(item).catch(() => {})
    }
  }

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

  const collectLinkStreamTags = (link: Link): Record<string, string> | undefined => {
    let out: Record<string, string> | undefined
    for (const stream of link.senders.keys()) {
      const tag = localStreamTags.get(stream)
      if (tag !== undefined) {
        out ??= {}
        out[stream.id] = tag
      }
    }
    return out
  }

  const mergeRemoteStreamTags = (link: Link, entries: readonly [string, string][]) => {
    for (const [id, tag] of entries) {
      if (link.remoteStreamTags.has(id)) {
        link.remoteStreamTags.delete(id)
        link.remoteStreamTags.set(id, tag)
        continue
      }
      if (link.remoteStreamTags.size >= maxRemoteStreamTags) {
        let evicted = false
        for (const existingId of link.remoteStreamTags.keys()) {
          if (!link.remoteStreams.has(existingId)) {
            link.remoteStreamTags.delete(existingId)
            evicted = true
            break
          }
        }
        if (!evicted) continue
      }
      link.remoteStreamTags.set(id, tag)
    }
  }

  const remoteMetaFor = (link: Link, streamId: string): PeerStreamMeta =>
    buildStreamMeta(link.remoteStreamTags.get(streamId))

  const sendRtcControl = (link: Link, payload: object): boolean => {
    const reliable = link.channels.reliable
    if (reliable.readyState !== 'open') return false
    try {
      reliable.send(rtcControlPrefix + JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  const attachStreamToLink = (link: Link, stream: MediaStream): boolean => {
    if (link.senders.has(stream)) return false
    const tracks = stream.getTracks()
    if (tracks.length === 0) return false
    const added: RTCRtpSender[] = []
    for (const track of tracks) {
      added.push(link.pc.addTrack(track, stream))
    }
    link.senders.set(stream, added)
    link.pendingStreamEnds.delete(stream.id)
    return true
  }

  const detachStreamFromLink = (link: Link, stream: MediaStream): boolean => {
    const added = link.senders.get(stream)
    if (!added) return false
    link.senders.delete(stream)
    for (const sender of added) {
      try {
        link.pc.removeTrack(sender)
      } catch {
        // Ignore if connection is closing.
      }
    }
    link.pendingStreamEnds.add(stream.id)
    return true
  }

  const enqueueRenegotiate = (peer: Peer, link: Link) => {
    link.renegotiateQueued = true
    link.rtcQueue = link.rtcQueue.then(async () => {
      if (
        stopped ||
        peer.link !== link ||
        !link.ready ||
        !link.renegotiateQueued ||
        link.channels.reliable.readyState !== 'open'
      )
        return
      if (link.pc.signalingState !== 'stable') return
      link.renegotiateQueued = false
      try {
        const offer = await link.pc.createOffer()
        if (stopped || peer.link !== link) return
        await link.pc.setLocalDescription(offer)
        if (stopped || peer.link !== link || !link.pc.localDescription) return
        const tags = collectLinkStreamTags(link)
        if (
          sendRtcControl(link, {
            kind: 'offer',
            sdp: link.pc.localDescription.sdp,
            ...(tags ? { tags } : {})
          })
        ) {
          for (const id of link.pendingStreamEnds) {
            sendRtcControl(link, { kind: 'stream-end', id })
          }
          link.pendingStreamEnds.clear()
        }
      } catch {
        if (!stopped && peer.link === link) {
          errors.fire({
            code: 'media-error',
            peerId: peer.id,
            message: 'Failed to negotiate media tracks'
          })
        }
      }
    })
  }

  const handleRtcControl = (peer: Peer, link: Link, raw: string) => {
    if (raw.length > maxRtcControlBytes || link.rtcPending >= maxRtcQueueDepth) return
    let msg: Record<string, unknown> | null
    try {
      const parsed: unknown = JSON.parse(raw.slice(rtcControlPrefix.length))
      msg = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      return
    }
    if (!msg || typeof msg.kind !== 'string') return

    if (msg.kind === 'stream-end' && typeof msg.id === 'string') {
      const streamId = msg.id
      link.rtcPending++
      link.rtcQueue = link.rtcQueue.then(() => {
        link.rtcPending--
        if (stopped || peer.link !== link || !link.ready) return
        const stream = link.remoteStreams.get(streamId)
        const meta = remoteMetaFor(link, streamId)
        link.remoteStreamTags.delete(streamId)
        if (stream) {
          link.remoteStreams.delete(streamId)
          peerStreamEndListeners.fire(peer.id, stream, meta)
        }
      })
      return
    }

    if ((msg.kind !== 'offer' && msg.kind !== 'answer') || typeof msg.sdp !== 'string') return
    let incomingTags: Array<[string, string]> | null = null
    if (msg.tags !== undefined) {
      incomingTags = parseIncomingStreamTags(msg.tags)
      if (!incomingTags) return
    }
    const kind = msg.kind
    const sdp = msg.sdp
    const polite = self > peer.id

    link.rtcPending++
    link.rtcQueue = link.rtcQueue.then(async () => {
      try {
        if (stopped || peer.link !== link || !link.ready) return
        if (kind === 'offer') {
          const collision = link.pc.signalingState !== 'stable'
          if (!polite && collision) return
          try {
            if (polite && collision) {
              await link.pc.setLocalDescription({ type: 'rollback' })
              link.renegotiateQueued = true
            }
            if (incomingTags) mergeRemoteStreamTags(link, incomingTags)
            await link.pc.setRemoteDescription({ type: 'offer', sdp })
            if (stopped || peer.link !== link) return
            const answer = await link.pc.createAnswer()
            if (stopped || peer.link !== link) return
            await link.pc.setLocalDescription(answer)
            if (stopped || peer.link !== link || !link.pc.localDescription) return
            const answerTags = collectLinkStreamTags(link)
            sendRtcControl(link, {
              kind: 'answer',
              sdp: link.pc.localDescription.sdp,
              ...(answerTags ? { tags: answerTags } : {})
            })
          } catch {
            if (!stopped && peer.link === link) {
              errors.fire({
                code: 'media-error',
                peerId: peer.id,
                message: 'Failed to apply media offer'
              })
            }
          }
          if (!stopped && peer.link === link && link.renegotiateQueued) {
            enqueueRenegotiate(peer, link)
          }
        } else {
          if (link.pc.signalingState !== 'have-local-offer') return
          try {
            if (incomingTags) mergeRemoteStreamTags(link, incomingTags)
            await link.pc.setRemoteDescription({ type: 'answer', sdp })
          } catch {
            if (!stopped && peer.link === link) {
              errors.fire({
                code: 'media-error',
                peerId: peer.id,
                message: 'Failed to apply media answer'
              })
            }
          }
          if (!stopped && peer.link === link && link.renegotiateQueued) {
            enqueueRenegotiate(peer, link)
          }
        }
      } finally {
        link.rtcPending--
      }
    })
  }

  const canReachPeer = (id: string): boolean => {
    if (!signaling) return false
    return typeof signaling.canReach === 'function' ? signaling.canReach(id) : state === 'online'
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

  function drop(peer: Peer, link: Link, flushLeave = false, shouldRetry = true) {
    if (peer.link !== link) return
    delete peer.link
    if (link.accepted) peer.previous = link.attempt
    if (peer.earlyIce?.attempt === link.attempt) delete peer.earlyIce
    clearTimeout(link.deadline)
    clearTimeout(link.gather)
    clearTimeout(link.iceFlush)
    clearTimeout(link.grace)
    const reliable = link.channels.reliable
    if (flushLeave && reliable.readyState === 'open') {
      // Give SCTP a bounded opportunity to deliver the departure before closing DTLS.
      const closeTimer = setTimeout(() => link.pc.close(), 750)
      reliable.addEventListener(
        'close',
        () => {
          clearTimeout(closeTimer)
          link.pc.close()
        },
        { once: true }
      )
      try {
        reliable.send(leaveNotice)
        reliable.close()
      } catch {
        clearTimeout(closeTimer)
        link.pc.close()
      }
    } else link.pc.close()
    if (!peer.advertised) peers.delete(peer.id)
    if (link.ready) {
      for (const stream of [...link.remoteStreams.values()]) {
        peerStreamEndListeners.fire(peer.id, stream, remoteMetaFor(link, stream.id))
      }
      link.remoteStreams.clear()
      link.remoteStreamTags.clear()
      link.senders.clear()
      link.pendingStreamEnds.clear()
      leaves.fire(peer.id)
    } else {
      link.remoteStreams.clear()
      link.remoteStreamTags.clear()
      link.senders.clear()
      link.pendingStreamEnds.clear()
    }
    if (shouldRetry) retry(peer)
  }

  function createLink(peer: Peer, attempt: number): Link {
    clearTimeout(peer.retry)
    delete peer.retry
    const pc = new PeerConnection!(rtcConfig)
    // Fixed stream IDs let both endpoints create identical channels without glare.
    let channels: Link['channels']
    try {
      channels = {
        unreliable: pc.createDataChannel('meshpost/1/unreliable', {
          negotiated: true,
          id: 0,
          ordered: false,
          maxRetransmits: 0,
          protocol: appId
        }),
        reliable: pc.createDataChannel('meshpost/1/reliable', {
          negotiated: true,
          id: 1,
          ordered: true,
          protocol: appId
        })
      }
    } catch (error) {
      pc.close()
      throw error
    }
    const link: Link = {
      pc,
      channels,
      attempt,
      channelsOpen: false,
      helloSent: false,
      helloReceived: false,
      helloVerified: false,
      ready: false,
      accepted: false,
      published: false,
      answerApplied: false,
      remoteDescApplied: false,
      userId: null,
      verifiedUserId: null,
      reclaimCommit: null,
      remoteReclaimCommit: null,
      pendingReclaimMatch: null,
      pendingCandidates: [],
      rtcQueue: Promise.resolve(),
      rtcPending: 0,
      renegotiateQueued: false,
      pendingStreamEnds: new Set(),
      senders: new Map(),
      remoteStreams: new Map(),
      remoteStreamTags: new Map()
    }
    // Attach active local streams before initial createOffer() on the offerer for 0-RTT media setup.
    if (self < peer.id) {
      for (const stream of desiredStreamsFor(peer.id)) {
        attachStreamToLink(link, stream)
      }
    }
    const earlyStreams: MediaStream[] = []
    pc.ontrack = (event) => {
      if (stopped || peer.link !== link) return
      const stream =
        event.streams[0] ??
        (typeof MediaStream === 'function' ? new MediaStream([event.track]) : undefined)
      if (!stream) return
      if (link.remoteStreams.has(stream.id) || link.remoteStreams.size >= maxRemoteStreamsPerPeer)
        return
      link.remoteStreams.set(stream.id, stream)
      if (link.ready) peerStreamListeners.fire(peer.id, stream, remoteMetaFor(link, stream.id))
      else earlyStreams.push(stream)
    }
    const reportIceFailed = (message: string) => {
      const wasReady = link.ready
      drop(peer, link)
      if (!stopped && !wasReady && !peer.iceFailedReported) {
        peer.iceFailedReported = true
        errors.fire({ code: 'ice-failed', peerId: peer.id, message })
      }
    }
    const reportAuthFailed = (message: string) => {
      const wasReady = link.ready
      drop(peer, link)
      if (!stopped && !wasReady && !peer.authFailedReported) {
        peer.authFailedReported = true
        errors.fire({ code: 'auth-failed', peerId: peer.id, message })
      }
    }
    peer.link = link
    link.deadline = setTimeout(() => reportIceFailed('Connection handshake timed out'), timeout)
    pc.onconnectionstatechange = () => {
      if (peer.link !== link) return
      if (pc.connectionState === 'failed') reportIceFailed('Peer connection failed')
      else if (pc.connectionState === 'closed') drop(peer, link)
      else if (pc.connectionState === 'disconnected') {
        link.grace ??= setTimeout(() => drop(peer, link), disconnectGrace)
      } else {
        clearTimeout(link.grace)
        delete link.grace
      }
    }
    const early: [Uint8Array, Delivery][] = []
    const earlyRtc: string[] = []
    let earlyBytes = 0
    const tryPromoteReady = () => {
      if (
        stopped ||
        peer.link !== link ||
        link.ready ||
        !link.channelsOpen ||
        !link.helloSent ||
        !link.helloVerified
      ) {
        return
      }
      const reclaimMatch = link.pendingReclaimMatch
      link.pendingReclaimMatch = null
      if (reclaimMatch) {
        const oldPeer = peers.get(reclaimMatch.id)
        const oldLink = oldPeer?.link
        if (oldPeer && oldLink?.reclaimCommit && oldLink.reclaimCommit === reclaimMatch.commit) {
          markSuperseded(oldPeer.id)
          oldPeer.advertised = false
          clearTimeout(oldPeer.retry)
          delete oldPeer.retry
          drop(oldPeer, oldLink, false, false)
          if (stopped || peer.link !== link) return
        }
      }
      clearTimeout(link.deadline)
      clearTimeout(link.iceFlush)
      delete link.iceFlush
      link.reclaimCommit = link.remoteReclaimCommit
      link.userId = link.verifiedUserId
      link.ready = true
      peer.failures = 0
      peer.iceFailedReported = false
      peer.authFailedReported = false
      joins.fire(peer.id)
      for (const stream of earlyStreams) {
        if (peer.link !== link || stopped) break
        peerStreamListeners.fire(peer.id, stream, remoteMetaFor(link, stream.id))
      }
      earlyStreams.length = 0
      for (const raw of earlyRtc) {
        if (peer.link !== link || stopped) break
        handleRtcControl(peer, link, raw)
      }
      earlyRtc.length = 0
      for (const [bytes, mode] of early) {
        if (peer.link !== link || stopped) break
        packets.fire(peer.id, bytes, mode)
      }
      early.length = 0
      // Reconcile local streams (attach newly desired ones, detach any removed mid-handshake).
      if (!stopped && peer.link === link) {
        const desired = desiredStreamsFor(peer.id)
        let needsRenegotiate = false
        for (const stream of desired) {
          if (attachStreamToLink(link, stream)) needsRenegotiate = true
        }
        for (const stream of [...link.senders.keys()]) {
          if (!desired.has(stream) && detachStreamFromLink(link, stream)) {
            needsRenegotiate = true
          }
        }
        if (needsRenegotiate) enqueueRenegotiate(peer, link)
      }
    }
    for (const delivery of ['unreliable', 'reliable'] as const) {
      const channel = channels[delivery]
      channel.binaryType = 'arraybuffer'
      channel.bufferedAmountLowThreshold = Math.floor(bufferLimit[delivery] / 2)
      channel.onbufferedamountlow = () => {
        if (!stopped && peer.link === link && link.ready) drains.fire(peer.id, delivery)
      }
      channel.onclose = () => drop(peer, link)
      channel.onerror = () => drop(peer, link)
      channel.onopen = () => {
        if (stopped || peer.link !== link || link.channelsOpen) return
        if (!Object.values(channels).every((c) => c.readyState === 'open')) return
        link.channelsOpen = true
        void (async () => {
          try {
            const rc = await localReclaimCommitPromise
            if (stopped || peer.link !== link) return
            const payload: Record<string, unknown> = { v: 1 }
            if (rc) payload.rc = rc
            const initialTags = collectLinkStreamTags(link)
            if (initialTags) payload.st = initialTags
            if (pendingReclaim) {
              if (Math.abs(Date.now() - pendingReclaim.ts) <= reclaimTtlMs) {
                payload.reclaim = { id: pendingReclaim.id, secret: pendingReclaim.secret }
              } else {
                pendingReclaim = null
              }
            }
            if (identity) {
              const localSdp = pc.currentLocalDescription?.sdp ?? pc.localDescription?.sdp
              const remoteSdp = pc.currentRemoteDescription?.sdp ?? pc.remoteDescription?.sdp
              const localFp = extractUniqueDtlsFingerprint(localSdp)
              const remoteFp = extractUniqueDtlsFingerprint(remoteSdp)
              if (!localFp || !remoteFp) {
                throw new Error('Missing unique DTLS fingerprint for identity binding')
              }
              payload.id = await signIdentityProof(identity, {
                appId,
                room: name,
                signerId: self,
                verifierId: peer.id,
                signerFp: localFp,
                verifierFp: remoteFp
              })
              if (stopped || peer.link !== link) return
            }
            if (channels.reliable.readyState !== 'open') {
              drop(peer, link)
              return
            }
            channels.reliable.send(helloPrefix + JSON.stringify(payload))
            link.helloSent = true
            tryPromoteReady()
          } catch {
            if (!stopped && peer.link === link) drop(peer, link)
          }
        })()
      }
      channel.onmessage = ({ data }) => {
        if (stopped || peer.link !== link) return
        if (data === leaveNotice && delivery === 'reliable') {
          peer.advertised = false
          drop(peer, link)
          return
        }
        if (typeof data === 'string' && delivery === 'reliable' && data.startsWith(helloPrefix)) {
          if (link.helloReceived) {
            drop(peer, link)
            return
          }
          link.helloReceived = true
          if (data.length > maxHelloBytes) {
            reportAuthFailed('Peer handshake frame exceeded size limit')
            return
          }
          let parsed: Record<string, unknown> | null = null
          try {
            const raw: unknown = JSON.parse(data.slice(helloPrefix.length))
            parsed =
              raw && typeof raw === 'object' && !Array.isArray(raw)
                ? (raw as Record<string, unknown>)
                : null
          } catch {
            parsed = null
          }
          if (!parsed || parsed.v !== 1) {
            reportAuthFailed('Invalid peer handshake frame')
            return
          }
          let rc: string | null = null
          if (parsed.rc !== undefined) {
            if (decodeCanonicalBase64Url(parsed.rc, 43, 32) === null) {
              reportAuthFailed('Invalid peer handshake commitment')
              return
            }
            rc = parsed.rc as string
          }
          let reclaimCandidate: { id: string; secret: string } | null = null
          if (parsed.reclaim !== undefined) {
            const rec =
              parsed.reclaim && typeof parsed.reclaim === 'object' && !Array.isArray(parsed.reclaim)
                ? (parsed.reclaim as Record<string, unknown>)
                : null
            if (
              !rec ||
              typeof rec.id !== 'string' ||
              !isUuid(rec.id) ||
              rec.id === self ||
              rec.id === peer.id ||
              decodeCanonicalBase64Url(rec.secret, 22, 16) === null
            ) {
              reportAuthFailed('Invalid peer session reclaim proof')
              return
            }
            reclaimCandidate = { id: rec.id, secret: rec.secret as string }
          }
          let initialStreamTags: Array<[string, string]> | null = null
          if (parsed.st !== undefined) {
            initialStreamTags = parseIncomingStreamTags(parsed.st)
            if (!initialStreamTags) {
              reportAuthFailed('Invalid peer stream metadata')
              return
            }
          }
          let idProof: { pub: unknown; sig: unknown } | null = null
          if (parsed.id !== undefined) {
            if (!parsed.id || typeof parsed.id !== 'object' || Array.isArray(parsed.id)) {
              reportAuthFailed('Invalid peer identity proof')
              return
            }
            idProof = parsed.id as { pub: unknown; sig: unknown }
          }
          void (async () => {
            let verifiedUserId: string | null = null
            if (idProof) {
              const localSdp = pc.currentLocalDescription?.sdp ?? pc.localDescription?.sdp
              const remoteSdp = pc.currentRemoteDescription?.sdp ?? pc.remoteDescription?.sdp
              const localFp = extractUniqueDtlsFingerprint(localSdp)
              const remoteFp = extractUniqueDtlsFingerprint(remoteSdp)
              if (!localFp || !remoteFp) {
                if (!stopped && peer.link === link) {
                  reportAuthFailed('Missing unique DTLS fingerprint for identity verification')
                }
                return
              }
              verifiedUserId = await verifyIdentityProof(idProof, {
                appId,
                room: name,
                signerId: peer.id,
                verifierId: self,
                signerFp: remoteFp,
                verifierFp: localFp
              })
              if (stopped || peer.link !== link) return
              if (!verifiedUserId) {
                reportAuthFailed('Peer identity verification failed')
                return
              }
            }
            let reclaimMatch: { id: string; commit: string } | null = null
            if (reclaimCandidate) {
              const commit = await sha256Base64Url(
                `meshpost/1/reclaim:${reclaimCandidate.id}:${reclaimCandidate.secret}`
              )
              if (stopped || peer.link !== link) return
              if (commit) reclaimMatch = { id: reclaimCandidate.id, commit }
            }
            if (initialStreamTags) mergeRemoteStreamTags(link, initialStreamTags)
            link.verifiedUserId = verifiedUserId
            link.remoteReclaimCommit = rc
            link.pendingReclaimMatch = reclaimMatch
            link.helloVerified = true
            tryPromoteReady()
          })()
          return
        }
        if (
          typeof data === 'string' &&
          delivery === 'reliable' &&
          data.startsWith(rtcControlPrefix)
        ) {
          if (link.ready) handleRtcControl(peer, link, data)
          else if (earlyRtc.length < 16 && data.length <= maxRtcControlBytes) earlyRtc.push(data)
          return
        }
        if (!(data instanceof ArrayBuffer)) return
        if (data.byteLength > maxPacket) {
          if (delivery === 'reliable') drop(peer, link)
          return
        }
        const bytes = new Uint8Array(data)
        if (link.ready) packets.fire(peer.id, bytes, delivery)
        else if (early.length >= 64 || earlyBytes + bytes.byteLength > 256 * 1024) {
          if (delivery === 'reliable') drop(peer, link)
        } else {
          early.push([bytes, delivery])
          earlyBytes += bytes.byteLength
        }
      }
    }
    return link
  }

  async function negotiate(peer: Peer, attempt: number, remoteOffer?: string) {
    if (stopped || !peer.advertised || !signaling) return
    let link: Link | undefined
    try {
      link = createLink(peer, attempt)
      const { pc } = link
      if (remoteOffer !== undefined) {
        await pc.setRemoteDescription({ type: 'offer', sdp: remoteOffer })
        if (peer.link !== link) return
        link.remoteDescApplied = true
        if (peer.earlyIce?.attempt === attempt) {
          const earlyCandidates = peer.earlyIce.candidates
          delete peer.earlyIce
          applyRemoteCandidates(peer, link, earlyCandidates)
        }
        if (link.pendingCandidates.length > 0) {
          const queued = link.pendingCandidates.splice(0)
          applyRemoteCandidates(peer, link, queued)
        }
      }
      link.accepted = true
      const description =
        remoteOffer === undefined ? await pc.createOffer() : await pc.createAnswer()
      if (peer.link !== link) return
      const current = link
      const publish = (force = false) => {
        if (current.published || peer.link !== current) return
        if (!force && pc.iceGatheringState !== 'complete') return
        const local = pc.localDescription
        if (!local || (local.type !== 'offer' && local.type !== 'answer')) return
        clearTimeout(current.gather)
        delete current.gather
        current.published = true
        if (!signaling?.send(peer.id, { kind: local.type, attempt, sdp: local.sdp }))
          drop(peer, current)
      }
      if (useTrickle) {
        const outgoing: IceCandidatePayload[] = []
        let totalQueued = 0
        let gatheringDone = false
        const flushIce = () => {
          clearTimeout(current.iceFlush)
          delete current.iceFlush
          if (!current.published || peer.link !== current || current.ready || stopped) return
          while (outgoing.length > 0) {
            const batch = outgoing.splice(0, trickleBatchSize)
            signaling?.send(peer.id, { kind: 'ice', attempt, candidates: batch })
          }
        }
        const scheduleFlush = (immediate = false) => {
          if (!current.published || peer.link !== current || current.ready || stopped) return
          if (immediate || outgoing.length >= trickleBatchSize) {
            flushIce()
          } else if (!current.iceFlush) {
            current.iceFlush = setTimeout(flushIce, trickleBatchMs)
          }
        }
        pc.onicecandidate = (event) => {
          if (peer.link !== current || current.ready || stopped) return
          if (!event.candidate) {
            gatheringDone = true
            if (totalQueued < maxTrickleCandidates) {
              outgoing.push({ candidate: '' })
              totalQueued++
            }
            scheduleFlush(true)
            return
          }
          if (totalQueued >= maxTrickleCandidates) return
          outgoing.push({
            candidate: event.candidate.candidate,
            ...(event.candidate.sdpMid !== null ? { sdpMid: event.candidate.sdpMid } : {}),
            ...(event.candidate.sdpMLineIndex !== null
              ? { sdpMLineIndex: event.candidate.sdpMLineIndex }
              : {})
          })
          totalQueued++
          scheduleFlush(false)
        }
        await pc.setLocalDescription(description)
        if (peer.link !== current) return
        publish(true)
        if (outgoing.length > 0) scheduleFlush(gatheringDone)
      } else {
        // Send one complete SDP. Publish early after gatherTimeout so unreachable STUN never stalls,
        // while allowing extra time when relay/TURN candidates are required or configured.
        let hasRelay = false
        let hasSrflx = false
        let softExpired = false
        pc.onicecandidate = (event) => {
          if (peer.link !== current || current.published) return
          if (!event.candidate) {
            publish(true)
            return
          }
          const type = event.candidate.type
          if (type === 'relay') hasRelay = true
          else if (type === 'srflx') hasSrflx = true
          if (softExpired && (hasRelay || (!needsRelay && hasSrflx))) {
            publish(true)
          }
        }
        pc.onicegatheringstatechange = () => publish(false)
        await pc.setLocalDescription(description)
        if (peer.link !== current) return
        publish(false)
        if (!current.published) {
          const extendedGather =
            options.iceGatheringTimeoutMs === undefined
              ? Math.min(10_000, Math.floor(timeout / 2))
              : gatherTimeout
          current.gather = setTimeout(() => {
            softExpired = true
            const waitingForRelay = (needsRelay && !hasRelay) || (hasTurn && !hasRelay && !hasSrflx)
            if (waitingForRelay && extendedGather > gatherTimeout) {
              current.gather = setTimeout(() => publish(true), extendedGather - gatherTimeout)
            } else {
              publish(true)
            }
          }, gatherTimeout)
        }
      }
    } catch {
      if (link) drop(peer, link)
      else retry(peer)
    }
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
    if (self < peer.id) void negotiate(peer, ++nextAttempt)
    else {
      signaling.send(peer.id, { kind: 'need', previous: peer.previous })
      retry(peer)
    }
  }

  function receive(id: string, signal: Signal) {
    if (!isSignal(signal)) return
    const peer = peers.get(id)
    if (stopped || !peer?.advertised) return
    const link = peer.link
    if (signal.kind === 'need') {
      if (self >= id) return
      if (link) {
        if (signal.previous === link.attempt) {
          drop(peer, link, false, false)
          discover(peer)
        } else if (
          !link.ready &&
          !link.answerApplied &&
          link.published &&
          link.pc.signalingState === 'have-local-offer' &&
          link.pc.localDescription?.type === 'offer'
        ) {
          if (
            !signaling?.send(peer.id, {
              kind: 'offer',
              attempt: link.attempt,
              sdp: link.pc.localDescription.sdp
            })
          )
            drop(peer, link)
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
      void negotiate(peer, signal.attempt, prepareRemoteSdp(signal))
    } else if (signal.kind === 'ice') {
      if (link && signal.attempt === link.attempt) {
        const candidates = prepareRemoteCandidates(signal)
        if (link.remoteDescApplied) {
          applyRemoteCandidates(peer, link, candidates)
        } else {
          for (const item of candidates) {
            if (link.pendingCandidates.length >= maxTrickleCandidates) break
            link.pendingCandidates.push(item)
          }
        }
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
    } else if (
      signal.kind === 'answer' &&
      self < id &&
      link &&
      !link.answerApplied &&
      link.attempt === signal.attempt &&
      link.pc.signalingState === 'have-local-offer'
    ) {
      link.answerApplied = true
      void link.pc
        .setRemoteDescription({ type: 'answer', sdp: prepareRemoteSdp(signal) })
        .then(() => {
          if (stopped || peer.link !== link) return
          link.remoteDescApplied = true
          if (link.pendingCandidates.length > 0) {
            const queued = link.pendingCandidates.splice(0)
            applyRemoteCandidates(peer, link, queued)
          }
        })
        .catch(() => drop(peer, link))
    }
  }

  signaling = options.signaling({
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
        if (!supersededPeers.has(id)) present.add(id)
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
      const newlyRejected: string[] = []
      for (const id of present) {
        if (id === self) continue
        let peer = peers.get(id)
        if (!peer) {
          if (peers.size >= maxPeers) {
            if (!rejectedFull.has(id)) {
              rejectedFull.add(id)
              newlyRejected.push(id)
            }
            continue
          }
          peer = { id, advertised: true, previous: null, failures: 0 }
          peers.set(id, peer)
        }
        discover(peer)
      }
      for (const id of newlyRejected) {
        if (stopped) return
        errors.fire({ code: 'room-full', peerId: id, message: 'Room reached maxPeers limit' })
      }
    }
  })

  if (hasWindowEvents) {
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
  }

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
      let to: string | undefined
      let tag: string | undefined
      if (typeof toOrOptions === 'string') {
        to = toOrOptions
      } else if (toOrOptions !== undefined) {
        if (!toOrOptions || typeof toOrOptions !== 'object' || Array.isArray(toOrOptions)) {
          throw new TypeError('Invalid addStream options')
        }
        if (toOrOptions.to !== undefined && typeof toOrOptions.to !== 'string') {
          throw new TypeError('Invalid target peer ID')
        }
        if (
          toOrOptions.tag !== undefined &&
          (typeof toOrOptions.tag !== 'string' || !streamTagPattern.test(toOrOptions.tag))
        ) {
          throw new TypeError('Invalid stream tag')
        }
        to = toOrOptions.to
        tag = toOrOptions.tag
      }
      if (tag !== undefined) {
        localStreamTags.set(stream, tag)
      }
      if (to === undefined) {
        broadcastStreams.add(stream)
        for (const peer of peers.values()) {
          const link = peer.link
          if (link?.ready && attachStreamToLink(link, stream)) {
            enqueueRenegotiate(peer, link)
          }
        }
      } else {
        if (to === self) {
          if (!isStreamRegistered(stream)) localStreamTags.delete(stream)
          return
        }
        let set = peerStreams.get(to)
        if (!set) {
          set = new Set()
          peerStreams.set(to, set)
        }
        set.add(stream)
        const peer = peers.get(to)
        const link = peer?.link
        if (peer && link?.ready && attachStreamToLink(link, stream)) {
          enqueueRenegotiate(peer, link)
        }
      }
    },
    removeStream(stream, toOrOptions) {
      let to: string | undefined
      if (typeof toOrOptions === 'string') {
        to = toOrOptions
      } else if (toOrOptions !== undefined) {
        if (!toOrOptions || typeof toOrOptions !== 'object' || Array.isArray(toOrOptions)) {
          throw new TypeError('Invalid removeStream options')
        }
        if (toOrOptions.to !== undefined && typeof toOrOptions.to !== 'string') {
          throw new TypeError('Invalid target peer ID')
        }
        to = toOrOptions.to
      }
      if (stopped || !stream) return
      if (to === undefined) {
        if (!broadcastStreams.delete(stream)) return
        if (!isStreamRegistered(stream)) localStreamTags.delete(stream)
        for (const peer of peers.values()) {
          if (peerStreams.get(peer.id)?.has(stream)) continue
          const link = peer.link
          if (link?.ready && detachStreamFromLink(link, stream)) {
            enqueueRenegotiate(peer, link)
          }
        }
      } else {
        const set = peerStreams.get(to)
        if (!set?.delete(stream)) return
        if (set.size === 0) peerStreams.delete(to)
        if (!isStreamRegistered(stream)) localStreamTags.delete(stream)
        if (broadcastStreams.has(stream)) return
        const peer = peers.get(to)
        const link = peer?.link
        if (peer && link?.ready && detachStreamFromLink(link, stream)) {
          enqueueRenegotiate(peer, link)
        }
      }
    },
    async replaceStreamTrack(stream, oldTrack, newTrack) {
      if (stopped) throw new Error('Room is closed')
      if (!stream || typeof stream.getTracks !== 'function')
        throw new TypeError('Expected a MediaStream')
      if (
        !oldTrack ||
        typeof oldTrack.kind !== 'string' ||
        !newTrack ||
        typeof newTrack.kind !== 'string' ||
        oldTrack.kind !== newTrack.kind
      ) {
        throw new TypeError('Expected matching-kind MediaStreamTrack instances')
      }
      if (!isStreamRegistered(stream)) {
        throw new Error('Stream is not attached to this room')
      }
      if (oldTrack === newTrack) return
      if (stream.getTracks().includes(oldTrack)) stream.removeTrack(oldTrack)
      if (!stream.getTracks().includes(newTrack)) stream.addTrack(newTrack)
      const ops: Promise<void>[] = []
      for (const peer of peers.values()) {
        const link = peer.link
        const senderList = link?.senders.get(stream)
        if (!peer || !link || !senderList) continue
        let targetSender = senderList.find((s) => s.track === oldTrack)
        if (!targetSender) {
          const sameKind = senderList.filter((s) => s.track?.kind === newTrack.kind)
          if (sameKind.length === 1) targetSender = sameKind[0]
        }
        if (!targetSender) continue
        ops.push(
          targetSender.replaceTrack(newTrack).catch(() => {
            if (!stopped && peer.link === link && link.ready) {
              errors.fire({
                code: 'media-error',
                peerId: peer.id,
                message: 'Failed to replace media track'
              })
            }
          })
        )
      }
      if (ops.length > 0) await Promise.all(ops)
    },
    async getStats(peerId) {
      if (stopped || peerId === self) return null
      const peer = peers.get(peerId)
      const link = peer?.link
      if (!peer || !link?.ready) return null
      try {
        const report = await link.pc.getStats()
        if (stopped || peer.link !== link || !link.ready) return null
        return parsePeerStats(
          report,
          link.channels.unreliable.bufferedAmount,
          link.channels.reliable.bufferedAmount
        )
      } catch {
        return null
      }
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
        const channel = link?.channels[delivery]
        if (!link?.ready || channel?.readyState !== 'open') result.set(id, 'unavailable')
        else if (bytes.byteLength > Math.min(maxPacket, link.pc.sctp?.maxMessageSize || Infinity))
          result.set(id, 'too-large')
        else if (channel.bufferedAmount + bytes.byteLength > bufferLimit[delivery])
          result.set(id, 'busy')
        else {
          try {
            // Copy shared memory views to a browser-supported non-shared buffer.
            channel.send(
              bytes.buffer instanceof ArrayBuffer
                ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Uint8Array.from(bytes)
            )
            result.set(id, 'accepted')
          } catch (error) {
            const isOpError =
              ((typeof DOMException === 'function' && error instanceof DOMException) ||
                error instanceof Error) &&
              error.name === 'OperationError'
            result.set(id, isOpError ? 'busy' : 'unavailable')
          }
        }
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
          globalThis.reportError?.(error)
        }
      }
      if (hasWindowEvents) {
        window.removeEventListener('pagehide', onPageHide)
        window.removeEventListener('pageshow', onPageShow)
      }
      try {
        globalThis.sessionStorage?.removeItem(reclaimStorageKey)
      } catch {
        // Ignore storage errors.
      }
      signaling?.close()
      for (const peer of peers.values()) {
        peer.advertised = false
        clearTimeout(peer.retry)
        delete peer.retry
        if (peer.link) drop(peer, peer.link, true, false)
      }
      peers.clear()
      rejectedFull.clear()
      supersededPeers.clear()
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
        for (const stream of link.remoteStreams.values()) {
          out.push([peer.id, stream, remoteMetaFor(link, stream.id)])
        }
      }
      return out
    }
  })

  return room
}
