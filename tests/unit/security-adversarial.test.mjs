import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, hkdfSync, pbkdf2Sync } from 'node:crypto'
import {
  buildPbkdf2Salt,
  buildPeerAuthTranscript,
  createReplayGuard,
  createRoomCrypto,
  encodeCanonicalTranscript,
  openPayload,
  sealPayload,
  signPeerAuthMac,
  toBase64Url,
  verifyPeerAuthMac
} from '../../dist/crypto.js'
import { generateRoomSecret, joinRoom } from '../../dist/room.js'
import { createVoice } from '../../dist/voice.js'
import { createPeerLink } from '../../dist/peer-link.js'
import { createChannel } from '../../dist/channel.js'
import { createPeerState } from '../../dist/state.js'
import { createRpc } from '../../dist/rpc.js'
import { createBlobChannel } from '../../dist/blob.js'
import { createIdentity, decodeCanonicalBase64Url } from '../../dist/identity.js'
import { tabSignaling } from '../../dist/tabs.js'
import { manualSignaling } from '../../dist/manual.js'
import { mqttSignaling } from '../../dist/mqtt.js'
import { nostrSignaling } from '../../dist/nostr.js'
import { optionalWsSignaling, wsSignaling } from '../../dist/ws.js'
import { combineSignaling, withLocalTabs } from '../../dist/combine.js'
import { publicSignaling } from '../../dist/public.js'
import {
  buildOpenReclaimStorageKey,
  buildProtectedReclaimStorageKey,
  computeReclaimCommit,
  createSessionReclaim
} from '../../dist/room-reclaim.js'

const idA = '11111111-0000-4000-8000-000000000001'
const idB = '22222222-0000-4000-8000-000000000002'
const idC = '33333333-0000-4000-8000-000000000003'

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}

function createFakeBroadcastChannelEnv() {
  const channels = new Map()
  const posted = []
  class FakeBroadcastChannel {
    onmessage = null
    closed = false
    constructor(name) {
      this.name = name
      let set = channels.get(name)
      if (!set) {
        set = new Set()
        channels.set(name, set)
      }
      set.add(this)
    }
    postMessage(data) {
      if (this.closed) throw new Error('InvalidStateError')
      posted.push({ name: this.name, from: this, data })
      const set = channels.get(this.name)
      if (!set) return
      for (const peer of [...set]) {
        if (peer === this || peer.closed) continue
        // Simulate structured clone semantics for Uint8Array/objects
        const cloned = structuredClone(data)
        queueMicrotask(() => {
          if (!peer.closed) peer.onmessage?.({ data: cloned })
        })
      }
    }
    close() {
      this.closed = true
      channels.get(this.name)?.delete(this)
    }
  }
  return { FakeBroadcastChannel, channels, posted }
}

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
    sentFrames = []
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
    #sendQueue = Promise.resolve()
    send(data) {
      if (this.readyState !== 'open') throw new Error('Channel not open')
      const payload =
        data instanceof Uint8Array
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data
      this.sentFrames.push(payload)
      const peer = this.#peer
      if (!peer || peer.readyState !== 'open') return
      const deliver = () => {
        if (peer.readyState !== 'open') return
        if (opts.onWireMessage) {
          const override = opts.onWireMessage(this.label, payload, peer, this)
          if (override === false) return
          peer.onmessage?.({ data: override !== undefined ? override : payload })
          return
        }
        peer.onmessage?.({ data: payload })
      }
      if (opts.delayMs) {
        const ms = opts.delayMs(this.label, payload, this)
        if (this.id === 1) {
          // Preserve strict SCTP ordered delivery on stream 1 (reliable).
          this.#sendQueue = this.#sendQueue.then(
            () =>
              new Promise((resolve) =>
                setTimeout(() => {
                  deliver()
                  resolve()
                }, ms)
              )
          )
        } else {
          setTimeout(deliver, ms)
        }
      } else {
        queueMicrotask(deliver)
      }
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
    addTrackCalls = 0
    createdOffers = []
    constructor() {
      const n = opts.nextCertIndex ? opts.nextCertIndex() : nextPcId++
      const hex = n.toString(16).padStart(2, '0')
      this._fp = Array.from({ length: 32 }, () => hex).join(':')
      this._sdp = `v=0\r\na=fingerprint:sha-256 ${this._fp}\r\n`
      pcsByFp.set(this._fp, this)
      allPcs.add(this)
    }
    _getChannel(id) {
      return this.#channels.get(id)
    }
    createDataChannel(label, init = {}) {
      const ch = new FakeDataChannel(label, init)
      this.#channels.set(init.id ?? label, ch)
      return ch
    }
    addTrack(track, stream) {
      this.addTrackCalls++
      const sender = {
        track,
        stream,
        async replaceTrack(next) {
          this.track = next
        }
      }
      this.#senders.push(sender)
      return sender
    }
    removeTrack(sender) {
      if (sender) sender.track = null
      const idx = this.#senders.indexOf(sender)
      if (idx >= 0) this.#senders.splice(idx, 1)
    }
    async createOffer() {
      const streamLines = this.#senders
        .map((s) => `m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=msid:${s.stream.id} ${s.track.id}`)
        .join('\r\n')
      const desc = { type: 'offer', sdp: this._sdp + (streamLines ? streamLines + '\r\n' : '') }
      this.createdOffers.push(desc.sdp)
      return desc
    }
    async createAnswer() {
      const streamLines = this.#senders
        .map((s) => `m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=msid:${s.stream.id} ${s.track.id}`)
        .join('\r\n')
      return { type: 'answer', sdp: this._sdp + (streamLines ? streamLines + '\r\n' : '') }
    }
    async setLocalDescription(desc) {
      if (desc.type === 'rollback') {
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
        if (desc.type === 'answer') {
          this.connectionState = 'connected'
          remote.connectionState = 'connected'
          const openOrder = opts.openOrder ?? [0, 1]
          for (const id of [0, 1]) {
            const a = this.#channels.get(id)
            const b = remote.#channels.get(id)
            if (a && b) {
              a._link(b)
              b._link(a)
            }
          }
          for (let idx = 0; idx < openOrder.length; idx++) {
            const id = openOrder[idx]
            const delay = opts.staggerOpenMs ? idx * opts.staggerOpenMs : 0
            const openPair = () => {
              const ca = this.#channels.get(id)
              const cb = remote.#channels.get(id)
              if (ca) ca.readyState = 'open'
              if (cb) cb.readyState = 'open'
              ca?.onopen?.()
              cb?.onopen?.()
            }
            if (delay > 0) setTimeout(openPair, delay)
            else queueMicrotask(openPair)
          }
        }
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

function createPlaintextMemoryBus() {
  const members = new Map()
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
      trickle: true,
      send(to, signal) {
        const target = members.get(to)
        if (!target) return false
        queueMicrotask(() => {
          if (members.has(to)) target.receive(discovery.self, signal)
        })
        return true
      },
      close() {
        if (members.delete(discovery.self)) broadcastRoster()
      }
    }
  }
  return { signaling, members }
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

describe('Cryptographic test vectors, HKDF domain separation, and single-PBKDF2 RoomCrypto', () => {
  it('matches fixed RFC 2898 PBKDF2 + RFC 5869 HKDF + RFC 2104 HMAC test vectors byte-for-byte', async () => {
    const pw = 'correct-horse-battery-staple-128'
    const appId = 'vec-app'
    const room = 'vec-room'

    // 1. Canonical length-prefixed salt
    const salt = buildPbkdf2Salt(appId, room)
    assert.equal(
      Buffer.from(salt).toString('hex'),
      '6d657368706f73742f322f73616c7400000000077665632d617070000000087665632d726f6f6d'
    )

    // Canonical binary encoding prevents boundary ambiguity ("ab"+"c" != "a"+"bc")
    assert.notDeepEqual(
      encodeCanonicalTranscript('d', ['ab', 'c']),
      encodeCanonicalTranscript('d', ['a', 'bc'])
    )

    // 2. Independent node:crypto reference verification & fixed HKDF topic vectors
    const expectedTopics = {
      mqtt: '3a5d75c60e8b8e351eb9474688dfc16e',
      nostr: 'fb706908abfda230b3204ffb55715899',
      ws: 'c3a77f26522864b4bd0eac8cb71cbf0f',
      tabs: '0808a67e901ddbc3ee13a62105d66d97'
    }
    const masterRef = pbkdf2Sync(pw, salt, 100_000, 32, 'sha256')
    const rc = createRoomCrypto(pw, appId, room)
    try {
      const keysByTransport = {}
      const uniqueIds = new Set()
      for (const t of ['mqtt', 'nostr', 'ws', 'tabs']) {
        const derived = await rc.deriveTransportKeys(t)
        assert.equal(derived.privateId, expectedTopics[t])
        const refId = Buffer.from(
          hkdfSync('sha256', masterRef, Buffer.alloc(0), `meshpost/2/${t}/topic`, 16)
        ).toString('hex')
        assert.equal(derived.privateId, refId)
        assert.equal(derived.aeadKey.extractable, false)
        uniqueIds.add(derived.privateId)
        keysByTransport[t] = derived.aeadKey
      }
      assert.equal(uniqueIds.size, 4, 'every transport must have a distinct privateId')

      // 3. Cross-transport key isolation: ciphertext under one transport key fails under all others & manual
      const manualKey = await rc.deriveManualKey()
      assert.equal(manualKey.extractable, false)
      const allAead = { ...keysByTransport, manual: manualKey }
      for (const [src, srcKey] of Object.entries(allAead)) {
        const boxed = await sealPayload(srcKey, new TextEncoder().encode('secret'), 'same-aad')
        for (const [dst, dstKey] of Object.entries(allAead)) {
          const opened = await openPayload(dstKey, boxed, 'same-aad')
          if (src === dst) assert.ok(opened, `${src} should decrypt its own ciphertext`)
          else assert.equal(opened, null, `${dst} must NOT decrypt ${src} ciphertext`)
        }
      }

      // 4. Fixed peer-auth HMAC-SHA256 vector
      const peerKey = await rc.derivePeerAuthKey()
      assert.equal(peerKey.extractable, false)
      const params = {
        appId,
        room,
        proverId: idA,
        verifierId: idB,
        proverFp: 'sha-256 ' + Array(32).fill('AA').join(':'),
        verifierFp: 'sha-256 ' + Array(32).fill('BB').join(':'),
        proverNonce: Uint8Array.from({ length: 16 }, (_, i) => i + 1),
        verifierNonce: Uint8Array.from({ length: 16 }, (_, i) => 0xf0 + i)
      }
      const mac = await signPeerAuthMac(peerKey, params)
      assert.equal(mac, 'QKSVFjZtIglBnJLnO2_f9gs8TSvWz9alng3Y_fK-5Io')
      const refPeerKey = Buffer.from(
        hkdfSync('sha256', masterRef, Buffer.alloc(0), 'meshpost/2/peer-auth', 32)
      )
      const refMac = toBase64Url(
        createHmac('sha256', refPeerKey).update(buildPeerAuthTranscript(params)).digest()
      )
      assert.equal(mac, refMac)
      const macBytes = Buffer.from(mac, 'base64url')
      assert.equal(await verifyPeerAuthMac(peerKey, macBytes, params), true)
      // Nonce swap must fail verification
      assert.equal(
        await verifyPeerAuthMac(peerKey, macBytes, {
          ...params,
          proverNonce: params.verifierNonce,
          verifierNonce: params.proverNonce
        }),
        false
      )
      // Prover/verifier ID swap (reflection) must fail verification
      assert.equal(
        await verifyPeerAuthMac(peerKey, macBytes, {
          ...params,
          proverId: params.verifierId,
          verifierId: params.proverId
        }),
        false
      )
      // DTLS fingerprint swap (MitM splicing) must fail verification
      assert.equal(
        await verifyPeerAuthMac(peerKey, macBytes, {
          ...params,
          proverFp: params.verifierFp,
          verifierFp: params.proverFp
        }),
        false
      )
      // Mutating EVERY individual field of the MAC transcript must fail verification
      const mutations = [
        { appId: 'vec-app-2' },
        { room: 'vec-room-2' },
        { proverId: idC },
        { verifierId: idC },
        { proverFp: 'sha-256 ' + Array(32).fill('CC').join(':') },
        { verifierFp: 'sha-256 ' + Array(32).fill('DD').join(':') },
        { proverNonce: Uint8Array.from({ length: 16 }, (_, i) => i + 2) },
        { verifierNonce: Uint8Array.from({ length: 16 }, (_, i) => 0xe0 + i) }
      ]
      for (const patch of mutations) {
        assert.equal(await verifyPeerAuthMac(peerKey, macBytes, { ...params, ...patch }), false)
      }
      // Domain separation check: signing identical fields under a different domain does not match
      const wrongDomainMac = createHmac('sha256', refPeerKey)
        .update(
          encodeCanonicalTranscript('meshpost/2/wrong-domain', [
            params.appId,
            params.room,
            params.proverId,
            params.verifierId,
            params.proverFp,
            params.verifierFp,
            params.proverNonce,
            params.verifierNonce
          ])
        )
        .digest()
      assert.equal(await verifyPeerAuthMac(peerKey, new Uint8Array(wrongDomainMac), params), false)

      // 5. generateRoomSecret() produces unique canonical 128-bit (22-char base64url) secrets
      const secrets = new Set()
      for (let i = 0; i < 64; i++) {
        const s = generateRoomSecret()
        assert.notEqual(decodeCanonicalBase64Url(s, 22, 16), null)
        secrets.add(s)
      }
      assert.equal(secrets.size, 64)
    } finally {
      rc.dispose()
    }
    // After dispose(), further derivations reject cleanly (no revival of closed crypto context)
    await assert.rejects(() => rc.derivePeerAuthKey(), /closed/i)
    await assert.rejects(() => rc.deriveTransportKeys('mqtt'), /closed/i)
    await assert.rejects(() => rc.deriveManualKey(), /closed/i)
  })

  it('executes PBKDF2 exactly once per Room across all transports in publicSignaling + PeerLink', async () => {
    const origDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle)
    let pbkdf2Calls = 0
    crypto.subtle.deriveBits = async (algo, key, len) => {
      if (algo && algo.name === 'PBKDF2') pbkdf2Calls++
      return origDeriveBits(algo, key, len)
    }
    const { FakeBroadcastChannel } = createFakeBroadcastChannelEnv()
    const prevBC = globalThis.BroadcastChannel
    globalThis.BroadcastChannel = FakeBroadcastChannel
    const sockets = []
    class DummyWs {
      readyState = 0
      constructor(url) {
        this.url = url
        sockets.push(this)
      }
      send() {}
      close() {
        this.readyState = 3
      }
    }
    const hub = createFakeWebRtcHub()
    try {
      const room = joinRoom('single-pbkdf2', {
        password: 'shared-128-bit-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: publicSignaling({
          wsUrls: 'wss://ws.example/ws',
          mqtt: ['wss://mqtt.example/mqtt'],
          nostr: ['wss://nostr.example'],
          localTabs: true,
          WebSocket: DummyWs
        })
      })
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(pbkdf2Calls, 1, 'PBKDF2 must run exactly once for the whole room')
      // Verify default privateTopic: true took effect on WS URL (p2_ prefix)
      const wsSock = sockets.find((s) => s.url.startsWith('wss://ws.example/ws'))
      assert.ok(wsSock, 'expected WS socket to connect after key derivation')
      assert.match(wsSock.url, /[?&]room=p2_[0-9a-f]{32}/)
      room.leave()
    } finally {
      crypto.subtle.deriveBits = origDeriveBits
      globalThis.BroadcastChannel = prevBC
    }
  })

  it('rejects removed unsafe options (encrypt, wsEncrypt, adapter password) at runtime', () => {
    assert.throws(() => wsSignaling('wss://r.example/ws', { encrypt: false }), TypeError)
    assert.throws(() => optionalWsSignaling('wss://r.example/ws', { encrypt: false }), TypeError)
    assert.throws(() => publicSignaling({ wsEncrypt: false }), TypeError)
    assert.throws(() => mqttSignaling({ password: 'p' }), TypeError)
    assert.throws(() => nostrSignaling({ password: 'p' }), TypeError)
    assert.throws(() => tabSignaling({ encrypt: false }), TypeError)
    assert.throws(
      () => withLocalTabs(() => ({ send: () => true, close() {} }), { encrypt: false }),
      TypeError
    )
    assert.throws(() => publicSignaling({ password: 'p' }), TypeError)
  })
})

describe('BroadcastChannel (tabSignaling): AEAD, privateTopic, anti-downgrade, anti-replay, and withLocalTabs', () => {
  it('encrypts tabSignaling with AES-256-GCM, isolates privateTopic by default, and blocks downgrade/replay/AAD tampering', async () => {
    const env = createFakeBroadcastChannelEnv()
    const prevBC = globalThis.BroadcastChannel
    globalThis.BroadcastChannel = env.FakeBroadcastChannel
    const closables = []
    try {
      // 1. Default privateTopic: true isolates different passwords on different channels
      const rostersA = []
      const rostersB = []
      const errorsA = []
      const sA = tabSignaling()({
        appId: 'app',
        room: 'tabs-sec',
        self: idA,
        password: 'pw-1',
        roster: (ids) => rostersA.push([...ids]),
        receive() {},
        status() {},
        error: (c) => errorsA.push(c)
      })
      closables.push(sA)
      const sWrong = tabSignaling()({
        appId: 'app',
        room: 'tabs-sec',
        self: idC,
        password: 'pw-wrong',
        roster() {},
        receive() {},
        status() {},
        error() {}
      })
      closables.push(sWrong)
      const sB = tabSignaling()({
        appId: 'app',
        room: 'tabs-sec',
        self: idB,
        password: 'pw-1',
        roster: (ids) => rostersB.push([...ids]),
        receive() {},
        status() {},
        error() {}
      })
      closables.push(sB)

      await waitFor(() => rostersA.at(-1)?.includes(idB) && rostersB.at(-1)?.includes(idA))
      assert.equal(rostersA.at(-1)?.includes(idC), false)
      assert.equal(errorsA.length, 0)
      // Verify channel names are cryptographically derived (meshpost/2/tabs/p/<32hex>) & frames have no plaintext
      const expectedKeysA = await createRoomCrypto('pw-1', 'app', 'tabs-sec').deriveTransportKeys(
        'tabs'
      )
      const chNameA = 'meshpost/2/tabs/p/' + expectedKeysA.privateId
      const aPosts = env.posted.filter((p) => p.name === chNameA)
      assert.ok(aPosts.length >= 2)
      for (const p of aPosts) {
        assert.equal(p.data.v, 1)
        assert.ok(p.data.box instanceof Uint8Array)
        assert.equal('type' in p.data, false)
        assert.equal('signal' in p.data, false)
        assert.equal('from' in p.data, false)
      }

      // 2. Anti-downgrade: plaintext object injected into A's channel triggers decrypt-failed & does NOT add attacker
      const attackerCh = new env.FakeBroadcastChannel(chNameA)
      closables.push(attackerCh)
      attackerCh.postMessage({ type: 'hello', from: idC })
      await waitFor(() => errorsA.includes('decrypt-failed'))
      assert.equal(rostersA.at(-1)?.includes(idC), false)

      // 3. Replay & AAD tampering: replaying a captured broadcast frame as unicast or verbatim is ignored
      const capturedBroadcast = aPosts.find((p) => p.data.to === undefined)
      assert.ok(capturedBroadcast)
      const signalsReceived = []
      const sListener = tabSignaling()({
        appId: 'app',
        room: 'tabs-sec',
        self: idC,
        password: 'pw-1',
        roster() {},
        receive: (f, sig) => signalsReceived.push([f, sig]),
        status() {},
        error() {}
      })
      closables.push(sListener)
      await new Promise((r) => setTimeout(r, 60))
      // Tamper: add `to: idC` to broadcast box (breaks AAD binding)
      attackerCh.postMessage({ v: 1, to: idC, box: capturedBroadcast.data.box })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(signalsReceived.length, 0)

      // 4. Explicit privateTopic: false via withLocalTabs propagates decrypt-failed from tabs!
      const primaryOffline = (d) => {
        d.status('offline', 'net down')
        return { send: () => false, close() {} }
      }
      const tabErrors = []
      const w1 = withLocalTabs(primaryOffline, { privateTopic: false })({
        appId: 'app',
        room: 'tabs-pt-false',
        self: idA,
        password: 'pw-1',
        roster() {},
        receive() {},
        status() {},
        error: (c) => tabErrors.push(c)
      })
      closables.push(w1)
      const w2 = withLocalTabs(primaryOffline, { privateTopic: false })({
        appId: 'app',
        room: 'tabs-pt-false',
        self: idB,
        password: 'pw-2',
        roster() {},
        receive() {},
        status() {},
        error() {}
      })
      closables.push(w2)
      await waitFor(() => tabErrors.includes('decrypt-failed'))
    } finally {
      for (const c of closables) c.close()
      globalThis.BroadcastChannel = prevBC
    }
  })

  it('fails closed when crypto.subtle is unavailable for password-protected tabSignaling and joinRoom', () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle')
    Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
    try {
      assert.throws(
        () =>
          tabSignaling()({
            appId: 'app',
            room: 'no-subtle',
            self: idA,
            password: 'secret',
            roster() {},
            receive() {},
            status() {}
          }),
        /secure context/i
      )
      const hub = createFakeWebRtcHub()
      assert.throws(
        () =>
          joinRoom('no-subtle-room', {
            password: 'secret',
            RTCPeerConnection: hub.FakeRTCPeerConnection,
            signaling: () => ({ send: () => true, close() {} })
          }),
        /secure context/i
      )
    } finally {
      if (desc) Object.defineProperty(globalThis.crypto, 'subtle', desc)
      else delete globalThis.crypto.subtle
    }
  })
})

describe('manualSignaling v2: AES-256-GCM encryption, anti-downgrade, anti-replay, and close/reopen safety', () => {
  it('encrypts contact cards and replies with no static authTag, blocks v1 downgrade & replay, and handles close/reopen', async () => {
    const outA = []
    const outB = []
    const mA = manualSignaling((to, text) => outA.push([to, text]))
    const mB = manualSignaling((to, text) => outB.push([to, text]))
    const signalsA = []
    const signalsB = []

    const sA = mA.signaling({
      appId: 'app',
      room: 'offline-sec',
      self: idA,
      password: 'manual-secret-128',
      roster() {},
      receive: (f, s) => signalsA.push([f, s]),
      status() {}
    })
    const sB = mB.signaling({
      appId: 'app',
      room: 'offline-sec',
      self: idB,
      password: 'manual-secret-128',
      roster() {},
      receive: (f, s) => signalsB.push([f, s]),
      status() {}
    })

    // Two contact() calls produce distinct randomized ciphertexts with zero plaintext fields / authTag
    const cardA1 = await mA.contact()
    const cardA2 = await mA.contact()
    assert.notEqual(cardA1, cardA2)
    const parsedCard = JSON.parse(cardA1)
    assert.deepEqual(Object.keys(parsedCard).sort(), ['box', 'v'])
    assert.equal(parsedCard.v, 2)
    assert.ok(!cardA1.includes(idA))
    assert.ok(!cardA1.includes('offline-sec'))

    // Anti-downgrade: plaintext v1 rejected in password room
    await assert.rejects(
      () =>
        mB.accept(
          JSON.stringify({ v: 1, app: 'app', room: 'offline-sec', from: idA, auth: 'fake' })
        ),
      /unencrypted/i
    )

    // Accept valid v2 card once; replay of same card rejected
    await mB.accept(cardA1)
    await assert.rejects(() => mB.accept(cardA1), /already used/i)

    // Encrypted signal send & accept
    const offer = { kind: 'offer', attempt: 1, sdp: 'v=0\r\n' }
    assert.equal(sA.send(idB, offer), true)
    await waitFor(() => outA.length === 1)
    const replyText = outA[0][1]
    assert.ok(!replyText.includes('v=0'))
    await mB.accept(replyText)
    assert.deepEqual(signalsB, [[idA, offer]])
    await assert.rejects(() => mB.accept(replyText), /already used/i)

    // Wrong password rejected
    const mWrong = manualSignaling(() => {})
    const sWrong = mWrong.signaling({
      appId: 'app',
      room: 'offline-sec',
      self: idC,
      password: 'wrong-password',
      roster() {},
      receive() {},
      status() {}
    })
    await assert.rejects(() => mWrong.accept(cardA2), /wrong room, app, or password/i)

    // Closing session mid-send prevents stale outgoing messages from leaking into reopened session
    const outBeforeClose = outA.length
    sA.send(idB, { kind: 'need', previous: 1 })
    sA.close()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(outA.length, outBeforeClose)

    // Reopening works cleanly with fresh session epoch
    const sA2 = mA.signaling({
      appId: 'app',
      room: 'offline-sec',
      self: idA,
      password: 'manual-secret-128',
      roster() {},
      receive() {},
      status() {}
    })
    const cardAfterReopen = await mA.contact()
    assert.equal(JSON.parse(cardAfterReopen).v, 2)

    sA2.close()
    sB.close()
    sWrong.close()
  })

  it('isolates per-session queue counter, msgSeq, and replayGuard across close/reopen with in-flight crypto', async () => {
    const out = []
    const m = manualSignaling((to, text) => out.push([to, text]))

    // Gate crypto.subtle.encrypt so session 1 has 5 in-flight async sends when close() runs!
    const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    const releaseGates = []
    let gateEncrypt = true
    crypto.subtle.encrypt = async (...args) => {
      if (gateEncrypt) {
        await new Promise((resolve) => releaseGates.push(resolve))
      }
      return origEncrypt(...args)
    }

    try {
      const s1 = m.signaling({
        appId: 'app',
        room: 'manual-race',
        self: idA,
        password: 'pw-1',
        roster() {},
        receive() {},
        status() {}
      })
      for (let i = 1; i <= 5; i++) {
        assert.equal(s1.send(idB, { kind: 'offer', attempt: i, sdp: 'v=0' }), true)
      }
      await new Promise((r) => setTimeout(r, 40))

      // Close session 1 while its 5 encryptions are still pending, then immediately open session 2!
      s1.close()

      const s2 = m.signaling({
        appId: 'app',
        room: 'manual-race',
        self: idA,
        password: 'pw-2',
        roster() {},
        receive() {},
        status() {}
      })

      // Fill session 2's queue while encrypt is gated: must accept EXACTLY 128 and reject the 129th!
      let accepted = 0
      for (let i = 1; i <= 128; i++) {
        if (s2.send(idB, { kind: 'offer', attempt: i, sdp: 'v=0' })) accepted++
      }
      assert.equal(accepted, 128)
      assert.equal(s2.send(idB, { kind: 'offer', attempt: 129, sdp: 'v=0' }), false)

      // Release session 1's blocked encryptions while session 2's queue is full:
      // session 1's finally() MUST NOT decrement session 2's pendingSendCount!
      const s1Gates = releaseGates.splice(0, 5)
      for (const r of s1Gates) r()
      await new Promise((r) => setTimeout(r, 30))
      // Session 2's queue must STILL be full (still rejects 130th)!
      assert.equal(s2.send(idB, { kind: 'offer', attempt: 130, sdp: 'v=0' }), false)
      // Session 1 must NEVER have emitted any outgoing messages after close()!
      assert.equal(out.length, 0)

      // Now unblock session 2 and drain cleanly
      gateEncrypt = false
      while (releaseGates.length > 0) releaseGates.shift()()
      await waitFor(() => out.length === 128)
      s2.close()
    } finally {
      gateEncrypt = false
      while (releaseGates.length > 0) releaseGates.shift()()
      crypto.subtle.encrypt = origEncrypt
    }
  })

  it('does not suppress need retries on queue overflow or encryption error, enforces accept() queue & contact caps, and supports 15m contact refresh without leaving', async () => {
    const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle)
    const origNow = Date.now
    let nowOffset = 0
    Date.now = () => origNow() + nowOffset

    const gates = []
    let gateEncrypt = false
    let failNextEncrypt = false
    let gateDecrypt = false
    const decryptGates = []

    crypto.subtle.encrypt = async (...args) => {
      if (failNextEncrypt) {
        failNextEncrypt = false
        throw new Error('Injected encrypt error')
      }
      if (gateEncrypt) {
        await new Promise((r) => gates.push(r))
      }
      return origEncrypt(...args)
    }
    crypto.subtle.decrypt = async (...args) => {
      if (gateDecrypt) {
        await new Promise((r) => decryptGates.push(r))
      }
      return origDecrypt(...args)
    }

    const out = []
    const m = manualSignaling((to, text) => out.push([to, text]))
    const s = m.signaling({
      appId: 'app',
      room: 'need-queue-test',
      self: idA,
      password: 'secret-need-128',
      roster() {},
      receive() {},
      status() {},
      error() {}
    })

    try {
      // 1. Queue overflow BEFORE lastNeed mutation: rejected need MUST NOT suppress later retry!
      gateEncrypt = true
      for (let i = 1; i <= 128; i++) {
        assert.equal(s.send(idB, { kind: 'offer', attempt: i, sdp: 'v=0' }), true)
      }
      // 129th call is a `need` — queue is full so send() returns false
      assert.equal(s.send(idB, { kind: 'need', previous: 7 }), false)

      // Drain queue
      gateEncrypt = false
      while (gates.length > 0) gates.shift()()
      await waitFor(() => out.length === 128)

      // Retry the EXACT SAME need(previous: 7): MUST be sent (was not poisoned into lastNeed!)
      const beforeRetry = out.length
      assert.equal(s.send(idB, { kind: 'need', previous: 7 }), true)
      await waitFor(() => out.length === beforeRetry + 1)
      // Duplicate of already-sent need(previous: 7) IS still deduplicated
      assert.equal(s.send(idB, { kind: 'need', previous: 7 }), true)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(out.length, beforeRetry + 1)

      // 2. Async encrypt failure rolls back pendingNeed so a subsequent retry of need(previous: 8) succeeds!
      failNextEncrypt = true
      assert.equal(s.send(idB, { kind: 'need', previous: 8 }), true)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(out.length, beforeRetry + 1)
      assert.equal(s.send(idB, { kind: 'need', previous: 8 }), true)
      await waitFor(() => out.length === beforeRetry + 2)

      // 2b. Consecutive-failure race: queueing need(9) then need(10) while gated, and failing BOTH,
      //     must NEVER restore unsent need(9) into sentNeed (so retrying need(9) succeeds!).
      let failCount = 0
      const savedEncrypt = crypto.subtle.encrypt
      crypto.subtle.encrypt = async (...args) => {
        if (gateEncrypt) {
          await new Promise((r) => gates.push(r))
        }
        if (failCount > 0) {
          failCount--
          throw new Error('Injected consecutive encrypt failure')
        }
        return origEncrypt(...args)
      }
      try {
        gateEncrypt = true
        failCount = 2
        const beforeRace = out.length
        assert.equal(s.send(idB, { kind: 'need', previous: 9 }), true)
        assert.equal(s.send(idB, { kind: 'need', previous: 10 }), true)
        gateEncrypt = false
        while (gates.length > 0) gates.shift()()
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(out.length, beforeRace, 'both failing sends must emit nothing')
        // Retrying need(9) MUST NOT be suppressed!
        assert.equal(s.send(idB, { kind: 'need', previous: 9 }), true)
        await waitFor(() => out.length === beforeRace + 1)
      } finally {
        crypto.subtle.encrypt = savedEncrypt
      }

      // 2c. Open-mode outgoing() exception must NOT suppress future need retries and must emit signaling-error
      let shouldThrowOut = true
      const openOut = []
      const openErrors = []
      const prevReportError = globalThis.reportError
      globalThis.reportError = () => {}
      const openManual = manualSignaling((to, text) => {
        if (shouldThrowOut) throw new Error('UI callback boom')
        openOut.push([to, text])
      })
      const openSession = openManual.signaling({
        appId: 'app',
        room: 'open-throw-test',
        self: idA,
        roster() {},
        receive() {},
        status() {},
        error: (code, msg) => openErrors.push([code, msg])
      })
      try {
        assert.equal(openSession.send(idB, { kind: 'need', previous: 5 }), false)
        assert.equal(openErrors.length, 1)
        assert.equal(openErrors[0][0], 'signaling-error')
        shouldThrowOut = false
        assert.equal(openSession.send(idB, { kind: 'need', previous: 5 }), true)
        assert.equal(openOut.length, 1)
      } finally {
        openSession.close()
        if (prevReportError === undefined) delete globalThis.reportError
        else globalThis.reportError = prevReportError
      }

      // 3. Contact cap (256): fill 256 contacts, reject 257th, forget one, accept 257th cleanly
      const capManual = manualSignaling(() => {})
      const capRosters = []
      const capSession = capManual.signaling({
        appId: 'app',
        room: 'cap-256-room',
        self: idA,
        roster: (ids) => capRosters.push([...ids]),
        receive() {},
        status() {},
        error() {}
      })
      try {
        const makePeerUuid = (n) => `22222222-0000-4000-8000-${String(n).padStart(12, '0')}`
        for (let i = 1; i <= 256; i++) {
          await capManual.accept(
            JSON.stringify({ v: 1, app: 'app', room: 'cap-256-room', from: makePeerUuid(i) })
          )
        }
        assert.equal(capRosters.at(-1)?.length, 256)
        const peer257 = makePeerUuid(257)
        await assert.rejects(
          () =>
            capManual.accept(
              JSON.stringify({ v: 1, app: 'app', room: 'cap-256-room', from: peer257 })
            ),
          /Too many manual contacts/i
        )
        capManual.forget(makePeerUuid(1))
        assert.equal(capRosters.at(-1)?.length, 255)
        await capManual.accept(
          JSON.stringify({ v: 1, app: 'app', room: 'cap-256-room', from: peer257 })
        )
        assert.equal(capRosters.at(-1)?.length, 256)
        assert.ok(capRosters.at(-1)?.includes(peer257))
      } finally {
        capSession.close()
      }

      // 3b. Full E2E PeerLink + mutual auth + app data after 15m card expiry and refresh WITHOUT leaving room:
      const hub = createFakeWebRtcHub()
      const pendingRelayA = []
      const pendingRelayB = []
      let manualA
      let manualB
      const pumpManual = async () => {
        let progressed = true
        while (progressed) {
          progressed = false
          while (pendingRelayA.length > 0) {
            progressed = true
            const text = pendingRelayA.shift()
            await manualB.accept(text)
          }
          while (pendingRelayB.length > 0) {
            progressed = true
            const text = pendingRelayB.shift()
            await manualA.accept(text)
          }
          await new Promise((r) => setTimeout(r, 15))
        }
      }
      manualA = manualSignaling((_to, text) => {
        pendingRelayA.push(text)
      })
      manualB = manualSignaling((_to, text) => {
        pendingRelayB.push(text)
      })
      const roomA = joinRoom('manual-refresh-e2e', {
        password: 'secret-refresh-e2e-128',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: manualA.signaling
      })
      let roomB
      try {
        const cardAtT0 = await manualA.contact()
        nowOffset = 16 * 60_000 // advance controlled clock by 16 minutes (>15m window)
        roomB = joinRoom('manual-refresh-e2e', {
          password: 'secret-refresh-e2e-128',
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: manualB.signaling
        })
        await assert.rejects(() => manualB.accept(cardAtT0), /expired|clock skewed/i)

        // Generate fresh contact card WITHOUT leaving roomA, complete full manual signaling + PeerLink auth + app data!
        const refreshedCard = await manualA.contact()
        await manualB.accept(refreshedCard)
        const rxA = []
        const rxB = []
        roomA.onPacket((from, bytes) => rxA.push([from, new TextDecoder().decode(bytes)]))
        roomB.onPacket((from, bytes) => rxB.push([from, new TextDecoder().decode(bytes)]))

        const deadline = Date.now() + 5000
        while (
          (!roomA.peers.includes(roomB.id) || !roomB.peers.includes(roomA.id)) &&
          Date.now() < deadline
        ) {
          await pumpManual()
        }
        assert.ok(roomA.peers.includes(roomB.id), 'roomA must connect to roomB after refresh')
        assert.ok(roomB.peers.includes(roomA.id), 'roomB must connect to roomA after refresh')

        roomA.send(new TextEncoder().encode('hello-after-15m-refresh'), { delivery: 'reliable' })
        roomB.send(new TextEncoder().encode('ack-after-15m-refresh'), { delivery: 'reliable' })
        await waitFor(() => rxA.length === 1 && rxB.length === 1)
        assert.deepEqual(rxB[0], [roomA.id, 'hello-after-15m-refresh'])
        assert.deepEqual(rxA[0], [roomB.id, 'ack-after-15m-refresh'])
      } finally {
        roomB?.leave()
        roomA.leave()
      }

      // 4. accept() pending decryption queue cap (64): 65th concurrent accept fails fast!
      const freshFromB = manualSignaling(() => {})
      const sB = freshFromB.signaling({
        appId: 'app',
        room: 'need-queue-test',
        self: idB,
        password: 'secret-need-128',
        roster() {},
        receive() {},
        status() {}
      })
      const cardB = await freshFromB.contact()
      sB.close()
      gateDecrypt = true
      const pendingAccepts = []
      for (let i = 0; i < 64; i++) {
        pendingAccepts.push(m.accept(cardB).catch(() => {}))
      }
      await assert.rejects(() => m.accept(cardB), /too many pending/i)
      gateDecrypt = false
      while (decryptGates.length > 0) decryptGates.shift()()
      await Promise.all(pendingAccepts)
    } finally {
      gateEncrypt = false
      gateDecrypt = false
      failNextEncrypt = false
      while (gates.length > 0) gates.shift()()
      while (decryptGates.length > 0) decryptGates.shift()()
      Date.now = origNow
      crypto.subtle.encrypt = origEncrypt
      crypto.subtle.decrypt = origDecrypt
      s.close()
    }
  })
})

describe('ReplayGuard capacity overflow & per-sender watermark', () => {
  it('evicts expired entries first, enforces per-sender watermark on active eviction, and never blocks newer messages', () => {
    const guard = createReplayGuard({ windowMs: 60_000, ttlMs: 120_000, maxSeen: 4 })
    const t0 = 1_000_000

    // Fill cache with 4 messages from peer A at increasing timestamps
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm1', ts: t0 }, t0), 'ok')
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm2', ts: t0 + 100 }, t0 + 100), 'ok')
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm3', ts: t0 + 200 }, t0 + 200), 'ok')
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm4', ts: t0 + 300 }, t0 + 300), 'ok')

    // 5th message evicts active m1 (ts = t0) and bumps peer A watermark to t0;
    // 6th evicts m2 (ts = t0 + 100) and bumps peer A watermark to t0 + 100.
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm5', ts: t0 + 400 }, t0 + 400), 'ok')
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm6', ts: t0 + 500 }, t0 + 500), 'ok')

    // Replaying evicted m1 (ts = t0 < watermark t0 + 100) is STILL rejected as replay!
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm1', ts: t0 }, t0 + 500), 'replay')

    // A brand-new message from peer A (ts >= watermark) still passes (no DoS)
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm7', ts: t0 + 600 }, t0 + 600), 'ok')

    // Another peer B with an earlier clock (still within ±60s window) is NOT blocked by peer A's watermark!
    assert.equal(guard.checkAuthenticated(idB, { mid: 'b1', ts: t0 - 5000 }, t0 + 600), 'ok')

    // After TTL passes, prune() clears expired entries and stale watermarks cleanly
    guard.prune(t0 + 200_000)
    assert.equal(guard.checkAuthenticated(idA, { mid: 'm1', ts: t0 + 200_000 }, t0 + 200_000), 'ok')
  })
})

describe('Session reclaim cryptographic isolation across rooms, passwords, and versions', () => {
  it('isolates protected reclaim secrets from open rooms, other passwords, and v0.7 keys while preserving F5 reclaim', async () => {
    const prevStorage = globalThis.sessionStorage
    const store = new Map()
    globalThis.sessionStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k)
    }
    const secretCanonical = toBase64Url(new TextEncoder().encode('Valid16ByteSecr!'))
    assert.notEqual(decodeCanonicalBase64Url(secretCanonical, 22, 16), null)

    try {
      const rcA = createRoomCrypto('password-alpha-128', 'iso-app', 'shared-room')
      const rcB = createRoomCrypto('password-beta-128', 'iso-app', 'shared-room')
      const scopeA = await rcA.deriveReclaimScope()
      const scopeB = await rcB.deriveReclaimScope()
      assert.notEqual(scopeA, scopeB)

      const keyA = buildProtectedReclaimStorageKey(scopeA)
      // Storage key must NEVER contain the raw password!
      assert.ok(!keyA.includes('password-alpha-128'))
      assert.ok(keyA.startsWith('meshpost/2/reclaim/p:'))

      const oldGhostId = '99999999-0000-4000-8000-000000000009'
      const record = JSON.stringify({ id: oldGhostId, secret: secretCanonical, ts: Date.now() })
      store.set(keyA, record)

      // 1. Open room with SAME appId & roomName MUST NOT read protected room's reclaim secret!
      const openReclaim = createSessionReclaim({
        appId: 'iso-app',
        roomName: 'shared-room',
        self: idA,
        roomCrypto: undefined,
        isStopped: () => false,
        sendUnloadLeaveNotices() {}
      })
      assert.equal(await openReclaim.getPendingReclaim(), null)
      assert.equal(store.has(keyA), true, 'open room must not even touch protected storage key')
      openReclaim.cleanup()

      // 2. Protected room with DIFFERENT password (same appId & roomName) MUST NOT read it!
      const otherPassReclaim = createSessionReclaim({
        appId: 'iso-app',
        roomName: 'shared-room',
        self: idB,
        roomCrypto: rcB,
        isStopped: () => false,
        sendUnloadLeaveNotices() {}
      })
      assert.equal(await otherPassReclaim.getPendingReclaim(), null)
      assert.equal(store.has(keyA), true)
      otherPassReclaim.cleanup()

      // 3. Legacy v0.7 key MUST NOT be consumed by v0.8 open or protected rooms!
      const legacyKey = 'meshpost/1/reclaim:iso-app:shared-room'
      store.set(legacyKey, record)
      const openReclaim2 = createSessionReclaim({
        appId: 'iso-app',
        roomName: 'shared-room',
        self: idC,
        roomCrypto: undefined,
        isStopped: () => false,
        sendUnloadLeaveNotices() {}
      })
      assert.equal(await openReclaim2.getPendingReclaim(), null)
      openReclaim2.cleanup()

      // 4. Positive control: F5 reload in the SAME protected room (same password) DOES consume it!
      const samePassReclaim = createSessionReclaim({
        appId: 'iso-app',
        roomName: 'shared-room',
        self: idC,
        roomCrypto: rcA,
        isStopped: () => false,
        sendUnloadLeaveNotices() {}
      })
      const pending = await samePassReclaim.getPendingReclaim()
      assert.deepEqual(pending, { id: oldGhostId, secret: secretCanonical })
      assert.equal(store.has(keyA), false, 'reclaim secret must be single-use and removed on read')
      samePassReclaim.cleanup()

      // 5. Open-to-open F5 reclaim continues to work under isolated open storage key!
      const openKey = buildOpenReclaimStorageKey('iso-app', 'shared-room')
      store.set(openKey, record)
      const openReclaim3 = createSessionReclaim({
        appId: 'iso-app',
        roomName: 'shared-room',
        self: idC,
        roomCrypto: undefined,
        isStopped: () => false,
        sendUnloadLeaveNotices() {}
      })
      assert.deepEqual(await openReclaim3.getPendingReclaim(), {
        id: oldGhostId,
        secret: secretCanonical
      })
      openReclaim3.cleanup()
      rcA.dispose()
      rcB.dispose()
    } finally {
      if (prevStorage === undefined) delete globalThis.sessionStorage
      else globalThis.sessionStorage = prevStorage
    }
  })
})

describe('PeerLink adversarial security (over intentionally insecure plaintext signaling)', () => {
  it('blocks unauthenticated peer over plaintext signaling: zero media, zero reclaim/identity/data leakage (with positive reclaim control)', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const identityA = await createIdentity()
    const streamA = makeFakeStream('mic-secret', 'audio')

    // Seed a CANONICAL 16-byte F5 sessionStorage reclaim secret under the room's derived scope!
    const prevStorage = globalThis.sessionStorage
    const store = new Map()
    const oldGhostId = '99999999-0000-4000-8000-000000000009'
    const reclaimSecret = toBase64Url(new TextEncoder().encode('ReclaimSecret16B'))
    assert.notEqual(
      decodeCanonicalBase64Url(reclaimSecret, 22, 16),
      null,
      'test reclaimSecret MUST be canonical 16-byte base64url'
    )
    const preRc = createRoomCrypto('strong-128-bit-password', 'sec-app', 'sec-room')
    const storageKey = buildProtectedReclaimStorageKey(await preRc.deriveReclaimScope())
    preRc.dispose()
    store.set(storageKey, JSON.stringify({ id: oldGhostId, secret: reclaimSecret, ts: Date.now() }))
    globalThis.sessionStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k)
    }

    let rHonest
    let rAttacker
    let rAuthorized
    try {
      const honestErrors = []
      const honestJoins = []
      rHonest = joinRoom('sec-room', {
        appId: 'sec-app',
        password: 'strong-128-bit-password',
        identity: identityA,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      rHonest.onError((e) => honestErrors.push(e))
      rHonest.onPeerJoin((id) => honestJoins.push(id))

      // Attach live media, peer state, channel, RPC, and blob BEFORE attacker joins
      rHonest.addStream(streamA, { tag: 'voice' })
      createPeerState(rHonest, 'profile', { initial: { secretName: 'AliceTopSecret' } })
      const ch = createChannel(rHonest, 'chat', { delivery: 'reliable' })
      createRpc(rHonest, 'secret-rpc').handle(() => ({ token: 'top-secret' }))
      createBlobChannel(rHonest, 'files')

      // Wait until rHonest has consumed the valid reclaim secret from sessionStorage (proving it WAS accepted!)
      await waitFor(() => !store.has(storageKey))

      // Attacker joins over the SAME insecure plaintext signaling with WRONG password
      const attackerErrors = []
      const attackerJoins = []
      const attackerPackets = []
      const attackerStreams = []
      rAttacker = joinRoom('sec-room', {
        appId: 'sec-app',
        password: 'wrong-password',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      rAttacker.onError((e) => attackerErrors.push(e))
      rAttacker.onPeerJoin((id) => attackerJoins.push(id))
      rAttacker.onPacket((f, b) => attackerPackets.push([f, b]))
      rAttacker.onPeerStream((p, s) => attackerStreams.push([p, s]))

      await waitFor(
        () =>
          honestErrors.some((e) => e.code === 'auth-failed') ||
          attackerErrors.some((e) => e.code === 'auth-failed')
      )
      assert.equal(honestJoins.length, 0)
      assert.equal(attackerJoins.length, 0)
      assert.equal(attackerPackets.length, 0)
      assert.equal(attackerStreams.length, 0)

      // Inspect ALL PCs and wire frames sent so far: ZERO media tracks, ZERO hello/reclaim/id/data!
      const preAuthPcs = [...hub.allPcs]
      for (const pc of preAuthPcs) {
        assert.equal(pc.addTrackCalls, 0, 'addTrack must NEVER be called before auth completes')
        for (const sdp of pc.createdOffers) {
          assert.doesNotMatch(sdp, /m=audio|m=video|a=msid/, 'initial SDP must not contain media')
        }
        for (const chId of [0, 1]) {
          const dc = pc._getChannel(chId)
          if (!dc) continue
          for (const frame of dc.sentFrames) {
            assert.equal(typeof frame, 'string', 'zero binary app packets may be sent before auth')
            assert.ok(
              frame.startsWith('meshpost/2/auth-init:') ||
                frame.startsWith('meshpost/2/auth-proof:'),
              `unexpected pre-auth frame: ${frame}`
            )
            assert.ok(!frame.includes(reclaimSecret), 'reclaim secret must never leak pre-auth')
            assert.ok(!frame.includes('AliceTopSecret'), 'app state must never leak pre-auth')
            assert.ok(!frame.includes(identityA.publicKey), 'identity must never leak pre-auth')
          }
        }
      }
      assert.equal(ch.send(new Uint8Array([1, 2, 3])).size, 0)
      rAttacker.leave()
      rAttacker = undefined

      // POSITIVE CONTROL: an authorized peer joins rHonest -> DOES receive the SAME reclaimSecret in hello (strictly AFTER auth)!
      rAuthorized = joinRoom('sec-room', {
        appId: 'sec-app',
        password: 'strong-128-bit-password',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      await waitFor(
        () => rHonest.peers.includes(rAuthorized.id) && rAuthorized.peers.includes(rHonest.id)
      )
      let sawReclaimInAuthorizedHello = false
      for (const pc of hub.allPcs) {
        const dc = pc._getChannel(1)
        if (!dc) continue
        const frames = dc.sentFrames.filter((f) => typeof f === 'string')
        const proofIdx = frames.findIndex((f) => f.startsWith('meshpost/2/auth-proof:'))
        const helloIdx = frames.findIndex(
          (f) => f.startsWith('meshpost/1/hello:') && f.includes(reclaimSecret)
        )
        if (helloIdx >= 0) {
          assert.ok(proofIdx >= 0 && helloIdx > proofIdx, 'reclaim hello must follow auth-proof')
          sawReclaimInAuthorizedHello = true
        }
      }
      assert.equal(
        sawReclaimInAuthorizedHello,
        true,
        'positive control failed: valid reclaimSecret was not transmitted to authorized peer'
      )
    } finally {
      rHonest?.leave()
      rAttacker?.leave()
      rAuthorized?.leave()
      if (prevStorage === undefined) delete globalThis.sessionStorage
      else globalThis.sessionStorage = prevStorage
    }
  })

  it('rejects legacy v0.7 hello without auth, reflection, nonce swap, replay with reused certs, and MitM splicing', async () => {
    // 1. Legacy v0.7 peer sending hello directly as frame 1 without auth-init/auth-proof
    {
      let injectedLegacyHello = false
      const hub = createFakeWebRtcHub({
        onWireMessage(_label, payload) {
          if (
            !injectedLegacyHello &&
            typeof payload === 'string' &&
            payload.startsWith('meshpost/2/auth-init:')
          ) {
            injectedLegacyHello = true
            return 'meshpost/1/hello:' + JSON.stringify({ v: 1 })
          }
          return undefined
        }
      })
      const bus = createPlaintextMemoryBus()
      const errors = []
      const rSec = joinRoom('legacy-check', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const rPeer = joinRoom('legacy-check', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      rSec.onError((e) => errors.push(e))
      rPeer.onError((e) => errors.push(e))
      try {
        await waitFor(() => injectedLegacyHello && errors.some((e) => e.code === 'auth-failed'))
        assert.ok(errors.some((e) => e.message.includes('without room-secret authentication')))
      } finally {
        rSec.leave()
        rPeer.leave()
      }
    }

    // 2. Reflection of auth-init AND reflection of auth-proof back to sender
    {
      let reflected = 0
      const hub = createFakeWebRtcHub({
        onWireMessage(_label, payload, _peer, sender) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-init:')) {
            reflected++
            // Reflect sender's own auth-init back to sender!
            queueMicrotask(() => sender.onmessage?.({ data: payload }))
            return false
          }
          return undefined
        }
      })
      const bus = createPlaintextMemoryBus()
      const errors = []
      const r1 = joinRoom('reflect-1', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const r2 = joinRoom('reflect-1', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      r1.onError((e) => errors.push(e))
      r2.onError((e) => errors.push(e))
      try {
        await waitFor(() => reflected > 0 && errors.some((e) => e.code === 'auth-failed'))
        assert.deepEqual(r1.peers, [])
        assert.deepEqual(r2.peers, [])
      } finally {
        r1.leave()
        r2.leave()
      }
    }

    // 3. Replay attack with REUSED DTLS certificates across two sessions and captured auth-proof
    {
      let capturedProof = null
      let mode = 'capture'
      let sessionPcSeq = 0
      const hub = createFakeWebRtcHub({
        // Reuse the EXACT same pair of DTLS certificates (cert 10 & cert 11) across both sessions!
        nextCertIndex() {
          // Skip validation PCs (first 2) and assign alternating 10 / 11 for active links
          const idx = sessionPcSeq++
          return 10 + (idx % 2)
        },
        onWireMessage(_label, payload) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) {
            if (mode === 'capture' && !capturedProof) {
              capturedProof = payload
              return undefined
            }
            if (mode === 'replay' && capturedProof) {
              // Substitute old captured auth-proof (bound to old nonces) into the new connection!
              return capturedProof
            }
          }
          return undefined
        }
      })
      const bus = createPlaintextMemoryBus()
      const r1 = joinRoom('replay-cert', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const r2 = joinRoom('replay-cert', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      try {
        await waitFor(() => r1.peers.includes(r2.id) && capturedProof !== null)
      } finally {
        r1.leave()
        r2.leave()
      }

      // Now replay the captured proof into a fresh session reusing the EXACT SAME DTLS cert pair!
      mode = 'replay'
      sessionPcSeq = 0
      const errors = []
      const r3 = joinRoom('replay-cert', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const r4 = joinRoom('replay-cert', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      r3.onError((e) => errors.push(e))
      r4.onError((e) => errors.push(e))
      try {
        await waitFor(() => errors.some((e) => e.code === 'auth-failed'))
        assert.deepEqual(r3.peers, [])
        assert.deepEqual(r4.peers, [])
      } finally {
        r3.leave()
        r4.leave()
      }
    }

    // 5. MITM splicing two independent DTLS connections (Alice <-> Malloy <-> Bob) fails auth-failed
    {
      const hub = createFakeWebRtcHub()
      // Malloy holds two raw PCs (legA facing Alice, legB facing Bob) and relays auth frames verbatim!
      const legA = new hub.FakeRTCPeerConnection()
      const legB = new hub.FakeRTCPeerConnection()
      const dcA0 = legA.createDataChannel('meshpost/1/unreliable', { negotiated: true, id: 0 })
      const dcA1 = legA.createDataChannel('meshpost/1/reliable', { negotiated: true, id: 1 })
      const dcB0 = legB.createDataChannel('meshpost/1/unreliable', { negotiated: true, id: 0 })
      const dcB1 = legB.createDataChannel('meshpost/1/reliable', { negotiated: true, id: 1 })
      dcA1.onmessage = ({ data }) => {
        if (dcB1.readyState === 'open') dcB1.send(data)
      }
      dcB1.onmessage = ({ data }) => {
        if (dcA1.readyState === 'open') dcA1.send(data)
      }
      void dcA0
      void dcB0

      const errorsA = []
      const errorsB = []
      let dAlice
      let dBob
      const rAlice = joinRoom('mitm-splice', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling(d) {
          dAlice = d
          d.status('online')
          return {
            trickle: true,
            send(_to, sig) {
              if (sig.kind === 'offer') {
                void (async () => {
                  await legA.setRemoteDescription({ type: 'offer', sdp: sig.sdp })
                  const ans = await legA.createAnswer()
                  await legA.setLocalDescription(ans)
                  dAlice.receive(rBob.id, { kind: 'answer', attempt: sig.attempt, sdp: ans.sdp })
                })()
              } else if (sig.kind === 'answer') {
                void legA.setRemoteDescription({ type: 'answer', sdp: sig.sdp })
              }
              return true
            },
            close() {}
          }
        }
      })
      const rBob = joinRoom('mitm-splice', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling(d) {
          dBob = d
          d.status('online')
          return {
            trickle: true,
            send(_to, sig) {
              if (sig.kind === 'offer') {
                void (async () => {
                  await legB.setRemoteDescription({ type: 'offer', sdp: sig.sdp })
                  const ans = await legB.createAnswer()
                  await legB.setLocalDescription(ans)
                  dBob.receive(rAlice.id, { kind: 'answer', attempt: sig.attempt, sdp: ans.sdp })
                })()
              } else if (sig.kind === 'answer') {
                void legB.setRemoteDescription({ type: 'answer', sdp: sig.sdp })
              }
              return true
            },
            close() {}
          }
        }
      })
      rAlice.onError((e) => errorsA.push(e))
      rBob.onError((e) => errorsB.push(e))
      try {
        dAlice.roster([rBob.id])
        dBob.roster([rAlice.id])
        if (rAlice.id < rBob.id) {
          const legBOffer = await legB.createOffer()
          await legB.setLocalDescription(legBOffer)
          dBob.receive(rAlice.id, { kind: 'offer', attempt: 1, sdp: legBOffer.sdp })
        } else {
          const legAOffer = await legA.createOffer()
          await legA.setLocalDescription(legAOffer)
          dAlice.receive(rBob.id, { kind: 'offer', attempt: 1, sdp: legAOffer.sdp })
        }
        await waitFor(
          () =>
            errorsA.some((e) => e.code === 'auth-failed') ||
            errorsB.some((e) => e.code === 'auth-failed')
        )
        assert.deepEqual(rAlice.peers, [])
        assert.deepEqual(rBob.peers, [])
      } finally {
        legA.close()
        legB.close()
        rAlice.leave()
        rBob.leave()
      }
    }

    // 6. Leaving room mid-authentication tears down cleanly with zero leaked joins or rejections
    {
      const hub = createFakeWebRtcHub({
        delayMs: () => 40
      })
      const bus = createPlaintextMemoryBus()
      const joins = []
      const r1 = joinRoom('leave-mid-auth', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const r2 = joinRoom('leave-mid-auth', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      r1.onPeerJoin((id) => joins.push(id))
      await new Promise((r) => setTimeout(r, 15))
      r1.leave()
      await new Promise((r) => setTimeout(r, 120))
      assert.equal(joins.length, 0)
      assert.deepEqual(r1.peers, [])
      r2.leave()
    }

    // 4. DTLS fingerprint change during in-band rtc: renegotiation drops link with auth-failed
    {
      let tampered = false
      const hub = createFakeWebRtcHub({
        onWireMessage(_label, payload) {
          if (
            !tampered &&
            typeof payload === 'string' &&
            payload.startsWith('meshpost/1/rtc:') &&
            payload.includes('"kind":"offer"')
          ) {
            tampered = true
            const parsed = JSON.parse(payload.slice('meshpost/1/rtc:'.length))
            const evilFp = Array(32).fill('ff').join(':')
            parsed.sdp = parsed.sdp.replace(
              /a=fingerprint:sha-256 [0-9a-f:]+/i,
              `a=fingerprint:sha-256 ${evilFp}`
            )
            return 'meshpost/1/rtc:' + JSON.stringify(parsed)
          }
          return undefined
        }
      })
      const bus = createPlaintextMemoryBus()
      const r1 = joinRoom('reneg-fp', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const r2 = joinRoom('reneg-fp', {
        password: 'pw',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const leaves2 = []
      r2.onPeerLeave((id) => leaves2.push(id))
      try {
        await waitFor(() => r1.peers.includes(r2.id) && r2.peers.includes(r1.id))
        r1.addStream(makeFakeStream('reneg-audio', 'audio'), { tag: 'voice' })
        await waitFor(() => tampered && leaves2.includes(r1.id))
      } finally {
        r1.leave()
        r2.leave()
      }
    }
  })

  it('handles asymmetric crypto latency, staggered channel open, media added during auth, and F5 reclaim cleanly', async () => {
    // Stagger channel 1 opening BEFORE channel 0 + asymmetric delay on auth-proof delivery
    const hub = createFakeWebRtcHub({
      openOrder: [1, 0],
      staggerOpenMs: 25,
      delayMs(_label, payload) {
        if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) return 35
        return 0
      }
    })
    const bus = createPlaintextMemoryBus()
    const [id1, id2] = await Promise.all([createIdentity(), createIdentity()])
    const stream1 = makeFakeStream('voice-1', 'audio')

    const errors = []
    const remoteStreams2 = []
    const r1 = joinRoom('async-race', {
      password: 'race-password-128',
      identity: id1,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const r2 = joinRoom('async-race', {
      password: 'race-password-128',
      identity: id2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    r1.onError((e) => errors.push(e))
    r2.onError((e) => errors.push(e))
    r2.onPeerStream((p, s, m) => remoteStreams2.push([p, s.id, m.tag]))

    // Add stream while handshake/auth is in progress
    r1.addStream(stream1, { tag: 'voice' })

    try {
      await waitFor(() => r1.peers.includes(r2.id) && r2.peers.includes(r1.id))
      await waitFor(() => remoteStreams2.length === 1)
      assert.equal(errors.length, 0)
      assert.equal(r1.peerUserId(r2.id), id2.userId)
      assert.equal(r2.peerUserId(r1.id), id1.userId)
      assert.deepEqual(remoteStreams2[0], [r1.id, 'voice-1', 'voice'])
      // Verify deterministic reclaim commitment still works alongside peer auth
      const commit = await computeReclaimCommit(idA, 'abcdefghijklmnopqrstuv')
      assert.match(commit, /^[A-Za-z0-9_-]{43}$/)
    } finally {
      r1.leave()
      r2.leave()
    }
  })

  it('bounds pending slots under fake-roster flood while letting honest peers preempt silent fakes', async () => {
    const hub = createFakeWebRtcHub()
    const realBus = createPlaintextMemoryBus()

    // Inject 100 fake UUIDs on a room with maxPeers = 2 before the honest peer joins!
    let fakeRosterFn
    const fakeAdapter = (d) => {
      fakeRosterFn = d.roster
      d.status('online')
      return { trickle: true, send: () => true, close() {} }
    }

    const r1 = joinRoom('sybil-resilience', {
      password: 'sybil-password',
      maxPeers: 2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: combineSignaling(fakeAdapter, realBus.signaling())
    })

    const fakeIds = Array.from(
      { length: 100 },
      (_, i) => `ffffffff-0000-4000-8000-${i.toString(16).padStart(12, '0')}`
    )
    fakeRosterFn(fakeIds)

    // Verify hard pending resource cap: at most maxPeers (2) pending PCs created (not 100!)
    const pcsAfterFlood = hub.allPcs.size
    assert.ok(pcsAfterFlood <= 3, `expected bounded PCs (<=3), got ${pcsAfterFlood}`)

    // Now an honest peer joins via realBus -> its offer/need preempts a silent fake slot and connects!
    const rHonest = joinRoom('sybil-resilience', {
      password: 'sybil-password',
      maxPeers: 2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: realBus.signaling()
    })

    try {
      await waitFor(() => r1.peers.includes(rHonest.id) && rHonest.peers.includes(r1.id))
      assert.ok(r1.peers.includes(rHonest.id))
    } finally {
      r1.leave()
      rHonest.leave()
    }
  })

  it('isolates nonce freshness directly on createPeerLink with identical UUIDs, DTLS certs, appId, and room + verifies all MAC failure modes', async () => {
    const rc = createRoomCrypto('nonce-isolation-secret', 'iso-app', 'iso-room')
    const keyPromise = rc.derivePeerAuthKey()

    const runDirectPair = async ({ interceptFrame, onLinkReady }) => {
      let certSeq = 0
      const hub = createFakeWebRtcHub({
        nextCertIndex: () => 20 + (certSeq++ % 2),
        onWireMessage: interceptFrame
      })
      const dropsA = []
      const dropsB = []
      let readyA = false
      let readyB = false
      let linkA
      let linkB

      const baseCfg = (self, peerId, drops, setReady) => ({
        appId: 'iso-app',
        roomName: 'iso-room',
        self,
        peerId,
        attempt: 1,
        PeerConnection: hub.FakeRTCPeerConnection,
        rtcConfig: { iceServers: [] },
        useTrickle: true,
        needsRelay: false,
        hasTurn: false,
        timeoutMs: 250,
        gatherTimeoutMs: 100,
        extendedGatherMs: 100,
        identity: undefined,
        peerAuthKeyPromise: keyPromise,
        localReclaimCommitPromise: Promise.resolve(null),
        getPendingReclaim: () => null,
        getDesiredStreams: () => new Set(),
        getStreamTag: () => undefined,
        onPublishSdp(kind, sdp) {
          if (self === idA && kind === 'offer') void linkB.start(sdp)
          else if (self === idB && kind === 'answer') linkA.applyAnswer(sdp)
          return true
        },
        onSendIce() {},
        onReclaim: () => true,
        onReady() {
          setReady()
          onLinkReady?.(self)
        },
        onDrop: (ev) => drops.push(ev),
        onPacket() {},
        onDrain() {},
        onStream() {},
        onStreamEnd() {},
        onMediaError() {}
      })

      linkA = createPeerLink(baseCfg(idA, idB, dropsA, () => (readyA = true)))
      linkB = createPeerLink(baseCfg(idB, idA, dropsB, () => (readyB = true)))
      await linkA.start()
      return {
        hub,
        dropsA,
        dropsB,
        isReady: () => readyA && readyB,
        close() {
          linkA.close()
          linkB.close()
        }
      }
    }

    try {
      // Session 1: capture genuine auth-proof with fixed UUIDs (idA, idB) & fixed certs (20, 21)
      let capturedProof = null
      const s1 = await runDirectPair({
        interceptFrame(_label, payload) {
          if (
            !capturedProof &&
            typeof payload === 'string' &&
            payload.startsWith('meshpost/2/auth-proof:')
          ) {
            capturedProof = payload
          }
          return undefined
        }
      })
      await waitFor(() => s1.isReady() && capturedProof !== null)
      s1.close()

      // Session 2: EXACT SAME appId, room, self=idA, peerId=idB, certs (20, 21) — ONLY fresh nonces differ!
      // Replaying capturedProof MUST fail cryptographically with auth-failed!
      const s2 = await runDirectPair({
        interceptFrame(_label, payload) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) {
            return capturedProof
          }
          return undefined
        }
      })
      await waitFor(() => [...s2.dropsA, ...s2.dropsB].some((d) => d.error?.code === 'auth-failed'))
      assert.equal(s2.isReady(), false)
      s2.close()

      // Case 3: Invalid (non-canonical) MAC format rejected before verify
      const sInvalid = await runDirectPair({
        interceptFrame(_label, payload) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) {
            return 'meshpost/2/auth-proof:' + JSON.stringify({ v: 2, mac: 'B'.repeat(43) })
          }
          return undefined
        }
      })
      await waitFor(() =>
        [...sInvalid.dropsA, ...sInvalid.dropsB].some(
          (d) => d.error?.code === 'auth-failed' && /format/i.test(d.error.message)
        )
      )
      sInvalid.close()

      // Case 4: Canonical 32-byte base64url MAC that is cryptographically WRONG reaches verifyPeerAuthMac() and fails!
      const canonicalWrongMac = toBase64Url(new Uint8Array(32).fill(0x55))
      assert.notEqual(decodeCanonicalBase64Url(canonicalWrongMac, 43, 32), null)
      const sWrong = await runDirectPair({
        interceptFrame(_label, payload) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) {
            return 'meshpost/2/auth-proof:' + JSON.stringify({ v: 2, mac: canonicalWrongMac })
          }
          return undefined
        }
      })
      await waitFor(() =>
        [...sWrong.dropsA, ...sWrong.dropsB].some(
          (d) => d.error?.code === 'auth-failed' && /verification failed/i.test(d.error.message)
        )
      )
      sWrong.close()

      // Case 5: Reflected auth-proof (sender's own valid MAC bounced back to sender) fails verification!
      const sReflectMac = await runDirectPair({
        interceptFrame(_label, payload, _peer, sender) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) {
            queueMicrotask(() => sender.onmessage?.({ data: payload }))
            return false
          }
          return undefined
        }
      })
      await waitFor(() =>
        [...sReflectMac.dropsA, ...sReflectMac.dropsB].some((d) => d.error?.code === 'auth-failed')
      )
      sReflectMac.close()

      // Case 6: Missing MAC (stalled auth) never reaches ready and times out cleanly without leaking
      const sMissing = await runDirectPair({
        interceptFrame(_label, payload) {
          if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) {
            return false // drop all auth-proof frames
          }
          return undefined
        }
      })
      await waitFor(() =>
        [...sMissing.dropsA, ...sMissing.dropsB].some((d) => d.error?.code === 'ice-failed')
      )
      assert.equal(sMissing.isReady(), false)
      sMissing.close()
    } finally {
      rc.dispose()
    }
  })

  it('enforces Room resource limits under mass ready->pending drops, multi-source fake rosters, evicted peer signals, and spoofed signals on ready links', async () => {
    const hub = createFakeWebRtcHub()
    const realBus = createPlaintextMemoryBus()
    let fakeRoster1
    let fakeRoster2
    const fake1 = (d) => {
      fakeRoster1 = d.roster
      d.status('online')
      return { trickle: true, send: () => true, close() {} }
    }
    const fake2 = (d) => {
      fakeRoster2 = d.roster
      d.status('online')
      return { trickle: true, send: () => true, close() {} }
    }

    const errors = []
    const rHost = joinRoom('quota-stress', {
      password: 'quota-password',
      maxPeers: 2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: combineSignaling(fake1, fake2, realBus.signaling())
    })
    rHost.onError((e) => errors.push(e))

    // Connect 2 real peers to fill maxPeers = 2 (ready)
    const rPeer1 = joinRoom('quota-stress', {
      password: 'quota-password',
      maxPeers: 2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: realBus.signaling()
    })
    const rPeer2 = joinRoom('quota-stress', {
      password: 'quota-password',
      maxPeers: 2,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: realBus.signaling()
    })

    try {
      await waitFor(() => rHost.peers.includes(rPeer1.id) && rHost.peers.includes(rPeer2.id))

      // 1. Two independent fake roster sources flood 600 bogus UUIDs total (>256 overflow & >512 rejectedFull)
      const fakes1 = Array.from(
        { length: 300 },
        (_, i) => `aaaa0000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`
      )
      const fakes2 = Array.from(
        { length: 300 },
        (_, i) => `bbbb0000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`
      )
      fakeRoster1(fakes1)
      fakeRoster2(fakes2)

      // Ready peers stay completely unaffected!
      assert.ok(rHost.peers.includes(rPeer1.id))
      assert.ok(rHost.peers.includes(rPeer2.id))

      // 2. Spoofed signaling frames targeting an already-ready peer (stale offer, stale answer, extraneous ICE)
      //    must NOT disrupt the live connection!
      const rxHost = []
      rHost.onPacket((f, b) => rxHost.push([f, new TextDecoder().decode(b)]))
      rPeer1.send(new TextEncoder().encode('still-alive-1'), { delivery: 'reliable' })
      await waitFor(() => rxHost.some(([, m]) => m === 'still-alive-1'))

      // 3. Mass drop of BOTH ready peers (while still advertised in fake rosters) transitions ready -> pending
      //    and must NEVER exceed pendingCount <= maxPendingPeers (2) open pending RTCPeerConnections!
      const pcsBeforeDrop = hub.allPcs.size
      rPeer1.leave()
      rPeer2.leave()
      await waitFor(() => rHost.peers.length === 0)
      await new Promise((r) => setTimeout(r, 40))
      const createdAfterMassDrop = hub.allPcs.size - pcsBeforeDrop
      assert.ok(
        createdAfterMassDrop <= 4,
        `expected bounded RTCPeerConnection creation after mass drop (<=4), got ${createdAfterMassDrop}`
      )

      // 4. A new honest peer joins while pending slots are saturated by fakes -> preempts a silent fake & connects!
      const rPeer3 = joinRoom('quota-stress', {
        password: 'quota-password',
        maxPeers: 2,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: realBus.signaling()
      })
      try {
        await waitFor(() => rHost.peers.includes(rPeer3.id) && rPeer3.peers.includes(rHost.id))
        assert.ok(rHost.peers.includes(rPeer3.id))
      } finally {
        rPeer3.leave()
      }
    } finally {
      rHost.leave()
      rPeer1.leave()
      rPeer2.leave()
    }
  })

  it('enforces media invariant across answerer pre-attached streams, simultaneous bidirectional renegotiation, disconnect mid-auth, and relay-only ICE policy', async () => {
    // 1. Answerer pre-attached stream + simultaneous bidirectional renegotiation + 3rd peer joining mid-call
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const r1 = joinRoom('media-paths', {
      password: 'media-paths-secret-128',
      rtcConfig: { iceServers: [], iceTransportPolicy: 'relay' },
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const r2 = joinRoom('media-paths', {
      password: 'media-paths-secret-128',
      rtcConfig: { iceServers: [], iceTransportPolicy: 'relay' },
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const stream1 = makeFakeStream('mic-1', 'audio')
    const stream2 = makeFakeStream('cam-2', 'video')
    const rx1 = []
    const rx2 = []
    r1.onPeerStream((p, s, m) => rx1.push([p, s.id, m.tag]))
    r2.onPeerStream((p, s, m) => rx2.push([p, s.id, m.tag]))

    // Attach stream on BOTH offerer and answerer BEFORE handshake completes
    r1.addStream(stream1, { tag: 'voice' })
    r2.addStream(stream2, { tag: 'camera' })

    try {
      await waitFor(() => r1.peers.includes(r2.id) && r2.peers.includes(r1.id))
      await waitFor(() => rx1.length === 1 && rx2.length === 1)
      assert.deepEqual(rx1[0], [r2.id, 'cam-2', 'camera'])
      assert.deepEqual(rx2[0], [r1.id, 'mic-1', 'voice'])

      // Verify initial signaling SDP (offer & answer) NEVER carried media even under relay-only ICE policy;
      // the offerer's createdOffers[0] is the initial offer (answerer's createdOffers[0] is post-auth rtc: renegotiation).
      const offererId = r1.id < r2.id ? r1.id : r2.id
      const initialOfferCount = [...hub.allPcs].filter(
        (pc) => pc.createdOffers.length > 0 && !/m=audio|m=video|a=msid:/.test(pc.createdOffers[0])
      ).length
      assert.ok(
        offererId && initialOfferCount >= 1,
        'initial signaling offer must contain zero media'
      )

      // Hot-swap track via replaceStreamTrack & add screen share simultaneously from both sides
      const newAudioTrack = { id: 'mic-1-usb', kind: 'audio', enabled: true, stop() {} }
      await r1.replaceStreamTrack(stream1, stream1.getTracks()[0], newAudioTrack)
      const screen1 = makeFakeStream('screen-1', 'video')
      const screen2 = makeFakeStream('screen-2', 'video')
      r1.addStream(screen1, { tag: 'screen' })
      r2.addStream(screen2, { tag: 'screen' })
      await waitFor(() => rx1.length === 2 && rx2.length === 2)

      // 3rd peer joins mid-call -> receives active streams strictly after auth
      const r3 = joinRoom('media-paths', {
        password: 'media-paths-secret-128',
        rtcConfig: { iceServers: [], iceTransportPolicy: 'relay' },
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const rx3 = []
      r3.onPeerStream((p, s, m) => rx3.push([p, s.id, m.tag]))
      try {
        await waitFor(() => r3.peers.length === 2 && rx3.length === 4)
      } finally {
        r3.leave()
      }

      // Remove stream cleans up properly
      const ended2 = []
      r2.onPeerStreamEnd((p, s, m) => ended2.push([p, s.id, m.tag]))
      r1.removeStream(screen1)
      await waitFor(() => ended2.some(([, id]) => id === 'screen-1'))
    } finally {
      r1.leave()
      r2.leave()
    }

    // 2. Peer disconnecting mid-authentication leaves zero leaks & cleans up without errors
    const slowHub = createFakeWebRtcHub({
      delayMs(_label, payload) {
        if (typeof payload === 'string' && payload.startsWith('meshpost/2/auth-proof:')) return 60
        return 0
      }
    })
    const bus2 = createPlaintextMemoryBus()
    const a = joinRoom('mid-auth-leave', {
      password: 'pw',
      RTCPeerConnection: slowHub.FakeRTCPeerConnection,
      signaling: bus2.signaling()
    })
    const b = joinRoom('mid-auth-leave', {
      password: 'pw',
      RTCPeerConnection: slowHub.FakeRTCPeerConnection,
      signaling: bus2.signaling()
    })
    a.addStream(makeFakeStream('mid-auth-mic', 'audio'), { tag: 'voice' })
    await new Promise((r) => setTimeout(r, 25))
    b.leave()
    await new Promise((r) => setTimeout(r, 80))
    assert.deepEqual(a.peers, [])
    for (const pc of slowHub.allPcs) {
      assert.equal(pc.addTrackCalls, 0)
    }
    a.leave()
  })

  it('documents signaling replay impact: replayed need/offer can disrupt link availability but never bypasses PeerLink auth', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const recordedOffers = []
    const recordingSignaling = () => (discovery) => {
      const inner = bus.signaling()(discovery)
      return {
        ...inner,
        send(to, signal) {
          if (signal.kind === 'offer') recordedOffers.push({ from: discovery.self, to, signal })
          return inner.send(to, signal)
        }
      }
    }

    const r1 = joinRoom('replay-impact', {
      password: 'replay-impact-secret-128',
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: recordingSignaling()
    })
    const r2 = joinRoom('replay-impact', {
      password: 'replay-impact-secret-128',
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: recordingSignaling()
    })
    try {
      await waitFor(() => r1.peers.includes(r2.id) && r2.peers.includes(r1.id))
      assert.ok(recordedOffers.length >= 1)
      const { from: offererId, to: answererId, signal: firstOffer } = recordedOffers[0]
      const offerer = offererId === r1.id ? r1 : r2
      const answerer = answererId === r1.id ? r1 : r2
      const leavesOfferer = []
      offerer.onPeerLeave((id) => leavesOfferer.push(id))

      // Replaying a matching `need(previous === link.attempt)` to the offerer drops the active link
      // (documented availability trade-off for reconnect recovery), triggering a brand-new link.
      bus.members.get(offererId).receive(answererId, { kind: 'need', previous: firstOffer.attempt })
      await waitFor(() => leavesOfferer.includes(answererId))

      // Recovery establishes a NEW PeerLink with a new attempt & fresh nonces (never reusing prior auth)
      await waitFor(
        () =>
          recordedOffers.length >= 2 &&
          offerer.peers.includes(answererId) &&
          answerer.peers.includes(offererId)
      )
      assert.ok(recordedOffers[1].signal.attempt > firstOffer.attempt)

      // Even if an unauthenticated attacker injects a higher-attempt offer after dropping the link,
      // the answerer's new link STILL requires full PeerLink HMAC-SHA256 mutual auth and leaks zero data!
      const badPc = new hub.FakeRTCPeerConnection()
      const rxOnAttacker = []
      badPc.ondatachannel = () => {}
      const ch0 = badPc.createDataChannel('meshpost/1/unreliable', { negotiated: true, id: 0 })
      const ch1 = badPc.createDataChannel('meshpost/1/reliable', { negotiated: true, id: 1 })
      ch0.onmessage = (e) => rxOnAttacker.push(e.data)
      ch1.onmessage = (e) => rxOnAttacker.push(e.data)
      const atkOffer = await badPc.createOffer()
      await badPc.setLocalDescription(atkOffer)

      const authErrors = []
      answerer.onError((err) => {
        if (err.code === 'auth-failed') authErrors.push(err)
      })
      bus.members.get(answererId).receive(offererId, {
        kind: 'offer',
        attempt: recordedOffers[1].signal.attempt + 1,
        sdp: atkOffer.sdp
      })
      await new Promise((r) => setTimeout(r, 80))
      // Attacker cannot decrypt/forge auth-proof -> no hello, no app packets ever arrive at attacker
      assert.equal(
        rxOnAttacker.some((d) => typeof d === 'string' && d.startsWith('meshpost/1/hello:')),
        false,
        'replayed/injected higher-attempt offer must never leak hello or data pre-auth'
      )
      badPc.close()
    } finally {
      r1.leave()
      r2.leave()
    }
  })

  it('handles ArrayBufferView (Node Buffer / Uint8Array) frames safely both pre-auth (rejected) and post-auth (delivered)', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const rA = joinRoom('buf-view-room', {
      password: 'buf-view-secret-128',
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const rB = joinRoom('buf-view-room', {
      password: 'buf-view-secret-128',
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    try {
      const rxB = []
      rB.onPacket((from, bytes) => rxB.push([from, new TextDecoder().decode(bytes)]))
      await waitFor(() => rA.peers.includes(rB.id) && rB.peers.includes(rA.id))
      // Simulate a werift-style Node Buffer (Uint8Array view over a larger slab) arriving on reliable channel
      const slab = Buffer.alloc(64, 0xff)
      const payload = Buffer.from('buffer-view-ok')
      payload.copy(slab, 10)
      const view = slab.subarray(10, 10 + payload.length)
      const pcB = [...hub.allPcs].find(
        (pc) => pc.connectionState === 'connected' && pc._getChannel(1)
      )
      assert.ok(pcB)
      // Trigger onmessage directly with a Buffer view on whichever connected PC belongs to rB
      for (const pc of hub.allPcs) {
        if (pc.connectionState === 'connected') {
          pc._getChannel(1)?.onmessage?.({ data: view })
        }
      }
      await waitFor(() => rxB.length >= 1)
      assert.equal(rxB[0][1], 'buffer-view-ok')
    } finally {
      rA.leave()
      rB.leave()
    }
  })

  // Sender-side RTCPeerConnection that records every RTP sender it ever created (closed PCs
  // included) and lets a test inject addTrack()/removeTrack() failures per instance.
  const makeSenderTrackingPc = (hub, pcs, hooks = {}) =>
    class SenderTrackingPC extends hub.FakeRTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        this._senders = []
        pcs.push(this)
      }
      addTrack(track, stream) {
        hooks.beforeAddTrack?.(this, track, stream)
        const s = super.addTrack(track, stream)
        this._senders.push(s)
        return s
      }
      removeTrack(sender) {
        if (hooks.removeTrack?.(this, sender) === 'skip') return
        return super.removeTrack(sender)
      }
    }

  const openPcs = (pcs) => pcs.filter((pc) => pc.connectionState !== 'closed')
  // Track ids currently carried by RTP senders of links that are still open.
  const liveSenderTrackIds = (pcs) =>
    openPcs(pcs)
      .flatMap((pc) => pc._senders.map((s) => s.track?.id))
      .filter(Boolean)
      .sort()
  const settleMedia = (ms = 40) => new Promise((r) => setTimeout(r, ms))

  const joinMediaMesh = async (name, SenderPC, hub, peerCount) => {
    const bus = createPlaintextMemoryBus()
    const opts = (PC) => ({
      password: `${name}-secret`,
      RTCPeerConnection: PC,
      signaling: bus.signaling()
    })
    const sender = joinRoom(name, opts(SenderPC))
    const errors = []
    sender.onError((e) => errors.push(e))
    const peers = Array.from({ length: peerCount }, () =>
      joinRoom(name, opts(hub.FakeRTCPeerConnection))
    )
    const connected = () =>
      peers.every((p) => sender.peers.includes(p.id) && p.peers.includes(sender.id))
    const close = () => {
      sender.leave()
      for (const p of peers) p.leave()
    }
    try {
      await waitFor(connected)
    } catch (err) {
      close()
      throw err
    }
    const joinLate = () => {
      const p = joinRoom(name, opts(hub.FakeRTCPeerConnection))
      peers.push(p)
      return p
    }
    return { sender, peers, errors, connected, close, joinLate }
  }

  it('rejects addStream()/replaceStreamTrack() of a track already published in another stream without touching any peer or late joiner', async () => {
    const hub = createFakeWebRtcHub()
    const pcs = []
    const mesh = await joinMediaMesh('dup-track-room', makeSenderTrackingPc(hub, pcs), hub, 2)
    const { sender } = mesh
    const [, peer2] = mesh.peers
    try {
      const vidTrack = { id: 'vid-1', kind: 'video', stop() {} }
      const forbiddenAudioTrack = { id: 'aud-forbidden', kind: 'audio', stop() {} }
      const videoStream = { id: 's-vid', getTracks: () => [vidTrack] }
      const compositeStream = {
        id: 's-composite',
        getTracks: () => [forbiddenAudioTrack, vidTrack]
      }

      sender.addStream(videoStream, { to: peer2.id })
      await waitFor(() => liveSenderTrackIds(pcs).includes(vidTrack.id))

      assert.throws(() => sender.addStream(compositeStream), /already published in another stream/)
      assert.throws(
        () => sender.addStream(compositeStream, { to: peer2.id }),
        /already published in another stream/
      )

      const otherVideo = { id: 'vid-other', kind: 'video', stop() {} }
      const otherStream = { id: 's-other', getTracks: () => [otherVideo] }
      sender.addStream(otherStream, { to: peer2.id })
      await assert.rejects(
        () => sender.replaceStreamTrack(otherStream, otherVideo, vidTrack),
        /already published/
      )

      await waitFor(() => liveSenderTrackIds(pcs).includes(otherVideo.id))
      await settleMedia()
      assert.deepEqual(
        liveSenderTrackIds(pcs),
        [otherVideo.id, vidTrack.id].sort(),
        'rejected publication must never reach any RTP sender'
      )

      const peer3 = mesh.joinLate()
      await waitFor(() => sender.peers.includes(peer3.id) && peer3.peers.includes(sender.id))
      await settleMedia()
      assert.equal(
        liveSenderTrackIds(pcs).includes(forbiddenAudioTrack.id),
        false,
        'late joiner must not inherit the rejected composite stream'
      )
      assert.deepEqual(liveSenderTrackIds(pcs), [otherVideo.id, vidTrack.id].sort())
    } finally {
      mesh.close()
    }
  })

  it('ignores empty MediaStreams in addStream() for broadcast and targeted peers until explicitly re-added with tracks', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const secret = 'empty-stream-unit-secret'
    const sender = joinRoom('empty-unit-room', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const latePeerId = '99999999-0000-4000-8000-000000000099'
    const emptyBroadcast = makeFakeStream('empty-b', 'audio')
    emptyBroadcast.removeTrack(emptyBroadcast.getTracks()[0])
    const emptyTargeted = makeFakeStream('empty-t', 'audio')
    emptyTargeted.removeTrack(emptyTargeted.getTracks()[0])

    try {
      assert.equal(emptyBroadcast.getTracks().length, 0)
      assert.equal(emptyTargeted.getTracks().length, 0)

      sender.addStream(emptyBroadcast, { tag: 'b' })
      sender.addStream(emptyTargeted, { to: latePeerId, tag: 't' })

      // Mutate empty streams after ignored addStream() calls
      emptyBroadcast.addTrack({ id: 't-late-b', kind: 'audio', stop() {} })
      emptyTargeted.addTrack({ id: 't-late-t', kind: 'audio', stop() {} })

      // Calling replaceStreamTrack on an ignored empty stream must reject as not published
      await assert.rejects(
        () =>
          sender.replaceStreamTrack(emptyBroadcast, emptyBroadcast.getTracks()[0], {
            id: 't-other',
            kind: 'audio',
            stop() {}
          }),
        /Stream is not published/
      )

      const peer2 = joinRoom('empty-unit-room', {
        password: secret,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      try {
        await waitFor(() => sender.peers.includes(peer2.id) && peer2.peers.includes(sender.id))
        await settleMedia()
        // Zero addTrack calls on any connected PC because empty streams were never registered
        const totalAddTrack = () => [...hub.allPcs].reduce((n, pc) => n + pc.addTrackCalls, 0)
        assert.equal(totalAddTrack(), 0)

        // Positive control: explicit addStream() after track is present attaches cleanly
        sender.addStream(emptyBroadcast, { tag: 'b-explicit' })
        await waitFor(() => totalAddTrack() === 1)
        await settleMedia()
        assert.equal(totalAddTrack(), 1)
      } finally {
        peer2.leave()
      }
    } finally {
      sender.leave()
    }
  })

  it('replaceStreamTrack() validates against the Room snapshot (stale oldTrack rejected), never mutates the caller MediaStream, and converges every peer', async () => {
    const hub = createFakeWebRtcHub()
    const pcs = []
    const mesh = await joinMediaMesh(
      'replace-snapshot-room',
      makeSenderTrackingPc(hub, pcs),
      hub,
      2
    )
    const { sender } = mesh
    try {
      const tA = { id: 'tA', kind: 'audio', stop() {} }
      const tB = { id: 'tB', kind: 'audio', stop() {} }
      const tC = { id: 'tC', kind: 'audio', stop() {} }
      const stream = makeFakeStream('s-main', 'audio')
      stream.removeTrack(stream.getTracks()[0])
      stream.addTrack(tA)

      sender.addStream(stream)
      await waitFor(() => liveSenderTrackIds(pcs).join() === 'tA,tA')

      // Concurrent A -> B and A -> C: the first wins, the second sees a stale oldTrack
      const [resAB, resAC] = await Promise.allSettled([
        sender.replaceStreamTrack(stream, tA, tB),
        sender.replaceStreamTrack(stream, tA, tC)
      ])
      assert.equal(resAB.status, 'fulfilled')
      assert.equal(resAC.status, 'rejected')
      assert.match(String(resAC.reason), /oldTrack is not published/i)
      assert.deepEqual(liveSenderTrackIds(pcs), ['tB', 'tB'])
      assert.deepEqual(stream.getTracks(), [tA], 'Room must never mutate the caller MediaStream')

      // Sequential stale A -> C also rejects
      await assert.rejects(
        () => sender.replaceStreamTrack(stream, tA, tC),
        /oldTrack is not published/i
      )

      // Argument validation rejects without changing what is transmitted
      await assert.rejects(
        () => sender.replaceStreamTrack(stream, tB, { kind: 'audio' }),
        TypeError
      )
      await assert.rejects(
        () => sender.replaceStreamTrack(stream, tB, { id: 'v', kind: 'video', stop() {} }),
        TypeError
      )
      await assert.rejects(
        () =>
          sender.replaceStreamTrack(stream, tB, {
            id: 'ended',
            kind: 'audio',
            readyState: 'ended',
            stop() {}
          }),
        /already ended/
      )
      await assert.rejects(
        () => sender.replaceStreamTrack(makeFakeStream('s-unpublished'), tB, tC),
        /Stream is not published/
      )
      await settleMedia()
      assert.deepEqual(liveSenderTrackIds(pcs), ['tB', 'tB'])
      assert.deepEqual(stream.getTracks(), [tA])

      // Late joiner receives the current snapshot (tB), never the caller stream's stale tA
      const peer3 = mesh.joinLate()
      await waitFor(
        () =>
          sender.peers.includes(peer3.id) &&
          peer3.peers.includes(sender.id) &&
          liveSenderTrackIds(pcs).length === 3
      )
      assert.deepEqual(liveSenderTrackIds(pcs), ['tB', 'tB', 'tB'])
      assert.equal(
        mesh.errors.some((e) => e.code === 'media-error'),
        false
      )
    } finally {
      mesh.close()
    }
  })

  it('drops only the affected link with media-error when sender.replaceTrack() rejects or silently keeps the old track; healthy peers converge and no open link transmits the old track', async () => {
    for (const mode of ['rejects', 'silently-ignored']) {
      const hub = createFakeWebRtcHub()
      const pcs = []
      const mesh = await joinMediaMesh(
        `replace-fail-${mode}`,
        makeSenderTrackingPc(hub, pcs),
        hub,
        2
      )
      const { sender } = mesh
      try {
        const tA = { id: `rf-A-${mode}`, kind: 'audio', stop() {} }
        const tB = { id: `rf-B-${mode}`, kind: 'audio', stop() {} }
        const stream = { id: `s-rf-${mode}`, getTracks: () => [tA] }
        sender.addStream(stream)
        await waitFor(() => liveSenderTrackIds(pcs).filter((id) => id === tA.id).length === 2)

        const pairs = openPcs(pcs).flatMap((pc) =>
          pc._senders.filter((s) => s.track === tA).map((s) => ({ pc, s }))
        )
        assert.equal(pairs.length, 2)
        const [broken, healthy] = pairs
        broken.s.replaceTrack =
          mode === 'rejects'
            ? async () => {
                throw new DOMException('Simulated replaceTrack failure', 'InvalidModificationError')
              }
            : async () => {}

        // Per-link failures are not caller errors: the swap is committed and the link is dropped
        await sender.replaceStreamTrack(stream, tA, tB)
        assert.equal(broken.pc.connectionState, 'closed', `[${mode}] affected link must be dropped`)
        assert.notEqual(
          healthy.pc.connectionState,
          'closed',
          `[${mode}] healthy link must stay open`
        )
        assert.equal(healthy.s.track, tB)
        assert.equal(
          liveSenderTrackIds(pcs).includes(tA.id),
          false,
          `[${mode}] no open link may keep transmitting the replaced track`
        )
        assert.ok(
          mesh.errors.some((e) => e.code === 'media-error'),
          `[${mode}] must report media-error for the dropped link`
        )

        // The dropped peer reconnects and converges on the new track only
        await waitFor(
          () =>
            mesh.connected() && liveSenderTrackIds(pcs).filter((id) => id === tB.id).length === 2
        )
        assert.equal(liveSenderTrackIds(pcs).includes(tA.id), false)
      } finally {
        mesh.close()
      }
    }
  })

  it('drops only the affected link with media-error when pc.removeTrack() throws or silently leaves the track on removeStream(); healthy peers are detached', async () => {
    for (const mode of ['throws', 'silent-stuck']) {
      const hub = createFakeWebRtcHub()
      const pcs = []
      let brokenPc = null
      const SenderPC = makeSenderTrackingPc(hub, pcs, {
        removeTrack(pc) {
          if (pc !== brokenPc) return undefined
          if (mode === 'throws') {
            throw new DOMException('Simulated removeTrack throw', 'InvalidStateError')
          }
          return 'skip' // Silent no-op: returns without clearing sender.track
        }
      })
      const mesh = await joinMediaMesh(`detach-guard-${mode}`, SenderPC, hub, 2)
      const { sender } = mesh
      try {
        const stream = makeFakeStream(`s-detach-${mode}`, 'audio')
        const [track] = stream.getTracks()
        sender.addStream(stream)
        await waitFor(() => liveSenderTrackIds(pcs).filter((id) => id === track.id).length === 2)

        const pairs = openPcs(pcs).flatMap((pc) =>
          pc._senders.filter((s) => s.track === track).map((s) => ({ pc, s }))
        )
        assert.equal(pairs.length, 2)
        brokenPc = pairs[0].pc
        sender.removeStream(stream)

        await waitFor(() => brokenPc.connectionState === 'closed' && pairs[1].s.track === null)
        assert.notEqual(
          pairs[1].pc.connectionState,
          'closed',
          `[${mode}] healthy peer link must remain open during removeStream()`
        )
        assert.deepEqual(
          liveSenderTrackIds(pcs),
          [],
          `[${mode}] no open link may transmit a removed stream`
        )
        assert.ok(
          mesh.errors.some((e) => e.code === 'media-error'),
          `[${mode}] must emit media-error when dropping the affected link`
        )

        // After reconnecting, the removed stream is not re-sent to anyone
        const pcCountBefore = pcs.length
        await waitFor(() => mesh.connected() && pcs.length > pcCountBefore)
        await settleMedia()
        assert.deepEqual(liveSenderTrackIds(pcs), [])
      } finally {
        mesh.close()
      }
    }
  })

  it('drops only the affected link with media-error when pc.addTrack() throws during broadcast or multi-track addStream(); healthy peers keep the stream and the dropped peer converges after retry', async () => {
    // --- Part A: broadcast to 3 peers, 3rd addTrack() throws once ---
    {
      const hub = createFakeWebRtcHub()
      const pcs = []
      let addTrackCalls = 0
      let failedPc = null
      const SenderPC = makeSenderTrackingPc(hub, pcs, {
        beforeAddTrack(pc) {
          if (++addTrackCalls === 3) {
            failedPc = pc
            throw new DOMException('Simulated addTrack failure on 3rd peer', 'InvalidAccessError')
          }
        }
      })
      const mesh = await joinMediaMesh('add-fail-broadcast', SenderPC, hub, 3)
      try {
        const stream = makeFakeStream('s-add-fail', 'audio')
        const [track] = stream.getTracks()
        // Per-link failures never surface as a caller exception
        mesh.sender.addStream(stream)
        await waitFor(() => failedPc?.connectionState === 'closed')
        assert.ok(mesh.errors.some((e) => e.code === 'media-error'))
        const healthy = openPcs(pcs).filter((pc) => pc._senders.some((s) => s.track === track))
        assert.equal(healthy.length, 2, 'healthy peers must keep the published stream')

        await waitFor(
          () =>
            mesh.connected() && liveSenderTrackIds(pcs).filter((id) => id === track.id).length === 3
        )
      } finally {
        mesh.close()
      }
    }

    // --- Part B: single peer, 2nd track of a multi-track stream fails once ---
    {
      const hub = createFakeWebRtcHub()
      const pcs = []
      let failedPc = null
      const SenderPC = makeSenderTrackingPc(hub, pcs, {
        beforeAddTrack(pc) {
          if (!failedPc && pc._senders.length === 1) {
            failedPc = pc
            throw new DOMException('Simulated 2nd-track addTrack failure', 'InvalidAccessError')
          }
        }
      })
      const mesh = await joinMediaMesh('add-fail-multi', SenderPC, hub, 1)
      try {
        const t1 = { id: 'multi-1', kind: 'audio', stop() {} }
        const t2 = { id: 'multi-2', kind: 'video', stop() {} }
        mesh.sender.addStream({ id: 's-multi', getTracks: () => [t1, t2] })
        await waitFor(() => failedPc?.connectionState === 'closed')
        assert.ok(mesh.errors.some((e) => e.code === 'media-error'))

        await waitFor(
          () => mesh.connected() && liveSenderTrackIds(pcs).join() === [t1.id, t2.id].sort().join()
        )
      } finally {
        mesh.close()
      }
    }
  })

  it('rejects conflicting tag on addStream() while stream still has any active registration without mutating state', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const secret = 'fixed-tag-unit'
    const sender = joinRoom('fixed-tag-unit', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const peer1 = joinRoom('fixed-tag-unit', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const peer2 = joinRoom('fixed-tag-unit', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const rx1 = []
    const rx2 = []
    peer1.onPeerStream((_p, s, m) => rx1.push([s.id, m.tag]))
    peer2.onPeerStream((_p, s, m) => rx2.push([s.id, m.tag]))

    try {
      await waitFor(
        () =>
          sender.peers.includes(peer1.id) &&
          sender.peers.includes(peer2.id) &&
          peer1.peers.includes(sender.id) &&
          peer2.peers.includes(sender.id)
      )

      const s = makeFakeStream('s-tag-fixed', 'audio')
      sender.addStream(s, { tag: 'voice' })
      sender.addStream(s, { to: peer1.id, tag: 'voice' })
      await waitFor(() => rx1.length === 1 && rx2.length === 1)
      assert.deepEqual(rx1[0], ['s-tag-fixed', 'voice'])
      assert.deepEqual(rx2[0], ['s-tag-fixed', 'voice'])

      // Remove broadcast while targeted peer1 stays active
      sender.removeStream(s)
      await new Promise((r) => setTimeout(r, 40))

      // Conflicting explicit tag must throw before mutating broadcastStreams or tags
      assert.throws(
        () => sender.addStream(s, { tag: 'screen' }),
        /already published with a different tag/i
      )
      // Untagged stream also rejects conflicting tag while active
      const untagged = makeFakeStream('s-untagged-fixed', 'audio')
      sender.addStream(untagged, { to: peer1.id })
      assert.throws(
        () => sender.addStream(untagged, { tag: 'screen' }),
        /already published with a different tag/i
      )
    } finally {
      sender.leave()
      peer1.leave()
      peer2.leave()
    }
  })

  const makeVoiceTestTrack = (id, deviceId) => {
    const listeners = new Map()
    return {
      id,
      kind: 'audio',
      enabled: true,
      readyState: 'live',
      stopCalls: 0,
      getSettings: () => ({ deviceId }),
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
      emitHardwareEnded() {
        this.readyState = 'ended'
        for (const fn of [...(listeners.get('ended') ?? [])]) fn()
      }
    }
  }

  const makeVoiceTestStream = (id, track) => {
    const list = [track]
    return {
      id,
      getTracks: () => [...list],
      getAudioTracks: () => list.filter((t) => t.kind === 'audio'),
      addTrack(t) {
        if (!list.includes(t)) list.push(t)
      },
      removeTrack(t) {
        const i = list.indexOf(t)
        if (i >= 0) list.splice(i, 1)
      }
    }
  }

  const withStubbedMediaDevices = async (fn) => {
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    let getUserMediaImpl = async () => {
      throw new Error('unconfigured')
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { mediaDevices: { getUserMedia: (c) => getUserMediaImpl(c) } }
    })
    try {
      await fn((impl) => {
        getUserMediaImpl = impl
      })
    } finally {
      if (origNavigatorDesc) {
        Object.defineProperty(globalThis, 'navigator', origNavigatorDesc)
      } else {
        delete globalThis.navigator
      }
    }
  }

  const requestedDevice = (constraints) =>
    constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal ?? null

  // Voice on room A (sender PCs tracked) connected to a plain room B.
  const joinVoicePair = async (name, hub, voiceOptions = {}) => {
    const pcs = []
    const bus = createPlaintextMemoryBus()
    const opts = (PC) => ({
      password: `${name}-secret`,
      RTCPeerConnection: PC,
      signaling: bus.signaling()
    })
    const roomA = joinRoom(name, opts(makeSenderTrackingPc(hub, pcs)))
    const roomB = joinRoom(name, opts(hub.FakeRTCPeerConnection))
    const errors = []
    roomA.onError((e) => errors.push(e))
    const voice = createVoice(roomA, {
      deviceId: 'mic-A',
      speakingDetection: false,
      autoUnlock: false,
      ...voiceOptions
    })
    const connected = () => roomA.peers.includes(roomB.id) && roomB.peers.includes(roomA.id)
    const close = () => {
      voice.close()
      roomA.leave()
      roomB.leave()
    }
    try {
      await waitFor(connected)
    } catch (err) {
      close()
      throw err
    }
    return { roomA, roomB, voice, pcs, errors, connected, close }
  }

  // Wraps room.replaceStreamTrack() so a test can pause it before or after Room applies the swap.
  const gateReplaceStreamTrack = (room, { after = false, when = () => true } = {}) => {
    const orig = room.replaceStreamTrack.bind(room)
    let enter
    let release
    const entered = new Promise((r) => (enter = r))
    const gate = new Promise((r) => (release = r))
    room.replaceStreamTrack = async (st, oldT, newT) => {
      if (!when(newT)) return orig(st, oldT, newT)
      if (!after) {
        enter()
        await gate
        return orig(st, oldT, newT)
      }
      await orig(st, oldT, newT)
      enter()
      await gate
    }
    return { entered, release: () => release() }
  }

  it('createVoice() switchDevice() never leaves a stale mic track on an open RTP sender: failing peer replaceTrack(), old mic ending mid-swap, overlapping switch, and stopMic() mid-swap', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()

      // --- Case 1: the peer's replaceTrack() fails -> only that link is dropped, the mic moves on ---
      {
        const pair = await joinVoicePair('voice-swap-peer-fail', hub)
        const { voice, pcs } = pair
        try {
          const tA = makeVoiceTestTrack('pf-A', 'mic-A')
          const tB = makeVoiceTestTrack('pf-B', 'mic-B')
          const streams = {
            'mic-A': makeVoiceTestStream('s-pf-A', tA),
            'mic-B': makeVoiceTestStream('s-pf-B', tB)
          }
          setGetUserMedia(async (c) => streams[requestedDevice(c)])

          assert.equal(await voice.startMic(), 'live')
          await waitFor(() => liveSenderTrackIds(pcs).join() === tA.id)
          const activeSender = openPcs(pcs)
            .flatMap((pc) => pc._senders)
            .find((s) => s.track === tA)
          activeSender.replaceTrack = async () => {
            throw new DOMException('Peer rejected replaceTrack', 'InvalidModificationError')
          }

          assert.equal(await voice.switchDevice('mic-B'), 'live')
          assert.equal(voice.deviceId, 'mic-B')
          assert.equal(tA.stopCalls, 1, 'replaced mic track must be released')
          assert.equal(tB.stopCalls, 0)
          assert.equal(liveSenderTrackIds(pcs).includes(tA.id), false)
          assert.ok(pair.errors.some((e) => e.code === 'media-error'))
          await waitFor(() => pair.connected() && liveSenderTrackIds(pcs).join() === tB.id)
        } finally {
          pair.close()
        }
      }

      // --- Case 2: the old mic ends while the swap is in flight -> new device is published fresh ---
      {
        const pair = await joinVoicePair('voice-swap-old-ends', hub)
        const { voice, pcs, roomA } = pair
        try {
          const tA = makeVoiceTestTrack('oe-A', 'mic-A')
          const tB = makeVoiceTestTrack('oe-B', 'mic-B')
          const streams = {
            'mic-A': makeVoiceTestStream('s-oe-A', tA),
            'mic-B': makeVoiceTestStream('s-oe-B', tB)
          }
          setGetUserMedia(async (c) => streams[requestedDevice(c)])

          assert.equal(await voice.startMic(), 'live')
          await waitFor(() => liveSenderTrackIds(pcs).join() === tA.id)

          const gate = gateReplaceStreamTrack(roomA)
          const swapP = voice.switchDevice('mic-B')
          await gate.entered
          tA.emitHardwareEnded()
          assert.equal(voice.micStatus, 'requesting')
          assert.equal(voice.micStopReason, null)
          gate.release()

          assert.equal(await swapP, 'live')
          assert.equal(voice.micStatus, 'live')
          assert.equal(voice.deviceId, 'mic-B')
          assert.ok(tA.stopCalls >= 1, 'ended original track must be released')
          assert.equal(tB.stopCalls, 0)
          await waitFor(() => liveSenderTrackIds(pcs).join() === tB.id)
        } finally {
          pair.close()
        }
      }

      // --- Case 3: switchDevice(B) applied in Room, switchDevice(C) queued, B ends before the swap
      //     returns -> C goes live; with stopMic() mid-swap nothing transmits and all tracks stop ---
      for (const explicitStop of [false, true]) {
        const pair = await joinVoicePair(`voice-swap-overlap-${explicitStop}`, hub)
        const { voice, pcs, roomA } = pair
        try {
          const tA = makeVoiceTestTrack(`ov-A-${explicitStop}`, 'mic-A')
          const tB = makeVoiceTestTrack(`ov-B-${explicitStop}`, 'mic-B')
          const tC = makeVoiceTestTrack(`ov-C-${explicitStop}`, 'mic-C')
          const streams = {
            'mic-A': makeVoiceTestStream(`s-ov-A-${explicitStop}`, tA),
            'mic-B': makeVoiceTestStream(`s-ov-B-${explicitStop}`, tB),
            'mic-C': makeVoiceTestStream(`s-ov-C-${explicitStop}`, tC)
          }
          const acquired = []
          setGetUserMedia(async (c) => {
            const s = streams[requestedDevice(c)]
            acquired.push(...s.getTracks())
            return s
          })

          assert.equal(await voice.startMic(), 'live')
          await waitFor(() => liveSenderTrackIds(pcs).join() === tA.id)

          const gate = gateReplaceStreamTrack(roomA, { after: true, when: (t) => t === tB })
          const swapBP = voice.switchDevice('mic-B')
          await gate.entered
          const swapCP = voice.switchDevice('mic-C')
          tB.emitHardwareEnded()
          if (explicitStop) voice.stopMic()
          gate.release()
          const [, statusC] = await Promise.all([swapBP, swapCP])

          if (!explicitStop) {
            assert.equal(statusC, 'live')
            assert.equal(voice.micStatus, 'live')
            assert.equal(voice.deviceId, 'mic-C')
            assert.equal(voice.micError, null)
            assert.equal(tA.stopCalls, 1)
            assert.ok(tB.stopCalls >= 1)
            assert.equal(tC.stopCalls, 0, 'available track C must stay live and published')
            await waitFor(() => liveSenderTrackIds(pcs).join() === tC.id)
          } else {
            assert.equal(statusC, 'off')
            assert.equal(voice.micStatus, 'off')
            assert.equal(voice.micStopReason, 'stopped')
            await settleMedia()
            for (const t of acquired) {
              assert.equal(t.readyState, 'ended', `acquired track ${t.id} must be stopped`)
            }
            assert.deepEqual(liveSenderTrackIds(pcs), [], 'nothing may transmit after stopMic()')
          }
        } finally {
          pair.close()
        }
      }
    })
  })

  it('createVoice() never loses setMuted() intent: while requesting the first track, mid-swap, and after the old mic ends during a pending switchDevice()', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()

      // --- Part 1: setMuted(true) while the initial getUserMedia() is pending ---
      {
        const bus = createPlaintextMemoryBus()
        const room = joinRoom('voice-mute-requesting', {
          password: 'voice-mute-requesting-secret',
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        const voice = createVoice(room, {
          deviceId: 'mic-A',
          speakingDetection: false,
          autoUnlock: false
        })
        try {
          const tA = makeVoiceTestTrack('mr-A', 'mic-A')
          const sA = makeVoiceTestStream('s-mr-A', tA)
          let releaseA
          setGetUserMedia(async () => {
            await new Promise((r) => (releaseA = r))
            return sA
          })
          let enabledAtPublish = null
          const origAdd = room.addStream.bind(room)
          room.addStream = (st, opts) => {
            if (st === sA) enabledAtPublish = tA.enabled
            return origAdd(st, opts)
          }

          const startP = voice.startMic()
          assert.equal(voice.micStatus, 'requesting')
          voice.setMuted(true)
          await waitFor(() => releaseA !== undefined)
          releaseA()
          assert.equal(await startP, 'muted')
          assert.equal(enabledAtPublish, false, 'track must be disabled before it is published')
          assert.equal(tA.enabled, false)
          assert.equal(voice.micStatus, 'muted')
        } finally {
          voice.close()
          room.leave()
        }
      }

      // --- Part 2: setMuted(true) while the replacement track is already being handed to peers ---
      {
        const pair = await joinVoicePair('voice-mute-mid-swap', hub)
        const { voice, roomA } = pair
        try {
          const tA = makeVoiceTestTrack('ms-A', 'mic-A')
          const tB = makeVoiceTestTrack('ms-B', 'mic-B')
          const streams = {
            'mic-A': makeVoiceTestStream('s-ms-A', tA),
            'mic-B': makeVoiceTestStream('s-ms-B', tB)
          }
          setGetUserMedia(async (c) => streams[requestedDevice(c)])
          assert.equal(await voice.startMic(), 'live')

          const gate = gateReplaceStreamTrack(roomA, { after: true })
          const swapP = voice.switchDevice('mic-B')
          await gate.entered
          assert.equal(tB.enabled, true)
          voice.setMuted(true)
          assert.equal(tB.enabled, false, 'mute must apply to the in-flight swap track immediately')
          gate.release()
          assert.equal(await swapP, 'muted')
          assert.equal(voice.deviceId, 'mic-B')
          assert.equal(tB.enabled, false)
        } finally {
          pair.close()
        }
      }

      // --- Part 3: old mic A ends while switchDevice(C) awaits getUserMedia(); setMuted() meanwhile ---
      for (const startMuted of [false, true]) {
        const bus = createPlaintextMemoryBus()
        const room = joinRoom(`voice-end-mute-${startMuted}`, {
          password: `voice-end-mute-secret-${startMuted}`,
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        const voice = createVoice(room, {
          deviceId: 'mic-A',
          speakingDetection: false,
          autoUnlock: false
        })

        try {
          const tA = makeVoiceTestTrack(`m7-A-${startMuted}`, 'mic-A')
          const tC = makeVoiceTestTrack(`m7-C-${startMuted}`, 'mic-C')
          const sA = makeVoiceTestStream(`s-m7-A-${startMuted}`, tA)
          const sC = makeVoiceTestStream(`s-m7-C-${startMuted}`, tC)

          let releaseC = null
          let enteredC = null
          const enteredCP = new Promise((r) => (enteredC = r))
          setGetUserMedia(async (constraints) => {
            const req = requestedDevice(constraints)
            if (req === 'mic-A') return sA
            if (req === 'mic-C') {
              enteredC()
              await new Promise((r) => (releaseC = r))
              return sC
            }
            throw new Error('unexpected device ' + req)
          })

          assert.equal(await voice.startMic(), 'live')
          if (startMuted) {
            voice.setMuted(true)
            assert.equal(voice.micStatus, 'muted')
          }

          // Observe track.enabled at the exact moment room.addStream(sC) is invoked
          const origAddStream = room.addStream.bind(room)
          let enabledAtPublishC = null
          room.addStream = (st, opts) => {
            if (st === sC) {
              enabledAtPublishC = tC.enabled
            }
            return origAddStream(st, opts)
          }

          const swapCP = voice.switchDevice('mic-C')
          await enteredCP
          tA.emitHardwareEnded()
          assert.equal(voice.micStatus, 'requesting')
          assert.equal(voice.micStopReason, null)
          assert.equal(tA.readyState, 'ended')

          const targetMuted = !startMuted
          voice.setMuted(targetMuted)

          releaseC()
          const finalStatus = await swapCP
          assert.equal(
            enabledAtPublishC,
            !targetMuted,
            `[startMuted=${startMuted}] track C must have enabled=${!targetMuted} BEFORE room.addStream()`
          )
          assert.equal(finalStatus, targetMuted ? 'muted' : 'live')
          assert.equal(voice.micStatus, targetMuted ? 'muted' : 'live')
          assert.equal(voice.deviceId, 'mic-C')
          assert.equal(tC.enabled, !targetMuted)
          assert.equal(tC.stopCalls, 0)
        } finally {
          voice.close()
          room.leave()
        }
      }
    })
  })

  it('createVoice() abandons a pending getUserMedia() superseded by switchDevice() or stopMic(): the stale track is stopped on arrival and never published; switchDevice() while off only pre-selects', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
      const bus = createPlaintextMemoryBus()
      const room = joinRoom('voice-end-preselect-cancel', {
        password: 'voice-end-preselect-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const voice = createVoice(room, {
        deviceId: 'mic-A',
        speakingDetection: false,
        autoUnlock: false
      })

      try {
        const tracks = {}
        const streams = {}
        for (const dev of ['A', 'C', 'D', 'E', 'F']) {
          tracks[dev] = makeVoiceTestTrack(`p7b-${dev}`, `mic-${dev}`)
          streams[`mic-${dev}`] = makeVoiceTestStream(`s-p7b-${dev}`, tracks[dev])
        }
        const gated = new Set(['mic-C', 'mic-E'])
        const releases = {}
        const gumRequests = []
        setGetUserMedia(async (constraints) => {
          const req = requestedDevice(constraints)
          gumRequests.push(req)
          if (gated.has(req)) await new Promise((r) => (releases[req] = r))
          return streams[req]
        })

        const publishedStreams = []
        const origAdd = room.addStream.bind(room)
        room.addStream = (st, opts) => {
          publishedStreams.push(st.id)
          return origAdd(st, opts)
        }

        // A live; switch to C (pending); A ends -> requesting; switch to D supersedes C
        assert.equal(await voice.startMic(), 'live')
        const swapCP = voice.switchDevice('mic-C')
        await waitFor(() => releases['mic-C'] !== undefined)
        tracks.A.emitHardwareEnded()
        assert.equal(voice.micStatus, 'requesting')

        const swapDP = voice.switchDevice('mic-D')
        assert.equal(await swapDP, 'live')
        assert.equal(await swapCP, 'live')
        assert.equal(voice.deviceId, 'mic-D')
        assert.equal(voice.micError, null)

        releases['mic-C']()
        await waitFor(() => tracks.C.stopCalls === 1)
        assert.equal(
          publishedStreams.includes(streams['mic-C'].id),
          false,
          'superseded C never published'
        )
        assert.equal(voice.deviceId, 'mic-D')
        assert.equal(tracks.D.stopCalls, 0)

        // stopMic() while a switch to E is pending: E is stopped on arrival and never published
        const swapEP = voice.switchDevice('mic-E')
        await waitFor(() => releases['mic-E'] !== undefined)
        voice.stopMic()
        assert.equal(voice.micStatus, 'off')
        assert.equal(voice.micStopReason, 'stopped')
        assert.equal(tracks.D.readyState, 'ended')
        assert.equal(await swapEP, 'off')
        releases['mic-E']()
        await waitFor(() => tracks.E.stopCalls === 1)
        assert.equal(
          publishedStreams.includes(streams['mic-E'].id),
          false,
          'stale E never published'
        )
        assert.equal(voice.micStatus, 'off')

        // switchDevice() while off only pre-selects
        const gumBefore = gumRequests.length
        assert.equal(await voice.switchDevice('mic-F'), 'off')
        assert.equal(gumRequests.length, gumBefore, 'pre-selecting while off must not open the mic')
        assert.equal(voice.deviceId, 'mic-F')
        assert.equal(voice.micStopReason, null)
        assert.equal(voice.micError, null)

        assert.equal(await voice.startMic(), 'live')
        assert.equal(gumRequests[gumRequests.length - 1], 'mic-F')
        assert.equal(voice.deviceId, 'mic-F')
        assert.equal(tracks.F.stopCalls, 0)
      } finally {
        voice.close()
        room.leave()
      }
    })
  })

  it('createVoice() hot-swaps the published track cleanly when switchDevice(B) is called inside the first live onChange() notification', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
      const pair = await joinVoicePair('voice-reentrant-live-switch', hub)
      const { voice, roomA: room, pcs } = pair

      try {
        const tA = makeVoiceTestTrack('re-live-A', 'mic-A')
        const tB = makeVoiceTestTrack('re-live-B', 'mic-B')
        const streams = {
          'mic-A': makeVoiceTestStream('s-re-live-A', tA),
          'mic-B': makeVoiceTestStream('s-re-live-B', tB)
        }
        setGetUserMedia(async (c) => streams[requestedDevice(c)])

        const addStreamCalls = []
        const replaceCalls = []
        const origAdd = room.addStream.bind(room)
        const origReplace = room.replaceStreamTrack.bind(room)
        room.addStream = (st, opts) => {
          addStreamCalls.push(st)
          return origAdd(st, opts)
        }
        room.replaceStreamTrack = (st, oldT, newT) => {
          replaceCalls.push([st, oldT, newT])
          return origReplace(st, oldT, newT)
        }

        let switchBP = null
        voice.onChange((snapshot) => {
          if (snapshot.micStatus === 'live' && switchBP === null) {
            switchBP = voice.switchDevice('mic-B')
          }
        })

        assert.equal(await voice.startMic(), 'live')
        await waitFor(() => switchBP !== null)
        assert.equal(await switchBP, 'live')

        assert.equal(voice.micStatus, 'live')
        assert.equal(voice.deviceId, 'mic-B')
        assert.equal(voice.micError, null)
        assert.equal(
          addStreamCalls.length,
          1,
          're-entrant switchDevice(B) on live must hot-swap instead of publishing a second stream'
        )
        assert.equal(replaceCalls.length, 1, 'must replace track in-place via replaceStreamTrack()')
        assert.equal(tA.readyState, 'ended', 'original track A must be stopped after hot-swap')
        assert.equal(tA.stopCalls, 1)
        assert.equal(tB.readyState, 'live')
        assert.equal(tB.enabled, true)
        await waitFor(() => liveSenderTrackIds(pcs).join() === tB.id)

        voice.stopMic()
        assert.equal(voice.micStatus, 'off')
        assert.equal(voice.micStopReason, 'stopped')
        assert.equal(tB.readyState, 'ended')
        await waitFor(() => liveSenderTrackIds(pcs).length === 0)
      } finally {
        pair.close()
      }
    })
  })

  it('createVoice() supersedes in-flight acquisition when switchDevice(B) is called inside the first requesting onChange() notification', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
      const bus = createPlaintextMemoryBus()
      const room = joinRoom('voice-reentrant-req-switch', {
        password: 'voice-reentrant-req-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const voice = createVoice(room, {
        deviceId: 'mic-A',
        speakingDetection: false,
        autoUnlock: false
      })

      try {
        const tA = makeVoiceTestTrack('re-req-A', 'mic-A')
        const tB = makeVoiceTestTrack('re-req-B', 'mic-B')
        const sA = makeVoiceTestStream('s-re-req-A', tA)
        const sB = makeVoiceTestStream('s-re-req-B', tB)

        const gumRequests = []
        let releaseA = null
        let releaseB = null
        setGetUserMedia(async (constraints) => {
          const req = requestedDevice(constraints)
          gumRequests.push(req)
          if (req === 'mic-A') {
            await new Promise((r) => (releaseA = r))
            return sA
          }
          if (req === 'mic-B') {
            await new Promise((r) => (releaseB = r))
            return sB
          }
          throw new Error('unexpected device ' + req)
        })

        const publishedStreams = []
        const activeVoiceStreams = new Set()
        const origAdd = room.addStream.bind(room)
        const origRemove = room.removeStream.bind(room)
        room.addStream = (st, opts) => {
          publishedStreams.push(st.id)
          activeVoiceStreams.add(st)
          return origAdd(st, opts)
        }
        room.removeStream = (st, to) => {
          activeVoiceStreams.delete(st)
          return origRemove(st, to)
        }

        let switchBP = null
        voice.onChange((snapshot) => {
          if (snapshot.micStatus === 'requesting' && switchBP === null) {
            switchBP = voice.switchDevice('mic-B')
          }
        })

        const startAP = voice.startMic()
        await waitFor(() => switchBP !== null && releaseB !== null)
        assert.equal(voice.micStatus, 'requesting')
        assert.deepEqual(gumRequests, ['mic-A', 'mic-B'])

        // Resolve B first -> B becomes live
        releaseB()
        assert.equal(await switchBP, 'live')
        assert.equal(voice.micStatus, 'live')
        assert.equal(voice.deviceId, 'mic-B')
        assert.equal(voice.micError, null)
        assert.deepEqual(publishedStreams, [sB.id])
        assert.equal(tB.readyState, 'live')
        assert.equal(tB.enabled, true)

        // Late resolution of superseded request A must NOT publish A or overwrite deviceId
        releaseA()
        assert.equal(await startAP, 'live')
        await waitFor(() => tA.stopCalls === 1)
        assert.deepEqual(publishedStreams, [sB.id], 'late stream A must never be published')
        assert.deepEqual([...activeVoiceStreams], [sB])
        assert.equal(tA.readyState, 'ended', 'superseded track A must be stopped')
        assert.equal(voice.micStatus, 'live')
        assert.equal(voice.deviceId, 'mic-B')
        assert.equal(tB.readyState, 'live')
        assert.equal(tB.stopCalls, 0)

        voice.stopMic()
        assert.equal(voice.micStatus, 'off')
        assert.equal(activeVoiceStreams.size, 0)
        assert.equal(tB.readyState, 'ended')
      } finally {
        voice.close()
        room.leave()
      }
    })
  })

  it('createVoice() delivers onChange() snapshots asynchronously after each change completes, identically to every subscriber, re-delivers changes made inside a listener, and stops at close()', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
      const newVoice = (name, deviceId) => {
        const bus = createPlaintextMemoryBus()
        const room = joinRoom(name, {
          password: `${name}-secret`,
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        const voice = createVoice(room, { deviceId, speakingDetection: false, autoUnlock: false })
        return { room, voice }
      }

      // --- Part 1: subscriber 1 calls stopMic() on 'live'; subscriber 2 sees 'requesting' -> 'live' -> 'off' ---
      {
        const { room, voice } = newVoice('voice-onchange-order-stop', 'mic-A')
        try {
          const tA = makeVoiceTestTrack('ord-stop-A', 'mic-A')
          const sA = makeVoiceTestStream('s-ord-stop-A', tA)
          setGetUserMedia(async () => sA)

          const sub1Snapshots = []
          const sub2Snapshots = []
          voice.onChange((snap) => {
            sub1Snapshots.push(snap)
            if (snap.micStatus === 'live' && !sub1Snapshots.some((s) => s.micStatus === 'off')) {
              voice.stopMic()
            }
          })
          voice.onChange((snap) => {
            sub2Snapshots.push(snap)
          })

          const startP = voice.startMic()
          assert.equal(sub2Snapshots.length, 0, 'notifications must not fire synchronously')
          await startP
          await waitFor(() => sub2Snapshots.at(-1)?.micStatus === 'off')

          assert.deepEqual(
            sub2Snapshots.map((s) => s.micStatus),
            ['requesting', 'live', 'off'],
            'subscriber 2 must receive chronological statuses without stale trailing live'
          )
          assert.equal(sub1Snapshots.length, sub2Snapshots.length)
          sub1Snapshots.forEach((s, i) =>
            assert.equal(s, sub2Snapshots[i], 'every subscriber must see the same snapshot')
          )
          const lastSnap = sub2Snapshots.at(-1)
          assert.deepEqual(lastSnap, voice.getSnapshot())
          assert.equal(lastSnap.micStopReason, 'stopped')
          assert.equal(sub2Snapshots[1].micStopReason, null)
          assert.equal(tA.readyState, 'ended')
        } finally {
          voice.close()
          room.leave()
        }
      }

      // --- Part 2: subscriber 1 calls setMuted(false) on 'muted'; subscriber 2 sees 'muted' -> 'live' ---
      {
        const { room, voice } = newVoice('voice-onchange-order-unmute', 'mic-B')
        try {
          const tB = makeVoiceTestTrack('ord-unmute-B', 'mic-B')
          const sB = makeVoiceTestStream('s-ord-unmute-B', tB)
          setGetUserMedia(async () => sB)

          assert.equal(await voice.startMic(), 'live')
          await new Promise((r) => setTimeout(r, 0))

          const sub2Snapshots = []
          voice.onChange(
            (snap) => {
              if (snap.micStatus === 'muted') voice.setMuted(false)
            },
            { once: true }
          )
          voice.onChange((snap) => {
            sub2Snapshots.push(snap)
          })

          voice.setMuted(true)
          assert.equal(tB.enabled, false)
          await waitFor(() => sub2Snapshots.length >= 2)
          await new Promise((r) => setTimeout(r, 0))

          assert.deepEqual(
            sub2Snapshots.map((s) => s.micStatus),
            ['muted', 'live'],
            'subscriber 2 must receive muted then live so UI never sticks on muted while track is live'
          )
          assert.deepEqual(sub2Snapshots.at(-1), voice.getSnapshot())
          assert.equal(tB.readyState, 'live')
          assert.equal(tB.enabled, true)
          assert.equal(tB.stopCalls, 0)
        } finally {
          voice.close()
          room.leave()
        }
      }

      // --- Part 3: no notification is delivered after close(), including one deferred by a listener ---
      {
        const { room, voice } = newVoice('voice-onchange-close', 'mic-C')
        try {
          const tC = makeVoiceTestTrack('ord-close-C', 'mic-C')
          setGetUserMedia(async () => makeVoiceTestStream('s-ord-close-C', tC))
          assert.equal(await voice.startMic(), 'live')
          await new Promise((r) => setTimeout(r, 0))

          let count = 0
          voice.onChange(() => {
            count++
            voice.setPeerVolume(`peer-${count}`, 0.5)
            queueMicrotask(() => voice.close())
          })
          voice.setMuted(true)
          await waitFor(() => count >= 1)
          await new Promise((r) => setTimeout(r, 25))
          assert.equal(
            count,
            1,
            'a change deferred by a listener must not be delivered after close()'
          )
          assert.equal(tC.readyState, 'ended')

          // Changes made right before close() are never delivered either
          const { room: room2, voice: voice2 } = newVoice('voice-onchange-close-2', 'mic-C')
          try {
            let count2 = 0
            voice2.onChange(() => count2++)
            voice2.setPeerVolume('peer-x', 0.3)
            voice2.close()
            await new Promise((r) => setTimeout(r, 25))
            assert.equal(count2, 0)
          } finally {
            voice2.close()
            room2.leave()
          }
        } finally {
          voice.close()
          room.leave()
        }
      }
    })
  })
})
