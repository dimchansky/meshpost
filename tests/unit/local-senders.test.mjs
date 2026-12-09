// LocalSenders through its interface, on a spec-like fake sender port (no SDP, no Room).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createLocalSenders } from '../../dist/local-senders.js'

let seq = 0
const track = (kind = 'audio') => ({ id: `t${++seq}`, kind })
const stream = (id) => ({ id })

/**
 * Spec-like port: one sender per track, removeTrack nulls the track; optional fault hooks.
 * `negotiate()` models an offer/answer round trip: a sender's negotiated `send` follows whether it
 * carries a track. While `inFlight` (an offer awaits its answer) detached senders are draining.
 */
function makePort(faults = {}) {
  const all = []
  const port = {
    all,
    inFlight: false,
    reused: 0,
    live: () => all.filter((s) => s.track !== null),
    negotiate() {
      for (const s of all) s.negotiatedSend = s.track !== null
    },
    senderState(s) {
      if (s.dead) return 'dead'
      return port.inFlight || s.negotiatedSend ? 'draining' : 'idle'
    },
    async reuseSender(s, t, st, previousStreamId) {
      assert.equal(port.senderState(s), 'idle', 'only idle senders are reused')
      assert.equal(s.track, null)
      assert.equal(s.stream.id, previousStreamId)
      if (faults.reuse?.(s)) return false
      await null
      s.track = t
      s.stream = st
      port.reused++
      return true
    },
    addTrack(t, st) {
      if (faults.addTrack?.(t)) throw new Error('addTrack failed')
      if (all.some((s) => s.track === t)) throw new Error('InvalidAccessError')
      const sender = {
        track: t,
        stream: st,
        negotiatedSend: false,
        async replaceTrack(next) {
          if (faults.replaceTrack?.(next)) throw new Error('replaceTrack failed')
          // Spec: a sender cannot switch to a track of another kind.
          if (next && this.track && next.kind !== this.track.kind) throw new TypeError('kind')
          this.track = next
        }
      }
      all.push(sender)
      return sender
    },
    removeTrack(sender) {
      if (faults.removeTrack === 'throw') throw new Error('removeTrack failed')
      if (faults.removeTrack === 'silent') return
      sender.track = null
    }
  }
  return port
}

function setup(faults) {
  const port = makePort(faults)
  const state = { desired: new Map() }
  const ls = createLocalSenders({ port, getDesiredMedia: () => state.desired })
  const converge = (canAdd = true) => ls.converge({ canAdd: () => canAdd, isClosed: () => false })
  // Snapshot identity changes on every publication change, like Room's.
  // Like Room: a frozen { tag, tracks } per stream, replaced on every change; the tag sticks
  // unless given.
  const publish = (st, tracks, tag = state.desired.get(st)?.tag) => {
    state.desired = new Map(state.desired).set(st, Object.freeze({ tag, tracks }))
  }
  const unpublish = (st) => {
    const next = new Map(state.desired)
    next.delete(st)
    state.desired = next
  }
  const sent = () => port.live().map((s) => `${s.stream.id}:${s.track.id}`)
  return { ls, port, state, converge, publish, unpublish, sent }
}

describe('LocalSenders', () => {
  it('adds, swaps same-kind tracks without renegotiation, and removes', async () => {
    const t = setup()
    const s1 = stream('s1')
    const a = track()
    t.publish(s1, [a])
    assert.equal(await t.converge(), 'converged')
    assert.deepEqual(t.sent(), [`s1:${a.id}`])
    assert.equal(t.ls.needsRenegotiation, true)
    t.ls.offerSent()
    assert.equal(t.ls.needsRenegotiation, false)
    const b = track()
    t.publish(s1, [b])
    await t.converge()
    assert.deepEqual(t.sent(), [`s1:${b.id}`])
    assert.equal(t.ls.needsRenegotiation, false, 'a swap needs no renegotiation')
    t.unpublish(s1)
    await t.converge()
    assert.deepEqual(t.sent(), [])
    assert.deepEqual(t.ls.offerSent().endedStreamIds, ['s1'])
    assert.deepEqual(t.ls.offerSent().endedStreamIds, [], 'stream-end is announced once')
  })

  it('never adds before the link is ready, but removes and swaps', async () => {
    const t = setup()
    const s1 = stream('s1')
    const a = track()
    t.publish(s1, [a])
    t.ls.attachInitial(Infinity)
    const b = track()
    t.publish(s1, [b])
    t.publish(stream('s2'), [track()])
    assert.equal(await t.converge(false), 'converged')
    assert.deepEqual(t.sent(), [`s1:${b.id}`], 'swap applied, new stream not added')
    t.unpublish(s1)
    await t.converge(false)
    assert.deepEqual(t.sent(), [])
    await t.converge(true)
    assert.equal(t.sent().length, 1)
  })

  it('re-tag: ends the stream, then re-adds it only once the peer applied that end', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()], 'voice')
    await t.converge()
    assert.deepEqual(t.ls.streamTags(), { s1: 'voice' })
    t.ls.offerSent()
    t.ls.answerApplied()
    t.publish(s1, t.state.desired.get(s1).tracks, 'screen')
    await t.converge()
    assert.deepEqual(t.sent(), [], 'ended under the old tag first')
    const { endedStreamIds, resync } = t.ls.offerSent()
    assert.deepEqual(endedStreamIds, ['s1'])
    assert.equal(resync, false, 'gated until the answer')
    await t.converge()
    assert.deepEqual(t.sent(), [], 'not re-added while the end is in flight')
    assert.equal(t.ls.answerApplied().resync, true)
    await t.converge()
    assert.equal(t.sent().length, 1)
    assert.deepEqual(t.ls.streamTags(), { s1: 'screen' })
  })

  it('re-tag of a stream the peer never saw is not gated and needs no end', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()], 'voice')
    await t.converge()
    t.publish(s1, t.state.desired.get(s1).tracks, 'screen')
    await t.converge()
    const { endedStreamIds, resync } = t.ls.offerSent()
    assert.deepEqual(endedStreamIds, [])
    assert.equal(resync, true)
    await t.converge()
    assert.deepEqual(t.ls.streamTags(), { s1: 'screen' })
  })

  it('announces an end only for streams a sent description carried', async () => {
    const t = setup()
    const s1 = stream('s1')
    const s2 = stream('s2')
    t.publish(s1, [track()])
    await t.converge()
    t.ls.descriptionSent()
    t.publish(s2, [track()])
    await t.converge()
    t.unpublish(s1)
    t.unpublish(s2)
    await t.converge()
    assert.deepEqual(t.ls.offerSent().endedStreamIds, ['s1'], 's2 was never announced')
  })

  it('glare rollback re-announces in-flight ends, except for streams attached again', async () => {
    const t = setup()
    const [s1, s2] = [stream('s1'), stream('s2')]
    const a = track()
    t.publish(s1, [a])
    t.publish(s2, [track()])
    await t.converge()
    t.ls.descriptionSent()
    t.unpublish(s1)
    t.unpublish(s2)
    await t.converge()
    assert.deepEqual(t.ls.offerSent().endedStreamIds.sort(), ['s1', 's2'])
    t.publish(s1, [a])
    await t.converge()
    t.ls.rolledBack()
    assert.equal(t.ls.needsRenegotiation, true)
    assert.deepEqual(t.ls.offerSent().endedStreamIds, ['s2'], 's1 is carried again, not ended')
  })

  it('never puts more than the per-offer bound of ends on one offer', async () => {
    const t = setup()
    const streams = Array.from({ length: 65 }, (_, i) => stream(`x${i}`))
    for (const st of streams) t.publish(st, [track()])
    await t.converge()
    t.ls.descriptionSent()
    for (const st of streams) t.unpublish(st)
    await t.converge()
    assert.throws(() => t.ls.offerSent(), /Too many ended streams/)
  })

  it('re-publishes a track moved between streams (old sender released first)', async () => {
    const t = setup()
    const s1 = stream('s1')
    const s2 = stream('s2')
    const a = track()
    t.publish(s1, [a])
    await t.converge()
    const c = track()
    t.publish(s1, [c])
    t.publish(s2, [a])
    assert.equal(await t.converge(), 'converged')
    assert.deepEqual(t.sent().sort(), [`s1:${c.id}`, `s2:${a.id}`].sort())
  })

  it('throws when the port silently keeps a removed track or rejects an operation', async () => {
    const silent = setup({ removeTrack: 'silent' })
    const s1 = stream('s1')
    silent.publish(s1, [track()])
    await silent.converge()
    silent.unpublish(s1)
    await assert.rejects(silent.converge(), /did not stop the sender/)

    const throwing = setup({ addTrack: () => true })
    throwing.publish(stream('s1'), [track()])
    await assert.rejects(throwing.converge(), /addTrack failed/)
  })

  it('gives up after a bounded number of passes on an unchanged snapshot', async () => {
    // replaceTrack resolves but never takes effect: the same swap is planned forever.
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()])
    await t.converge()
    let attempts = 0
    for (const sender of t.port.all) sender.replaceTrack = async () => void attempts++
    t.publish(s1, [track()])
    assert.equal(await t.converge(), 'not-converged')
    assert.ok(attempts <= 10, `gave up after ${attempts} attempts`)
  })

  it('stops when the link closes mid-run', async () => {
    const t = setup()
    t.publish(stream('s1'), [track()])
    assert.equal(await t.ls.converge({ canAdd: () => true, isClosed: () => true }), 'closed')
    assert.deepEqual(t.sent(), [])
  })

  it('clear() forgets senders, pending ends and dirtiness', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()])
    await t.converge()
    t.ls.clear()
    assert.equal(t.ls.needsRenegotiation, false)
    assert.equal(t.ls.streamTags(), undefined)
    assert.deepEqual(t.ls.offerSent(), { endedStreamIds: [], resync: false })
  })

  it('does not give up while the snapshot keeps changing (burst of publications)', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()])
    await t.converge()
    let swaps = 0
    for (const sender of t.port.all) {
      const orig = sender.replaceTrack.bind(sender)
      sender.replaceTrack = async (next) => {
        await orig(next)
        if (++swaps < 20) t.publish(s1, [track()]) // a new snapshot arrives during each swap
      }
    }
    t.publish(s1, [track()])
    assert.equal(await t.converge(), 'converged')
    assert.equal(swaps, 20)
  })

  it('stops after an in-flight swap when the link closes meanwhile', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()])
    await t.converge()
    let closed = false
    for (const sender of t.port.all) {
      const orig = sender.replaceTrack.bind(sender)
      sender.replaceTrack = async (next) => {
        await orig(next)
        closed = true
      }
    }
    t.publish(s1, [track()])
    t.publish(stream('s2'), [track()])
    assert.equal(await t.ls.converge({ canAdd: () => true, isClosed: () => closed }), 'closed')
    assert.equal(t.sent().length, 1, 'no additions after the link closed')
  })

  it('starts adding in the same run once the link becomes ready', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()])
    t.ls.attachInitial(Infinity)
    let ready = false
    for (const sender of t.port.all) {
      const orig = sender.replaceTrack.bind(sender)
      sender.replaceTrack = async (next) => {
        await orig(next)
        ready = true
      }
    }
    t.publish(s1, [track()])
    t.publish(stream('s2'), [track()])
    await t.ls.converge({ canAdd: () => ready, isClosed: () => false })
    assert.equal(t.sent().length, 2)
  })

  it('attachInitial adds every desired track; a failure leaves earlier ones attached', () => {
    const t = setup({ addTrack: (tr) => tr.kind === 'video' })
    t.publish(stream('s1'), [track()])
    t.publish(stream('s2'), [track('video')])
    assert.throws(() => t.ls.attachInitial(Infinity), /addTrack failed/)
    assert.equal(t.sent().length, 1)
  })

  it('attachInitial(budget) attaches whole streams in order, skipping those that do not fit', () => {
    const t = setup()
    const big = stream('big')
    const small = stream('small')
    const fits = stream('fits')
    t.publish(fits, [track('audio')]) // 1536
    t.publish(big, [track('video'), track('video')]) // 12288: over the remaining budget
    t.publish(small, [track('audio'), track('video')]) // 7680: still fits
    assert.equal(t.ls.attachInitial(10_000), true)
    assert.deepEqual(
      t.sent().map((s) => s.split(':')[0]),
      ['fits', 'small', 'small']
    )
    assert.equal(setup().ls.attachInitial(10_000), false, 'nothing desired: nothing attached')
    const tiny = setup()
    tiny.publish(stream('t'), [track('audio')])
    assert.equal(
      tiny.ls.attachInitial(1000),
      false,
      'a stream larger than the budget is never 0-RTT'
    )
    assert.equal(tiny.sent().length, 0)
  })

  it('re-adding a stream before the offer cancels its pending stream-end; swaps stay clean', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()])
    await t.converge()
    t.ls.offerSent()
    t.unpublish(s1)
    await t.converge()
    t.publish(s1, [track()])
    await t.converge()
    assert.deepEqual(t.ls.offerSent().endedStreamIds, [])
    t.publish(s1, [track()])
    await t.converge()
    assert.equal(t.ls.needsRenegotiation, false)
  })

  it('swaps a track in its own slot: two same-kind tracks never trade senders', async () => {
    const t = setup()
    const s1 = stream('s1')
    const camera = track('video')
    const screen = track('video')
    t.publish(s1, [camera, screen])
    await t.converge()
    const [cameraSender, screenSender] = t.port.all
    // Replace the screen source (slot 1): only the screen sender changes.
    const screen2 = track('video')
    t.publish(s1, [camera, screen2])
    await t.converge()
    assert.equal(cameraSender.track, camera)
    assert.equal(screenSender.track, screen2)
    assert.equal(t.ls.needsRenegotiation, true, 'from the initial adds only')
    t.ls.offerSent()
    // Replacing the camera (slot 0) leaves the screen sender alone, with no renegotiation.
    const camera2 = track('video')
    t.publish(s1, [camera2, screen2])
    await t.converge()
    assert.equal(cameraSender.track, camera2)
    assert.equal(screenSender.track, screen2)
    assert.equal(t.ls.needsRenegotiation, false)
  })

  it('a slot whose track kind changes gets a new sender; a dropped slot loses its sender', async () => {
    const t = setup()
    const s1 = stream('s1')
    const a = track('audio')
    const v = track('video')
    t.publish(s1, [a, v])
    await t.converge()
    const v2 = track('audio')
    t.publish(s1, [a, v2])
    await t.converge()
    assert.deepEqual(t.sent(), [`s1:${a.id}`, `s1:${v2.id}`])
    t.publish(s1, [a])
    await t.converge()
    assert.deepEqual(t.sent(), [`s1:${a.id}`])
  })

  it('announces the tag from the snapshot the stream started with', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()], 'camera')
    await t.converge()
    assert.deepEqual(t.ls.streamTags(), { s1: 'camera' })
    // Re-published under another tag but not converged yet: an answer sent now must still
    // describe what is on the wire, not announce the new tag ahead of the stream-end.
    t.publish(s1, t.state.desired.get(s1).tracks, 'screen')
    assert.deepEqual(t.ls.streamTags(), { s1: 'camera' })
  })

  it('keeps every sender when a re-added stream lists its tracks in another order', async () => {
    const t = setup()
    const s1 = stream('s1')
    const v1 = track('video')
    const v2 = track('video')
    t.publish(s1, [v1, v2])
    await t.converge()
    const [sender1, sender2] = t.port.all
    t.ls.offerSent()
    t.publish(s1, [v2, v1])
    await t.converge()
    assert.equal(sender1.track, v1)
    assert.equal(sender2.track, v2)
    assert.equal(t.ls.needsRenegotiation, false, 'a reorder changes nothing on the wire')
    // A track inserted in front: only the new one is added.
    const a = track('audio')
    t.publish(s1, [a, v2, v1])
    await t.converge()
    assert.equal(sender1.track, v1)
    assert.equal(sender2.track, v2)
    assert.equal(t.port.all.length, 3)
    assert.deepEqual(t.ls.offerSent().endedStreamIds, [])
    // A later same-kind swap uses the re-keyed slots: replacing v1 (now slot 2) keeps v2 alone.
    const v3 = track('video')
    t.publish(s1, [a, v2, v3])
    await t.converge()
    assert.equal(sender1.track, v3)
    assert.equal(sender2.track, v2)
  })

  it('reuses a detached sender once its removal is negotiated; waits while it drains', async () => {
    const t = setup()
    const s1 = stream('s1')
    const s2 = stream('s2')
    const a1 = track()
    const a2 = track()
    t.publish(s1, [a1])
    await t.converge()
    t.ls.offerSent()
    t.port.negotiate()
    t.ls.answerApplied()
    const [sender] = t.port.all
    // Unpublish s1 and publish s2 at once: s1's sender still sends (removal not negotiated).
    t.unpublish(s1)
    t.publish(s2, [a2])
    assert.equal(await t.converge(), 'converged')
    assert.equal(t.port.all.length, 1, 'no new m-section')
    assert.equal(sender.track, null, 'nothing carries s2 under s1')
    assert.equal(t.ls.hasDeferredAdds, true)
    assert.equal(t.ls.needsRenegotiation, true)
    t.ls.offerSent()
    t.port.inFlight = true
    // Another pass while the offer is in flight: still draining.
    assert.equal(await t.converge(), 'converged')
    assert.equal(sender.track, null)
    t.port.inFlight = false
    t.port.negotiate()
    assert.equal(t.ls.answerApplied().resync, true, 'the answer lets the deferred add run')
    assert.equal(await t.converge(), 'converged')
    assert.equal(sender.track, a2)
    assert.equal(sender.stream, s2)
    assert.equal(t.port.all.length, 1)
    assert.equal(t.port.reused, 1)
    assert.equal(t.ls.hasDeferredAdds, false)
    assert.equal(t.ls.needsRenegotiation, true, 'the reuse turns send back on')
  })

  it('defers only as many additions as there are draining senders of that kind', async () => {
    const t = setup()
    const s1 = stream('s1')
    const s2 = stream('s2')
    const old = track('video')
    t.publish(s1, [old])
    await t.converge()
    t.ls.offerSent()
    t.port.negotiate()
    t.ls.answerApplied()
    t.unpublish(s1)
    const v1 = track('video')
    const v2 = track('video')
    const a = track('audio')
    t.publish(s2, [v1, v2, a])
    await t.converge()
    // One video waits for the draining video sender; the other video and the audio are added.
    assert.equal(t.port.all.length, 3)
    assert.deepEqual(
      t.port.live().map((x) => x.track),
      [v2, a]
    )
    assert.equal(t.ls.hasDeferredAdds, true)
  })

  it('prefers a sender that last carried the same stream; prunes dead ones', async () => {
    const t = setup()
    const s1 = stream('s1')
    const s2 = stream('s2')
    t.publish(s1, [track()])
    t.publish(s2, [track()])
    await t.converge()
    const [sender1, sender2] = t.port.all
    t.unpublish(s1)
    t.unpublish(s2)
    await t.converge()
    t.port.negotiate()
    const again = track()
    t.publish(s2, [again])
    await t.converge()
    assert.equal(sender2.track, again, 'same stream id: no msid change')
    assert.equal(sender1.track, null)
    t.unpublish(s2)
    await t.converge()
    t.port.negotiate()
    sender2.dead = true
    const other = track()
    t.publish(s1, [other])
    await t.converge()
    assert.equal(sender1.track, other, 'the live idle sender is used')
    assert.equal(t.port.all.length, 2)
  })

  it('falls back to addTrack when a sender cannot be reused', async () => {
    const t = setup({ reuse: () => true })
    const s1 = stream('s1')
    const s2 = stream('s2')
    t.publish(s1, [track()])
    await t.converge()
    t.unpublish(s1)
    await t.converge()
    const fresh = track()
    t.publish(s2, [fresh])
    assert.equal(await t.converge(), 'converged')
    assert.equal(t.port.all.length, 2)
    assert.equal(t.port.all[1].track, fresh)
    assert.equal(t.port.all[0].track, null)
  })
})
