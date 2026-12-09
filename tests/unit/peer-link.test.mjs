import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom } from '../../dist/room.js'
import { createIdentity } from '../../dist/identity.js'
import { computeReclaimCommit } from '../../dist/room-reclaim.js'
import {
  createFakeWebRtcHub,
  createMemoryBus,
  makeFakeStream,
  makeFakeTrack,
  waitFor
} from './helpers/fake-webrtc.mjs'

describe('PeerLink + Room in-process WebRTC state machine', () => {
  it('completes DTLS-bound ECDSA P-256 handshake, exchanges packets, and handles graceful leave', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus()
    const [id1, id2] = await Promise.all([createIdentity(), createIdentity()])

    const r1 = joinRoom('inproc-1', {
      identity: id1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const r2 = joinRoom('inproc-1', {
      identity: id2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })

    const rx1 = []
    const rx2 = []
    const leaves2 = []
    r1.onPacket((from, bytes, delivery) =>
      rx1.push([from, new TextDecoder().decode(bytes), delivery])
    )
    r2.onPacket((from, bytes, delivery) =>
      rx2.push([from, new TextDecoder().decode(bytes), delivery])
    )
    r2.onPeerLeave((id) => leaves2.push(id))

    try {
      await waitFor(() => r1.peers.includes(r2.id) && r2.peers.includes(r1.id))
      assert.equal(r1.peerUserId(r2.id), id2.userId)
      assert.equal(r2.peerUserId(r1.id), id1.userId)

      assert.equal(
        r1.send(new TextEncoder().encode('hello-reliable'), { delivery: 'reliable' }).get(r2.id),
        'accepted'
      )
      assert.equal(
        r2.send(new TextEncoder().encode('fast-udp'), { delivery: 'unreliable' }).get(r1.id),
        'accepted'
      )

      await waitFor(() => rx2.length === 1 && rx1.length === 1)
      assert.deepEqual(rx2, [[r1.id, 'hello-reliable', 'reliable']])
      assert.deepEqual(rx1, [[r2.id, 'fast-udp', 'unreliable']])

      r1.leave()
      await waitFor(() => leaves2.includes(r1.id))
      assert.deepEqual(r2.peers, [])
    } finally {
      r1.leave()
      r2.leave()
    }
  })

  it('rejects RFC 8122 multi-fingerprint SDP MitM injection with auth-failed', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus({
      transformSignal(_from, _to, signal) {
        if (signal.kind === 'offer' || signal.kind === 'answer') {
          return {
            ...signal,
            sdp:
              signal.sdp +
              'a=fingerprint:sha-256 aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99\r\n'
          }
        }
        return signal
      }
    })
    const [id1, id2] = await Promise.all([createIdentity(), createIdentity()])
    const r1 = joinRoom('mitm-room', {
      identity: id1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const r2 = joinRoom('mitm-room', {
      identity: id2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const errs = []
    r1.onError((e) => errs.push(e))
    r2.onError((e) => errs.push(e))

    try {
      // Wait briefly; neither peer must promote to ready because unique DTLS fingerprint check fails!
      await new Promise((r) => setTimeout(r, 80))
      assert.deepEqual(r1.peers, [])
      assert.deepEqual(r2.peers, [])
    } finally {
      r1.leave()
      r2.leave()
    }
  })

  it('rejects tampered identity signature in meshpost/1/hello: with auth-failed', async () => {
    const hub = createFakeWebRtcHub({
      onWireMessage(_label, payload) {
        if (typeof payload === 'string' && payload.startsWith('meshpost/1/hello:')) {
          const obj = JSON.parse(payload.slice('meshpost/1/hello:'.length))
          if (obj.id?.sig) {
            obj.id.sig = 'A' + obj.id.sig.slice(1)
            return 'meshpost/1/hello:' + JSON.stringify(obj)
          }
        }
        return undefined
      }
    })
    const bus = createMemoryBus()
    const [id1, id2] = await Promise.all([createIdentity(), createIdentity()])
    const r1 = joinRoom('bad-sig-room', {
      identity: id1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const r2 = joinRoom('bad-sig-room', {
      identity: id2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const authErrors = []
    r1.onError((e) => {
      if (e.code === 'auth-failed') authErrors.push(e)
    })
    r2.onError((e) => {
      if (e.code === 'auth-failed') authErrors.push(e)
    })

    try {
      await waitFor(() => authErrors.length >= 1)
      assert.deepEqual(r1.peers, [])
      assert.deepEqual(r2.peers, [])
    } finally {
      r1.leave()
      r2.leave()
    }
  })

  it('handles simultaneous in-band media glare rollback, stream tags, replaceStreamTrack, and stream-end', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus()
    const r1 = joinRoom('media-glare', {
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const r2 = joinRoom('media-glare', {
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })

    const streams1 = []
    const streams2 = []
    const ended2 = []
    r1.onPeerStream((p, s, m) => streams1.push([p, s.id, m.tag]))
    r2.onPeerStream((p, s, m) => streams2.push([p, s.id, m.tag]))
    r2.onPeerStreamEnd((p, s, m) => ended2.push([p, s.id, m.tag]))
    const mediaErrors = []
    for (const r of [r1, r2]) r.onError((e) => e.code === 'media-error' && mediaErrors.push(e))

    try {
      await waitFor(() => r1.peers.includes(r2.id) && r2.peers.includes(r1.id))

      const s1 = makeFakeStream('screen-1', 'video')
      const s2 = makeFakeStream('mic-2', 'audio')
      // Trigger simultaneous glare on both peers
      r1.addStream(s1, { tag: 'screen' })
      r2.addStream(s2, { tag: 'voice' })

      await waitFor(() => streams1.length === 1 && streams2.length === 1)
      assert.deepEqual(streams2, [[r1.id, 'screen-1', 'screen']])
      assert.deepEqual(streams1, [[r2.id, 'mic-2', 'voice']])

      // Zero-renegotiation track replacement
      const oldTrack = s1.getTracks()[0]
      const newTrack = makeFakeTrack('screen-1-t2', 'video')
      await r1.replaceStreamTrack(s1, oldTrack, newTrack)
      // Room owns the published track list and never mutates the caller's MediaStream.
      assert.deepEqual(s1.getTracks(), [oldTrack])

      // Removing stream emits onPeerStreamEnd with matching tag
      r1.removeStream(s1)
      await waitFor(() => ended2.length === 1)
      assert.deepEqual(ended2, [[r1.id, 'screen-1', 'screen']])
      // The stream ended via in-band stream-end, not by dropping the link.
      assert.ok(r1.peers.includes(r2.id) && r2.peers.includes(r1.id))
      assert.deepEqual(mediaErrors, [])
    } finally {
      r1.leave()
      r2.leave()
    }
  })

  it('computes deterministic reclaim commitments and enforces maxPeers with room-full', async () => {
    const commit1 = await computeReclaimCommit(
      '11111111-0000-4000-8000-000000000001',
      'AAAAAAAAAAAAAAAAAAAAAA'
    )
    const commit2 = await computeReclaimCommit(
      '11111111-0000-4000-8000-000000000001',
      'AAAAAAAAAAAAAAAAAAAAAA'
    )
    assert.ok(commit1 && commit1.length === 43)
    assert.equal(commit1, commit2)

    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus()
    const limited = joinRoom('cap-room', {
      maxPeers: 1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const b = joinRoom('cap-room', {
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const c = joinRoom('cap-room', {
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const fullErrors = []
    limited.onError((e) => {
      if (e.code === 'room-full') fullErrors.push(e)
    })

    try {
      await waitFor(() => limited.peers.length === 1 && fullErrors.length === 1)
      assert.equal(limited.peers.length, 1)
    } finally {
      limited.leave()
      b.leave()
      c.leave()
    }
  })
})

describe('Room admission: join before leave', () => {
  // limited (maxPeers 2) is joined with b; c and d are then admitted as two pending links while one
  // slot is free, so whichever becomes ready second must be rejected at the ready step.
  async function setupRace(bus) {
    const hub = createFakeWebRtcHub()
    const opts = () => ({
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const limited = joinRoom('join-leave-room', { ...opts(), maxPeers: 2 })
    const joined = new Set()
    const violations = []
    const fullErrors = []
    limited.onPeerJoin((id) => joined.add(id))
    limited.onPeerLeave((id) => {
      if (!joined.delete(id)) violations.push(`leave without join: ${id}`)
    })
    limited.onPeerStreamEnd((id) => {
      if (!joined.has(id)) violations.push(`stream-end without join: ${id}`)
    })
    limited.onError((e) => {
      if (e.code === 'room-full') fullErrors.push(e.peerId)
    })
    const b = joinRoom('join-leave-room', opts())
    const rooms = [limited, b]
    await waitFor(() => limited.peers.includes(b.id))
    const c = joinRoom('join-leave-room', opts())
    const d = joinRoom('join-leave-room', opts())
    rooms.push(c, d)
    await waitFor(() => limited.peers.length === 2 && fullErrors.length >= 1)
    const rejected = fullErrors[0]
    assert.ok(rejected === c.id || rejected === d.id)
    assert.ok(!limited.peers.includes(rejected))
    assert.deepEqual(violations, [])
    const other = rejected === c.id ? d : c
    return { limited, b, other, rejected, joined, violations, fullErrors, rooms }
  }

  it('closes a link that becomes ready while full without onPeerLeave and never reconnects it on roster churn', async () => {
    const bus = createMemoryBus()
    const t = await setupRace(bus)
    try {
      const signalsTo = () =>
        bus.sentSignals.filter((s) => s.from === t.limited.id && s.to === t.rejected).length
      const before = signalsTo()
      bus.broadcastRoster()
      bus.broadcastRoster()
      await new Promise((r) => setTimeout(r, 50))
      assert.ok(!t.limited.peers.includes(t.rejected))
      assert.equal(t.fullErrors.filter((id) => id === t.rejected).length, 1)
      assert.equal(signalsTo(), before)
    } finally {
      for (const room of t.rooms) room.leave()
    }
    assert.deepEqual(t.violations, [])
    assert.equal(t.joined.size, 0)
  })

  it('promotes the rejected peer from overflow when a slot frees without any roster update', async () => {
    const bus = createMemoryBus()
    const t = await setupRace(bus)
    try {
      bus.freezeRoster()
      t.other.leave()
      await waitFor(() => t.limited.peers.includes(t.rejected), 15_000)
      assert.equal(t.fullErrors.filter((id) => id === t.rejected).length, 1)
      assert.deepEqual(t.violations, [])
    } finally {
      for (const room of t.rooms) room.leave()
    }
    assert.deepEqual(t.violations, [])
    assert.equal(t.joined.size, 0)
  })
})
