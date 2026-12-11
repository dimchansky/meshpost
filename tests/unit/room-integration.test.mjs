// Room-level integration properties over the spec-faithful fake WebRTC hub and memory buses.
// Each block mirrors a browser e2e scenario (tests/lib/room.spec.mjs, tests/lib/security.spec.mjs) so a
// regression shows up here first: F5 session reclaim, MITM splice, transport resilience, the
// Room.send contract, media replace/failure, getStats and onError reporting.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { defaultIceServers, joinRoom } from '../../dist/room.js'
import { createRoomCrypto, toBase64Url, verifyPeerAuthMac } from '../../dist/crypto.js'
import { decodeCanonicalBase64Url, extractUniqueDtlsFingerprint } from '../../dist/identity.js'
import { buildProtectedReclaimStorageKey } from '../../dist/room-reclaim.js'
import {
  FakeMediaStream,
  createFakeWebRtcHub,
  createMemoryBus,
  makeFakeTrack,
  waitFor
} from './helpers/fake-webrtc.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const leaveNotice = 'meshpost/1/leave'
const authInitPrefix = 'meshpost/2/auth-init:'
const authProofPrefix = 'meshpost/2/auth-proof:'
const helloPrefix = 'meshpost/1/hello:'

/** RTCPeerConnection subclasses that record their instances per owner and count `track` events. */
function makePcFactory(hub) {
  const byOwner = new Map()
  let trackEvents = 0
  return {
    forOwner(owner) {
      const list = byOwner.get(owner) ?? []
      byOwner.set(owner, list)
      return class extends hub.FakeRTCPeerConnection {
        constructor(config) {
          super(config)
          list.push(this)
          this.addEventListener('track', () => {
            trackEvents++
          })
        }
      }
    },
    pcsOf: (owner) => byOwner.get(owner) ?? [],
    get trackEvents() {
      return trackEvents
    },
    /** The open connection of `a` whose remote end belongs to `b`. */
    between(a, b) {
      const theirs = byOwner.get(b) ?? []
      return (byOwner.get(a) ?? []).find(
        (pc) => pc.signalingState !== 'closed' && theirs.includes(hub.peerOf(pc))
      )
    }
  }
}

function watch(room) {
  const events = []
  const errors = []
  const packets = []
  const streams = []
  const streamEnds = []
  room.onPeerJoin((id) => events.push(['join', id]))
  room.onPeerLeave((id) => events.push(['leave', id]))
  room.onError((e) => errors.push(e))
  room.onPacket((from, bytes, delivery) => packets.push([from, [...bytes], delivery]))
  room.onPeerStream((id, stream, meta) => streams.push([id, stream, meta]))
  room.onPeerStreamEnd((id, stream, meta) => streamEnds.push([id, stream, meta]))
  return { events, errors, packets, streams, streamEnds }
}

const connected = (rooms) =>
  rooms.every((r) => rooms.every((o) => o === r || r.peers.includes(o.id)))

function makeTrack(id, kind = 'audio') {
  const track = makeFakeTrack(id, kind)
  track.stops = 0
  const stop = track.stop.bind(track)
  track.stop = () => {
    track.stops++
    stop()
  }
  return track
}

/** Wraps a signaling factory: captures the Discovery and lets the test cut the "tab" off. */
function tabSignaling(factory) {
  const ctl = { alive: true, discovery: null, inner: null }
  ctl.signaling = (d) => {
    ctl.discovery = d
    const proxy = {
      appId: d.appId,
      room: d.room,
      self: d.self,
      ...(d.password !== undefined ? { password: d.password } : {}),
      receive: (from, signal) => ctl.alive && d.receive(from, signal),
      status: (state, reason) => ctl.alive && d.status(state, reason),
      roster: (ids) => ctl.alive && d.roster(ids),
      error: (code, message) => ctl.alive && d.error(code, message)
    }
    ctl.inner = factory(proxy)
    return {
      trickle: ctl.inner.trickle,
      send: (to, signal) => (ctl.alive ? ctl.inner.send(to, signal) : true),
      close: () => ctl.inner.close()
    }
  }
  return ctl
}

/**
 * A tab-aware `window` (pagehide/pageshow listeners are recorded under the tab active while the
 * room was created) plus one shared `sessionStorage` store.
 */
function installBrowserTabs() {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const listeners = []
  const store = new Map()
  let current = null
  globalThis.window = {
    addEventListener(type, fn) {
      listeners.push({ tab: current, type, fn })
    },
    removeEventListener(type, fn) {
      const idx = listeners.findIndex((l) => l.type === type && l.fn === fn)
      if (idx >= 0) listeners.splice(idx, 1)
    }
  }
  globalThis.sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  }
  return {
    store,
    listeners,
    inTab(tab, fn) {
      current = tab
      try {
        return fn()
      } finally {
        current = null
      }
    },
    dispatch(tab, type, props = {}) {
      for (const l of listeners.filter((x) => x.tab === tab && x.type === type)) {
        l.fn({ type, persisted: false, ...props })
      }
    },
    restore() {
      if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
      else delete globalThis.window
      if (prevStorage) Object.defineProperty(globalThis, 'sessionStorage', prevStorage)
      else delete globalThis.sessionStorage
    }
  }
}

async function protectedReclaimKey(password, room, appId = 'meshpost') {
  const rc = createRoomCrypto(password, appId, room)
  try {
    return buildProtectedReclaimStorageKey(await rc.deriveReclaimScope())
  } finally {
    rc.dispose()
  }
}

const reliableFrames = (pcs) =>
  pcs.flatMap((pc) => (pc._getChannel(1)?.sentFrames ?? []).filter((f) => typeof f === 'string'))

// ---------------------------------------------------------------------------------------------
describe('F5 session reclaim through Room (pagehide + sessionStorage)', () => {
  const pw = 'reclaim-room-secret'

  for (const lostNotice of [false, true]) {
    it(`a reloaded tab replaces its ghost: leave(old) before join(new), promptly (leave notice ${
      lostNotice ? 'lost' : 'delivered'
    })`, async () => {
      const tabs = installBrowserTabs()
      const hub = createFakeWebRtcHub(
        lostNotice
          ? { onWireMessage: (_l, payload) => (payload === leaveNotice ? false : undefined) }
          : {}
      )
      const f = makePcFactory(hub)
      const bus = createMemoryBus()
      const rooms = []
      try {
        const roomName = 'reclaim-' + (lostNotice ? 'lost' : 'sent')
        const key = await protectedReclaimKey(pw, roomName)
        const A = tabs.inTab('A', () =>
          joinRoom(roomName, {
            password: pw,
            RTCPeerConnection: f.forOwner('A'),
            signaling: bus.signaling()
          })
        )
        rooms.push(A)
        const tabB = tabSignaling(bus.signaling())
        const B = tabs.inTab('B', () =>
          joinRoom(roomName, {
            password: pw,
            RTCPeerConnection: f.forOwner('B'),
            signaling: tabB.signaling
          })
        )
        rooms.push(B)
        const wa = watch(A)
        await waitFor(() => connected([A, B]))
        const mark = wa.events.length
        let leaveAt = 0
        let signalsAtLeave = 0
        A.onPeerLeave((id) => {
          if (id !== B.id) return
          leaveAt = Date.now()
          signalsAtLeave = bus.sentSignals.length
        })

        // F5: pagehide without leave(); the token lands in this tab's sessionStorage.
        tabs.dispatch('B', 'pagehide', { persisted: false })
        const token = JSON.parse(tabs.store.get(key))
        assert.equal(token.id, B.id)
        assert.ok(decodeCanonicalBase64Url(token.secret, 22, 16))
        if (!lostNotice) {
          await waitFor(() => leaveAt > 0, 1000)
          tabB.inner.close() // the unloading tab also leaves signaling
        }
        // The old page is gone: its RTCPeerConnections die, the peer only learns much later.
        tabB.alive = false
        for (const pc of f.pcsOf('B')) hub.vanish(pc, { channelCloseDelayMs: 3000 })

        const t0 = Date.now()
        const B2 = tabs.inTab('B', () =>
          joinRoom(roomName, {
            password: pw,
            RTCPeerConnection: f.forOwner('B2'),
            signaling: bus.signaling()
          })
        )
        rooms.push(B2)
        await waitFor(() => A.peers.length === 1 && A.peers[0] === B2.id, 2500)
        assert.deepEqual(wa.events.slice(mark), [
          ['leave', B.id],
          ['join', B2.id]
        ])
        assert.ok(!tabs.store.has(key), 'B2 consumed the reclaim token')
        if (lostNotice) {
          // Only the reclaim proof can have evicted the ghost (its channels close after 3 s).
          assert.ok(leaveAt - t0 < 1500, `ghost dropped after ${leaveAt - t0} ms`)
          const helloWithReclaim = reliableFrames(f.pcsOf('B2')).some(
            (fr) => fr.startsWith(helloPrefix) && fr.includes(token.secret)
          )
          assert.ok(helloWithReclaim, 'B2 proved the reclaim in its hello')
          // The ghost is superseded: never dialled again, even when the roster still lists it.
          bus.broadcastRoster()
          await sleep(600)
          const redials = bus.sentSignals
            .slice(signalsAtLeave)
            .filter((s) => s.from === A.id && s.to === B.id)
          assert.deepEqual(redials, [])
        }
        assert.deepEqual(A.peers, [B2.id])
        assert.ok(B2.peers.includes(A.id))
        assert.deepEqual(wa.errors, [])
      } finally {
        for (const r of rooms) r.leave()
        tabs.restore()
      }
    })
  }

  it('a spoofed reclaim (wrong secret, other room scope, wrong password) never kicks a live peer', async () => {
    const tabs = installBrowserTabs()
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const bus = createMemoryBus()
    const rooms = []
    const roomName = 'reclaim-spoof'
    try {
      const key = await protectedReclaimKey(pw, roomName)
      const A = tabs.inTab('A', () =>
        joinRoom(roomName, {
          password: pw,
          RTCPeerConnection: f.forOwner('A'),
          signaling: bus.signaling()
        })
      )
      const B = tabs.inTab('B', () =>
        joinRoom(roomName, {
          password: pw,
          RTCPeerConnection: f.forOwner('B'),
          signaling: bus.signaling()
        })
      )
      rooms.push(A, B)
      const wa = watch(A)
      await waitFor(() => connected([A, B]))

      // Capture B's REAL token: a bfcache pagehide (persisted) stores it without a leave notice.
      tabs.dispatch('B', 'pagehide', { persisted: true })
      const real = JSON.parse(tabs.store.get(key))
      assert.equal(real.id, B.id)
      tabs.store.delete(key) // pageshow: B stays alive
      await sleep(50)
      assert.deepEqual(A.peers, [B.id], 'a persisted pagehide sends no leave notice')

      const join = (owner, opts) => {
        const r = tabs.inTab(owner, () =>
          joinRoom(opts.room ?? roomName, {
            password: opts.password ?? pw,
            RTCPeerConnection: f.forOwner(owner),
            signaling: bus.signaling()
          })
        )
        rooms.push(r)
        return r
      }

      // 1. Right id, wrong secret: C joins normally but B is not kicked.
      tabs.store.set(
        key,
        JSON.stringify({
          id: B.id,
          secret: toBase64Url(new Uint8Array(16).fill(7)),
          ts: Date.now()
        })
      )
      const C = join('C', {})
      await waitFor(() => !tabs.store.has(key))
      await waitFor(() => A.peers.includes(C.id))
      assert.ok(
        reliableFrames(f.pcsOf('C')).some(
          (fr) => fr.startsWith(helloPrefix) && fr.includes('"reclaim"')
        ),
        'C really sent the spoofed reclaim'
      )
      assert.ok(A.peers.includes(B.id))
      C.leave()

      // 2. Real token, but stored under another room's scope: not read by a room in this one.
      const otherKey = await protectedReclaimKey(pw, 'reclaim-other')
      tabs.store.set(otherKey, JSON.stringify({ ...real, ts: Date.now() }))
      const D = join('D', {})
      await waitFor(() => A.peers.includes(D.id))
      assert.ok(tabs.store.has(otherKey), 'the other room scope is untouched')
      assert.ok(!reliableFrames(f.pcsOf('D')).some((fr) => fr.includes(real.secret)))
      assert.ok(A.peers.includes(B.id))
      D.leave()
      tabs.store.delete(otherKey)

      // 3. Real token, wrong password: authentication fails first, the secret never leaves.
      const wrongKey = await protectedReclaimKey('wrong-password', roomName)
      tabs.store.set(wrongKey, JSON.stringify({ ...real, ts: Date.now() }))
      const E = join('E', { password: 'wrong-password' })
      await waitFor(() => !tabs.store.has(wrongKey))
      await waitFor(() => wa.errors.some((e) => e.code === 'auth-failed' && e.peerId === E.id))
      assert.ok(!reliableFrames(f.pcsOf('E')).some((fr) => fr.includes(real.secret)))
      assert.ok(A.peers.includes(B.id))
      assert.ok(!A.peers.includes(E.id))
      E.leave()

      assert.ok(!wa.events.some(([k, id]) => k === 'leave' && id === B.id), 'B was never kicked')

      // Positive control: the same real token under the right scope DOES replace B.
      tabs.store.set(key, JSON.stringify({ ...real, ts: Date.now() }))
      const mark = wa.events.length
      const G = join('G', {})
      await waitFor(() => A.peers.includes(G.id) && !A.peers.includes(B.id))
      assert.deepEqual(
        wa.events.slice(mark).filter(([, id]) => id === B.id || id === G.id),
        [
          ['leave', B.id],
          ['join', G.id]
        ]
      )
    } finally {
      for (const r of rooms) r.leave()
      tabs.restore()
    }
  })
})

// ---------------------------------------------------------------------------------------------
describe('MITM splice at signaling level (password room)', () => {
  it('no link becomes ready, no media flows, only auth frames cross, auth-failed is reported once', async () => {
    const pw = 'splice-secret'
    const roomName = 'mitm-splice-room'
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const Leg = f.forOwner('M')
    const discoveries = new Map()
    const bridges = []
    const pendingLegs = new Map()

    const forward = (dc, queue, data) => {
      if (dc.readyState === 'open') dc.send(data)
      else queue.push(data)
    }
    const makeLeg = () => {
      const pc = new Leg()
      const dcs = [
        pc.createDataChannel('meshpost/1/unreliable', {
          negotiated: true,
          id: 0,
          ordered: false,
          maxRetransmits: 0
        }),
        pc.createDataChannel('meshpost/1/reliable', { negotiated: true, id: 1 })
      ]
      return { pc, dcs, queues: [[], []] }
    }
    // Mallory relays every frame verbatim between the leg facing `x` and the leg facing `y`.
    const bridge = (legX, legY, x, y) => {
      const record = { legX, legY, x, y, frames: [] }
      for (const [a, b, from] of [
        [legX, legY, x],
        [legY, legX, y]
      ]) {
        for (const id of [0, 1]) {
          a.dcs[id].onmessage = ({ data }) => {
            record.frames.push({ from, id, data })
            forward(b.dcs[id], b.queues[id], data)
          }
          a.dcs[id].onopen = () => {
            for (const data of a.queues[id].splice(0)) a.dcs[id].send(data)
          }
        }
      }
      bridges.push(record)
    }
    const deliver = (to, from, signal) =>
      queueMicrotask(() => discoveries.get(to)?.receive(from, signal))

    const relay = (d) => {
      discoveries.set(d.self, d)
      queueMicrotask(() => {
        d.status('online')
        if (discoveries.size === 2) {
          for (const [id, disc] of discoveries)
            disc.roster([...discoveries.keys()].filter((x) => x !== id))
        }
      })
      return {
        trickle: true,
        send(to, signal) {
          const from = d.self
          if (signal.kind === 'need') deliver(to, from, signal)
          else if (signal.kind === 'offer') {
            void (async () => {
              const legX = makeLeg()
              const legY = makeLeg()
              bridge(legX, legY, from, to)
              await legX.pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp })
              const answer = await legX.pc.createAnswer()
              await legX.pc.setLocalDescription(answer)
              deliver(from, to, { kind: 'answer', attempt: signal.attempt, sdp: answer.sdp })
              const offer = await legY.pc.createOffer()
              await legY.pc.setLocalDescription(offer)
              pendingLegs.set(`${to}:${signal.attempt}`, legY)
              deliver(to, from, { kind: 'offer', attempt: signal.attempt, sdp: offer.sdp })
            })().catch(() => {})
          } else if (signal.kind === 'answer') {
            const legY = pendingLegs.get(`${from}:${signal.attempt}`)
            void legY?.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp }).catch(() => {})
          }
          return true
        },
        close() {
          discoveries.delete(d.self)
        }
      }
    }

    const streamA = new FakeMediaStream([makeTrack('alice-mic')])
    const streamB = new FakeMediaStream([makeTrack('bob-cam', 'video')])
    const alice = joinRoom(roomName, {
      password: pw,
      RTCPeerConnection: f.forOwner('alice'),
      signaling: relay
    })
    const bob = joinRoom(roomName, {
      password: pw,
      RTCPeerConnection: f.forOwner('bob'),
      signaling: relay
    })
    alice.addStream(streamA, { tag: 'voice' })
    bob.addStream(streamB)
    const wa = watch(alice)
    const wb = watch(bob)
    try {
      await waitFor(() => bridges.length >= 1)
      // Published during the handshake.
      alice.addStream(new FakeMediaStream([makeTrack('alice-screen', 'video')]))
      await waitFor(
        () =>
          bridges.length >= 3 &&
          (wa.errors.some((e) => e.code === 'auth-failed') ||
            wb.errors.some((e) => e.code === 'auth-failed')),
        8000
      )
      await sleep(100)

      assert.deepEqual(alice.peers, [])
      assert.deepEqual(bob.peers, [])
      assert.deepEqual(wa.events, [])
      assert.deepEqual(wb.events, [])
      assert.deepEqual(wa.packets, [])
      assert.deepEqual(wb.streams, [])
      assert.equal(f.trackEvents, 0, 'no ontrack on any leg or room connection')
      for (const pc of [...f.pcsOf('alice'), ...f.pcsOf('bob'), ...f.pcsOf('M')]) {
        assert.equal(pc.addTrackCalls, 0)
        for (const sdp of pc.createdOffers) assert.doesNotMatch(sdp, /m=audio|m=video/)
      }
      const relayed = bridges.flatMap((b) => b.frames)
      assert.ok(relayed.some(({ data }) => String(data).startsWith(authProofPrefix)))
      for (const { data, id } of relayed) {
        assert.equal(id, 1)
        assert.equal(typeof data, 'string')
        assert.ok(data.startsWith(authInitPrefix) || data.startsWith(authProofPrefix), data)
      }
      for (const w of [wa, wb]) {
        assert.ok(w.errors.filter((e) => e.code === 'auth-failed').length <= 1, 'deduped')
        for (const e of w.errors) assert.equal(e.code, 'auth-failed')
      }

      // The relayed MAC is bound to the spliced leg, so it never verifies for the direct pair.
      const b0 = bridges.find(
        (b) =>
          b.frames.some((fr) => fr.from === b.x && fr.data.startsWith(authProofPrefix)) &&
          b.frames.some((fr) => fr.from === b.y && fr.data.startsWith(authInitPrefix))
      )
      assert.ok(b0, 'a bridge carried a full proof')
      const nonceOf = (from) =>
        decodeCanonicalBase64Url(
          JSON.parse(
            b0.frames
              .find((fr) => fr.from === from && fr.data.startsWith(authInitPrefix))
              .data.slice(authInitPrefix.length)
          ).n,
          22,
          16
        )
      const proof = JSON.parse(
        b0.frames
          .find((fr) => fr.from === b0.x && fr.data.startsWith(authProofPrefix))
          .data.slice(authProofPrefix.length)
      )
      const mac = decodeCanonicalBase64Url(proof.mac, 43, 32)
      const fpOf = (pc) => extractUniqueDtlsFingerprint(pc.localDescription.sdp)
      const xPc = hub.peerOf(b0.legX.pc)
      const yPc = hub.peerOf(b0.legY.pc)
      const rc = createRoomCrypto(pw, 'meshpost', roomName)
      try {
        const key = await rc.derivePeerAuthKey()
        const params = {
          appId: 'meshpost',
          room: roomName,
          proverId: b0.x,
          verifierId: b0.y,
          proverNonce: nonceOf(b0.x),
          verifierNonce: nonceOf(b0.y)
        }
        assert.equal(
          await verifyPeerAuthMac(key, mac, {
            ...params,
            proverFp: fpOf(xPc),
            verifierFp: fpOf(b0.legX.pc)
          }),
          true,
          'control: the MAC verifies for the leg it was made on'
        )
        assert.equal(
          await verifyPeerAuthMac(key, mac, {
            ...params,
            proverFp: fpOf(xPc),
            verifierFp: fpOf(yPc)
          }),
          false
        )
        assert.equal(
          await verifyPeerAuthMac(key, mac, {
            ...params,
            proverFp: fpOf(b0.legY.pc),
            verifierFp: fpOf(yPc)
          }),
          false,
          'as seen by the victim on the other leg'
        )
      } finally {
        rc.dispose()
      }
    } finally {
      alice.leave()
      bob.leave()
      for (const pc of f.pcsOf('M')) pc.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
describe('Transport resilience through Room', () => {
  const pair = (bus, f, opts = {}, names = ['A', 'B']) => {
    const taps = {}
    const rooms = names.map((n) => {
      const tap = tabSignaling(bus.signaling())
      taps[n] = tap
      return joinRoom(opts.room ?? 'resilience', {
        RTCPeerConnection: f.forOwner(n),
        signaling: tap.signaling,
        ...opts.roomOptions
      })
    })
    return { rooms, taps }
  }
  const roles = (A, B) => (A.id < B.id ? { offerer: A, answerer: B } : { offerer: B, answerer: A })

  it('a lost answer is retried and a stale answer replayed later is ignored', async () => {
    let dropped = null
    const bus = createMemoryBus({
      transformSignal(_from, _to, signal) {
        if (signal.kind === 'answer' && !dropped) {
          dropped = signal
          return null
        }
        return signal
      }
    })
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const { rooms, taps } = pair(bus, f, { roomOptions: { handshakeTimeoutMs: 600 } })
    const [A, B] = rooms
    const wa = watch(A)
    const wb = watch(B)
    try {
      await waitFor(() => connected([A, B]), 8000)
      assert.ok(dropped)
      const { offerer, answerer } = roles(A, B)
      const offererTap = offerer === A ? taps.A : taps.B
      offererTap.discovery.receive(answerer.id, dropped)
      await sleep(50)
      assert.deepEqual(
        A.send(new Uint8Array([38]), { delivery: 'reliable' }),
        new Map([[B.id, 'accepted']])
      )
      await waitFor(() => wb.packets.some(([from, b]) => from === A.id && b[0] === 38))
      assert.deepEqual(wa.events, [['join', B.id]])
      assert.deepEqual(wb.events, [['join', A.id]])
    } finally {
      A.leave()
      B.leave()
    }
  })

  it('a lost offer is re-sent on need well before handshakeTimeoutMs', async () => {
    let droppedOffer = null
    const bus = createMemoryBus({
      transformSignal(_from, _to, signal) {
        if (signal.kind === 'offer' && !droppedOffer) {
          droppedOffer = signal
          return null
        }
        return signal
      }
    })
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const t0 = Date.now()
    const { rooms } = pair(bus, f, { roomOptions: { handshakeTimeoutMs: 30_000 } })
    const [A, B] = rooms
    const wa = watch(A)
    const wb = watch(B)
    try {
      await waitFor(() => connected([A, B]), 5000)
      assert.ok(Date.now() - t0 < 5000)
      assert.ok(droppedOffer)
      const resent = bus.sentSignals.filter(
        (s) => s.signal.kind === 'offer' && s.signal.attempt === droppedOffer.attempt
      )
      assert.ok(resent.length >= 2, 'the same offer was re-published')
      assert.ok(bus.sentSignals.some((s) => s.signal.kind === 'need'))
      assert.deepEqual(wa.events, [['join', B.id]])
      assert.deepEqual(wb.events, [['join', A.id]])
    } finally {
      A.leave()
      B.leave()
    }
  })

  it('an asymmetric one-sided drop restarts the link via need(previous)', async () => {
    const bus = createMemoryBus()
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const { rooms } = pair(bus, f, { roomOptions: { handshakeTimeoutMs: 30_000 } })
    const [A, B] = rooms
    const wa = watch(A)
    const wb = watch(B)
    try {
      await waitFor(() => connected([A, B]))
      const { offerer, answerer } = roles(A, B)
      const ansOwner = answerer === A ? 'A' : 'B'
      const offOwner = answerer === A ? 'B' : 'A'
      const ansPc = f.between(ansOwner, offOwner)
      const offPc = f.between(offOwner, ansOwner)
      const attempt = bus.sentSignals.find((s) => s.signal.kind === 'offer').signal.attempt
      const mark = bus.sentSignals.length
      const t0 = Date.now()
      hub.kill(ansPc) // only the answerer notices; the offerer's link still looks ready
      const offW = offerer === A ? wa : wb
      await waitFor(() => offW.events.length >= 3, 5000)
      assert.ok(Date.now() - t0 < 3000, 'recovered without waiting for a timeout')
      assert.ok(
        bus.sentSignals
          .slice(mark)
          .some(
            (s) =>
              s.from === answerer.id && s.signal.kind === 'need' && s.signal.previous === attempt
          )
      )
      assert.deepEqual(offW.events, [
        ['join', answerer.id],
        ['leave', answerer.id],
        ['join', answerer.id]
      ])
      assert.equal(offPc.signalingState, 'closed')
      await waitFor(() => connected([A, B]))
      assert.deepEqual(
        offerer.send(new Uint8Array([88]), { delivery: 'reliable' }),
        new Map([[answerer.id, 'accepted']])
      )
      const ansW = answerer === A ? wa : wb
      await waitFor(() => ansW.packets.some(([, b]) => b[0] === 88))
    } finally {
      A.leave()
      B.leave()
    }
  })

  it("signaling status('online') with no roster event resumes dialing", async () => {
    let partitioned = false
    let partitionedId = null
    const bus = createMemoryBus({
      transformSignal: (from, to, signal) =>
        partitioned && (from === partitionedId || to === partitionedId) ? null : signal
    })
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const { rooms, taps } = pair(bus, f, { roomOptions: { handshakeTimeoutMs: 30_000 } })
    const [A, B] = rooms
    const wa = watch(A)
    try {
      await waitFor(() => connected([A, B]))
      let rosters = 0
      const dA = taps.A.discovery
      const origRoster = dA.roster
      dA.roster = (ids) => {
        rosters++
        origRoster(ids)
      }
      partitionedId = A.id
      partitioned = true
      taps.A.discovery.status('offline')
      assert.equal(A.signalingState, 'offline')
      hub.kill(f.between('A', 'B'))
      hub.kill(f.between('B', 'A'))
      await waitFor(() => A.peers.length === 0 && B.peers.length === 0)
      await sleep(500) // B's retries go nowhere while A is partitioned
      assert.deepEqual(A.peers, [])
      partitioned = false
      taps.A.discovery.status('online')
      await waitFor(() => connected([A, B]), 4000) // throws if recovery takes longer
      assert.equal(rosters, 0, 'recovered without a roster event')
      assert.deepEqual(
        A.send(new Uint8Array([12, 34]), { delivery: 'reliable' }),
        new Map([[B.id, 'accepted']])
      )
      assert.deepEqual(
        wa.events.map(([k]) => k),
        ['join', 'leave', 'join']
      )
    } finally {
      A.leave()
      B.leave()
    }
  })

  it('a killed connection (both ends failed) and a vanished peer connection reconnect', async () => {
    const bus = createMemoryBus()
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const { rooms } = pair(bus, f, { roomOptions: { handshakeTimeoutMs: 30_000 } })
    const [A, B] = rooms
    const wa = watch(A)
    const wb = watch(B)
    try {
      await waitFor(() => connected([A, B]))
      hub.kill(f.between('A', 'B'))
      hub.kill(f.between('B', 'A'))
      await waitFor(() => wa.events.length >= 3 && wb.events.length >= 3 && connected([A, B]), 5000)
      assert.deepEqual(
        wa.events.map(([k]) => k),
        ['join', 'leave', 'join']
      )
      assert.deepEqual(
        wb.events.map(([k]) => k),
        ['join', 'leave', 'join']
      )
      assert.ok(
        !wa.errors.some((e) => e.code === 'ice-failed'),
        'a ready link failing is not reported'
      )

      // B's connection disappears without any local event; A learns via its channels closing.
      const t0 = Date.now()
      hub.vanish(f.between('B', 'A'))
      await waitFor(() => wa.events.length >= 5 && wb.events.length >= 5 && connected([A, B]), 5000)
      assert.ok(Date.now() - t0 < 4000)
      assert.deepEqual(
        wa.events.map(([k]) => k),
        ['join', 'leave', 'join', 'leave', 'join']
      )
      assert.deepEqual(
        wb.events.map(([k]) => k),
        ['join', 'leave', 'join', 'leave', 'join']
      )
      assert.deepEqual(
        B.send(new Uint8Array([5]), { delivery: 'reliable' }),
        new Map([[A.id, 'accepted']])
      )
      await waitFor(() => wa.packets.some(([, b]) => b[0] === 5))
    } finally {
      A.leave()
      B.leave()
    }
  })

  it('duplicate answers and malformed signals do not break a live link', async () => {
    const bus = createMemoryBus()
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const taps = {}
    const mk = (n) => {
      const base = bus.signaling()
      const sig = (d) => {
        taps[n] = d
        const s = base(d)
        return {
          trickle: s.trickle,
          send(to, signal) {
            if (signal.kind === 'answer') s.send(to, signal)
            return s.send(to, signal)
          },
          close: () => s.close()
        }
      }
      return joinRoom('dup-answer', { RTCPeerConnection: f.forOwner(n), signaling: sig })
    }
    const A = mk('A')
    const B = mk('B')
    const wa = watch(A)
    const wb = watch(B)
    try {
      await waitFor(() => connected([A, B]))
      const pcA = f.between('A', 'B')
      for (const [d, from] of [
        [taps.A, B.id],
        [taps.B, A.id]
      ]) {
        d.receive(from, { kind: 'offer' })
        d.receive(from, { kind: 'bogus' })
        d.receive(from, { kind: 'offer', attempt: Number.MAX_SAFE_INTEGER, sdp: 'v=0\r\ninvalid' })
        d.receive(from, { kind: 'offer', attempt: 0x7fffffff, sdp: 'v=0\r\ninvalid' })
        d.receive(from, { kind: 'answer', attempt: 1, sdp: 'garbage' })
        d.receive(from, { kind: 'ice', attempt: 0x7fffffff, candidates: [{ candidate: '' }] })
        d.receive(from, { kind: 'need', previous: -1 })
        d.receive(from, null)
      }
      await sleep(100)
      assert.equal(f.between('A', 'B'), pcA, 'the live connection was not replaced')
      assert.deepEqual(
        A.send(new Uint8Array([55, 66]), { delivery: 'reliable' }),
        new Map([[B.id, 'accepted']])
      )
      await waitFor(() => wb.packets.some(([, b]) => b[0] === 55 && b[1] === 66))
      assert.deepEqual(wa.events, [['join', B.id]])
      assert.deepEqual(wb.events, [['join', A.id]])
      assert.deepEqual([...wa.errors, ...wb.errors], [])
    } finally {
      A.leave()
      B.leave()
    }
  })
})

// ---------------------------------------------------------------------------------------------
describe('Room.send contract and lifecycle', () => {
  it('size limits, unavailable targets, busy backpressure with onDrain, unsubscribe', async () => {
    const hub = createFakeWebRtcHub({ drainDelayMs: 150 })
    const f = makePcFactory(hub)
    const bus = createMemoryBus()
    const A = joinRoom('send-contract', {
      RTCPeerConnection: f.forOwner('A'),
      signaling: bus.signaling()
    })
    const B = joinRoom('send-contract', {
      RTCPeerConnection: f.forOwner('B'),
      signaling: bus.signaling()
    })
    const wb = watch(B)
    try {
      await waitFor(() => connected([A, B]))
      assert.deepEqual(
        A.send(new Uint8Array(0), { to: B.id, delivery: 'reliable' }),
        new Map([[B.id, 'accepted']])
      )
      assert.deepEqual(
        A.send(new Uint8Array(16384), { to: B.id, delivery: 'reliable' }),
        new Map([[B.id, 'accepted']])
      )
      await waitFor(() => wb.packets.some(([, b]) => b.length === 16384))
      assert.ok(wb.packets.some(([, b, d]) => b.length === 0 && d === 'reliable'))
      assert.deepEqual(A.send(new Uint8Array(16385)), new Map([[B.id, 'too-large']]))
      assert.deepEqual(
        A.send(new Uint8Array([1]), { to: 'absent' }),
        new Map([['absent', 'unavailable']])
      )
      assert.deepEqual(A.send(new Uint8Array([1]), { to: A.id }), new Map([[A.id, 'unavailable']]))
      assert.throws(() => A.send([1]), TypeError)
      assert.throws(() => A.send(new Uint8Array(1), { delivery: 'fast' }), TypeError)

      // Unreliable limit is 64 KiB queued: four full packets fit, the fifth is busy until it drains.
      const drains = []
      A.onDrain((id, delivery) => drains.push([id, delivery]))
      for (let i = 0; i < 4; i++) {
        assert.equal(A.send(new Uint8Array(16384), { to: B.id }).get(B.id), 'accepted')
      }
      assert.equal(A.send(new Uint8Array(16384), { to: B.id }).get(B.id), 'busy')
      assert.equal(
        A.send(new Uint8Array(1), { to: B.id, delivery: 'reliable' }).get(B.id),
        'accepted'
      )
      await waitFor(() => drains.some(([id, d]) => id === B.id && d === 'unreliable'), 2000)
      assert.equal(A.send(new Uint8Array(16384), { to: B.id }).get(B.id), 'accepted')

      // Unsubscribe functions and { once }.
      let unexpected = 0
      const off = B.onPacket(() => unexpected++)
      off()
      off()
      let onceCalls = 0
      B.onPacket(() => onceCalls++, { once: true })
      const ac = new AbortController()
      let aborted = 0
      B.onPacket(() => aborted++, { signal: ac.signal })
      ac.abort()
      const before = wb.packets.length
      A.send(new Uint8Array([9]), { to: B.id, delivery: 'reliable' })
      A.send(new Uint8Array([10]), { to: B.id, delivery: 'reliable' })
      await waitFor(() => wb.packets.length >= before + 2)
      assert.equal(unexpected, 0)
      assert.equal(onceCalls, 1)
      assert.equal(aborted, 0)
    } finally {
      A.leave()
      B.leave()
    }
  })

  it('leave: closed once, onPeerLeave sees closed, send/addStream throw, getStats null', async () => {
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const bus = createMemoryBus()
    const A = joinRoom('leave-contract', {
      RTCPeerConnection: f.forOwner('A'),
      signaling: bus.signaling()
    })
    const B = joinRoom('leave-contract', {
      RTCPeerConnection: f.forOwner('B'),
      signaling: bus.signaling()
    })
    const wb = watch(B)
    try {
      await waitFor(() => connected([A, B]))
      const statuses = []
      A.onSignalingChange((s) => statuses.push(s))
      const leaveStates = []
      A.onPeerLeave(() => leaveStates.push(A.signalingState))
      A.leave()
      A.leave()
      assert.deepEqual(statuses, ['closed'])
      assert.deepEqual(leaveStates, ['closed'])
      assert.equal(A.signalingState, 'closed')
      assert.deepEqual(A.peers, [])
      assert.throws(() => A.send(new Uint8Array(1)), /closed/)
      assert.throws(() => A.addStream(new FakeMediaStream([makeTrack('x')])), /closed/)
      await assert.rejects(
        A.replaceStreamTrack(new FakeMediaStream([]), makeTrack('a'), makeTrack('b')),
        /closed/
      )
      assert.equal(await A.getStats(B.id), null)
      assert.equal(A.peerUserId(B.id), null)
      A.removeStream(new FakeMediaStream([]))
      // The flushed leave notice reaches B promptly.
      await waitFor(() => wb.events.some(([k, id]) => k === 'leave' && id === A.id), 1000)
    } finally {
      A.leave()
      B.leave()
    }
  })

  it('joinRoom validation, synchronous adapters and RTC configuration', async () => {
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const noop = () => ({ send: () => true, close() {} })
    const PC = hub.FakeRTCPeerConnection
    assert.throws(
      () => joinRoom('bad name!', { RTCPeerConnection: PC, signaling: noop }),
      TypeError
    )
    assert.throws(() => joinRoom('', { RTCPeerConnection: PC, signaling: noop }), TypeError)
    assert.throws(
      () =>
        joinRoom('bad-rtc', {
          RTCPeerConnection: PC,
          signaling: noop,
          rtcConfig: { iceServers: [{ urls: 'not-a-valid-url' }] }
        }),
      SyntaxError
    )
    assert.throws(
      () =>
        joinRoom('bad-turn', {
          RTCPeerConnection: PC,
          signaling: noop,
          turnConfig: [{ urls: 'turn:t.example:3478' }]
        }),
      (e) => e.name === 'InvalidAccessError'
    )
    assert.throws(
      () => joinRoom('pw', { RTCPeerConnection: PC, signaling: noop, password: '' }),
      TypeError
    )

    // Synchronous adapter callbacks inside the factory: no TDZ error, and dialing happens.
    for (const peer of [
      'ffffffff-ffff-4fff-bfff-ffffffffffff',
      '00000000-0000-4000-8000-000000000001'
    ]) {
      const sent = []
      const errors = []
      const room = joinRoom('sync-adapter', {
        RTCPeerConnection: PC,
        signaling: (d) => {
          d.status('online')
          d.roster([peer])
          return { send: (to, s) => (sent.push([to, s.kind]), true), close() {} }
        }
      })
      room.onError((e) => errors.push(e))
      try {
        assert.equal(room.signalingState, 'online')
        const expected = room.id < peer ? 'offer' : 'need'
        await waitFor(() => sent.some(([to, k]) => to === peer && k === expected))
        assert.deepEqual(errors, [])
      } finally {
        room.leave()
      }
    }

    // rtcConfig.iceServers + turnConfig reach every RTCPeerConnection; defaults otherwise.
    const turn = { urls: ['turn:turn.example:3478?transport=udp'], username: 'u', credential: 'c' }
    const stun = { urls: 'stun:stun.example:3478' }
    const bus = createMemoryBus()
    const A = joinRoom('rtc-config', {
      RTCPeerConnection: f.forOwner('A'),
      signaling: bus.signaling(),
      rtcConfig: { iceServers: [stun], iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle' },
      turnConfig: [turn]
    })
    const B = joinRoom('rtc-config', {
      RTCPeerConnection: f.forOwner('B'),
      signaling: bus.signaling(),
      turnConfig: [turn]
    })
    try {
      await waitFor(() => connected([A, B]))
      const pcA = f.between('A', 'B')
      assert.deepEqual(pcA._config.iceServers, [stun, turn])
      assert.equal(pcA._config.iceTransportPolicy, 'relay')
      assert.equal(pcA._config.bundlePolicy, 'max-bundle')
      // The validation connection used the same configuration.
      assert.deepEqual(f.pcsOf('A')[0]._config.iceServers, [stun, turn])
      assert.deepEqual(f.between('B', 'A')._config.iceServers, [...defaultIceServers, turn])
    } finally {
      A.leave()
      B.leave()
    }
  })
})

// ---------------------------------------------------------------------------------------------
describe('Media replace/failure over Room', () => {
  it('a replaceTrack failure drops only that peer once; the healthy link is untouched, no rollback, no stop()', async () => {
    let faultPc = null
    const hub = createFakeWebRtcHub({
      faults: { replaceTrack: (pc) => (pc === faultPc ? 'throw' : undefined) }
    })
    const f = makePcFactory(hub)
    const bus = createMemoryBus()
    const t1 = makeTrack('mic-1')
    const t2 = makeTrack('mic-2')
    const stream = new FakeMediaStream([t1])
    const mk = (n) =>
      joinRoom('replace-fail', { RTCPeerConnection: f.forOwner(n), signaling: bus.signaling() })
    const A = mk('A')
    A.addStream(stream, { tag: 'voice' })
    const wa = watch(A)
    const B = mk('B')
    const C = mk('C')
    const wb = watch(B)
    const wc = watch(C)
    const rooms = [A, B, C]
    try {
      await waitFor(() => connected([A, B, C]))
      await waitFor(() => wb.streams.length === 1 && wc.streams.length === 1)
      const pcAB = f.between('A', 'B')
      faultPc = f.between('A', 'C')
      const senderAB = pcAB.getSenders().find((s) => s.track === t1)
      assert.ok(senderAB)

      await A.replaceStreamTrack(stream, t1, t2)
      await waitFor(
        () => wa.events.filter(([k]) => k === 'join').length >= 3 && connected([A, B, C]),
        5000
      )
      await sleep(100)
      assert.deepEqual(
        wa.events.filter(([k]) => k === 'leave'),
        [['leave', C.id]],
        'only the failing peer left, exactly once'
      )
      assert.ok(wa.errors.some((e) => e.code === 'media-error' && e.peerId === C.id))
      assert.ok(!wa.errors.some((e) => e.peerId === B.id))
      assert.equal(f.between('A', 'B'), pcAB, 'healthy connection not recreated')
      assert.deepEqual(senderAB.replaced, [t2], 'no rollback to the old track')
      assert.equal(senderAB.track, t2)
      assert.deepEqual(
        wb.events.filter(([, id]) => id === A.id),
        [['join', A.id]]
      )
      assert.deepEqual(
        wb.streams[0][1].getTracks().map((t) => t._source),
        [t2]
      )

      // C reconnected and receives the new track.
      await waitFor(() => wc.streams.length >= 2)
      const lastC = wc.streams.at(-1)[1]
      assert.deepEqual(
        lastC.getTracks().map((t) => t._source),
        [t2]
      )

      // A late joiner receives exactly one stream carrying one (the new) track.
      const D = mk('D')
      rooms.push(D)
      const wd = watch(D)
      await waitFor(() => connected([A, B, C, D]) && wd.streams.some(([id]) => id === A.id))
      await sleep(150)
      const fromA = wd.streams.filter(([id]) => id === A.id)
      assert.equal(fromA.length, 1)
      assert.equal(fromA[0][2].tag, 'voice')
      assert.deepEqual(
        fromA[0][1].getTracks().map((t) => t._source),
        [t2]
      )
      assert.equal(t1.stops + t2.stops, 0, 'the library never stops published tracks')
    } finally {
      for (const r of rooms) r.leave()
    }
    assert.equal(t1.stops + t2.stops, 0, 'not even on leave')
  })

  it('removeStream of a stream whose addStream was rejected does not detach the owner publication', async () => {
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const bus = createMemoryBus()
    const t1 = makeTrack('shared-track')
    const s1 = new FakeMediaStream([t1])
    const s2 = new FakeMediaStream([t1])
    const A = joinRoom('reject-remove', {
      RTCPeerConnection: f.forOwner('A'),
      signaling: bus.signaling()
    })
    const B = joinRoom('reject-remove', {
      RTCPeerConnection: f.forOwner('B'),
      signaling: bus.signaling()
    })
    const wb = watch(B)
    const rooms = [A, B]
    try {
      A.addStream(s1)
      await waitFor(() => connected([A, B]) && wb.streams.length === 1)
      assert.throws(() => A.addStream(s2), /already published/)
      assert.throws(() => A.addStream(s2, B.id), /already published/)
      A.removeStream(s2)
      A.removeStream(s2, B.id)
      await sleep(150)
      assert.deepEqual(wb.streamEnds, [])
      assert.equal(
        f
          .between('A', 'B')
          .getSenders()
          .filter((s) => s.track === t1).length,
        1
      )
      const C = joinRoom('reject-remove', {
        RTCPeerConnection: f.forOwner('C'),
        signaling: bus.signaling()
      })
      rooms.push(C)
      const wc = watch(C)
      await waitFor(() => connected([A, B, C]) && wc.streams.some(([id]) => id === A.id))
      const got = wc.streams.filter(([id]) => id === A.id)
      assert.equal(got.length, 1)
      assert.equal(got[0][1].id, s1.id)
      assert.deepEqual(
        got[0][1].getTracks().map((t) => t._source),
        [t1]
      )
    } finally {
      for (const r of rooms) r.leave()
    }
  })

  for (const password of [undefined, 'pre-ready-pw']) {
    it(`replaceStreamTrack before ready survives into ready (${password ? 'password' : 'open'} room)`, async () => {
      let release
      const gate = new Promise((r) => (release = r))
      let held = 0
      const bus = createMemoryBus({
        holdSignal: (_from, _to, signal) => {
          if (signal.kind !== 'answer') return undefined
          held++
          return gate
        }
      })
      const hub = createFakeWebRtcHub()
      const f = makePcFactory(hub)
      const t1 = makeTrack('cam-1', 'video')
      const t2 = makeTrack('cam-2', 'video')
      const stream = new FakeMediaStream([t1])
      const opts = (n) => ({
        RTCPeerConnection: f.forOwner(n),
        signaling: bus.signaling(),
        ...(password ? { password } : {})
      })
      const A = joinRoom('pre-ready-replace', opts('A'))
      A.addStream(stream, { tag: 'cam' })
      const B = joinRoom('pre-ready-replace', opts('B'))
      const wb = watch(B)
      try {
        // A's link exists (offerer: waiting for the held answer; answerer: its answer is held).
        const linkPc = () => f.pcsOf('A').find((pc) => pc.signalingState !== 'closed')
        await waitFor(() => held > 0 && linkPc() !== undefined)
        assert.deepEqual(A.peers, [])
        await A.replaceStreamTrack(stream, t1, t2)
        const pcAB = linkPc()
        for (const s of pcAB.getSenders())
          assert.notEqual(s.track, t1, 'old track swapped out pre-ready')
        release()
        await waitFor(() => connected([A, B]) && wb.streams.length > 0)
        await sleep(100)
        assert.equal(wb.streams.length, 1)
        assert.equal(wb.streams[0][2].tag, 'cam')
        assert.deepEqual(
          wb.streams[0][1].getTracks().map((t) => t._source),
          [t2]
        )
        assert.equal(t1.stops + t2.stops, 0)
      } finally {
        release()
        A.leave()
        B.leave()
      }
    })
  }
})

// ---------------------------------------------------------------------------------------------
describe('getStats via Room', () => {
  it('returns null when unavailable and parses every stats-report branch', async () => {
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const bus = createMemoryBus()
    const A = joinRoom('stats', { RTCPeerConnection: f.forOwner('A'), signaling: bus.signaling() })
    const B = joinRoom('stats', { RTCPeerConnection: f.forOwner('B'), signaling: bus.signaling() })
    try {
      assert.equal(await A.getStats(B.id), null, 'not connected yet')
      await waitFor(() => connected([A, B]))
      assert.equal(await A.getStats('unknown-id'), null)
      assert.equal(await A.getStats(A.id), null)
      // Frames sent as the link came up (hello, state) may still be queued: let them drain.
      let idle = await A.getStats(B.id)
      for (const deadline = Date.now() + 3000; idle?.bufferedReliable && Date.now() < deadline; ) {
        await sleep(10)
        idle = await A.getStats(B.id)
      }
      assert.deepEqual(idle, {
        rttMs: null,
        route: 'unknown',
        bytesSent: 0,
        bytesReceived: 0,
        bufferedUnreliable: 0,
        bufferedReliable: 0
      })

      const pc = f.between('A', 'B')
      const report = (entries) => async () => new Map(entries)
      Object.defineProperty(pc._getChannel(0), 'bufferedAmount', { value: 123, configurable: true })
      Object.defineProperty(pc._getChannel(1), 'bufferedAmount', { value: 456, configurable: true })

      // Chromium: transport.selectedCandidatePairId; remote relay candidate; data-channel sums.
      pc.getStats = report([
        ['t1', { type: 'transport', selectedCandidatePairId: 'p1' }],
        [
          'p0',
          { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.9 }
        ],
        [
          'p1',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            currentRoundTripTime: 0.0236,
            remoteCandidateId: 'rc1'
          }
        ],
        ['rc1', { type: 'remote-candidate', candidateType: 'relay' }],
        ['dc0', { type: 'data-channel', bytesSent: 100, bytesReceived: 200 }],
        ['dc1', { type: 'data-channel', bytesSent: 50, bytesReceived: 75 }],
        ['dcBad', { type: 'data-channel', bytesSent: -5, bytesReceived: Number.NaN }],
        ['junk', null]
      ])
      assert.deepEqual(await A.getStats(B.id), {
        rttMs: 24,
        route: 'relay',
        bytesSent: 150,
        bytesReceived: 275,
        bufferedUnreliable: 123,
        bufferedReliable: 456
      })

      // Firefox: no transport stats; `selected: true` wins over a nominated pair; 0 ms RTT; direct.
      pc.getStats = report([
        [
          'pn',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            nominated: true,
            currentRoundTripTime: 0.5,
            localCandidateId: 'l1',
            remoteCandidateId: 'r1'
          }
        ],
        [
          'ps',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            selected: true,
            currentRoundTripTime: 0,
            localCandidateId: 'l2',
            remoteCandidateId: 'r2'
          }
        ],
        ['l1', { type: 'local-candidate', candidateType: 'relay' }],
        ['r1', { type: 'remote-candidate', candidateType: 'host' }],
        ['l2', { type: 'local-candidate', candidateType: 'host' }],
        ['r2', { type: 'remote-candidate', candidateType: 'srflx' }]
      ])
      let s = await A.getStats(B.id)
      assert.equal(s.rttMs, 0)
      assert.equal(s.route, 'direct')

      // NaN RTT -> null; selectedCandidatePairId pointing at a non-pair falls back to nominated.
      pc.getStats = report([
        ['t1', { type: 'transport', selectedCandidatePairId: 'l1' }],
        ['l1', { type: 'local-candidate', candidateType: 'host' }],
        [
          'pn',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            nominated: true,
            currentRoundTripTime: Number.NaN,
            localCandidateId: 'l1',
            remoteCandidateId: 'missing'
          }
        ]
      ])
      s = await A.getStats(B.id)
      assert.equal(s.rttMs, null)
      assert.equal(s.route, 'unknown', 'one candidate missing -> unknown')

      // Negative RTT -> null; succeeded (not nominated) fallback; local relay -> relay.
      pc.getStats = report([
        ['pf', { type: 'candidate-pair', state: 'failed', currentRoundTripTime: 0.1 }],
        [
          'pv',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            currentRoundTripTime: -1,
            localCandidateId: 'l1',
            remoteCandidateId: 'r1'
          }
        ],
        ['l1', { type: 'local-candidate', candidateType: 'relay' }],
        ['r1', { type: 'remote-candidate', candidateType: 'host' }]
      ])
      s = await A.getStats(B.id)
      assert.equal(s.rttMs, null)
      assert.equal(s.route, 'relay')

      // Candidate ids pointing at the wrong stat type -> unknown; no active pair -> unknown.
      pc.getStats = report([
        [
          'p',
          {
            type: 'candidate-pair',
            selected: true,
            currentRoundTripTime: 0.0014,
            localCandidateId: 'r1',
            remoteCandidateId: 'l1'
          }
        ],
        ['l1', { type: 'local-candidate', candidateType: 'host' }],
        ['r1', { type: 'remote-candidate', candidateType: 'host' }]
      ])
      s = await A.getStats(B.id)
      assert.equal(s.rttMs, 1)
      assert.equal(s.route, 'unknown')
      pc.getStats = report([
        ['p', { type: 'candidate-pair', state: 'in-progress', currentRoundTripTime: 0.2 }]
      ])
      s = await A.getStats(B.id)
      assert.deepEqual([s.rttMs, s.route], [null, 'unknown'])

      // A rejecting getStats() yields null.
      pc.getStats = async () => {
        throw new Error('boom')
      }
      assert.equal(await A.getStats(B.id), null)

      // A getStats() still pending when the peer leaves yields null.
      let resolveSlow
      pc.getStats = () => new Promise((r) => (resolveSlow = r))
      const pending = A.getStats(B.id)
      B.leave()
      await waitFor(() => A.peers.length === 0, 1000)
      resolveSlow(new Map())
      assert.equal(await pending, null)
      assert.equal(await A.getStats(B.id), null)
    } finally {
      A.leave()
      B.leave()
    }
    assert.equal(await A.getStats(B.id), null, 'after leave')
  })
})

// ---------------------------------------------------------------------------------------------
describe('onError at Room level (room-full, ice-failed, auth-failed, signaling errors)', () => {
  const p1 = '00000000-0000-4000-8000-000000000001'
  const p2 = '00000000-0000-4000-8000-000000000002'

  it('a full pending quota alone is not room-full (no ready peers yet)', () => {
    const hub = createFakeWebRtcHub()
    let d
    const errors = []
    const room = joinRoom('full-err', {
      maxPeers: 1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling(discovery) {
        d = discovery
        discovery.status('online')
        return { send: () => true, close() {} }
      }
    })
    room.onError((e) => errors.push(e))
    try {
      d.roster([p1, p2])
      d.roster([p1, p2])
      d.roster([p1])
      d.roster([p1, p2])
      // p1 holds the only pending slot but nobody is connected: p2 waits, the room is not full.
      assert.deepEqual(
        errors.map((e) => [e.code, e.peerId]),
        []
      )
    } finally {
      room.leave()
    }
  })

  it('room-full with real links: one peer admitted, the other reported exactly once', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createMemoryBus()
    const A = joinRoom('full-real', {
      maxPeers: 1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const wa = watch(A)
    const B = joinRoom('full-real', {
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const C = joinRoom('full-real', {
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    try {
      await waitFor(() => A.peers.length === 1 && wa.errors.length >= 1)
      await waitFor(() => B.peers.includes(C.id) && C.peers.includes(B.id))
      bus.broadcastRoster()
      bus.broadcastRoster()
      await sleep(800)
      assert.equal(A.peers.length, 1)
      const full = wa.errors.filter((e) => e.code === 'room-full')
      const excluded = [B.id, C.id].find((id) => id !== A.peers[0])
      assert.ok(
        full.some((e) => e.peerId === excluded),
        'the excluded peer was reported'
      )
      for (const id of [B.id, C.id]) {
        assert.ok(
          full.filter((e) => e.peerId === id).length <= 1,
          'deduped across roster rebroadcasts'
        )
      }
      assert.deepEqual(
        wa.errors.filter((e) => e.code !== 'room-full'),
        []
      )
      assert.equal(wa.events.length, 1)
    } finally {
      A.leave()
      B.leave()
      C.leave()
    }
  })

  // Regression: 'room-full' used to be reported when only the PENDING quota (min(maxPeers, 32))
  // was exhausted, and the overflow-preemption path could then admit that very peer, so the app
  // saw room-full(p2) followed by join(p2). Deterministic with maxPeers: 1 and a silent first peer.
  it('room-full is not reported for a peer that is then admitted into a free slot', async () => {
    const hub = createFakeWebRtcHub()
    const sent = []
    let d
    const errors = []
    const joins = []
    const room = joinRoom('full-false', {
      maxPeers: 1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling(discovery) {
        d = discovery
        discovery.status('online')
        return { trickle: true, send: (to, s) => (sent.push([to, s]), true), close() {} }
      }
    })
    room.onError((e) => errors.push(e))
    room.onPeerJoin((id) => joins.push(id))
    const pc = new hub.FakeRTCPeerConnection()
    try {
      assert.ok(room.id > p2, 'the room answers both synthetic peers')
      d.roster([p1]) // p1 takes the only pending slot and stays silent
      d.roster([p1, p2])
      // p2 (a real endpoint) dials the room.
      pc.createDataChannel('meshpost/1/unreliable', {
        negotiated: true,
        id: 0,
        ordered: false,
        maxRetransmits: 0,
        protocol: 'meshpost'
      })
      const dc1 = pc.createDataChannel('meshpost/1/reliable', {
        negotiated: true,
        id: 1,
        protocol: 'meshpost'
      })
      dc1.onopen = () => dc1.send(helloPrefix + JSON.stringify({ v: 1 }))
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      d.receive(p2, { kind: 'offer', attempt: 7, sdp: offer.sdp })
      await waitFor(() => sent.some(([to, s]) => to === p2 && s.kind === 'answer'))
      const [, answer] = sent.find(([to, s]) => to === p2 && s.kind === 'answer')
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp })
      await waitFor(() => joins.includes(p2), 2000)
      assert.deepEqual(room.peers, [p2])
      assert.deepEqual(
        errors.filter((e) => e.code === 'room-full' && e.peerId === p2),
        [],
        'room-full was reported for a peer that was then admitted (no ready peer held the slot)'
      )
    } finally {
      pc.close()
      room.leave()
    }
  })

  it('ice-failed is reported once across repeated handshake timeouts', async () => {
    const hub = createFakeWebRtcHub()
    let d
    let offers = 0
    const errors = []
    const room = joinRoom('ice-err', {
      handshakeTimeoutMs: 150,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling(discovery) {
        d = discovery
        discovery.status('online')
        return {
          send: (_to, s) => {
            if (s.kind === 'offer') offers++
            return true
          },
          close() {}
        }
      }
    })
    room.onError((e) => errors.push(e))
    try {
      const remote = 'ffffffff-ffff-4fff-bfff-ffffffffffff'
      d.roster([remote])
      await waitFor(() => offers >= 3, 5000)
      assert.deepEqual(
        errors.map((e) => [e.code, e.peerId]),
        [['ice-failed', remote]]
      )
    } finally {
      room.leave()
    }
  })

  it('auth-failed (wrong password) is reported at most once per peer across retries', async () => {
    const hub = createFakeWebRtcHub()
    const f = makePcFactory(hub)
    const bus = createMemoryBus()
    const A = joinRoom('auth-err', {
      password: 'one',
      RTCPeerConnection: f.forOwner('A'),
      signaling: bus.signaling()
    })
    const B = joinRoom('auth-err', {
      password: 'two',
      RTCPeerConnection: f.forOwner('B'),
      signaling: bus.signaling()
    })
    const wa = watch(A)
    const wb = watch(B)
    try {
      await waitFor(() => f.pcsOf('A').length + f.pcsOf('B').length >= 6, 6000) // >= 2 attempts
      await waitFor(() => wa.errors.length + wb.errors.length >= 1)
      for (const w of [wa, wb]) {
        assert.ok(w.errors.length <= 1)
        for (const e of w.errors) assert.equal(e.code, 'auth-failed')
        assert.deepEqual(w.events, [])
      }
    } finally {
      A.leave()
      B.leave()
    }
  })

  it('signaling-error / decrypt-failed / clock-skew pass through; other codes and post-leave errors do not', () => {
    const hub = createFakeWebRtcHub()
    let d
    const errors = []
    const room = joinRoom('sig-err', {
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling(discovery) {
        d = discovery
        return { send: () => true, close() {} }
      }
    })
    room.onError((e) => errors.push(e))
    d.error('signaling-error')
    d.error('signaling-error', 'relay unreachable')
    d.error('decrypt-failed')
    d.error('clock-skew')
    d.error('room-full', 'forged')
    d.error('ice-failed')
    d.error('bogus')
    room.leave()
    d.error('signaling-error', 'after leave')
    assert.deepEqual(errors, [
      { code: 'signaling-error', message: 'Signaling adapter error' },
      { code: 'signaling-error', message: 'relay unreachable' },
      { code: 'decrypt-failed', message: 'Failed to decrypt signaling message' },
      { code: 'clock-skew', message: 'Signaling message rejected due to system clock skew (>60s)' }
    ])
  })
})
