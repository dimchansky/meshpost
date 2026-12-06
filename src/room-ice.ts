import type { IceCandidatePayload } from './signaling.js'

const trickleBatchMs = 50
const trickleBatchSize = 16
/** @internal */
export const maxTrickleCandidates = 64

/** @internal */
export interface IcePublishLink {
  readonly pc: RTCPeerConnection
  readonly ready: boolean
  published: boolean
  gather?: ReturnType<typeof setTimeout>
  iceFlush?: ReturnType<typeof setTimeout>
}

/** @internal */
export async function setAndPublishLocalDescription(params: {
  readonly link: IcePublishLink
  readonly description: RTCSessionDescriptionInit
  readonly useTrickle: boolean
  readonly needsRelay: boolean
  readonly hasTurn: boolean
  readonly gatherTimeout: number
  readonly extendedGather: number
  readonly isCurrent: () => boolean
  readonly isStopped: () => boolean
  readonly onPublishSdp: (kind: 'offer' | 'answer', sdp: string) => void
  readonly onSendIce: (candidates: IceCandidatePayload[]) => void
}): Promise<void> {
  const {
    link,
    description,
    useTrickle,
    needsRelay,
    hasTurn,
    gatherTimeout,
    extendedGather,
    isCurrent,
    isStopped,
    onPublishSdp,
    onSendIce
  } = params
  const { pc } = link

  const publish = (force = false) => {
    if (link.published || !isCurrent()) return
    if (!force && pc.iceGatheringState !== 'complete') return
    const local = pc.localDescription
    if (!local || (local.type !== 'offer' && local.type !== 'answer')) return
    clearTimeout(link.gather)
    delete link.gather
    link.published = true
    onPublishSdp(local.type, local.sdp)
  }

  if (useTrickle) {
    const outgoing: IceCandidatePayload[] = []
    let totalQueued = 0
    let gatheringDone = false

    const flushIce = () => {
      clearTimeout(link.iceFlush)
      delete link.iceFlush
      if (!link.published || !isCurrent() || link.ready || isStopped()) return
      while (outgoing.length > 0) {
        onSendIce(outgoing.splice(0, trickleBatchSize))
      }
    }

    const scheduleFlush = (immediate = false) => {
      if (!link.published || !isCurrent() || link.ready || isStopped()) return
      if (immediate || outgoing.length >= trickleBatchSize) {
        flushIce()
      } else if (!link.iceFlush) {
        link.iceFlush = setTimeout(flushIce, trickleBatchMs)
      }
    }

    pc.onicecandidate = (event) => {
      if (!isCurrent() || link.ready || isStopped()) return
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
    if (!isCurrent()) return
    publish(true)
    if (outgoing.length > 0) scheduleFlush(gatheringDone)
    return
  }

  // Send one complete SDP. Publish early after gatherTimeout so unreachable STUN never stalls,
  // while allowing extra time when relay/TURN candidates are required or configured.
  let hasRelay = false
  let hasSrflx = false
  let softExpired = false

  pc.onicecandidate = (event) => {
    if (!isCurrent() || link.published) return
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
  if (!isCurrent()) return
  publish(false)
  if (!link.published) {
    link.gather = setTimeout(() => {
      softExpired = true
      const waitingForRelay = (needsRelay && !hasRelay) || (hasTurn && !hasRelay && !hasSrflx)
      if (waitingForRelay && extendedGather > gatherTimeout) {
        link.gather = setTimeout(() => publish(true), extendedGather - gatherTimeout)
      } else {
        publish(true)
      }
    }, gatherTimeout)
  }
}
