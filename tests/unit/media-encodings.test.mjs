// Video send parameters (docs/adr/0002 §1) through a real Room over the spec-faithful fake WebRTC
// hub: setRoomStreamEncoding defaults and per-link overrides, what each link's RTP sender ends up
// with, cleanup on leave / unpublish, and that a failed write never drops the link.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom, setRoomStreamEncoding } from '../../dist/room.js'
import { createFakeWebRtcHub, createMemoryBus, waitFor } from './helpers/fake-webrtc.mjs'

let seq = 0
function makeTrack(kind) {
  const listeners = new Map()
  return {
    id: `${kind}-${++seq}`,
    kind,
    enabled: true,
    readyState: 'live',
    addEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(fn))
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    stop() {
      this.readyState = 'ended'
    }
  }
}

function makeStream(tracks) {
  const list = [...tracks]
  return {
    id: `local-${++seq}`,
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => list.filter((t) => t.kind === 'video')
  }
}

function trackingPc(hub, list) {
  return class TrackingPC extends hub.FakeRTCPeerConnection {
    constructor(cfg) {
      super(cfg)
      list.push(this)
    }
  }
}

async function createMesh(count, { hubOpts, password } = {}) {
  const hub = createFakeWebRtcHub(hubOpts)
  const bus = createMemoryBus()
  const name = `enc-${++seq}`
  const peers = []
  const join = () => {
    const pcs = []
    const room = joinRoom(name, {
      signaling: bus.signaling(),
      RTCPeerConnection: trackingPc(hub, pcs),
      ...(password ? { password } : {})
    })
    const errors = []
    room.onError((e) => errors.push(e))
    const peer = { room, pcs, errors }
    peers.push(peer)
    return peer
  }
  for (let i = 0; i < count; i++) join()
  const allConnected = () => peers.every((p) => p.room.peers.length === peers.length - 1)
  await waitFor(allConnected, 5000)
  return {
    hub,
    peers,
    join,
    allConnected,
    /** The open pc of `from` paired with a pc of `to`. */
    pcBetween(from, to) {
      return from.pcs.find(
        (pc) => pc.connectionState !== 'closed' && to.pcs.includes(hub.peerOf(pc))
      )
    },
    close() {
      for (const p of peers) p.room.leave()
    }
  }
}

/** The encoding in force on `from`'s sender of `track` towards `to` (undefined if none). */
function encodingOf(mesh, from, to, track) {
  const sender = mesh
    .pcBetween(from, to)
    ?.getSenders()
    .find((s) => s.track === track)
  return sender?._encoding
}

/** A sender nobody wrote (the fake's initial parameters). */
const untouched = { active: true }
const defaultCeiling = 2_500_000

describe('Room video encodings', () => {
  for (const password of [undefined, 'secret']) {
    const label = password ? 'protected room' : 'open room'

    it(`${label}: a default applies to every link's video sender, never to audio`, async () => {
      const mesh = await createMesh(3, password ? { password } : {})
      try {
        const [a, b, c] = mesh.peers
        const video = makeTrack('video')
        const audio = makeTrack('audio')
        const cam = makeStream([video, audio])
        a.room.addStream(cam, { tag: 'camera' })
        assert.equal(
          setRoomStreamEncoding(a.room, cam, { maxBitrate: 2_500_000, scaleResolutionDownBy: 1 }),
          true
        )
        for (const peer of [b, c]) {
          await waitFor(() => encodingOf(mesh, a, peer, video)?.maxBitrate === 2_500_000)
          assert.deepEqual(encodingOf(mesh, a, peer, video), {
            active: true,
            maxBitrate: 2_500_000,
            scaleResolutionDownBy: 1
          })
          assert.deepEqual(encodingOf(mesh, a, peer, audio), untouched, 'audio is untouched')
        }
        assert.deepEqual(a.errors, [])
      } finally {
        mesh.close()
      }
    })
  }

  it('a per-link override combines with the default as the most restrictive of both', async () => {
    const mesh = await createMesh(3)
    try {
      const [a, b, c] = mesh.peers
      const video = makeTrack('video')
      const cam = makeStream([video])
      a.room.addStream(cam, { tag: 'camera' })
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 2_500_000, scaleResolutionDownBy: 2 })
      assert.equal(
        setRoomStreamEncoding(
          a.room,
          cam,
          { maxBitrate: 600_000, scaleResolutionDownBy: 1.5, active: false },
          { to: b.room.id }
        ),
        true
      )
      await waitFor(() => encodingOf(mesh, a, b, video)?.active === false)
      assert.deepEqual(encodingOf(mesh, a, b, video), {
        active: false,
        maxBitrate: 600_000,
        scaleResolutionDownBy: 2
      })
      await waitFor(() => encodingOf(mesh, a, c, video)?.maxBitrate === 2_500_000)
      assert.deepEqual(encodingOf(mesh, a, c, video), {
        active: true,
        maxBitrate: 2_500_000,
        scaleResolutionDownBy: 2
      })
      // Clearing the override returns that link to the default, sending again.
      setRoomStreamEncoding(a.room, cam, null, { to: b.room.id })
      await waitFor(() => encodingOf(mesh, a, b, video)?.active === true)
      assert.equal(encodingOf(mesh, a, b, video).maxBitrate, 2_500_000)
    } finally {
      mesh.close()
    }
  })

  it('every written encoding has a ceiling, even when none is set', async () => {
    const mesh = await createMesh(2)
    try {
      const [a, b] = mesh.peers
      const video = makeTrack('video')
      const cam = makeStream([video])
      a.room.addStream(cam)
      setRoomStreamEncoding(a.room, cam, { scaleResolutionDownBy: 2 }, { to: b.room.id })
      await waitFor(() => encodingOf(mesh, a, b, video)?.scaleResolutionDownBy === 2)
      assert.equal(encodingOf(mesh, a, b, video).maxBitrate, defaultCeiling)
      // Once set anywhere, the lowest set value applies.
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 900_000 })
      await waitFor(() => encodingOf(mesh, a, b, video)?.maxBitrate === 900_000)
      // A default above the implicit ceiling is used as is (a 1080p preset).
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 4_500_000 })
      await waitFor(() => encodingOf(mesh, a, b, video)?.maxBitrate === 4_500_000)
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 4_000_000 }, { to: b.room.id })
      await waitFor(() => encodingOf(mesh, a, b, video)?.maxBitrate === 4_000_000)
      assert.equal(encodingOf(mesh, a, b, video).scaleResolutionDownBy, 1, 'override replaced')
    } finally {
      mesh.close()
    }
  })

  it('validates values and refuses what it cannot set', async () => {
    const mesh = await createMesh(2)
    try {
      const [a, b] = mesh.peers
      const cam = makeStream([makeTrack('video')])
      assert.equal(
        setRoomStreamEncoding(a.room, cam, { maxBitrate: 500_000 }),
        false,
        'unpublished'
      )
      a.room.addStream(cam)
      for (const bad of [
        { maxBitrate: 1000 },
        { maxBitrate: 30_000_000 },
        { maxBitrate: 500_000.5 },
        { scaleResolutionDownBy: 0.5 },
        { scaleResolutionDownBy: 17 },
        { scaleResolutionDownBy: Number.NaN },
        { active: 'no' },
        { maxFramerate: 10 },
        [],
        'fast'
      ]) {
        assert.throws(() => setRoomStreamEncoding(a.room, cam, bad), TypeError, JSON.stringify(bad))
      }
      assert.throws(
        () => setRoomStreamEncoding(a.room, cam, { active: false }, b.room.id),
        TypeError,
        'a bare peer id is not options (it would silently set the default)'
      )
      assert.throws(() => setRoomStreamEncoding(a.room, cam, null, { to: 7 }), TypeError)
      assert.equal(
        setRoomStreamEncoding(a.room, cam, { active: false }, { to: crypto.randomUUID() }),
        false,
        'not a joined peer'
      )
      assert.equal(setRoomStreamEncoding(a.room, cam, { active: false }, { to: b.room.id }), true)
      const duck = { signalingState: 'online', onSignalingChange: () => () => {} }
      assert.equal(
        setRoomStreamEncoding(duck, cam, { active: false }),
        false,
        'not a Meshpost room'
      )
    } finally {
      mesh.close()
    }
  })

  it("a peer's override ends when it leaves; a returning peer gets the default", async () => {
    const mesh = await createMesh(2)
    try {
      const [a, b] = mesh.peers
      const video = makeTrack('video')
      const cam = makeStream([video])
      a.room.addStream(cam)
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 1_000_000 })
      setRoomStreamEncoding(a.room, cam, { active: false }, { to: b.room.id })
      await waitFor(() => encodingOf(mesh, a, b, video)?.active === false)
      const bId = b.room.id
      b.room.leave()
      await waitFor(() => a.room.peers.length === 0)
      // An override for a peer that is gone is refused, not kept.
      assert.equal(setRoomStreamEncoding(a.room, cam, { active: false }, { to: bId }), false)
      const c = mesh.join()
      await waitFor(() => a.room.peers.includes(c.room.id))
      await waitFor(() => encodingOf(mesh, a, c, video)?.maxBitrate === 1_000_000)
      assert.equal(encodingOf(mesh, a, c, video).active, true)
    } finally {
      mesh.close()
    }
  })

  it('unpublishing drops the encoding; a reused m-section sends again with neutral parameters', async () => {
    const mesh = await createMesh(2)
    try {
      const [a, b] = mesh.peers
      const v1 = makeTrack('video')
      const cam = makeStream([v1])
      a.room.addStream(cam)
      setRoomStreamEncoding(a.room, cam, {
        active: false,
        scaleResolutionDownBy: 4,
        maxBitrate: 300_000
      })
      await waitFor(() => encodingOf(mesh, a, b, v1)?.active === false)
      const pc = mesh.pcBetween(a, b)
      const sender = pc.getSenders().find((s) => s.track === v1)
      a.room.removeStream(cam)
      await waitFor(() => sender.track === null)
      // Let the removal be negotiated, so the sender becomes reusable.
      await new Promise((r) => setTimeout(r, 200))
      const v2 = makeTrack('video')
      const screen = makeStream([v2])
      a.room.addStream(screen, { tag: 'screen' })
      await waitFor(() => pc.getSenders().some((s) => s.track === v2))
      const now = pc.getSenders().find((s) => s.track === v2)
      if (now === sender) {
        await waitFor(() => now._encoding.active === true)
        assert.deepEqual(now._encoding, {
          active: true,
          scaleResolutionDownBy: 1,
          maxBitrate: defaultCeiling
        })
      } else {
        assert.deepEqual(now._encoding, untouched, 'a fresh sender was never written')
      }
      assert.deepEqual(a.errors, [])
    } finally {
      mesh.close()
    }
  })

  it('a failed write is reported as encoding-failed and the link stays up', async () => {
    const mesh = await createMesh(2, {
      hubOpts: { faults: { setParameters: () => 'throw' } }
    })
    try {
      const [a, b] = mesh.peers
      const cam = makeStream([makeTrack('video')])
      a.room.addStream(cam)
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 500_000 })
      await waitFor(() => a.errors.some((e) => e.code === 'encoding-failed'))
      const error = a.errors.find((e) => e.code === 'encoding-failed')
      assert.equal(error.peerId, b.room.id)
      assert.match(error.message, /OperationError/)
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 400_000 })
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(a.errors.filter((e) => e.code === 'encoding-failed').length, 1, 'once per link')
      assert.equal(a.errors.filter((e) => e.code === 'media-error').length, 0)
      assert.equal(mesh.allConnected(), true, 'the link is not dropped')
    } finally {
      mesh.close()
    }
  })

  it('open-room 0-RTT video is written before the initial offer', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus()
    const name = `enc-0rtt-${++seq}`
    const pcsA = []
    const pcsB = []
    const video = makeTrack('video')
    const cam = makeStream([video])
    // Publish before anyone joins, so the initial offerer can carry it (0-RTT).
    const a = joinRoom(name, {
      signaling: bus.signaling(),
      RTCPeerConnection: trackingPc(hub, pcsA)
    })
    a.addStream(cam, { tag: 'camera' })
    setRoomStreamEncoding(a, cam, { maxBitrate: 300_000 })
    const b = joinRoom(name, {
      signaling: bus.signaling(),
      RTCPeerConnection: trackingPc(hub, pcsB)
    })
    try {
      await waitFor(() => a.peers.length === 1 && b.peers.length === 1, 5000)
      const pc = pcsA.find((p) => p.connectionState !== 'closed')
      const sender = pc.getSenders().find((s) => s.track === video)
      await waitFor(() => sender._encoding.maxBitrate === 300_000)
      // Whether A was the initial offerer (0-RTT write before the offer) or not (write after
      // ready), the sender is written exactly once: the post-ready pass sees it is up to date.
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(pc.setParametersCalls, 1)
      if (a.id < b.id) assert.match(pc.createdOffers[0], /m=video/, 'A carried it on 0-RTT')
    } finally {
      a.leave()
      b.leave()
    }
  })
})

describe('room.getMediaStats', () => {
  const report = (entries) => async () => new Map(entries)

  it('reports each video stream per link with frame stats and the applied encoding', async () => {
    const mesh = await createMesh(2)
    try {
      const [a, b] = mesh.peers
      const video = makeTrack('video')
      const audio = makeTrack('audio')
      const cam = makeStream([video, audio])
      const plainVideo = makeTrack('video')
      const plain = makeStream([plainVideo])
      a.room.addStream(cam, { tag: 'camera' })
      a.room.addStream(plain)
      setRoomStreamEncoding(a.room, cam, { maxBitrate: 800_000, scaleResolutionDownBy: 2 })
      await waitFor(() => encodingOf(mesh, a, b, video)?.maxBitrate === 800_000)

      const senders = mesh.pcBetween(a, b).getSenders()
      const camSender = senders.find((s) => s.track === video)
      const plainSender = senders.find((s) => s.track === plainVideo)
      camSender.getStats = report([
        ['junk', null],
        ['oa', { type: 'outbound-rtp', kind: 'audio', bytesSent: 999 }],
        [
          'ov',
          {
            type: 'outbound-rtp',
            kind: 'video',
            frameWidth: 640,
            frameHeight: 360,
            framesPerSecond: 24,
            bytesSent: 12_345,
            qualityLimitationReason: 'bandwidth',
            timestamp: 1000
          }
        ]
      ])
      // Older WebKit: `mediaType` only; malformed values fall back.
      plainSender.getStats = report([
        [
          'ov',
          {
            type: 'outbound-rtp',
            mediaType: 'video',
            frameWidth: 0,
            frameHeight: -1,
            framesPerSecond: Number.NaN,
            bytesSent: 5,
            qualityLimitationReason: 'thermal'
          }
        ]
      ])
      const both = await a.room.getMediaStats(b.room.id)
      const sent = both.video
      assert.equal(sent.received.length, 0)
      const byId = new Map(sent.sent.map((s) => [s.streamId, s]))
      assert.equal(byId.size, 2, 'audio is listed apart')
      // The camera stream's audio track is listed under audio, with the same stream and tag.
      assert.deepEqual(
        both.audio.sent.map((s) => [s.streamId, s.tag]),
        [[cam.id, 'camera']]
      )
      assert.deepEqual(byId.get(cam.id), {
        streamId: cam.id,
        tag: 'camera',
        width: 640,
        height: 360,
        framesPerSecond: 24,
        timestamp: 1000,
        bytesSent: 12_345,
        qualityLimitationReason: 'bandwidth',
        encoding: { active: true, maxBitrate: 800_000, scaleResolutionDownBy: 2 }
      })
      assert.deepEqual(byId.get(plain.id), {
        streamId: plain.id,
        tag: null,
        width: null,
        height: null,
        framesPerSecond: null,
        timestamp: 0,
        bytesSent: 5,
        qualityLimitationReason: null,
        encoding: null
      })

      // Receiving side: the receiver of each remote video track.
      const receivers = mesh.pcBetween(b, a).getReceivers()
      for (const r of receivers) {
        r.getStats = report([
          [
            'iv',
            {
              type: 'inbound-rtp',
              kind: 'video',
              frameWidth: 320,
              frameHeight: 180,
              framesPerSecond: 15,
              bytesReceived: 777,
              timestamp: 2000
            }
          ]
        ])
      }
      const got = (await b.room.getMediaStats(a.room.id)).video
      assert.equal(got.sent.length, 0)
      const tags = new Map(got.received.map((s) => [s.tag, s]))
      assert.deepEqual(tags.get('camera'), {
        streamId: cam.id,
        tag: 'camera',
        width: 320,
        height: 180,
        framesPerSecond: 15,
        timestamp: 2000,
        bytesReceived: 777
      })
      assert.ok(tags.has(null), 'the untagged stream is listed too')

      // Mid-swap the sender's track is briefly null: it is still listed (kind from the slot).
      const swapping = camSender.track
      camSender.track = null
      const midSwap = (await a.room.getMediaStats(b.room.id)).video
      camSender.track = swapping
      assert.ok(midSwap.sent.some((s) => s.streamId === cam.id))

      // A failing stats call drops only that entry.
      camSender.getStats = async () => {
        throw new Error('boom')
      }
      const partial = (await a.room.getMediaStats(b.room.id)).video
      assert.deepEqual(
        partial.sent.map((s) => s.streamId),
        [plain.id]
      )

      // Unknown, self, closed.
      assert.equal(await a.room.getMediaStats('nobody'), null)
      assert.equal(await a.room.getMediaStats(a.room.id), null)
      a.room.leave()
      assert.equal(await a.room.getMediaStats(b.room.id), null)
    } finally {
      mesh.close()
    }
  })

  it('a link with no media makes no per-stream stats calls', async () => {
    const mesh = await createMesh(2)
    try {
      const [a, b] = mesh.peers
      let calls = 0
      const count = (pc) => {
        for (const s of pc.getSenders()) {
          s.getStats = async () => {
            calls++
            return new Map()
          }
        }
      }
      count(mesh.pcBetween(a, b))
      assert.deepEqual(await a.room.getMediaStats(b.room.id), {
        audio: { sent: [], received: [] },
        video: { sent: [], received: [] }
      })
      assert.equal(calls, 0)

      // An audio-only link reads its one audio sender and nothing for video.
      a.room.addStream(makeStream([makeTrack('audio')]))
      await waitFor(() =>
        mesh
          .pcBetween(a, b)
          ?.getSenders()
          .some((s) => s.track?.kind === 'audio')
      )
      count(mesh.pcBetween(a, b))
      const audioOnly = await a.room.getMediaStats(b.room.id)
      assert.equal(calls, 1)
      assert.equal(audioOnly.audio.sent.length, 1)
      assert.deepEqual(audioOnly.video, { sent: [], received: [] })
    } finally {
      mesh.close()
    }
  })
})

describe('room.getMediaStats audio', () => {
  const report = (entries) => async () => new Map(entries)

  it('reports audio sent and received with packets, loss and jitter', async () => {
    const mesh = await createMesh(2)
    try {
      const [a, b] = mesh.peers
      const mic = makeStream([makeTrack('audio')])
      a.room.addStream(mic, { tag: 'voice' })
      const audioSender = () =>
        mesh
          .pcBetween(a, b)
          ?.getSenders()
          .find((s) => s.track?.kind === 'audio')
      await waitFor(() => audioSender() && mesh.pcBetween(b, a)?.getReceivers().length > 0)
      const sender = audioSender()
      sender.getStats = report([
        ['ov', { type: 'outbound-rtp', kind: 'video', bytesSent: 1 }],
        [
          'oa',
          { type: 'outbound-rtp', kind: 'audio', bytesSent: 4000, packetsSent: 50, timestamp: 9 }
        ]
      ])
      const sent = await a.room.getMediaStats(b.room.id)
      assert.deepEqual(sent.video, { sent: [], received: [] })
      assert.deepEqual(sent.audio.sent, [
        { streamId: mic.id, tag: 'voice', timestamp: 9, bytesSent: 4000, packetsSent: 50 }
      ])

      for (const r of mesh.pcBetween(b, a).getReceivers()) {
        r.getStats = report([
          [
            'ia',
            {
              type: 'inbound-rtp',
              mediaType: 'audio',
              bytesReceived: 3000,
              packetsReceived: 40,
              packetsLost: 2,
              jitter: 0.0125,
              timestamp: 11
            }
          ]
        ])
      }
      const got = await b.room.getMediaStats(a.room.id)
      assert.deepEqual(got.audio.received, [
        {
          streamId: mic.id,
          tag: 'voice',
          timestamp: 11,
          bytesReceived: 3000,
          packetsReceived: 40,
          packetsLost: 2,
          jitterMs: 13
        }
      ])

      // Malformed values fall back: negative loss is clamped, missing jitter is null.
      for (const r of mesh.pcBetween(b, a).getReceivers()) {
        r.getStats = report([['ia', { type: 'inbound-rtp', kind: 'audio', packetsLost: -3 }]])
      }
      const odd = await b.room.getMediaStats(a.room.id)
      assert.deepEqual(odd.audio.received[0], {
        streamId: mic.id,
        tag: 'voice',
        timestamp: 0,
        bytesReceived: 0,
        packetsReceived: 0,
        packetsLost: 0,
        jitterMs: null
      })
    } finally {
      mesh.close()
    }
  })
})
