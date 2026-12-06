import { isValidPeerIdentity, type PeerIdentity } from './identity.js'
import { createListeners, reportAsyncError } from './listeners.js'
import { buildHelloFrame, helloPrefix, parseHelloFrame, verifyHelloFrame } from './room-hello.js'
import { maxTrickleCandidates, setAndPublishLocalDescription } from './room-ice.js'
import {
  createRoomMedia,
  maxRemoteStreamsPerPeer,
  maxRtcControlBytes,
  rtcControlPrefix,
  type MediaLink
} from './room-media.js'
import { createSessionReclaim } from './room-reclaim.js'
import { parsePeerStats } from './room-stats.js'
import {
  isSignal,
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

const maxPacket = 16 * 1024
const bufferLimit = { unreliable: 64 * 1024, reliable: 256 * 1024 }
const establishTimeout = 35_000
const gatherTimeoutDefault = 2_500
const maxPeersDefault = 32
const disconnectGrace = 8_000
const leaveNotice = 'meshpost/1/leave'
type Timer = ReturnType<typeof setTimeout>
interface Link extends MediaLink {
  attempt: number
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
    isStopped: () => stopped,
    sendUnloadLeaveNotices() {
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
  })

  const media = createRoomMedia<Link>({
    self,
    isStopped: () => stopped,
    peers,
    onError: (err) => errors.fire(err),
    onStreamEnd: (peerId, stream, meta) => peerStreamEndListeners.fire(peerId, stream, meta)
  })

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
        peerStreamEndListeners.fire(peer.id, stream, media.remoteMetaFor(link, stream.id))
      }
    }
    media.clearLinkMedia(link)
    if (link.ready) leaves.fire(peer.id)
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
      for (const stream of media.desiredStreamsFor(peer.id)) {
        media.attachStreamToLink(link, stream)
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
      if (link.ready)
        peerStreamListeners.fire(peer.id, stream, media.remoteMetaFor(link, stream.id))
      else earlyStreams.push(stream)
    }
    const failHandshake = (
      code: 'ice-failed' | 'auth-failed',
      flag: 'iceFailedReported' | 'authFailedReported',
      message: string
    ) => {
      const wasReady = link.ready
      drop(peer, link)
      if (!stopped && !wasReady && !peer[flag]) {
        peer[flag] = true
        errors.fire({ code, peerId: peer.id, message })
      }
    }
    const reportIceFailed = (message: string) =>
      failHandshake('ice-failed', 'iceFailedReported', message)
    const reportAuthFailed = (message: string) =>
      failHandshake('auth-failed', 'authFailedReported', message)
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
          reclaim.markSuperseded(oldPeer.id)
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
        peerStreamListeners.fire(peer.id, stream, media.remoteMetaFor(link, stream.id))
      }
      earlyStreams.length = 0
      for (const raw of earlyRtc) {
        if (peer.link !== link || stopped) break
        media.handleRtcControl(peer, link, raw)
      }
      earlyRtc.length = 0
      for (const [bytes, mode] of early) {
        if (peer.link !== link || stopped) break
        packets.fire(peer.id, bytes, mode)
      }
      early.length = 0
      // Reconcile local streams (attach newly desired ones, detach any removed mid-handshake).
      if (!stopped && peer.link === link) {
        media.reconcileLinkStreams(peer, link)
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
            const frame = await buildHelloFrame({
              localReclaimCommitPromise: reclaim.localCommitPromise,
              initialTags: media.collectLinkStreamTags(link),
              pendingReclaim: reclaim.getPendingReclaim(),
              identity,
              appId,
              roomName: name,
              self,
              peerId: peer.id,
              pc
            })
            if (stopped || peer.link !== link) return
            if (channels.reliable.readyState !== 'open') {
              drop(peer, link)
              return
            }
            channels.reliable.send(frame)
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
          const parsedRes = parseHelloFrame(data, self, peer.id)
          if (!parsedRes.ok) {
            reportAuthFailed(parsedRes.error)
            return
          }
          const { parsed } = parsedRes
          void verifyHelloFrame(parsed, { appId, roomName: name, self, peerId: peer.id, pc }).then(
            (verified) => {
              if (stopped || peer.link !== link) return
              if (!verified.ok) {
                reportAuthFailed(verified.error)
                return
              }
              if (parsed.initialStreamTags)
                media.mergeRemoteStreamTags(link, parsed.initialStreamTags)
              link.verifiedUserId = verified.verifiedUserId
              link.remoteReclaimCommit = parsed.rc
              link.pendingReclaimMatch = verified.reclaimMatch
              link.helloVerified = true
              tryPromoteReady()
            }
          )
          return
        }
        if (
          typeof data === 'string' &&
          delivery === 'reliable' &&
          data.startsWith(rtcControlPrefix)
        ) {
          if (link.ready) media.handleRtcControl(peer, link, data)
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
      const extendedGather =
        options.iceGatheringTimeoutMs === undefined
          ? Math.min(10_000, Math.floor(timeout / 2))
          : gatherTimeout
      await setAndPublishLocalDescription({
        link: current,
        description,
        useTrickle,
        needsRelay,
        hasTurn,
        gatherTimeout,
        extendedGather,
        isCurrent: () => peer.link === current,
        isStopped: () => stopped,
        onPublishSdp(kind, sdp) {
          if (!signaling?.send(peer.id, { kind, attempt, sdp })) drop(peer, current)
        },
        onSendIce(candidates) {
          signaling?.send(peer.id, { kind: 'ice', attempt, candidates })
        }
      })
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
        if (!reclaim.isSuperseded(id)) present.add(id)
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
    addStream: media.addStream,
    removeStream: media.removeStream,
    replaceStreamTrack: media.replaceStreamTrack,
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
          reportAsyncError(error)
        }
      }
      reclaim.cleanup()
      signaling?.close()
      for (const peer of peers.values()) {
        peer.advertised = false
        clearTimeout(peer.retry)
        delete peer.retry
        if (peer.link) drop(peer, peer.link, true, false)
      }
      peers.clear()
      rejectedFull.clear()
      media.clearAll()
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
    getRemoteStreams: media.getRemoteStreams
  })

  return room
}
