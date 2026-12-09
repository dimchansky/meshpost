// Outgoing media of one PeerLink (see GLOSSARY.md, LocalSenders): which RTP senders carry which
// published tracks, how they converge to the desired snapshot Room publishes for this peer, which
// streams must be announced as ended, and the re-tag sequence (end, then re-add under the new tag).
// PeerLink owns the queue, readiness and SDP; this module owns sender state and its rules.
import { estimatedMediaSectionChars, maxEndedStreamsPerOffer } from './limits.js'

/**
 * @internal State of a detached sender kept for reuse:
 * - `idle`: negotiated without `send` and no offer in flight, so reusing it sends nothing until the
 *   next negotiation, and the peer sees a fresh remote track (recvonly -> sendrecv);
 * - `draining`: its removal is not negotiated yet (it may still send under the old stream);
 * - `dead`: its transceiver is stopped or gone.
 */
export type IdleSenderState = 'idle' | 'draining' | 'dead'

/** @internal The part of RTCPeerConnection that sender convergence uses. */
export interface SenderPort {
  addTrack(track: MediaStreamTrack, stream: MediaStream): RTCRtpSender
  removeTrack(sender: RTCRtpSender): void
  senderState(sender: RTCRtpSender): IdleSenderState
  /**
   * Put `track` of `stream` on an idle sender that last carried stream `previousStreamId` and
   * turn its `send` direction back on. Resolves false if the sender cannot be reused (dead, or the
   * stream id changes and the engine lacks `setStreams`); the sender then carries no track.
   * Rejects if the peer connection refuses (the link must then be dropped).
   */
  reuseSender(
    sender: RTCRtpSender,
    track: MediaStreamTrack,
    stream: MediaStream,
    previousStreamId: string
  ): Promise<boolean>
}

const hasSend = (direction: string | null | undefined): boolean =>
  direction === 'sendrecv' || direction === 'sendonly'
const hasRecv = (direction: string | null | undefined): boolean =>
  direction === 'sendrecv' || direction === 'recvonly'

/** @internal The `SenderPort` of a real `RTCPeerConnection`. */
export function peerConnectionSenderPort(pc: RTCPeerConnection): SenderPort {
  const transceiverOf = (sender: RTCRtpSender) =>
    pc.getTransceivers().find((t) => t.sender === sender)
  const isDead = (t: RTCRtpTransceiver | undefined): boolean =>
    !t ||
    (t as { stopped?: boolean }).stopped === true ||
    t.currentDirection === 'stopped' ||
    t.direction === 'stopped'
  const release = async (sender: RTCRtpSender): Promise<false> => {
    try {
      await sender.replaceTrack(null)
    } catch {
      // Checked below.
    }
    if (sender.track !== null && !isDead(transceiverOf(sender))) {
      throw new Error('Could not release a sender that failed to be reused')
    }
    return false
  }
  return {
    addTrack: (track, stream) => pc.addTrack(track, stream),
    removeTrack: (sender) => pc.removeTrack(sender),
    senderState(sender) {
      const t = transceiverOf(sender)
      if (isDead(t)) return 'dead'
      // An offer in flight may still carry `send` for it; its answer would turn sending back on.
      if (pc.signalingState !== 'stable') return 'draining'
      return hasSend(t!.currentDirection) ? 'draining' : 'idle'
    },
    async reuseSender(sender, track, stream, previousStreamId) {
      if (isDead(transceiverOf(sender))) return false
      // Always set the msid when the engine can, so a failed reuse never leaves it stale.
      if (typeof sender.setStreams === 'function') sender.setStreams(stream)
      else if (stream.id !== previousStreamId) return false
      try {
        await sender.replaceTrack(track)
      } catch (err) {
        if (isDead(transceiverOf(sender))) return release(sender)
        throw err
      }
      const t = transceiverOf(sender)
      try {
        if (isDead(t)) return await release(sender)
        t!.direction = hasRecv(t!.direction) ? 'sendrecv' : 'sendonly'
        return true
      } catch {
        return release(sender)
      }
    }
  }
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
  /**
   * 0-RTT (open rooms, initial offerer): attach desired media before the first offer, whole streams
   * in publication order while their estimated SDP fits `budgetChars` (a stream that does not fit is
   * skipped; the post-ready converge attaches it). Returns whether anything was attached.
   */
  attachInitial(budgetChars: number): boolean
  /** Senders were added/removed or streams ended since the last offer. */
  readonly needsRenegotiation: boolean
  /**
   * Some additions wait for a removed sender of their kind to finish draining (its removal to be
   * negotiated), so they can reuse its m-section; converge again after the next answer.
   */
  readonly hasDeferredAdds: boolean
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

/** A detached sender kept for reuse, so a link's m-sections stay bounded by peak usage. */
interface IdleSender {
  readonly kind: string
  /** The stream id its msid last carried. */
  readonly streamId: string
}

type AddStep = readonly [
  stream: MediaStream,
  slot: number,
  track: MediaStreamTrack,
  reuse: readonly [RTCRtpSender, IdleSender] | null
]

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
  /** Detached senders by insertion order; reused before a new m-section is created. */
  const idle = new Map<RTCRtpSender, IdleSender>()
  let deferredAdds = false

  const addSender = (stream: MediaStream, slot: number, track: MediaStreamTrack, tag?: string) => {
    const sender = port.addTrack(track, stream)
    // addTrack() may itself take over a transceiver that never sent (e.g. ours, detached before it
    // was ever negotiated): it is no longer idle.
    idle.delete(sender)
    attach(stream, slot, sender, tag)
  }

  const attach = (stream: MediaStream, slot: number, sender: RTCRtpSender, tag?: string) => {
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

  const detach = (stream: MediaStream, sender: RTCRtpSender) => {
    const kind = sender.track?.kind
    port.removeTrack(sender)
    if (sender.track !== null) {
      throw new Error('RTCPeerConnection.removeTrack() did not stop the sender')
    }
    if (kind) idle.set(sender, { kind, streamId: stream.id })
  }

  /**
   * Decide for each pending addition (in order): reuse an idle sender of its kind (preferring one
   * that last carried the same stream, which needs no msid change), wait for a draining one, or
   * create a new sender. Senders this plan removes count as detached. Returns the steps to run
   * now; deferred additions are left out.
   */
  const assignAdds = (plan: SenderPlan): AddStep[] => {
    const candidates: Array<[RTCRtpSender, IdleSender, IdleSenderState]> = []
    for (const [sender, info] of idle) {
      const state = port.senderState(sender)
      if (state === 'dead') idle.delete(sender)
      else candidates.push([sender, info, state])
    }
    for (const [stream, sender] of plan.remove) {
      const kind = sender.track?.kind
      const state = port.senderState(sender)
      if (kind && state !== 'dead') candidates.push([sender, { kind, streamId: stream.id }, state])
    }
    const claimed = new Set<RTCRtpSender>()
    const pick = (kind: string, state: IdleSenderState, streamId?: string) =>
      candidates.find(
        ([sender, info, s]) =>
          s === state &&
          info.kind === kind &&
          !claimed.has(sender) &&
          (streamId === undefined || info.streamId === streamId)
      )
    const steps: AddStep[] = []
    deferredAdds = false
    for (const [stream, slot, track] of plan.add) {
      const reuse = pick(track.kind, 'idle', stream.id) ?? pick(track.kind, 'idle')
      if (reuse) {
        claimed.add(reuse[0])
        steps.push([stream, slot, track, [reuse[0], reuse[1]]])
        continue
      }
      const draining = pick(track.kind, 'draining')
      if (draining) {
        claimed.add(draining[0])
        deferredAdds = true
        continue
      }
      steps.push([stream, slot, track, null])
    }
    return steps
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
        const adds = assignAdds(plan)
        const empty =
          plan.remove.length === 0 &&
          plan.replace.length === 0 &&
          adds.length === 0 &&
          plan.layout.length === 0
        if (empty) return 'converged'
        if (pass >= maxSyncPasses) return 'not-converged'
        for (const stream of plan.retag) awaitingStreamEnd.add(stream)
        for (const [stream, sender] of plan.remove) detach(stream, sender)
        for (const [stream, layout] of plan.layout) setLayout(stream, layout)
        senderSetDirty ||= plan.remove.length > 0
        await Promise.all(plan.replace.map(([sender, track]) => sender.replaceTrack(track)))
        if (isClosed()) return 'closed'
        // Adds go last: a track swapped out of one stream may be re-published in another, and a
        // track can only have one sender per connection, so its old sender must release it first.
        for (const [stream, slot, track, reuse] of adds) {
          // A reuse awaits; never attach a track that was unpublished meanwhile (re-plan instead).
          if (!sameDesired(desired, getDesiredMedia())) break
          const tag = desired.get(stream)?.tag
          senderSetDirty = true
          if (reuse) {
            const [sender, info] = reuse
            idle.delete(sender)
            const reused = await port.reuseSender(sender, track, stream, info.streamId)
            if (isClosed()) return 'closed'
            if (reused) {
              attach(stream, slot, sender, tag)
              continue
            }
            // Not reusable for this stream; keep it for a later same-stream reuse unless dead.
            if (port.senderState(sender) !== 'dead') idle.set(sender, info)
          }
          addSender(stream, slot, track, tag)
        }
      }
    },

    attachInitial(budgetChars) {
      let remaining = budgetChars
      let attached = false
      for (const [stream, { tag, tracks }] of getDesiredMedia()) {
        const cost = tracks.reduce(
          (sum, t) =>
            sum +
            (t.kind === 'audio'
              ? estimatedMediaSectionChars.audio
              : estimatedMediaSectionChars.video),
          0
        )
        if (cost > remaining) continue
        remaining -= cost
        tracks.forEach((track, slot) => addSender(stream, slot, track, tag))
        attached = true
      }
      return attached
    },

    get needsRenegotiation() {
      return senderSetDirty || pendingStreamEnds.size > 0
    },

    get hasDeferredAdds() {
      return deferredAdds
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
      // Draining senders may be idle now.
      return { resync: resync || deferredAdds }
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
      idle.clear()
      deferredAdds = false
      senderSetDirty = false
    }
  }
}
