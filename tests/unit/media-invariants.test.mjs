// Randomized invariant tests for local media publication (Room + PeerLink) and LocalMic.
// Invariants are the documented media contracts (docs/behavior.md "Media streams", docs/voice-and-media.md): instead of pinning single
// interleavings, each test drives a seeded random schedule of commands and checks the contract.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom } from '../../dist/room.js'
import { createLocalMic, defaultAudioConstraints } from '../../dist/voice-mic.js'
import {
  createFakeWebRtcHub,
  createMemoryBus,
  makeFakeTrack,
  waitFor
} from './helpers/fake-webrtc.mjs'

function prng(seed) {
  let x = seed >>> 0 || 1
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 0x1_0000_0000
  }
}

const pick = (rand, items) => items[Math.floor(rand() * items.length)]
const settle = () => new Promise((r) => setTimeout(r, 0))

let trackSeq = 0
function makeTrack(kind) {
  return makeFakeTrack(`t${++trackSeq}`, kind)
}

function makeStream(kinds) {
  const tracks = kinds.map(makeTrack)
  const id = `s${++trackSeq}`
  return { id, getTracks: () => [...tracks], tracks }
}

/**
 * Publisher room plus `peerCount` subscriber rooms. Every pc created by the publisher is tagged so
 * the test can inspect its RTP senders.
 */
async function setupMesh({ peerCount, faults, password }) {
  const hub = createFakeWebRtcHub({ faults })
  const bus = createMemoryBus()
  const publisherPcs = new Set()
  class PublisherPc extends hub.FakeRTCPeerConnection {
    constructor(...args) {
      super(...args)
      publisherPcs.add(this)
    }
  }
  const common = { signaling: bus.signaling, ...(password ? { password } : {}) }
  const publisher = joinRoom('media-invariants', {
    ...common,
    signaling: bus.signaling(),
    RTCPeerConnection: PublisherPc
  })
  const subscribers = []
  for (let i = 0; i < peerCount; i++) {
    subscribers.push(
      joinRoom('media-invariants', {
        ...common,
        signaling: bus.signaling(),
        RTCPeerConnection: hub.FakeRTCPeerConnection
      })
    )
  }
  const mediaErrors = []
  publisher.onError((e) => e.code === 'media-error' && mediaErrors.push(e))
  await waitFor(() => publisher.peers.length === peerCount, 5000)
  const close = () => {
    publisher.leave()
    for (const r of subscribers) r.leave()
  }
  return { hub, publisher, subscribers, publisherPcs, mediaErrors, close }
}

const livePcs = (pcs) =>
  [...pcs].filter((pc) => pc.connectionState !== 'closed' && pc.connectionState !== 'failed')

/** I4: on every open publisher pc, each sending track is desired for its stream. */
function assertNoUndesiredTransmission(pcs, model) {
  for (const pc of livePcs(pcs)) {
    for (const sender of pc.getSenders()) {
      if (sender.track === null) continue
      const desired = model.get(sender.stream)
      assert.ok(desired, `sender for unpublished stream ${sender.stream.id} is still sending`)
      assert.ok(
        desired.includes(sender.track),
        `stream ${sender.stream.id} still sends undesired track ${sender.track.id}`
      )
    }
  }
}

/** Liveness: every open pc whose link is ready sends exactly the desired tracks. */
function converged(pcs, model) {
  for (const pc of livePcs(pcs)) {
    if (pc.connectionState !== 'connected') continue
    const sent = new Map()
    for (const sender of pc.getSenders()) {
      if (sender.track === null) continue
      const list = sent.get(sender.stream) ?? []
      list.push(sender.track)
      sent.set(sender.stream, list)
    }
    if (sent.size !== model.size) return false
    for (const [stream, tracks] of model) {
      const actual = sent.get(stream) ?? []
      if (actual.length !== tracks.length || !tracks.every((t) => actual.includes(t))) return false
    }
  }
  return true
}

async function runRandomSchedule(seed, { faults, password } = {}) {
  const rand = prng(seed)
  const mesh = await setupMesh({ peerCount: 2, faults, password })
  const { hub, publisher, publisherPcs } = mesh
  /** Expected broadcast publications: stream -> current track snapshot. */
  const model = new Map()
  const pending = []
  try {
    for (let step = 0; step < 40; step++) {
      const op = rand()
      if (op < 0.3 || model.size === 0) {
        const stream = makeStream(rand() < 0.5 ? ['audio'] : ['audio', 'video'])
        const tracksNow = [...model.values()].reduce((n, t) => n + t.length, 0)
        if (tracksNow + stream.tracks.length > 16) {
          // Past the per-peer track limit: refused, and nothing changes.
          assert.throws(() => publisher.addStream(stream, { tag: `tag-${step}` }), RangeError)
          continue
        }
        publisher.addStream(stream, { tag: `tag-${step}` })
        model.set(stream, [...stream.tracks])
      } else if (op < 0.45) {
        const stream = pick(rand, [...model.keys()])
        publisher.removeStream(stream)
        model.delete(stream)
      } else if (op < 0.55) {
        // The user agent ends a published track (unplugged device, "Stop sharing"): Room drops
        // its slot, or unpublishes the stream with its last track.
        const stream = pick(rand, [...model.keys()])
        const tracks = model.get(stream)
        const ended = pick(rand, tracks)
        ended._end()
        const rest = tracks.filter((t) => t !== ended)
        if (rest.length === 0) model.delete(stream)
        else model.set(stream, rest)
      } else {
        const stream = pick(rand, [...model.keys()])
        const tracks = model.get(stream)
        const oldTrack = pick(rand, tracks)
        const newTrack = makeTrack(oldTrack.kind)
        model.set(
          stream,
          tracks.map((t) => (t === oldTrack ? newTrack : t))
        )
        const snapshot = new Map(model)
        pending.push(
          publisher.replaceStreamTrack(stream, oldTrack, newTrack).then(
            () => {
              // I4 right at resolution: nothing sends a track that was not desired when the
              // promise settled. Later ops only shrink what is desired, so check this op's view
              // against the live model as well.
              assertNoUndesiredTransmission(publisherPcs, mergeModels(snapshot, model))
            },
            (err) => {
              // Only legal rejection: a later removeStream() unpublished the stream first.
              assert.match(String(err?.message), /not published|oldTrack is not published/)
            }
          )
        )
      }
      // Glare: a subscriber renegotiates its own media concurrently on the same links.
      if (rand() < 0.2) {
        const glare = makeStream(['audio'])
        mesh.subscribers[0].addStream(glare)
        if (rand() < 0.5) mesh.subscribers[0].removeStream(glare)
      }
      // Link failure mid-schedule (ICE/DTLS failure seen by both ends): Room must reconnect and
      // converge the new link. pc.close() would not do: it fires no events on the closing side.
      // Modes: ICE/DTLS failure seen by both ends, or the remote peer vanishing (crashed tab) so
      // the publisher only learns when its data channels close. (Nothing but the library closes
      // the publisher's own pc, so it is never vanished or one-sidedly failed here.)
      if (rand() < 0.05) {
        const victim = pick(rand, livePcs(publisherPcs))
        const peer = victim && hub.peerOf(victim)
        if (victim && peer) {
          if (rand() < 0.5) {
            hub.kill(victim)
            hub.kill(peer)
          } else hub.vanish(peer, { channelCloseDelayMs: 20 })
        }
      }
      if (rand() < 0.4) await settle()
    }
    await Promise.all(pending)
    await waitFor(
      () => publisher.peers.length === mesh.subscribers.length && converged(publisherPcs, model),
      15_000
    )
    assertNoUndesiredTransmission(publisherPcs, model)
    return mesh
  } finally {
    mesh.close()
  }
}

/** Union of two desired-state snapshots (a track desired in either is allowed to be sending). */
function mergeModels(a, b) {
  const out = new Map(a)
  for (const [stream, tracks] of b) {
    out.set(stream, [...new Set([...(out.get(stream) ?? []), ...tracks])])
  }
  return out
}

describe('Media publication invariants (randomized)', () => {
  for (const seed of [1, 7, 42, 1337, 9001]) {
    it(`converges senders to the published snapshot without undesired transmission (seed ${seed})`, async () => {
      const mesh = await runRandomSchedule(seed)
      assert.deepEqual(mesh.mediaErrors, [])
    })
  }

  it('converges in password-protected rooms (media attached only after mutual auth)', async () => {
    const mesh = await runRandomSchedule(5, { password: 'correct horse battery staple' })
    assert.deepEqual(mesh.mediaErrors, [])
  })

  for (const [name, fault] of [
    ['replaceTrack rejects', { replaceTrack: () => 'throw' }],
    ['removeTrack throws', { removeTrack: () => 'throw' }],
    ['removeTrack silently keeps the track', { removeTrack: () => 'silent' }],
    ['addTrack throws', { addTrack: () => 'throw' }],
    // Renegotiation faults only (connected links), so the initial handshake is unaffected.
    ['createOffer rejects', { createOffer: (pc) => pc.connectionState === 'connected' && 'throw' }],
    [
      'setLocalDescription rejects',
      { setLocalDescription: (pc) => pc.connectionState === 'connected' && 'throw' }
    ],
    [
      'setRemoteDescription rejects (e.g. malformed remote SDP)',
      { setRemoteDescription: (pc) => pc.connectionState === 'connected' && 'throw' }
    ]
  ]) {
    it(`drops and retries only affected links when ${name} intermittently`, async () => {
      const rand = prng(name.length * 97)
      let enabled = true
      const faults = Object.fromEntries(
        Object.entries(fault).map(([op, f]) => [
          op,
          (pc) => (enabled && rand() < 0.3 ? f(pc) : undefined)
        ])
      )
      const rand2 = prng(3)
      const mesh = await setupMesh({ peerCount: 2, faults })
      const { publisher, publisherPcs, mediaErrors, subscribers } = mesh
      const model = new Map()
      // What each subscriber currently plays from the publisher (by stream id).
      const playing = new Map(subscribers.map((r) => [r.id, new Set()]))
      for (const r of subscribers) {
        r.onPeerStream((from, st) => from === publisher.id && playing.get(r.id).add(st.id))
        r.onPeerStreamEnd((from, st) => from === publisher.id && playing.get(r.id).delete(st.id))
        r.onPeerLeave((from) => from === publisher.id && playing.get(r.id).clear())
      }
      try {
        for (let i = 0; i < 20; i++) {
          if (model.size === 0 || rand2() < 0.4) {
            const stream = makeStream(['audio'])
            publisher.addStream(stream)
            model.set(stream, [...stream.tracks])
          } else if (rand2() < 0.5) {
            const stream = pick(rand2, [...model.keys()])
            const oldTrack = model.get(stream)[0]
            const newTrack = makeTrack('audio')
            model.set(stream, [newTrack])
            await publisher.replaceStreamTrack(stream, oldTrack, newTrack)
            assertNoUndesiredTransmission(publisherPcs, model)
          } else {
            const stream = pick(rand2, [...model.keys()])
            publisher.removeStream(stream)
            model.delete(stream)
          }
          await settle()
        }
        // Failures are fail-closed: links are dropped (and reported), never left sending.
        assertNoUndesiredTransmission(publisherPcs, model)
        enabled = false
        await waitFor(() => publisher.peers.length === 2 && converged(publisherPcs, model), 20_000)
        assertNoUndesiredTransmission(publisherPcs, model)
        // Negotiation must not be silently lost: every subscriber ends up receiving exactly the
        // published streams.
        const expected = [...model.keys()].map((st) => st.id).sort()
        await waitFor(
          () => subscribers.every((r) => [...playing.get(r.id)].sort().join() === expected.join()),
          20_000
        )
        assert.ok(mediaErrors.length > 0, 'injected failures must surface as media-error')
      } finally {
        mesh.close()
      }
    })
  }

  it('re-publishes a track swapped out of one stream in another stream without dropping links', async () => {
    const mesh = await setupMesh({ peerCount: 2 })
    const { publisher, publisherPcs, mediaErrors } = mesh
    try {
      const first = makeStream(['audio'])
      const [a] = first.tracks
      publisher.addStream(first)
      await waitFor(() => converged(publisherPcs, new Map([[first, [a]]])))
      const c = makeTrack('audio')
      const swap = publisher.replaceStreamTrack(first, a, c)
      const second = { id: 'second', getTracks: () => [a] }
      publisher.addStream(second)
      await swap
      const model = new Map([
        [first, [c]],
        [second, [a]]
      ])
      await waitFor(() => converged(publisherPcs, model))
      assert.deepEqual(mediaErrors, [])
      assert.equal(livePcs(publisherPcs).length, 2)
    } finally {
      mesh.close()
    }
  })

  it('does not wait for a password-room link that is still authenticating', async () => {
    const password = 'correct horse battery staple'
    const hub = createFakeWebRtcHub()
    let stalled = null
    const bus = createMemoryBus({
      // Never deliver answers involving the stalled peer: its link stays pending forever.
      holdSignal: (from, to, signal) =>
        signal.kind === 'answer' && (from === stalled || to === stalled)
          ? new Promise(() => {})
          : undefined
    })
    const opts = () => ({
      password,
      signaling: bus.signaling(),
      RTCPeerConnection: hub.FakeRTCPeerConnection
    })
    const publisher = joinRoom('auth-pending', opts())
    const healthy = joinRoom('auth-pending', opts())
    const pendingPeer = joinRoom('auth-pending', opts())
    stalled = pendingPeer.id
    try {
      await waitFor(() => publisher.peers.includes(healthy.id), 5000)
      // The publisher <-> stalled link exists (its answer is in flight, never delivered).
      await waitFor(() =>
        bus.sentSignals.some(
          (x) =>
            x.signal.kind === 'answer' &&
            ((x.from === publisher.id && x.to === stalled) ||
              (x.from === stalled && x.to === publisher.id))
        )
      )
      const stream = makeStream(['audio'])
      publisher.addStream(stream)
      await new Promise((r) => setTimeout(r, 50))
      const started = Date.now()
      await publisher.replaceStreamTrack(stream, stream.tracks[0], makeTrack('audio'))
      assert.ok(
        Date.now() - started < 1000,
        'replaceStreamTrack() waited for an unauthenticated link'
      )
      assert.ok(!publisher.peers.includes(pendingPeer.id))
    } finally {
      publisher.leave()
      healthy.leave()
      pendingPeer.leave()
    }
  })

  it('never mutates the caller MediaStream and validates replaceStreamTrack arguments', async () => {
    const mesh = await setupMesh({ peerCount: 1 })
    const { publisher } = mesh
    try {
      const stream = makeStream(['audio'])
      const [oldTrack] = stream.tracks
      publisher.addStream(stream)
      const other = makeStream(['audio'])
      publisher.addStream(other)
      assert.throws(() => publisher.addStream({ id: 'x', getTracks: () => [other.tracks[0]] }))
      await assert.rejects(publisher.replaceStreamTrack(stream, oldTrack, other.tracks[0]))
      await assert.rejects(publisher.replaceStreamTrack(stream, oldTrack, makeTrack('video')))
      await assert.rejects(
        publisher.replaceStreamTrack(stream, oldTrack, {
          ...makeTrack('audio'),
          readyState: 'ended'
        })
      )
      const next = makeTrack('audio')
      await publisher.replaceStreamTrack(stream, oldTrack, next)
      assert.deepEqual(stream.getTracks(), [oldTrack])
      await assert.rejects(
        publisher.replaceStreamTrack(stream, oldTrack, makeTrack('audio')),
        /oldTrack/
      )
      // A stale track is rejected even when it is also the replacement (no silent no-op).
      await assert.rejects(publisher.replaceStreamTrack(stream, oldTrack, oldTrack), /oldTrack/)
      publisher.removeStream(stream)
      await assert.rejects(
        publisher.replaceStreamTrack(stream, next, makeTrack('audio')),
        /not published/
      )
    } finally {
      mesh.close()
    }
  })

  it('stops sending a replaced track on links that are still handshaking (open-room 0-RTT media)', async () => {
    let releaseAnswers
    const answersHeld = new Promise((r) => (releaseAnswers = r))
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus({
      holdSignal: (_from, _to, signal) => (signal.kind === 'answer' ? answersHeld : undefined)
    })
    const publisherPcs = new Set()
    class PublisherPc extends hub.FakeRTCPeerConnection {
      constructor(...args) {
        super(...args)
        publisherPcs.add(this)
      }
    }
    const subscribers = [0, 1].map(() =>
      joinRoom('pending-media', {
        signaling: bus.signaling(),
        RTCPeerConnection: hub.FakeRTCPeerConnection
      })
    )
    // The publisher only attaches 0-RTT media as the offerer (lower peer ID), so it needs a
    // subscriber with a higher ID. Peer IDs are random: rejoin with a fresh one until it has one
    // (1 in 3 misses each time). Adding subscribers until one is higher instead could take
    // hundreds of rooms when the publisher's ID happens to be near the top.
    let publisher
    for (;;) {
      publisherPcs.clear()
      publisher = joinRoom('pending-media', {
        signaling: bus.signaling(),
        RTCPeerConnection: PublisherPc
      })
      if (subscribers.some((r) => r.id > publisher.id)) break
      publisher.leave()
    }
    const stream = makeStream(['audio'])
    const [oldTrack] = stream.tracks
    publisher.addStream(stream)
    try {
      // Links exist but cannot become ready while answers are held.
      // The publisher is the 0-RTT offerer for at least one peer, which already carries oldTrack.
      const offering = () =>
        livePcs(publisherPcs).filter((pc) => pc.getSenders().some((s) => s.track === oldTrack))
      await waitFor(() => offering().length > 0, 5000)
      assert.equal(publisher.peers.length, 0)
      const newTrack = makeTrack('audio')
      await publisher.replaceStreamTrack(stream, oldTrack, newTrack)
      assertNoUndesiredTransmission(publisherPcs, new Map([[stream, [newTrack]]]))
      publisher.removeStream(stream)
      await waitFor(() =>
        livePcs(publisherPcs).every((pc) => pc.getSenders().every((s) => s.track === null))
      )
      releaseAnswers()
      await waitFor(() => publisher.peers.length === subscribers.length, 5000)
      assertNoUndesiredTransmission(publisherPcs, new Map())
    } finally {
      publisher.leave()
      for (const r of subscribers) r.leave()
    }
  })

  it('sends targeted streams only to their target peer', async () => {
    const mesh = await setupMesh({ peerCount: 2 })
    const { publisher, subscribers, publisherPcs } = mesh
    const received = new Map(subscribers.map((r) => [r.id, []]))
    for (const r of subscribers) r.onPeerStream((_p, s) => received.get(r.id).push(s.id))
    try {
      const stream = makeStream(['audio'])
      const target = subscribers[0].id
      publisher.addStream(stream, { to: target })
      await waitFor(() => received.get(target).length === 1)
      await settle()
      assert.deepEqual(received.get(subscribers[1].id), [])
      const sending = livePcs(publisherPcs).filter((pc) =>
        pc.getSenders().some((s) => s.stream === stream && s.track !== null)
      )
      assert.equal(sending.length, 1)
    } finally {
      mesh.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// LocalMic (I5): random interleavings of commands, getUserMedia resolution order and track `ended`.

function makeMicTrack(id, deviceId) {
  const listeners = new Set()
  return {
    id,
    kind: 'audio',
    enabled: true,
    stopped: false,
    readyState: 'live',
    getSettings: () => ({ deviceId }),
    addEventListener(type, fn) {
      if (type === 'ended') listeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'ended') listeners.delete(fn)
    },
    stop() {
      this.stopped = true
      this.readyState = 'ended'
    },
    end() {
      if (this.stopped) return
      this.stop()
      for (const fn of [...listeners]) fn()
    }
  }
}

function makeMicStream(track) {
  const tracks = [track]
  return {
    id: `ms-${track.id}`,
    getTracks: () => [...tracks],
    getAudioTracks: () => [...tracks],
    addTrack: (t) => tracks.push(t),
    removeTrack: (t) => tracks.splice(tracks.indexOf(t), 1)
  }
}

/**
 * Room double that tracks what is published and enforces Room's replaceStreamTrack contract. Like
 * Room, it swaps the snapshot synchronously; the returned promise settles only when the test
 * releases it (`swaps`), so commands can interleave with in-flight swaps.
 */
function makePublishingRoom() {
  const published = new Map()
  const swaps = []
  let closed = false
  return {
    published,
    swaps,
    signalingState: 'online',
    onSignalingChange: () => () => {},
    addStream(stream) {
      if (closed) throw new Error('Room is closed')
      if (!published.has(stream)) published.set(stream, stream.getTracks())
    },
    removeStream(stream) {
      published.delete(stream)
    },
    replaceStreamTrack(stream, oldTrack, newTrack) {
      const tracks = published.get(stream)
      if (!tracks) return Promise.reject(new Error('Stream is not published'))
      if (!tracks.includes(oldTrack)) {
        return Promise.reject(new Error('oldTrack is not published in this stream'))
      }
      if (newTrack.readyState === 'ended') {
        return Promise.reject(new Error('newTrack has already ended'))
      }
      published.set(
        stream,
        tracks.map((t) => (t === oldTrack ? newTrack : t))
      )
      return new Promise((resolve) => swaps.push(resolve))
    },
    close() {
      closed = true
      this.signalingState = 'closed'
    }
  }
}

function publishedTracks(room) {
  return [...room.published.values()].flat()
}

async function runMicSchedule(seed) {
  const rand = prng(seed)
  const room = makePublishingRoom()
  const issued = []
  const pendingGum = []
  let seq = 0
  const mic = createLocalMic({
    room,
    baseConstraints: defaultAudioConstraints,
    initialDeviceId: null,
    initialDeviceExact: false,
    fallbackToDefaultOnNotFound: false,
    targetPeer: undefined,
    streamTag: 'voice',
    audio: {
      getUserMedia(constraints) {
        const deviceId = constraints.audio?.deviceId?.exact ?? 'default'
        return new Promise((resolve, reject) => {
          pendingGum.push(() => {
            if (deviceId === 'broken') {
              const err = new Error('nope')
              err.name = 'NotFoundError'
              reject(err)
              return
            }
            // Hardware is only opened when getUserMedia() succeeds.
            const track = makeMicTrack(`m${++seq}`, deviceId)
            issued.push(track)
            resolve(makeMicStream(track))
          })
        })
      },
      getAudioSession: () => null
    },
    onLocalStream() {},
    onChange() {}
  })

  const results = []
  let wantMuted = false
  const check = () => {
    const published = publishedTracks(room)
    assert.ok(published.length <= 1, 'at most one published microphone track')
    // Mute intent covers every open track: active, mid-swap or awaiting publication.
    for (const t of issued) {
      if (!t.stopped) assert.equal(t.enabled, !wantMuted, `track ${t.id} ignores mute intent`)
    }
    if (mic.status === 'live' || mic.status === 'muted') {
      assert.equal(mic.status === 'muted', wantMuted, 'status reflects mute intent')
      for (const t of published)
        assert.equal(t.enabled, !wantMuted, 'published track honours mute intent')
    }
    if (mic.status === 'off' || mic.status === 'error') {
      assert.deepEqual(published, [], 'off/error must not publish anything')
    }
  }

  for (let step = 0; step < 60; step++) {
    const r = rand()
    if (r < 0.15) {
      // startMic() means "I want to be live": it clears mute intent synchronously.
      wantMuted = false
      results.push(mic.startMic())
    } else if (r < 0.25) {
      wantMuted = !wantMuted
      mic.setMuted(wantMuted)
    } else if (r < 0.35) {
      mic.stopMic()
      wantMuted = false
      // Hardware is released synchronously, including tracks still being swapped in.
      assert.deepEqual(
        issued.filter((t) => !t.stopped).map((t) => t.id),
        [],
        'stopMic() must stop every acquired track synchronously'
      )
    } else if (r < 0.5) results.push(mic.switchDevice(pick(rand, ['a', 'b', 'broken', null])))
    else if (r < 0.6 && room.swaps.length > 0) {
      room.swaps.splice(Math.floor(rand() * room.swaps.length), 1)[0]()
    } else if (r < 0.75 && pendingGum.length > 0) {
      // Resolve getUserMedia() calls out of order.
      pendingGum.splice(Math.floor(rand() * pendingGum.length), 1)[0]()
    } else if (r < 0.85) {
      const published = publishedTracks(room).filter((t) => !t.stopped)
      if (published.length > 0) pick(rand, published).end()
    }
    await settle()
    check()
  }
  // Drain everything and let the controller settle.
  while (pendingGum.length > 0 || room.swaps.length > 0) {
    if (pendingGum.length > 0) pendingGum.shift()()
    if (room.swaps.length > 0) room.swaps.shift()()
    await settle()
  }
  await Promise.allSettled(results)
  await settle()
  check()
  const published = publishedTracks(room)
  const unstopped = issued.filter((t) => !t.stopped)
  if (mic.status === 'live' || mic.status === 'muted') {
    assert.equal(published.length, 1, 'exactly one published track when active')
    assert.deepEqual(unstopped, published, 'the only live hardware track is the published one')
  } else {
    assert.equal(mic.status === 'requesting', false, 'nothing left in flight after draining')
    assert.deepEqual(unstopped, [], 'no live hardware when not active')
    assert.deepEqual(published, [])
  }
  mic.close(false)
  assert.deepEqual(
    issued.filter((t) => !t.stopped),
    [],
    'close() releases all hardware'
  )
  assert.deepEqual(publishedTracks(room), [])
}

describe('LocalMic invariants (randomized)', () => {
  for (let seed = 1; seed <= 80; seed++) {
    it(`keeps mute intent, publication and hardware consistent (seed ${seed})`, async () => {
      await runMicSchedule(seed)
    })
  }

  for (const variant of ['an already-ended track', 'no audio track']) {
    it(`keeps the current device when a live switch yields ${variant} (no getUserMedia retry storm)`, async () => {
      const room = makePublishingRoom()
      const first = makeMicTrack('first', 'a')
      let calls = 0
      const mic = createLocalMic({
        room,
        baseConstraints: defaultAudioConstraints,
        initialDeviceId: null,
        initialDeviceExact: false,
        fallbackToDefaultOnNotFound: false,
        targetPeer: undefined,
        streamTag: 'voice',
        audio: {
          async getUserMedia() {
            calls++
            if (calls === 1) return makeMicStream(first)
            if (calls > 5) throw new Error('getUserMedia retry storm')
            if (variant === 'no audio track') {
              const video = { ...makeMicTrack('v', 'b'), kind: 'video' }
              return { id: 'v', getTracks: () => [video], getAudioTracks: () => [] }
            }
            const dead = makeMicTrack('dead', 'b')
            dead.stop()
            return makeMicStream(dead)
          },
          getAudioSession: () => null
        },
        onLocalStream() {},
        onChange() {}
      })
      assert.equal(await mic.startMic(), 'live')
      assert.equal(await mic.switchDevice('b'), 'live')
      await settle()
      assert.equal(calls, 2)
      assert.equal(mic.deviceId, 'a')
      assert.ok(mic.error)
      assert.deepEqual(publishedTracks(room), [first])
      mic.close(false)
    })
  }

  for (const roomClosing of [false, true]) {
    it(`close(${roomClosing}) stops a track that is still being swapped in`, async () => {
      const room = makePublishingRoom()
      const tracks = []
      const mic = createLocalMic({
        room,
        baseConstraints: defaultAudioConstraints,
        initialDeviceId: null,
        initialDeviceExact: false,
        fallbackToDefaultOnNotFound: false,
        targetPeer: undefined,
        streamTag: 'voice',
        audio: {
          async getUserMedia(c) {
            const track = makeMicTrack(`t${tracks.length}`, c.audio?.deviceId?.exact ?? 'default')
            tracks.push(track)
            return makeMicStream(track)
          },
          getAudioSession: () => null
        },
        onLocalStream() {},
        onChange() {}
      })
      assert.equal(await mic.startMic(), 'live')
      void mic.switchDevice('b')
      await waitFor(() => room.swaps.length === 1)
      mic.close(roomClosing)
      assert.deepEqual(
        tracks.filter((t) => !t.stopped).map((t) => t.id),
        [],
        'close() must release the in-flight replacement track synchronously'
      )
      room.swaps[0]()
    })
  }

  it('honours setMuted(true) issued while the permission prompt is pending', async () => {
    const room = makePublishingRoom()
    let resolveGum
    const track = makeMicTrack('t', 'default')
    const mic = createLocalMic({
      room,
      baseConstraints: defaultAudioConstraints,
      initialDeviceId: null,
      initialDeviceExact: false,
      fallbackToDefaultOnNotFound: false,
      targetPeer: undefined,
      streamTag: 'voice',
      audio: {
        getUserMedia: () => new Promise((r) => (resolveGum = () => r(makeMicStream(track)))),
        getAudioSession: () => null
      },
      onLocalStream() {},
      onChange() {}
    })
    const started = mic.startMic()
    assert.equal(mic.status, 'requesting')
    mic.setMuted(true)
    resolveGum()
    assert.equal(await started, 'muted')
    assert.equal(track.enabled, false)
    mic.close(false)
  })
})

describe('Stream tags', () => {
  it('re-announces a stream whose tag changed via remove + re-add in the same tick (end, then start with the new tag)', async () => {
    const mesh = await setupMesh({ peerCount: 2 })
    const { publisher, subscribers } = mesh
    const events = new Map(subscribers.map((r) => [r.id, []]))
    for (const r of subscribers) {
      r.onPeerStream((_p, s, m) => events.get(r.id).push(['start', s.id, m.tag]))
      r.onPeerStreamEnd((_p, s, m) => events.get(r.id).push(['end', s.id, m.tag]))
    }
    try {
      const stream = makeStream(['audio'])
      publisher.addStream(stream, { tag: 'voice' })
      await waitFor(() => [...events.values()].every((e) => e.length === 1))
      publisher.removeStream(stream)
      publisher.addStream(stream, { tag: 'screen' })
      await waitFor(() => [...events.values()].every((e) => e.length === 3), 5000)
      for (const e of events.values()) {
        assert.deepEqual(e, [
          ['start', stream.id, 'voice'],
          ['end', stream.id, 'voice'],
          ['start', stream.id, 'screen']
        ])
      }
      assert.deepEqual(mesh.mediaErrors, [])
    } finally {
      mesh.close()
    }
  })
})

describe('Media failure backoff', () => {
  for (const publisherOffers of [true, false]) {
    it(`a deterministic media failure keeps reconnects bounded (publisher ${publisherOffers ? 'offers' : 'answers'})`, async () => {
      const publisherPcs = new Set()
      const hub = createFakeWebRtcHub({
        faults: { addTrack: (pc) => (publisherPcs.has(pc) ? 'throw' : undefined) }
      })
      const bus = createMemoryBus()
      class PublisherPc extends hub.FakeRTCPeerConnection {
        constructor(...args) {
          super(...args)
          publisherPcs.add(this)
        }
      }
      const rooms = []
      let publisher
      let peer
      try {
        // Pick IDs so that the publisher is the offerer (lower ID) or the answerer.
        for (;;) {
          publisher = joinRoom('backoff', {
            signaling: bus.signaling(),
            RTCPeerConnection: PublisherPc
          })
          peer = joinRoom('backoff', {
            signaling: bus.signaling(),
            RTCPeerConnection: hub.FakeRTCPeerConnection
          })
          rooms.push(publisher, peer)
          if (publisher.id < peer.id === publisherOffers) break
          publisher.leave()
          peer.leave()
        }
        let joins = 0
        const errors = []
        publisher.onPeerJoin(() => joins++)
        publisher.onError((e) => e.code === 'media-error' && errors.push(e))
        await waitFor(() => joins === 1, 5000)
        publisher.addStream(makeStream(['audio']))
        await new Promise((r) => setTimeout(r, 6000))
        assert.ok(errors.length >= 1, 'the failure is reported')
        // After a few quick retries the backoff grows (350 ms doubling, ±25 %); re-dialing on
        // every drop would reconnect roughly every 400 ms (15+ times in 6 s).
        assert.ok(joins <= 8, `reconnected ${joins} times in 6 s`)
      } finally {
        for (const r of rooms) r.leave()
      }
    })
  }
})

describe('Media failure recovery', () => {
  for (const publisherOffers of [true, false]) {
    it(`reconnects once a deterministic media failure clears (publisher ${publisherOffers ? 'offers' : 'answers'})`, async () => {
      const publisherPcs = new Set()
      let failing = true
      const hub = createFakeWebRtcHub({
        faults: { addTrack: (pc) => (failing && publisherPcs.has(pc) ? 'throw' : undefined) }
      })
      const bus = createMemoryBus()
      class PublisherPc extends hub.FakeRTCPeerConnection {
        constructor(...args) {
          super(...args)
          publisherPcs.add(this)
        }
      }
      const rooms = []
      try {
        let publisher
        let peer
        for (;;) {
          publisher = joinRoom('recover', {
            signaling: bus.signaling(),
            RTCPeerConnection: PublisherPc
          })
          peer = joinRoom('recover', {
            signaling: bus.signaling(),
            RTCPeerConnection: hub.FakeRTCPeerConnection
          })
          rooms.push(publisher, peer)
          if (publisher.id < peer.id === publisherOffers) break
          publisher.leave()
          peer.leave()
        }
        const received = []
        peer.onPeerStream((from, st) => from === publisher.id && received.push(st.id))
        await waitFor(() => publisher.peers.includes(peer.id), 5000)
        const stream = makeStream(['audio'])
        publisher.addStream(stream)
        // Let it flap long enough to enter the media backoff, then clear the fault.
        await new Promise((r) => setTimeout(r, 3000))
        failing = false
        await waitFor(
          () => publisher.peers.includes(peer.id) && received.includes(stream.id),
          20_000
        )
      } finally {
        for (const r of rooms) r.leave()
      }
    })
  }
})
