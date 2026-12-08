// LocalSenders through its interface, on a spec-like fake sender port (no SDP, no Room).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createLocalSenders } from '../../dist/local-senders.js'

let seq = 0
const track = (kind = 'audio') => ({ id: `t${++seq}`, kind })
const stream = (id) => ({ id })

/** Spec-like port: one sender per track, removeTrack nulls the track; optional fault hooks. */
function makePort(faults = {}) {
  const all = []
  return {
    all,
    live: () => all.filter((s) => s.track !== null),
    addTrack(t, st) {
      if (faults.addTrack?.(t)) throw new Error('addTrack failed')
      if (all.some((s) => s.track === t)) throw new Error('InvalidAccessError')
      const sender = {
        track: t,
        stream: st,
        async replaceTrack(next) {
          if (faults.replaceTrack?.(next)) throw new Error('replaceTrack failed')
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
}

function setup(faults) {
  const port = makePort(faults)
  const state = { desired: new Map(), tags: new Map() }
  const ls = createLocalSenders({
    port,
    getDesiredMedia: () => state.desired,
    getStreamTag: (st) => state.tags.get(st)
  })
  const converge = (canAdd = true) => ls.converge({ canAdd: () => canAdd, isClosed: () => false })
  // Snapshot identity changes on every publication change, like Room's.
  const publish = (st, tracks, tag) => {
    state.desired = new Map(state.desired).set(st, tracks)
    if (tag !== undefined) state.tags.set(st, tag)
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
    t.ls.attachInitial()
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

  it('re-tag: ends the stream, then re-adds it only after the stream-end went out', async () => {
    const t = setup()
    const s1 = stream('s1')
    t.publish(s1, [track()], 'voice')
    await t.converge()
    assert.deepEqual(t.ls.streamTags(), { s1: 'voice' })
    t.ls.offerSent()
    t.state.tags.set(s1, 'screen')
    await t.converge()
    assert.deepEqual(t.sent(), [], 'ended under the old tag first')
    const { endedStreamIds, resync } = t.ls.offerSent()
    assert.deepEqual(endedStreamIds, ['s1'])
    assert.equal(resync, true)
    await t.converge()
    assert.equal(t.sent().length, 1)
    assert.deepEqual(t.ls.streamTags(), { s1: 'screen' })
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
    t.ls.attachInitial()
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
    assert.throws(() => t.ls.attachInitial(), /addTrack failed/)
    assert.equal(t.sent().length, 1)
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
})
