// Outgoing media of one PeerLink (see GLOSSARY.md, LocalSenders): which RTP senders carry which
// published tracks, how they converge to the desired snapshot Room publishes for this peer, which
// streams must be announced as ended, and the re-tag sequence (end, then re-add under the new tag).
// PeerLink owns the queue, readiness and SDP; this module owns sender state and its rules.
import { maxEndedStreamsPerOffer } from './limits.js'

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
   * changes made meanwhile are picked up. While `canAdd()` is false (link not ready yet; read on
   * every pass) only removals and same-kind swaps run, so nothing undesired keeps flowing;
   * additions wait.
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
   * A local description carrying the current sender set was created (initial offer/answer over
   * signaling, in-band answer): the streams it carries are now known to the peer.
   */
  descriptionSent(): void
  /**
   * An in-band offer carrying the current sender set is about to go out. Returns the stream ids
   * it announces as ended (never a stream it carries) and whether re-tagged streams the peer
   * never saw can be re-added now. Throws if more than `maxEndedStreamsPerOffer` ids are pending.
   */
  offerSent(): { readonly endedStreamIds: readonly string[]; readonly resync: boolean }
  /**
   * The answer to the last offer was applied: its ended streams are gone for the peer, and the
   * re-tagged streams they gated may be re-added (`resync`).
   */
  answerApplied(): { readonly resync: boolean }
  /** The last offer was rolled back (glare): its ended streams are announced again next time. */
  rolledBack(): void
  clear(): void
}

const maxSyncPasses = 8

/**
 * What one published stream should carry: its tag and its tracks by slot (index). A slot keeps
 * its RTP sender across track swaps, so per-sender state (and, later, video send parameters)
 * stays with the source it belongs to. Room replaces the object on every change.
 *
 * @internal
 */
export interface DesiredStream {
  readonly tag: string | undefined
  readonly tracks: readonly MediaStreamTrack[]
}

/** @internal Stream handle -> desired content. */
export type DesiredMedia = ReadonlyMap<MediaStream, DesiredStream>

type Desired = DesiredMedia

interface SenderPlan {
  /** Senders to detach (removeTrack). */
  readonly remove: Array<readonly [MediaStream, RTCRtpSender]>
  /** Final slot -> sender layout of every planned stream that keeps senders (kept + swapped). */
  readonly layout: Array<readonly [MediaStream, Map<number, RTCRtpSender>]>
  readonly replace: Array<readonly [RTCRtpSender, MediaStreamTrack]>
  readonly add: Array<readonly [MediaStream, number, MediaStreamTrack]>
  /** Streams to end now and re-add once the peer applied their end (tag changed). */
  readonly retag: MediaStream[]
}

const sameDesired = (a: Desired, b: Desired): boolean => {
  if (a.size !== b.size) return false
  for (const [stream, media] of a) if (b.get(stream) !== media) return false
  return true
}

/** @internal */
export function createLocalSenders(config: {
  readonly port: SenderPort
  readonly getDesiredMedia: () => Desired
}): LocalSenders {
  const { port, getDesiredMedia } = config
  /** Stream -> slot -> sender. */
  const senders = new Map<MediaStream, Map<number, RTCRtpSender>>()
  /** Tag each stream was announced with to this peer. */
  const announcedTags = new Map<MediaStream, string | undefined>()
  /** Re-tagged streams: ended, re-added only after the peer applied their end. */
  const awaitingStreamEnd = new Set<MediaStream>()
  /**
   * Stream ids a description sent to the peer carried. Over-marking (a stream attached after the
   * description was created) is harmless: ending an id the peer never saw is a no-op there.
   */
  const announced = new Set<string>()
  /** Announced stream ids whose last sender went away and whose end was not sent yet. */
  const pendingStreamEnds = new Set<string>()
  /** Stream ids ended by the offer awaiting its answer. */
  const inFlightEnds = new Set<string>()
  /** Senders were added/removed since the last offer (possibly before ready). */
  let senderSetDirty = false

  const addSender = (stream: MediaStream, slot: number, track: MediaStreamTrack, tag?: string) => {
    const sender = port.addTrack(track, stream)
    let slots = senders.get(stream)
    if (!slots) {
      slots = new Map()
      senders.set(stream, slots)
      announcedTags.set(stream, tag)
    }
    slots.set(slot, sender)
    pendingStreamEnds.delete(stream.id)
    inFlightEnds.delete(stream.id)
  }

  const markAttachedAnnounced = () => {
    for (const stream of senders.keys()) announced.add(stream.id)
  }

  const detach = (sender: RTCRtpSender) => {
    port.removeTrack(sender)
    if (sender.track !== null) {
      throw new Error('RTCPeerConnection.removeTrack() did not stop the sender')
    }
  }

  /** Install a stream's slot layout after its removals; an emptied stream ends for the peer. */
  const setLayout = (stream: MediaStream, layout: Map<number, RTCRtpSender>) => {
    if (layout.size > 0) {
      senders.set(stream, layout)
      return
    }
    if (!senders.has(stream)) return
    senders.delete(stream)
    announcedTags.delete(stream)
    // A stream the peer never saw needs no end (this also bounds the ended list).
    if (announced.has(stream.id)) pendingStreamEnds.add(stream.id)
  }

  // Diff between current senders and the desired snapshot (no side effects):
  // 1. a sender whose track is still published keeps it, under the slot the track now has (a
  //    re-added stream may list its tracks in another order);
  // 2. a slot whose track changed to one of the same kind is swapped in place on its own sender
  //    (what replaceStreamTrack() produces; no renegotiation), so two same-kind sources never
  //    trade senders;
  // 3. a remaining slot reuses any same-kind leftover sender; every other sender is removed and
  //    every still uncovered slot is added.
  // Concurrent swaps across streams may briefly put one track on two senders; that is allowed.
  const planSenders = (desired: Desired): SenderPlan => {
    const plan: SenderPlan = { remove: [], layout: [], replace: [], add: [], retag: [] }
    for (const [stream, slots] of senders) {
      if (desired.has(stream)) continue
      for (const sender of slots.values()) plan.remove.push([stream, sender])
      plan.layout.push([stream, new Map()])
    }
    for (const [stream, { tag, tracks }] of desired) {
      const slots = senders.get(stream)
      if (slots && slots.size > 0 && announcedTags.get(stream) !== tag) {
        // Re-tagged (removed and re-added with another tag): end the stream for the peer first,
        // then publish it again under the new tag once the peer applied that end.
        for (const sender of slots.values()) plan.remove.push([stream, sender])
        plan.layout.push([stream, new Map()])
        plan.retag.push(stream)
        continue
      }
      if (awaitingStreamEnd.has(stream)) continue
      const layout = new Map<number, RTCRtpSender>()
      const leftover = new Map<number, RTCRtpSender>()
      for (const [slot, sender] of slots ?? []) {
        const at = sender.track ? tracks.indexOf(sender.track) : -1
        if (at >= 0 && !layout.has(at)) layout.set(at, sender)
        else leftover.set(slot, sender)
      }
      const uncovered: number[] = []
      tracks.forEach((want, slot) => {
        if (layout.has(slot)) return
        const sender = leftover.get(slot)
        if (sender && sender.track?.kind === want.kind) {
          leftover.delete(slot)
          layout.set(slot, sender)
          plan.replace.push([sender, want])
        } else uncovered.push(slot)
      })
      // Then any same-kind leftover (its track is no longer published) is reused before adding a
      // sender, e.g. when a replace and a reorder were coalesced into one snapshot.
      for (const slot of uncovered) {
        const want = tracks[slot]!
        const spare = [...leftover].find(([, sender]) => sender.track?.kind === want.kind)
        if (spare) {
          leftover.delete(spare[0])
          layout.set(slot, spare[1])
          plan.replace.push([spare[1], want])
        } else plan.add.push([stream, slot, want])
      }
      for (const sender of leftover.values()) plan.remove.push([stream, sender])
      const changedLayout =
        !slots || slots.size !== layout.size || [...layout].some(([k, v]) => slots.get(k) !== v)
      if (slots && changedLayout) plan.layout.push([stream, layout])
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
        const empty =
          plan.remove.length === 0 &&
          plan.replace.length === 0 &&
          plan.add.length === 0 &&
          plan.layout.length === 0
        if (empty) return 'converged'
        if (pass >= maxSyncPasses) return 'not-converged'
        for (const stream of plan.retag) awaitingStreamEnd.add(stream)
        for (const [, sender] of plan.remove) detach(sender)
        for (const [stream, layout] of plan.layout) setLayout(stream, layout)
        await Promise.all(plan.replace.map(([sender, track]) => sender.replaceTrack(track)))
        if (isClosed()) return 'closed'
        // Adds go last: a track swapped out of one stream may be re-published in another, and a
        // track can only have one sender per connection, so its old sender must release it first.
        for (const [stream, slot, track] of plan.add) {
          addSender(stream, slot, track, desired.get(stream)?.tag)
        }
        senderSetDirty ||= plan.remove.length > 0 || plan.add.length > 0
      }
    },

    attachInitial() {
      for (const [stream, { tag, tracks }] of getDesiredMedia()) {
        tracks.forEach((track, slot) => addSender(stream, slot, track, tag))
      }
    },

    get needsRenegotiation() {
      return senderSetDirty || pendingStreamEnds.size > 0
    },

    streamTags() {
      let out: Record<string, string> | undefined
      for (const stream of senders.keys()) {
        // The tag the peer was told when this stream started (a changed tag means a re-tag).
        const tag = announcedTags.get(stream)
        if (tag !== undefined) {
          out ??= {}
          out[stream.id] = tag
        }
      }
      return out
    },

    descriptionSent() {
      markAttachedAnnounced()
    },

    offerSent() {
      const attached = new Set([...senders.keys()].map((stream) => stream.id))
      const endedStreamIds = [...pendingStreamEnds].filter((id) => !attached.has(id))
      if (endedStreamIds.length > maxEndedStreamsPerOffer) {
        throw new Error('Too many ended streams for one offer')
      }
      pendingStreamEnds.clear()
      for (const id of endedStreamIds) inFlightEnds.add(id)
      markAttachedAnnounced()
      senderSetDirty = false
      // A re-tagged stream the peer never saw has nothing to wait for.
      let resync = false
      for (const stream of awaitingStreamEnd) {
        if (announced.has(stream.id)) continue
        awaitingStreamEnd.delete(stream)
        resync = true
      }
      return { endedStreamIds, resync }
    },

    answerApplied() {
      let resync = false
      for (const stream of awaitingStreamEnd) {
        if (!inFlightEnds.has(stream.id)) continue
        awaitingStreamEnd.delete(stream)
        resync = true
      }
      for (const id of inFlightEnds) announced.delete(id)
      inFlightEnds.clear()
      return { resync }
    },

    rolledBack() {
      const attached = new Set([...senders.keys()].map((stream) => stream.id))
      for (const id of inFlightEnds) if (!attached.has(id)) pendingStreamEnds.add(id)
      inFlightEnds.clear()
      senderSetDirty = true
    },

    clear() {
      senders.clear()
      announcedTags.clear()
      awaitingStreamEnd.clear()
      announced.clear()
      pendingStreamEnds.clear()
      inFlightEnds.clear()
      senderSetDirty = false
    }
  }
}
