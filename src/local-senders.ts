// Outgoing media of one PeerLink (see GLOSSARY.md, LocalSenders): which RTP senders carry which
// published tracks, how they converge to the desired snapshot Room publishes for this peer, which
// streams must be announced as ended, and the re-tag sequence (end, then re-add under the new tag).
// PeerLink owns the queue, readiness and SDP; this module owns sender state and its rules.

/** @internal The part of RTCPeerConnection that sender convergence uses. */
export interface SenderPort {
  addTrack(track: MediaStreamTrack, stream: MediaStream): RTCRtpSender
  removeTrack(sender: RTCRtpSender): void
}

/** @internal Result of a convergence run. */
export type ConvergeResult = 'converged' | 'not-converged' | 'closed'

/** @internal */
export interface LocalSenders {
  /**
   * Converge senders towards `getDesiredMedia()`. Re-reads the snapshot after every await, so
   * changes made meanwhile are picked up. While `canAdd()` is false (link not ready yet; read on every pass) only removals
   * and same-kind swaps run, so nothing undesired keeps flowing; additions wait.
   * Throws if the peer connection rejects an operation (the link must then be dropped).
   */
  converge(options: {
    readonly canAdd: () => boolean
    readonly isClosed: () => boolean
  }): Promise<ConvergeResult>
  /** 0-RTT (open rooms, initial offerer): attach desired media before the first offer. */
  attachInitial(): void
  /** Senders were added/removed or streams ended since the last offer. */
  readonly needsRenegotiation: boolean
  /** `{ streamId: tag }` of streams currently sent, for offers/answers/hello (undefined if none). */
  streamTags(): Record<string, string> | undefined
  /**
   * An offer carrying the current sender set went out. Returns the stream ids to announce as
   * ended now, and whether re-tagged streams wait for a new convergence run (to be re-added).
   */
  offerSent(): { readonly endedStreamIds: readonly string[]; readonly resync: boolean }
  clear(): void
}

const maxSyncPasses = 8

type Desired = ReadonlyMap<MediaStream, readonly MediaStreamTrack[]>

interface SenderPlan {
  readonly remove: Array<readonly [MediaStream, RTCRtpSender]>
  readonly replace: Array<readonly [RTCRtpSender, MediaStreamTrack]>
  readonly add: Array<readonly [MediaStream, MediaStreamTrack]>
  /** Streams to end now and re-add after their stream-end was sent (tag changed). */
  readonly retag: MediaStream[]
}

const sameDesired = (a: Desired, b: Desired): boolean => {
  if (a.size !== b.size) return false
  for (const [stream, tracks] of a) if (b.get(stream) !== tracks) return false
  return true
}

/** @internal */
export function createLocalSenders(config: {
  readonly port: SenderPort
  readonly getDesiredMedia: () => Desired
  readonly getStreamTag: (stream: MediaStream) => string | undefined
}): LocalSenders {
  const { port, getDesiredMedia, getStreamTag } = config
  const senders = new Map<MediaStream, RTCRtpSender[]>()
  /** Tag each stream was announced with to this peer. */
  const announcedTags = new Map<MediaStream, string | undefined>()
  /** Re-tagged streams: ended, re-added only after their stream-end has been sent. */
  const awaitingStreamEnd = new Set<MediaStream>()
  /** Stream ids whose last sender went away since the last offer. */
  const pendingStreamEnds = new Set<string>()
  /** Senders were added/removed since the last offer (possibly before ready). */
  let senderSetDirty = false

  const addSender = (stream: MediaStream, track: MediaStreamTrack) => {
    const sender = port.addTrack(track, stream)
    const list = senders.get(stream)
    if (list) list.push(sender)
    else {
      senders.set(stream, [sender])
      announcedTags.set(stream, getStreamTag(stream))
    }
    pendingStreamEnds.delete(stream.id)
  }

  const removeSender = (stream: MediaStream, sender: RTCRtpSender) => {
    port.removeTrack(sender)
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

  // Pure diff between current senders and the desired snapshot. Same-kind stale/missing pairs
  // become replaceTrack() swaps (no renegotiation); everything else is removeTrack()/addTrack().
  const planSenders = (desired: Desired): SenderPlan => {
    const plan: SenderPlan = { remove: [], replace: [], add: [], retag: [] }
    for (const [stream, list] of senders) {
      if (desired.has(stream)) continue
      for (const sender of list) plan.remove.push([stream, sender])
    }
    for (const [stream, tracks] of desired) {
      const list = senders.get(stream) ?? []
      if (list.length > 0 && announcedTags.get(stream) !== getStreamTag(stream)) {
        for (const sender of list) plan.remove.push([stream, sender])
        plan.retag.push(stream)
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

  return {
    async converge({ canAdd, isClosed }) {
      let previous: Desired | null = null
      for (let pass = 0; ; pass++) {
        if (isClosed()) return 'closed'
        const desired = getDesiredMedia()
        // Only passes that re-plan an unchanged snapshot count toward the limit, so a burst of
        // legitimate publication changes is never mistaken for a failure to converge.
        if (previous && !sameDesired(previous, desired)) pass = 0
        previous = desired
        const plan = planSenders(desired)
        if (!canAdd()) plan.add.length = 0
        const empty = plan.remove.length === 0 && plan.replace.length === 0 && plan.add.length === 0
        if (empty) return 'converged'
        if (pass >= maxSyncPasses) return 'not-converged'
        for (const stream of plan.retag) awaitingStreamEnd.add(stream)
        for (const [stream, sender] of plan.remove) removeSender(stream, sender)
        await Promise.all(plan.replace.map(([sender, track]) => sender.replaceTrack(track)))
        if (isClosed()) return 'closed'
        // Adds go last: a track swapped out of one stream may be re-published in another, and a
        // track can only have one sender per connection, so its old sender must release it first.
        for (const [stream, track] of plan.add) addSender(stream, track)
        senderSetDirty ||= plan.remove.length > 0 || plan.add.length > 0
      }
    },

    attachInitial() {
      for (const [stream, tracks] of getDesiredMedia()) {
        for (const track of tracks) addSender(stream, track)
      }
    },

    get needsRenegotiation() {
      return senderSetDirty || pendingStreamEnds.size > 0
    },

    streamTags() {
      let out: Record<string, string> | undefined
      for (const stream of senders.keys()) {
        const tag = getStreamTag(stream)
        if (tag !== undefined) {
          out ??= {}
          out[stream.id] = tag
        }
      }
      return out
    },

    offerSent() {
      const endedStreamIds = [...pendingStreamEnds]
      pendingStreamEnds.clear()
      senderSetDirty = false
      const resync = awaitingStreamEnd.size > 0
      awaitingStreamEnd.clear()
      return { endedStreamIds, resync }
    },

    clear() {
      senders.clear()
      announcedTags.clear()
      awaitingStreamEnd.clear()
      pendingStreamEnds.clear()
      senderSetDirty = false
    }
  }
}
