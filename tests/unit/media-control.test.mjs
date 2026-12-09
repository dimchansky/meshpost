// In-band media control of a real Room over the fake hub (Chrome-sized SDP): stream ends ride on
// the offer, a peer that breaks the control protocol is dropped at once with a precise
// media-error (never a silent drop followed by a 15 s "not answered" timeout), the sender checks
// the limits its peer enforces, and the RTC queue survives an unexpected throw.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom, getRoomRemoteStreams } from '../../dist/room.js'
import {
  createFakeWebRtcHub,
  createMemoryBus,
  makeFakeStream,
  waitFor
} from './helpers/fake-webrtc.mjs'

const rtcPrefix = 'meshpost/1/rtc:'

/**
 * Two rooms A and B. `pcs.A` / `pcs.B` list each side's peer connections (latest last).
 * `log` records joins, leaves, stream starts/ends and errors with timestamps.
 */
async function pair(
  name,
  { password = 'pw', hubOpts = {}, busOpts = {}, beforeJoin, aOffers = false, connect = true } = {}
) {
  const hub = createFakeWebRtcHub(hubOpts)
  const bus = createMemoryBus(busOpts)
  const pcs = { A: [], B: [] }
  const tracked = (list) =>
    class extends hub.FakeRTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        list.push(this)
      }
    }
  const log = []
  const mk = (who) => {
    const room = joinRoom(name, {
      ...(password !== null ? { password } : {}),
      RTCPeerConnection: tracked(pcs[who]),
      signaling: bus.signaling()
    })
    const t0 = Date.now()
    const at = () => Date.now() - t0
    room.onPeerJoin((id) => log.push({ who, ev: 'join', id, at: at() }))
    room.onPeerLeave((id) => log.push({ who, ev: 'leave', id, at: at() }))
    room.onPeerStream((id, s) => log.push({ who, ev: 'stream', id, sid: s.id, at: at() }))
    room.onPeerStreamEnd((id, s) => log.push({ who, ev: 'end', id, sid: s.id, at: at() }))
    room.onError((e) => log.push({ who, ev: 'error', code: e.code, message: e.message, at: at() }))
    return room
  }
  const A = mk('A')
  beforeJoin?.(A)
  let B = mk('B')
  // aOffers: the lower id makes the initial offer (and attaches 0-RTT media in open rooms).
  while (aOffers && B.id < A.id) {
    B.leave()
    log.length = 0
    B = mk('B')
  }
  const close = () => {
    A.leave()
    B.leave()
  }
  if (connect) {
    try {
      await waitFor(() => A.peers.includes(B.id) && B.peers.includes(A.id), 5000)
    } catch (error) {
      close()
      throw error
    }
  }
  return { hub, bus, A, B, pcs, log, close }
}

const reliableOf = (pc) => pc._getChannel(1)
const events = (log, who, ev) => log.filter((e) => e.who === who && e.ev === ev)
const audioStreams = (n, prefix) =>
  Array.from({ length: n }, (_, i) => makeFakeStream(`${prefix}-${i}`, 'audio'))

describe('media control: stream ends ride on the offer', () => {
  it('removing every published stream at once ends all of them for the peer (no ghosts)', async () => {
    const p = await pair('ctl-mass-end')
    try {
      const streams = audioStreams(16, 'mass')
      for (const s of streams) p.A.addStream(s)
      await waitFor(() => events(p.log, 'B', 'stream').length === 16, 5000)
      for (const s of streams) p.A.removeStream(s)
      await waitFor(() => events(p.log, 'B', 'end').length === 16, 5000)
      assert.deepEqual(getRoomRemoteStreams(p.B), [])
      assert.deepEqual(events(p.log, 'B', 'error'), [])
    } finally {
      p.close()
    }
  })

  it('open room: a stream carried by the initial offer is ended when removed after ready', async () => {
    const x = makeFakeStream('zero-rtt-x', 'audio')
    const p = await pair('ctl-0rtt-end', {
      password: null,
      aOffers: true,
      beforeJoin: (A) => A.addStream(x, { tag: 'voice' })
    })
    try {
      await waitFor(() => events(p.log, 'B', 'stream').some((e) => e.id === p.A.id), 5000)
      p.A.removeStream(x)
      await waitFor(() => events(p.log, 'B', 'end').length === 1, 5000)
      assert.deepEqual(getRoomRemoteStreams(p.B), [])
    } finally {
      p.close()
    }
  })

  it('open room: a stream removed after the initial offer was created (before ready) still ends', async () => {
    const x = makeFakeStream('zero-rtt-y', 'audio')
    let roomA
    let release
    const held = new Promise((r) => (release = r))
    let holding = true
    let offerCreated
    const created = new Promise((r) => (offerCreated = r))
    const p0 = pair('ctl-0rtt-early-end', {
      password: null,
      aOffers: true,
      busOpts: {
        holdSignal(_from, _to, signal) {
          if (holding && signal?.kind === 'offer' && signal.sdp?.includes('a=msid:zero-rtt-y')) {
            holding = false
            offerCreated()
            return held
          }
          return undefined
        }
      },
      beforeJoin: (A) => {
        roomA = A
        A.addStream(x, { tag: 'voice' })
      }
    })
    // The offer carrying X exists and will be delivered; X goes away before the peer is ready.
    await created
    roomA.removeStream(x)
    release()
    const p = await p0
    try {
      await waitFor(
        () =>
          events(p.log, 'B', 'stream').length === 1 &&
          events(p.log, 'B', 'end').length === 1 &&
          getRoomRemoteStreams(p.B).length === 0,
        5000
      )
    } finally {
      p.close()
    }
  })
})

describe('media control: glare', () => {
  it('both sides remove streams at once: the rolled-back offer re-announces its ends', async () => {
    const p = await pair('ctl-glare-ends')
    try {
      const a = audioStreams(3, 'ga')
      const b = audioStreams(3, 'gb')
      for (const s of a) p.A.addStream(s)
      for (const s of b) p.B.addStream(s)
      await waitFor(
        () =>
          events(p.log, 'A', 'stream').length === 3 && events(p.log, 'B', 'stream').length === 3,
        5000
      )
      const rollbacks = () => p.pcs.A.at(-1).rollbacks + p.pcs.B.at(-1).rollbacks
      const before = rollbacks()
      for (const s of a) p.A.removeStream(s)
      for (const s of b) p.B.removeStream(s)
      await waitFor(
        () => events(p.log, 'A', 'end').length === 3 && events(p.log, 'B', 'end').length === 3,
        5000
      )
      assert.ok(rollbacks() > before, 'the offers collided (one side rolled back)')
      assert.deepEqual(getRoomRemoteStreams(p.A), [])
      assert.deepEqual(getRoomRemoteStreams(p.B), [])
      assert.deepEqual(
        p.log.filter((e) => e.ev === 'error' || e.ev === 'leave'),
        []
      )
    } finally {
      p.close()
    }
  })
})

describe('media control: the sender checks what its peer enforces', () => {
  it('addStream() refuses a 17th track visible to one peer, and changes nothing', async () => {
    const p = await pair('ctl-track-cap')
    try {
      for (const s of audioStreams(16, 'cap')) p.A.addStream(s)
      assert.throws(() => p.A.addStream(makeFakeStream('cap-17', 'audio')), RangeError)
      // Targeted at B on top of 16 broadcast tracks: refused too; at another peer it would count
      // separately, but broadcast tracks are visible to every peer.
      assert.throws(
        () => p.A.addStream(makeFakeStream('cap-t', 'audio'), { to: p.B.id }),
        RangeError
      )
      await waitFor(() => events(p.log, 'B', 'stream').length === 16, 5000)
      assert.equal(getRoomRemoteStreams(p.B).length, 16)
    } finally {
      p.close()
    }
  })

  it('targeted publications to different peers are counted per peer', async () => {
    const p = await pair('ctl-track-cap-targets')
    try {
      for (const s of audioStreams(16, 'to-b')) p.A.addStream(s, { to: p.B.id })
      for (const s of audioStreams(16, 'to-c')) p.A.addStream(s, { to: 'some-other-peer' })
      assert.throws(
        () => p.A.addStream(makeFakeStream('to-b-17', 'audio'), { to: p.B.id }),
        RangeError
      )
      await waitFor(() => events(p.log, 'B', 'stream').length === 16, 5000)
    } finally {
      p.close()
    }
  })

  it('a description larger than the peer accepts fails fast with a precise media-error', async () => {
    const p = await pair('ctl-too-large')
    try {
      const pcA = p.pcs.A.at(-1)
      pcA.sctp.maxMessageSize = 4096
      p.A.addStream(makeFakeStream('big', 'video'))
      await waitFor(() => events(p.log, 'A', 'error').length > 0, 2000)
      assert.match(events(p.log, 'A', 'error')[0].message, /Media offer too large \(\d+ > 4096/)
    } finally {
      p.close()
    }
  })

  it('a failed answer send fails the answerer at once; the offerer learns within a second', async () => {
    const p = await pair('ctl-answer-send', { hubOpts: { remoteCloseDelayMs: 20_000 } })
    try {
      const pcB = p.pcs.B.at(-1)
      const ch = reliableOf(pcB)
      const send = ch.send.bind(ch)
      ch.send = (data) => {
        if (
          typeof data === 'string' &&
          data.startsWith(rtcPrefix) &&
          data.includes('"kind":"answer"')
        ) {
          throw new DOMException('simulated', 'OperationError')
        }
        return send(data)
      }
      const t = Date.now()
      p.A.addStream(makeFakeStream('ans', 'audio'))
      await waitFor(() => events(p.log, 'A', 'leave').length > 0, 2000)
      assert.ok(Date.now() - t < 1500, 'no 15 s answer timeout')
      assert.match(events(p.log, 'B', 'error')[0].message, /Failed to send media answer/)
    } finally {
      p.close()
    }
  })
})

describe('media control: a peer that breaks the protocol is dropped at once', () => {
  const offerSdp = (pc) => pc.currentLocalDescription.sdp
  const cases = [
    ['oversize frame', () => rtcPrefix + 'x'.repeat(256 * 1024), /frame too large/],
    ['invalid JSON', () => rtcPrefix + '{', /invalid JSON/],
    ['non-object', () => rtcPrefix + '[1]', /not an object/],
    [
      'unknown kind',
      () => rtcPrefix + JSON.stringify({ kind: 'stream-end', id: 'x' }),
      /unknown kind/
    ],
    ['missing sdp', () => rtcPrefix + JSON.stringify({ kind: 'offer' }), /missing sdp/],
    [
      'invalid tags',
      (pc) =>
        rtcPrefix + JSON.stringify({ kind: 'offer', sdp: offerSdp(pc), tags: { s: 'bad tag!' } }),
      /invalid stream tags/
    ],
    [
      'invalid ended list',
      (pc) => rtcPrefix + JSON.stringify({ kind: 'offer', sdp: offerSdp(pc), ended: [42] }),
      /invalid ended list/
    ],
    [
      'ended on an answer',
      (pc) => rtcPrefix + JSON.stringify({ kind: 'answer', sdp: offerSdp(pc), ended: ['x'] }),
      /unexpected ended list/
    ],
    [
      'too many media sections',
      (pc) =>
        rtcPrefix +
        JSON.stringify({
          kind: 'offer',
          sdp: offerSdp(pc) + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=inactive\r\n'.repeat(65)
        }),
      /too many media sections/
    ]
  ]
  for (const [label, frame, reason] of cases) {
    it(`${label}: media-error with the reason, and the sender sees the drop promptly`, async () => {
      const p = await pair(`ctl-bad-${label.replace(/\W+/g, '-')}`, {
        hubOpts: { remoteCloseDelayMs: 20_000 }
      })
      try {
        const pcA = p.pcs.A.at(-1)
        // Let the raw injection past the fake's own max-message-size check.
        pcA.sctp.maxMessageSize = 1024 * 1024
        const t = Date.now()
        reliableOf(pcA).send(frame(pcA))
        await waitFor(() => events(p.log, 'B', 'error').length > 0, 1000)
        assert.equal(events(p.log, 'B', 'error')[0].code, 'media-error')
        assert.match(events(p.log, 'B', 'error')[0].message, reason)
        // The receiver resets its reliable channel, so the sender learns without waiting for
        // the (deliberately slow) connection close.
        await waitFor(() => events(p.log, 'A', 'leave').length > 0, 2000)
        assert.ok(Date.now() - t < 2000)
      } finally {
        p.close()
      }
    })
  }

  it('a control queue overflow is a violation', async () => {
    const p = await pair('ctl-overflow')
    try {
      const pcA = p.pcs.A.at(-1)
      const pcB = p.pcs.B.at(-1)
      // B's queue is busy applying the first offer while 8 more frames arrive.
      pcB.setRemoteDescription = () => new Promise(() => {})
      const frame =
        rtcPrefix + JSON.stringify({ kind: 'offer', sdp: pcA.currentLocalDescription.sdp })
      for (let i = 0; i < 9; i++) reliableOf(pcA).send(frame)
      await waitFor(() => events(p.log, 'B', 'error').length > 0, 2000)
      assert.match(events(p.log, 'B', 'error')[0].message, /control queue overflow/)
    } finally {
      p.close()
    }
  })

  it('an initial offer over signaling with too many m-sections is dropped without media-error', async () => {
    const p = await pair('ctl-initial-msections', {
      password: null,
      connect: false,
      busOpts: {
        transformSignal(_from, _to, signal) {
          if (signal?.kind !== 'offer') return signal
          return {
            ...signal,
            sdp: signal.sdp + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=inactive\r\n'.repeat(65)
          }
        }
      }
    })
    try {
      await new Promise((r) => setTimeout(r, 1000))
      assert.deepEqual(p.A.peers, [])
      assert.deepEqual(p.B.peers, [])
      assert.deepEqual(
        p.log.filter((e) => e.ev === 'error' || e.ev === 'join'),
        [],
        'never joined, no media-error'
      )
      // Every offer that arrived was refused before setRemoteDescription.
      const answerer = [...p.pcs.A, ...p.pcs.B].filter((pc) => pc.currentRemoteDescription)
      assert.deepEqual(answerer, [])
    } finally {
      p.close()
    }
  })
})

describe('media control: the RTC queue survives an unexpected throw', () => {
  it('fails the link once, reports the error, and the next link negotiates media again', async () => {
    const reported = []
    const savedReportError = globalThis.reportError
    globalThis.reportError = (e) => reported.push(e)
    const p = await pair('ctl-queue-throw')
    try {
      const pcB = p.pcs.B.at(-1)
      // Throws outside every inner try of the queued offer handler.
      let armed = true
      let state = pcB.signalingState
      Object.defineProperty(pcB, 'signalingState', {
        configurable: true,
        get() {
          if (armed) {
            armed = false
            throw new Error('boom outside the inner try')
          }
          return state
        },
        set(v) {
          state = v
        }
      })
      p.A.addStream(makeFakeStream('q1', 'audio'))
      await waitFor(() => events(p.log, 'B', 'error').length > 0, 2000)
      assert.match(events(p.log, 'B', 'error')[0].message, /Media control failed unexpectedly/)
      assert.equal(reported.length, 1)
      assert.match(String(reported[0]?.message), /boom outside the inner try/)
      // Room retries; the new link carries the published stream again.
      await waitFor(
        () => events(p.log, 'B', 'stream').length > 0 && p.B.peers.includes(p.A.id),
        8000
      )
    } finally {
      p.close()
      globalThis.reportError = savedReportError
    }
  })
})

describe('media control: hello stays within its bound', () => {
  it('16 tagged streams with long ids fit the hello frame', async () => {
    let helloLength = 0
    const streams = Array.from({ length: 16 }, (_, i) => {
      const s = makeFakeStream(
        `{${'0123456789abcdef0123456789abcdef'}-${String(i).padStart(2, '0')}}`,
        'audio'
      )
      return s
    })
    // Open room, A offers: its hello announces the tags of the 0-RTT streams.
    const p = await pair('ctl-hello', {
      password: null,
      aOffers: true,
      hubOpts: {
        onWireMessage(_label, payload) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/1/hello:')) {
            helloLength = Math.max(helloLength, payload.length)
          }
          return undefined
        }
      },
      beforeJoin: (A) => {
        for (const [i, s] of streams.entries())
          A.addStream(s, { tag: `t${'x'.repeat(30)}${i}`.slice(0, 32) })
      }
    })
    try {
      assert.ok(helloLength > 1000, `hello ${helloLength}`)
      assert.ok(helloLength <= 4096, `hello ${helloLength} > 4096`)
    } finally {
      p.close()
    }
  })
})
