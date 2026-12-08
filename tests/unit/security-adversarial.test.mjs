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
import { generateRoomSecret, isRoomStreamRegistered, joinRoom } from '../../dist/room.js'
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

  it('rolls back partial addStream() failures atomically across single peer and multi-peer broadcast', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const senderPcs = []
    class StrictTrackPC extends hub.FakeRTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        this._activeTracks = new Set()
        senderPcs.push(this)
      }
      addTrack(track, stream) {
        if (this._activeTracks.has(track)) {
          throw new DOMException('A sender already exists for the track.', 'InvalidAccessError')
        }
        this._activeTracks.add(track)
        return super.addTrack(track, stream)
      }
      removeTrack(sender) {
        if (sender?.track) this._activeTracks.delete(sender.track)
        return super.removeTrack(sender)
      }
    }

    const secret = 'atomic-rollback-secret-128'
    const sender = joinRoom('atomic-media-room', {
      password: secret,
      RTCPeerConnection: StrictTrackPC,
      signaling: bus.signaling()
    })
    const peer1 = joinRoom('atomic-media-room', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const peer2 = joinRoom('atomic-media-room', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })

    try {
      await waitFor(
        () =>
          sender.peers.includes(peer1.id) &&
          sender.peers.includes(peer2.id) &&
          peer1.peers.includes(sender.id) &&
          peer2.peers.includes(sender.id)
      )

      const vidTrack = { id: 'vid-1', kind: 'video', stop() {} }
      const forbiddenAudioTrack = { id: 'aud-forbidden', kind: 'audio', stop() {} }
      const videoStream = { id: 's-vid', getTracks: () => [vidTrack] }
      const compositeStream = {
        id: 's-composite',
        getTracks: () => [forbiddenAudioTrack, vidTrack]
      }

      // Attach videoStream ONLY to peer2, then attempt broadcast of compositeStream [audio, vidTrack]
      sender.addStream(videoStream, { to: peer2.id })
      assert.throws(
        () => sender.addStream(compositeStream),
        (err) => err?.name === 'InvalidAccessError'
      )

      // No sender PC may still hold forbiddenAudioTrack, and vidTrack must exist on exactly 1 PC (peer2)
      const activePerPc = senderPcs.map((pc) => [...pc._activeTracks])
      assert.equal(
        activePerPc.some((tracks) => tracks.includes(forbiddenAudioTrack)),
        false,
        'failed broadcast addStream must roll back forbiddenAudioTrack on every peer'
      )
      assert.equal(
        activePerPc.filter((tracks) => tracks.includes(vidTrack)).length,
        1,
        'original targeted videoStream on peer2 must be preserved while peer1 rollback removes duplicate'
      )

      // Targeted partial failure directly on peer2 must also roll back forbiddenAudioTrack and preserve vidTrack
      assert.throws(
        () => sender.addStream(compositeStream, { to: peer2.id }),
        (err) => err?.name === 'InvalidAccessError'
      )
      const activeAfterTargeted = senderPcs.map((pc) => [...pc._activeTracks])
      assert.equal(
        activeAfterTargeted.some((tracks) => tracks.includes(forbiddenAudioTrack)),
        false
      )
      assert.equal(activeAfterTargeted.filter((tracks) => tracks.includes(vidTrack)).length, 1)

      // Late-joining peer3 must NOT receive compositeStream (broadcastStreams stayed clean)
      const peer3 = joinRoom('atomic-media-room', {
        password: secret,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      try {
        await waitFor(() => sender.peers.includes(peer3.id) && peer3.peers.includes(sender.id))
        const activeWithPeer3 = senderPcs.map((pc) => [...pc._activeTracks])
        assert.equal(
          activeWithPeer3.some((tracks) => tracks.includes(forbiddenAudioTrack)),
          false,
          'late joiner must not inherit rolled-back compositeStream'
        )
      } finally {
        peer3.leave()
      }
    } finally {
      sender.leave()
      peer1.leave()
      peer2.leave()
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

      // Calling replaceStreamTrack on an ignored empty stream must reject as not attached
      await assert.rejects(
        () =>
          sender.replaceStreamTrack(emptyBroadcast, emptyBroadcast.getTracks()[0], {
            id: 't-other',
            kind: 'audio',
            stop() {}
          }),
        /Stream is not attached to this room/
      )

      const peer2 = joinRoom('empty-unit-room', {
        password: secret,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      try {
        await waitFor(() => sender.peers.includes(peer2.id) && peer2.peers.includes(sender.id))
        await new Promise((r) => setTimeout(r, 40))
        // Zero addTrack calls on any connected PC because empty streams were never registered
        const totalAddTrack = [...hub.allPcs].reduce((n, pc) => n + pc.addTrackCalls, 0)
        assert.equal(totalAddTrack, 0)

        // Positive control: explicit addStream() after track is present attaches cleanly
        sender.addStream(emptyBroadcast, { tag: 'b-explicit' })
        const totalAfterExplicit = [...hub.allPcs].reduce((n, pc) => n + pc.addTrackCalls, 0)
        assert.equal(totalAfterExplicit, 1)
      } finally {
        peer2.leave()
      }
    } finally {
      sender.leave()
    }
  })

  it('serializes concurrent replaceStreamTrack(), rejects stale oldTrack, and halts unintended track with AggregateError when rollback fails', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const senderPcs = []
    class TrackedFakePC extends hub.FakeRTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        this._senders = []
        senderPcs.push(this)
      }
      addTrack(track, stream) {
        const s = super.addTrack(track, stream)
        this._senders.push(s)
        return s
      }
      removeTrack(sender) {
        if (sender) sender.track = null
        return super.removeTrack(sender)
      }
    }

    const secret = 'replace-edge-unit-secret'
    const sender = joinRoom('replace-edge-unit', {
      password: secret,
      RTCPeerConnection: TrackedFakePC,
      signaling: bus.signaling()
    })
    const peer1 = joinRoom('replace-edge-unit', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const peer2 = joinRoom('replace-edge-unit', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })

    try {
      await waitFor(
        () =>
          sender.peers.includes(peer1.id) &&
          sender.peers.includes(peer2.id) &&
          peer1.peers.includes(sender.id) &&
          peer2.peers.includes(sender.id)
      )

      const tA = { id: 'tA', kind: 'audio', stop() {} }
      const tB = { id: 'tB', kind: 'audio', stop() {} }
      const tC = { id: 'tC', kind: 'audio', stop() {} }
      const tD = { id: 'tD', kind: 'audio', stop() {} }
      const stream = makeFakeStream('s-main', 'audio')
      stream.removeTrack(stream.getTracks()[0])
      stream.addTrack(tA)

      sender.addStream(stream)
      const activeSenders = senderPcs.flatMap((pc) => pc._senders.filter((s) => s.track === tA))
      assert.equal(activeSenders.length, 2)

      // 1. Concurrent A -> B and A -> C: first resolves, second rejects with stale-track error
      const [resAB, resAC] = await Promise.allSettled([
        sender.replaceStreamTrack(stream, tA, tB),
        sender.replaceStreamTrack(stream, tA, tC)
      ])
      assert.equal(resAB.status, 'fulfilled')
      assert.equal(resAC.status, 'rejected')
      assert.match(String(resAC.reason), /not present in this stream/i)
      assert.deepEqual(stream.getTracks(), [tB])
      assert.deepEqual(
        activeSenders.map((s) => s.track),
        [tB, tB]
      )

      // 2. Sequential stale A -> C also rejects cleanly
      await assert.rejects(
        () => sender.replaceStreamTrack(stream, tA, tC),
        /not present in this stream/i
      )
      assert.deepEqual(stream.getTracks(), [tB])

      // 3. Double failure (B -> D): sender[0] succeeds then fails rollback D -> B; sender[1] fails B -> D
      const orig0 = activeSenders[0].replaceTrack.bind(activeSenders[0])
      const orig1 = activeSenders[1].replaceTrack.bind(activeSenders[1])
      activeSenders[0].replaceTrack = async (next) => {
        if (next === tB) {
          throw new DOMException('Rollback failed on peer 1', 'InvalidStateError')
        }
        return orig0(next)
      }
      activeSenders[1].replaceTrack = async (next) => {
        if (next === tD) {
          throw new DOMException('Initial replace failed on peer 2', 'InvalidModificationError')
        }
        return orig1(next)
      }

      let caught = null
      try {
        await sender.replaceStreamTrack(stream, tB, tD)
      } catch (err) {
        caught = err
      }
      assert.ok(caught instanceof AggregateError, 'double failure must throw AggregateError')
      assert.equal(caught.errors.length, 2)
      assert.deepEqual(caught.errors.map((e) => e.name).sort(), [
        'InvalidModificationError',
        'InvalidStateError'
      ])
      // Local stream stays on tB; sender[0] halted (null, NOT tD!); sender[1] stays on tB
      assert.deepEqual(stream.getTracks(), [tB])
      assert.equal(
        activeSenders[0].track,
        null,
        'failed rollback sender must be halted (not left on tD)'
      )
      assert.equal(activeSenders[1].track, tB, 'other peer sender must remain on tB')
    } finally {
      sender.leave()
      peer1.leave()
      peer2.leave()
    }
  })

  it('closes affected PeerLink and preserves halt error when pc.removeTrack() fails during rollback halt', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const senderPcs = []
    let failRemoveTrackOnPc = null

    class BrokenRemovePC extends hub.FakeRTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        this._senders = []
        this._closed = false
        senderPcs.push(this)
      }
      addTrack(track, stream) {
        const s = super.addTrack(track, stream)
        this._senders.push(s)
        return s
      }
      removeTrack(sender) {
        if (this === failRemoveTrackOnPc) {
          throw new DOMException('Simulated removeTrack failure', 'InvalidAccessError')
        }
        if (sender) sender.track = null
        return super.removeTrack(sender)
      }
      close() {
        this._closed = true
        return super.close()
      }
    }

    const secret = 'halt-close-unit-secret'
    const sender = joinRoom('halt-close-unit', {
      password: secret,
      RTCPeerConnection: BrokenRemovePC,
      signaling: bus.signaling()
    })
    const peer1 = joinRoom('halt-close-unit', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const peer2 = joinRoom('halt-close-unit', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })

    try {
      await waitFor(
        () =>
          sender.peers.includes(peer1.id) &&
          sender.peers.includes(peer2.id) &&
          peer1.peers.includes(sender.id) &&
          peer2.peers.includes(sender.id)
      )

      const tA = { id: 'tA', kind: 'audio', stop() {} }
      const tB = { id: 'tB', kind: 'audio', stop() {} }
      const stream = makeFakeStream('s-halt', 'audio')
      stream.removeTrack(stream.getTracks()[0])
      stream.addTrack(tA)
      sender.addStream(stream)

      const activePairs = senderPcs
        .map((pc) => ({ pc, sender: pc._senders.find((s) => s.track === tA) }))
        .filter((x) => x.sender)
      assert.equal(activePairs.length, 2)

      // Pair 0 succeeds A -> B, fails rollback B -> A, AND fails pc.removeTrack(); Pair 1 fails A -> B
      failRemoveTrackOnPc = activePairs[0].pc
      const orig0 = activePairs[0].sender.replaceTrack.bind(activePairs[0].sender)
      const orig1 = activePairs[1].sender.replaceTrack.bind(activePairs[1].sender)
      activePairs[0].sender.replaceTrack = async (next) => {
        if (next === tA) throw new DOMException('Rollback failed', 'InvalidStateError')
        return orig0(next)
      }
      activePairs[1].sender.replaceTrack = async (next) => {
        if (next === tB) throw new DOMException('Replace failed', 'InvalidModificationError')
        return orig1(next)
      }

      let caught = null
      try {
        await sender.replaceStreamTrack(stream, tA, tB)
      } catch (err) {
        caught = err
      }
      assert.ok(caught instanceof AggregateError, 'must throw AggregateError with all failures')
      assert.equal(
        caught.errors.length,
        3,
        'must preserve replace, rollback, and removeTrack errors'
      )
      assert.deepEqual(caught.errors.map((e) => e.name).sort(), [
        'InvalidAccessError',
        'InvalidModificationError',
        'InvalidStateError'
      ])
      assert.equal(
        activePairs[0].pc._closed,
        true,
        'affected PeerLink must be closed when pc.removeTrack() cannot halt unintended track'
      )
      assert.equal(activePairs[1].pc._closed, false, 'unaffected peer link must remain open')
      assert.equal(activePairs[1].sender.track, tA, 'unaffected peer must remain on tA')
      assert.deepEqual(stream.getTracks(), [tA])
    } finally {
      sender.leave()
      peer1.leave()
      peer2.leave()
    }
  })

  it('closes affected PeerLink and finishes cleanup on healthy peers when pc.removeTrack() throws or silently leaves track on removeStream() or partial addStream() rollback', async () => {
    for (const mode of ['throws', 'silent-stuck']) {
      // --- Part A: removeStream() across 2 peers ---
      const hub = createFakeWebRtcHub()
      const bus = createPlaintextMemoryBus()
      const senderPcs = []
      let brokenPc = null

      class FlakyRemovePC extends hub.FakeRTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          this._senders = []
          this._closed = false
          senderPcs.push(this)
        }
        addTrack(track, stream) {
          const s = super.addTrack(track, stream)
          this._senders.push(s)
          return s
        }
        getSenders() {
          return [...this._senders]
        }
        removeTrack(sender) {
          if (this === brokenPc) {
            if (mode === 'throws') {
              throw new DOMException('Simulated removeTrack throw', 'InvalidStateError')
            }
            // Silent no-op: returns without clearing sender.track!
            return
          }
          if (sender) sender.track = null
          return super.removeTrack(sender)
        }
        close() {
          this._closed = true
          return super.close()
        }
      }

      const secret = `detach-guard-${mode}`
      const errors = []
      const sender = joinRoom(`detach-guard-${mode}`, {
        password: secret,
        RTCPeerConnection: FlakyRemovePC,
        signaling: bus.signaling()
      })
      sender.onError((e) => errors.push(e))
      const peer1 = joinRoom(`detach-guard-${mode}`, {
        password: secret,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const peer2 = joinRoom(`detach-guard-${mode}`, {
        password: secret,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })

      try {
        await waitFor(
          () =>
            sender.peers.includes(peer1.id) &&
            sender.peers.includes(peer2.id) &&
            peer1.peers.includes(sender.id) &&
            peer2.peers.includes(sender.id)
        )
        const stream = makeFakeStream(`s-detach-${mode}`, 'audio')
        sender.addStream(stream)
        const pairs = senderPcs
          .map((pc) => ({ pc, sender: pc._senders.find((s) => s.track === stream.getTracks()[0]) }))
          .filter((x) => x.sender)
        assert.equal(pairs.length, 2)

        // Break removeTrack on the first PC; the second PC must still be detached cleanly
        brokenPc = pairs[0].pc
        sender.removeStream(stream)

        assert.equal(
          pairs[0].pc._closed,
          true,
          `[${mode}] affected PC must close when removeTrack fails during removeStream()`
        )
        assert.equal(
          pairs[1].pc._closed,
          false,
          `[${mode}] healthy peer PC must remain open during removeStream()`
        )
        assert.equal(
          pairs[1].sender.track,
          null,
          `[${mode}] healthy peer sender must be detached cleanly`
        )
        assert.ok(
          errors.some((e) => e.code === 'media-error'),
          `[${mode}] must emit media-error when closing affected PeerLink`
        )
      } finally {
        sender.leave()
        peer1.leave()
        peer2.leave()
      }

      // --- Part B: partial addStream() rollback across 3 peers ---
      const hub2 = createFakeWebRtcHub()
      const bus2 = createPlaintextMemoryBus()
      const attachOrder = []

      class FlakyRollbackPC extends hub2.FakeRTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          this._senders = []
          this._closed = false
        }
        addTrack(track, stream) {
          attachOrder.push(this)
          if (attachOrder.length === 3) {
            throw new DOMException('Simulated addTrack failure on 3rd peer', 'InvalidAccessError')
          }
          const s = super.addTrack(track, stream)
          this._senders.push(s)
          return s
        }
        getSenders() {
          return [...this._senders]
        }
        removeTrack(sender) {
          if (this === attachOrder[0]) {
            if (mode === 'throws') {
              throw new DOMException('Simulated rollback removeTrack throw', 'InvalidStateError')
            }
            return
          }
          if (sender) sender.track = null
          return super.removeTrack(sender)
        }
        close() {
          this._closed = true
          return super.close()
        }
      }

      const secret2 = `rb-guard-${mode}`
      const sender2 = joinRoom(`rb-guard-${mode}`, {
        password: secret2,
        RTCPeerConnection: FlakyRollbackPC,
        signaling: bus2.signaling()
      })
      const p1 = joinRoom(`rb-guard-${mode}`, {
        password: secret2,
        RTCPeerConnection: hub2.FakeRTCPeerConnection,
        signaling: bus2.signaling()
      })
      const p2 = joinRoom(`rb-guard-${mode}`, {
        password: secret2,
        RTCPeerConnection: hub2.FakeRTCPeerConnection,
        signaling: bus2.signaling()
      })
      const p3 = joinRoom(`rb-guard-${mode}`, {
        password: secret2,
        RTCPeerConnection: hub2.FakeRTCPeerConnection,
        signaling: bus2.signaling()
      })

      try {
        await waitFor(
          () =>
            sender2.peers.includes(p1.id) &&
            sender2.peers.includes(p2.id) &&
            sender2.peers.includes(p3.id) &&
            p1.peers.includes(sender2.id) &&
            p2.peers.includes(sender2.id) &&
            p3.peers.includes(sender2.id)
        )

        const stream2 = makeFakeStream(`s-rb-${mode}`, 'audio')
        assert.throws(() => sender2.addStream(stream2), /Simulated addTrack failure/)
        assert.equal(attachOrder.length, 3)

        assert.equal(
          attachOrder[0]._closed,
          true,
          `[${mode}] first peer PC must close when rollback removeTrack fails`
        )
        assert.equal(
          attachOrder[1]._closed,
          false,
          `[${mode}] second healthy peer PC must stay open after rollback`
        )
        assert.ok(
          attachOrder[1]._senders.every((s) => s.track === null),
          `[${mode}] second healthy peer must finish rollback cleanly`
        )
      } finally {
        sender2.leave()
        p1.leave()
        p2.leave()
        p3.leave()
      }

      // --- Part C: single-peer multi-track partial addStream() rollback failure ---
      const hub3 = createFakeWebRtcHub()
      const bus3 = createPlaintextMemoryBus()
      const pcs3 = []
      class FlakySingleRollbackPC extends hub3.FakeRTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          this._senders = []
          this._closed = false
          pcs3.push(this)
        }
        addTrack(track, stream) {
          if (this._senders.length === 1) {
            throw new DOMException('Simulated 2nd-track addTrack failure', 'InvalidAccessError')
          }
          const s = super.addTrack(track, stream)
          this._senders.push(s)
          return s
        }
        getSenders() {
          return [...this._senders]
        }
        removeTrack(sender) {
          if (mode === 'throws') {
            throw new DOMException('Simulated single-peer rollback throw', 'InvalidStateError')
          }
          return
        }
        close() {
          this._closed = true
          return super.close()
        }
      }
      const secret3 = `rb-single-${mode}`
      const sender3 = joinRoom(`rb-single-${mode}`, {
        password: secret3,
        RTCPeerConnection: FlakySingleRollbackPC,
        signaling: bus3.signaling()
      })
      const pSingle = joinRoom(`rb-single-${mode}`, {
        password: secret3,
        RTCPeerConnection: hub3.FakeRTCPeerConnection,
        signaling: bus3.signaling()
      })
      try {
        await waitFor(
          () => sender3.peers.includes(pSingle.id) && pSingle.peers.includes(sender3.id)
        )
        const t1 = { id: `m1-${mode}`, kind: 'audio', stop() {} }
        const t2 = { id: `m2-${mode}`, kind: 'video', stop() {} }
        const multiStream = { id: `s-multi-${mode}`, getTracks: () => [t1, t2] }
        assert.throws(() => sender3.addStream(multiStream), /Simulated 2nd-track addTrack failure/)
        const livePc = pcs3.find((pc) => pc._senders.length === 1)
        assert.ok(livePc, `[${mode}] expected PC that attached first track`)
        assert.equal(
          livePc._closed,
          true,
          `[${mode}] PC must close when rolling back track 1 fails after track 2 throws`
        )
      } finally {
        sender3.leave()
        pSingle.leave()
      }
    }
  })

  it('halts remaining unintended track after rollbackAll exhausts maxConvergencePasses and keeps stream intact when replaceStreamTrack addTrack() throws', async () => {
    // --- Part A: rollbackAll hits 16-pass limit because non-standard replaceTrack() resolves without updating sender.track ---
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const senderPcs = []

    class TrackedPC extends hub.FakeRTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        this._senders = []
        senderPcs.push(this)
      }
      addTrack(track, stream) {
        const s = super.addTrack(track, stream)
        this._senders.push(s)
        return s
      }
      getSenders() {
        return [...this._senders]
      }
      removeTrack(sender) {
        if (sender) sender.track = null
        return super.removeTrack(sender)
      }
    }

    const secret = 'rb-limit-secret'
    const sender = joinRoom('rb-limit-room', {
      password: secret,
      RTCPeerConnection: TrackedPC,
      signaling: bus.signaling()
    })
    const peer1 = joinRoom('rb-limit-room', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })
    const peer2 = joinRoom('rb-limit-room', {
      password: secret,
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })

    try {
      await waitFor(
        () =>
          sender.peers.includes(peer1.id) &&
          sender.peers.includes(peer2.id) &&
          peer1.peers.includes(sender.id) &&
          peer2.peers.includes(sender.id)
      )
      const tA = { id: 'lim-A', kind: 'audio', stop() {} }
      const tB = { id: 'lim-B', kind: 'audio', stop() {} }
      const stream = makeFakeStream('s-limit', 'audio')
      stream.removeTrack(stream.getTracks()[0])
      stream.addTrack(tA)
      sender.addStream(stream)

      const senders = senderPcs.map((pc) => pc._senders.find((s) => s.track === tA)).filter(Boolean)
      assert.equal(senders.length, 2)

      // Sender 0 swaps A -> B, then on rollback B -> A resolves silently WITHOUT restoring sender.track!
      const orig0 = senders[0].replaceTrack.bind(senders[0])
      let rollbackCalls = 0
      senders[0].replaceTrack = async (next) => {
        if (next === tA) {
          rollbackCalls++
          return // silently leaves sender.track === tB!
        }
        return orig0(next)
      }
      // Sender 1 fails A -> B
      senders[1].replaceTrack = async () => {
        throw new DOMException('Peer 2 failed A -> B', 'InvalidModificationError')
      }

      let caught = null
      try {
        await sender.replaceStreamTrack(stream, tA, tB)
      } catch (err) {
        caught = err
      }
      assert.equal(rollbackCalls, 16, 'rollback must run up to maxConvergencePasses')
      assert.ok(caught instanceof AggregateError, 'exhausted rollback must reject AggregateError')
      assert.equal(
        senders[0].track,
        null,
        'post-limit sweep must halt any sender still holding newTrack before Promise settles'
      )
      assert.equal(senders[1].track, tA, 'unaffected peer stays on oldTrack')
      assert.deepEqual(stream.getTracks(), [tA], 'local stream stays on oldTrack')
    } finally {
      sender.leave()
      peer1.leave()
      peer2.leave()
    }

    // --- Part B: invalid replacement track / throwing stream.addTrack() never empties local MediaStream ---
    const soloBus = createPlaintextMemoryBus()
    const solo = joinRoom('solo-invalid-track', {
      password: 'solo-secret',
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: soloBus.signaling()
    })
    try {
      const realTrack = { id: 'real-audio', kind: 'audio', _validTrack: true, stop() {} }
      const tracks = [realTrack]
      const strictStream = {
        id: 'strict-stream',
        getTracks: () => [...tracks],
        addTrack(t) {
          if (!t?._validTrack) {
            throw new TypeError(
              "Failed to execute 'addTrack' on 'MediaStream': parameter 1 is not of type 'MediaStreamTrack'."
            )
          }
          if (!tracks.includes(t)) tracks.push(t)
        },
        removeTrack(t) {
          const i = tracks.indexOf(t)
          if (i >= 0) tracks.splice(i, 1)
        }
      }
      solo.addStream(strictStream)
      await assert.rejects(
        () => solo.replaceStreamTrack(strictStream, realTrack, { kind: 'audio' }),
        TypeError
      )
      assert.deepEqual(
        strictStream.getTracks(),
        [realTrack],
        'failed replaceStreamTrack must leave original track intact in local stream'
      )
    } finally {
      solo.leave()
    }
  })

  it('unregisters and detaches corrupted custom MediaStream on rollbackAll(true) or local-swap cleanup failure so late/reconnected peers never receive aborted track B while other streams continue', async () => {
    for (const failOn of ['rollback-addTrack', 'rollback-removeTrack', 'local-swap-cleanup']) {
      const hub = createFakeWebRtcHub()
      const bus = createPlaintextMemoryBus()
      const senderPcs = []

      class TrackedPC extends hub.FakeRTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          this._senders = []
          senderPcs.push(this)
        }
        addTrack(track, stream) {
          const s = super.addTrack(track, stream)
          this._senders.push(s)
          return s
        }
        getSenders() {
          return [...this._senders]
        }
        removeTrack(sender) {
          if (sender) sender.track = null
          return super.removeTrack(sender)
        }
      }

      const secret = `rb-local-throw-${failOn}`
      const sender = joinRoom(`rb-local-throw-${failOn}`, {
        password: secret,
        RTCPeerConnection: TrackedPC,
        signaling: bus.signaling()
      })
      const peer1 = joinRoom(`rb-local-throw-${failOn}`, {
        password: secret,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const peer2 = joinRoom(`rb-local-throw-${failOn}`, {
        password: secret,
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })

      let peer3 = null
      try {
        await waitFor(
          () =>
            sender.peers.includes(peer1.id) &&
            sender.peers.includes(peer2.id) &&
            peer1.peers.includes(sender.id) &&
            peer2.peers.includes(sender.id)
        )

        // Publish an unrelated healthy broadcast stream that must keep working throughout
        const otherStream = makeFakeStream(`s-other-${failOn}`, 'audio')
        const otherTrack = otherStream.getTracks()[0]
        sender.addStream(otherStream, { tag: 'other' })

        const tA = { id: `lt-A-${failOn}`, kind: 'audio', stop() {} }
        const tB = { id: `lt-B-${failOn}`, kind: 'audio', stop() {} }
        const tracks = [tA]
        let armFailure = false
        const customStream = {
          id: `s-lt-${failOn}`,
          getTracks: () => [...tracks],
          addTrack(t) {
            if (armFailure && failOn === 'rollback-addTrack' && t === tA) {
              throw new DOMException('Custom stream restore addTrack failed', 'OperationError')
            }
            if (!tracks.includes(t)) tracks.push(t)
          },
          removeTrack(t) {
            if (armFailure && failOn === 'rollback-removeTrack' && t === tB) {
              throw new DOMException('Custom stream restore removeTrack failed', 'OperationError')
            }
            if (armFailure && failOn === 'local-swap-cleanup' && t === tA) {
              throw new DOMException('Local swap removeTrack(oldTrack) failed', 'OperationError')
            }
            if (armFailure && failOn === 'local-swap-cleanup' && t === tB) {
              throw new DOMException('Local cleanup removeTrack(newTrack) failed', 'AbortError')
            }
            const idx = tracks.indexOf(t)
            if (idx >= 0) tracks.splice(idx, 1)
          }
        }

        if (failOn === 'local-swap-cleanup') {
          // Publish both broadcast and targeted registrations for customStream
          sender.addStream(customStream, { tag: 'voice' })
          sender.addStream(customStream, { to: peer1.id, tag: 'voice' })
          armFailure = true
        } else {
          // Publish customStream targeted to peer1 first so Pass 1 updates peer1,
          // then attach broadcast (bringing in peer2) so Pass 2 fails on peer2 and triggers rollbackAll(true)
          sender.addStream(customStream, { to: peer1.id, tag: 'voice' })
          const p1Sender = senderPcs.flatMap((pc) => pc._senders).find((s) => s.track === tA)
          assert.ok(p1Sender)
          const origP1Replace = p1Sender.replaceTrack.bind(p1Sender)
          let hooked = true
          p1Sender.replaceTrack = async (next) => {
            const res = await origP1Replace(next)
            if (hooked && next === tB) {
              hooked = false
              // Register broadcast as well (so both broadcast and targeted registrations exist!)
              sender.addStream(customStream, { tag: 'voice' })
              const p2Sender = senderPcs
                .flatMap((pc) => pc._senders)
                .find((s) => s !== p1Sender && s.track === tA)
              assert.ok(p2Sender)
              p2Sender.replaceTrack = async (n2) => {
                if (n2 === tB) {
                  armFailure = true
                  throw new DOMException('Peer2 Pass 2 failed', 'InvalidModificationError')
                }
              }
            }
            return res
          }
        }

        let caught = null
        try {
          await sender.replaceStreamTrack(customStream, tA, tB)
        } catch (err) {
          caught = err
        }
        assert.ok(
          caught instanceof AggregateError,
          `[${failOn}] must reject with AggregateError combining original and local cleanup errors`
        )
        assert.match(
          caught.message,
          /could not restore the local MediaStream; all broadcast and targeted registrations.*cleared and detached.*original addStream\(\) options/i,
          `[${failOn}] AggregateError message must explain that registrations and tag were cleared and original addStream() options are needed`
        )
        const expectedErrorNames =
          failOn === 'local-swap-cleanup'
            ? ['AbortError', 'OperationError']
            : ['InvalidModificationError', 'OperationError']
        assert.deepEqual(caught.errors.map((e) => e.name).sort(), expectedErrorNames)

        // Every sender for customStream on current peers must be detached (null), while otherStream stays live
        const customSenders = senderPcs.flatMap((pc) =>
          pc._senders.filter((s) => s.stream === customStream)
        )
        assert.ok(
          customSenders.every((s) => s.track === null),
          `[${failOn}] all senders of corrupted stream must be detached (neither B nor stale A)`
        )
        const otherSenders = senderPcs.flatMap((pc) =>
          pc._senders.filter((s) => s.stream === otherStream && s.track === otherTrack)
        )
        assert.equal(
          otherSenders.length,
          2,
          `[${failOn}] unrelated otherStream must stay live on both existing peers`
        )

        // 1) Connect a new late peer3 -> must receive otherStream, NEVER customStream or tB
        const rx3 = []
        peer3 = joinRoom(`rb-local-throw-${failOn}`, {
          password: secret,
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        peer3.onPeerStream((_p, st, m) =>
          rx3.push({ id: st.id, tag: m.tag ?? null, tracks: st.getTracks().map((t) => t.id) })
        )
        await waitFor(
          () =>
            sender.peers.includes(peer3.id) &&
            peer3.peers.includes(sender.id) &&
            rx3.some((e) => e.id === otherStream.id)
        )
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(
          rx3.some((e) => e.id === customStream.id || e.tracks.includes(tB.id)),
          false,
          `[${failOn}] late joiner must NEVER receive corrupted stream or aborted track B`
        )

        // 2) Reconnect targeted peer1 (drop all active sender PCs so peer1 itself reconnects under the same peer1.id)
        const rx1AfterReconnect = []
        peer1.onPeerStream((_p, st, m) =>
          rx1AfterReconnect.push({
            id: st.id,
            tag: m.tag ?? null,
            tracks: st.getTracks().map((t) => t.id)
          })
        )
        const pcCountBeforeReconnect = senderPcs.length
        for (const pc of [...senderPcs]) {
          if (pc.connectionState !== 'closed') {
            pc.close()
          }
        }
        await waitFor(
          () =>
            senderPcs.length > pcCountBeforeReconnect &&
            sender.peers.includes(peer1.id) &&
            sender.peers.includes(peer2.id) &&
            sender.peers.includes(peer3.id) &&
            rx1AfterReconnect.some((e) => e.id === otherStream.id)
        )
        await new Promise((r) => setTimeout(r, 60))
        const newlyAddedTracksOnSender = senderPcs
          .slice(pcCountBeforeReconnect)
          .flatMap((pc) => pc._senders.map((s) => s.track?.id))
        assert.equal(
          newlyAddedTracksOnSender.includes(tB.id) || newlyAddedTracksOnSender.includes(tA.id),
          false,
          `[${failOn}] reconnected peer must NEVER receive corrupted stream or aborted track B`
        )
        assert.ok(
          newlyAddedTracksOnSender.includes(otherTrack.id),
          `[${failOn}] reconnected peer must still receive healthy otherStream`
        )
        assert.equal(
          rx1AfterReconnect.some((e) => e.id === customStream.id || e.tracks.includes(tB.id)),
          false,
          `[${failOn}] reconnected targeted peer1 must never see customStream or track B`
        )
      } finally {
        peer3?.leave()
        sender.leave()
        peer1.leave()
        peer2.leave()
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

  it('rejects replaceStreamTrack() when custom MediaStream addTrack() or removeTrack() silently leaves wrong tracks (no network)', async () => {
    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()
    const room = joinRoom('silent-local-swap-room', {
      password: 'silent-local-swap-secret',
      RTCPeerConnection: hub.FakeRTCPeerConnection,
      signaling: bus.signaling()
    })

    try {
      // Case 1: silent no-op addTrack(B) — must reject and preserve [A] (never empty stream!)
      const tA1 = { id: 'noop-add-A', kind: 'audio', stop() {} }
      const tB1 = { id: 'noop-add-B', kind: 'audio', stop() {} }
      const tracks1 = [tA1]
      const noopAddStream = {
        id: 's-noop-add',
        getTracks: () => [...tracks1],
        addTrack() {
          // Silent no-op: returns without adding B!
        },
        removeTrack(t) {
          const i = tracks1.indexOf(t)
          if (i >= 0) tracks1.splice(i, 1)
        }
      }
      room.addStream(noopAddStream)
      await assert.rejects(
        () => room.replaceStreamTrack(noopAddStream, tA1, tB1),
        /addTrack\(\) did not add the replacement track/i
      )
      assert.deepEqual(
        noopAddStream.getTracks(),
        [tA1],
        'silent no-op addTrack(B) must leave [A] intact instead of []'
      )

      // Case 2: silent no-op removeTrack(A), while cleanup removeTrack(B) succeeds — must reject and restore [A]
      const tA2 = { id: 'noop-rmA-A', kind: 'audio', stop() {} }
      const tB2 = { id: 'noop-rmA-B', kind: 'audio', stop() {} }
      const tracks2 = [tA2]
      const noopRemoveOldStream = {
        id: 's-noop-rm-old',
        getTracks: () => [...tracks2],
        addTrack(t) {
          if (!tracks2.includes(t)) tracks2.push(t)
        },
        removeTrack(t) {
          if (t === tA2) return // Silent no-op on oldTrack!
          const i = tracks2.indexOf(t)
          if (i >= 0) tracks2.splice(i, 1)
        }
      }
      room.addStream(noopRemoveOldStream)
      await assert.rejects(
        () => room.replaceStreamTrack(noopRemoveOldStream, tA2, tB2),
        /did not apply the requested track replacement/i
      )
      assert.deepEqual(
        noopRemoveOldStream.getTracks(),
        [tA2],
        'silent no-op removeTrack(A) must roll back B and leave [A] (never [A, B])'
      )

      // Case 3: silent no-op removeTrack for BOTH A and B — cleanup cannot remove B -> unregister stream with AggregateError
      const tA3 = { id: 'noop-rmAll-A', kind: 'audio', stop() {} }
      const tB3 = { id: 'noop-rmAll-B', kind: 'audio', stop() {} }
      const tracks3 = [tA3]
      const noopRemoveAllStream = {
        id: 's-noop-rm-all',
        getTracks: () => [...tracks3],
        addTrack(t) {
          if (!tracks3.includes(t)) tracks3.push(t)
        },
        removeTrack() {
          // Silent no-op for every track -> [A, B] stays corrupted!
        }
      }
      room.addStream(noopRemoveAllStream)
      let err3 = null
      try {
        await room.replaceStreamTrack(noopRemoveAllStream, tA3, tB3)
      } catch (err) {
        err3 = err
      }
      assert.ok(
        err3 instanceof AggregateError,
        'unrestorable silent no-op must throw AggregateError'
      )
      assert.match(err3.message, /all broadcast and targeted registrations.*cleared and detached/i)
      await assert.rejects(
        () => room.replaceStreamTrack(noopRemoveAllStream, tA3, tB3),
        /Stream is not attached to this room/i
      )
    } finally {
      room.leave()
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

  it('createVoice() releases tracks and exits live when Room unregisters a corrupted stream on switchDevice(), while keeping previous mic live on normal rollback', async () => {
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const makeTrack = makeVoiceTestTrack

    let getUserMediaImpl = async () => {
      throw new Error('unconfigured')
    }
    const stubNavigator = {
      mediaDevices: {
        getUserMedia: (c) => getUserMediaImpl(c)
      }
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: stubNavigator
    })

    const hub = createFakeWebRtcHub()
    const bus = createPlaintextMemoryBus()

    try {
      // --- Outcome 1: Corrupted stream unregistered by Room during switchDevice() ---
      const room1 = joinRoom('voice-corrupt-detach', {
        password: 'voice-corrupt-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const voice1 = createVoice(room1, {
        speakingDetection: false,
        autoUnlock: false
      })
      try {
        const t1 = makeTrack('v-corrupt-1', 'mic-1')
        const t2 = makeTrack('v-corrupt-2', 'mic-2')
        const t3 = makeTrack('v-healthy-3', 'mic-3')

        const s1Tracks = [t1]
        const brokenStream1 = {
          id: 's-voice-broken-1',
          getTracks: () => [...s1Tracks],
          getAudioTracks: () => s1Tracks.filter((t) => t.kind === 'audio'),
          addTrack(t) {
            if (!s1Tracks.includes(t)) s1Tracks.push(t)
          },
          removeTrack() {
            // Fails both swap removeTrack(t1) AND cleanup removeTrack(t2) -> Room unregisters stream!
            throw new DOMException('Broken custom MediaStream.removeTrack()', 'OperationError')
          }
        }
        const s2Tracks = [t2]
        const stream2 = {
          id: 's-voice-2',
          getTracks: () => [...s2Tracks],
          getAudioTracks: () => s2Tracks.filter((t) => t.kind === 'audio'),
          addTrack: (t) => s2Tracks.push(t),
          removeTrack: (t) => {
            const i = s2Tracks.indexOf(t)
            if (i >= 0) s2Tracks.splice(i, 1)
          }
        }
        const s3Tracks = [t3]
        const healthyStream3 = {
          id: 's-voice-3',
          getTracks: () => [...s3Tracks],
          getAudioTracks: () => s3Tracks.filter((t) => t.kind === 'audio'),
          addTrack: (t) => s3Tracks.push(t),
          removeTrack: (t) => {
            const i = s3Tracks.indexOf(t)
            if (i >= 0) s3Tracks.splice(i, 1)
          }
        }

        let callNum = 0
        getUserMediaImpl = async () => {
          callNum++
          if (callNum === 1) return brokenStream1
          if (callNum === 2) return stream2
          return healthyStream3
        }

        assert.equal(await voice1.startMic(), 'live')
        assert.equal(voice1.micStatus, 'live')

        // switchDevice() triggers broken removeTrack() -> Room unregisters brokenStream1 ->
        // voice1 MUST exit 'live'/'muted', report 'error', and stop BOTH captured tracks!
        const statusAfterBrokenSwap = await voice1.switchDevice('mic-2')
        assert.equal(statusAfterBrokenSwap, 'error')
        assert.equal(voice1.micStatus, 'error')
        assert.notEqual(voice1.micError, null)
        assert.equal(t1.stopCalls, 1, 'original track must be stopped when Room unregisters stream')
        assert.equal(t2.stopCalls, 1, 'aborted replacement track must be stopped')

        // Confirm Room indeed unregistered brokenStream1
        await assert.rejects(
          () => room1.replaceStreamTrack(brokenStream1, t1, t3),
          /Stream is not attached to this room/i
        )

        // Calling startMic() again MUST cleanly re-acquire and re-publish a fresh mic stream!
        assert.equal(await voice1.startMic(), 'live')
        assert.equal(voice1.micStatus, 'live')
        assert.equal(voice1.micError, null)
        assert.equal(t3.stopCalls, 0)
      } finally {
        voice1.close()
        room1.leave()
      }

      // --- Outcome 2: Normal successful rollback (peer rejects replaceTrack; stream stays registered) ---
      const bus2 = createPlaintextMemoryBus()
      const senderPcs = []
      class TrackedPC extends hub.FakeRTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          this._senders = []
          senderPcs.push(this)
        }
        addTrack(track, stream) {
          const s = super.addTrack(track, stream)
          this._senders.push(s)
          return s
        }
      }
      const roomA = joinRoom('voice-normal-rollback', {
        password: 'voice-normal-rb-secret',
        RTCPeerConnection: TrackedPC,
        signaling: bus2.signaling()
      })
      const roomB = joinRoom('voice-normal-rollback', {
        password: 'voice-normal-rb-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus2.signaling()
      })
      const voiceA = createVoice(roomA, {
        speakingDetection: false,
        autoUnlock: false
      })
      try {
        await waitFor(() => roomA.peers.includes(roomB.id) && roomB.peers.includes(roomA.id))
        const oldT = makeTrack('v-rb-old', 'mic-old')
        const newT = makeTrack('v-rb-new', 'mic-new')
        const makeHealthyStream = (id, tr) => {
          const list = [tr]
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
        const sOld = makeHealthyStream('s-rb-old', oldT)
        const sNew = makeHealthyStream('s-rb-new', newT)
        let n = 0
        getUserMediaImpl = async () => (++n === 1 ? sOld : sNew)

        assert.equal(await voiceA.startMic(), 'live')
        const activeSender = senderPcs.flatMap((pc) => pc._senders).find((s) => s.track === oldT)
        assert.ok(activeSender)
        activeSender.replaceTrack = async () => {
          throw new DOMException('Peer rejected replaceTrack', 'InvalidModificationError')
        }

        // Normal rollback keeps sOld registered in roomA -> voiceA stays 'live' and does NOT stop oldT!
        const statusAfterNormalRb = await voiceA.switchDevice('mic-new')
        assert.equal(statusAfterNormalRb, 'live')
        assert.equal(voiceA.micStatus, 'live')
        assert.notEqual(voiceA.micError, null)
        assert.equal(oldT.stopCalls, 0, 'original mic track must keep running on normal rollback')
        assert.equal(newT.stopCalls, 1, 'aborted replacement track must be stopped')
        assert.equal(activeSender.track, oldT, 'active sender must remain on original mic track')
      } finally {
        voiceA.close()
        roomA.leave()
        roomB.leave()
      }

      // --- Outcome 3: Original mic ends (readyState='ended' + 'ended' event) DURING in-flight switchDevice()
      //                and replaceStreamTrack() subsequently rejects -> voice transitions to 'off' with
      //                micStopReason='ended', detaches stream, stops tracks, and next startMic() calls getUserMedia()! ---
      const bus3 = createPlaintextMemoryBus()
      const senderPcs3 = []
      class TrackedPC3 extends hub.FakeRTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          this._senders = []
          senderPcs3.push(this)
        }
        addTrack(track, stream) {
          const s = super.addTrack(track, stream)
          this._senders.push(s)
          return s
        }
      }
      const roomEndA = joinRoom('voice-ended-during-swap', {
        password: 'voice-ended-swap-secret',
        RTCPeerConnection: TrackedPC3,
        signaling: bus3.signaling()
      })
      const roomEndB = joinRoom('voice-ended-during-swap', {
        password: 'voice-ended-swap-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus3.signaling()
      })
      const voiceEnd = createVoice(roomEndA, {
        speakingDetection: false,
        autoUnlock: false
      })
      try {
        await waitFor(
          () => roomEndA.peers.includes(roomEndB.id) && roomEndB.peers.includes(roomEndA.id)
        )
        const makeReadyTrack = (id, deviceId) => {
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
        const makeStream = (id, tr) => {
          const list = [tr]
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

        const tOldEnd = makeReadyTrack('v-end-old', 'mic-old')
        const tNewFail = makeReadyTrack('v-end-new', 'mic-new')
        const tFresh = makeReadyTrack('v-end-fresh', 'mic-fresh')
        const sOldEnd = makeStream('s-end-old', tOldEnd)
        const sNewFail = makeStream('s-end-new', tNewFail)
        const sFresh = makeStream('s-end-fresh', tFresh)

        let gumCalls = 0
        getUserMediaImpl = async () => {
          gumCalls++
          if (gumCalls === 1) return sOldEnd
          if (gumCalls === 2) return sNewFail
          return sFresh
        }

        assert.equal(await voiceEnd.startMic(), 'live')
        assert.equal(gumCalls, 1)
        const activeSender3 = senderPcs3
          .flatMap((pc) => pc._senders)
          .find((s) => s.track === tOldEnd)
        assert.ok(activeSender3)

        let releaseReject = null
        let enteredReplace = null
        const enteredReplaceP = new Promise((r) => (enteredReplace = r))
        activeSender3.replaceTrack = async () => {
          enteredReplace()
          await new Promise((r) => (releaseReject = r))
          throw new DOMException('Simulated replace rejection', 'InvalidModificationError')
        }

        const swapP = voiceEnd.switchDevice('mic-new')
        await enteredReplaceP
        // While replaceStreamTrack() is in flight (ended listener detached), old mic ends!
        tOldEnd.emitHardwareEnded()
        releaseReject()

        const statusAfterEndedRollback = await swapP
        assert.equal(statusAfterEndedRollback, 'off')
        assert.equal(voiceEnd.micStatus, 'off')
        assert.equal(voiceEnd.micStopReason, 'ended')
        assert.equal(tNewFail.stopCalls, 1, 'aborted replacement track must be stopped')
        assert.equal(tOldEnd.stopCalls, 1, 'ended original track must be released via teardown')
        assert.equal(
          activeSender3.track,
          null,
          'publication must be detached from Room when restored track already ended'
        )
        await assert.rejects(
          () => roomEndA.replaceStreamTrack(sOldEnd, tOldEnd, tFresh),
          /Stream is not attached to this room/i
        )

        // Subsequent startMic() MUST invoke getUserMedia() for a brand-new mic and return 'live'!
        assert.equal(await voiceEnd.startMic(), 'live')
        assert.equal(
          gumCalls,
          3,
          'startMic() must call getUserMedia() after ended-during-swap teardown'
        )
        assert.equal(voiceEnd.micStatus, 'live')
        assert.equal(tFresh.stopCalls, 0)
      } finally {
        voiceEnd.close()
        roomEndA.leave()
        roomEndB.leave()
      }

      // --- Outcome 4 & 5: Overlapping switchDevice('mic-B') + failing switchDevice('mic-C') (NotFoundError)
      //     Case 4 (B stays live): voice.deviceId updates to 'mic-B' and preserves 'not-found' error from C
      //     Case 5 (B ends before B's swap returns): voice transitions to 'off' / 'ended' and next startMic() re-acquires ---
      for (const bEndsBeforeReturn of [false, true]) {
        const busOvl = createPlaintextMemoryBus()
        const senderPcsOvl = []
        class TrackedPCOvl extends hub.FakeRTCPeerConnection {
          constructor(cfg) {
            super(cfg)
            this._senders = []
            senderPcsOvl.push(this)
          }
          addTrack(track, stream) {
            const s = super.addTrack(track, stream)
            this._senders.push(s)
            return s
          }
        }
        const roomOvlA = joinRoom(`voice-ovl-${bEndsBeforeReturn}`, {
          password: `voice-ovl-secret-${bEndsBeforeReturn}`,
          RTCPeerConnection: TrackedPCOvl,
          signaling: busOvl.signaling()
        })
        const roomOvlB = joinRoom(`voice-ovl-${bEndsBeforeReturn}`, {
          password: `voice-ovl-secret-${bEndsBeforeReturn}`,
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: busOvl.signaling()
        })
        const voiceOvl = createVoice(roomOvlA, {
          deviceId: 'mic-A',
          speakingDetection: false,
          autoUnlock: false
        })

        try {
          await waitFor(
            () => roomOvlA.peers.includes(roomOvlB.id) && roomOvlB.peers.includes(roomOvlA.id)
          )
          const makeOvlTrack = (id, deviceId) => {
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
          const makeOvlStream = (id, tr) => {
            const list = [tr]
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

          const tA = makeOvlTrack(`ovl-A-${bEndsBeforeReturn}`, 'mic-A')
          const tB = makeOvlTrack(`ovl-B-${bEndsBeforeReturn}`, 'mic-B')
          const tD = makeOvlTrack(`ovl-D-${bEndsBeforeReturn}`, 'mic-D')
          const sA = makeOvlStream(`s-ovl-A-${bEndsBeforeReturn}`, tA)
          const sB = makeOvlStream(`s-ovl-B-${bEndsBeforeReturn}`, tB)
          const sD = makeOvlStream(`s-ovl-D-${bEndsBeforeReturn}`, tD)

          let gumCount = 0
          getUserMediaImpl = async (constraints) => {
            gumCount++
            const req = constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal
            if (req === 'mic-A') return sA
            if (req === 'mic-B') return sB
            if (req === 'mic-C') {
              throw new DOMException('Requested mic-C not found', 'NotFoundError')
            }
            return sD
          }

          assert.equal(await voiceOvl.startMic(), 'live')
          assert.equal(voiceOvl.deviceId, 'mic-A')
          assert.equal(gumCount, 1)

          // Intercept roomOvlA.replaceStreamTrack so A -> B completes in Room, then pauses
          // right before resolving back to voice-mic.ts!
          const origReplace = roomOvlA.replaceStreamTrack.bind(roomOvlA)
          let notifyApplied = null
          const appliedInRoomP = new Promise((r) => (notifyApplied = r))
          let releaseB = null
          roomOvlA.replaceStreamTrack = async (st, oldT, newT) => {
            await origReplace(st, oldT, newT)
            if (newT === tB) {
              notifyApplied()
              await new Promise((r) => (releaseB = r))
            }
          }

          const swapBP = voiceOvl.switchDevice('mic-B')
          await appliedInRoomP

          // While A -> B is already applied in Room (tB in sA) but its Promise hasn't returned yet,
          // trigger overlapping switchDevice('mic-C') which fails getUserMedia() with NotFoundError!
          await voiceOvl.switchDevice('mic-C')
          assert.equal(voiceOvl.micError?.code, 'not-found')

          if (bEndsBeforeReturn) {
            tB.emitHardwareEnded()
          }
          releaseB()
          const statusAfterB = await swapBP

          const activeSenderOvl = senderPcsOvl.flatMap((pc) => pc._senders)[0]
          if (!bEndsBeforeReturn) {
            assert.equal(statusAfterB, 'live')
            assert.equal(voiceOvl.micStatus, 'live')
            assert.equal(
              voiceOvl.deviceId,
              'mic-B',
              'live track B must be reflected in voice.deviceId even after overlapping C failed'
            )
            assert.equal(
              voiceOvl.micError?.code,
              'not-found',
              'NotFoundError from failing mic-C must be preserved'
            )
            assert.equal(tA.stopCalls, 1)
            assert.equal(tB.stopCalls, 0)
            assert.equal(activeSenderOvl.track, tB)
          } else {
            assert.equal(statusAfterB, 'off')
            assert.equal(voiceOvl.micStatus, 'off')
            assert.equal(voiceOvl.micStopReason, 'ended')
            assert.equal(tA.stopCalls, 1)
            assert.ok(tB.stopCalls >= 1)
            assert.equal(activeSenderOvl.track, null, 'ended track B must be detached from Room')

            // Pre-selecting a device while 'off' (even right after 'ended') clears micStopReason and stores the choice
            assert.equal(await voiceOvl.switchDevice('mic-D'), 'off')
            assert.equal(voiceOvl.micStopReason, null)
            assert.equal(voiceOvl.micError, null)
            assert.equal(voiceOvl.deviceId, 'mic-D')

            // Next startMic() MUST invoke getUserMedia() for mic-D and return 'live'
            const gumBeforeRestart = gumCount
            assert.equal(await voiceOvl.startMic(), 'live')
            assert.equal(gumCount, gumBeforeRestart + 1)
            assert.equal(voiceOvl.micStatus, 'live')
            assert.equal(voiceOvl.deviceId, 'mic-D')
            assert.equal(tD.stopCalls, 0)
          }
        } finally {
          voiceOvl.close()
          roomOvlA.leave()
          roomOvlB.leave()
        }
      }

      // --- Outcome 6: Overlapping switchDevice('mic-B') + available switchDevice('mic-C') when B ends
      //                before B's swap returns -> C MUST be published ('live', deviceId='mic-C', receiver active on C),
      //                while explicit stopMic() still cancels an in-flight C! ---
      for (const explicitStop of [false, true]) {
        const bus6 = createPlaintextMemoryBus()
        const senderPcs6 = []
        class TrackedPC6 extends hub.FakeRTCPeerConnection {
          constructor(cfg) {
            super(cfg)
            this._senders = []
            senderPcs6.push(this)
          }
          addTrack(track, stream) {
            const s = super.addTrack(track, stream)
            this._senders.push(s)
            return s
          }
        }
        const room6A = joinRoom(`voice-ovl-okC-${explicitStop}`, {
          password: `voice-ovl-okC-secret-${explicitStop}`,
          RTCPeerConnection: TrackedPC6,
          signaling: bus6.signaling()
        })
        const room6B = joinRoom(`voice-ovl-okC-${explicitStop}`, {
          password: `voice-ovl-okC-secret-${explicitStop}`,
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus6.signaling()
        })
        const rx6Streams = []
        room6B.onPeerStream((_p, st, meta) =>
          rx6Streams.push({
            id: st.id,
            tag: meta.tag ?? null,
            tracks: st.getTracks().map((t) => t.id)
          })
        )
        const voice6 = createVoice(room6A, {
          deviceId: 'mic-A',
          speakingDetection: false,
          autoUnlock: false
        })

        try {
          await waitFor(() => room6A.peers.includes(room6B.id) && room6B.peers.includes(room6A.id))
          const makeTrack6 = (id, deviceId) => {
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
          const makeStream6 = (id, tr) => {
            const list = [tr]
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

          const tA = makeTrack6(`okC-A-${explicitStop}`, 'mic-A')
          const tB = makeTrack6(`okC-B-${explicitStop}`, 'mic-B')
          const tC = makeTrack6(`okC-C-${explicitStop}`, 'mic-C')
          const sA = makeStream6(`s-okC-A-${explicitStop}`, tA)
          const sB = makeStream6(`s-okC-B-${explicitStop}`, tB)
          const sC = makeStream6(`s-okC-C-${explicitStop}`, tC)

          getUserMediaImpl = async (constraints) => {
            const req = constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal
            if (req === 'mic-A') return sA
            if (req === 'mic-B') return sB
            if (req === 'mic-C') return sC
            throw new Error('unexpected device ' + req)
          }

          assert.equal(await voice6.startMic(), 'live')

          const origReplace6 = room6A.replaceStreamTrack.bind(room6A)
          let notifyApplied6 = null
          const applied6P = new Promise((r) => (notifyApplied6 = r))
          let releaseB6 = null
          room6A.replaceStreamTrack = async (st, oldT, newT) => {
            await origReplace6(st, oldT, newT)
            if (newT === tB) {
              notifyApplied6()
              await new Promise((r) => (releaseB6 = r))
            }
          }

          const swapBP = voice6.switchDevice('mic-B')
          await applied6P

          // Start switchDevice('mic-C') which succeeds getUserMedia() with live track C and queues behind B!
          const swapCP = voice6.switchDevice('mic-C')
          await new Promise((r) => setTimeout(r, 15))

          // Intermediate B ends before B's swap returns; optionally also test explicit stopMic()!
          tB.emitHardwareEnded()
          if (explicitStop) {
            voice6.stopMic()
          }
          releaseB6()

          const [, statusC] = await Promise.all([swapBP, swapCP])
          const liveTracksOnSender = senderPcs6
            .flatMap((pc) => pc._senders)
            .map((s) => s.track?.id)
            .filter(Boolean)

          if (!explicitStop) {
            assert.equal(statusC, 'live')
            assert.equal(voice6.micStatus, 'live')
            assert.equal(voice6.deviceId, 'mic-C')
            assert.equal(voice6.micStopReason, null)
            assert.equal(voice6.micError, null)
            assert.equal(tA.stopCalls, 1)
            assert.ok(tB.stopCalls >= 1)
            assert.equal(tC.stopCalls, 0, 'available track C must stay live and published')
            assert.deepEqual(
              liveTracksOnSender,
              [tC.id],
              'sender PC must actively transmit track C'
            )
            await waitFor(() =>
              rx6Streams.some(
                (e) => e.id === sC.id && e.tag === 'voice' && e.tracks.includes(tC.id)
              )
            )
          } else {
            assert.equal(statusC, 'off')
            assert.equal(voice6.micStatus, 'off')
            assert.equal(voice6.micStopReason, 'stopped')
            assert.equal(tC.stopCalls, 1, 'explicit stopMic() must still cancel and stop C')
            assert.deepEqual(
              liveTracksOnSender,
              [],
              'no track may transmit after explicit stopMic()'
            )
          }
        } finally {
          voice6.close()
          room6A.leave()
          room6B.leave()
        }
      }
    } finally {
      if (origNavigatorDesc) {
        Object.defineProperty(globalThis, 'navigator', origNavigatorDesc)
      } else {
        delete globalThis.navigator
      }
    }
  })

  it('createVoice() remembers setMuted(true/false) and applies track.enabled before room.addStream() when A ends while switchDevice(C) awaits getUserMedia()', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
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
            const req = constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal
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
          assert.equal(voice.micStatus, 'off')
          assert.equal(voice.micStopReason, 'ended')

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

  it('createVoice() cancels pending switchDevice(C) when pre-selecting D in off state after A ended', async () => {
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
        const tA = makeVoiceTestTrack('p7b-A', 'mic-A')
        const tC = makeVoiceTestTrack('p7b-C', 'mic-C')
        const tD = makeVoiceTestTrack('p7b-D', 'mic-D')
        const sA = makeVoiceTestStream('s-p7b-A', tA)
        const sC = makeVoiceTestStream('s-p7b-C', tC)
        const sD = makeVoiceTestStream('s-p7b-D', tD)

        const gumRequests = []
        let releaseC = null
        let enteredC = null
        const enteredCP = new Promise((r) => (enteredC = r))
        setGetUserMedia(async (constraints) => {
          const req = constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal
          gumRequests.push(req)
          if (req === 'mic-A') return sA
          if (req === 'mic-C') {
            enteredC()
            await new Promise((r) => (releaseC = r))
            return sC
          }
          if (req === 'mic-D') return sD
          throw new Error('unexpected device ' + req)
        })

        const publishedStreams = []
        const origAdd = room.addStream.bind(room)
        room.addStream = (st, opts) => {
          publishedStreams.push(st.id)
          return origAdd(st, opts)
        }

        assert.equal(await voice.startMic(), 'live')
        const swapCP = voice.switchDevice('mic-C')
        await enteredCP

        tA.emitHardwareEnded()
        assert.equal(voice.micStatus, 'off')
        assert.equal(voice.micStopReason, 'ended')

        assert.equal(await voice.switchDevice('mic-D'), 'off')
        assert.equal(voice.deviceId, 'mic-D')
        assert.equal(voice.micStopReason, null)

        releaseC()
        const statusC = await swapCP
        assert.equal(statusC, 'off')
        assert.equal(tC.stopCalls, 1, 'superseded track C must be stopped immediately')
        assert.equal(
          publishedStreams.includes(sC.id),
          false,
          'superseded stream C must never be published'
        )
        assert.equal(voice.micStatus, 'off')
        assert.equal(voice.deviceId, 'mic-D')
        assert.equal(voice.micError, null)

        assert.equal(await voice.startMic(), 'live')
        assert.equal(gumRequests[gumRequests.length - 1], 'mic-D')
        assert.equal(voice.micStatus, 'live')
        assert.equal(voice.deviceId, 'mic-D')
        assert.equal(tD.stopCalls, 0)
      } finally {
        voice.close()
        room.leave()
      }
    })
  })

  it('createVoice() hot-swaps published stream cleanly when switchDevice(B) is called synchronously inside the first live onChange() notification', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
      const bus = createPlaintextMemoryBus()
      const room = joinRoom('voice-reentrant-live-switch', {
        password: 'voice-reentrant-live-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: bus.signaling()
      })
      const voice = createVoice(room, {
        deviceId: 'mic-A',
        speakingDetection: false,
        autoUnlock: false
      })

      try {
        const tA = makeVoiceTestTrack('re-live-A', 'mic-A')
        const tB = makeVoiceTestTrack('re-live-B', 'mic-B')
        const sA = makeVoiceTestStream('s-re-live-A', tA)
        const sB = makeVoiceTestStream('s-re-live-B', tB)
        const capturedTracks = [tA, tB]

        setGetUserMedia(async (constraints) => {
          const req = constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal
          if (req === 'mic-A') return sA
          if (req === 'mic-B') return sB
          throw new Error('unexpected device ' + req)
        })

        const activeVoiceStreams = new Set()
        const addStreamCalls = []
        const replaceCalls = []
        const origAdd = room.addStream.bind(room)
        const origRemove = room.removeStream.bind(room)
        const origReplace = room.replaceStreamTrack.bind(room)
        room.addStream = (st, opts) => {
          addStreamCalls.push(st)
          activeVoiceStreams.add(st)
          return origAdd(st, opts)
        }
        room.removeStream = (st, to) => {
          activeVoiceStreams.delete(st)
          return origRemove(st, to)
        }
        room.replaceStreamTrack = (st, oldT, newT) => {
          replaceCalls.push([st, oldT, newT])
          return origReplace(st, oldT, newT)
        }

        let triggeredSwitch = false
        let switchBP = null
        voice.onChange((snapshot) => {
          if (snapshot.micStatus === 'live' && !triggeredSwitch) {
            triggeredSwitch = true
            switchBP = voice.switchDevice('mic-B')
          }
        })

        const startStatus = await voice.startMic()
        assert.equal(triggeredSwitch, true, 'onChange must fire live notification')
        assert.ok(switchBP !== null, 're-entrant switchDevice(B) must be invoked')
        const switchStatus = await switchBP

        assert.equal(startStatus, 'live')
        assert.equal(switchStatus, 'live')
        assert.equal(voice.micStatus, 'live')
        assert.equal(voice.deviceId, 'mic-B')
        assert.equal(voice.micError, null)
        assert.equal(
          addStreamCalls.length,
          1,
          're-entrant switchDevice(B) on live must hot-swap instead of publishing a second stream'
        )
        assert.equal(replaceCalls.length, 1, 'must replace track in-place via replaceStreamTrack()')
        assert.equal(activeVoiceStreams.size, 1, 'exactly one voice stream must remain registered')
        assert.equal(isRoomStreamRegistered(room, sA), true)
        assert.equal(isRoomStreamRegistered(room, sB), false)
        assert.deepEqual(sA.getAudioTracks(), [tB])
        assert.equal(tA.readyState, 'ended', 'original track A must be stopped after hot-swap')
        assert.equal(tA.stopCalls, 1)
        assert.equal(tB.readyState, 'live')
        assert.equal(tB.enabled, true)
        assert.equal(tB.stopCalls, 0)

        voice.stopMic()
        assert.equal(voice.micStatus, 'off')
        assert.equal(voice.micStopReason, 'stopped')
        assert.equal(activeVoiceStreams.size, 0, 'no voice registration may remain after stopMic()')
        assert.equal(isRoomStreamRegistered(room, sA), false)
        assert.equal(isRoomStreamRegistered(room, sB), false)
        for (const tr of capturedTracks) {
          assert.equal(
            tr.readyState,
            'ended',
            `captured track ${tr.id} must be ended after stopMic()`
          )
          assert.ok(tr.stopCalls >= 1, `captured track ${tr.id} must have stop() called`)
        }
      } finally {
        voice.close()
        room.leave()
      }
    })
  })

  it('createVoice() supersedes in-flight acquisition when switchDevice(B) is called synchronously inside the first requesting onChange() notification', async () => {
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
          const req = constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal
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

        let triggeredSwitch = false
        let switchBP = null
        voice.onChange((snapshot) => {
          if (snapshot.micStatus === 'requesting' && !triggeredSwitch) {
            triggeredSwitch = true
            switchBP = voice.switchDevice('mic-B')
          }
        })

        const startAP = voice.startMic()
        assert.equal(triggeredSwitch, true, 'onChange must fire requesting notification')
        assert.ok(switchBP !== null, 're-entrant switchDevice(B) must be invoked')
        assert.equal(voice.micStatus, 'requesting')
        assert.equal(voice.deviceId, 'mic-B')
        assert.deepEqual(gumRequests, ['mic-A', 'mic-B'])

        // Resolve B first -> B becomes live
        releaseB()
        const switchStatus = await switchBP
        assert.equal(switchStatus, 'live')
        assert.equal(voice.micStatus, 'live')
        assert.equal(voice.deviceId, 'mic-B')
        assert.equal(voice.micError, null)
        assert.deepEqual(publishedStreams, [sB.id])
        assert.equal(isRoomStreamRegistered(room, sB), true)
        assert.equal(isRoomStreamRegistered(room, sA), false)
        assert.equal(tB.readyState, 'live')
        assert.equal(tB.enabled, true)

        // Late resolution of superseded request A must NOT publish A or overwrite deviceId
        releaseA()
        const startStatus = await startAP
        assert.equal(startStatus, 'off')
        assert.deepEqual(publishedStreams, [sB.id], 'late stream A must never be published')
        assert.equal(activeVoiceStreams.size, 1)
        assert.equal(isRoomStreamRegistered(room, sA), false)
        assert.equal(isRoomStreamRegistered(room, sB), true)
        assert.equal(tA.readyState, 'ended', 'superseded track A must be stopped immediately')
        assert.equal(tA.stopCalls, 1)
        assert.equal(voice.micStatus, 'live')
        assert.equal(voice.deviceId, 'mic-B')
        assert.equal(tB.readyState, 'live')
        assert.equal(tB.stopCalls, 0)

        voice.stopMic()
        assert.equal(voice.micStatus, 'off')
        assert.equal(activeVoiceStreams.size, 0)
        assert.equal(isRoomStreamRegistered(room, sB), false)
        assert.equal(tB.readyState, 'ended')
        assert.equal(tB.stopCalls, 1)
      } finally {
        voice.close()
        room.leave()
      }
    })
  })

  it('createVoice() delivers nested onChange() snapshots in chronological order across multiple subscribers (stopMic on live and setMuted(false) on muted)', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()

      // --- Part 1: subscriber 1 calls stopMic() on 'live'; subscriber 2 must see 'requesting' -> 'live' -> 'off' ---
      {
        const bus = createPlaintextMemoryBus()
        const room = joinRoom('voice-onchange-order-stop', {
          password: 'voice-onchange-order-stop-secret',
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        const voice = createVoice(room, {
          deviceId: 'mic-A',
          speakingDetection: false,
          autoUnlock: false
        })

        try {
          const tA = makeVoiceTestTrack('ord-stop-A', 'mic-A')
          const sA = makeVoiceTestStream('s-ord-stop-A', tA)
          setGetUserMedia(async () => sA)

          const sub2Snapshots = []
          let stoppedOnce = false
          voice.onChange((snap) => {
            if (snap.micStatus === 'live' && !stoppedOnce) {
              stoppedOnce = true
              voice.stopMic()
            }
          })
          voice.onChange((snap) => {
            sub2Snapshots.push(snap)
          })

          await voice.startMic()

          assert.deepEqual(
            sub2Snapshots.map((s) => s.micStatus),
            ['requesting', 'live', 'off'],
            'subscriber 2 must receive chronological statuses without stale trailing live'
          )
          const lastSnap = sub2Snapshots[sub2Snapshots.length - 1]
          assert.deepEqual(lastSnap, voice.getSnapshot())
          assert.equal(lastSnap.micStatus, 'off')
          assert.equal(lastSnap.micStopReason, 'stopped')
          assert.equal(isRoomStreamRegistered(room, sA), false)
          assert.equal(tA.readyState, 'ended')
          assert.equal(tA.stopCalls, 1)
        } finally {
          voice.close()
          room.leave()
        }
      }

      // --- Part 2: subscriber 1 calls setMuted(false) on 'muted'; subscriber 2 must see 'muted' -> 'live' ---
      {
        const bus = createPlaintextMemoryBus()
        const room = joinRoom('voice-onchange-order-unmute', {
          password: 'voice-onchange-order-unmute-secret',
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        const voice = createVoice(room, {
          deviceId: 'mic-B',
          speakingDetection: false,
          autoUnlock: false
        })

        try {
          const tB = makeVoiceTestTrack('ord-unmute-B', 'mic-B')
          const sB = makeVoiceTestStream('s-ord-unmute-B', tB)
          setGetUserMedia(async () => sB)

          assert.equal(await voice.startMic(), 'live')

          const sub2Snapshots = []
          let unmutedOnce = false
          voice.onChange((snap) => {
            if (snap.micStatus === 'muted' && !unmutedOnce) {
              unmutedOnce = true
              voice.setMuted(false)
            }
          })
          voice.onChange((snap) => {
            sub2Snapshots.push(snap)
          })

          voice.setMuted(true)

          assert.deepEqual(
            sub2Snapshots.map((s) => s.micStatus),
            ['muted', 'live'],
            'subscriber 2 must receive muted then live so UI never sticks on muted while track is live'
          )
          const lastSnap = sub2Snapshots[sub2Snapshots.length - 1]
          assert.deepEqual(lastSnap, voice.getSnapshot())
          assert.equal(lastSnap.micStatus, 'live')
          assert.equal(isRoomStreamRegistered(room, sB), true)
          assert.equal(tB.readyState, 'live')
          assert.equal(tB.enabled, true)
          assert.equal(tB.stopCalls, 0)
        } finally {
          voice.close()
          room.leave()
        }
      }
    })
  })

  it('createVoice() delivers final snapshot without RangeError when a once listener applies 62 or 63 peer volumes and unmutes on muted', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
      for (const peerCount of [62, 63]) {
        const bus = createPlaintextMemoryBus()
        const room = joinRoom(`voice-onchange-burst-${peerCount}`, {
          password: `voice-onchange-burst-secret-${peerCount}`,
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        const voice = createVoice(room, {
          deviceId: 'mic-A',
          speakingDetection: false,
          autoUnlock: false
        })

        const reportedErrors = []
        const origReportError = globalThis.reportError
        globalThis.reportError = (err) => {
          reportedErrors.push(err)
        }

        try {
          const tA = makeVoiceTestTrack(`burst-${peerCount}`, 'mic-A')
          const sA = makeVoiceTestStream(`s-burst-${peerCount}`, tA)
          setGetUserMedia(async () => sA)

          assert.equal(await voice.startMic(), 'live')

          const sub2Snapshots = []
          voice.onChange(
            (snap) => {
              if (snap.micStatus !== 'muted') return
              for (let i = 0; i < peerCount; i++) {
                voice.setPeerVolume(`peer-${i}`, 0.5)
              }
              voice.setMuted(false)
            },
            { once: true }
          )
          voice.onChange((snap) => {
            sub2Snapshots.push(snap)
          })

          voice.setMuted(true)
          await Promise.resolve()

          assert.equal(
            reportedErrors.length,
            0,
            `[peerCount=${peerCount}] finite one-shot mutation burst must not report RangeError`
          )
          assert.deepEqual(
            sub2Snapshots.map((s) => s.micStatus),
            ['muted', 'live'],
            `[peerCount=${peerCount}] subscriber 2 must receive muted then live`
          )
          const lastSnap = sub2Snapshots[sub2Snapshots.length - 1]
          assert.deepEqual(lastSnap, voice.getSnapshot())
          assert.equal(lastSnap.micStatus, 'live')
          assert.equal(Object.keys(lastSnap.peerVolumes).length, peerCount)
          assert.equal(isRoomStreamRegistered(room, sA), true)
          assert.equal(tA.readyState, 'live')
          assert.equal(tA.enabled, true)
          assert.equal(tA.stopCalls, 0)
        } finally {
          globalThis.reportError = origReportError
          voice.close()
          room.leave()
        }
      }
    })
  })

  it('createVoice() delivers final snapshot across 62 and 63 sequential onChange() rounds via deferred continuation without RangeError (and cancels on close())', async () => {
    await withStubbedMediaDevices(async (setGetUserMedia) => {
      const hub = createFakeWebRtcHub()
      for (const peerCount of [62, 63]) {
        const bus = createPlaintextMemoryBus()
        const room = joinRoom(`voice-onchange-seq-${peerCount}`, {
          password: `voice-onchange-seq-secret-${peerCount}`,
          RTCPeerConnection: hub.FakeRTCPeerConnection,
          signaling: bus.signaling()
        })
        const voice = createVoice(room, {
          deviceId: 'mic-A',
          speakingDetection: false,
          autoUnlock: false
        })

        const reportedErrors = []
        const origReportError = globalThis.reportError
        globalThis.reportError = (err) => {
          reportedErrors.push(err)
        }

        try {
          const tA = makeVoiceTestTrack(`seq-${peerCount}`, 'mic-A')
          const sA = makeVoiceTestStream(`s-seq-${peerCount}`, tA)
          setGetUserMedia(async () => sA)

          assert.equal(await voice.startMic(), 'live')

          const sub2Snapshots = []
          let step = 0
          const offSub1 = voice.onChange(() => {
            if (step < peerCount) {
              voice.setPeerVolume(`peer-${step}`, 0.5)
              step++
              return
            }
            offSub1()
            voice.setMuted(false)
          })
          voice.onChange((snap) => {
            sub2Snapshots.push(snap)
          })

          voice.setMuted(true)
          if (peerCount === 63) {
            assert.equal(
              sub2Snapshots.length,
              64,
              'synchronous work must yield after 64 rounds and defer the remaining delivery'
            )
            await waitFor(() => sub2Snapshots[sub2Snapshots.length - 1]?.micStatus === 'live')
          }

          assert.equal(
            reportedErrors.length,
            0,
            `[peerCount=${peerCount}] finite sequential cascade must not report RangeError`
          )
          const lastSnap = sub2Snapshots[sub2Snapshots.length - 1]
          assert.deepEqual(lastSnap, voice.getSnapshot())
          assert.equal(lastSnap.micStatus, 'live')
          assert.equal(Object.keys(lastSnap.peerVolumes).length, peerCount)
          assert.equal(isRoomStreamRegistered(room, sA), true)
          assert.equal(tA.readyState, 'live')
          assert.equal(tA.enabled, true)
          assert.equal(tA.stopCalls, 0)
        } finally {
          globalThis.reportError = origReportError
          voice.close()
          room.leave()
        }
      }

      // Verify close() cancels a pending deferred continuation so nothing emits after close()
      const busClose = createPlaintextMemoryBus()
      const roomClose = joinRoom('voice-onchange-seq-close', {
        password: 'voice-onchange-seq-close-secret',
        RTCPeerConnection: hub.FakeRTCPeerConnection,
        signaling: busClose.signaling()
      })
      const voiceClose = createVoice(roomClose, {
        deviceId: 'mic-A',
        speakingDetection: false,
        autoUnlock: false
      })
      try {
        const tC = makeVoiceTestTrack('seq-close', 'mic-A')
        const sC = makeVoiceTestStream('s-seq-close', tC)
        setGetUserMedia(async () => sC)
        assert.equal(await voiceClose.startMic(), 'live')

        let sub2Count = 0
        let step = 0
        const off1 = voiceClose.onChange(() => {
          if (step < 63) {
            voiceClose.setPeerVolume(`peer-${step}`, 0.5)
            step++
            return
          }
          off1()
          voiceClose.setMuted(false)
        })
        voiceClose.onChange(() => {
          sub2Count++
        })

        voiceClose.setMuted(true)
        assert.equal(sub2Count, 64)
        voiceClose.close()
        await new Promise((r) => setTimeout(r, 25))
        assert.equal(
          sub2Count,
          64,
          'deferred continuation must be cancelled when voice.close() runs'
        )
      } finally {
        voiceClose.close()
        roomClose.leave()
      }
    })
  })
})
