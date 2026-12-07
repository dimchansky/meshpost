import { signPeerAuthMac, toBase64Url, verifyPeerAuthMac } from './crypto.js'
import {
  decodeCanonicalBase64Url,
  extractUniqueDtlsFingerprint,
  signIdentityProof,
  verifyIdentityProof,
  type PeerIdentity
} from './identity.js'
import type {
  Delivery,
  PeerStats,
  PeerStreamMeta,
  RTCPeerConnectionConstructor,
  SendResult
} from './room.js'
import { computeReclaimCommit } from './room-reclaim.js'
import { parsePeerStats } from './room-stats.js'
import { isUuid, type IceCandidatePayload } from './signaling.js'

/** @internal */
export const maxPacketBytes = 16 * 1024

const bufferLimit = { unreliable: 64 * 1024, reliable: 256 * 1024 }
const disconnectGrace = 8_000
const trickleBatchMs = 50
const trickleBatchSize = 16
/** @internal */
export const maxTrickleCandidates = 64

const leaveNotice = 'meshpost/1/leave'
const authInitPrefix = 'meshpost/2/auth-init:'
const authProofPrefix = 'meshpost/2/auth-proof:'
const maxAuthFrameBytes = 256
const helloPrefix = 'meshpost/1/hello:'
const maxHelloBytes = 4096
const rtcControlPrefix = 'meshpost/1/rtc:'
const maxRtcControlBytes = 64 * 1024
const maxRtcQueueDepth = 16
const maxRemoteStreamsPerPeer = 32
const maxRemoteStreamTags = 64
/** @internal */
export const streamTagPattern = /^[a-zA-Z0-9._-]{1,32}$/
const emptyStreamMeta: PeerStreamMeta = Object.freeze({})

type Timer = ReturnType<typeof setTimeout>

interface ParsedHello {
  readonly rc: string | null
  readonly reclaimCandidate: { readonly id: string; readonly secret: string } | null
  readonly initialStreamTags: Array<[string, string]> | null
  readonly idProof: { readonly pub: unknown; readonly sig: unknown } | null
}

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

function parseHelloFrame(
  data: string,
  self: string,
  peerId: string
):
  | { readonly ok: true; readonly parsed: ParsedHello }
  | { readonly ok: false; readonly error: string } {
  if (data.length > maxHelloBytes) {
    return { ok: false, error: 'Peer handshake frame exceeded size limit' }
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
    return { ok: false, error: 'Invalid peer handshake frame' }
  }

  let rc: string | null = null
  if (parsed.rc !== undefined) {
    if (decodeCanonicalBase64Url(parsed.rc, 43, 32) === null) {
      return { ok: false, error: 'Invalid peer handshake commitment' }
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
      rec.id === peerId ||
      decodeCanonicalBase64Url(rec.secret, 22, 16) === null
    ) {
      return { ok: false, error: 'Invalid peer session reclaim proof' }
    }
    reclaimCandidate = { id: rec.id, secret: rec.secret as string }
  }

  let initialStreamTags: Array<[string, string]> | null = null
  if (parsed.st !== undefined) {
    initialStreamTags = parseIncomingStreamTags(parsed.st)
    if (!initialStreamTags) {
      return { ok: false, error: 'Invalid peer stream metadata' }
    }
  }

  let idProof: { pub: unknown; sig: unknown } | null = null
  if (parsed.id !== undefined) {
    if (!parsed.id || typeof parsed.id !== 'object' || Array.isArray(parsed.id)) {
      return { ok: false, error: 'Invalid peer identity proof' }
    }
    idProof = parsed.id as { pub: unknown; sig: unknown }
  }

  return {
    ok: true,
    parsed: { rc, reclaimCandidate, initialStreamTags, idProof }
  }
}

/** @internal */
export interface PeerLinkDropEvent {
  readonly shouldRetry: boolean
  readonly remoteLeave?: boolean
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
  readonly getDesiredStreams: () => ReadonlySet<MediaStream>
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
  attachStream(stream: MediaStream, renegotiate?: boolean): boolean
  detachStream(stream: MediaStream, renegotiate?: boolean): boolean
  rollbackStream(stream: MediaStream): void
  scheduleRenegotiate(): void
  reconcileStreams(): void
  replaceTrack(
    stream: MediaStream,
    oldTrack: MediaStreamTrack,
    newTrack: MediaStreamTrack,
    options?: { readonly silentError?: boolean }
  ): Promise<boolean>
  hasTrack(stream: MediaStream, track: MediaStreamTrack): boolean
  haltTrack(
    stream: MediaStream,
    track: MediaStreamTrack
  ): { readonly halted: boolean; readonly error?: unknown }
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
    getDesiredStreams,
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
  const localNonceBytes = requirePeerAuth ? crypto.getRandomValues(new Uint8Array(16)) : null
  const localNonceB64 = localNonceBytes ? toBase64Url(localNonceBytes) : null

  let closed = false
  let channelsOpen = false
  let authInitSent = !requirePeerAuth
  let authInitReceived = !requirePeerAuth
  let authProofStarted = !requirePeerAuth
  let authProofSent = !requirePeerAuth
  let authProofReceived = !requirePeerAuth
  let authVerified = !requirePeerAuth
  let helloStarted = false
  let helloSent = false
  let helloReceived = false
  let helloVerified = false
  let ready = false
  let accepted = false
  let published = false
  let answerApplied = false
  let remoteDescApplied = false
  let userId: string | null = null
  let verifiedUserId: string | null = null
  let reclaimCommit: string | null = null
  let remoteReclaimCommit: string | null = null
  let pendingReclaimMatch: { readonly id: string; readonly commit: string } | null = null
  let remoteNonceBytes: Uint8Array | null = null
  let pendingHelloRaw: string | null = null
  let pinnedLocalFp: string | null = null
  let pinnedRemoteFp: string | null = null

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
  const uncommittedAttach = new Map<MediaStream, boolean>()
  const remoteStreams = new Map<string, RemoteStreamRecord>()
  const remoteStreamTags = new Map<string, string>()

  let deadline: Timer | undefined
  let gather: Timer | undefined
  let iceFlush: Timer | undefined
  let grace: Timer | undefined

  const clearAllTimers = () => {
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

  const mergeRemoteStreamTags = (entries: readonly [string, string][]) => {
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
    if (closed || !ready || !authVerified || channels.reliable.readyState !== 'open') return false
    try {
      channels.reliable.send(rtcControlPrefix + JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  const isSenderStillSending = (sender: RTCRtpSender, track: MediaStreamTrack | null): boolean =>
    !closed &&
    track !== null &&
    (sender.track === track ||
      (typeof pc.getSenders === 'function' &&
        pc.getSenders().some((s) => s === sender && s.track === track)))

  const removeSendersOrDrop = (
    senderList: readonly RTCRtpSender[],
    dropReason: string
  ): boolean => {
    let failed = false
    for (const sender of senderList) {
      const priorTrack = sender.track
      let threw = false
      try {
        pc.removeTrack(sender)
      } catch {
        threw = true
      }
      if (closed) return false
      if (threw || isSenderStillSending(sender, priorTrack)) {
        failed = true
      }
    }
    if (failed && !closed) {
      onMediaError(dropReason)
      dropInternal({ shouldRetry: true })
      return false
    }
    return !closed
  }

  const attachStreamInternal = (stream: MediaStream): boolean => {
    if (closed || (requirePeerAuth && !authVerified) || senders.has(stream)) return false
    const tracks = stream.getTracks()
    if (tracks.length === 0) return false
    const hadPendingEnd = pendingStreamEnds.has(stream.id)
    const added: RTCRtpSender[] = []
    try {
      for (const track of tracks) {
        added.push(pc.addTrack(track, stream))
      }
    } catch (error) {
      removeSendersOrDrop(
        added,
        'Closed peer link after failing to roll back partial media stream attachment'
      )
      throw error
    }
    senders.set(stream, added)
    pendingStreamEnds.delete(stream.id)
    uncommittedAttach.set(stream, hadPendingEnd)
    return true
  }

  const detachStreamInternal = (stream: MediaStream): boolean => {
    const added = senders.get(stream)
    if (!added) return false
    if (!removeSendersOrDrop(added, 'Closed peer link after failing to detach media stream')) {
      return false
    }
    uncommittedAttach.delete(stream)
    senders.delete(stream)
    pendingStreamEnds.add(stream.id)
    return true
  }

  const rollbackStreamInternal = (stream: MediaStream): void => {
    const added = senders.get(stream)
    if (!added) return
    const hadPendingEnd = uncommittedAttach.get(stream) ?? false
    if (!removeSendersOrDrop(added, 'Closed peer link after failing to roll back media stream')) {
      return
    }
    uncommittedAttach.delete(stream)
    senders.delete(stream)
    if (hadPendingEnd) pendingStreamEnds.add(stream.id)
  }

  const readCurrentFingerprints = (): {
    readonly localFp: string
    readonly remoteFp: string
  } | null => {
    const localSdp = pc.currentLocalDescription?.sdp ?? pc.localDescription?.sdp
    const remoteSdp = pc.currentRemoteDescription?.sdp ?? pc.remoteDescription?.sdp
    const localFp = extractUniqueDtlsFingerprint(localSdp)
    const remoteFp = extractUniqueDtlsFingerprint(remoteSdp)
    if (!localFp || !remoteFp) return null
    return { localFp, remoteFp }
  }

  const pinOrVerifyCurrentFingerprints = (): {
    readonly localFp: string
    readonly remoteFp: string
  } | null => {
    const current = readCurrentFingerprints()
    if (!current) return null
    if (pinnedLocalFp === null && pinnedRemoteFp === null) {
      pinnedLocalFp = current.localFp
      pinnedRemoteFp = current.remoteFp
      return current
    }
    if (current.localFp !== pinnedLocalFp || current.remoteFp !== pinnedRemoteFp) {
      return null
    }
    return current
  }

  const enqueueRenegotiate = () => {
    uncommittedAttach.clear()
    renegotiateQueued = true
    rtcQueue = rtcQueue.then(async () => {
      if (
        closed ||
        !ready ||
        !authVerified ||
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
          pinnedLocalFp !== null &&
          extractUniqueDtlsFingerprint(pc.localDescription.sdp) !== pinnedLocalFp
        ) {
          dropInternal({
            shouldRetry: true,
            error: {
              code: 'auth-failed',
              message: 'Local DTLS fingerprint changed during renegotiation'
            }
          })
          return
        }
        const tags = collectStreamTags()
        if (
          sendRtcControl({
            kind: 'offer',
            sdp: pc.localDescription.sdp,
            ...(tags ? { tags } : {})
          })
        ) {
          for (const id of pendingStreamEnds) {
            sendRtcControl({ kind: 'stream-end', id })
          }
          pendingStreamEnds.clear()
        }
      } catch {
        if (!closed) onMediaError('Failed to negotiate media tracks')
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
        if (closed || !ready || !authVerified) return
        if (pinnedRemoteFp !== null && extractUniqueDtlsFingerprint(sdp) !== pinnedRemoteFp) {
          dropInternal({
            shouldRetry: true,
            error: {
              code: 'auth-failed',
              message: 'Remote DTLS fingerprint changed during renegotiation'
            }
          })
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
              pinnedLocalFp !== null &&
              extractUniqueDtlsFingerprint(pc.localDescription.sdp) !== pinnedLocalFp
            ) {
              dropInternal({
                shouldRetry: true,
                error: {
                  code: 'auth-failed',
                  message: 'Local DTLS fingerprint changed during renegotiation'
                }
              })
              return
            }
            const answerTags = collectStreamTags()
            sendRtcControl({
              kind: 'answer',
              sdp: pc.localDescription.sdp,
              ...(answerTags ? { tags: answerTags } : {})
            })
          } catch {
            if (!closed) onMediaError('Failed to apply media offer')
          }
          if (!closed && renegotiateQueued) enqueueRenegotiate()
        } else {
          if (pc.signalingState !== 'have-local-offer') return
          try {
            syncRemoteStreamTags(incomingTags)
            await pc.setRemoteDescription({ type: 'answer', sdp })
            if (closed) return
            if (pinnedRemoteFp !== null && !pinOrVerifyCurrentFingerprints()) {
              dropInternal({
                shouldRetry: true,
                error: {
                  code: 'auth-failed',
                  message: 'DTLS fingerprint binding changed after media answer'
                }
              })
              return
            }
          } catch {
            if (!closed) onMediaError('Failed to apply media answer')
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
    uncommittedAttach.clear()
    pendingStreamEnds.clear()
    pendingCandidates.length = 0
    early.length = 0
    earlyRtc.length = 0
    earlyStreams.length = 0
    pendingHelloRaw = null
    remoteNonceBytes = null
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

  const reconcileStreams = () => {
    if (closed || !ready) return
    const desired = getDesiredStreams()
    let needsRenegotiate = false
    for (const stream of desired) {
      try {
        if (attachStreamInternal(stream)) {
          uncommittedAttach.delete(stream)
          needsRenegotiate = true
        }
      } catch {
        onMediaError('Failed to attach media stream')
      }
    }
    for (const stream of [...senders.keys()]) {
      if (closed) return
      if (!desired.has(stream) && detachStreamInternal(stream)) {
        needsRenegotiate = true
      }
    }
    if (!closed && (needsRenegotiate || pendingStreamEnds.size > 0)) enqueueRenegotiate()
  }

  const tryPromoteReady = () => {
    if (
      closed ||
      ready ||
      !channelsOpen ||
      !authProofSent ||
      !authVerified ||
      !helloSent ||
      !helloVerified
    ) {
      return
    }
    if (requirePeerAuth && !pinOrVerifyCurrentFingerprints()) {
      dropInternal({
        shouldRetry: true,
        error: { code: 'auth-failed', message: 'DTLS fingerprint binding changed before ready' }
      })
      return
    }
    const reclaimMatch = pendingReclaimMatch
    pendingReclaimMatch = null
    if (reclaimMatch && !onReclaim(reclaimMatch)) return
    if (closed) return

    clearTimeout(deadline)
    deadline = undefined
    clearTimeout(iceFlush)
    iceFlush = undefined
    reclaimCommit = remoteReclaimCommit
    userId = verifiedUserId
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
    reconcileStreams()
  }

  const buildHelloFrame = async (): Promise<string> => {
    const rc = await localReclaimCommitPromise
    const payload: Record<string, unknown> = { v: 1 }
    if (rc) payload.rc = rc
    const initialTags = collectStreamTags()
    if (initialTags) payload.st = initialTags
    const pendingReclaim = await getPendingReclaim()
    if (pendingReclaim) {
      payload.reclaim = { id: pendingReclaim.id, secret: pendingReclaim.secret }
    }
    if (identity) {
      const fps = pinOrVerifyCurrentFingerprints()
      if (!fps) {
        throw new Error('Missing or changed unique DTLS fingerprint for identity binding')
      }
      payload.id = await signIdentityProof(identity, {
        appId,
        room: roomName,
        signerId: self,
        verifierId: peerId,
        signerFp: fps.localFp,
        verifierFp: fps.remoteFp
      })
    }
    return helloPrefix + JSON.stringify(payload)
  }

  const verifyHello = async (parsed: ParsedHello) => {
    let checkedUserId: string | null = null
    if (parsed.idProof) {
      const fps = pinOrVerifyCurrentFingerprints()
      if (!fps) {
        return {
          ok: false as const,
          error: 'Missing or changed unique DTLS fingerprint for identity verification'
        }
      }
      checkedUserId = await verifyIdentityProof(parsed.idProof, {
        appId,
        room: roomName,
        signerId: peerId,
        verifierId: self,
        signerFp: fps.remoteFp,
        verifierFp: fps.localFp
      })
      if (!checkedUserId) {
        return { ok: false as const, error: 'Peer identity verification failed' }
      }
    }

    let reclaimMatch: { id: string; commit: string } | null = null
    if (parsed.reclaimCandidate) {
      const commit = await computeReclaimCommit(
        parsed.reclaimCandidate.id,
        parsed.reclaimCandidate.secret
      )
      if (commit) reclaimMatch = { id: parsed.reclaimCandidate.id, commit }
    }

    return { ok: true as const, verifiedUserId: checkedUserId, reclaimMatch }
  }

  const trySendHello = () => {
    if (closed || !channelsOpen || !authProofSent || !authVerified || helloStarted) return
    helloStarted = true
    void (async () => {
      try {
        if (requirePeerAuth && !pinOrVerifyCurrentFingerprints()) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'DTLS fingerprint binding changed before hello' }
          })
          return
        }
        const frame = await buildHelloFrame()
        if (closed) return
        if (requirePeerAuth && !pinOrVerifyCurrentFingerprints()) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'DTLS fingerprint binding changed before hello' }
          })
          return
        }
        if (channels.reliable.readyState !== 'open') {
          dropInternal({ shouldRetry: true })
          return
        }
        channels.reliable.send(frame)
        helloSent = true
        tryPromoteReady()
      } catch {
        if (!closed) {
          dropInternal({
            shouldRetry: true,
            ...(requirePeerAuth
              ? { error: { code: 'auth-failed', message: 'Peer handshake failed' } }
              : {})
          })
        }
      }
    })()
  }

  const trySendAuthProof = () => {
    if (
      closed ||
      !requirePeerAuth ||
      !channelsOpen ||
      !authInitSent ||
      !authInitReceived ||
      authProofStarted
    ) {
      return
    }
    authProofStarted = true
    void (async () => {
      try {
        const fps = pinOrVerifyCurrentFingerprints()
        if (!fps || !localNonceBytes || !remoteNonceBytes) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Missing unique DTLS fingerprint for peer auth' }
          })
          return
        }
        const key = await peerAuthKeyPromise!
        if (closed) return
        if (!pinOrVerifyCurrentFingerprints()) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'DTLS fingerprint changed during peer auth' }
          })
          return
        }
        const mac = await signPeerAuthMac(key, {
          appId,
          room: roomName,
          proverId: self,
          verifierId: peerId,
          proverFp: fps.localFp,
          verifierFp: fps.remoteFp,
          proverNonce: localNonceBytes,
          verifierNonce: remoteNonceBytes
        })
        if (closed) return
        if (channels.reliable.readyState !== 'open') {
          dropInternal({ shouldRetry: true })
          return
        }
        channels.reliable.send(authProofPrefix + JSON.stringify({ v: 2, mac }))
        authProofSent = true
        trySendHello()
      } catch {
        if (!closed) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Peer authentication proof failed' }
          })
        }
      }
    })()
  }

  const processHelloFrame = (data: string) => {
    if (helloReceived) {
      dropInternal({ shouldRetry: true })
      return
    }
    helloReceived = true
    const parsedRes = parseHelloFrame(data, self, peerId)
    if (!parsedRes.ok) {
      dropInternal({
        shouldRetry: true,
        error: { code: 'auth-failed', message: parsedRes.error }
      })
      return
    }
    const { parsed } = parsedRes
    void verifyHello(parsed).then((verified) => {
      if (closed) return
      if (!verified.ok) {
        dropInternal({
          shouldRetry: true,
          error: { code: 'auth-failed', message: verified.error }
        })
        return
      }
      if (parsed.initialStreamTags) mergeRemoteStreamTags(parsed.initialStreamTags)
      verifiedUserId = verified.verifiedUserId
      remoteReclaimCommit = parsed.rc
      pendingReclaimMatch = verified.reclaimMatch
      helloVerified = true
      tryPromoteReady()
    })
  }

  // Attach active local streams before initial createOffer() ONLY in open rooms.
  // In password-protected rooms, never attach real media before mutual PeerLink auth completes:
  // reconcileStreams() attaches desired streams via in-band renegotiation strictly after ready.
  if (!requirePeerAuth && self < peerId) {
    for (const stream of getDesiredStreams()) {
      try {
        if (attachStreamInternal(stream)) uncommittedAttach.delete(stream)
      } catch {
        // Rollback already happened inside attachStreamInternal; skip conflicting stream.
      }
    }
  }

  pc.ontrack = (event) => {
    if (closed) return
    if (requirePeerAuth && !authVerified) {
      dropInternal({
        shouldRetry: true,
        error: { code: 'auth-failed', message: 'Received media track before peer authentication' }
      })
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
      if (closed || channelsOpen) return
      if (!Object.values(channels).every((c) => c.readyState === 'open')) return
      channelsOpen = true
      if (requirePeerAuth) {
        if (!pinOrVerifyCurrentFingerprints()) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Missing unique DTLS fingerprint for peer auth' }
          })
          return
        }
        try {
          channels.reliable.send(authInitPrefix + JSON.stringify({ v: 2, n: localNonceB64 }))
        } catch {
          dropInternal({ shouldRetry: true })
          return
        }
        authInitSent = true
        trySendAuthProof()
        return
      }
      trySendHello()
    }
    channel.onmessage = ({ data }) => {
      if (closed) return
      if (data === leaveNotice && delivery === 'reliable') {
        dropInternal({ shouldRetry: true, remoteLeave: true })
        return
      }
      if (typeof data === 'string' && delivery === 'reliable' && data.startsWith(authInitPrefix)) {
        if (!requirePeerAuth || authInitReceived || data.length > maxAuthFrameBytes) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Unexpected or invalid peer auth challenge' }
          })
          return
        }
        let parsed: Record<string, unknown> | null = null
        try {
          const raw: unknown = JSON.parse(data.slice(authInitPrefix.length))
          parsed =
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? (raw as Record<string, unknown>)
              : null
        } catch {
          parsed = null
        }
        const nonceBytes =
          parsed && parsed.v === 2 ? decodeCanonicalBase64Url(parsed.n, 22, 16) : null
        if (!nonceBytes || parsed!.n === localNonceB64 || !pinOrVerifyCurrentFingerprints()) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Invalid peer auth challenge' }
          })
          return
        }
        remoteNonceBytes = nonceBytes
        authInitReceived = true
        trySendAuthProof()
        return
      }
      if (typeof data === 'string' && delivery === 'reliable' && data.startsWith(authProofPrefix)) {
        if (
          !requirePeerAuth ||
          !authInitReceived ||
          authProofReceived ||
          data.length > maxAuthFrameBytes
        ) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Unexpected or invalid peer auth proof' }
          })
          return
        }
        let parsed: Record<string, unknown> | null = null
        try {
          const raw: unknown = JSON.parse(data.slice(authProofPrefix.length))
          parsed =
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? (raw as Record<string, unknown>)
              : null
        } catch {
          parsed = null
        }
        const macBytes =
          parsed && parsed.v === 2 ? decodeCanonicalBase64Url(parsed.mac, 43, 32) : null
        if (!macBytes) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Invalid peer auth proof format' }
          })
          return
        }
        authProofReceived = true
        const expectedRemoteNonce = remoteNonceBytes
        void (async () => {
          try {
            const fps = pinOrVerifyCurrentFingerprints()
            if (!fps || !localNonceBytes || !expectedRemoteNonce) {
              dropInternal({
                shouldRetry: true,
                error: { code: 'auth-failed', message: 'DTLS fingerprint binding failed' }
              })
              return
            }
            const key = await peerAuthKeyPromise!
            if (closed) return
            const ok = await verifyPeerAuthMac(key, macBytes, {
              appId,
              room: roomName,
              proverId: peerId,
              verifierId: self,
              proverFp: fps.remoteFp,
              verifierFp: fps.localFp,
              proverNonce: expectedRemoteNonce,
              verifierNonce: localNonceBytes
            })
            if (closed) return
            if (!ok || !pinOrVerifyCurrentFingerprints()) {
              dropInternal({
                shouldRetry: true,
                error: { code: 'auth-failed', message: 'Peer room-secret verification failed' }
              })
              return
            }
            authVerified = true
            trySendHello()
            if (pendingHelloRaw !== null) {
              const queuedHello = pendingHelloRaw
              pendingHelloRaw = null
              processHelloFrame(queuedHello)
            }
          } catch {
            if (!closed) {
              dropInternal({
                shouldRetry: true,
                error: { code: 'auth-failed', message: 'Peer authentication verification error' }
              })
            }
          }
        })()
        return
      }
      if (typeof data === 'string' && delivery === 'reliable' && data.startsWith(helloPrefix)) {
        if (requirePeerAuth && !authVerified) {
          if (!authProofReceived || pendingHelloRaw !== null || data.length > maxHelloBytes) {
            dropInternal({
              shouldRetry: true,
              error: {
                code: 'auth-failed',
                message: 'Peer attempted handshake without room-secret authentication'
              }
            })
            return
          }
          pendingHelloRaw = data
          return
        }
        processHelloFrame(data)
        return
      }
      if (
        typeof data === 'string' &&
        delivery === 'reliable' &&
        data.startsWith(rtcControlPrefix)
      ) {
        if (requirePeerAuth && !authVerified) {
          dropInternal({
            shouldRetry: true,
            error: { code: 'auth-failed', message: 'Received media control before authentication' }
          })
          return
        }
        if (ready) handleRtcControl(data)
        else if (earlyRtc.length < 16 && data.length <= maxRtcControlBytes) earlyRtc.push(data)
        return
      }
      const isBufferView = ArrayBuffer.isView(data)
      if (!(data instanceof ArrayBuffer) && !isBufferView) return
      if (requirePeerAuth && !authVerified) {
        dropInternal({
          shouldRetry: true,
          error: { code: 'auth-failed', message: 'Received data before peer authentication' }
        })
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
      if (closed || !ready || !authVerified || channel.readyState !== 'open') return 'unavailable'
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
    attachStream(stream, renegotiate = true) {
      if (requirePeerAuth && !authVerified) return false
      const added = attachStreamInternal(stream)
      if (added && renegotiate && ready) {
        uncommittedAttach.delete(stream)
        enqueueRenegotiate()
      }
      return added
    },
    detachStream(stream, renegotiate = true) {
      const removed = detachStreamInternal(stream)
      if (removed && renegotiate && ready) enqueueRenegotiate()
      return removed
    },
    rollbackStream: rollbackStreamInternal,
    scheduleRenegotiate() {
      if (!closed && ready) enqueueRenegotiate()
    },
    reconcileStreams,
    async replaceTrack(stream, oldTrack, newTrack, options) {
      const senderList = senders.get(stream)
      if (closed || (requirePeerAuth && !authVerified) || !senderList) return false
      const targetSender = senderList.find((s) => s.track === oldTrack)
      if (!targetSender) return false
      try {
        await targetSender.replaceTrack(newTrack)
        return !closed
      } catch (error) {
        if (closed) return false
        if (!options?.silentError && ready) onMediaError('Failed to replace media track')
        throw error
      }
    },
    hasTrack(stream, track) {
      if (closed) return false
      const senderList = senders.get(stream)
      return Boolean(senderList?.some((s) => s.track === track))
    },
    haltTrack(stream, track) {
      if (closed) return { halted: true }
      const senderList = senders.get(stream)
      if (!senderList) return { halted: true }
      const idx = senderList.findIndex((s) => s.track === track)
      if (idx < 0) return { halted: true }
      const stuckSender = senderList[idx]!
      let removeError: unknown
      let removeThrew = false
      try {
        pc.removeTrack(stuckSender)
      } catch (err) {
        removeThrew = true
        removeError = err
      }
      const stillSending = isSenderStillSending(stuckSender, track)
      if (removeThrew || stillSending) {
        const haltError = removeThrew
          ? removeError
          : new Error(
              'RTCPeerConnection.removeTrack() failed to stop unintended track transmission'
            )
        if (!closed) {
          onMediaError('Closed peer link after failing to halt unintended media track')
          dropInternal({ shouldRetry: true })
        }
        return { halted: false, error: haltError }
      }
      senderList.splice(idx, 1)
      if (senderList.length === 0) {
        senders.delete(stream)
        uncommittedAttach.delete(stream)
        pendingStreamEnds.add(stream.id)
      }
      if (ready) {
        enqueueRenegotiate()
        onMediaError('Failed to roll back media track; halted unintended track transmission')
      }
      return { halted: true }
    },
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
