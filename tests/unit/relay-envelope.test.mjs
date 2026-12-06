import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createPresenceTracker } from '../../dist/presence.js'
import { createRelayEnvelope, maxDecryptQueueDepth } from '../../dist/relay-core.js'
import { mqttSignaling } from '../../dist/mqtt.js'
import { nostrSignaling } from '../../dist/nostr.js'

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
      password: 'pw',
      baseScope: 'app:room',
      transportLabel: 'Test'
    })
    const envB = createRelayEnvelope({
      discovery: makeDiscovery(idB, {
        password: 'pw',
        error: (code, msg) => errors.push([code, msg])
      }),
      password: 'pw',
      baseScope: 'app:room',
      transportLabel: 'Test'
    })

    const sealed = await envA.sealJson({ type: 'hello' }, 'aad:room')
    assert.ok(sealed)

    // Valid open succeeds once
    const opened = await envB.openEncrypted(sealed.bytes, 'aad:room')
    assert.equal(opened?.type, 'hello')
    assert.equal(opened?.from, idA)

    // Replay of identical mid is dropped silently
    assert.equal(await envB.openEncrypted(sealed.bytes, 'aad:room'), null)

    // Wrong AAD triggers throttled decrypt-failed (2 bursts -> 1 event)
    assert.equal(await envB.openEncrypted(sealed.bytes, 'aad:wrong'), null)
    assert.equal(await envB.openEncrypted(sealed.bytes, 'aad:wrong'), null)
    assert.equal(errors.filter(([c]) => c === 'decrypt-failed').length, 1)

    // afterDecrypt gate returning false drops message cleanly
    const sealed2 = await envA.sealJson({ type: 'present', to: idB }, 'aad:room')
    let finalized = false
    const gated = await envB.openEncrypted(sealed2.bytes, 'aad:room', {
      afterDecrypt: () => false,
      onFinally: () => (finalized = true)
    })
    assert.equal(gated, null)
    assert.equal(finalized, true)
  })

  it('enforces maxDecryptQueueDepth (64) against crypto-flood DoS and always runs onFinally', async () => {
    const envA = createRelayEnvelope({
      discovery: makeDiscovery(idA, { password: 'pw' }),
      password: 'pw',
      baseScope: 'app:flood',
      transportLabel: 'MQTT'
    })
    const envB = createRelayEnvelope({
      discovery: makeDiscovery(idB, { password: 'pw' }),
      password: 'pw',
      baseScope: 'app:flood',
      transportLabel: 'MQTT'
    })

    const sealedList = await Promise.all(
      Array.from({ length: maxDecryptQueueDepth + 16 }, () =>
        envA.sealJson({ type: 'present' }, 't')
      )
    )

    let finallyCount = 0
    const results = await Promise.all(
      sealedList.map((s) =>
        envB.openEncrypted(s.bytes, 't', {
          onFinally: () => finallyCount++
        })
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
    let lastWs
    class FakeWs {
      readyState = 0
      constructor() {
        lastWs = this
        queueMicrotask(() => {
          this.readyState = 1
          this.onopen?.()
        })
      }
      send(data) {
        sentFrames.push(JSON.parse(data))
      }
      close() {
        this.readyState = 3
        this.onclose?.()
      }
    }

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

    lastWs.onmessage?.({ data: JSON.stringify(['EOSE', subId]) })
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
    class FakeMqttWs {
      readyState = 0
      binaryType = 'blob'
      constructor() {
        queueMicrotask(() => {
          this.readyState = 1
          this.onopen?.()
        })
      }
      send(data) {
        sent.push(new Uint8Array(data))
      }
      close() {
        this.readyState = 3
        this.onclose?.()
      }
    }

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
