import { attachRoomCrypto, createRoomCrypto, toBase64Url } from './crypto.js'
import { isValidPeerIdentity, type PeerIdentity } from './identity.js'
import { createListeners, reportAsyncError } from './listeners.js'
import {
  defaultVideoMaxBitrate,
  maxSignalSdpChars,
  maxTracksPerPeer,
  maxTrickleCandidates,
  validatePositiveTimeout
} from './limits.js'
import { streamTagPattern } from './stream-tags.js'
import { createPeerLink, type PeerLink, type PeerLinkEnvironment } from './peer-link.js'
import type { DesiredStream, SenderEncoding } from './local-senders.js'
import { createAdmission, type AdmissionDecision, type LinkDropInfo } from './room-admission.js'
import { createSessionReclaim } from './room-reclaim.js'
import {
  isSignal,
  isUuid,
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
  setStreamEncoding(stream: MediaStream, encoding: VideoEncoding | null, to?: string): boolean
}

/**
 * Video send parameters for a published stream (docs/adr/0002 §1). Internal: helpers such as the
 * camera set them; the public Room interface is unchanged (ADR-0001).
 *
 * @internal
 */
export interface VideoEncoding {
  /**
   * Highest bitrate in bits per second (integer in `[30_000, 20_000_000]`). Unset means the
   * library default ceiling (`defaultVideoMaxBitrate`, 2.5 Mbps): a sender never runs uncapped.
   */
  readonly maxBitrate?: number
  /** Downscale factor relative to the captured frame (`[1, 16]`). */
  readonly scaleResolutionDownBy?: number
  /** `false`: keep the sender negotiated but send no frames. */
  readonly active?: boolean
}

const minEncodingBitrate = 30_000
const maxEncodingBitrate = 20_000_000
const maxEncodingScale = 16

function validateVideoEncoding(value: unknown): VideoEncoding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an encoding object')
  }
  const { maxBitrate, scaleResolutionDownBy, active } = value as Record<string, unknown>
  for (const key of Object.keys(value)) {
    if (key !== 'maxBitrate' && key !== 'scaleResolutionDownBy' && key !== 'active') {
      throw new TypeError(`Unknown encoding field: ${key}`)
    }
  }
  if (
    maxBitrate !== undefined &&
    (!Number.isInteger(maxBitrate) ||
      (maxBitrate as number) < minEncodingBitrate ||
      (maxBitrate as number) > maxEncodingBitrate)
  ) {
    throw new TypeError(
      `maxBitrate must be an integer in [${minEncodingBitrate}, ${maxEncodingBitrate}]`
    )
  }
  if (
    scaleResolutionDownBy !== undefined &&
    (typeof scaleResolutionDownBy !== 'number' ||
      !Number.isFinite(scaleResolutionDownBy) ||
      scaleResolutionDownBy < 1 ||
      scaleResolutionDownBy > maxEncodingScale)
  ) {
    throw new TypeError(`scaleResolutionDownBy must be a number in [1, ${maxEncodingScale}]`)
  }
  if (active !== undefined && typeof active !== 'boolean') {
    throw new TypeError('active must be a boolean')
  }
  return Object.freeze({
    ...(maxBitrate !== undefined ? { maxBitrate: maxBitrate as number } : {}),
    ...(scaleResolutionDownBy !== undefined ? { scaleResolutionDownBy } : {}),
    ...(active !== undefined ? { active } : {})
  })
}

/**
 * The most restrictive of a stream's default encoding and a link's override. When neither sets
 * `maxBitrate`, the library default ceiling applies, so every written encoding has one.
 */
function effectiveEncoding(
  base: VideoEncoding | undefined,
  override: VideoEncoding | undefined
): SenderEncoding | undefined {
  if (!base && !override) return undefined
  const lowest = Math.min(base?.maxBitrate ?? Infinity, override?.maxBitrate ?? Infinity)
  return {
    maxBitrate: lowest === Infinity ? defaultVideoMaxBitrate : lowest,
    scaleResolutionDownBy: Math.max(
      base?.scaleResolutionDownBy ?? 1,
      override?.scaleResolutionDownBy ?? 1
    ),
    active: base?.active !== false && override?.active !== false
  }
}

/**
 * Set the video send parameters of a published stream: its default for every link, or (with
 * `to`) an override for one joined peer's link. The effective encoding on a link is the most
 * restrictive of the two. `null` clears. Overrides end when the peer leaves; all of it ends when
 * the stream is unpublished. Returns false if nothing was set (stream not published, peer not
 * joined, or not a Meshpost room). Throws `TypeError` for invalid values. Audio is never touched.
 *
 * @internal
 */
export function setRoomStreamEncoding(
  room: Room,
  stream: MediaStream,
  encoding: VideoEncoding | null,
  options?: { readonly to?: string }
): boolean {
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('Expected an options object')
  }
  const to = options?.to
  if (to !== undefined && typeof to !== 'string') throw new TypeError('to must be a peer id')
  const checked = encoding === null ? null : validateVideoEncoding(encoding)
  return roomInternals.get(room)?.setStreamEncoding(stream, checked, to) ?? false
}

const roomInternals = new WeakMap<Room, RoomInternals>()

/** @internal */
export function isRoomClosed(room: Room): boolean {
  const internal = roomInternals.get(room)
  return internal ? internal.isClosed() : room.signalingState === 'closed'
}

function onRoomClose(room: Room, fn: () => void): () => void {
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
export interface RoomLifecycle {
  /** Aborted when the helper shuts down (use it for the helper's internal listeners). */
  readonly signal: AbortSignal
  /** Pure read: has the helper shut down? Safe anywhere, including mid-operation. */
  readonly isClosed: () => boolean
  /**
   * Like isClosed(), but first shuts the helper down if the room is closed and nobody told it (a
   * duck-typed room without close notification). Call only at entry points (public methods, the
   * start of room event listeners), never mid-operation: it may run onShutdown.
   */
  readonly check: () => boolean
  close(): void
}

/**
 * The one room-closed mechanism of room helpers (state, rpc, blob, channel, voice): `onShutdown`
 * runs once, when the room closes (`leave()` runs these hooks first) or the helper is closed. It
 * must not call user callbacks synchronously (settle promises, clear listeners without firing).
 *
 * @internal
 */
export function bindRoomLifecycle(room: Room, onShutdown: () => void): RoomLifecycle {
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
    check() {
      if (!closed && isRoomClosed(room)) close()
      return closed
    },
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

/** Shared fields of one video stream on one link (see `room.getMediaStats()`). */
export interface VideoStreamStats {
  /** Local `MediaStream.id` (sent) or the remote stream id (received). */
  readonly streamId: string
  /** The stream's tag on this link, or `null`. */
  readonly tag: string | null
  /** Frame size currently encoded (sent) or decoded (received), or `null` if not reported. */
  readonly width: number | null
  readonly height: number | null
  readonly framesPerSecond: number | null
  /** Report time (ms). Diff two samples' byte counts and timestamps for a bitrate. */
  readonly timestamp: number
}

/** The video send parameters the library last applied to a sender. */
export interface VideoEncodingStats {
  readonly active: boolean
  readonly maxBitrate: number
  readonly scaleResolutionDownBy: number
}

/** One video stream sent to a peer. */
export interface VideoSendStats extends VideoStreamStats {
  /** Cumulative RTP payload bytes this sender sent on the current connection. */
  readonly bytesSent: number
  /** Why the encoder lowers quality now, or `null` if not reported. */
  readonly qualityLimitationReason: 'none' | 'cpu' | 'bandwidth' | 'other' | null
  /** Parameters the library last applied to this sender, or `null` (never set: browser default). */
  readonly encoding: VideoEncodingStats | null
}

/** One video stream received from a peer. */
export interface VideoReceiveStats extends VideoStreamStats {
  /** Cumulative RTP payload bytes received on the current connection. */
  readonly bytesReceived: number
}

/** Shared fields of one audio stream on one link (see `room.getMediaStats()`). */
export interface AudioStreamStats {
  /** Local `MediaStream.id` (sent) or the remote stream id (received). */
  readonly streamId: string
  /** The stream's tag on this link, or `null`. */
  readonly tag: string | null
  /** Report time (ms). Diff two samples' counters and timestamps for rates. */
  readonly timestamp: number
}

/** One audio stream sent to a peer. */
export interface AudioSendStats extends AudioStreamStats {
  /** Cumulative RTP payload bytes this sender sent on the current connection. */
  readonly bytesSent: number
  /** Cumulative RTP packets sent. */
  readonly packetsSent: number
}

/** One audio stream received from a peer. */
export interface AudioReceiveStats extends AudioStreamStats {
  /** Cumulative RTP payload bytes received on the current connection. */
  readonly bytesReceived: number
  /** Cumulative RTP packets received. */
  readonly packetsReceived: number
  /** Cumulative RTP packets lost as the browser reports it; a negative count (duplicates) reads as 0. */
  readonly packetsLost: number
  /** Current interarrival jitter in milliseconds, or `null` if not reported. */
  readonly jitterMs: number | null
}

/** Audio and video sent to and received from one peer, returned by `room.getMediaStats()`. */
export interface PeerMediaStats {
  readonly audio: {
    readonly sent: readonly AudioSendStats[]
    readonly received: readonly AudioReceiveStats[]
  }
  readonly video: {
    readonly sent: readonly VideoSendStats[]
    readonly received: readonly VideoReceiveStats[]
  }
}

/** Structured error codes emitted via `room.onError()`. */
export type RoomErrorCode =
  | 'room-full'
  | 'ice-failed'
  | 'media-error'
  | 'encoding-failed'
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
  /**
   * Read per-stream media statistics for a connected peer. Audio: byte and packet counts, and
   * for received audio the packets lost and jitter. Video: frame size, frame rate and byte
   * counts, and the send parameters the library applied. `null` if the peer is not connected.
   * Costs one stats call per audio or video track.
   */
  getMediaStats(peerId: string): Promise<PeerMediaStats | null>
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
  /**
   * Publish a local MediaStream to all connected/future peers (broadcast), or selectively to one peer (`to`),
   * optionally carrying a semantic `tag`. The stream's tracks are snapshotted on the first call (later calls
   * with another target reuse the snapshot; tracks added to `stream` afterwards are not sent), and `stream`
   * itself is never mutated. Ignores streams with no tracks. Throws if a track has ended or is already published
   * in another stream, or if the stream is already published with a different `tag`. Peers are updated
   * asynchronously. A published track the browser ends (`'ended'`) is unpublished automatically: dropped from the
   * stream, or the stream is unpublished with its last track.
   *
   * A target (`to`) must be a peer ID (`TypeError` otherwise) of a peer currently in `room.peers`; any other
   * target registers nothing and returns `false`. A target is bound to that peer's `peerUserId()`: it survives the
   * peer's transient reconnects, ends when the peer leaves for good, and is dropped if the peer comes back with a
   * different `userId`. Targeted media is sent only to joined peers (never on the initial offer). Returns `true`
   * when the stream is registered for the requested target.
   */
  addStream(stream: MediaStream, toOrOptions?: string | AddStreamOptions): boolean
  /**
   * Remove the broadcast (`to` omitted) or one targeted (`to`) registration of a published MediaStream.
   * Peers are updated asynchronously; to cut media instantly, set `track.enabled = false` or call `track.stop()`.
   * Does not stop local tracks.
   */
  removeStream(stream: MediaStream, toOrOptions?: string | RemoveStreamOptions): void
  /**
   * Swap `oldTrack` for `newTrack` in the published snapshot of `stream` (peers use `RTCRtpSender.replaceTrack()`
   * without SDP renegotiation). Resolves once every link has converged or been dropped (`'media-error'`, retried).
   * Rejects only if the room is closed, `stream` is not published, `oldTrack` is not in its published snapshot,
   * an argument is not a track, kinds differ, `newTrack` has ended, or `newTrack` is already published.
   * `oldTrack === newTrack` is a no-op. Never mutates `stream` (update your own preview) and never stops `oldTrack`.
   * If `oldTrack` ended and was dropped automatically, `newTrack` takes its slot back (renegotiates); if that
   * emptied and unpublished the stream, rejects with `oldTrack ended and its stream was unpublished`.
   */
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
/** Default cap of the extended ICE gathering wait (otherwise half the handshake timeout). */
const extendedGatherCapMs = 10_000
const maxPeersDefault = 32
const maxPendingPeersCap = 32
const maxAdvertisedOverflow = 256
const maxRejectedFull = 512
// Max attempt-number jump accepted once a baseline exists (prevents attempt-space exhaustion DoS).
const maxAttemptJump = 1024
type Timer = ReturnType<typeof setTimeout>

/** Per-peer connection state owned by Room; admission policy lives in `room-admission.ts`. */
interface Conn {
  link?: PeerLink
  /** Attempt of the last committed link (sent with `need`, baseline for incoming attempts). */
  previous: number | null
  earlyIce?: { attempt: number; candidates: IceCandidatePayload[] }
  retry?: Timer
  /**
   * The last attempt's initial offer was too large to deliver (over the signal limit locally, or a
   * 0-RTT attempt that never connected: a relay may drop large events silently). The next attempt
   * sends no 0-RTT media; it is attached in-band once the link is ready. Cleared on ready.
   */
  zeroRttOff?: boolean
}

interface Publication {
  /**
   * What links should send for this stream: its tag and its tracks by slot. Room-owned, frozen,
   * and replaced (never mutated) on every change, so links can detect changes by identity.
   */
  media: DesiredStream
  broadcast: boolean
  /** Targeted peer ID → the `peerUserId()` it was registered for (identity-bound, see addStream). */
  readonly targets: Map<string, string | null>
  /** Video send parameters for every link (internal, setRoomStreamEncoding). */
  encoding?: VideoEncoding
  /** Per-link overrides by joined peer ID; cleared when the peer leaves. */
  readonly peerEncodings: Map<string, VideoEncoding>
}

/**
 * Every peer may see at most `maxTracksPerPeer` published tracks (what the peer accepts; a
 * publication has at least one track, so this also keeps it within `maxStreamsPerPeer`). A
 * publication visible to a peer is broadcast or targeted at it; one that is both counts once.
 */
function publicationLimitExceeded(publications: Iterable<Publication>): string | null {
  let broadcastTracks = 0
  const targeted = new Map<string, number>()
  for (const p of publications) {
    const tracks = p.media.tracks.length
    if (p.broadcast) {
      broadcastTracks += tracks
      continue
    }
    for (const peer of p.targets.keys()) targeted.set(peer, (targeted.get(peer) ?? 0) + tracks)
  }
  let tracks = broadcastTracks
  for (const count of targeted.values()) tracks = Math.max(tracks, broadcastTracks + count)
  return tracks > maxTracksPerPeer
    ? `Too many tracks published to one peer (max ${maxTracksPerPeer})`
    : null
}

function isMediaStreamLike(value: unknown): value is MediaStream {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as MediaStream).getTracks === 'function' &&
    typeof (value as MediaStream).id === 'string'
  )
}

function isMediaTrackLike(value: unknown): value is MediaStreamTrack {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as MediaStreamTrack).kind === 'string' &&
    typeof (value as MediaStreamTrack).id === 'string' &&
    typeof (value as MediaStreamTrack).addEventListener === 'function' &&
    typeof (value as MediaStreamTrack).removeEventListener === 'function'
  )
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
  validatePositiveTimeout(timeout, 'Invalid handshake timeout')
  const gatherTimeout =
    options.iceGatheringTimeoutMs ??
    Math.min(gatherTimeoutDefault, Math.max(1, Math.floor(timeout / 2)))
  validatePositiveTimeout(gatherTimeout, 'Invalid ICE gathering timeout')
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
  const conns = new Map<string, Conn>()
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
      for (const conn of conns.values()) conn.link?.sendUnloadLeave()
    }
  })

  // Room is the single owner of local publications (docs/behavior.md, "Media streams").
  // Keys are caller MediaStream handles (their ids become remote stream ids); the track lists are
  // Room-owned snapshots, so callers can never desynchronise them by mutating their MediaStream.
  // Each ready PeerLink converges its RTP senders towards desiredMediaFor(peerId) on its own queue.
  const publications = new Map<MediaStream, Publication>()
  /**
   * Peers whose onPeerJoin fired and whose onPeerLeave has not: exactly `room.peers`. Added right
   * before joins.fire, removed right before the leave events.
   */
  const joined = new Set<string>()

  /**
   * Drop targets registered for `id` (all of them, or those whose bound userId `keep` rejects).
   * A publication left without any audience is unpublished.
   */
  const pruneTargets = (id: string, keep?: (boundUserId: string | null) => boolean) => {
    let changed = false
    for (const [stream, publication] of [...publications]) {
      if (!publication.targets.has(id)) continue
      if (keep?.(publication.targets.get(id)!)) continue
      publication.targets.delete(id)
      changed = true
      if (!publication.broadcast && publication.targets.size === 0) removePublication(stream)
    }
    if (changed) void syncLinks()
  }

  const desiredMediaFor = (peerId: string): Map<MediaStream, DesiredStream> => {
    const desired = new Map<MediaStream, DesiredStream>()
    for (const [stream, publication] of publications) {
      // Targeted media only for a joined peer: never on a 0-RTT offer, i.e. never before Room
      // has checked a returning peer's identity against the target's binding (onReady).
      if (publication.broadcast || (joined.has(peerId) && publication.targets.has(peerId))) {
        desired.set(stream, publication.media)
      }
    }
    return desired
  }

  const publicationLimitError = () => publicationLimitExceeded(publications.values())

  // A published track the user agent ends (the browser's "Stop sharing", an unplugged camera, a
  // revoked permission) leaves its publication: its slot is dropped, or the whole stream is
  // unpublished if it was the last track, so peers never keep a frozen tile. Only a real 'ended'
  // event counts (track.stop() fires none; the caller then calls removeStream()).
  const endedListeners = new Map<MediaStreamTrack, () => void>()
  /** Tracks dropped because they ended, for replaceStreamTrack() recovery. */
  const droppedTracks = new WeakMap<
    MediaStreamTrack,
    { readonly stream: MediaStream; readonly publication: Publication; readonly slot: number }
  >()
  let endedTracks = new Set<MediaStreamTrack>()

  const flushEndedTracks = () => {
    const ended = endedTracks
    endedTracks = new Set()
    if (stopped) return
    let changed = false
    for (const [stream, publication] of [...publications]) {
      const { tag, tracks } = publication.media
      const keep = tracks.filter((t) => !(ended.has(t) && t.readyState === 'ended'))
      if (keep.length === tracks.length) continue
      changed = true
      tracks.forEach((track, slot) => {
        if (keep.includes(track)) return
        unwatchTrack(track)
        droppedTracks.set(track, { stream, publication, slot })
      })
      if (keep.length === 0) removePublication(stream)
      else publication.media = Object.freeze({ tag, tracks: Object.freeze(keep) })
    }
    if (changed) void syncLinks()
  }

  const watchTrack = (track: MediaStreamTrack) => {
    if (endedListeners.has(track)) return
    const onEnded = () => {
      // Anyone can dispatch a synthetic 'ended': act only on a track that really ended.
      if (stopped || track.readyState !== 'ended' || !publishedTrackOwner(track)) return
      // Batch tracks ending together (e.g. video + audio of a screen share): one change.
      if (endedTracks.size === 0) queueMicrotask(flushEndedTracks)
      endedTracks.add(track)
    }
    track.addEventListener('ended', onEnded)
    endedListeners.set(track, onEnded)
  }

  const unwatchTrack = (track: MediaStreamTrack) => {
    const onEnded = endedListeners.get(track)
    if (!onEnded) return
    endedListeners.delete(track)
    track.removeEventListener('ended', onEnded)
  }

  const removePublication = (stream: MediaStream) => {
    const publication = publications.get(stream)
    if (!publication) return
    for (const track of publication.media.tracks) unwatchTrack(track)
    publications.delete(stream)
  }

  const publishedTrackOwner = (track: MediaStreamTrack): MediaStream | undefined => {
    for (const [stream, publication] of publications) {
      if (publication.media.tracks.includes(track)) return stream
    }
    return undefined
  }

  const syncLinks = async (): Promise<void> => {
    const pending: Promise<void>[] = []
    for (const conn of conns.values()) {
      if (conn.link) pending.push(conn.link.syncMedia())
    }
    await Promise.all(pending)
  }

  const extendedGather =
    options.iceGatheringTimeoutMs === undefined
      ? Math.min(extendedGatherCapMs, Math.floor(timeout / 2))
      : gatherTimeout

  const prepareRemoteSdp = (signal: Extract<Signal, { kind: 'offer' | 'answer' }>) =>
    needsRelay ? signal.sdp : withLoopbackFallback(signal).sdp

  const prepareRemoteCandidates = (signal: Extract<Signal, { kind: 'ice' }>) =>
    needsRelay ? signal.candidates : withLoopbackFallback(signal).candidates

  const canReachPeer = (id: string): boolean => {
    if (!signaling) return false
    return typeof signaling.canReach === 'function' ? signaling.canReach(id) : state === 'online'
  }

  const admission = createAdmission({
    self,
    maxPeers,
    maxPendingPeers,
    maxOverflow: maxAdvertisedOverflow,
    maxRejectedFull,
    canReach: canReachPeer,
    isSuperseded: (id) => reclaim.isSuperseded(id),
    now: Date.now,
    random: Math.random
  })

  const connOf = (id: string): Conn => {
    let conn = conns.get(id)
    if (!conn) {
      conn = { previous: null }
      conns.set(id, conn)
    }
    return conn
  }

  const clearRetry = (conn: Conn) => {
    clearTimeout(conn.retry)
    delete conn.retry
  }

  function apply(decisions: readonly AdmissionDecision[]) {
    for (const d of decisions) {
      if (stopped) return
      switch (d.type) {
        case 'connect':
          startLink(d.id, ++nextAttempt)
          break
        case 'send-need':
          signaling?.send(d.id, { kind: 'need', previous: conns.get(d.id)?.previous ?? null })
          break
        case 'schedule-retry': {
          const conn = connOf(d.id)
          // A synchronously delivered signal may already have started a link in this batch.
          if (conn.link) break
          clearRetry(conn)
          conn.retry = setTimeout(() => {
            if (conn.retry === undefined) return
            delete conn.retry
            apply(admission.retryFired(d.id))
          }, d.delayMs)
          break
        }
        case 'cancel-retry': {
          const conn = conns.get(d.id)
          if (conn) clearRetry(conn)
          break
        }
        case 'evict': {
          // Never-joined peer: close its link without a leave notice or events.
          const conn = conns.get(d.id)
          if (!conn) break
          clearRetry(conn)
          conns.delete(d.id)
          conn.link?.close({ flushLeave: false })
          break
        }
        case 'forget': {
          const conn = conns.get(d.id)
          if (conn && !conn.link) {
            clearRetry(conn)
            conns.delete(d.id)
            // Gone for good: its targeted registrations end.
            pruneTargets(d.id)
          }
          break
        }
        case 'report':
          errors.fire({ code: d.code, peerId: d.id, message: d.message })
          break
      }
    }
  }

  /** The link is gone (dropped by itself or closed by us): fire leave events, then re-plan. */
  function linkGone(
    id: string,
    link: PeerLink,
    endedStreams: ReadonlyArray<readonly [MediaStream, PeerStreamMeta]>,
    info: LinkDropInfo
  ) {
    const conn = conns.get(id)
    if (!conn || conn.link !== link) return
    delete conn.link
    if (link.attemptCommitted) conn.previous = link.attempt
    if (conn.earlyIce?.attempt === link.attempt) delete conn.earlyIce
    // Leave events exactly for a joined peer (onPeerJoin before onPeerLeave, room.peers in sync).
    if (joined.delete(id)) {
      // Per-link encodings exist only for joined peers.
      for (const publication of publications.values()) publication.peerEncodings.delete(id)
      for (const [stream, meta] of endedStreams) peerStreamEndListeners.fire(id, stream, meta)
      leaves.fire(id)
    }
    // A leave the peer announced is permanent: its targeted registrations end.
    if (info.remoteLeave) pruneTargets(id)
    if (!stopped) apply(admission.linkDropped(id, info))
  }

  function drop(id: string, link: PeerLink, flushLeave: boolean, shouldRetry: boolean) {
    if (conns.get(id)?.link !== link) return
    linkGone(id, link, link.close({ flushLeave }), { shouldRetry })
  }

  const acceptsAttempt = (baseline: number, attempt: number) =>
    attempt > baseline && (baseline === 0 || attempt - baseline <= maxAttemptJump)

  const linkEnv: PeerLinkEnvironment = {
    appId,
    roomName: name,
    self,
    PeerConnection,
    rtcConfig,
    // Live: the signaling adapter decides trickle after the room exists. Never copy this object.
    get useTrickle() {
      return useTrickle
    },
    needsRelay,
    hasTurn,
    timeoutMs: timeout,
    gatherTimeoutMs: gatherTimeout,
    extendedGatherMs: extendedGather,
    identity,
    peerAuthKeyPromise,
    localReclaimCommitPromise: reclaim.localCommitPromise,
    getPendingReclaim: reclaim.getPendingReclaim
  }

  function startLink(id: string, attempt: number, remoteOffer?: string) {
    if (stopped || !signaling) return
    const gate = admission.linkStarting(id)
    apply(gate.decisions)
    if (!gate.allowed || stopped) return
    const conn = connOf(id)
    clearRetry(conn)
    const isCurrent = () => !stopped && conns.get(id)?.link === link
    let link: PeerLink | undefined
    let constructionDrop = false
    try {
      link = createPeerLink({
        env: linkEnv,
        peerId: id,
        attempt,
        getDesiredMedia: () => desiredMediaFor(id),
        getDesiredEncoding: (stream) => {
          const publication = publications.get(stream)
          return publication
            ? effectiveEncoding(publication.encoding, publication.peerEncodings.get(id))
            : undefined
        },
        zeroRtt: !conn.zeroRttOff,
        events: {
          onPublishSdp(kind, sdp) {
            // Receivers drop larger descriptions; retry without 0-RTT media (which drops this link).
            if (sdp.length > maxSignalSdpChars) {
              conn.zeroRttOff = true
              return false
            }
            return Boolean(signaling?.send(id, { kind, attempt, sdp }))
          },
          onSendIce(candidates) {
            signaling?.send(id, { kind: 'ice', attempt, candidates })
          },
          onReclaim(reclaimMatch) {
            if (!isCurrent()) return false
            const oldLink = conns.get(reclaimMatch.id)?.link
            if (oldLink?.reclaimCommit && oldLink.reclaimCommit === reclaimMatch.commit) {
              reclaim.markSuperseded(reclaimMatch.id)
              apply(admission.superseded(reclaimMatch.id))
              pruneTargets(reclaimMatch.id)
              drop(reclaimMatch.id, oldLink, false, false)
            }
            return isCurrent()
          },
          onReady() {
            if (!isCurrent() || !link) return
            const verdict = admission.linkReady(id)
            // A rejected link (room full) is closed by the 'evict' decision, never joined. Reports
            // (room-full for overflow peers) fire after the join, so listeners always see room.peers
            // consistent with the join/leave events they have received.
            apply(verdict.decisions.filter((d) => d.type !== 'report'))
            delete conn.zeroRttOff
            if (verdict.join && isCurrent()) {
              // A returning peer under another identity loses the targets bound to the old one.
              const userId = link.userId
              pruneTargets(id, (bound) => bound === userId)
              joined.add(id)
              joins.fire(id)
            }
            if (!stopped) apply(verdict.decisions.filter((d) => d.type === 'report'))
          },
          onDrop(event) {
            // PeerLink never fires events synchronously from its constructor; a drop then would
            // mean the link failed to start.
            if (!link) {
              constructionDrop = true
              return
            }
            // A 0-RTT attempt that never connected: its offer may have been too large for a relay.
            if (link.initialMedia && !link.ready && event.error?.code === 'ice-failed') {
              conn.zeroRttOff = true
            }
            linkGone(id, link, event.endedStreams, {
              shouldRetry: event.shouldRetry,
              mediaFailure: event.mediaFailure === true,
              ...(event.remoteLeave ? { remoteLeave: true } : {}),
              ...(event.error ? { error: event.error } : {})
            })
          },
          onPacket(bytes, delivery) {
            if (isCurrent()) packets.fire(id, bytes, delivery)
          },
          onDrain(delivery) {
            if (isCurrent()) drains.fire(id, delivery)
          },
          onStream(stream, meta) {
            if (isCurrent()) peerStreamListeners.fire(id, stream, meta)
          },
          onStreamEnd(stream, meta) {
            if (isCurrent()) peerStreamEndListeners.fire(id, stream, meta)
          },
          onMediaError(message) {
            if (isCurrent()) errors.fire({ code: 'media-error', peerId: id, message })
          },
          onEncodingError(message) {
            if (isCurrent()) errors.fire({ code: 'encoding-failed', peerId: id, message })
          }
        }
      })
    } catch {
      apply(admission.linkFailed(id))
      return
    }
    if (constructionDrop) {
      apply(admission.linkFailed(id))
      return
    }
    conn.link = link
    let earlyCandidates: readonly IceCandidatePayload[] | undefined
    if (remoteOffer !== undefined && conn.earlyIce?.attempt === attempt) {
      earlyCandidates = conn.earlyIce.candidates
      delete conn.earlyIce
    }
    void link.start(remoteOffer, earlyCandidates)
  }

  function receive(id: string, signal: Signal) {
    if (!isSignal(signal) || stopped) return
    apply(admission.signalReceived(id))
    if (stopped || !admission.isActive(id)) return
    const conn = connOf(id)
    const link = conn.link
    if (signal.kind === 'need') {
      if (self >= id) return
      if (!link) {
        apply(admission.needReceived(id))
      } else if (signal.previous === link.attempt) {
        drop(id, link, false, false)
        apply(admission.dial(id))
      } else {
        link.resendOfferIfPending()
      }
    } else if (signal.kind === 'offer') {
      const baseline = link?.attempt ?? conn.previous ?? 0
      if (self <= id || !acceptsAttempt(baseline, signal.attempt)) return
      if (!link && admission.inMediaBackoff(id)) return
      if (link) drop(id, link, false, false)
      startLink(id, signal.attempt, prepareRemoteSdp(signal))
    } else if (signal.kind === 'ice') {
      if (link && signal.attempt === link.attempt) {
        link.addRemoteCandidates(prepareRemoteCandidates(signal))
      } else if (self > id && acceptsAttempt(link?.attempt ?? conn.previous ?? 0, signal.attempt)) {
        if (!conn.earlyIce || signal.attempt > conn.earlyIce.attempt) {
          conn.earlyIce = { attempt: signal.attempt, candidates: [] }
        }
        if (conn.earlyIce.attempt === signal.attempt) {
          for (const item of prepareRemoteCandidates(signal)) {
            if (conn.earlyIce.candidates.length >= maxTrickleCandidates) break
            conn.earlyIce.candidates.push(item)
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
      if (next !== 'online') apply(admission.reachabilityLost())
      status.fire(next, reason)
      if (!stopped && state === 'online') apply(admission.resume())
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
      apply(admission.roster(present))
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

  apply(admission.resume())

  const closeHooks = new Set<() => void>()
  const connected = () => [...joined]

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
      return joined.has(peerId) ? (conns.get(peerId)?.link?.userId ?? null) : null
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
      if (!isMediaStreamLike(stream)) throw new TypeError('Expected a MediaStream')
      const { to, tag } = parseStreamTarget(toOrOptions, true)
      if (to !== undefined && !isUuid(to)) throw new TypeError('Invalid target peer ID')
      if (to === self) return false
      let publication = publications.get(stream)
      const isNew = publication === undefined
      if (publication) {
        if (tag !== undefined && tag !== publication.media.tag) {
          throw new Error(
            'Stream is already published with a different tag; remove all active registrations before changing its tag'
          )
        }
      } else {
        const tracks = [...new Set(stream.getTracks())]
        if (tracks.length === 0) return false
        for (const track of tracks) {
          if (!isMediaTrackLike(track)) throw new TypeError('Expected MediaStreamTrack items')
          if (track.readyState === 'ended') throw new Error('Cannot publish an ended track')
          if (publishedTrackOwner(track)) {
            throw new Error('Track is already published in another stream')
          }
        }
        // Targets exist only for joined peers (bounded by maxPeers): nothing to register.
        if (to !== undefined && !joined.has(to)) return false
        publication = {
          media: Object.freeze({ tag, tracks: Object.freeze(tracks) }),
          broadcast: false,
          targets: new Map(),
          peerEncodings: new Map()
        }
        publications.set(stream, publication)
      }
      // An existing target of a peer that is reconnecting stays registered (resumes on its join).
      if (to !== undefined && !joined.has(to)) return publication.targets.has(to)
      const wasBroadcast = publication.broadcast
      const addedTarget = to !== undefined && !publication.targets.has(to)
      const previousBinding = to !== undefined ? publication.targets.get(to) : undefined
      if (to === undefined) publication.broadcast = true
      else publication.targets.set(to, conns.get(to)?.link?.userId ?? null)
      const overLimit = publicationLimitError()
      if (overLimit) {
        // Undo: the call has no effect.
        if (isNew) publications.delete(stream)
        publication.broadcast = wasBroadcast
        if (addedTarget) publication.targets.delete(to)
        else if (to !== undefined) publication.targets.set(to, previousBinding!)
        throw new RangeError(overLimit)
      }
      // Same synchronous block as the readiness check: no track can end unobserved.
      if (isNew) for (const track of publication.media.tracks) watchTrack(track)
      void syncLinks()
      return true
    },
    removeStream(stream, toOrOptions) {
      if (stopped || !stream) return
      const { to } = parseStreamTarget(toOrOptions, false)
      const publication = publications.get(stream)
      if (!publication) return
      if (to === undefined) {
        if (!publication.broadcast) return
        publication.broadcast = false
      } else if (!publication.targets.delete(to)) {
        return
      }
      if (!publication.broadcast && publication.targets.size === 0) removePublication(stream)
      void syncLinks()
    },
    async replaceStreamTrack(stream, oldTrack, newTrack) {
      if (stopped) throw new Error('Room is closed')
      if (!isMediaStreamLike(stream)) throw new TypeError('Expected a MediaStream')
      if (!isMediaTrackLike(oldTrack) || !isMediaTrackLike(newTrack)) {
        throw new TypeError('Expected MediaStreamTrack arguments')
      }
      const publication = publications.get(stream)
      const dropped = droppedTracks.get(oldTrack)
      // The stream oldTrack ended in was unpublished (perhaps re-published since: a new
      // publication that never held oldTrack).
      if (dropped?.stream === stream && dropped.publication !== publication) {
        throw new Error('oldTrack ended and its stream was unpublished')
      }
      if (!publication) throw new Error('Stream is not published')
      // An oldTrack that ended was dropped from the stream; newTrack takes its slot back.
      const restore = dropped?.publication === publication ? dropped : undefined
      if (!restore && !publication.media.tracks.includes(oldTrack)) {
        throw new Error('oldTrack is not published in this stream')
      }
      if (oldTrack === newTrack && !restore) return
      if (newTrack.kind !== oldTrack.kind) {
        throw new TypeError('newTrack must have the same kind as oldTrack')
      }
      if (newTrack.readyState === 'ended') throw new Error('newTrack has already ended')
      if (publishedTrackOwner(newTrack)) throw new Error('newTrack is already published')
      const previous = publication.media
      const { tag, tracks } = previous
      if (restore) {
        const next = [...tracks]
        next.splice(Math.min(restore.slot, next.length), 0, newTrack)
        publication.media = Object.freeze({ tag, tracks: Object.freeze(next) })
        const overLimit = publicationLimitError()
        if (overLimit) {
          publication.media = previous
          throw new RangeError(overLimit)
        }
        droppedTracks.delete(oldTrack)
      } else {
        // Same slot, new track: links swap it on the sender that carried oldTrack.
        publication.media = Object.freeze({
          tag,
          tracks: Object.freeze(tracks.map((t) => (t === oldTrack ? newTrack : t)))
        })
        unwatchTrack(oldTrack)
      }
      watchTrack(newTrack)
      await syncLinks()
    },
    async getStats(peerId) {
      if (stopped || peerId === self) return null
      return (await conns.get(peerId)?.link?.getStats()) ?? null
    },
    async getMediaStats(peerId) {
      if (stopped || peerId === self) return null
      return (await conns.get(peerId)?.link?.getMediaStats()) ?? null
    },
    send(bytes, { to, delivery = 'unreliable' } = {}) {
      if (stopped) throw new Error('Room is closed')
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a Uint8Array')
      if (delivery !== 'unreliable' && delivery !== 'reliable')
        throw new TypeError('Invalid delivery mode')
      const result = new Map<string, SendResult>()
      const targets = to === undefined ? connected() : [to]
      for (const id of targets) {
        const link = joined.has(id) ? conns.get(id)?.link : undefined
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
      for (const [id, conn] of [...conns]) {
        clearRetry(conn)
        if (conn.link) drop(id, conn.link, true, false)
      }
      conns.clear()
      joined.clear()
      for (const stream of [...publications.keys()]) removePublication(stream)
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
      for (const [id, conn] of conns) {
        if (!joined.has(id) || !conn.link) continue
        for (const [stream, meta] of conn.link.getRemoteStreams()) out.push([id, stream, meta])
      }
      return out
    },
    setStreamEncoding(stream, encoding, to) {
      if (stopped) return false
      const publication = publications.get(stream)
      if (!publication) return false
      if (to === undefined) {
        if (encoding) publication.encoding = encoding
        else delete publication.encoding
        void syncLinks()
        return true
      }
      // Overrides only for joined peers (bounded by the roster, cleared on leave).
      if (!joined.has(to)) return false
      if (encoding) publication.peerEncodings.set(to, encoding)
      else publication.peerEncodings.delete(to)
      void conns.get(to)?.link?.syncMedia()
      return true
    }
  })

  return room
}
