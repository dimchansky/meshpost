// A published track the user agent ends ("Stop sharing", an unplugged camera, a revoked
// permission) leaves its publication, so peers never keep a frozen tile: its slot is dropped, or
// the stream is unpublished with its last track. Only a real 'ended' event counts.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { getRoomRemoteStreams } from '../../dist/room.js'
import { FakeMediaStream, makeFakeTrack, waitFor } from './helpers/fake-webrtc.mjs'
import { pair, events } from './helpers/room-pair.mjs'

let seq = 0
const track = (kind = 'audio') => makeFakeTrack(`ended-${kind}-${++seq}`, kind)
const streamOf = (...tracks) => new FakeMediaStream(`ended-s-${++seq}`, tracks)
const microtasks = () => new Promise((resolve) => setTimeout(resolve, 0))

/** B's live remote streams by id. */
function remoteStreamsOf(room) {
  const live = new Map()
  room.onPeerStream((_, s) => live.set(s.id, s))
  room.onPeerStreamEnd((_, s) => {
    if (live.get(s.id) === s) live.delete(s.id)
  })
  return live
}
const sourcesOf = (stream) => stream.getTracks().map((t) => t._source)

describe('ended tracks: Room unpublishes them', () => {
  it('a screen share whose track ends is unpublished for every peer, and late joiners never get it', async () => {
    const p = await pair('ended-screen')
    const live = remoteStreamsOf(p.B)
    try {
      const screen = track('video')
      const s = streamOf(screen)
      p.A.addStream(s, { tag: 'screen' })
      await waitFor(() => live.has(s.id), 5000)
      screen._end()
      await waitFor(() => !live.has(s.id), 5000)
      assert.deepEqual(getRoomRemoteStreams(p.B), [])
      // Unpublished: removeStream() is a no-op and a re-add needs live tracks.
      p.A.removeStream(s)
      assert.throws(() => p.A.addStream(s), /Cannot publish an ended track/)
      assert.deepEqual(events(p.log, 'A', 'error'), [])
    } finally {
      p.close()
    }
  })

  it('an ended camera of a cam+mic stream drops only its slot; audio keeps flowing', async () => {
    const p = await pair('ended-cam')
    const live = remoteStreamsOf(p.B)
    try {
      const mic = track('audio')
      const cam = track('video')
      const s = streamOf(mic, cam)
      p.A.addStream(s, { tag: 'av' })
      await waitFor(() => live.get(s.id)?.getTracks().length === 2, 5000)
      const remote = live.get(s.id)
      cam._end()
      await waitFor(() => remote.getTracks().length === 1, 5000)
      assert.equal(live.get(s.id), remote, 'the stream stays')
      assert.deepEqual(sourcesOf(remote), [mic])
      assert.deepEqual(
        p.log.filter((e) => e.ev === 'error' || e.ev === 'leave' || e.ev === 'end'),
        []
      )
    } finally {
      p.close()
    }
  })

  it('tracks ending together are applied as one change (one renegotiation, one stream end)', async () => {
    const p = await pair('ended-batch')
    const live = remoteStreamsOf(p.B)
    try {
      const video = track('video')
      const audio = track('audio')
      const s = streamOf(video, audio)
      p.A.addStream(s, { tag: 'screen' })
      await waitFor(() => live.get(s.id)?.getTracks().length === 2, 5000)
      const offersBefore = p.pcs.A.at(-1)._getChannel(1).sentFrames.length
      video._end()
      audio._end()
      await waitFor(() => !live.has(s.id), 5000)
      assert.equal(events(p.log, 'B', 'end').length, 1)
      const offers = p.pcs.A.at(-1)
        ._getChannel(1)
        .sentFrames.slice(offersBefore)
        .filter((f) => typeof f === 'string' && f.includes('"kind":"offer"'))
      assert.equal(offers.length, 1, 'one renegotiation')
    } finally {
      p.close()
    }
  })

  it('a synthetic ended event on a live track changes nothing', async () => {
    const p = await pair('ended-synthetic')
    const live = remoteStreamsOf(p.B)
    try {
      const mic = track('audio')
      const s = streamOf(mic)
      p.A.addStream(s)
      await waitFor(() => live.has(s.id), 5000)
      mic._dispatch('ended')
      await microtasks()
      await microtasks()
      assert.ok(live.has(s.id))
      await p.A.replaceStreamTrack(s, mic, track('audio'))
    } finally {
      p.close()
    }
  })

  it('a swapped-out track that ends later changes nothing; a swapped-in track that ends is dropped', async () => {
    const p = await pair('ended-swap')
    const live = remoteStreamsOf(p.B)
    try {
      const mic1 = track('audio')
      const mic2 = track('audio')
      const s = streamOf(mic1)
      p.A.addStream(s)
      await waitFor(() => live.has(s.id), 5000)
      await p.A.replaceStreamTrack(s, mic1, mic2)
      mic1._end()
      await microtasks()
      await waitFor(() => sourcesOf(live.get(s.id))[0] === mic2, 5000)
      assert.ok(live.has(s.id))
      mic2._end()
      await waitFor(() => !live.has(s.id), 5000)
    } finally {
      p.close()
    }
  })

  it('stop-then-replace keeps working (stop() fires no ended): 1-track and 2-track streams', async () => {
    const p = await pair('ended-stop-replace')
    const live = remoteStreamsOf(p.B)
    try {
      const cam1 = track('video')
      const one = streamOf(cam1)
      const mic = track('audio')
      const cam2 = track('video')
      const two = streamOf(mic, cam2)
      p.A.addStream(one)
      p.A.addStream(two)
      await waitFor(() => live.has(one.id) && live.get(two.id)?.getTracks().length === 2, 5000)
      cam1.stop()
      const cam1b = track('video')
      await p.A.replaceStreamTrack(one, cam1, cam1b)
      cam2.stop()
      const cam2b = track('video')
      await p.A.replaceStreamTrack(two, cam2, cam2b)
      await waitFor(() => sourcesOf(live.get(one.id))[0] === cam1b, 5000)
      await waitFor(() => sourcesOf(live.get(two.id)).includes(cam2b), 5000)
      assert.deepEqual(events(p.log, 'B', 'end'), [])
    } finally {
      p.close()
    }
  })

  it('recovery: replaceStreamTrack(stream, endedTrack, newTrack) re-inserts the dropped slot', async () => {
    const p = await pair('ended-recover')
    const live = remoteStreamsOf(p.B)
    try {
      const mic = track('audio')
      const cam = track('video')
      const s = streamOf(mic, cam)
      p.A.addStream(s)
      await waitFor(() => live.get(s.id)?.getTracks().length === 2, 5000)
      const remote = live.get(s.id)
      cam._end()
      await waitFor(() => remote.getTracks().length === 1, 5000)
      await assert.rejects(p.A.replaceStreamTrack(s, cam, cam), /newTrack has already ended/)
      const cam2 = track('video')
      await p.A.replaceStreamTrack(s, cam, cam2)
      await waitFor(() => sourcesOf(live.get(s.id)).includes(cam2), 5000)
      assert.deepEqual(new Set(sourcesOf(live.get(s.id))), new Set([mic, cam2]))
      // The dropped entry is consumed: a second recovery with the same track is refused.
      await assert.rejects(
        p.A.replaceStreamTrack(s, cam, track('video')),
        /oldTrack is not published/
      )
      assert.deepEqual(events(p.log, 'A', 'error'), [])
    } finally {
      p.close()
    }
  })

  it('recovery after the stream was unpublished (last track ended) rejects with a specific error', async () => {
    const p = await pair('ended-recover-gone')
    const live = remoteStreamsOf(p.B)
    try {
      const screen = track('video')
      const s = streamOf(screen)
      p.A.addStream(s)
      await waitFor(() => live.has(s.id), 5000)
      screen._end()
      await waitFor(() => !live.has(s.id), 5000)
      await assert.rejects(
        p.A.replaceStreamTrack(s, screen, track('video')),
        /oldTrack ended and its stream was unpublished/
      )
    } finally {
      p.close()
    }
  })

  it("the app's own ended handler may swap synchronously; the queued drop then does nothing", async () => {
    const p = await pair('ended-app-handler')
    const live = remoteStreamsOf(p.B)
    try {
      const cam = track('video')
      const s = streamOf(cam)
      p.A.addStream(s)
      await waitFor(() => live.has(s.id), 5000)
      const cam2 = track('video')
      let swap
      cam.addEventListener('ended', () => {
        swap = p.A.replaceStreamTrack(s, cam, cam2)
      })
      cam._end()
      await swap
      await waitFor(() => sourcesOf(live.get(s.id) ?? { getTracks: () => [] })[0] === cam2, 5000)
      assert.deepEqual(events(p.log, 'B', 'end'), [])
    } finally {
      p.close()
    }
  })

  it('ending a track from inside onPeerStreamEnd (re-entrancy) is safe', async () => {
    const p = await pair('ended-reentrant')
    const live = remoteStreamsOf(p.B)
    try {
      const a = track('audio')
      const b = track('audio')
      const sa = streamOf(a)
      const sb = streamOf(b)
      p.A.addStream(sa)
      p.B.addStream(sb)
      await waitFor(() => live.has(sa.id), 5000)
      p.B.onPeerStreamEnd(() => b._end())
      a._end()
      await waitFor(() => !live.has(sa.id), 5000)
      await waitFor(() => events(p.log, 'A', 'end').length === 1, 5000)
      assert.deepEqual(
        p.log.filter((e) => e.ev === 'error'),
        []
      )
    } finally {
      p.close()
    }
  })

  it('releases its listeners when a publication goes away (remove, last target, leave)', async () => {
    const p = await pair('ended-listeners')
    try {
      const a = track('audio')
      const b = track('audio')
      const c = track('audio')
      const sa = streamOf(a)
      const sb = streamOf(b)
      const sc = streamOf(c)
      p.A.addStream(sa)
      p.A.addStream(sb, { to: p.B.id })
      p.A.addStream(sc)
      for (const t of [a, b, c]) assert.equal(t._listenerCount('ended'), 1)
      p.A.removeStream(sa)
      p.A.removeStream(sb, { to: p.B.id })
      assert.equal(a._listenerCount('ended'), 0)
      assert.equal(b._listenerCount('ended'), 0)
      p.A.leave()
      assert.equal(c._listenerCount('ended'), 0)
      a._end()
      c._end()
      await microtasks()
    } finally {
      p.close()
    }
  })

  it('addStream() refuses a stream with an ended track and registers nothing', async () => {
    const p = await pair('ended-refuse')
    try {
      const live1 = track('audio')
      const dead = track('video')
      dead.stop()
      const s = streamOf(live1, dead)
      assert.throws(() => p.A.addStream(s), /Cannot publish an ended track/)
      assert.equal(live1._listenerCount('ended'), 0)
      // Not published: a later valid stream with the same live track is accepted.
      p.A.addStream(streamOf(live1))
      assert.equal(live1._listenerCount('ended'), 1)
    } finally {
      p.close()
    }
  })
})
