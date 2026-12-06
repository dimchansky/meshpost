import type { AddStreamOptions, PeerStreamMeta, RemoveStreamOptions, RoomError } from './room.js'

/** @internal */
export const rtcControlPrefix = 'meshpost/1/rtc:'
/** @internal */
export const maxRtcControlBytes = 64 * 1024
/** @internal */
export const maxRemoteStreamsPerPeer = 32

const maxRtcQueueDepth = 16
const maxRemoteStreamTags = 64
const streamTagPattern = /^[a-zA-Z0-9._-]{1,32}$/
const emptyStreamMeta: PeerStreamMeta = Object.freeze({})

/** @internal */
export function buildStreamMeta(tag: string | undefined): PeerStreamMeta {
  return tag !== undefined ? Object.freeze({ tag }) : emptyStreamMeta
}

/** @internal */
export function parseIncomingStreamTags(raw: unknown): Array<[string, string]> | null {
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

/** @internal */
export interface MediaLink {
  readonly pc: RTCPeerConnection
  readonly channels: { readonly reliable: RTCDataChannel }
  readonly ready: boolean
  rtcQueue: Promise<void>
  rtcPending: number
  renegotiateQueued: boolean
  readonly pendingStreamEnds: Set<string>
  readonly senders: Map<MediaStream, RTCRtpSender[]>
  readonly remoteStreams: Map<string, MediaStream>
  readonly remoteStreamTags: Map<string, string>
}

/** @internal */
export interface MediaPeer<TLink extends MediaLink = MediaLink> {
  readonly id: string
  link?: TLink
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

/** @internal */
export function createRoomMedia<TLink extends MediaLink>(params: {
  readonly self: string
  readonly isStopped: () => boolean
  readonly peers: Map<string, MediaPeer<TLink>>
  readonly onError: (error: RoomError) => void
  readonly onStreamEnd: (peerId: string, stream: MediaStream, meta: PeerStreamMeta) => void
}) {
  const { self, isStopped, peers, onError, onStreamEnd } = params
  const broadcastStreams = new Set<MediaStream>()
  const peerStreams = new Map<string, Set<MediaStream>>()
  const localStreamTags = new Map<MediaStream, string>()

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

  const collectLinkStreamTags = (link: TLink): Record<string, string> | undefined => {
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

  const mergeRemoteStreamTags = (link: TLink, entries: readonly [string, string][]) => {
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

  const remoteMetaFor = (link: TLink, streamId: string): PeerStreamMeta =>
    buildStreamMeta(link.remoteStreamTags.get(streamId))

  const sendRtcControl = (link: TLink, payload: object): boolean => {
    const reliable = link.channels.reliable
    if (reliable.readyState !== 'open') return false
    try {
      reliable.send(rtcControlPrefix + JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  const attachStreamToLink = (link: TLink, stream: MediaStream): boolean => {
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

  const detachStreamFromLink = (link: TLink, stream: MediaStream): boolean => {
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

  const enqueueRenegotiate = (peer: MediaPeer<TLink>, link: TLink) => {
    link.renegotiateQueued = true
    link.rtcQueue = link.rtcQueue.then(async () => {
      if (
        isStopped() ||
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
        if (isStopped() || peer.link !== link) return
        await link.pc.setLocalDescription(offer)
        if (isStopped() || peer.link !== link || !link.pc.localDescription) return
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
        if (!isStopped() && peer.link === link) {
          onError({
            code: 'media-error',
            peerId: peer.id,
            message: 'Failed to negotiate media tracks'
          })
        }
      }
    })
  }

  const handleRtcControl = (peer: MediaPeer<TLink>, link: TLink, raw: string) => {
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
        if (isStopped() || peer.link !== link || !link.ready) return
        const stream = link.remoteStreams.get(streamId)
        const meta = remoteMetaFor(link, streamId)
        link.remoteStreamTags.delete(streamId)
        if (stream) {
          link.remoteStreams.delete(streamId)
          onStreamEnd(peer.id, stream, meta)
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
        if (isStopped() || peer.link !== link || !link.ready) return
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
            if (isStopped() || peer.link !== link) return
            const answer = await link.pc.createAnswer()
            if (isStopped() || peer.link !== link) return
            await link.pc.setLocalDescription(answer)
            if (isStopped() || peer.link !== link || !link.pc.localDescription) return
            const answerTags = collectLinkStreamTags(link)
            sendRtcControl(link, {
              kind: 'answer',
              sdp: link.pc.localDescription.sdp,
              ...(answerTags ? { tags: answerTags } : {})
            })
          } catch {
            if (!isStopped() && peer.link === link) {
              onError({
                code: 'media-error',
                peerId: peer.id,
                message: 'Failed to apply media offer'
              })
            }
          }
          if (!isStopped() && peer.link === link && link.renegotiateQueued) {
            enqueueRenegotiate(peer, link)
          }
        } else {
          if (link.pc.signalingState !== 'have-local-offer') return
          try {
            if (incomingTags) mergeRemoteStreamTags(link, incomingTags)
            await link.pc.setRemoteDescription({ type: 'answer', sdp })
          } catch {
            if (!isStopped() && peer.link === link) {
              onError({
                code: 'media-error',
                peerId: peer.id,
                message: 'Failed to apply media answer'
              })
            }
          }
          if (!isStopped() && peer.link === link && link.renegotiateQueued) {
            enqueueRenegotiate(peer, link)
          }
        }
      } finally {
        link.rtcPending--
      }
    })
  }

  return {
    desiredStreamsFor,
    collectLinkStreamTags,
    mergeRemoteStreamTags,
    remoteMetaFor,
    attachStreamToLink,
    handleRtcControl,
    reconcileLinkStreams(peer: MediaPeer<TLink>, link: TLink) {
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
    },
    clearLinkMedia(link: TLink) {
      link.remoteStreams.clear()
      link.remoteStreamTags.clear()
      link.senders.clear()
      link.pendingStreamEnds.clear()
    },
    addStream(stream: MediaStream, toOrOptions?: string | AddStreamOptions) {
      if (isStopped()) throw new Error('Room is closed')
      if (!stream || typeof stream.getTracks !== 'function')
        throw new TypeError('Expected a MediaStream')
      const { to, tag } = parseStreamTarget(toOrOptions, true)
      if (tag !== undefined) localStreamTags.set(stream, tag)
      if (to === undefined) {
        broadcastStreams.add(stream)
        for (const peer of peers.values()) {
          const link = peer.link
          if (link?.ready && attachStreamToLink(link, stream)) {
            enqueueRenegotiate(peer, link)
          }
        }
        return
      }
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
    },
    removeStream(stream: MediaStream, toOrOptions?: string | RemoveStreamOptions) {
      const { to } = parseStreamTarget(toOrOptions, false)
      if (isStopped() || !stream) return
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
        return
      }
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
    },
    async replaceStreamTrack(
      stream: MediaStream,
      oldTrack: MediaStreamTrack,
      newTrack: MediaStreamTrack
    ) {
      if (isStopped()) throw new Error('Room is closed')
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
            if (!isStopped() && peer.link === link && link.ready) {
              onError({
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
    getRemoteStreams(): Array<[string, MediaStream, PeerStreamMeta]> {
      const out: Array<[string, MediaStream, PeerStreamMeta]> = []
      if (isStopped()) return out
      for (const peer of peers.values()) {
        const link = peer.link
        if (!link?.ready) continue
        for (const stream of link.remoteStreams.values()) {
          out.push([peer.id, stream, remoteMetaFor(link, stream.id)])
        }
      }
      return out
    },
    clearAll() {
      broadcastStreams.clear()
      peerStreams.clear()
      localStreamTags.clear()
    }
  }
}
