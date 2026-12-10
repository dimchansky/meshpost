import { parseIncomingStreamTags } from './stream-tags.js'
import { extractUniqueDtlsFingerprint, type PeerIdentity } from './identity.js'
import { createLinkHandshake, type HandshakeResult } from './link-handshake.js'
import {
  createLocalSenders,
  peerConnectionSenderPort,
  EncodingEnableError,
  type DesiredMedia,
  type SenderEncoding
} from './local-senders.js'
import { createRemoteStreams } from './remote-streams.js'
import type {
  AudioReceiveStats,
  AudioSendStats,
  Delivery,
  PeerStats,
  PeerMediaStats,
  PeerStreamMeta,
  RTCPeerConnectionConstructor,
  SendResult,
  VideoReceiveStats,
  VideoSendStats
} from './room.js'
import {
  parseAudioReceiveStats,
  parseAudioSendStats,
  parsePeerStats,
  parseVideoReceiveStats,
  parseVideoSendStats
} from './room-stats.js'
import type { ReclaimCandidate } from './room-reclaim.js'
import { reportAsyncError } from './listeners.js'
import {
  initialOfferMediaChars,
  maxEndedStreamsPerOffer,
  maxMediaSections,
  maxPacketBytes,
  maxRtcControlChars,
  maxRtcPendingChars,
  maxRtcQueueDepth,
  maxStreamIdChars,
  maxTrickleCandidates
} from './limits.js'

import type { IceCandidatePayload } from './signaling.js'

const bufferLimit = { unreliable: 64 * 1024, reliable: 256 * 1024 }
const disconnectGrace = 8_000
const answerTimeoutMs = 15_000
const trickleBatchMs = 50
const trickleBatchSize = 16

const leaveNotice = 'meshpost/1/leave'
const rtcControlPrefix = 'meshpost/1/rtc:'
const leaveFlushMs = 750
const maxEarlyPackets = 64
const maxEarlyPacketBytes = 256 * 1024

/** Audio/video m-sections of a description (port-0 ones included). */
const countMediaSections = (sdp: string): number => sdp.match(/^m=(?:audio|video) /gm)?.length ?? 0

/** A validated in-band media control frame. */
type RtcFrame =
  | {
      readonly kind: 'offer'
      readonly sdp: string
      readonly tags: Array<[string, string]> | null
      readonly ended: readonly string[]
    }
  | { readonly kind: 'answer'; readonly sdp: string; readonly tags: Array<[string, string]> | null }

/** Parse and validate a control frame; a string result is the protocol violation found. */
function parseRtcFrame(raw: string): RtcFrame | string {
  if (raw.length > maxRtcControlChars) return 'frame too large'
  let msg: unknown
  try {
    msg = JSON.parse(raw.slice(rtcControlPrefix.length))
  } catch {
    return 'invalid JSON'
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return 'not an object'
  const { kind, sdp, tags, ended } = msg as Record<string, unknown>
  if (kind !== 'offer' && kind !== 'answer') return 'unknown kind'
  if (typeof sdp !== 'string' || sdp.length === 0) return 'missing sdp'
  if (countMediaSections(sdp) > maxMediaSections) return 'too many media sections'
  let incomingTags: Array<[string, string]> | null = null
  if (tags !== undefined) {
    incomingTags = parseIncomingStreamTags(tags)
    if (!incomingTags) return 'invalid stream tags'
  }
  if (kind === 'answer') {
    if (ended !== undefined) return 'unexpected ended list'
    return { kind, sdp, tags: incomingTags }
  }
  if (ended === undefined) return { kind, sdp, tags: incomingTags, ended: [] }
  if (
    !Array.isArray(ended) ||
    ended.length > maxEndedStreamsPerOffer ||
    !ended.every(
      (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= maxStreamIdChars
    )
  ) {
    return 'invalid ended list'
  }
  return { kind, sdp, tags: incomingTags, ended }
}

type Timer = ReturnType<typeof setTimeout>

/** @internal */
export interface PeerLinkDropEvent {
  readonly shouldRetry: boolean
  readonly remoteLeave?: boolean
  /** Dropped because local media could not be converged/negotiated (Room keeps its backoff). */
  readonly mediaFailure?: boolean
  readonly endedStreams: ReadonlyArray<readonly [MediaStream, PeerStreamMeta]>
  readonly error?: { readonly code: 'ice-failed' | 'auth-failed'; readonly message: string }
}

/**
 * Per-room settings shared by every link of a room (built once by `Room`).
 *
 * @internal
 */
export interface PeerLinkEnvironment {
  readonly appId: string
  readonly roomName: string
  readonly self: string
  readonly PeerConnection: RTCPeerConnectionConstructor
  readonly rtcConfig: RTCConfiguration
  /** Read when a link starts (the signaling adapter decides it after the room is created). */
  readonly useTrickle: boolean
  readonly needsRelay: boolean
  readonly hasTurn: boolean
  readonly timeoutMs: number
  readonly gatherTimeoutMs: number
  readonly extendedGatherMs: number
  readonly identity: PeerIdentity | undefined
  readonly peerAuthKeyPromise: Promise<CryptoKey> | undefined
  readonly localReclaimCommitPromise: Promise<string | null>
  readonly getPendingReclaim: () => Promise<ReclaimCandidate | null>
}

/** @internal What the link reports back to `Room`. */
export interface PeerLinkEvents {
  readonly onPublishSdp: (kind: 'offer' | 'answer', sdp: string) => boolean
  readonly onSendIce: (candidates: IceCandidatePayload[]) => void
  readonly onReclaim: (reclaimMatch: { readonly id: string; readonly commit: string }) => boolean
  readonly onReady: () => void
  readonly onDrop: (event: PeerLinkDropEvent) => void
  readonly onPacket: (bytes: Uint8Array, delivery: Delivery) => void
  readonly onDrain: (delivery: Delivery) => void
  readonly onStream: (stream: MediaStream, meta: PeerStreamMeta) => void
  readonly onStreamEnd: (stream: MediaStream, meta: PeerStreamMeta) => void
  readonly onMediaError: (message: string) => void
  /** Video send parameters could not be applied; the link keeps working (once per link). */
  readonly onEncodingError: (message: string) => void
}

/** @internal */
export interface PeerLinkConfig {
  readonly env: PeerLinkEnvironment
  readonly peerId: string
  readonly attempt: number
  /** Local media (owned by Room): stream handle -> its tag + tracks by slot for this link. */
  readonly getDesiredMedia: () => DesiredMedia
  /** Video send parameters for a published stream on this link (undefined: browser defaults). */
  readonly getDesiredEncoding?: (stream: MediaStream) => SenderEncoding | undefined
  /** Attach media to the initial offer (open rooms, initial offerer only). */
  readonly zeroRtt: boolean
  readonly events: PeerLinkEvents
}

/** @internal */
export interface PeerLink {
  readonly attempt: number
  readonly ready: boolean
  /** This link's initial offer carried media (0-RTT). */
  readonly initialMedia: boolean
  /**
   * The attempt got past setting its descriptions up (it reached createOffer/createAnswer): Room
   * then makes it the baseline it sends as `previous` and checks incoming attempts against.
   */
  readonly attemptCommitted: boolean
  readonly userId: string | null
  readonly reclaimCommit: string | null
  start(remoteOffer?: string, earlyCandidates?: readonly IceCandidatePayload[]): Promise<void>
  applyAnswer(sdp: string): void
  addRemoteCandidates(candidates: readonly IceCandidatePayload[]): void
  resendOfferIfPending(): boolean
  send(bytes: Uint8Array, delivery: Delivery): SendResult
  sendUnloadLeave(): void
  getStats(): Promise<PeerStats | null>
  /** Per-stream audio and video stats on this link, or `null` when not ready or closed. */
  getMediaStats(): Promise<PeerMediaStats | null>
  /**
   * Converge RTP senders towards `getDesiredMedia()` on the link's serialized RTC queue.
   * Resolves once a convergence pass that started after this call has finished, or the link closed.
   * Before ready only undesired senders are removed or swapped (open rooms); additions and
   * renegotiation happen on the pass that runs when the link becomes ready.
   * Never rejects: a link that cannot converge is dropped (`media-error`, retried by Room).
   */
  syncMedia(): Promise<void>
  getRemoteStreams(): Array<[MediaStream, PeerStreamMeta]>
  close(options?: {
    readonly flushLeave?: boolean
  }): ReadonlyArray<readonly [MediaStream, PeerStreamMeta]>
}

/** @internal */
export function createPeerLink(config: PeerLinkConfig): PeerLink {
  const { env, peerId, attempt, getDesiredMedia, getDesiredEncoding, zeroRtt, events } = config
  const {
    appId,
    roomName,
    self,
    PeerConnection,
    rtcConfig,
    useTrickle,
    needsRelay,
    hasTurn,
    timeoutMs,
    gatherTimeoutMs,
    extendedGatherMs,
    identity,
    peerAuthKeyPromise,
    localReclaimCommitPromise,
    getPendingReclaim
  } = env
  const {
    onPublishSdp,
    onSendIce,
    onReclaim,
    onReady,
    onDrop,
    onPacket,
    onDrain,
    onStream,
    onStreamEnd,
    onMediaError,
    onEncodingError
  } = events

  const pc = new PeerConnection(rtcConfig)
  // Fixed stream IDs let both endpoints create identical channels without glare.
  let channels: Record<Delivery, RTCDataChannel>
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

  const requirePeerAuth = peerAuthKeyPromise !== undefined

  let closed = false
  let ready = false
  /** The initial offer carried media (0-RTT). */
  let initialMedia = false
  let attemptCommitted = false
  let published = false
  let answerApplied = false
  let remoteDescApplied = false
  let userId: string | null = null
  let reclaimCommit: string | null = null

  const pendingCandidates: IceCandidatePayload[] = []
  const earlyPackets: [Uint8Array, Delivery][] = []
  /** Validated control frames received before ready (replayed in order on ready). */
  const earlyRtc: Array<[RtcFrame, number]> = []
  let earlyBytes = 0

  let rtcQueue: Promise<void> = Promise.resolve()
  /** Incoming control frames buffered or queued, and their total length (both bounded). */
  let rtcPending = 0
  let rtcPendingChars = 0
  let renegotiateQueued = false
  let syncWaiters: Array<() => void> = []
  let syncQueued = false
  const localSenders = createLocalSenders({
    port: peerConnectionSenderPort(pc),
    getDesiredMedia,
    ...(getDesiredEncoding ? { getDesiredEncoding } : {}),
    onEncodingError: (message) => {
      if (!closed) onEncodingError(message)
    }
  })
  const remotes = createRemoteStreams({ onStream, onStreamEnd, isClosed: () => closed })

  let deadline: Timer | undefined
  let gather: Timer | undefined
  let iceFlush: Timer | undefined
  let grace: Timer | undefined
  let answerWatchdog: Timer | undefined

  const clearAllTimers = () => {
    clearTimeout(answerWatchdog)
    answerWatchdog = undefined
    clearTimeout(deadline)
    deadline = undefined
    clearTimeout(gather)
    gather = undefined
    clearTimeout(iceFlush)
    iceFlush = undefined
    clearTimeout(grace)
    grace = undefined
  }

  // Authentication/binding failures: close the link and let Room retry (reported as 'auth-failed').
  const failAuth = (message: string) => {
    dropInternal({ shouldRetry: true, error: { code: 'auth-failed', message } }, 'reset')
  }

  const failMedia = (message: string) => {
    if (closed) return
    onMediaError(message)
    dropInternal({ shouldRetry: true, mediaFailure: true }, 'reset')
  }

  /**
   * Send the current local description in-band. Checks the limits the peer enforces first, so a
   * description it would reject fails here with a precise message (the link is then dropped).
   */
  const sendDescription = (kind: 'offer' | 'answer', ended?: readonly string[]): boolean => {
    if (closed) return false
    const sdp = pc.localDescription?.sdp
    if (!sdp) {
      failMedia(`Failed to send media ${kind}`)
      return false
    }
    if (countMediaSections(sdp) > maxMediaSections) {
      failMedia('Too many media sections; reconnecting')
      return false
    }
    const tags = localSenders.streamTags()
    const frame =
      rtcControlPrefix +
      JSON.stringify({
        kind,
        sdp,
        ...(tags ? { tags } : {}),
        ...(ended && ended.length > 0 ? { ended } : {})
      })
    // SDP and tags are ASCII, so the UTF-16 length is also the byte length.
    const limit = Math.min(maxRtcControlChars, pc.sctp?.maxMessageSize || Infinity)
    if (frame.length > limit) {
      failMedia(`Media ${kind} too large (${frame.length} > ${limit} bytes)`)
      return false
    }
    try {
      if (!ready || !isAuthenticated() || channels.reliable.readyState !== 'open') {
        throw new Error('reliable channel unavailable')
      }
      channels.reliable.send(frame)
      return true
    } catch {
      failMedia(`Failed to send media ${kind}`)
      return false
    }
  }

  /**
   * Run `task` on the link's serialized RTC queue. The queue never rejects: an unexpected throw
   * fails the link's media and is reported, so later operations still run (or no-op once closed).
   * `incomingChars` marks a queued incoming control frame, released from the budget when done.
   */
  const enqueueRtc = (task: () => Promise<void> | void, incomingChars?: number) => {
    rtcQueue = rtcQueue
      .then(async () => {
        try {
          await task()
        } finally {
          if (incomingChars !== undefined) {
            rtcPending--
            rtcPendingChars -= incomingChars
          }
        }
      })
      .catch((error: unknown) => {
        reportAsyncError(error)
        if (closed) return
        try {
          failMedia('Media control failed unexpectedly')
        } catch (nested) {
          reportAsyncError(nested)
        }
      })
  }

  const requestSync = () => {
    if (closed || syncQueued || (!ready && requirePeerAuth)) return
    syncQueued = true
    enqueueRtc(async () => {
      syncQueued = false
      const waiters = syncWaiters
      syncWaiters = []
      try {
        const result = await localSenders.converge({ canAdd: () => ready, isClosed: () => closed })
        if (result === 'not-converged') failMedia('Media senders did not converge')
        else if (result === 'converged' && ready && localSenders.needsRenegotiation) {
          enqueueRenegotiate()
        } else if (
          result === 'converged' &&
          ready &&
          localSenders.hasDeferredAdds &&
          pc.signalingState === 'stable'
        ) {
          // Defensive: a deferred addition waits for a negotiation; make sure one happens.
          enqueueRenegotiate()
        }
        // Encoding writes yielded the queue: continue them behind whatever is waiting.
        if (result === 'converged' && localSenders.hasEncodingWork) requestSync()
      } catch (error) {
        failMedia(
          error instanceof EncodingEnableError ? error.message : 'Failed to update media senders'
        )
      } finally {
        for (const resolve of waiters) resolve()
      }
    })
  }

  const syncMedia = (): Promise<void> => {
    // Authenticated links carry no media before ready; the pass run on ready applies the latest state.
    if (closed || (!ready && requirePeerAuth)) return Promise.resolve()
    const done = new Promise<void>((resolve) => syncWaiters.push(resolve))
    requestSync()
    return done
  }

  const readCurrentFingerprints = () => {
    const localSdp = pc.currentLocalDescription?.sdp ?? pc.localDescription?.sdp
    const remoteSdp = pc.currentRemoteDescription?.sdp ?? pc.remoteDescription?.sdp
    const localFp = extractUniqueDtlsFingerprint(localSdp)
    const remoteFp = extractUniqueDtlsFingerprint(remoteSdp)
    if (!localFp || !remoteFp) return null
    return { localFp, remoteFp }
  }

  // Authentication (auth-init / auth-proof / hello) and DTLS fingerprint pinning.
  const handshake = createLinkHandshake({
    appId,
    roomName,
    self,
    peerId,
    peerAuthKeyPromise,
    identity,
    localReclaimCommitPromise,
    getPendingReclaim,
    getLocalStreamTags: () => localSenders.streamTags(),
    readFingerprints: readCurrentFingerprints,
    send(frame) {
      if (channels.reliable.readyState !== 'open') return false
      channels.reliable.send(frame)
      return true
    },
    onRemoteStreamTags: (entries) => remotes.mergeTags(entries),
    onComplete: (result) => promoteReady(result),
    onFail(message) {
      if (message === undefined) dropInternal({ shouldRetry: true })
      else failAuth(message)
    }
  })
  const isAuthenticated = () => !requirePeerAuth || handshake.authenticated

  const enqueueRenegotiate = () => {
    renegotiateQueued = true
    enqueueRtc(async () => {
      if (
        closed ||
        !ready ||
        !isAuthenticated() ||
        !renegotiateQueued ||
        channels.reliable.readyState !== 'open'
      ) {
        return
      }
      if (pc.signalingState !== 'stable') return
      renegotiateQueued = false
      try {
        const offer = await pc.createOffer()
        if (closed) return
        await pc.setLocalDescription(offer)
        if (closed || !pc.localDescription) return
        const localBinding = handshake.checkRenegotiation('local-sdp', pc.localDescription.sdp)
        if (localBinding) {
          failAuth(localBinding)
          return
        }
        // The ended ids ride on the offer itself (never a stream it carries); they are settled
        // when its answer is applied, or re-announced if glare rolls the offer back.
        const { endedStreamIds, resync } = localSenders.offerSent()
        // Stuck in have-local-offer would block renegotiation in both directions for good, so a
        // failed send drops the link (sendDescription reports why).
        if (!sendDescription('offer', endedStreamIds)) return
        clearTimeout(answerWatchdog)
        answerWatchdog = setTimeout(() => {
          if (!closed && pc.signalingState === 'have-local-offer') {
            failMedia('Media offer was not answered')
          }
        }, answerTimeoutMs)
        if (resync) requestSync()
      } catch {
        failMedia('Failed to negotiate media tracks')
      }
    })
  }

  /** A peer broke the control protocol: fail media once ready, otherwise just drop and retry. */
  const rtcViolation = (reason: string) => {
    if (closed) return
    if (ready) failMedia(`Peer sent an invalid media control frame: ${reason}`)
    else dropInternal({ shouldRetry: true }, 'reset')
  }

  /** Validate and budget an incoming control frame; buffer it before ready, queue it after. */
  const receiveRtcControl = (raw: string) => {
    const frame = parseRtcFrame(raw)
    if (typeof frame === 'string') {
      rtcViolation(frame)
      return
    }
    if (rtcPending >= maxRtcQueueDepth || rtcPendingChars + raw.length > maxRtcPendingChars) {
      rtcViolation('control queue overflow')
      return
    }
    rtcPending++
    rtcPendingChars += raw.length
    if (ready) processRtcFrame(frame, raw.length)
    else earlyRtc.push([frame, raw.length])
  }

  const processRtcFrame = (frame: RtcFrame, chars: number) => {
    const polite = self > peerId
    enqueueRtc(async () => {
      if (closed || !ready || !isAuthenticated()) return
      const remoteBinding = handshake.checkRenegotiation('remote-sdp', frame.sdp)
      if (remoteBinding) {
        failAuth(remoteBinding)
        return
      }
      if (frame.kind === 'offer') {
        const collision = pc.signalingState !== 'stable'
        // Impolite side of a glare: ignore the whole offer, its ended list included (the peer
        // rolls back and re-announces those ends with its next offer).
        if (!polite && collision) return
        try {
          if (polite && collision) {
            await pc.setLocalDescription({ type: 'rollback' })
            localSenders.rolledBack()
            renegotiateQueued = true
          }
          // Ended streams are never carried by this offer, so ending them first is safe.
          for (const id of frame.ended) remotes.streamEnded(id)
          // An onPeerStreamEnd listener may have closed the room.
          if (closed) return
          remotes.replaceTags(frame.tags)
          await pc.setRemoteDescription({ type: 'offer', sdp: frame.sdp })
          if (closed) return
          const answer = await pc.createAnswer()
          if (closed) return
          await pc.setLocalDescription(answer)
          if (closed || !pc.localDescription) return
          const answerBinding = handshake.checkRenegotiation('local-sdp', pc.localDescription.sdp)
          if (answerBinding) {
            failAuth(answerBinding)
            return
          }
          localSenders.descriptionSent()
          if (!sendDescription('answer')) return
          // Our answer settled the directions it negotiated: a draining sender may be idle now,
          // and a sender without encodings before the answer (WebKit) can be written.
          if (localSenders.hasDeferredAdds || localSenders.hasEncodingWork) requestSync()
        } catch {
          failMedia('Failed to apply media offer')
        }
        if (!closed && renegotiateQueued) enqueueRenegotiate()
      } else {
        if (pc.signalingState !== 'have-local-offer') return
        try {
          remotes.replaceTags(frame.tags)
          await pc.setRemoteDescription({ type: 'answer', sdp: frame.sdp })
          if (closed) return
          clearTimeout(answerWatchdog)
          const appliedBinding = handshake.checkRenegotiation('applied')
          if (appliedBinding) {
            failAuth(appliedBinding)
            return
          }
          if (localSenders.answerApplied().resync) requestSync()
        } catch {
          failMedia('Failed to apply media answer')
        }
        if (!closed && renegotiateQueued) enqueueRenegotiate()
      }
    }, chars)
  }

  const stopAllSenders = (): boolean => {
    try {
      for (const sender of pc.getSenders()) if (sender.track !== null) pc.removeTrack(sender)
      return pc.getSenders().every((sender) => sender.track === null)
    } catch {
      return false
    }
  }

  /**
   * - 'leave': tell the peer we are leaving, then close (bounded flush).
   * - 'reset': a failure: stop every RTP sender now (or close at once if that fails), close the
   *   reliable channel (an SCTP stream reset is retransmitted, unlike the close of the whole
   *   connection), then the connection.
   * - 'abrupt': close the connection right away.
   * The connection itself closes at most `leaveFlushMs` later; Room is told synchronously.
   */
  const teardown = (mode: 'leave' | 'reset' | 'abrupt'): Array<[MediaStream, PeerStreamMeta]> => {
    clearAllTimers()
    const reliable = channels.reliable
    // A failed link must not keep transmitting while the reset flushes: stop every sender now
    // (removeTrack() is synchronous); if one cannot be stopped, close the connection right away.
    if (mode === 'reset' && !stopAllSenders()) mode = 'abrupt'
    if (mode !== 'abrupt' && reliable.readyState === 'open') {
      const closeTimer = setTimeout(() => pc.close(), leaveFlushMs)
      reliable.addEventListener(
        'close',
        () => {
          clearTimeout(closeTimer)
          pc.close()
        },
        { once: true }
      )
      try {
        if (mode === 'leave') reliable.send(leaveNotice)
        reliable.close()
      } catch {
        clearTimeout(closeTimer)
        pc.close()
      }
    } else {
      pc.close()
    }
    const endedStreams = remotes.clear()
    localSenders.clear()
    const waiters = syncWaiters
    syncWaiters = []
    for (const resolve of waiters) resolve()
    pendingCandidates.length = 0
    earlyPackets.length = 0
    earlyRtc.length = 0
    handshake.close()
    return endedStreams
  }

  const dropInternal = (
    event: Omit<PeerLinkDropEvent, 'endedStreams'>,
    mode: 'leave' | 'reset' | 'abrupt' = 'abrupt'
  ) => {
    if (closed) return
    closed = true
    const endedStreams = teardown(mode)
    onDrop({ ...event, endedStreams })
  }

  const applyCandidates = (candidates: readonly IceCandidatePayload[]) => {
    for (const item of candidates) {
      if (closed) return
      void pc.addIceCandidate(item).catch(() => {})
    }
  }

  const promoteReady = (result: HandshakeResult) => {
    if (closed || ready) return
    if (result.reclaimMatch && !onReclaim(result.reclaimMatch)) return
    if (closed) return

    clearTimeout(deadline)
    deadline = undefined
    clearTimeout(iceFlush)
    iceFlush = undefined
    reclaimCommit = result.reclaimCommit
    userId = result.userId
    ready = true

    remotes.markReady()
    onReady()
    if (closed) return
    remotes.flushEarly()
    for (const [frame, chars] of earlyRtc) {
      if (closed) break
      processRtcFrame(frame, chars)
    }
    earlyRtc.length = 0
    for (const [bytes, mode] of earlyPackets) {
      if (closed) break
      onPacket(bytes, mode)
    }
    earlyPackets.length = 0
    requestSync()
  }

  // Attach active local streams before initial createOffer() ONLY in open rooms.
  // In password-protected rooms, never attach real media before mutual PeerLink auth completes:
  // the post-ready syncMedia() pass attaches desired media via in-band renegotiation.
  // A failure here is left for that pass, which converges or drops the link.
  if (!requirePeerAuth && self < peerId && zeroRtt) {
    try {
      initialMedia = localSenders.attachInitial(initialOfferMediaChars)
    } catch {
      // Converged (or dropped) by the post-ready syncMedia() pass.
    }
  }

  pc.ontrack = (event) => {
    if (closed) return
    if (!isAuthenticated()) {
      failAuth('Received media track before peer authentication')
      return
    }
    // Meshpost peers always signal a stream (msid). A track without one could never be ended by the
    // peer's stream-end list and would pin a stream slot until the link closes: ignore it (its
    // receiver stays bounded by the m-section limit).
    const stream = event.streams[0]
    if (!stream) return
    remotes.trackArrived(event.track, stream)
  }

  deadline = setTimeout(
    () =>
      dropInternal({
        shouldRetry: true,
        error: { code: 'ice-failed', message: 'Connection handshake timed out' }
      }),
    timeoutMs
  )

  pc.onconnectionstatechange = () => {
    if (closed) return
    if (pc.connectionState === 'failed') {
      dropInternal({
        shouldRetry: true,
        error: { code: 'ice-failed', message: 'Peer connection failed' }
      })
    } else if (pc.connectionState === 'closed') {
      dropInternal({ shouldRetry: true })
    } else if (pc.connectionState === 'disconnected') {
      grace ??= setTimeout(() => dropInternal({ shouldRetry: true }), disconnectGrace)
    } else {
      clearTimeout(grace)
      grace = undefined
    }
  }

  for (const delivery of ['unreliable', 'reliable'] as const) {
    const channel = channels[delivery]
    channel.binaryType = 'arraybuffer'
    channel.bufferedAmountLowThreshold = Math.floor(bufferLimit[delivery] / 2)
    channel.onbufferedamountlow = () => {
      if (!closed && ready) onDrain(delivery)
    }
    channel.onclose = () => dropInternal({ shouldRetry: true })
    channel.onerror = () => dropInternal({ shouldRetry: true })
    channel.onopen = () => {
      if (closed) return
      if (!Object.values(channels).every((c) => c.readyState === 'open')) return
      handshake.channelsOpened()
    }
    channel.onmessage = ({ data }) => {
      if (closed) return
      if (data === leaveNotice && delivery === 'reliable') {
        dropInternal({ shouldRetry: true, remoteLeave: true })
        return
      }
      if (typeof data === 'string' && delivery === 'reliable' && handshake.receive(data)) return
      if (
        typeof data === 'string' &&
        delivery === 'reliable' &&
        data.startsWith(rtcControlPrefix)
      ) {
        if (!isAuthenticated()) {
          failAuth('Received media control before authentication')
          return
        }
        receiveRtcControl(data)
        return
      }
      const isBufferView = ArrayBuffer.isView(data)
      if (!(data instanceof ArrayBuffer) && !isBufferView) return
      if (!isAuthenticated()) {
        failAuth('Received data before peer authentication')
        return
      }
      if (data.byteLength > maxPacketBytes) {
        if (delivery === 'reliable') dropInternal({ shouldRetry: true })
        return
      }
      const bytes = isBufferView
        ? new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
        : new Uint8Array(data)
      if (ready) onPacket(bytes, delivery)
      else if (
        earlyPackets.length >= maxEarlyPackets ||
        earlyBytes + bytes.byteLength > maxEarlyPacketBytes
      ) {
        if (delivery === 'reliable') dropInternal({ shouldRetry: true })
      } else {
        earlyPackets.push([bytes, delivery])
        earlyBytes += bytes.byteLength
      }
    }
  }

  const publishLocalDescription = async (description: RTCSessionDescriptionInit) => {
    const publish = (force = false) => {
      if (published || closed) return
      if (!force && pc.iceGatheringState !== 'complete') return
      const local = pc.localDescription
      if (!local || (local.type !== 'offer' && local.type !== 'answer')) return
      clearTimeout(gather)
      gather = undefined
      published = true
      if (!onPublishSdp(local.type, local.sdp)) dropInternal({ shouldRetry: true })
    }

    if (useTrickle) {
      const outgoing: IceCandidatePayload[] = []
      let totalQueued = 0
      let gatheringDone = false

      const flushIce = () => {
        clearTimeout(iceFlush)
        iceFlush = undefined
        if (!published || closed || ready) return
        while (outgoing.length > 0) {
          onSendIce(outgoing.splice(0, trickleBatchSize))
        }
      }

      const scheduleFlush = (immediate = false) => {
        if (!published || closed || ready) return
        if (immediate || outgoing.length >= trickleBatchSize) {
          flushIce()
        } else if (!iceFlush) {
          iceFlush = setTimeout(flushIce, trickleBatchMs)
        }
      }

      pc.onicecandidate = (event) => {
        if (closed || ready) return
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
      if (closed) return
      publish(true)
      if (outgoing.length > 0) scheduleFlush(gatheringDone)
      return
    }

    let hasRelay = false
    let hasSrflx = false
    let softExpired = false

    pc.onicecandidate = (event) => {
      if (closed || published) return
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
    if (closed) return
    publish(false)
    if (!published) {
      gather = setTimeout(() => {
        softExpired = true
        const waitingForRelay = (needsRelay && !hasRelay) || (hasTurn && !hasRelay && !hasSrflx)
        if (waitingForRelay && extendedGatherMs > gatherTimeoutMs) {
          gather = setTimeout(() => publish(true), extendedGatherMs - gatherTimeoutMs)
        } else {
          publish(true)
        }
      }, gatherTimeoutMs)
    }
  }

  return {
    attempt,
    get ready() {
      return ready
    },
    get initialMedia() {
      return initialMedia
    },
    get attemptCommitted() {
      return attemptCommitted
    },
    get userId() {
      return userId
    },
    get reclaimCommit() {
      return reclaimCommit
    },
    async start(remoteOffer, earlyCandidates) {
      try {
        if (remoteOffer !== undefined) {
          // Same bound as in-band descriptions; the peer has not joined, so no media-error.
          if (countMediaSections(remoteOffer) > maxMediaSections) {
            dropInternal({ shouldRetry: true })
            return
          }
          await pc.setRemoteDescription({ type: 'offer', sdp: remoteOffer })
          if (closed) return
          remoteDescApplied = true
          if (earlyCandidates && earlyCandidates.length > 0) {
            applyCandidates(earlyCandidates)
          }
          if (pendingCandidates.length > 0) {
            applyCandidates(pendingCandidates.splice(0))
          }
        }
        attemptCommitted = true
        const description =
          remoteOffer === undefined ? await pc.createOffer() : await pc.createAnswer()
        if (closed) return
        // Its content is fixed now: the streams it carries are known to the peer even if they are
        // removed while ICE gathering delays its publication.
        localSenders.descriptionSent()
        await publishLocalDescription(description)
      } catch {
        dropInternal({ shouldRetry: true })
      }
    },
    applyAnswer(sdp) {
      if (closed || answerApplied || pc.signalingState !== 'have-local-offer') return
      answerApplied = true
      void pc
        .setRemoteDescription({ type: 'answer', sdp })
        .then(() => {
          if (closed) return
          remoteDescApplied = true
          if (pendingCandidates.length > 0) {
            applyCandidates(pendingCandidates.splice(0))
          }
        })
        .catch(() => dropInternal({ shouldRetry: true }))
    },
    addRemoteCandidates(candidates) {
      if (closed || ready) return
      if (remoteDescApplied) {
        applyCandidates(candidates)
      } else {
        for (const item of candidates) {
          if (pendingCandidates.length >= maxTrickleCandidates) break
          pendingCandidates.push(item)
        }
      }
    },
    resendOfferIfPending() {
      if (
        closed ||
        ready ||
        answerApplied ||
        !published ||
        pc.signalingState !== 'have-local-offer' ||
        pc.localDescription?.type !== 'offer'
      ) {
        return true
      }
      const ok = onPublishSdp('offer', pc.localDescription.sdp)
      if (!ok) dropInternal({ shouldRetry: true })
      return ok
    },
    send(bytes, delivery) {
      const channel = channels[delivery]
      if (closed || !ready || !isAuthenticated() || channel.readyState !== 'open') {
        return 'unavailable'
      }
      if (bytes.byteLength > Math.min(maxPacketBytes, pc.sctp?.maxMessageSize || Infinity)) {
        return 'too-large'
      }
      if (channel.bufferedAmount + bytes.byteLength > bufferLimit[delivery]) return 'busy'
      try {
        channel.send(
          bytes.buffer instanceof ArrayBuffer
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : Uint8Array.from(bytes)
        )
        return 'accepted'
      } catch (error) {
        const isOpError =
          ((typeof DOMException === 'function' && error instanceof DOMException) ||
            error instanceof Error) &&
          error.name === 'OperationError'
        return isOpError ? 'busy' : 'unavailable'
      }
    },
    sendUnloadLeave() {
      if (!closed && channels.reliable.readyState === 'open') {
        try {
          channels.reliable.send(leaveNotice)
        } catch {
          // Best-effort unload departure hint.
        }
      }
    },
    async getStats() {
      if (closed || !ready) return null
      try {
        const report = await pc.getStats()
        if (closed || !ready) return null
        return parsePeerStats(
          report,
          channels.unreliable.bufferedAmount,
          channels.reliable.bufferedAmount
        )
      } catch {
        return null
      }
    },
    async getMediaStats() {
      if (closed || !ready) return null
      const live = () => !closed && ready
      const sending = localSenders.mediaSenders()
      const desired = getDesiredMedia()
      const receiving: Array<readonly [RTCRtpReceiver, 'audio' | 'video', string, string | null]> =
        []
      if (remotes.list().length > 0) {
        const receivers = pc.getReceivers()
        for (const [stream, meta] of remotes.list()) {
          for (const track of stream.getTracks()) {
            if (track.kind !== 'audio' && track.kind !== 'video') continue
            const receiver = receivers.find((r) => r.track === track)
            if (receiver) receiving.push([receiver, track.kind, stream.id, meta.tag ?? null])
          }
        }
      }
      // One failing sender or receiver drops only its own entry.
      const [sent, received] = await Promise.all([
        Promise.all(
          sending.map(async ({ stream, sender, kind, encoding }) => {
            try {
              const report = await sender.getStats()
              const tag = desired.get(stream)?.tag ?? null
              return kind === 'video'
                ? { video: parseVideoSendStats(report, stream.id, tag, encoding) }
                : { audio: parseAudioSendStats(report, stream.id, tag) }
            } catch {
              return null
            }
          })
        ),
        Promise.all(
          receiving.map(async ([receiver, kind, streamId, tag]) => {
            try {
              const report = await receiver.getStats()
              return kind === 'video'
                ? { video: parseVideoReceiveStats(report, streamId, tag) }
                : { audio: parseAudioReceiveStats(report, streamId, tag) }
            } catch {
              return null
            }
          })
        )
      ])
      if (!live()) return null
      const out = {
        audio: { sent: [] as AudioSendStats[], received: [] as AudioReceiveStats[] },
        video: { sent: [] as VideoSendStats[], received: [] as VideoReceiveStats[] }
      }
      for (const entry of sent) {
        if (entry && 'video' in entry) out.video.sent.push(entry.video)
        else if (entry) out.audio.sent.push(entry.audio)
      }
      for (const entry of received) {
        if (entry && 'video' in entry) out.video.received.push(entry.video)
        else if (entry) out.audio.received.push(entry.audio)
      }
      return out
    },
    syncMedia,
    getRemoteStreams() {
      if (closed || !ready) return []
      return remotes.list()
    },
    close(options) {
      if (closed) return []
      closed = true
      return teardown(options?.flushLeave === true ? 'leave' : 'abrupt')
    }
  }
}
