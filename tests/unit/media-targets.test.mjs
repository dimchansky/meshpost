// Targeted publications (addStream(stream, { to })) and room membership (room.peers vs events)
// over real Rooms on the fake hub.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom } from '../../dist/room.js'
import { createIdentity } from '../../dist/identity.js'
import { createVoice } from '../../dist/voice.js'
import {
  countMediaSections,
  createFakeWebRtcHub,
  createMemoryBus,
  FakeMediaStream,
  makeFakeStream,
  makeFakeTrack,
  waitFor
} from './helpers/fake-webrtc.mjs'
import { events, pair } from './helpers/room-pair.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Run `fn` with crypto.randomUUID() returning `id` once (a peer reusing another's peer ID). */
function withPeerId(id, fn) {
  const original = crypto.randomUUID
  let used = false
  crypto.randomUUID = () => {
    if (used) return original.call(crypto)
    used = true
    return id
  }
  try {
    return fn()
  } finally {
    crypto.randomUUID = original
  }
}

const streamsOf = (log, who, sid) =>
  log.filter((e) => e.who === who && e.ev === 'stream' && e.sid === sid)
const offersFrom = (bus, from) =>
  bus.sentSignals.filter((s) => s.from === from && s.signal.kind === 'offer')

describe('room.peers matches onPeerJoin / onPeerLeave', () => {
  it('a room-full report never shows a peer whose join has not fired; leave() in it pairs join and leave', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus()
    const opts = (extra = {}) => ({
      password: 'pw',
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling(),
      ...extra
    })
    const seen = []
    const log = []
    const A = joinRoom('membership-full', opts({ maxPeers: 1 }))
    A.onPeerJoin((id) => log.push(['join', id, A.peers.includes(id)]))
    A.onPeerLeave((id) => log.push(['leave', id, A.peers.includes(id)]))
    A.onError((e) => {
      if (e.code !== 'room-full') return
      const joinedIds = log.filter(([ev]) => ev === 'join').map(([, id]) => id)
      seen.push(A.peers.every((id) => joinedIds.includes(id)))
      A.leave()
    })
    const B = joinRoom('membership-full', opts())
    const C = joinRoom('membership-full', opts())
    try {
      await waitFor(() => seen.length > 0 || log.length >= 2, 5000)
      await sleep(50)
      assert.ok(seen.every(Boolean), 'room.peers only holds joined peers')
      for (const [ev, id, inPeers] of log) {
        if (ev === 'join') assert.equal(inPeers, true, 'joined peer is in room.peers')
        else {
          assert.equal(inPeers, false, 'left peer is not in room.peers')
          assert.ok(
            log.some(([e, i]) => e === 'join' && i === id),
            'no leave without a join'
          )
        }
      }
    } finally {
      A.leave()
      B.leave()
      C.leave()
    }
  })
})

describe('addStream({ to }): identity-bound targets', () => {
  it('rejects non-UUID targets and registers nothing for peers that are not joined', async () => {
    const p = await pair('targets-validate')
    try {
      const s = makeFakeStream('t-validate', 'audio')
      assert.throws(() => p.A.addStream(s, { to: 'not-a-peer-id' }), /Invalid target peer ID/)
      assert.equal(p.A.addStream(s, { to: crypto.randomUUID() }), false)
      for (let i = 0; i < 1000; i++) {
        p.A.addStream(makeFakeStream(`t-x-${i}`, 'audio'), { to: crypto.randomUUID() })
      }
      // Nothing was registered: a full broadcast budget is still available.
      for (let i = 0; i < 16; i++) p.A.addStream(makeFakeStream(`t-b-${i}`, 'audio'))
      await waitFor(() => events(p.log, 'B', 'stream').length === 16, 5000)
      await sleep(30)
      assert.equal(events(p.log, 'B', 'stream').length, 16)
    } finally {
      p.close()
    }
  })

  it('a target survives a transient reconnect, and never rides the 0-RTT offer', async () => {
    const p = await pair('targets-flap', { password: null, aOffers: true })
    try {
      const s = makeFakeStream('t-flap', 'audio')
      assert.equal(p.A.addStream(s, { to: p.B.id }), true)
      await waitFor(() => streamsOf(p.log, 'B', s.id).length === 1, 10_000)
      const offersBefore = offersFrom(p.bus, p.A.id).length
      p.hub.kill(p.pcs.A.at(-1))
      await waitFor(() => events(p.log, 'B', 'leave').length === 1, 10_000)
      await waitFor(() => events(p.log, 'B', 'join').length === 2, 10_000)
      await waitFor(() => streamsOf(p.log, 'B', s.id).length === 2, 5000)
      const redial = offersFrom(p.bus, p.A.id).slice(offersBefore)
      assert.ok(redial.length >= 1)
      for (const { signal } of redial) {
        assert.equal(countMediaSections(signal.sdp).audio ?? 0, 0, 'targeted media is not 0-RTT')
      }
    } finally {
      p.close()
    }
  })

  it('a peer returning under the same peer ID with another identity does not get the target', async () => {
    const [idA, idB, idImpostor] = await Promise.all([
      createIdentity(),
      createIdentity(),
      createIdentity()
    ])
    // A dials (a reused peer ID cannot continue the old link's attempt numbers as offerer).
    const p = await pair('targets-identity', {
      connectTimeoutMs: 15_000,
      password: null,
      aOffers: true,
      roomOpts: { A: { identity: idA }, B: { identity: idB } }
    })
    let impostor
    try {
      const s = makeFakeStream('t-identity', 'audio')
      assert.equal(p.A.addStream(s, { to: p.B.id }), true)
      await waitFor(() => streamsOf(p.log, 'B', s.id).length === 1, 10_000)
      // B disappears without a leave the room can see; the same peer ID comes back as someone else.
      p.bus.freezeRoster()
      p.hub.vanish(p.pcs.B.at(-1))
      await waitFor(() => events(p.log, 'A', 'leave').length === 1, 10_000)
      p.B.leave()
      impostor = withPeerId(p.B.id, () => p.mk('B2', { identity: idImpostor }))
      p.bus.thawRoster()
      await waitFor(
        () =>
          p.log.some((e) => e.who === 'A' && e.ev === 'join' && e.id === p.B.id && e.at > 0) &&
          events(p.log, 'B2', 'join').length === 1,
        10_000
      )
      await sleep(100)
      assert.equal(p.A.peerUserId(p.B.id), idImpostor.userId)
      assert.equal(streamsOf(p.log, 'B2', s.id).length, 0, 'impostor never receives the target')
      // A can still target the new peer explicitly.
      assert.equal(p.A.addStream(s, { to: p.B.id }), true)
      await waitFor(() => streamsOf(p.log, 'B2', s.id).length === 1, 10_000)
    } finally {
      impostor?.leave()
      p.close()
    }
  })

  it('a leave the peer announced ends its targets', async () => {
    const p = await pair('targets-remote-leave', { password: null, aOffers: true })
    let again
    try {
      const s = makeFakeStream('t-leave', 'audio')
      assert.equal(p.A.addStream(s, { to: p.B.id }), true)
      await waitFor(() => streamsOf(p.log, 'B', s.id).length === 1, 10_000)
      p.bus.freezeRoster() // only the in-band leave notice tells A
      p.B.leave()
      await waitFor(() => events(p.log, 'A', 'leave').length === 1, 5000)
      again = withPeerId(p.B.id, () => p.mk('B2'))
      p.bus.thawRoster()
      await waitFor(() => events(p.log, 'B2', 'join').length === 1, 10_000)
      await sleep(100)
      assert.equal(streamsOf(p.log, 'B2', s.id).length, 0)
    } finally {
      again?.leave()
      p.close()
    }
  })
})

describe('remote tracks without a stream (msid)', () => {
  it('are ignored: no synthetic stream that the peer could never end', async () => {
    const previous = globalThis.MediaStream
    globalThis.MediaStream = FakeMediaStream // the old fallback built `new MediaStream([track])`
    const stripMsid = (from, to, signal) =>
      signal.kind === 'offer'
        ? { ...signal, sdp: signal.sdp.replace(/a=msid:\S+ /g, 'a=msid:- ') }
        : signal
    let p
    try {
      p = await pair('msid-less', {
        password: null,
        aOffers: true,
        busOpts: { transformSignal: stripMsid },
        beforeJoin: (A) => A.addStream(makeFakeStream('no-msid', 'audio'))
      })
      await sleep(100)
      assert.equal(events(p.log, 'B', 'stream').length, 0)
      assert.equal(events(p.log, 'B', 'error').length, 0)
      assert.ok(p.B.peers.includes(p.A.id))
    } finally {
      p?.close()
      globalThis.MediaStream = previous
    }
  })
})

describe('createVoice({ to }): the microphone stays bound to its target identity', () => {
  it('re-sends after a reconnect, never to another identity under the same peer ID', async () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    let micSeq = 0
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () =>
            new FakeMediaStream(`mic-${++micSeq}`, [makeFakeTrack(`mic-track-${micSeq}`, 'audio')])
        }
      }
    })
    const [idA, idB, idImpostor] = await Promise.all([
      createIdentity(),
      createIdentity(),
      createIdentity()
    ])
    const p = await pair('voice-target-identity', {
      connectTimeoutMs: 15_000,
      password: null,
      aOffers: true,
      roomOpts: { A: { identity: idA }, B: { identity: idB } }
    })
    let impostor
    const voice = createVoice(p.A, { to: p.B.id, speakingDetection: false, autoUnlock: false })
    try {
      assert.equal(await voice.startMic(), 'live')
      await waitFor(() => streamsOf(p.log, 'B', 'mic-1').length === 1, 10_000)
      // A transient reconnect: the same identity gets the microphone again.
      p.hub.kill(p.pcs.A.at(-1))
      await waitFor(() => streamsOf(p.log, 'B', 'mic-1').length === 2, 10_000)
      // The peer ID comes back under another identity: it never gets the microphone.
      p.bus.freezeRoster()
      p.hub.vanish(p.pcs.B.at(-1))
      await waitFor(() => events(p.log, 'A', 'leave').length === 2, 10_000)
      p.B.leave()
      impostor = withPeerId(p.B.id, () => p.mk('B2', { identity: idImpostor }))
      p.bus.thawRoster()
      await waitFor(() => events(p.log, 'B2', 'join').length === 1, 10_000)
      await sleep(150)
      assert.equal(p.A.peerUserId(p.B.id), idImpostor.userId)
      assert.equal(events(p.log, 'B2', 'stream').length, 0)
      assert.equal(voice.micStatus, 'live')
    } finally {
      voice.close()
      impostor?.leave()
      p.close()
      if (saved) Object.defineProperty(globalThis, 'navigator', saved)
      else delete globalThis.navigator
    }
  })
})
