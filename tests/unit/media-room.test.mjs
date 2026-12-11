// Media semantics of a real Room (and createVoice on top of it) over the spec-faithful fake
// WebRTC hub: what a receiving application observes (onPeerStream / onPeerStreamEnd order, tags,
// remote stream identity, which sending track a remote track carries) and what voice does with
// it. These are the unit-level counterparts of the browser suites (tests/lib/room.spec.mjs,
// tests/lib/security.spec.mjs): remote tracks are the receiver's own objects and
// `remoteTrack._source` names the sending track they carry, like decoding audio in a browser.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom, getRoomRemoteStreams } from '../../dist/room.js'
import { createVoice } from '../../dist/voice.js'
import { createFakeWebRtcHub, createMemoryBus, waitFor } from './helpers/fake-webrtc.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rtcPrefix = 'meshpost/1/rtc:'

// ---------------------------------------------------------------------------------------------
// Local media fakes
// ---------------------------------------------------------------------------------------------

let seq = 0
function makeTrack(kind = 'audio', { id, deviceId } = {}) {
  const listeners = new Map()
  return {
    id: id ?? `${kind}-${++seq}`,
    kind,
    enabled: true,
    readyState: 'live',
    stopCalls: 0,
    getSettings: () => ({ deviceId: deviceId ?? '' }),
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    stop() {
      this.stopCalls++
      this.readyState = 'ended'
    },
    emitEnded() {
      this.readyState = 'ended'
      for (const fn of [...(listeners.get('ended') ?? [])]) fn()
    }
  }
}

function makeStream(tracks, id = `local-${++seq}`) {
  const list = [...tracks]
  return {
    id,
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => list.filter((t) => t.kind === 'video'),
    addTrack(t) {
      if (!list.includes(t)) list.push(t)
    },
    removeTrack(t) {
      const i = list.indexOf(t)
      if (i >= 0) list.splice(i, 1)
    }
  }
}

/** Sending tracks carried by a remote stream's current tracks. */
const sourcesOf = (stream) => stream.getTracks().map((t) => t._source)

// ---------------------------------------------------------------------------------------------
// Mesh helpers
// ---------------------------------------------------------------------------------------------

function trackingPc(hub, list) {
  return class TrackingPC extends hub.FakeRTCPeerConnection {
    constructor(cfg) {
      super(cfg)
      this.channels = []
      list.push(this)
    }
    createDataChannel(label, init) {
      const ch = super.createDataChannel(label, init)
      this.channels.push(ch)
      return ch
    }
  }
}

function recordEvents(room) {
  const log = []
  room.onPeerJoin((peer) => log.push({ type: 'join', peer }))
  room.onPeerLeave((peer) => log.push({ type: 'leave', peer }))
  room.onPeerStream((peer, stream, meta) =>
    log.push({ type: 'start', peer, stream, id: stream.id, tag: meta.tag })
  )
  room.onPeerStreamEnd((peer, stream, meta) =>
    log.push({ type: 'end', peer, stream, id: stream.id, tag: meta.tag })
  )
  return log
}

const streamEvents = (log, peer) =>
  log.filter((e) => (e.type === 'start' || e.type === 'end') && (!peer || e.peer === peer))

/** Remote streams currently announced (started and not ended) from `peer`. */
function activeStreams(log, peer) {
  const active = []
  for (const e of streamEvents(log, peer)) {
    if (e.type === 'start') active.push(e.stream)
    else {
      const i = active.indexOf(e.stream)
      if (i >= 0) active.splice(i, 1)
    }
  }
  return active
}

/**
 * A mesh of rooms on one hub and one signaling bus. Every room has its own pc list, so the pc of
 * room X towards room Y can be found by DTLS pairing (hub.peerOf).
 */
async function createMesh(name, count, { hubOpts, busOpts, password, defer = false } = {}) {
  const hub = createFakeWebRtcHub(hubOpts)
  const bus = createMemoryBus(busOpts)
  const peers = []
  const join = (setup) => {
    const pcs = []
    const room = joinRoom(name, {
      signaling: bus.signaling(),
      RTCPeerConnection: trackingPc(hub, pcs),
      ...(password ? { password } : {})
    })
    const log = recordEvents(room)
    const errors = []
    room.onError((e) => errors.push(e))
    const peer = { room, pcs, log, errors }
    setup?.(peer)
    peers.push(peer)
    return peer
  }
  for (let i = 0; i < count; i++) join()
  const allConnected = () => peers.every((p) => p.room.peers.length === peers.length - 1)
  const mesh = {
    hub,
    bus,
    peers,
    join,
    allConnected,
    /** Open pc of `from` paired with a pc of `to`. */
    pcBetween(from, to) {
      return from.pcs.find(
        (pc) => pc.connectionState !== 'closed' && to.pcs.includes(hub.peerOf(pc))
      )
    },
    close() {
      for (const p of peers) p.room.leave()
    }
  }
  if (!defer) {
    try {
      await waitFor(allConnected, 5000)
    } catch (err) {
      mesh.close()
      throw err
    }
  }
  return mesh
}

const openPcs = (pcs) => pcs.filter((pc) => pc.connectionState !== 'closed')
const liveSenderTracks = (pcs) =>
  openPcs(pcs)
    .flatMap((pc) => pc.getSenders())
    .map((s) => s.track)
    .filter(Boolean)

// ---------------------------------------------------------------------------------------------
// Voice environment: navigator.mediaDevices.getUserMedia, document (hidden <audio> elements) and
// optionally AudioContext, restored afterwards.
// ---------------------------------------------------------------------------------------------

class FakeAudioElement {
  autoplay = false
  hidden = false
  muted = false
  volume = 1
  srcObject = null
  paused = true
  removed = false
  attrs = {}
  #listeners = new Map()
  setAttribute(name, value) {
    this.attrs[name] = value
  }
  addEventListener(type, fn) {
    const set = this.#listeners.get(type) ?? new Set()
    set.add(fn)
    this.#listeners.set(type, set)
  }
  play() {
    this.paused = false
    queueMicrotask(() => {
      for (const fn of this.#listeners.get('playing') ?? []) fn()
    })
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
  remove() {
    this.removed = true
  }
}

/** Fake AudioContext whose analysers report "speaking" for streams whose sources are `loud`. */
function makeFakeAudioContextClass(contexts) {
  return class FakeAudioContext {
    state = 'running'
    destination = {}
    onstatechange = null
    closed = false
    constructor() {
      contexts.push(this)
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} }
    }
    createMediaStreamSource(stream) {
      return {
        stream,
        connect(node) {
          node.stream = stream
        },
        disconnect() {}
      }
    }
    createAnalyser() {
      return {
        fftSize: 2048,
        stream: null,
        connect() {},
        disconnect() {},
        getByteTimeDomainData(data) {
          const loud = this.stream
            ?.getTracks()
            .some((t) => (t._source ?? t).loud === true && (t._source ?? t).enabled !== false)
          for (let i = 0; i < data.length; i++) data[i] = loud ? (i % 2 ? 255 : 0) : 128
        }
      }
    }
    resume() {
      return Promise.resolve()
    }
    close() {
      this.closed = true
      this.state = 'closed'
      return Promise.resolve()
    }
  }
}

async function withVoiceEnv(fn, { audioContext = false } = {}) {
  const saved = {}
  for (const key of ['navigator', 'document', 'AudioContext']) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
  }
  const elements = []
  const contexts = []
  const gumCalls = []
  let gumImpl = async () => {
    throw new Error('getUserMedia not configured')
  }
  const define = (key, value) =>
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  define('navigator', {
    mediaDevices: {
      getUserMedia: (c) => {
        gumCalls.push(c)
        return gumImpl(c)
      }
    }
  })
  define('document', {
    body: { append() {} },
    createElement(tag) {
      assert.equal(tag, 'audio')
      const el = new FakeAudioElement()
      elements.push(el)
      return el
    }
  })
  if (audioContext) define('AudioContext', makeFakeAudioContextClass(contexts))
  else delete globalThis.AudioContext
  try {
    await fn({
      elements,
      contexts,
      gumCalls,
      /** Live (not removed) elements playing a stream from `peer`'s tracks. */
      liveElements: () => elements.filter((el) => !el.removed && el.srcObject),
      setGetUserMedia(impl) {
        gumImpl = impl
      }
    })
  } finally {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
  }
}

/** getUserMedia() serving one fresh mic stream per requested deviceId (recorded in `made`). */
function micDevices(made = []) {
  return async (constraints) => {
    const dev =
      constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal ?? 'default'
    const track = makeTrack('audio', { id: `mic-${dev}-${++seq}`, deviceId: dev })
    made.push(track)
    return makeStream([track], `mic-stream-${seq}`)
  }
}

const voiceOpts = { speakingDetection: false, autoUnlock: false }

/** Remote audio elements playing a stream whose tracks carry `source`. */
const elementsCarrying = (env, source) =>
  env.liveElements().filter((el) => sourcesOf(el.srcObject).includes(source))

// =============================================================================================
// 1. Receiver semantics
// =============================================================================================

describe('Room media: receiver semantics', () => {
  it('a two-track (audio+video) stream yields exactly one onPeerStream carrying both remote tracks', async () => {
    const mesh = await createMesh('rx-two-track', 2)
    const [A, B] = mesh.peers
    try {
      const a = makeTrack('audio')
      const v = makeTrack('video')
      A.room.addStream(makeStream([a, v]), { tag: 'cam' })
      await waitFor(() => {
        const [start] = streamEvents(B.log)
        return start && sourcesOf(start.stream).length === 2
      })
      await sleep(50)
      const events = streamEvents(B.log)
      assert.deepEqual(
        events.map((e) => [e.type, e.tag, e.peer]),
        [['start', 'cam', A.room.id]]
      )
      const remote = events[0].stream
      assert.deepEqual(new Set(sourcesOf(remote)), new Set([a, v]))
      assert.deepEqual(
        remote
          .getTracks()
          .map((t) => t.kind)
          .sort(),
        ['audio', 'video']
      )
      for (const t of remote.getTracks()) {
        assert.notEqual(t, a, 'receiver gets its own track objects')
        assert.notEqual(t, v)
      }
      await waitFor(() => remote.getTracks().every((t) => !t.muted))
    } finally {
      mesh.close()
    }
  })

  it('same-tag re-add of the same stream object after removeStream() yields end, then start on the reused m-section', async () => {
    const mesh = await createMesh('rx-readd', 2)
    const [A, B] = mesh.peers
    try {
      const a = makeTrack('audio')
      const S = makeStream([a])
      A.room.addStream(S, { tag: 'cam' })
      await waitFor(() => streamEvents(B.log).length === 1)
      const firstRemoteTrack = B.log.find((e) => e.type === 'start').stream.getTracks()[0]
      assert.equal(firstRemoteTrack._source, a)

      A.room.removeStream(S)
      await waitFor(() => streamEvents(B.log).length === 2)
      A.room.addStream(S, { tag: 'cam' })
      await waitFor(() => streamEvents(B.log).length === 3)
      await sleep(50)

      const events = streamEvents(B.log)
      assert.deepEqual(
        events.map((e) => [e.type, e.tag, e.id]),
        [
          ['start', 'cam', S.id],
          ['end', 'cam', S.id],
          ['start', 'cam', S.id]
        ]
      )
      const [active] = activeStreams(B.log, A.room.id)
      assert.equal(activeStreams(B.log, A.room.id).length, 1)
      assert.equal(active.getTracks().length, 1, 'only the re-added remote track is in the stream')
      const [track] = active.getTracks()
      // The re-add reuses the m-section its removal freed (negotiated idle), so it arrives on the
      // same receiver track, which unmutes again, inside the new stream.
      assert.equal(track, firstRemoteTrack, 're-add reuses the freed m-section')
      assert.equal(track._source, a)
      await waitFor(() => !track.muted)

      // Synchronous remove + re-add: whatever is announced comes as (end, start) pairs and
      // converges on exactly one stream carrying `a`.
      const before = streamEvents(B.log).length
      A.room.removeStream(S)
      A.room.addStream(S, { tag: 'cam' })
      await waitFor(() => {
        const t = streamEvents(B.log).slice(before)
        return t.length === 0 || t.at(-1).type === 'start'
      })
      await sleep(50)
      const tail = streamEvents(B.log).slice(before)
      assert.equal(tail.length % 2, 0, JSON.stringify(tail.map((e) => e.type)))
      for (let i = 0; i < tail.length; i += 2) {
        assert.deepEqual(
          tail.slice(i, i + 2).map((e) => [e.type, e.tag]),
          [
            ['end', 'cam'],
            ['start', 'cam']
          ]
        )
      }
      const now = activeStreams(B.log, A.room.id)
      assert.equal(now.length, 1)
      assert.deepEqual(sourcesOf(now[0]), [a])
    } finally {
      mesh.close()
    }
  })

  it('remove + re-add while replaceStreamTrack() is in flight converges to one stream carrying the re-added snapshot', async () => {
    const mesh = await createMesh('rx-replace-readd', 2)
    const [A, B] = mesh.peers
    try {
      const a1 = makeTrack('audio')
      const a2 = makeTrack('audio')
      const S = makeStream([a1])
      A.room.addStream(S, { tag: 'voice' })
      await waitFor(() => activeStreams(B.log, A.room.id).length === 1)

      const senderPc = mesh.pcBetween(A, B)
      const sender = senderPc.getSenders().find((s) => s.track === a1)
      assert.ok(sender)
      const orig = sender.replaceTrack.bind(sender)
      let done = false
      sender.replaceTrack = async (next) => {
        await orig(next)
        if (done) return
        done = true
        // The native swap succeeded; before Room sees it, remove and re-add the stream.
        A.room.removeStream(S)
        A.room.addStream(S, { tag: 'voice' })
      }
      const before = streamEvents(B.log).length
      await A.room.replaceStreamTrack(S, a1, a2)
      assert.ok(done, 'the swap reached the RTP sender')

      await waitFor(() => {
        const sending = senderPc
          .getSenders()
          .map((s) => s.track)
          .filter(Boolean)
        return sending.length === 1 && sending[0] === a1
      })
      await sleep(100)
      assert.notEqual(senderPc.connectionState, 'closed', 'the link survives')
      assert.deepEqual(S.getTracks(), [a1], "the caller's stream is never mutated")

      const tail = streamEvents(B.log).slice(before)
      assert.equal(tail.length % 2, 0, JSON.stringify(tail.map((e) => e.type)))
      for (let i = 0; i < tail.length; i += 2) {
        assert.deepEqual(
          tail.slice(i, i + 2).map((e) => [e.type, e.tag]),
          [
            ['end', 'voice'],
            ['start', 'voice']
          ]
        )
      }
      const active = activeStreams(B.log, A.room.id)
      assert.equal(active.length, 1)
      assert.deepEqual(sourcesOf(active[0]), [a1], 'one remote track, carrying the re-added A')
      await waitFor(() => active[0].getTracks().every((t) => !t.muted))
    } finally {
      mesh.close()
    }
  })

  for (const variant of ['synchronous', 'after end']) {
    it(`re-tag (${variant}) yields end(old tag) then start(new tag) on existing peers; late joiners only see the new tag`, async () => {
      const mesh = await createMesh(`rx-retag-${variant.replace(' ', '-')}`, 2)
      const [A, B] = mesh.peers
      try {
        const a = makeTrack('audio')
        const S = makeStream([a])
        A.room.addStream(S, { tag: 'old' })
        await waitFor(() => streamEvents(B.log).length === 1)
        A.room.removeStream(S)
        if (variant === 'after end') await waitFor(() => streamEvents(B.log).length === 2)
        A.room.addStream(S, { tag: 'new' })
        await waitFor(() => streamEvents(B.log).at(-1)?.tag === 'new')
        await sleep(50)
        assert.deepEqual(
          streamEvents(B.log).map((e) => [e.type, e.tag]),
          [
            ['start', 'old'],
            ['end', 'old'],
            ['start', 'new']
          ]
        )
        const [active] = activeStreams(B.log, A.room.id)
        assert.deepEqual(sourcesOf(active), [a])

        const C = mesh.join()
        await waitFor(mesh.allConnected, 5000)
        await waitFor(() => streamEvents(C.log, A.room.id).length === 1)
        await sleep(50)
        assert.deepEqual(
          streamEvents(C.log, A.room.id).map((e) => [e.type, e.tag]),
          [['start', 'new']]
        )
        assert.deepEqual(sourcesOf(activeStreams(C.log, A.room.id)[0]), [a])
      } finally {
        mesh.close()
      }
    })
  }

  it('a leaving peer: onPeerStreamEnd fires for each of its streams before onPeerLeave', async () => {
    const mesh = await createMesh('rx-leave-order', 3)
    const [A, B, C] = mesh.peers
    try {
      A.room.addStream(makeStream([makeTrack('audio')]), { tag: 'voice' })
      A.room.addStream(makeStream([makeTrack('video')]), { tag: 'screen' })
      await waitFor(() => [B, C].every((p) => activeStreams(p.log, A.room.id).length === 2))
      A.room.leave()
      for (const p of [B, C]) {
        await waitFor(() => p.log.some((e) => e.type === 'leave' && e.peer === A.room.id))
        const mine = p.log.filter((e) => e.peer === A.room.id)
        const leaveAt = mine.findIndex((e) => e.type === 'leave')
        const ends = mine.filter((e) => e.type === 'end')
        assert.equal(ends.length, 2, 'every stream ends')
        assert.deepEqual(ends.map((e) => e.tag).sort(), ['screen', 'voice'])
        for (const e of ends) assert.ok(mine.indexOf(e) < leaveAt, 'end before leave')
        assert.equal(
          mine.findIndex((e) => e.type === 'join'),
          0,
          'join first'
        )
      }
    } finally {
      mesh.close()
    }
  })

  it('3-peer targeted late attach during replaceStreamTrack(): only the peer whose addTrack() throws is dropped (media-error); others receive the new track', async () => {
    let failingPc = null
    const mesh = await createMesh('rx-late-attach-fail', 4, {
      hubOpts: { faults: { addTrack: (pc) => (pc === failingPc ? 'throw' : undefined) } }
    })
    const [S, P1, P2, P3] = mesh.peers
    try {
      const A = makeTrack('audio')
      const B = makeTrack('audio')
      const stream = makeStream([A])
      S.room.addStream(stream, { to: P1.room.id, tag: 'voice' })
      await waitFor(() => activeStreams(P1.log, S.room.id).length === 1)
      const p1Pc = mesh.pcBetween(S, P1)
      const p2Pc = mesh.pcBetween(S, P2)
      const p3Pc = mesh.pcBetween(S, P3)
      failingPc = p2Pc

      const p1Sender = p1Pc.getSenders().find((s) => s.track === A)
      const orig = p1Sender.replaceTrack.bind(p1Sender)
      let hooked = true
      p1Sender.replaceTrack = async (next) => {
        const res = await orig(next)
        if (hooked && next === B) {
          hooked = false
          // While P1's swap is in flight, attach the stream to P2 (fails) and P3.
          S.room.addStream(stream, { to: P2.room.id })
          S.room.addStream(stream, { to: P3.room.id })
        }
        return res
      }
      await S.room.replaceStreamTrack(stream, A, B)
      assert.equal(hooked, false)
      assert.ok(!liveSenderTracks(S.pcs).includes(A), 'nothing sends A once the swap settles')

      await waitFor(
        () =>
          S.errors.some((e) => e.code === 'media-error') &&
          p2Pc.connectionState === 'closed' &&
          p3Pc.getSenders().some((s) => s.track === B),
        5000
      )
      assert.notEqual(p1Pc.connectionState, 'closed', 'P1 stays connected')
      assert.notEqual(p3Pc.connectionState, 'closed', 'P3 stays connected')
      assert.equal(p1Sender.track, B)

      // Receivers: P1 kept its single stream (replaceTrack is invisible), P3 got one stream with B.
      await waitFor(() => activeStreams(P3.log, S.room.id).length === 1)
      assert.deepEqual(
        streamEvents(P1.log, S.room.id).map((e) => e.type),
        ['start']
      )
      assert.deepEqual(sourcesOf(activeStreams(P1.log, S.room.id)[0]), [B])
      assert.deepEqual(sourcesOf(activeStreams(P3.log, S.room.id)[0]), [B])

      // P2 reconnects (new pc, no fault) and receives B too.
      await waitFor(
        () => mesh.allConnected() && activeStreams(P2.log, S.room.id).length === 1,
        8000
      )
      assert.deepEqual(sourcesOf(activeStreams(P2.log, S.room.id)[0]), [B])
      await waitFor(() => liveSenderTracks(S.pcs).filter((t) => t === B).length === 3)
      assert.ok(!liveSenderTracks(S.pcs).includes(A))
      const mediaErrorPeers = S.errors.filter((e) => e.code === 'media-error').map((e) => e.peerId)
      for (const id of mediaErrorPeers) {
        if (id !== undefined) assert.equal(id, P2.room.id, 'only P2 was dropped')
      }
      assert.ok(
        !P1.log.some((e) => e.type === 'leave') && !P3.log.some((e) => e.type === 'leave'),
        'P1 and P3 never lost S'
      )
    } finally {
      mesh.close()
    }
  })

  it('renegotiation is in-band: media still flows both ways after the signaling bus stops delivering', async () => {
    let deliver = true
    const mesh = await createMesh('rx-in-band', 2, {
      busOpts: { transformSignal: (_from, _to, signal) => (deliver ? signal : null) }
    })
    const [A, B] = mesh.peers
    try {
      deliver = false
      const sentBefore = mesh.bus.sentSignals.length
      const offersBefore = [...A.pcs, ...B.pcs].reduce((n, pc) => n + pc.createdOffers.length, 0)
      const a = makeTrack('audio')
      const b = makeTrack('video')
      A.room.addStream(makeStream([a]), { tag: 'voice' })
      B.room.addStream(makeStream([b]), { tag: 'cam' })
      await waitFor(
        () =>
          activeStreams(B.log, A.room.id).length === 1 &&
          activeStreams(A.log, B.room.id).length === 1
      )
      assert.deepEqual(sourcesOf(activeStreams(B.log, A.room.id)[0]), [a])
      assert.deepEqual(sourcesOf(activeStreams(A.log, B.room.id)[0]), [b])
      assert.equal(streamEvents(B.log)[0].tag, 'voice')
      assert.equal(streamEvents(A.log)[0].tag, 'cam')
      const offersAfter = [...A.pcs, ...B.pcs].reduce((n, pc) => n + pc.createdOffers.length, 0)
      assert.ok(offersAfter > offersBefore, 'renegotiated')
      const signalsMeanwhile = mesh.bus.sentSignals.slice(sentBefore)
      assert.ok(
        !signalsMeanwhile.some((s) => s.signal?.kind === 'offer' || s.signal?.kind === 'answer'),
        'no offer/answer went through signaling'
      )
      const rtcFrames = [...A.pcs, ...B.pcs]
        .flatMap((pc) => pc.channels)
        .flatMap((ch) => ch.sentFrames)
        .filter((f) => typeof f === 'string' && f.startsWith(rtcPrefix))
      assert.ok(rtcFrames.length >= 2, 'offer/answer travelled over the data channel')
    } finally {
      mesh.close()
    }
  })
})

// =============================================================================================
// 2. Tags
// =============================================================================================

describe('Room media: stream tags', () => {
  it('broadcast, targeted and late-joiner recipients all see the correct meta.tag', async () => {
    const mesh = await createMesh('tags-recipients', 3)
    const [A, B, C] = mesh.peers
    try {
      const cam = makeStream([makeTrack('audio'), makeTrack('video')])
      const screen = makeStream([makeTrack('video')])
      const plain = makeStream([makeTrack('audio')])
      A.room.addStream(cam, { tag: 'cam' })
      A.room.addStream(screen, { to: B.room.id, tag: 'screen' })
      A.room.addStream(plain)
      const tagsOf = (p) =>
        activeStreams(p.log, A.room.id)
          .map((s) => streamEvents(p.log).find((e) => e.stream === s).tag ?? '(none)')
          .sort()
      await waitFor(() => tagsOf(B).length === 3 && tagsOf(C).length === 2)
      assert.deepEqual(tagsOf(B), ['(none)', 'cam', 'screen'])
      assert.deepEqual(tagsOf(C), ['(none)', 'cam'])

      const D = mesh.join()
      await waitFor(mesh.allConnected, 5000)
      await waitFor(() => tagsOf(D).length === 2)
      A.room.addStream(makeStream([makeTrack('audio')]), { to: D.room.id, tag: 'dm' })
      await waitFor(() => tagsOf(D).length === 3)
      await sleep(50)
      assert.deepEqual(tagsOf(D), ['(none)', 'cam', 'dm'])
      assert.deepEqual(tagsOf(B), ['(none)', 'cam', 'screen'])
      assert.deepEqual(tagsOf(C), ['(none)', 'cam'])
      for (const p of [B, C, D]) {
        assert.equal(streamEvents(p.log).filter((e) => e.type === 'end').length, 0)
        // The stream id the app sees is the sender's stream id.
        const camStream = activeStreams(p.log, A.room.id).find((s) => s.id === cam.id)
        assert.ok(camStream)
        assert.equal(sourcesOf(camStream).length, 2)
      }
    } finally {
      mesh.close()
    }
  })

  it('0-RTT (open room, offerer side) stream tags are hydrated before onPeerStream and visible from onPeerJoin', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus()
    const pubPcs = []
    let publisher
    const subs = [0, 1].map(() => {
      const sub = { joinView: null, events: [], pcs: [] }
      sub.room = joinRoom('tags-0rtt', {
        signaling: bus.signaling(),
        RTCPeerConnection: trackingPc(hub, sub.pcs)
      })
      sub.room.onPeerJoin((id) => {
        sub.events.push({ type: 'join', peer: id })
        if (id !== publisher?.id) return
        sub.joinView = getRoomRemoteStreams(sub.room)
          .filter(([peer]) => peer === id)
          .map(([peer, s, meta]) => [peer, s.id, meta.tag])
      })
      sub.room.onPeerStream((peer, s, meta) =>
        sub.events.push({ type: 'start', peer, id: s.id, tag: meta.tag })
      )
      return sub
    })
    // The publisher attaches 0-RTT media only as the offerer (lower id), so it needs a subscriber
    // with a higher id. Ids are random: rejoin with a fresh one until it has one (1 in 3 misses
    // each time). Adding subscribers until one is higher could take hundreds of rooms.
    for (;;) {
      pubPcs.length = 0
      publisher = joinRoom('tags-0rtt', {
        signaling: bus.signaling(),
        RTCPeerConnection: trackingPc(hub, pubPcs)
      })
      if (subs.some((s) => s.room.id > publisher.id)) break
      publisher.leave()
    }
    const fromPublisher = (sub) => sub.events.filter((e) => e.peer === publisher.id)
    const cam = makeStream([makeTrack('audio'), makeTrack('video')])
    const screen = makeStream([makeTrack('video')])
    publisher.addStream(cam, { tag: 'cam' })
    publisher.addStream(screen, { tag: 'screen' })
    try {
      await waitFor(
        () => subs.every((s) => fromPublisher(s).filter((e) => e.type === 'start').length === 2),
        15_000
      )
      const expected = [
        [cam.id, 'cam'],
        [screen.id, 'screen']
      ].sort()
      let zeroRtt = 0
      for (const sub of subs) {
        assert.equal(fromPublisher(sub)[0].type, 'join', 'onPeerJoin precedes onPeerStream')
        const starts = fromPublisher(sub)
          .filter((e) => e.type === 'start')
          .map((e) => [e.id, e.tag])
          .sort()
        assert.deepEqual(starts, expected)
        const pc = pubPcs.find(
          (p) => p.connectionState === 'connected' && sub.pcs.includes(hub.peerOf(p))
        )
        assert.ok(pc)
        if (sub.room.id > publisher.id) {
          zeroRtt++
          // The publisher's first offer to this peer already carried the media.
          const [firstOffer] = pc.createdOffers
          assert.ok(firstOffer?.includes('m=audio') && firstOffer.includes('m=video'))
          assert.ok(firstOffer.includes(`a=msid:${cam.id} `))
          // Streams that arrived with the initial offer are listed with final tags at join time.
          assert.deepEqual([...sub.joinView].map(([, id, tag]) => [id, tag]).sort(), expected)
        }
      }
      assert.ok(zeroRtt >= 1)
    } finally {
      publisher.leave()
      for (const s of subs) s.room.leave()
    }
  })
})

// =============================================================================================
// 3. Voice through a real Room
// =============================================================================================

describe('createVoice over a real Room', () => {
  it('plays only voice-tagged streams by default (no untagged camera or mic audio)', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-strict-default', 2)
      const [A, B] = mesh.peers
      const tagged = makeTrack('audio')
      const untaggedMic = makeTrack('audio')
      const camMic = makeTrack('audio')
      A.room.addStream(makeStream([tagged]), { tag: 'voice' })
      A.room.addStream(makeStream([untaggedMic]))
      A.room.addStream(makeStream([camMic, makeTrack('video')]))
      const voice = createVoice(B.room, voiceOpts)
      try {
        await waitFor(() => elementsCarrying(env, tagged).length === 1)
        await sleep(50)
        assert.equal(env.liveElements().length, 1)
        assert.equal(elementsCarrying(env, untaggedMic).length, 0)
        assert.equal(elementsCarrying(env, camMic).length, 0)
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })

  it('strictStreamTag: false never plays an untagged camera stream, even when its video arrives later', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-untagged-video', 2)
      const [A, B] = mesh.peers
      const voice = createVoice(B.room, { ...voiceOpts, strictStreamTag: false })
      try {
        // Free an audio m-section only, so the camera's video add is deferred: B receives the
        // stream audio-first and its video joins later.
        const old = makeStream([makeTrack('video')])
        A.room.addStream(old)
        await waitFor(() => streamEvents(B.log).length === 1)
        const mic = makeTrack('audio')
        const cam = makeStream([mic, makeTrack('video')])
        A.room.removeStream(old)
        A.room.addStream(cam)
        await waitFor(() => {
          const [active] = activeStreams(B.log, A.room.id)
          return active?.getVideoTracks().length === 1 && active.id === cam.id
        })
        await sleep(50)
        assert.equal(elementsCarrying(env, mic).length, 0)
        assert.deepEqual(voice.remotePeers, [])
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })

  it('getSnapshot() and its array getters are stable until something changes', async () => {
    await withVoiceEnv(async () => {
      const mesh = await createMesh('voice-snapshot', 2)
      const [A, B] = mesh.peers
      A.room.addStream(makeStream([makeTrack('audio')]), { tag: 'voice' })
      const voice = createVoice(B.room, voiceOpts)
      try {
        await waitFor(() => voice.remotePeers.length === 1)
        const s1 = voice.getSnapshot()
        assert.equal(voice.getSnapshot(), s1)
        for (const key of ['remotePeers', 'speakingPeers', 'mutedPeers', 'peerVolumes']) {
          assert.equal(voice[key], voice[key], key)
          assert.equal(voice[key], s1[key], key)
        }
        voice.setVolume(voice.volume) // no-op
        assert.equal(voice.getSnapshot(), s1)
        voice.setPeerMuted(A.room.id, true)
        const s2 = voice.getSnapshot()
        assert.notEqual(s2, s1)
        assert.deepEqual(s2.mutedPeers, [A.room.id])
        assert.equal(s2.remotePeers, s1.remotePeers, 'unchanged fields keep their identity')
        assert.equal(s2.peerVolumes, s1.peerVolumes)
        voice.setPeerVolume(A.room.id, 0.5)
        const s3 = voice.getSnapshot()
        assert.notEqual(s3.peerVolumes, s2.peerVolumes)
        assert.equal(s3.mutedPeers, s2.mutedPeers)
        // onChange delivers the very object getSnapshot() returns.
        const seen = []
        voice.onChange((snap) => seen.push(snap === voice.getSnapshot()))
        voice.setDeafened(true)
        await waitFor(() => seen.length === 1)
        assert.deepEqual(seen, [true])
        // useSyncExternalStore: two reads without a change are identical.
        assert.equal(voice.getSnapshot(), voice.getSnapshot())
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })

  it('closes with the room; works on an already closed room; close() inside a listener is safe', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-lifecycle', 2)
      const [A, B] = mesh.peers
      A.room.addStream(makeStream([makeTrack('audio')]), { tag: 'voice' })
      const made = []
      env.setGetUserMedia(micDevices(made))
      const voice = createVoice(B.room, voiceOpts)
      await waitFor(() => voice.remotePeers.length === 1)
      assert.equal(await voice.startMic(), 'live')
      let calls = 0
      voice.onChange(() => {
        calls++
        voice.close()
      })
      voice.setDeafened(true)
      await waitFor(() => calls === 1)
      await sleep(20)
      assert.equal(calls, 1, 'nothing after close()')
      assert.equal(made[0].readyState, 'ended')
      assert.equal(env.liveElements().length, 0)
      B.room.leave() // after voice.close(): no double close, no throw

      const other = createVoice(A.room, voiceOpts)
      A.room.leave()
      assert.equal(other.micStatus, 'off')
      assert.equal(await other.startMic(), 'off')
      const closedRoomVoice = createVoice(A.room, voiceOpts)
      assert.equal(closedRoomVoice.micStatus, 'off')
      assert.deepEqual(closedRoomVoice.remotePeers, [])
      closedRoomVoice.close()
      mesh.close()
    })
  })

  it('a mic track the UA ends is unpublished by Room; voice reports ended without an error', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-ended', 2)
      const [A, B] = mesh.peers
      const made = []
      env.setGetUserMedia(micDevices(made))
      const voice = createVoice(A.room, voiceOpts)
      try {
        assert.equal(await voice.startMic(), 'live')
        await waitFor(() => streamEvents(B.log).length === 1)
        made[0].emitEnded()
        await waitFor(() => streamEvents(B.log).length === 2)
        assert.equal(voice.micStatus, 'off')
        assert.equal(voice.getSnapshot().micStopReason, 'ended')
        assert.equal(voice.micError, null)
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })

  it('both tracks end while a device switch is in flight: ended, no micError, nothing published', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-ended-swap', 2)
      const [A, B] = mesh.peers
      const made = []
      env.setGetUserMedia(micDevices(made))
      const voice = createVoice(A.room, voiceOpts)
      try {
        assert.equal(await voice.startMic(), 'live')
        await waitFor(() => streamEvents(B.log).length === 1)
        const original = A.room.replaceStreamTrack
        A.room.replaceStreamTrack = (stream, oldTrack, newTrack) => {
          const result = original.call(A.room, stream, oldTrack, newTrack)
          oldTrack.emitEnded()
          newTrack.emitEnded()
          return result
        }
        try {
          await voice.switchDevice('mic-2')
        } finally {
          A.room.replaceStreamTrack = original
        }
        await waitFor(() => voice.micStatus === 'off')
        assert.equal(voice.getSnapshot().micStopReason, 'ended')
        assert.equal(voice.micError, null)
        await waitFor(() => streamEvents(B.log).length === 2)
        assert.deepEqual(getRoomRemoteStreams(B.room), [])
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })

  it("startMic() past the per-peer track limit reports Room's reason and releases the mic", async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-track-cap', 2)
      const [A] = mesh.peers
      const made = []
      env.setGetUserMedia(micDevices(made))
      for (let i = 0; i < 16; i++) A.room.addStream(makeStream([makeTrack('audio')]))
      const voice = createVoice(A.room, voiceOpts)
      try {
        const result = await voice.startMic()
        assert.notEqual(result, 'live')
        assert.equal(voice.micError?.code, 'unknown')
        assert.match(voice.micError?.message ?? '', /Too many tracks published to one peer/)
        assert.equal(made[0]?.readyState, 'ended', 'the acquired mic is released')
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })

  it('createVoice() created inside onPeerJoin hydrates already-announced 0-RTT tagged streams exactly once (and ignores screen)', async () => {
    await withVoiceEnv(async (env) => {
      const hub = createFakeWebRtcHub()
      const bus = createMemoryBus()
      // Pick a publisher with a low id (offerer towards most peers) so a few subscribers are
      // enough to have peers on both sides of it; rejected candidates leave before anyone joins.
      let publisher
      for (;;) {
        publisher = joinRoom('voice-hydrate', {
          signaling: bus.signaling(),
          RTCPeerConnection: hub.FakeRTCPeerConnection
        })
        if (publisher.id < '4') break
        publisher.leave()
      }
      const voiceTrack = makeTrack('audio')
      const screenAudio = makeTrack('audio')
      publisher.addStream(makeStream([voiceTrack]), { tag: 'voice' })
      publisher.addStream(makeStream([screenAudio, makeTrack('video')]), { tag: 'screen' })
      const subs = []
      try {
        while (
          subs.length < 8 &&
          (subs.length < 2 || subs.every((s) => s.room.id < publisher.id))
        ) {
          const sub = { voices: [], hydratedAtJoin: null }
          sub.room = joinRoom('voice-hydrate', {
            signaling: bus.signaling(),
            RTCPeerConnection: hub.FakeRTCPeerConnection
          })
          sub.room.onPeerJoin(() => {
            if (sub.voices.length > 0) return
            const before = env.elements.length
            sub.voices.push(createVoice(sub.room, voiceOpts))
            sub.hydratedAtJoin = env.elements.length - before
          })
          subs.push(sub)
        }
        await waitFor(
          () => subs.every((s) => elementsCarrying(env, voiceTrack).length === subs.length),
          5000
        )
        await sleep(80)
        for (const sub of subs) {
          const [voice] = sub.voices
          assert.deepEqual(voice.remotePeers, [publisher.id])
          if (sub.room.id > publisher.id) {
            assert.equal(sub.hydratedAtJoin, 1, '0-RTT stream hydrated synchronously at creation')
          }
        }
        assert.equal(elementsCarrying(env, voiceTrack).length, subs.length, 'exactly one per sub')
        assert.equal(elementsCarrying(env, screenAudio).length, 0, "'screen' is never played")
        assert.equal(env.liveElements().length, subs.length)
        for (const el of env.liveElements()) {
          assert.equal(el.paused, false)
          assert.equal(el.autoplay, true)
          assert.equal(el.hidden, true)
        }
        for (const sub of subs) sub.voices[0].close()
        assert.equal(env.liveElements().length, 0)
      } finally {
        publisher.leave()
        for (const s of subs) s.room.leave()
      }
    })
  })

  for (const muted of [true, false]) {
    it(`setMuted(${muted}) during an in-flight switchDevice() leaves the new device on the RTP sender with enabled = ${!muted}`, async () => {
      await withVoiceEnv(async (env) => {
        const mesh = await createMesh(`voice-mute-swap-${muted}`, 2)
        const [A, B] = mesh.peers
        const made = []
        env.setGetUserMedia(micDevices(made))
        const voice = createVoice(A.room, { ...voiceOpts, deviceId: 'mic-1' })
        try {
          assert.equal(await voice.startMic(), 'live')
          if (!muted) voice.setMuted(true)
          await waitFor(() => activeStreams(B.log, A.room.id).length === 1)
          const [remote] = activeStreams(B.log, A.room.id)
          const first = made[0]
          assert.deepEqual(sourcesOf(remote), [first])
          assert.equal(first.enabled, !muted ? false : true)

          // Pause the swap inside Room, flip the mute intent, then let it finish.
          const orig = A.room.replaceStreamTrack.bind(A.room)
          let enter
          let release
          const entered = new Promise((r) => (enter = r))
          const gate = new Promise((r) => (release = r))
          A.room.replaceStreamTrack = async (...args) => {
            enter()
            await gate
            return orig(...args)
          }
          const swap = voice.switchDevice('mic-2')
          await entered
          voice.setMuted(muted)
          release()
          assert.equal(await swap, muted ? 'muted' : 'live')
          const second = made[1]
          assert.ok(second && second !== first)
          assert.equal(second.enabled, !muted, 'the new track carries the mute intent')
          assert.equal(first.readyState, 'ended', 'the old mic is released')

          // The receiver's remote track now carries the new track (no new stream announced).
          await waitFor(() => sourcesOf(remote)[0] === second)
          assert.equal(streamEvents(B.log).length, 1)
          assert.deepEqual(
            liveSenderTracks(A.pcs).map((t) => [t, t.enabled]),
            [[second, !muted]]
          )
          assert.equal(voice.micStatus, muted ? 'muted' : 'live')
        } finally {
          voice.close()
          mesh.close()
        }
      })
    })
  }

  it('switchDevice() is a pure replaceTrack: zero createOffer() calls and zero rtc frames', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-switch-zero-reneg', 2)
      const [A, B] = mesh.peers
      const made = []
      env.setGetUserMedia(micDevices(made))
      const voiceA = createVoice(A.room, voiceOpts)
      const voiceB = createVoice(B.room, voiceOpts)
      try {
        assert.equal(await voiceA.startMic(), 'live')
        await waitFor(() => elementsCarrying(env, made[0]).length === 1)
        await sleep(50)
        const allPcs = [...A.pcs, ...B.pcs]
        const offers = () => allPcs.reduce((n, pc) => n + pc.createdOffers.length, 0)
        const rtcFrames = () =>
          allPcs
            .flatMap((pc) => pc.channels)
            .flatMap((ch) => ch.sentFrames)
            .filter((f) => typeof f === 'string' && f.startsWith(rtcPrefix)).length
        const offersBefore = offers()
        const framesBefore = rtcFrames()

        assert.equal(await voiceA.switchDevice('mic-x'), 'live')
        // Rapid overlapping switches as well.
        const [s1, s2] = await Promise.all([
          voiceA.switchDevice('mic-y'),
          voiceA.switchDevice('mic-z')
        ])
        assert.equal(s2, 'live')
        assert.ok(['live', 'muted'].includes(s1))
        const last = made.at(-1)
        assert.equal(voiceA.deviceId, 'mic-z')
        await waitFor(() => elementsCarrying(env, last).length === 1)
        await sleep(80)
        assert.equal(offers(), offersBefore, 'no createOffer()')
        assert.equal(rtcFrames(), framesBefore, "no 'meshpost/1/rtc:' frames")
        assert.deepEqual(liveSenderTracks(A.pcs), [last])
        assert.equal(streamEvents(B.log).length, 1, 'receiver keeps the same stream')
        for (const t of made.slice(0, -1)) assert.equal(t.readyState, 'ended')
      } finally {
        voiceA.close()
        voiceB.close()
        mesh.close()
      }
    })
  })

  it('plays at most 4 remote voice streams per peer, including streams announced before createVoice()', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-cap', 2)
      const [A, B] = mesh.peers
      try {
        const tracks = Array.from({ length: 5 }, () => makeTrack('audio'))
        const streams = tracks.map((t) => makeStream([t]))
        for (const s of streams) A.room.addStream(s, { tag: 'voice' })
        await waitFor(() => activeStreams(B.log, A.room.id).length === 5)
        const voice = createVoice(B.room, voiceOpts)
        try {
          assert.equal(env.liveElements().length, 4)
          assert.deepEqual(voice.remotePeers, [A.room.id])
          const extra = makeTrack('audio')
          A.room.addStream(makeStream([extra]), { tag: 'voice' })
          await waitFor(() => activeStreams(B.log, A.room.id).length === 6)
          await sleep(30)
          assert.equal(env.liveElements().length, 4, 'cap holds for later streams')
          // Ending a played stream frees its element; a stream announced later fills the slot.
          const playing = env.liveElements()[0]
          const idx = tracks.indexOf(sourcesOf(playing.srcObject)[0])
          assert.ok(idx >= 0)
          A.room.removeStream(streams[idx])
          await waitFor(() => playing.removed)
          assert.equal(env.liveElements().length, 3)
          const later = makeTrack('audio')
          A.room.addStream(makeStream([later]), { tag: 'voice' })
          await waitFor(() => elementsCarrying(env, later).length === 1)
          assert.equal(env.liveElements().length, 4)
        } finally {
          voice.close()
        }
        assert.equal(env.liveElements().length, 0)
      } finally {
        mesh.close()
      }
    })
  })

  it('room.leave() auto-closes voice: mic off, tracks stopped, elements removed, no further onChange', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-leave', 2)
      const [A, B] = mesh.peers
      const made = []
      env.setGetUserMedia(micDevices(made))
      const voiceA = createVoice(A.room, voiceOpts)
      const voiceB = createVoice(B.room, voiceOpts)
      try {
        assert.equal(await voiceA.startMic(), 'live')
        const micA = made[0]
        assert.equal(await voiceB.startMic(), 'live')
        await waitFor(() => env.liveElements().length === 2)
        const changes = []
        voiceA.onChange((s) => changes.push(s))
        A.room.leave()
        assert.equal(voiceA.micStatus, 'off')
        assert.equal(micA.readyState, 'ended', "A's mic track is stopped")
        assert.ok(micA.stopCalls >= 1)
        // A's element (playing B) is gone; voice API is inert.
        await waitFor(() => env.liveElements().length === 0, 3000)
        voiceA.setMuted(true)
        voiceA.setDeafened(true)
        assert.equal(await voiceA.startMic(), 'off')
        await sleep(30)
        assert.equal(changes.length, 0, 'no onChange after the room closed')
        // B saw A leave and stopped playing it; B's own mic is unaffected.
        assert.deepEqual(voiceB.remotePeers, [])
        assert.equal(voiceB.micStatus, 'live')
      } finally {
        voiceA.close()
        voiceB.close()
        mesh.close()
      }
    })
  })

  it('deafen, per-peer mute and per-peer volume apply to the right audio elements; speaking detection follows the right peer', async () => {
    await withVoiceEnv(
      async (env) => {
        const mesh = await createMesh('voice-mixer', 3)
        const [A, B, C] = mesh.peers
        const fromA = makeTrack('audio')
        const fromC = makeTrack('audio')
        fromA.loud = true
        A.room.addStream(makeStream([fromA]), { tag: 'voice' })
        C.room.addStream(makeStream([fromC]), { tag: 'voice' })
        const voice = createVoice(B.room, { autoUnlock: false, speakingIntervalMs: 50 })
        try {
          await waitFor(
            () =>
              elementsCarrying(env, fromA).length === 1 && elementsCarrying(env, fromC).length === 1
          )
          const [elA] = elementsCarrying(env, fromA)
          const [elC] = elementsCarrying(env, fromC)
          assert.deepEqual([...voice.remotePeers].sort(), [A.room.id, C.room.id].sort())
          assert.equal(elA.muted, false)
          assert.equal(elC.muted, false)

          voice.setPeerMuted(A.room.id, true)
          assert.equal(elA.muted, true)
          assert.equal(elC.muted, false)
          voice.setDeafened(true)
          assert.equal(elA.muted, true)
          assert.equal(elC.muted, true)
          voice.setDeafened(false)
          assert.equal(elA.muted, true, 'per-peer mute survives undeafen')
          assert.equal(elC.muted, false)
          voice.setPeerMuted(A.room.id, false)
          assert.equal(elA.muted, false)

          voice.setVolume(0.5)
          voice.setPeerVolume(C.room.id, 0.5)
          assert.equal(elA.volume, 0.5)
          assert.equal(elC.volume, 0.25)
          assert.deepEqual(voice.peerVolumes, { [C.room.id]: 0.5 })

          await waitFor(() => voice.speakingPeers.includes(A.room.id), 2000)
          assert.ok(!voice.speakingPeers.includes(C.room.id))
          assert.equal(env.contexts.length, 1, 'one shared AudioContext')

          // A new stream from C later inherits C's settings.
          const fromC2 = makeTrack('audio')
          voice.setPeerMuted(C.room.id, true)
          C.room.addStream(makeStream([fromC2]), { tag: 'voice' })
          await waitFor(() => elementsCarrying(env, fromC2).length === 1)
          const [elC2] = elementsCarrying(env, fromC2)
          assert.equal(elC2.muted, true)
          assert.equal(elC2.volume, 0.25)
        } finally {
          voice.close()
          mesh.close()
        }
        assert.equal(env.contexts[0].closed, true, 'AudioContext closed with voice')
      },
      { audioContext: true }
    )
  })

  it("voice ignores 'screen'-tagged audio, and plays untagged and 'voice' audio", async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-tag-filter', 2)
      const [A, B] = mesh.peers
      const voice = createVoice(B.room, voiceOpts)
      try {
        const screenAudio = makeTrack('audio')
        A.room.addStream(makeStream([screenAudio, makeTrack('video')]), { tag: 'screen' })
        await waitFor(() => activeStreams(B.log, A.room.id).length === 1)
        await sleep(30)
        assert.equal(env.liveElements().length, 0)
        assert.deepEqual(voice.remotePeers, [])
        const voiceAudio = makeTrack('audio')
        A.room.addStream(makeStream([voiceAudio]), { tag: 'voice' })
        await waitFor(() => elementsCarrying(env, voiceAudio).length === 1)
        assert.equal(elementsCarrying(env, screenAudio).length, 0)
        assert.deepEqual(voice.remotePeers, [A.room.id])
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })

  it('a stream whose video reaches the receiver before its audio still gets its audio played', async () => {
    await withVoiceEnv(async (env) => {
      const mesh = await createMesh('voice-video-first', 2)
      const [A, B] = mesh.peers
      const voice = createVoice(B.room, voiceOpts)
      try {
        // Two local publications under ONE stream id: the video goes out first, the audio in a
        // later renegotiation, so the receiver's remote stream is announced on its video track
        // and only later gains audio (addtrack).
        const video = makeTrack('video')
        const audio = makeTrack('audio')
        A.room.addStream(makeStream([video], 'av-1'), { tag: 'voice' })
        await waitFor(() => activeStreams(B.log, A.room.id).length === 1)
        const [remote] = activeStreams(B.log, A.room.id)
        assert.deepEqual(sourcesOf(remote), [video])
        await sleep(30)
        assert.equal(env.liveElements().length, 0, 'no audio yet')
        A.room.addStream(makeStream([audio], 'av-1'), { tag: 'voice' })
        await waitFor(() => sourcesOf(remote).includes(audio))
        await waitFor(() => elementsCarrying(env, audio).length === 1)
        assert.equal(env.liveElements()[0].srcObject, remote)
        assert.deepEqual(voice.remotePeers, [A.room.id])
        assert.equal(streamEvents(B.log).length, 1, 'still one announced stream')
      } finally {
        voice.close()
        mesh.close()
      }
    })
  })
})

// =============================================================================================
// 4. Remote stream identity
// =============================================================================================

describe('Room media: remote stream identity', () => {
  for (const freshRemoteStreams of [false, true]) {
    it(`a stream id reused by a new publication yields end then start (freshRemoteStreams=${freshRemoteStreams})`, async () => {
      const mesh = await createMesh(`identity-${freshRemoteStreams}`, 2, {
        hubOpts: { freshRemoteStreams }
      })
      const [A, B] = mesh.peers
      try {
        // (a) Plain remove, then re-add of the same object after the end was observed.
        const a1 = makeTrack('audio')
        const S1 = makeStream([a1], 'shared-id')
        A.room.addStream(S1, { tag: 'cam' })
        await waitFor(() => streamEvents(B.log).length === 1)
        const firstRemote = streamEvents(B.log)[0].stream
        A.room.removeStream(S1)
        await waitFor(() => streamEvents(B.log).length === 2)
        A.room.addStream(S1, { tag: 'cam' })
        await waitFor(() => streamEvents(B.log).length === 3)
        const secondRemote = streamEvents(B.log)[2].stream
        if (freshRemoteStreams) {
          assert.notEqual(secondRemote, firstRemote, 'Chromium: a new MediaStream object')
        } else {
          assert.equal(secondRemote, firstRemote, 'spec fake: one object per id per connection')
        }
        assert.deepEqual(sourcesOf(secondRemote), [a1])

        // (b) Synchronous swap to a NEW local stream object with the same id and a new track.
        const a2 = makeTrack('audio')
        const S2 = makeStream([a2], 'shared-id')
        A.room.removeStream(S1)
        A.room.addStream(S2, { tag: 'cam' })
        await waitFor(() => {
          const active = activeStreams(B.log, A.room.id)
          return active.length === 1 && sourcesOf(active[0]).join() === [a2].join()
        })
        await sleep(80)
        const tail = streamEvents(B.log).slice(3)
        assert.deepEqual(
          tail.map((e) => [e.type, e.tag, e.id]),
          [
            ['end', 'cam', 'shared-id'],
            ['start', 'cam', 'shared-id']
          ]
        )
        assert.equal(tail[0].stream, secondRemote)
        if (freshRemoteStreams) assert.notEqual(tail[1].stream, secondRemote)
        const [active] = activeStreams(B.log, A.room.id)
        assert.deepEqual(sourcesOf(active), [a2], 'exactly the new track')
        await waitFor(() => active.getTracks().every((t) => !t.muted))
      } finally {
        mesh.close()
      }
    })
  }
})
