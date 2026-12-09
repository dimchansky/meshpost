// Sender transceiver lifecycle of a real Room over the fake hub: a detached sender is reused
// once its removal is negotiated, so publish/unpublish cycles never grow the m-section count,
// a reused sender never sends a new track under the old stream, and the fallbacks (dead
// transceiver, no setStreams) still converge.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { getRoomRemoteStreams } from '../../dist/room.js'
import { countMediaSections, makeFakeStream, waitFor } from './helpers/fake-webrtc.mjs'
import { pair, events } from './helpers/room-pair.mjs'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A's latest peer connection and its audio/video m-section counts. */
const sectionsOf = (pc) => countMediaSections(pc.localDescription?.sdp ?? '')

/** B's live remote streams by id (stream objects, for track sources). */
function remoteStreamsOf(room) {
  const live = new Map()
  room.onPeerStream((_, s) => live.set(s.id, s))
  room.onPeerStreamEnd((_, s) => {
    if (live.get(s.id) === s) live.delete(s.id)
  })
  return live
}

const sourcesOf = (stream) => stream.getTracks().map((t) => t._source)

/**
 * Record every replaceTrack() call on A's senders with the signaling state and the negotiated
 * direction at that moment; `hold(track)` makes replaceTrack(track) wait for `release()`.
 */
function spyReplaceTrack(pc) {
  const calls = []
  const proto = Object.getPrototypeOf(pc.getSenders()[0])
  const original = proto.replaceTrack
  let held = null
  proto.replaceTrack = function (track) {
    const t = pc.getTransceivers().find((x) => x.sender === this)
    calls.push({
      track,
      sender: this,
      signalingState: pc.signalingState,
      currentDirection: t?.currentDirection ?? null
    })
    if (held && track === held.track) {
      const gate = held
      return new Promise((resolve) => gate.waiters.push(resolve)).then(() =>
        original.call(this, track)
      )
    }
    return original.call(this, track)
  }
  return {
    calls,
    hold(track) {
      held = { track, waiters: [] }
    },
    release() {
      const gate = held
      held = null
      for (const resolve of gate?.waiters ?? []) resolve()
    },
    restore() {
      proto.replaceTrack = original
    }
  }
}

const settled = (p) =>
  waitFor(() => {
    const a = p.pcs.A.at(-1)
    const b = p.pcs.B.at(-1)
    return a.signalingState === 'stable' && b.signalingState === 'stable'
  }, 5000)

describe('transceivers: publish/unpublish cycles reuse m-sections', () => {
  it('20 video publish/unpublish cycles keep one video m-section and never reconnect', async () => {
    const p = await pair('tx-cycles-video')
    const live = remoteStreamsOf(p.B)
    const pc0 = p.pcs.A.at(-1)
    try {
      for (let i = 0; i < 20; i++) {
        const s = makeFakeStream(`cam-${i}`, 'video')
        p.A.addStream(s)
        await waitFor(() => live.has(s.id), 5000)
        assert.deepEqual(sourcesOf(live.get(s.id)), s.getTracks())
        p.A.removeStream(s)
        await waitFor(() => !live.has(s.id), 5000)
        await settled(p)
      }
      const pcA = p.pcs.A.at(-1)
      assert.equal(p.pcs.A.at(-1), pc0, 'never reconnected')
      assert.ok(sectionsOf(pcA).video <= 1, `video sections: ${sectionsOf(pcA).video}`)
      assert.deepEqual(
        p.log.filter((e) => e.ev === 'error' || e.ev === 'leave'),
        []
      )
    } finally {
      p.close()
    }
  })

  it('50 rapid mic toggles (no waiting) converge with at most two audio m-sections', async () => {
    const p = await pair('tx-cycles-mic')
    const live = remoteStreamsOf(p.B)
    const pc0 = p.pcs.A.at(-1)
    try {
      let last = null
      for (let i = 0; i < 50; i++) {
        if (last) p.A.removeStream(last)
        last = makeFakeStream(`mic-${i}`, 'audio')
        p.A.addStream(last, { tag: 'voice' })
        if (i % 3 === 0) await tick()
      }
      await waitFor(() => live.size === 1 && live.has(last.id), 5000)
      assert.deepEqual(sourcesOf(live.get(last.id)), last.getTracks())
      await settled(p)
      const pcA = p.pcs.A.at(-1)
      assert.equal(p.pcs.A.at(-1), pc0, 'never reconnected')
      assert.ok(sectionsOf(pcA).audio <= 2, `audio sections: ${sectionsOf(pcA).audio}`)
      assert.deepEqual(
        p.log.filter((e) => e.ev === 'error' || e.ev === 'leave'),
        []
      )
    } finally {
      p.close()
    }
  })

  it('both kinds at their peaks one after the other stay within 16 + 16 sections', async () => {
    const p = await pair('tx-peaks')
    const pc0 = p.pcs.A.at(-1)
    try {
      for (const kind of ['audio', 'video', 'audio', 'video']) {
        const streams = Array.from({ length: 16 }, (_, i) =>
          makeFakeStream(`${kind}-${i}-${Math.random()}`, kind)
        )
        for (const s of streams) p.A.addStream(s)
        await waitFor(() => getRoomRemoteStreams(p.B).length === 16, 5000)
        for (const s of streams) p.A.removeStream(s)
        await waitFor(() => getRoomRemoteStreams(p.B).length === 0, 5000)
        await settled(p)
      }
      const { audio, video } = sectionsOf(p.pcs.A.at(-1))
      assert.ok(audio <= 16 && video <= 16, `sections: ${audio} audio, ${video} video`)
      assert.equal(p.pcs.A.at(-1), pc0, 'never reconnected')
      assert.deepEqual(events(p.log, 'A', 'error'), [])
    } finally {
      p.close()
    }
  })

  it('more than 8 reuses in one pass converge (no not-converged)', async () => {
    const p = await pair('tx-many-reuses')
    try {
      const first = Array.from({ length: 12 }, (_, i) => makeFakeStream(`a-${i}`, 'audio'))
      for (const s of first) p.A.addStream(s)
      await waitFor(() => getRoomRemoteStreams(p.B).length === 12, 5000)
      for (const s of first) p.A.removeStream(s)
      await waitFor(() => getRoomRemoteStreams(p.B).length === 0, 5000)
      await settled(p)
      const second = Array.from({ length: 12 }, (_, i) => makeFakeStream(`b-${i}`, 'audio'))
      for (const s of second) p.A.addStream(s)
      await waitFor(() => getRoomRemoteStreams(p.B).length === 12, 5000)
      await settled(p)
      assert.equal(sectionsOf(p.pcs.A.at(-1)).audio, 12)
      assert.deepEqual(events(p.log, 'A', 'error'), [])
    } finally {
      p.close()
    }
  })
})

describe('transceivers: a reused sender never sends under the old stream', () => {
  it('unpublish X and publish Y in one snapshot: Y waits for X to drain, then reuses its m-section', async () => {
    const p = await pair('tx-swap-snapshot')
    const live = remoteStreamsOf(p.B)
    const x = makeFakeStream('swap-x', 'video')
    const y = makeFakeStream('swap-y', 'video')
    try {
      p.A.addStream(x)
      await waitFor(() => live.has(x.id), 5000)
      await settled(p)
      const pcA = p.pcs.A.at(-1)
      const spy = spyReplaceTrack(pcA)
      try {
        const order = []
        p.B.onPeerStream((_, s) => order.push(`start:${s.id}`))
        p.B.onPeerStreamEnd((_, s) => order.push(`end:${s.id}`))
        p.A.removeStream(x)
        p.A.addStream(y)
        await waitFor(() => live.has(y.id) && !live.has(x.id), 5000)
        await settled(p)
        assert.deepEqual(order, [`end:${x.id}`, `start:${y.id}`])
        assert.deepEqual(sourcesOf(live.get(y.id)), y.getTracks())
        assert.equal(sectionsOf(pcA).video, 1, 'Y reused X m-section')
        const reuse = spy.calls.filter((c) => c.track === y.getTracks()[0])
        assert.equal(reuse.length, 1)
        assert.equal(reuse[0].signalingState, 'stable')
        assert.ok(!/send/.test(reuse[0].currentDirection ?? ''), 'reused only once X stopped')
      } finally {
        spy.restore()
      }
    } finally {
      p.close()
    }
  })

  it('a removal whose offer is still in flight is not reused before its answer', async () => {
    const p = await pair('tx-inflight', {
      // Slow the in-band answer so the next pass runs in have-local-offer.
      hubOpts: {
        delayMs: (label, payload) =>
          typeof payload === 'string' && payload.includes('"kind":"answer"') ? 150 : 0
      }
    })
    const live = remoteStreamsOf(p.B)
    const x = makeFakeStream('fly-x', 'audio')
    const y = makeFakeStream('fly-y', 'audio')
    try {
      p.A.addStream(x)
      const pcA = p.pcs.A.at(-1)
      await waitFor(() => pcA.signalingState === 'have-local-offer', 5000)
      p.A.removeStream(x)
      await tick()
      const spy = spyReplaceTrack(pcA)
      try {
        p.A.addStream(y)
        await waitFor(() => live.has(y.id) && !live.has(x.id), 5000)
        await settled(p)
        assert.deepEqual(sourcesOf(live.get(y.id)), y.getTracks())
        for (const c of spy.calls.filter((c) => c.track === y.getTracks()[0])) {
          assert.equal(c.signalingState, 'stable')
          assert.ok(!/send/.test(c.currentDirection ?? ''))
        }
        assert.ok(sectionsOf(pcA).audio <= 2)
        assert.deepEqual(events(p.log, 'A', 'error'), [])
      } finally {
        spy.restore()
      }
    } finally {
      p.close()
    }
  })

  it('a stream unpublished while its reuse awaits replaceTrack is never offered', async () => {
    const p = await pair('tx-reuse-race')
    const live = remoteStreamsOf(p.B)
    const seenByB = []
    p.B.onPeerStream((_, s) => seenByB.push(s.id))
    const x = makeFakeStream('race-x', 'audio')
    const y = makeFakeStream('race-y', 'audio')
    const z = makeFakeStream('race-z', 'audio')
    try {
      p.A.addStream(x)
      await waitFor(() => live.has(x.id), 5000)
      p.A.removeStream(x)
      await waitFor(() => !live.has(x.id), 5000)
      await settled(p)
      const pcA = p.pcs.A.at(-1)
      const spy = spyReplaceTrack(pcA)
      try {
        spy.hold(y.getTracks()[0])
        p.A.addStream(y)
        await waitFor(() => spy.calls.some((c) => c.track === y.getTracks()[0]), 5000)
        p.A.removeStream(y)
        p.A.addStream(z)
        spy.release()
        await waitFor(() => live.has(z.id), 5000)
        await settled(p)
        assert.ok(!seenByB.includes(y.id), 'Y never reached the peer')
        assert.ok(!pcA.getSenders().some((s) => s.track === y.getTracks()[0]))
        assert.ok(!pcA.localDescription.sdp.includes(`msid:${y.id} `))
        assert.deepEqual(sourcesOf(live.get(z.id)), z.getTracks())
        assert.deepEqual(events(p.log, 'A', 'error'), [])
      } finally {
        spy.restore()
      }
    } finally {
      p.close()
    }
  })
})

describe('transceivers: fallbacks', () => {
  async function drained(p, kind) {
    const live = remoteStreamsOf(p.B)
    const x = makeFakeStream(`drain-${kind}`, kind)
    p.A.addStream(x)
    await waitFor(() => live.has(x.id), 5000)
    const pcA = p.pcs.A.at(-1)
    const sender = pcA.getSenders().find((s) => s.track === x.getTracks()[0])
    p.A.removeStream(x)
    await waitFor(() => !live.has(x.id), 5000)
    await settled(p)
    return { live, pcA, sender, x }
  }

  it('a stopped transceiver is not reused: a new sender is added, no media-error', async () => {
    const p = await pair('tx-dead')
    try {
      const { live, pcA, sender } = await drained(p, 'audio')
      pcA._stopTransceiverOf(sender)
      const y = makeFakeStream('dead-y', 'audio')
      p.A.addStream(y)
      await waitFor(() => live.has(y.id), 5000)
      assert.deepEqual(sourcesOf(live.get(y.id)), y.getTracks())
      assert.deepEqual(events(p.log, 'A', 'error'), [])
    } finally {
      p.close()
    }
  })

  it('a transceiver stopped right after replaceTrack: released, then a new sender is added', async () => {
    const p = await pair('tx-dead-late')
    try {
      const { live, pcA, sender } = await drained(p, 'audio')
      const y = makeFakeStream('late-y', 'audio')
      const proto = Object.getPrototypeOf(sender)
      const original = proto.replaceTrack
      proto.replaceTrack = async function (track) {
        await original.call(this, track)
        if (this === sender && track === y.getTracks()[0]) pcA._stopTransceiverOf(sender)
      }
      try {
        p.A.addStream(y)
        await waitFor(() => live.has(y.id), 5000)
      } finally {
        proto.replaceTrack = original
      }
      assert.deepEqual(sourcesOf(live.get(y.id)), y.getTracks())
      const carriers = pcA.getSenders().filter((s) => s.track === y.getTracks()[0])
      assert.equal(carriers.length, 1)
      assert.notEqual(carriers[0], sender)
      assert.deepEqual(events(p.log, 'A', 'error'), [])
    } finally {
      p.close()
    }
  })

  it('without setStreams: the same stream reuses its sender, another stream adds one', async () => {
    const p = await pair('tx-no-setstreams', { hubOpts: { noSetStreams: true } })
    try {
      const { live, pcA, x } = await drained(p, 'audio')
      p.A.addStream(x)
      await waitFor(() => live.has(x.id), 5000)
      await settled(p)
      assert.equal(sectionsOf(pcA).audio, 1, 'same stream id: reused')
      const y = makeFakeStream('nss-y', 'audio')
      p.A.removeStream(x)
      await waitFor(() => !live.has(x.id), 5000)
      await settled(p)
      p.A.addStream(y)
      await waitFor(() => live.has(y.id), 5000)
      await settled(p)
      assert.deepEqual(sourcesOf(live.get(y.id)), y.getTracks())
      assert.equal(sectionsOf(pcA).audio, 2, 'another stream id: a new m-section')
      assert.deepEqual(events(p.log, 'A', 'error'), [])
    } finally {
      p.close()
    }
  })
})

describe('transceivers: glare', () => {
  it('both sides swap streams at once: converges without ghosts or errors', async () => {
    const p = await pair('tx-glare')
    const liveA = remoteStreamsOf(p.A)
    const liveB = remoteStreamsOf(p.B)
    try {
      const a1 = makeFakeStream('ga1', 'audio')
      const b1 = makeFakeStream('gb1', 'audio')
      p.A.addStream(a1)
      p.B.addStream(b1)
      await waitFor(() => liveB.has(a1.id) && liveA.has(b1.id), 5000)
      await settled(p)
      const rollbacks = () => p.pcs.A.at(-1).rollbacks + p.pcs.B.at(-1).rollbacks
      const before = rollbacks()
      for (let round = 2; round <= 4; round++) {
        const a = makeFakeStream(`ga${round}`, 'audio')
        const b = makeFakeStream(`gb${round}`, 'audio')
        p.A.removeStream(round === 2 ? a1 : p._lastA)
        p.B.removeStream(round === 2 ? b1 : p._lastB)
        p.A.addStream(a)
        p.B.addStream(b)
        p._lastA = a
        p._lastB = b
        await waitFor(
          () => liveB.size === 1 && liveB.has(a.id) && liveA.size === 1 && liveA.has(b.id),
          5000
        )
        await settled(p)
        assert.deepEqual(sourcesOf(liveB.get(a.id)), a.getTracks())
        assert.deepEqual(sourcesOf(liveA.get(b.id)), b.getTracks())
      }
      assert.ok(rollbacks() > before, 'the offers collided')
      assert.deepEqual(
        p.log.filter((e) => e.ev === 'error' || e.ev === 'leave'),
        []
      )
    } finally {
      p.close()
    }
  })
})
