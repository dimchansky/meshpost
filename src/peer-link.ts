import {
  maxRemoteStreamsPerPeer,
  parseIncomingStreamTags,
  streamTagPattern
} from './stream-tags.js'
import { extractUniqueDtlsFingerprint, type PeerIdentity } from './identity.js'
import { createLinkHandshake, type HandshakeResult } from './link-handshake.js'
import type {
  Delivery,
  PeerStats,
  PeerStreamMeta,
  RTCPeerConnectionConstructor,
  SendResult
} from './room.js'
import { parsePeerStats } from './room-stats.js'

import type { IceCandidatePayload } from './signaling.js'

export { streamTagPattern }

/** @internal */
export const maxPacketBytes = 16 * 1024

const bufferLimit = { unreliable: 64 * 1024, reliable: 256 * 1024 }
const disconnectGrace = 8_000
const answerTimeoutMs = 15_000
const trickleBatchMs = 50
const trickleBatchSize = 16
/** @internal */
export const maxTrickleCandidates = 64

const leaveNotice = 'meshpost/1/leave'
const rtcControlPrefix = 'meshpost/1/rtc:'
const maxRtcControlBytes = 64 * 1024
const maxRtcQueueDepth = 16
const maxRemoteStreamTags = 64
const emptyStreamMeta: PeerStreamMeta = Object.freeze({})

type Timer = ReturnType<typeof setTimeout>

function buildStreamMeta(tag: string | undefined): PeerStreamMeta {
  return tag !== undefined ? Object.freeze({ tag }) : emptyStreamMeta
}

/** @internal */
export interface PeerLinkDropEvent {
  readonly shouldRetry: boolean
  readonly remoteLeave?: boolean
  /** Dropped because local media could not be converged/negotiated (Room keeps its backoff). */
  readonly mediaFailure?: boolean
  readonly endedStreams: ReadonlyArray<readonly [MediaStream, PeerStreamMeta]>
  readonly error?: { readonly code: 'ice-failed' | 'auth-failed'; readonly message: string }
}

/** @internal */
export interface PeerLinkConfig {
  readonly appId: string
  readonly roomName: string
  readonly self: string
  readonly peerId: string
  readonly attempt: number
  readonly PeerConnection: RTCPeerConnectionConstructor
  readonly rtcConfig: RTCConfiguration
  readonly useTrickle: boolean
  readonly needsRelay: boolean
  readonly hasTurn: boolean
  readonly timeoutMs: number
  readonly gatherTimeoutMs: number
  readonly extendedGatherMs: number
  readonly identity: PeerIdentity | undefined
  readonly peerAuthKeyPromise: Promise<CryptoKey> | undefined
  readonly localReclaimCommitPromise: Promise<string | null>
  readonly getPendingReclaim: () =>
    | Promise<{ readonly id: string; readonly secret: string } | null>
    | { readonly id: string; readonly secret: string }
    | null
  /** Desired local media for this link: stream handle -> tracks Room wants this link to send. */
  readonly getDesiredMedia: () => ReadonlyMap<MediaStream, readonly MediaStreamTrack[]>
  readonly getStreamTag: (stream: MediaStream) => string | undefined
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
}

/** @internal */
export interface PeerLink {
  readonly attempt: number
  readonly ready: boolean
  readonly accepted: boolean
  readonly userId: string | null
  readonly reclaimCommit: string | null
  start(remoteOffer?: string, earlyCandidates?: readonly IceCandidatePayload[]): Promise<void>
  applyAnswer(sdp: string): void
  addRemoteCandidates(candidates: readonly IceCandidatePayload[]): void
  resendOfferIfPending(): boolean
  send(bytes: Uint8Array, delivery: Delivery): SendResult
  sendUnloadLeave(): void
  getStats(): Promise<PeerStats | null>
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
  const {
    appId,
    roomName,
    self,
    peerId,
    attempt,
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
    getPendingReclaim,
    getDesiredMedia,
    getStreamTag,
    onPublishSdp,
    onSendIce,
    onReclaim,
    onReady,
    onDrop,
    onPacket,
    onDrain,
    onStream,
    onStreamEnd,
    onMediaError
  } = config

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
  let accepted = false
  let published = false
  let answerApplied = false
  let remoteDescApplied = false
  let userId: string | null = null
  let reclaimCommit: string | null = null

  const pendingCandidates: IceCandidatePayload[] = []
  const early: [Uint8Array, Delivery][] = []
  const earlyRtc: string[] = []
  const earlyStreams: MediaStream[] = []
  let earlyBytes = 0

  interface RemoteStreamRecord {
    readonly stream: MediaStream
    meta: PeerStreamMeta
    readonly tracks: Set<MediaStreamTrack>
    hadRemovedTrack: boolean
    readonly detachRemoveListener?: () => void
  }

  let rtcQueue: Promise<void> = Promise.resolve()
  let rtcPending = 0
  let renegotiateQueued = false
  const pendingStreamEnds = new Set<string>()
  const senders = new Map<MediaStream, RTCRtpSender[]>()
  let syncWaiters: Array<() => void> = []
  let syncQueued = false
  // Senders were added/removed since the last renegotiation (possibly before ready).
  let senderSetDirty = false
  // Tag each stream was announced with to this peer; streams re-tagged since are ended first and
  // re-added only after their stream-end went out (see planSenders).
  const announcedTags = new Map<MediaStream, string | undefined>()
  const awaitingStreamEnd = new Set<MediaStream>()
  const remoteStreams = new Map<string, RemoteStreamRecord>()
  const remoteStreamTags = new Map<string, string>()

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

  const remoteMetaFor = (streamId: string): PeerStreamMeta =>
    buildStreamMeta(remoteStreamTags.get(streamId))

  const collectStreamTags = (): Record<string, string> | undefined => {
    let out: Record<string, string> | undefined
    for (const stream of senders.keys()) {
      const tag = getStreamTag(stream)
      if (tag !== undefined) {
        out ??= {}
        out[stream.id] = tag
      }
    }
    return out
  }

  const mergeRemoteStreamTags = (entries: ReadonlyArray<readonly [string, string]>) => {
    for (const [id, tag] of entries) {
      if (remoteStreamTags.has(id)) {
        remoteStreamTags.delete(id)
        remoteStreamTags.set(id, tag)
        continue
      }
      if (remoteStreamTags.size >= maxRemoteStreamTags) {
        let evicted = false
        for (const existingId of remoteStreamTags.keys()) {
          if (!remoteStreams.has(existingId)) {
            remoteStreamTags.delete(existingId)
            evicted = true
            break
          }
        }
        if (!evicted) continue
      }
      remoteStreamTags.set(id, tag)
    }
  }

  const syncRemoteStreamTags = (entries: readonly [string, string][] | null) => {
    remoteStreamTags.clear()
    if (entries) mergeRemoteStreamTags(entries)
  }

  const sendRtcControl = (payload: object): boolean => {
    if (closed || !ready || !isAuthenticated() || channels.reliable.readyState !== 'open')
      return false
    try {
      channels.reliable.send(rtcControlPrefix + JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  const addSender = (stream: MediaStream, track: MediaStreamTrack) => {
    const sender = pc.addTrack(track, stream)
    const list = senders.get(stream)
    if (list) list.push(sender)
    else {
      senders.set(stream, [sender])
      announcedTags.set(stream, getStreamTag(stream))
    }
    pendingStreamEnds.delete(stream.id)
  }

  const removeSender = (stream: MediaStream, sender: RTCRtpSender) => {
    pc.removeTrack(sender)
    if (sender.track !== null) {
      throw new Error('RTCPeerConnection.removeTrack() did not stop the sender')
    }
    const list = senders.get(stream)
    const idx = list ? list.indexOf(sender) : -1
    if (idx >= 0) list!.splice(idx, 1)
    if (list && list.length === 0) {
      senders.delete(stream)
      announcedTags.delete(stream)
      pendingStreamEnds.add(stream.id)
    }
  }

  // Authentication/binding failures: close the link and let Room retry (reported as 'auth-failed').
  const failAuth = (message: string) => {
    dropInternal({ shouldRetry: true, error: { code: 'auth-failed', message } })
  }

  const failMedia = (message: string) => {
    if (closed) return
    onMediaError(message)
    dropInternal({ shouldRetry: true, mediaFailure: true })
  }

  interface SenderPlan {
    readonly remove: Array<readonly [MediaStream, RTCRtpSender]>
    readonly replace: Array<readonly [RTCRtpSender, MediaStreamTrack]>
    readonly add: Array<readonly [MediaStream, MediaStreamTrack]>
  }

  // Pure diff between current senders and the desired snapshot. Same-kind stale/missing pairs
  // become replaceTrack() swaps (no renegotiation); everything else is removeTrack()/addTrack().
  const planSenders = (
    desired: ReadonlyMap<MediaStream, readonly MediaStreamTrack[]>
  ): SenderPlan => {
    const plan: SenderPlan = { remove: [], replace: [], add: [] }
    for (const [stream, list] of senders) {
      if (desired.has(stream)) continue
      for (const sender of list) plan.remove.push([stream, sender])
    }
    for (const [stream, tracks] of desired) {
      const list = senders.get(stream) ?? []
      if (list.length > 0 && announcedTags.get(stream) !== getStreamTag(stream)) {
        // Re-tagged (removed and re-added with another tag): end the stream for the peer first,
        // then publish it again under the new tag once that stream-end has been sent.
        for (const sender of list) plan.remove.push([stream, sender])
        awaitingStreamEnd.add(stream)
        continue
      }
      if (awaitingStreamEnd.has(stream)) continue
      const covered = new Set<MediaStreamTrack>()
      const stale: RTCRtpSender[] = []
      for (const sender of list) {
        const track = sender.track
        if (track && tracks.includes(track) && !covered.has(track)) covered.add(track)
        else stale.push(sender)
      }
      const missing = tracks.filter((t) => !covered.has(t))
      for (const sender of stale) {
        const idx = missing.findIndex((t) => t.kind === sender.track?.kind)
        if (idx >= 0) plan.replace.push([sender, missing.splice(idx, 1)[0]!])
        else plan.remove.push([stream, sender])
      }
      for (const track of missing) plan.add.push([stream, track])
    }
    return plan
  }

  const maxSyncPasses = 8

  const sameDesired = (
    a: ReadonlyMap<MediaStream, readonly MediaStreamTrack[]>,
    b: ReadonlyMap<MediaStream, readonly MediaStreamTrack[]>
  ): boolean => {
    if (a.size !== b.size) return false
    for (const [stream, tracks] of a) if (b.get(stream) !== tracks) return false
    return true
  }

  // Idempotent convergence: re-read the desired snapshot after every await so that changes made
  // meanwhile are picked up; a link that still differs after maxSyncPasses is dropped (I3/I4).
  // Before ready (open rooms only: the 0-RTT offerer may already carry media) only removals and
  // same-kind swaps are applied, so nothing undesired keeps flowing; additions wait for ready.
  const convergeSenders = async () => {
    let previous: ReadonlyMap<MediaStream, readonly MediaStreamTrack[]> | null = null
    for (let pass = 0; ; pass++) {
      if (closed) return
      const desired = getDesiredMedia()
      // Only passes that re-plan an unchanged snapshot count toward the limit, so a burst of
      // legitimate publication changes is never mistaken for a failure to converge.
      if (previous && !sameDesired(previous, desired)) pass = 0
      previous = desired
      const plan = planSenders(desired)
      if (!ready) plan.add.length = 0
      if (plan.remove.length === 0 && plan.replace.length === 0 && plan.add.length === 0) break
      if (pass >= maxSyncPasses) {
        failMedia('Media senders did not converge')
        return
      }
      for (const [stream, sender] of plan.remove) removeSender(stream, sender)
      await Promise.all(plan.replace.map(([sender, track]) => sender.replaceTrack(track)))
      if (closed) return
      // Adds go last: a track swapped out of one stream may be re-published in another, and a
      // track can only have one sender per connection, so its old sender must release it first.
      for (const [stream, track] of plan.add) addSender(stream, track)
      senderSetDirty ||= plan.remove.length > 0 || plan.add.length > 0
    }
    if (ready && (senderSetDirty || pendingStreamEnds.size > 0)) enqueueRenegotiate()
  }

  const requestSync = () => {
    if (closed || syncQueued || (!ready && requirePeerAuth)) return
    syncQueued = true
    rtcQueue = rtcQueue.then(async () => {
      syncQueued = false
      const waiters = syncWaiters
      syncWaiters = []
      try {
        await convergeSenders()
      } catch {
        failMedia('Failed to update media senders')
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
    getLocalStreamTags: () => collectStreamTags(),
    readFingerprints: readCurrentFingerprints,
    send(frame) {
      if (channels.reliable.readyState !== 'open') return false
      channels.reliable.send(frame)
      return true
    },
    onRemoteStreamTags: (entries) => mergeRemoteStreamTags(entries),
    onComplete: (result) => promoteReady(result),
    onFail(message) {
      if (message === undefined) dropInternal({ shouldRetry: true })
      else failAuth(message)
    }
  })
  const isAuthenticated = () => !requirePeerAuth || handshake.authenticated

  const enqueueRenegotiate = () => {
    renegotiateQueued = true
    rtcQueue = rtcQueue.then(async () => {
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
        if (
          handshake.pinned !== null &&
          extractUniqueDtlsFingerprint(pc.localDescription.sdp) !== handshake.pinned.localFp
        ) {
          failAuth('Local DTLS fingerprint changed during renegotiation')
          return
        }
        const tags = collectStreamTags()
        if (
          !sendRtcControl({
            kind: 'offer',
            sdp: pc.localDescription.sdp,
            ...(tags ? { tags } : {})
          })
        ) {
          // Stuck in have-local-offer would block renegotiation in both directions for good.
          failMedia('Failed to send media offer')
          return
        }
        clearTimeout(answerWatchdog)
        answerWatchdog = setTimeout(() => {
          if (!closed && pc.signalingState === 'have-local-offer') {
            failMedia('Media offer was not answered')
          }
        }, answerTimeoutMs)
        for (const id of pendingStreamEnds) {
          sendRtcControl({ kind: 'stream-end', id })
        }
        pendingStreamEnds.clear()
        senderSetDirty = false
        if (awaitingStreamEnd.size > 0) {
          awaitingStreamEnd.clear()
          requestSync()
        }
      } catch {
        failMedia('Failed to negotiate media tracks')
      }
    })
  }

  const handleRtcControl = (raw: string) => {
    if (closed || raw.length > maxRtcControlBytes || rtcPending >= maxRtcQueueDepth) return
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
      rtcPending++
      rtcQueue = rtcQueue.then(() => {
        rtcPending--
        if (closed || !ready) return
        const record = remoteStreams.get(streamId)
        remoteStreamTags.delete(streamId)
        if (record) {
          record.detachRemoveListener?.()
          remoteStreams.delete(streamId)
          onStreamEnd(record.stream, record.meta)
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
    const polite = self > peerId

    rtcPending++
    rtcQueue = rtcQueue.then(async () => {
      try {
        if (closed || !ready || !isAuthenticated()) return
        if (
          handshake.pinned !== null &&
          extractUniqueDtlsFingerprint(sdp) !== handshake.pinned.remoteFp
        ) {
          failAuth('Remote DTLS fingerprint changed during renegotiation')
          return
        }
        if (kind === 'offer') {
          const collision = pc.signalingState !== 'stable'
          if (!polite && collision) return
          try {
            if (polite && collision) {
              await pc.setLocalDescription({ type: 'rollback' })
              renegotiateQueued = true
            }
            syncRemoteStreamTags(incomingTags)
            await pc.setRemoteDescription({ type: 'offer', sdp })
            if (closed) return
            const answer = await pc.createAnswer()
            if (closed) return
            await pc.setLocalDescription(answer)
            if (closed || !pc.localDescription) return
            if (
              handshake.pinned !== null &&
              extractUniqueDtlsFingerprint(pc.localDescription.sdp) !== handshake.pinned.localFp
            ) {
              failAuth('Local DTLS fingerprint changed during renegotiation')
              return
            }
            const answerTags = collectStreamTags()
            sendRtcControl({
              kind: 'answer',
              sdp: pc.localDescription.sdp,
              ...(answerTags ? { tags: answerTags } : {})
            })
          } catch {
            failMedia('Failed to apply media offer')
          }
          if (!closed && renegotiateQueued) enqueueRenegotiate()
        } else {
          if (pc.signalingState !== 'have-local-offer') return
          try {
            syncRemoteStreamTags(incomingTags)
            await pc.setRemoteDescription({ type: 'answer', sdp })
            if (closed) return
            clearTimeout(answerWatchdog)
            if (handshake.pinned !== null && !handshake.verifyFingerprints()) {
              failAuth('DTLS fingerprint binding changed after media answer')
              return
            }
          } catch {
            failMedia('Failed to apply media answer')
          }
          if (!closed && renegotiateQueued) enqueueRenegotiate()
        }
      } finally {
        rtcPending--
      }
    })
  }

  const teardown = (flushLeave: boolean): Array<[MediaStream, PeerStreamMeta]> => {
    clearAllTimers()
    const reliable = channels.reliable
    if (flushLeave && reliable.readyState === 'open') {
      // Give SCTP a bounded opportunity to deliver the departure before closing DTLS.
      const closeTimer = setTimeout(() => pc.close(), 750)
      reliable.addEventListener(
        'close',
        () => {
          clearTimeout(closeTimer)
          pc.close()
        },
        { once: true }
      )
      try {
        reliable.send(leaveNotice)
        reliable.close()
      } catch {
        clearTimeout(closeTimer)
        pc.close()
      }
    } else {
      pc.close()
    }
    const endedStreams: Array<[MediaStream, PeerStreamMeta]> = ready
      ? [...remoteStreams.values()].map((r) => [r.stream, r.meta])
      : []
    for (const r of remoteStreams.values()) r.detachRemoveListener?.()
    remoteStreams.clear()
    remoteStreamTags.clear()
    senders.clear()
    announcedTags.clear()
    awaitingStreamEnd.clear()
    const waiters = syncWaiters
    syncWaiters = []
    for (const resolve of waiters) resolve()
    pendingStreamEnds.clear()
    pendingCandidates.length = 0
    early.length = 0
    earlyRtc.length = 0
    earlyStreams.length = 0
    handshake.close()
    return endedStreams
  }

  const dropInternal = (event: Omit<PeerLinkDropEvent, 'endedStreams'>, flushLeave = false) => {
    if (closed) return
    closed = true
    const endedStreams = teardown(flushLeave)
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

    // Hydrate final hello.st metadata for early 0-RTT streams BEFORE invoking onReady()
    // so callers inspecting getRemoteStreams() (such as createVoice() inside onPeerJoin)
    // immediately observe the exact meta.tag before onPeerStream fires.
    for (const record of remoteStreams.values()) {
      record.meta = remoteMetaFor(record.stream.id)
    }

    onReady()
    if (closed) return

    for (const stream of earlyStreams) {
      if (closed) break
      const record = remoteStreams.get(stream.id)
      if (!record || record.stream !== stream) continue
      onStream(stream, record.meta)
    }
    earlyStreams.length = 0
    for (const raw of earlyRtc) {
      if (closed) break
      handleRtcControl(raw)
    }
    earlyRtc.length = 0
    for (const [bytes, mode] of early) {
      if (closed) break
      onPacket(bytes, mode)
    }
    early.length = 0
    requestSync()
  }

  // Attach active local streams before initial createOffer() ONLY in open rooms.
  // In password-protected rooms, never attach real media before mutual PeerLink auth completes:
  // the post-ready syncMedia() pass attaches desired media via in-band renegotiation.
  // A failure here is left for that pass, which converges or drops the link.
  if (!requirePeerAuth && self < peerId) {
    try {
      for (const [stream, tracks] of getDesiredMedia()) {
        for (const track of tracks) addSender(stream, track)
      }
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
    const stream =
      event.streams[0] ??
      (typeof MediaStream === 'function' ? new MediaStream([event.track]) : undefined)
    if (!stream) return
    const makeRemoteRecord = (
      s: MediaStream,
      meta: PeerStreamMeta,
      firstTrack: MediaStreamTrack
    ): RemoteStreamRecord => {
      const record: RemoteStreamRecord = {
        stream: s,
        meta,
        tracks: new Set([firstTrack]),
        hadRemovedTrack: false
      }
      if (typeof s.addEventListener === 'function' && typeof s.removeEventListener === 'function') {
        const onRemove = () => {
          record.hadRemovedTrack = true
        }
        s.addEventListener('removetrack', onRemove)
        return {
          ...record,
          get hadRemovedTrack() {
            return record.hadRemovedTrack
          },
          set hadRemovedTrack(v: boolean) {
            record.hadRemovedTrack = v
          },
          detachRemoveListener: () => s.removeEventListener('removetrack', onRemove)
        }
      }
      return record
    }

    const prev = remoteStreams.get(stream.id)
    if (prev) {
      const nextMeta = remoteMetaFor(stream.id)
      const replacedExistingTrack =
        !prev.tracks.has(event.track) &&
        (prev.hadRemovedTrack || [...prev.tracks].some((t) => t.readyState === 'ended'))
      const superseded =
        prev.stream !== stream || prev.meta.tag !== nextMeta.tag || replacedExistingTrack
      if (!superseded) {
        prev.tracks.add(event.track)
        return
      }
      prev.detachRemoveListener?.()
      const nextRecord = makeRemoteRecord(stream, nextMeta, event.track)
      remoteStreams.set(stream.id, nextRecord)
      if (ready) {
        onStreamEnd(prev.stream, prev.meta)
        if (!closed && remoteStreams.get(stream.id) === nextRecord) {
          onStream(stream, nextMeta)
        }
      } else {
        const idx = earlyStreams.indexOf(prev.stream)
        if (idx >= 0) earlyStreams[idx] = stream
        else earlyStreams.push(stream)
      }
      return
    }
    if (remoteStreams.size >= maxRemoteStreamsPerPeer) return
    const meta = remoteMetaFor(stream.id)
    remoteStreams.set(stream.id, makeRemoteRecord(stream, meta, event.track))
    if (ready) onStream(stream, meta)
    else earlyStreams.push(stream)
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
        if (ready) handleRtcControl(data)
        else if (earlyRtc.length < 16 && data.length <= maxRtcControlBytes) earlyRtc.push(data)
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
      else if (early.length >= 64 || earlyBytes + bytes.byteLength > 256 * 1024) {
        if (delivery === 'reliable') dropInternal({ shouldRetry: true })
      } else {
        early.push([bytes, delivery])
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
    get accepted() {
      return accepted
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
        accepted = true
        const description =
          remoteOffer === undefined ? await pc.createOffer() : await pc.createAnswer()
        if (closed) return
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
    syncMedia,
    getRemoteStreams() {
      if (closed || !ready) return []
      return [...remoteStreams.values()].map((r) => [r.stream, r.meta])
    },
    close(options) {
      if (closed) return []
      closed = true
      return teardown(options?.flushLeave === true)
    }
  }
}
