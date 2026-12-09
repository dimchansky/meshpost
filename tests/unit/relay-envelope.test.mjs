import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createPresenceTracker } from '../../dist/presence.js'
import { createRelayEnvelope } from '../../dist/relay-core.js'
import { maxDecryptQueueDepth } from '../../dist/limits.js'
import { mqttSignaling } from '../../dist/mqtt.js'
import { createFakeBroadcastChannelEnv, createFakeWebSocketClass } from './helpers/fake-webrtc.mjs'
import { tabSignaling } from '../../dist/tabs.js'
import { nostrSignaling } from '../../dist/nostr.js'
import { wsSignaling } from '../../dist/ws.js'

const idA = '11111111-0000-4000-8000-000000000001'
const idB = '22222222-0000-4000-8000-000000000002'

function makeDiscovery(self, hooks = {}) {
  return {
    appId: 'test-app',
    room: 'test-room',
    self,
    password: hooks.password,
    roster: hooks.roster ?? (() => {}),
    receive: hooks.receive ?? (() => {}),
    status: hooks.status ?? (() => {}),
    error: hooks.error ?? (() => {})
  }
}

describe('PresenceTracker: roster, present replies, lease expiry, and LRU cap', () => {
  it('handles hello, heartbeat, present, signal, bye, and 30s lease expiry', () => {
    const rosters = []
    const presents = []
    const signals = []
    const tracker = createPresenceTracker(
      makeDiscovery(idA, {
        roster: (ids) => rosters.push([...ids]),
        receive: (from, sig) => signals.push([from, sig])
      }),
      (to) => presents.push(to)
    )

    tracker.dispatch({ type: 'hello', from: idB })
    assert.deepEqual(rosters, [[idB]])
    assert.deepEqual(presents, [idB])

    // Known peer heartbeat refreshes lease without redundant present
    tracker.dispatch({ type: 'heartbeat', from: idB })
    assert.equal(presents.length, 1)

    // Valid signal delivers; invalid signal ignored
    const need = { kind: 'need', previous: null }
    tracker.dispatch({ type: 'signal', from: idB, signal: need })
    tracker.dispatch({ type: 'signal', from: idB, signal: { kind: 'bogus' } })
    assert.deepEqual(signals, [[idB, need]])

    // Lease expiry after 30s removes peer and emits empty roster
    tracker.prune(Date.now() + 31_000)
    assert.deepEqual(rosters.at(-1), [])

    // Heartbeat from now-unknown peer triggers present reply again
    tracker.dispatch({ type: 'heartbeat', from: idB })
    assert.equal(presents.length, 2)

    // Bye removes immediately
    tracker.dispatch({ type: 'bye', from: idB })
    assert.deepEqual(rosters.at(-1), [])
  })

  it('evicts oldest peer at 256-peer LRU cap', () => {
    let lastRoster = []
    const tracker = createPresenceTracker(
      makeDiscovery(idA, { roster: (ids) => (lastRoster = [...ids]) }),
      () => {}
    )
    for (let i = 0; i < 260; i++) {
      const hex = i.toString(16).padStart(12, '0')
      tracker.touch(`33333333-0000-4000-8000-${hex}`)
    }
    assert.equal(lastRoster.length, 256)
    assert.equal(lastRoster.includes('33333333-0000-4000-8000-000000000000'), false)
    assert.equal(lastRoster.includes('33333333-0000-4000-8000-000000000103'), true)
  })
})

describe('RelayEnvelope: AEAD seal/open, replay, clock-skew, and decrypt-queue DoS cap', () => {
  it('seals and opens authenticated messages, rejects replays/AAD mismatch/clock-skew, and throttles errors', async () => {
    const errors = []
    const envA = createRelayEnvelope({
      discovery: makeDiscovery(idA, { password: 'pw' }),
      transport: 'mqtt',
      transportLabel: 'Test'
    })
    const envB = createRelayEnvelope({
      discovery: makeDiscovery(idB, {
        password: 'pw',
        error: (code, msg) => errors.push([code, msg])
      }),
      transport: 'mqtt',
      transportLabel: 'Test'
    })

    const sealed = await envA.sealJson({ type: 'hello' }, { transport: 'mqtt', topic: 'room' })
    assert.ok(sealed)

    // Valid open succeeds once
    const opened = await envB.openEncrypted(sealed.bytes, { transport: 'mqtt', topic: 'room' })
    assert.equal(opened?.type, 'hello')
    assert.equal(opened?.from, idA)

    // Replay of identical mid is dropped silently
    assert.equal(await envB.openEncrypted(sealed.bytes, { transport: 'mqtt', topic: 'room' }), null)

    // Wrong AAD triggers throttled decrypt-failed (2 bursts -> 1 event)
    assert.equal(
      await envB.openEncrypted(sealed.bytes, { transport: 'mqtt', topic: 'wrong' }),
      null
    )
    assert.equal(
      await envB.openEncrypted(sealed.bytes, { transport: 'mqtt', topic: 'wrong' }),
      null
    )
    assert.equal(errors.filter(([c]) => c === 'decrypt-failed').length, 1)

    // afterDecrypt gate returning false drops message cleanly
    const sealed2 = await envA.sealJson(
      { type: 'present', to: idB },
      { transport: 'mqtt', topic: 'room' }
    )
    let finalized = false
    const gated = await envB.openEncrypted(
      sealed2.bytes,
      { transport: 'mqtt', topic: 'room' },
      {
        afterDecrypt: () => false,
        onFinally: () => (finalized = true)
      }
    )
    assert.equal(gated, null)
    assert.equal(finalized, true)
  })

  it('enforces maxDecryptQueueDepth (64) against crypto-flood DoS and always runs onFinally', async () => {
    const envA = createRelayEnvelope({
      discovery: makeDiscovery(idA, { password: 'pw' }),
      transport: 'mqtt',
      transportLabel: 'MQTT'
    })
    const envB = createRelayEnvelope({
      discovery: makeDiscovery(idB, { password: 'pw' }),
      transport: 'mqtt',
      transportLabel: 'MQTT'
    })

    const sealedList = await Promise.all(
      Array.from({ length: maxDecryptQueueDepth + 16 }, () =>
        envA.sealJson({ type: 'present' }, { transport: 'mqtt', topic: 't' })
      )
    )

    let finallyCount = 0
    const results = await Promise.all(
      sealedList.map((s) =>
        envB.openEncrypted(
          s.bytes,
          { transport: 'mqtt', topic: 't' },
          {
            onFinally: () => finallyCount++
          }
        )
      )
    )
    const accepted = results.filter(Boolean).length
    assert.equal(finallyCount, sealedList.length)
    assert.ok(
      accepted <= maxDecryptQueueDepth,
      `expected <= ${maxDecryptQueueDepth}, got ${accepted}`
    )
    assert.ok(accepted > 0, 'expected initial queued frames up to cap to succeed')
  })
})

describe('nostrSignaling & mqttSignaling: in-memory WebSocket adapter lifecycle', () => {
  it('nostrSignaling sends REQ, becomes online on EOSE, and emits bye + CLOSE on shutdown', async () => {
    const sentFrames = []
    const { FakeWebSocket: FakeWs, instances } = createFakeWebSocketClass({
      onSend: (data) => sentFrames.push(JSON.parse(data))
    })
    const lastWsOf = () => instances.at(-1)

    const statuses = []
    const session = nostrSignaling({ urls: ['wss://fake-nostr.test'], WebSocket: FakeWs })({
      appId: 'app',
      room: 'r',
      self: idA,
      roster() {},
      receive() {},
      status: (s) => statuses.push(s)
    })

    await new Promise((r) => setTimeout(r, 15))
    assert.equal(sentFrames[0][0], 'REQ')
    const subId = sentFrames[0][1]

    lastWsOf().onmessage?.({ data: JSON.stringify(['EOSE', subId]) })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(statuses.at(-1), 'online')

    session.close()
    assert.ok(
      sentFrames.some((f) => f[0] === 'CLOSE' && f[1] === subId),
      'expected Nostr CLOSE frame with matching subId'
    )
    assert.ok(
      sentFrames.some((f) => f[0] === 'EVENT' && f[1].content.includes('"type":"bye"')),
      'expected Nostr bye EVENT before close'
    )
  })

  it('mqttSignaling validates options cleanly and initializes over injected WebSocket', async () => {
    const sent = []
    const { FakeWebSocket: FakeMqttWs } = createFakeWebSocketClass({
      onSend: (data) => sent.push(new Uint8Array(data))
    })

    const session = mqttSignaling({ urls: ['wss://fake-mqtt.test'], WebSocket: FakeMqttWs })({
      appId: 'app',
      room: 'r',
      self: idA,
      roster() {},
      receive() {},
      status() {}
    })
    await new Promise((r) => setTimeout(r, 15))
    // First outgoing packet must be MQTT CONNECT (0x10)
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0], 0x10)
    session.close()
  })
})

describe('Signaling AAD scheme (wire format)', () => {
  it('encodes every transport scope byte-for-byte as the protocol defines it', async () => {
    const { encodeSignalingAad } = await import('../../dist/signal-cipher.js')
    assert.equal(
      encodeSignalingAad({ transport: 'mqtt', topic: 'meshpost/2/p/X' }),
      'meshpost/2/mqtt:meshpost/2/p/X'
    )
    assert.equal(
      encodeSignalingAad({ transport: 'nostr', tag: 'mp2_p_X' }),
      'meshpost/2/nostr:mp2_p_X'
    )
    assert.equal(encodeSignalingAad({ transport: 'tabs', channel: 'c' }), 'meshpost/2/tabs:c')
    assert.equal(
      encodeSignalingAad({ transport: 'tabs', channel: 'c', to: 'b' }),
      'meshpost/2/tabs:c:b'
    )
    assert.equal(
      encodeSignalingAad({ transport: 'ws', roomKey: 'p2_X', from: 'a', to: 'b' }),
      'meshpost/2/ws:p2_X:a:b'
    )
    assert.equal(
      encodeSignalingAad({ transport: 'manual', appId: 'app', room: 'r:1' }),
      'meshpost/2/manual:3:app:3:r:1'
    )
  })
})

describe('Signaling encryption stays wire-compatible with the literal AAD strings', () => {
  const cases = [
    ['mqtt', { transport: 'mqtt', topic: 'meshpost/2/p/X' }, 'meshpost/2/mqtt:meshpost/2/p/X'],
    ['nostr', { transport: 'nostr', tag: 'mp2_p_X' }, 'meshpost/2/nostr:mp2_p_X'],
    ['tabs', { transport: 'tabs', channel: 'c' }, 'meshpost/2/tabs:c'],
    ['tabs', { transport: 'tabs', channel: 'c', to: idB }, 'meshpost/2/tabs:c:' + idB]
  ]
  for (const [transport, scope, literal] of cases) {
    it(`${literal}: sealed by the envelope opens with the literal AAD, and vice versa`, async () => {
      const { deriveSignalingKeys, openPayload, sealPayload } = await import('../../dist/crypto.js')
      const { aeadKey } = await deriveSignalingKeys('pw', 'test-app', 'test-room', transport)
      const opts = (self) => ({
        discovery: makeDiscovery(self, { password: 'pw' }),
        transport,
        transportLabel: 'Test'
      })
      const envA = createRelayEnvelope(opts(idA))
      const envB = createRelayEnvelope(opts(idB))
      const sealed = await envA.sealJson({ type: 'present', to: idB }, scope)
      const plain = await openPayload(aeadKey, sealed.bytes, literal)
      assert.ok(plain, 'literal AAD must open what the envelope sealed')
      const boxed = await sealPayload(
        aeadKey,
        new TextEncoder().encode(
          JSON.stringify({ type: 'present', to: idB, from: idA, mid: 'x:1', ts: Date.now() })
        ),
        literal
      )
      const opened = await envB.openEncrypted(boxed, scope)
      assert.equal(opened?.from, idA)
    })
  }

  it('pins tabs empty recipients and manual length prefixes', async () => {
    const { encodeSignalingAad } = await import('../../dist/signal-cipher.js')
    assert.equal(
      encodeSignalingAad({ transport: 'tabs', channel: 'c', to: '' }),
      'meshpost/2/tabs:c'
    )
    assert.equal(
      encodeSignalingAad({ transport: 'manual', appId: 'a'.repeat(12), room: 'x:y' }),
      `meshpost/2/manual:12:${'a'.repeat(12)}:3:x:y`
    )
  })
})

describe('wsSignaling: socket errors after open', () => {
  const setup = () => {
    const { FakeWebSocket, instances } = createFakeWebSocketClass()
    const statuses = []
    const session = wsSignaling('wss://fake-ws.test/ws', { WebSocket: FakeWebSocket })({
      appId: 'app',
      room: 'r',
      self: idA,
      roster() {},
      receive() {},
      status: (state, reason) => statuses.push({ state, reason })
    })
    return { instances, statuses, session }
  }

  it("keeps the server's close code when 'error' precedes 'close' on an open socket", async (t) => {
    const { instances, statuses, session } = setup()
    t.after(() => session.close())
    await new Promise((r) => setTimeout(r, 5))
    const sock = instances[0]
    assert.equal(sock.readyState, 1)
    sock.onerror?.()
    sock.readyState = 3
    sock.onclose?.({ code: 1011 })
    assert.deepEqual(statuses.at(-1), {
      state: 'offline',
      reason: 'WebSocket signaling disconnected (1011)'
    })
    assert.equal(statuses.filter((s) => s.state === 'offline').length, 1)
  })

  it("an 'error' on an open socket with no 'close' still goes offline and reconnects once", async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const { instances, statuses, session } = setup()
    t.after(() => session.close())
    await Promise.resolve()
    await Promise.resolve()
    const sock = instances[0]
    assert.equal(sock.readyState, 1)
    const realClose = sock.close
    sock.close = function () {
      this.readyState = 3 // Node-like: no 'close' event after an error
    }
    sock.onerror?.()
    assert.ok(!statuses.some((s) => s.state === 'offline'), 'waits for close')
    t.mock.timers.tick(2_000)
    assert.deepEqual(statuses.at(-1), {
      state: 'offline',
      reason: 'WebSocket signaling disconnected'
    })
    sock.close = realClose
    t.mock.timers.tick(20_000)
    assert.equal(instances.length, 2, 'exactly one reconnect')
  })
  it('a handshake that never settles times out, goes offline and reconnects even if the socket stays silent', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const instances = []
    class StuckWebSocket {
      readyState = 0
      constructor(url) {
        this.url = url
        instances.push(this)
      }
      send() {}
      close() {
        this.readyState = 3 // never fires 'close' or 'error'
      }
    }
    const statuses = []
    const session = wsSignaling('wss://fake-ws.test/ws', { WebSocket: StuckWebSocket })({
      appId: 'app',
      room: 'r',
      self: idA,
      roster() {},
      receive() {},
      status: (state, reason) => statuses.push({ state, reason })
    })
    t.after(() => {
      t.mock.timers.reset()
      session.close()
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(instances.length, 1)
    t.mock.timers.tick(10_000)
    assert.deepEqual(statuses.at(-1), {
      state: 'offline',
      reason: 'WebSocket signaling handshake timed out'
    })
    assert.equal(instances[0].readyState, 3, 'the stuck socket was closed')
    t.mock.timers.tick(1_000)
    assert.equal(instances.length, 2, 'a reconnect was scheduled')
  })
})

describe('reconnectDelayMs', () => {
  it('grows exponentially, caps, and jitters within ±25%', async () => {
    const { reconnectDelayMs, wsReconnectBackoff, relayReconnectBackoff } = await import(
      '../../dist/limits.js'
    )
    const lo = () => 0
    const hi = () => 0.999999
    assert.equal(
      reconnectDelayMs(0, wsReconnectBackoff, () => 0.5),
      500
    )
    assert.equal(
      reconnectDelayMs(1, wsReconnectBackoff, () => 0.5),
      1_000
    )
    assert.equal(
      reconnectDelayMs(100, wsReconnectBackoff, () => 0.5),
      10_000
    )
    assert.equal(
      reconnectDelayMs(0, relayReconnectBackoff, () => 0.5),
      1_000
    )
    assert.equal(
      reconnectDelayMs(100, relayReconnectBackoff, () => 0.5),
      15_000
    )
    for (const policy of [wsReconnectBackoff, relayReconnectBackoff]) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const mid = reconnectDelayMs(attempt, policy, () => 0.5)
        assert.ok(reconnectDelayMs(attempt, policy, lo) >= Math.floor(mid * 0.75))
        assert.ok(reconnectDelayMs(attempt, policy, hi) <= Math.ceil(mid * 1.25))
        assert.ok(mid <= policy.maxMs)
      }
    }
  })
})

describe('signaling adapters: a key-derivation failure is terminal (password, privateTopic: false)', () => {
  const adapters = {
    ws: (WS) => wsSignaling('wss://fake-ws.test/ws', { WebSocket: WS, privateTopic: false }),
    nostr: (WS) =>
      nostrSignaling({ urls: ['wss://fake-nostr.test'], WebSocket: WS, privateTopic: false }),
    mqtt: (WS) =>
      mqttSignaling({ urls: ['wss://fake-mqtt.test/mqtt'], WebSocket: WS, privateTopic: false }),
    tabs: () => tabSignaling({ privateTopic: false })
  }
  for (const [name, make] of Object.entries(adapters)) {
    it(`${name}: never online, offline + signaling-error once, no sockets, no retries`, async (t) => {
      const origDeriveKey = crypto.subtle.deriveKey
      crypto.subtle.deriveKey = async (algo, ...rest) => {
        if (algo?.name === 'HKDF') throw new Error('no HKDF here')
        return origDeriveKey.call(crypto.subtle, algo, ...rest)
      }
      const { FakeBroadcastChannel, channels } = createFakeBroadcastChannelEnv()
      const prevBC = globalThis.BroadcastChannel
      globalThis.BroadcastChannel = FakeBroadcastChannel
      const { FakeWebSocket, instances } = createFakeWebSocketClass()
      const statuses = []
      const errors = []
      let session
      try {
        session = make(FakeWebSocket)(
          makeDiscovery(idA, {
            password: 'pw',
            status: (state) => statuses.push(state),
            error: (code) => errors.push(code)
          })
        )
        await new Promise((r) => setTimeout(r, 300))
        t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
        t.mock.timers.tick(60_000)
        assert.ok(!statuses.includes('online'), JSON.stringify(statuses))
        assert.equal(statuses.filter((s) => s === 'offline').length, 1, JSON.stringify(statuses))
        assert.deepEqual(errors, ['signaling-error'])
        assert.equal(instances.length, 0, 'no socket was ever opened')
        const openChannels = [...channels.values()].reduce((n, set) => n + set.size, 0)
        assert.equal(openChannels, 0, 'no BroadcastChannel was opened')
        assert.equal(session.send(idB, { type: 'offer', sdp: 'v=0' }), false)
      } finally {
        t.mock.timers.reset()
        session?.close()
        crypto.subtle.deriveKey = origDeriveKey
        globalThis.BroadcastChannel = prevBC
      }
    })
  }
})
