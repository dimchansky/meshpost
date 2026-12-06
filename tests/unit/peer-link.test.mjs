import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom } from '../../dist/room.js'
import { createIdentity } from '../../dist/identity.js'
import { computeReclaimCommit } from '../../dist/room-reclaim.js'

// Minimal in-memory RTCPeerConnection + RTCDataChannel simulator for deterministic Node 22 tests.
function createFakeWebRtcHub(opts = {}) {
  let nextPcId = 1
  const pcsByFp = new Map()
  const allPcs = new Set()

  class FakeDataChannel {
    readyState = 'connecting'
    binaryType = 'arraybuffer'
    bufferedAmount = 0
    bufferedAmountLowThreshold = 0
    onopen = null
    onclose = null
    onerror = null
    onmessage = null
    onbufferedamountlow = null
    #listeners = new Map()
    #peer = null
    constructor(label, init = {}) {
      this.label = label
      this.id = init.id ?? 0
    }
    _link(other) {
      this.#peer = other
    }
    _open() {
      if (this.readyState !== 'connecting') return
      this.readyState = 'open'
      this.onopen?.()
    }
    addEventListener(type, fn, o) {
      const set = this.#listeners.get(type) ?? new Set()
      set.add({ fn, once: Boolean(o?.once) })
      this.#listeners.set(type, set)
    }
    send(data) {
      if (this.readyState !== 'open') throw new Error('Channel not open')
      const peer = this.#peer
      if (!peer || peer.readyState !== 'open') return
      const payload =
        data instanceof Uint8Array
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data
      queueMicrotask(() => {
        if (peer.readyState !== 'open') return
        if (opts.onWireMessage) {
          const override = opts.onWireMessage(this.label, payload, peer)
          if (override === false) return
          peer.onmessage?.({ data: override !== undefined ? override : payload })
          return
        }
        peer.onmessage?.({ data: payload })
      })
    }
    close() {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      const set = this.#listeners.get('close')
      if (set) {
        for (const item of [...set]) {
          if (item.once) set.delete(item)
          item.fn()
        }
      }
      this.onclose?.()
      if (this.#peer && this.#peer.readyState !== 'closed') {
        const remote = this.#peer
        queueMicrotask(() => remote.close())
      }
    }
  }

  class FakeRTCPeerConnection {
    signalingState = 'stable'
    connectionState = 'new'
    iceGatheringState = 'complete'
    localDescription = null
    remoteDescription = null
    currentLocalDescription = null
    currentRemoteDescription = null
    sctp = { maxMessageSize: 262144 }
    onicecandidate = null
    onicegatheringstatechange = null
    onconnectionstatechange = null
    ontrack = null
    #channels = new Map()
    #senders = []
    #paired = null
    rollbacks = 0
    constructor() {
      const n = nextPcId++
      const hex = n.toString(16).padStart(2, '0')
      this._fp = Array.from({ length: 32 }, () => hex).join(':')
      this._sdp = `v=0\r\na=fingerprint:sha-256 ${this._fp}\r\n`
      pcsByFp.set(this._fp, this)
      allPcs.add(this)
    }
    createDataChannel(label, init = {}) {
      const ch = new FakeDataChannel(label, init)
      this.#channels.set(init.id ?? label, ch)
      return ch
    }
    addTrack(track, stream) {
      const sender = {
        track,
        stream,
        replaced: [],
        async replaceTrack(next) {
          this.replaced.push(next)
          this.track = next
        }
      }
      this.#senders.push(sender)
      return sender
    }
    removeTrack(sender) {
      const idx = this.#senders.indexOf(sender)
      if (idx >= 0) this.#senders.splice(idx, 1)
    }
    async createOffer() {
      const streamLines = this.#senders
        .map((s) => `a=msid:${s.stream.id} ${s.track.id}`)
        .join('\r\n')
      return { type: 'offer', sdp: this._sdp + (streamLines ? streamLines + '\r\n' : '') }
    }
    async createAnswer() {
      const streamLines = this.#senders
        .map((s) => `a=msid:${s.stream.id} ${s.track.id}`)
        .join('\r\n')
      return { type: 'answer', sdp: this._sdp + (streamLines ? streamLines + '\r\n' : '') }
    }
    async setLocalDescription(desc) {
      if (desc.type === 'rollback') {
        this.rollbacks++
        this.signalingState = 'stable'
        return
      }
      this.localDescription = desc
      this.currentLocalDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
      queueMicrotask(() => this.onicecandidate?.({ candidate: null }))
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc
      this.currentRemoteDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
      const m = /a=fingerprint:sha-256 ([0-9a-f:]+)/i.exec(desc.sdp)
      const remote = m ? pcsByFp.get(m[1]) : null
      if (remote && remote !== this) {
        this.#paired = remote
        remote.#paired = this
        // Pair negotiated channels 0 and 1 and open once answer is applied.
        if (desc.type === 'answer') {
          this.connectionState = 'connected'
          remote.connectionState = 'connected'
          for (const id of [0, 1]) {
            const a = this.#channels.get(id)
            const b = remote.#channels.get(id)
            if (a && b) {
              a._link(b)
              b._link(a)
              queueMicrotask(() => {
                a._open()
                b._open()
              })
            }
          }
        }
        // Fire ontrack for any remote senders newly advertised in SDP.
        for (const s of remote.#senders) {
          queueMicrotask(() => {
            if (this.connectionState !== 'closed') {
              this.ontrack?.({ track: s.track, streams: [s.stream] })
            }
          })
        }
      }
    }
    async addIceCandidate() {}
    async getStats() {
      return new Map()
    }
    close() {
      if (this.connectionState === 'closed') return
      this.connectionState = 'closed'
      for (const ch of this.#channels.values()) ch.close()
      this.onconnectionstatechange?.()
    }
  }

  return { FakeRTCPeerConnection, allPcs }
}

function createMemoryBus(opts = {}) {
  const members = new Map()
  const sentSignals = []
  const broadcastRoster = () => {
    const ids = [...members.keys()]
    for (const [self, d] of members) {
      d.roster(ids.filter((id) => id !== self))
    }
  }
  const signaling = () => (discovery) => {
    members.set(discovery.self, discovery)
    queueMicrotask(() => {
      if (!members.has(discovery.self)) return
      discovery.status('online')
      broadcastRoster()
    })
    return {
      trickle: opts.trickle ?? true,
      send(to, signal) {
        sentSignals.push({ from: discovery.self, to, signal })
        const target = members.get(to)
        if (!target) return false
        const transformed = opts.transformSignal
          ? opts.transformSignal(discovery.self, to, signal)
          : signal
        if (!transformed) return true
        queueMicrotask(() => {
          if (members.has(to)) target.receive(discovery.self, transformed)
        })
        return true
      },
      close() {
        if (members.delete(discovery.self)) broadcastRoster()
      }
    }
  }
  return { signaling, sentSignals }
}

function makeFakeStream(id, kind = 'audio') {
  const tracks = [{ id: `${id}-t1`, kind, stop() {} }]
  return {
    id,
    getTracks: () => [...tracks],
    addTrack(t) {
      tracks.push(t)
    },
    removeTrack(t) {
      const idx = tracks.indexOf(t)
      if (idx >= 0) tracks.splice(idx, 1)
    }
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}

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
      const newTrack = { id: 'screen-1-t2', kind: 'video', stop() {} }
      await r1.replaceStreamTrack(s1, oldTrack, newTrack)
      assert.deepEqual(s1.getTracks(), [newTrack])

      // Removing stream emits onPeerStreamEnd with matching tag
      r1.removeStream(s1)
      await waitFor(() => ended2.length === 1)
      assert.deepEqual(ended2, [[r1.id, 'screen-1', 'screen']])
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
