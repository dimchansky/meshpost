// Node-level tests for the network signaling adapters (mqtt, nostr, ws, public, combine, tabs)
// driven through their public factories with a scripted fake Discovery, against the same local
// MQTT broker / Nostr relay the browser e2e suite uses and an in-memory ws-worker-protocol relay.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { generateSessionKeypair } from '../../dist/bip340.js'
import { combineSignaling, withLocalTabs } from '../../dist/combine.js'
import { mqttSignaling } from '../../dist/mqtt.js'
import { createSignedNostrEvent, nostrSignaling } from '../../dist/nostr.js'
import { publicSignaling } from '../../dist/public.js'
import { namespaceHash, observeSignaling } from '../../dist/signaling.js'
import { tabSignaling } from '../../dist/tabs.js'
import { optionalWsSignaling, wsSignaling } from '../../dist/ws.js'
import { createFakeBroadcastChannelEnv } from './helpers/fake-webrtc.mjs'
import {
  BrowserLikeWebSocket,
  createPeer,
  parseMqttPublish,
  recordingWebSocket,
  refusedUrl,
  sleep,
  startHangingServer,
  startMqttBroker,
  startNostrRelay,
  startWsRelay,
  waitFor,
  withBroadcastChannel,
  withClockOffset
} from './helpers/signaling-servers.mjs'

const marker = 'SDP-PLAINTEXT-MARKER-7f3a'
const offer = (attempt = 1) => ({
  kind: 'offer',
  attempt,
  sdp: `v=0\r\no=- ${marker} ${attempt} IN IP4 127.0.0.1\r\n`
})
const answer = (attempt = 1) => ({
  kind: 'answer',
  attempt,
  sdp: `v=0\r\no=- ${marker}-answer ${attempt} IN IP4 127.0.0.1\r\n`
})
const ice = (attempt, ...candidates) => ({
  kind: 'ice',
  attempt,
  candidates: candidates.map((candidate) => ({ candidate, sdpMid: '0', sdpMLineIndex: 0 }))
})
const settle = (ms = 150) => sleep(ms)
const textOf = (data) =>
  typeof data === 'string'
    ? data
    : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString('latin1')

/** Start an adapter session for `peer` and close it when the test ends. */
function start(t, adapter, peer) {
  const session = adapter(peer.discovery)
  t.after(() => session.close())
  return session
}

async function mutualRoster(a, b, timeout = 5_000) {
  await waitFor(() => a.roster.includes(b.id) && b.roster.includes(a.id), {
    timeout,
    message: 'mutual roster'
  })
}

/** Exchange offer/answer/ice in both directions and assert each arrives exactly once. */
async function exchangeBothWays(a, sa, b, sb) {
  assert.equal(sa.send(b.id, offer(1)), true)
  await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1, { message: 'offer A->B' })
  assert.equal(sb.send(a.id, answer(1)), true)
  await waitFor(() => a.receivedFrom(b.id, 'answer').length === 1, { message: 'answer B->A' })
  assert.equal(sb.send(a.id, ice(1, 'candidate:1 1 udp 1 192.0.2.1 9 typ host')), true)
  await waitFor(() => a.receivedFrom(b.id, 'ice').length === 1, { message: 'ice B->A' })
  assert.deepEqual(b.receivedFrom(a.id, 'offer')[0].signal, offer(1))
  assert.deepEqual(a.receivedFrom(b.id, 'answer')[0].signal, answer(1))
  assert.deepEqual(
    a.receivedFrom(b.id, 'ice')[0].signal,
    ice(1, 'candidate:1 1 udp 1 192.0.2.1 9 typ host')
  )
}

async function rawWebSocket(url) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  return ws
}

// ---------------------------------------------------------------------------------------------
describe('mqttSignaling against the local MQTT broker', () => {
  it('open room: connecting -> online, roster, signals both ways, plaintext room topic, bye removes peer', async (t) => {
    const broker = await startMqttBroker()
    t.after(() => broker.close())
    const rec = recordingWebSocket()
    const a = createPeer()
    const b = createPeer()
    const aStates = []
    const opts = { urls: [broker.url], WebSocket: rec.WebSocket }
    const sa = start(
      t,
      observeSignaling(mqttSignaling(opts), (s) => aStates.push(s)),
      a
    )
    const sb = start(t, mqttSignaling({ urls: [broker.url] }), b)
    assert.equal(sa.trickle, true)
    assert.equal(sa.send(b.id, offer()), false, 'send before any broker is ready is refused')
    await mutualRoster(a, b)
    assert.deepEqual(aStates, ['connecting', 'online'])
    assert.deepEqual(b.statuses, [{ state: 'online', reason: undefined }])
    await exchangeBothWays(a, sa, b, sb)

    const roomTopic = 'meshpost/1/' + namespaceHash('unit-app:unit-room')
    assert.ok(broker.publishedTopics.has(roomTopic))
    assert.ok(broker.publishedTopics.has(roomTopic + '/' + b.id), 'unicast uses inbox topic')
    assert.ok(broker.publishedTopics.has(roomTopic + '/' + a.id))

    const socketsBefore = rec.sockets.length
    sa.close()
    assert.equal(aStates.at(-1), 'closed')
    await waitFor(() => b.roster.length === 0, { message: 'bye removes A' })
    const bye = rec.sent
      .filter((f) => f.socket === rec.sockets[0])
      .map((f) => parseMqttPublish(f.data))
      .filter(Boolean)
      .map((p) => JSON.parse(p.payload.toString('utf8')))
      .find((m) => m.type === 'bye')
    assert.equal(bye?.from, a.id)
    assert.equal(sa.send(b.id, offer()), false, 'closed session refuses sends')
    await sleep(300)
    assert.equal(rec.sockets.length, socketsBefore, 'no reconnect after close')
    assert.equal(a.errors.length + b.errors.length, 0)
  })

  it('password room: only ciphertext and opaque private topics on the wire, encrypted bye', async (t) => {
    const broker = await startMqttBroker()
    t.after(() => broker.close())
    const rec = recordingWebSocket()
    const a = createPeer({ password: 'correct horse' })
    const b = createPeer({ password: 'correct horse' })
    const opts = { urls: [broker.url], WebSocket: rec.WebSocket }
    const sa = start(t, mqttSignaling(opts), a)
    const sb = start(t, mqttSignaling(opts), b)
    await mutualRoster(a, b)
    await exchangeBothWays(a, sa, b, sb)
    sa.close()
    await waitFor(() => b.roster.length === 0, { message: 'encrypted bye removes A' })

    const publishes = rec.sent.map((f) => parseMqttPublish(f.data)).filter(Boolean)
    assert.ok(publishes.length >= 6)
    const openHash = namespaceHash('unit-app:unit-room')
    for (const { topic, payload } of publishes) {
      assert.match(topic, /^meshpost\/2\/p\/[0-9a-f]+(\/[0-9a-f-]{36})?$/)
      assert.ok(!topic.includes(openHash))
      const text = payload.toString('latin1')
      for (const leak of [marker, '"type"', '"signal"', a.id, b.id, 'hello', 'bye']) {
        assert.ok(!text.includes(leak), `payload leaks ${leak}`)
      }
    }
    for (const topic of broker.publishedTopics) assert.ok(topic.startsWith('meshpost/2/p/'))
    assert.equal(a.errors.length + b.errors.length, 0)
  })

  it('isolation: different password (private topic), different appId, and adapter appId override', async (t) => {
    const broker = await startMqttBroker()
    t.after(() => broker.close())
    const urls = [broker.url]
    const p1 = createPeer({ password: 'pw-1' })
    const p2 = createPeer({ password: 'pw-2' })
    const o1 = createPeer({ appId: 'app-one' })
    const o2 = createPeer({ appId: 'app-two' })
    const x1 = createPeer({ appId: 'discovery-app-1' })
    const x2 = createPeer({ appId: 'discovery-app-2' })
    start(t, mqttSignaling({ urls }), p1)
    start(t, mqttSignaling({ urls }), p2)
    start(t, mqttSignaling({ urls }), o1)
    start(t, mqttSignaling({ urls }), o2)
    start(t, mqttSignaling({ urls, appId: 'shared-override' }), x1)
    start(t, mqttSignaling({ urls, appId: 'shared-override' }), x2)
    await mutualRoster(x1, x2)
    await waitFor(() => [p1, p2, o1, o2].every((p) => p.state === 'online'))
    await settle(250)
    for (const p of [p1, p2, o1, o2]) {
      assert.deepEqual(p.roster, [], 'isolated peers never see each other')
      assert.equal(p.errors.length, 0, 'private topics never even deliver foreign ciphertext')
    }
    assert.deepEqual(x1.roster, [x2.id])
  })

  it('privateTopic:false with a wrong password reports decrypt-failed once (throttled), delivers nothing', async (t) => {
    const broker = await startMqttBroker()
    t.after(() => broker.close())
    const a = createPeer({ password: 'right' })
    const b = createPeer({ password: 'wrong' })
    const opts = { urls: [broker.url], privateTopic: false }
    const sa = start(t, mqttSignaling(opts), a)
    start(t, mqttSignaling(opts), b)
    await waitFor(() => a.state === 'online' && b.state === 'online')
    await waitFor(
      () => b.errorsOf('decrypt-failed').length >= 1 || a.errorsOf('decrypt-failed').length >= 1,
      {
        message: 'decrypt-failed'
      }
    )
    for (let i = 1; i <= 5; i++) sa.send(b.id, offer(i))
    await settle(250)
    assert.equal(b.errorsOf('decrypt-failed').length, 1)
    assert.ok(a.errorsOf('decrypt-failed').length <= 1)
    assert.equal(b.received.length, 0)
    assert.deepEqual(b.roster, [])
    assert.match(b.errorsOf('decrypt-failed')[0].message, /MQTT/)
  })

  it('replayed publish frames are dropped (encrypted mid replay guard and plaintext mid dedupe)', async (t) => {
    const broker = await startMqttBroker()
    t.after(() => broker.close())
    for (const password of ['pw', undefined]) {
      const rec = recordingWebSocket()
      const room = 'replay-' + (password ? 'enc' : 'open')
      const a = createPeer({ password, room })
      const b = createPeer({ password, room })
      const sa = start(t, mqttSignaling({ urls: [broker.url], WebSocket: rec.WebSocket }), a)
      start(t, mqttSignaling({ urls: [broker.url] }), b)
      await mutualRoster(a, b)
      sa.send(b.id, offer(1))
      await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
      const captured = rec.sent
        .filter((f) => f.socket === rec.sockets[0])
        .filter((f) => parseMqttPublish(f.data)?.topic.endsWith('/' + b.id))
        .at(-1)
      assert.ok(captured)
      captured.socket.sendRaw(captured.data)
      captured.socket.sendRaw(captured.data)
      sa.send(b.id, offer(2))
      await waitFor(() => b.receivedFrom(a.id, 'offer').length >= 2)
      await settle(150)
      assert.deepEqual(
        b.receivedFrom(a.id, 'offer').map((r) => r.signal.attempt),
        [1, 2],
        `replay must not be delivered (${password ? 'encrypted' : 'open'})`
      )
    }
  })

  it('clock-skewed encrypted frames raise clock-skew and are not delivered', async (t) => {
    const broker = await startMqttBroker()
    t.after(() => broker.close())
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const sa = start(t, mqttSignaling({ urls: [broker.url] }), a)
    start(t, mqttSignaling({ urls: [broker.url] }), b)
    await mutualRoster(a, b)
    withClockOffset(5 * 60_000, () => sa.send(b.id, offer(1)))
    withClockOffset(-5 * 60_000, () => sa.send(b.id, offer(2)))
    await waitFor(() => b.errorsOf('clock-skew').length === 1, { message: 'clock-skew' })
    sa.send(b.id, offer(3))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
    await settle(100)
    assert.deepEqual(
      b.receivedFrom(a.id, 'offer').map((r) => r.signal.attempt),
      [3]
    )
    assert.equal(b.errorsOf('clock-skew').length, 1, 'throttled')
    assert.match(b.errorsOf('clock-skew')[0].message, /clock skew/)
  })

  it('multi-broker: the same message via two brokers is delivered once (open and encrypted)', async (t) => {
    const [m1, m2] = await Promise.all([startMqttBroker(), startMqttBroker()])
    t.after(() => Promise.all([m1.close(), m2.close()]))
    for (const password of [undefined, 'pw']) {
      const room = 'multi-' + (password ? 'enc' : 'open')
      const a = createPeer({ password, room })
      const b = createPeer({ password, room })
      const opts = { urls: [m1.url, m2.url] }
      const sa = start(t, mqttSignaling(opts), a)
      start(t, mqttSignaling(opts), b)
      await mutualRoster(a, b)
      sa.send(b.id, offer(1))
      sa.send(b.id, ice(1, 'candidate:a', 'candidate:b'))
      await waitFor(() => b.received.length >= 2)
      await settle(200)
      assert.equal(b.receivedFrom(a.id, 'offer').length, 1)
      assert.equal(b.receivedFrom(a.id, 'ice').length, 1)
      assert.equal(b.rosters.filter((r) => r.includes(a.id)).length, 1, 'roster published once')
      for (const m of [m1, m2]) {
        assert.ok(
          [...m.publishedTopics].some((topic) => topic.endsWith('/' + b.id)),
          'each broker carried the unicast copy'
        )
      }
    }
  })

  it('all brokers dead: one offline + signaling-error with a sanitized reason, reconnects, close() stops timers', async (t) => {
    const broker = await startMqttBroker()
    const rec = recordingWebSocket()
    const a = createPeer()
    const sa = start(t, mqttSignaling({ urls: [broker.url], WebSocket: rec.WebSocket }), a)
    await waitFor(() => a.state === 'online')
    await broker.close()
    await waitFor(() => a.state === 'offline', { message: 'offline' })
    assert.deepEqual(a.statuses.at(-1), {
      state: 'offline',
      reason: 'All MQTT relays disconnected'
    })
    assert.deepEqual(a.errorsOf('signaling-error'), [
      { code: 'signaling-error', message: 'All MQTT relays disconnected' }
    ])
    await waitFor(() => rec.sockets.length >= 2, { timeout: 3_000, message: 'reconnect attempt' })
    await settle(100)
    assert.equal(a.statuses.filter((s) => s.state === 'offline').length, 1, 'no repeated offline')
    sa.close()
    const count = rec.sockets.length
    await sleep(1_600)
    assert.equal(rec.sockets.length, count, 'no reconnect storm after close()')
  })

  it('initial offline: refused + hung (silent) brokers report offline once after both fail', async (t) => {
    const hung = await startMqttBroker({ silent: true })
    t.after(() => hung.close())
    const a = createPeer()
    start(
      t,
      mqttSignaling({
        urls: [await refusedUrl(), hung.url],
        handshakeTimeoutMs: 200,
        WebSocket: BrowserLikeWebSocket
      }),
      a
    )
    await waitFor(() => a.state === 'offline', { message: 'initial offline' })
    await settle(100)
    assert.deepEqual(a.statuses, [{ state: 'offline', reason: 'All MQTT relays disconnected' }])
    assert.equal(a.errorsOf('signaling-error').length, 1)
  })

  it('validates options eagerly', () => {
    assert.throws(() => mqttSignaling({ urls: [] }), RangeError)
    assert.throws(() => mqttSignaling({ urls: ['https://x.example'] }), TypeError)
    assert.throws(() => mqttSignaling({ urls: ['not a url'] }), TypeError)
    assert.throws(() => mqttSignaling({ handshakeTimeoutMs: 0 }), RangeError)
    assert.throws(() => mqttSignaling({ password: 'x' }), TypeError)
    assert.throws(() => mqttSignaling({ privateTopic: 'yes' }), TypeError)
    const a = createPeer()
    assert.throws(
      () => mqttSignaling({ urls: ['ws://127.0.0.1:1'], privateTopic: true })(a.discovery),
      /privateTopic requires a room password/
    )
  })
})

// ---------------------------------------------------------------------------------------------
describe('nostrSignaling against the local Nostr relay', () => {
  it('open room: roster, signals both ways, kind 25050 events with the hashed room tag, bye', async (t) => {
    const relay = await startNostrRelay()
    t.after(() => relay.close())
    const a = createPeer()
    const b = createPeer()
    const aStates = []
    const sa = start(
      t,
      observeSignaling(nostrSignaling({ urls: [relay.url] }), (s) => aStates.push(s)),
      a
    )
    const sb = start(t, nostrSignaling({ urls: [relay.url] }), b)
    await mutualRoster(a, b)
    assert.deepEqual(aStates, ['connecting', 'online'])
    await exchangeBothWays(a, sa, b, sb)
    const roomTag = 'mp1_' + namespaceHash('unit-app:unit-room')
    assert.ok(relay.publishedEvents.length > 0)
    for (const ev of relay.publishedEvents) {
      assert.equal(ev.kind, 25050)
      assert.ok([roomTag, roomTag + ':' + a.id, roomTag + ':' + b.id].includes(ev.tags[0][1]))
    }
    sa.close()
    assert.equal(aStates.at(-1), 'closed')
    await waitFor(() => b.roster.length === 0, { message: 'bye removes A' })
    assert.equal(a.errors.length + b.errors.length, 0)
  })

  it('password room: base64url ciphertext and private tags only, encrypted bye', async (t) => {
    const relay = await startNostrRelay()
    t.after(() => relay.close())
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const sa = start(t, nostrSignaling({ urls: [relay.url] }), a)
    const sb = start(t, nostrSignaling({ urls: [relay.url] }), b)
    await mutualRoster(a, b)
    await exchangeBothWays(a, sa, b, sb)
    sa.close()
    await waitFor(() => b.roster.length === 0, { message: 'encrypted bye removes A' })
    const openHash = namespaceHash('unit-app:unit-room')
    assert.ok(relay.publishedEvents.length >= 6)
    for (const ev of relay.publishedEvents) {
      assert.match(ev.tags[0][1], /^mp2_p_[0-9a-f]+(:[0-9a-f-]{36})?$/)
      assert.ok(!ev.tags[0][1].includes(openHash))
      assert.match(ev.content, /^[A-Za-z0-9_-]+$/)
      assert.ok(!ev.content.includes(marker))
    }
    assert.equal(a.errors.length + b.errors.length, 0)
  })

  it('isolation: private tags per password and appId; privateTopic:false wrong password -> one decrypt-failed', async (t) => {
    const relay = await startNostrRelay()
    t.after(() => relay.close())
    const urls = [relay.url]
    const p1 = createPeer({ password: 'pw-1' })
    const p2 = createPeer({ password: 'pw-2' })
    const o1 = createPeer({ appId: 'app-one' })
    const o2 = createPeer({ appId: 'app-two' })
    const w1 = createPeer({ room: 'shared', password: 'right' })
    const w2 = createPeer({ room: 'shared', password: 'wrong' })
    for (const p of [p1, p2, o1, o2]) start(t, nostrSignaling({ urls }), p)
    const sw1 = start(t, nostrSignaling({ urls, privateTopic: false }), w1)
    start(t, nostrSignaling({ urls, privateTopic: false }), w2)
    await waitFor(() => [p1, p2, o1, o2, w1, w2].every((p) => p.state === 'online'))
    await waitFor(() => w1.errors.length + w2.errors.length >= 1, { message: 'decrypt-failed' })
    for (let i = 1; i <= 5; i++) sw1.send(w2.id, offer(i))
    await settle(300)
    for (const p of [p1, p2, o1, o2]) {
      assert.deepEqual(p.roster, [])
      assert.equal(p.errors.length, 0)
    }
    assert.equal(w2.errorsOf('decrypt-failed').length, 1)
    assert.ok(w1.errorsOf('decrypt-failed').length <= 1)
    assert.equal(w2.received.length, 0)
    assert.deepEqual(w2.roster, [])
  })

  it('replays: identical event (event-id dedupe) and re-signed ciphertext/plaintext (mid replay guard) are dropped', async (t) => {
    const relay = await startNostrRelay()
    t.after(() => relay.close())
    for (const password of ['pw', undefined]) {
      const room = 'replay-' + (password ? 'enc' : 'open')
      const a = createPeer({ password, room })
      const b = createPeer({ password, room })
      const sa = start(t, nostrSignaling({ urls: [relay.url] }), a)
      start(t, nostrSignaling({ urls: [relay.url] }), b)
      await mutualRoster(a, b)
      const before = relay.publishedEvents.length
      sa.send(b.id, offer(1))
      await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
      const captured = relay.publishedEvents
        .slice(before)
        .find((ev) => ev.tags[0][1].endsWith(':' + b.id))
      assert.ok(captured)
      const raw = await rawWebSocket(relay.url)
      t.after(() => raw.close())
      raw.send(JSON.stringify(['EVENT', captured]))
      const { secretKey, pubkeyHex } = generateSessionKeypair()
      const resigned = createSignedNostrEvent(
        secretKey,
        pubkeyHex,
        25050,
        captured.tags,
        captured.content
      )
      raw.send(JSON.stringify(['EVENT', resigned]))
      await waitFor(() => relay.publishedEvents.some((ev) => ev.id === resigned.id))
      sa.send(b.id, offer(2))
      await waitFor(() => b.receivedFrom(a.id, 'offer').length >= 2)
      await settle(150)
      assert.deepEqual(
        b.receivedFrom(a.id, 'offer').map((r) => r.signal.attempt),
        [1, 2],
        `replay must not be delivered (${password ? 'encrypted' : 'open'})`
      )
      raw.close()
    }
  })

  it('forged, stale and malformed events are ignored', async (t) => {
    const relay = await startNostrRelay()
    t.after(() => relay.close())
    const b = createPeer({ room: 'forged' })
    const eb = createPeer({ room: 'forged-enc', password: 'pw' })
    start(t, nostrSignaling({ urls: [relay.url] }), b)
    start(t, nostrSignaling({ urls: [relay.url], privateTopic: false }), eb)
    await waitFor(() => b.state === 'online' && eb.state === 'online')
    const tag = 'mp1_' + namespaceHash('unit-app:forged')
    const encTag = 'mp1_' + namespaceHash('unit-app:forged-enc')
    const raw = await rawWebSocket(relay.url)
    t.after(() => raw.close())
    const { secretKey, pubkeyHex } = generateSessionKeypair()
    const from = '11111111-1111-4111-8111-111111111111'
    const body = (extra = {}) =>
      JSON.stringify({
        type: 'signal',
        from,
        to: b.id,
        signal: offer(9),
        mid: 'x:' + Math.random(),
        ts: Date.now(),
        ...extra
      })
    const now = Math.floor(Date.now() / 1000)
    const events = [
      createSignedNostrEvent(
        secretKey,
        pubkeyHex,
        25050,
        [['t', tag + ':' + b.id]],
        body(),
        now - 600
      ),
      createSignedNostrEvent(secretKey, pubkeyHex, 1, [['t', tag + ':' + b.id]], body()),
      createSignedNostrEvent(secretKey, pubkeyHex, 25050, [['t', 'mp1_other:' + b.id]], body()),
      createSignedNostrEvent(
        secretKey,
        pubkeyHex,
        25050,
        [['t', tag + ':' + b.id]],
        body({ from: b.id })
      ),
      createSignedNostrEvent(secretKey, pubkeyHex, 25050, [['t', tag + ':' + b.id]], '{not json'),
      {
        ...createSignedNostrEvent(secretKey, pubkeyHex, 25050, [['t', tag + ':' + b.id]], body()),
        sig: '0'.repeat(128)
      },
      createSignedNostrEvent(secretKey, pubkeyHex, 25050, [['t', encTag]], '!!!not-base64!!!'),
      createSignedNostrEvent(secretKey, pubkeyHex, 25050, [['t', encTag]], 'A'.repeat(64))
    ]
    for (const ev of events) raw.send(JSON.stringify(['EVENT', ev]))
    const valid = createSignedNostrEvent(
      secretKey,
      pubkeyHex,
      25050,
      [['t', tag + ':' + b.id]],
      body()
    )
    raw.send(JSON.stringify(['EVENT', valid]))
    await waitFor(() => b.received.length >= 1, { message: 'valid forged-free event' })
    await settle(150)
    assert.equal(b.received.length, 1, 'only the well-formed, fresh, correctly signed event')
    assert.equal(b.received[0].from, from)
    assert.equal(
      eb.errorsOf('decrypt-failed').length,
      1,
      'bad ciphertext -> one throttled decrypt-failed'
    )
    assert.equal(eb.received.length, 0)
  })

  it('clock-skewed encrypted events raise clock-skew and are not delivered', async (t) => {
    const relay = await startNostrRelay()
    t.after(() => relay.close())
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const sa = start(t, nostrSignaling({ urls: [relay.url] }), a)
    start(t, nostrSignaling({ urls: [relay.url] }), b)
    await mutualRoster(a, b)
    withClockOffset(90_000, () => sa.send(b.id, offer(1)))
    await waitFor(() => b.errorsOf('clock-skew').length === 1, { message: 'clock-skew' })
    sa.send(b.id, offer(2))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
    assert.deepEqual(
      b.receivedFrom(a.id, 'offer').map((r) => r.signal.attempt),
      [2]
    )
    assert.match(b.errorsOf('clock-skew')[0].message, /Nostr/)
  })

  it('multi-relay: the same event via two relays is delivered once; one relay dying keeps the session online', async (t) => {
    const [r1, r2] = await Promise.all([startNostrRelay(), startNostrRelay()])
    t.after(() => Promise.all([r1.close(), r2.close()]))
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const sa = start(t, nostrSignaling({ urls: [r1.url, r2.url] }), a)
    start(t, nostrSignaling({ urls: [r1.url, r2.url] }), b)
    await mutualRoster(a, b)
    sa.send(b.id, offer(1))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
    await settle(200)
    assert.equal(b.receivedFrom(a.id, 'offer').length, 1)
    assert.ok(r1.publishedEvents.some((ev) => ev.tags[0][1].endsWith(':' + b.id)))
    assert.ok(r2.publishedEvents.some((ev) => ev.tags[0][1].endsWith(':' + b.id)))
    await r1.close()
    await settle(150)
    assert.equal(a.state, 'online', 'one live relay keeps the session online')
    sa.send(b.id, offer(2))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length === 2)
    await r2.close()
    await waitFor(() => a.state === 'offline')
    assert.deepEqual(a.statuses.at(-1), {
      state: 'offline',
      reason: 'All Nostr relays disconnected'
    })
    assert.equal(a.errorsOf('signaling-error').length, 1)
  })

  it('validates options eagerly', () => {
    assert.throws(() => nostrSignaling({ urls: [] }), RangeError)
    assert.throws(() => nostrSignaling({ urls: ['http://x.example'] }), TypeError)
    assert.throws(() => nostrSignaling({ appId: 'has space' }), TypeError)
    assert.throws(() => nostrSignaling({ handshakeTimeoutMs: -1 }), RangeError)
    assert.throws(() => nostrSignaling({ encrypt: true }), TypeError)
  })
})

// ---------------------------------------------------------------------------------------------
describe('wsSignaling / optionalWsSignaling against a ws-worker-protocol relay', () => {
  it('open room: server roster, plain signals both ways, close() sends leave and never reconnects', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())
    const a = createPeer()
    const b = createPeer()
    const aStates = []
    const sa = start(
      t,
      observeSignaling(wsSignaling(relay.url), (s) => aStates.push(s)),
      a
    )
    const sb = start(t, wsSignaling(relay.url), b)
    await mutualRoster(a, b)
    assert.deepEqual(aStates, ['connecting', 'online'])
    await exchangeBothWays(a, sa, b, sb)
    const roomKey = namespaceHash('unit-app:unit-room')
    assert.ok(relay.queryRooms.every((r) => r === roomKey))
    const joins = relay.frames.filter((f) => f.msg.type === 'join')
    assert.deepEqual(new Set(joins.map((f) => f.msg.id)), new Set([a.id, b.id]))
    const signals = relay.frames.filter((f) => f.msg.type === 'signal')
    assert.ok(signals.every((f) => f.msg.signal && f.msg.box === undefined))

    sa.close()
    assert.equal(aStates.at(-1), 'closed')
    await waitFor(() => b.roster.length === 0, { message: 'leave removes A' })
    assert.ok(relay.frames.some((f) => f.id === a.id && f.msg.type === 'leave'))
    assert.equal(sa.send(b.id, offer()), false)
    const upgrades = relay.upgrades
    await sleep(800)
    assert.equal(relay.upgrades, upgrades, 'closed session never reconnects')
    assert.equal(a.errors.length + b.errors.length, 0)
  })

  it('password room: p2_ private room key, box-only frames, signals both ways', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const sa = start(t, wsSignaling(relay.url), a)
    const sb = start(t, wsSignaling(relay.url), b)
    await mutualRoster(a, b)
    await exchangeBothWays(a, sa, b, sb)
    const openKey = namespaceHash('unit-app:unit-room')
    assert.equal(new Set(relay.queryRooms).size, 1)
    assert.match(relay.queryRooms[0], /^p2_[0-9a-f]+$/)
    assert.notEqual(relay.queryRooms[0], openKey)
    for (const f of relay.frames.filter((x) => x.msg.type === 'join')) {
      assert.equal(f.msg.room, relay.queryRooms[0])
    }
    const signals = relay.frames.filter((f) => f.msg.type === 'signal')
    assert.equal(signals.length, 3)
    for (const f of signals) {
      assert.equal(f.msg.signal, undefined)
      assert.match(f.msg.box, /^[A-Za-z0-9_-]+$/)
      assert.ok(!f.msg.box.includes(marker))
    }
    assert.equal(a.errors.length + b.errors.length, 0)
  })

  it('isolation: different passwords use different private room keys; privateTopic:false -> one decrypt-failed', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())
    const p1 = createPeer({ password: 'pw-1' })
    const p2 = createPeer({ password: 'pw-2' })
    start(t, wsSignaling(relay.url), p1)
    start(t, wsSignaling(relay.url), p2)
    const w1 = createPeer({ room: 'shared', password: 'right' })
    const w2 = createPeer({ room: 'shared', password: 'wrong' })
    const sw1 = start(t, wsSignaling(relay.url, { privateTopic: false }), w1)
    start(t, wsSignaling(relay.url, { privateTopic: false }), w2)
    await mutualRoster(w1, w2) // server roster is shared when the room key is name-derived
    for (let i = 1; i <= 5; i++) sw1.send(w2.id, offer(i))
    await waitFor(() => w2.errorsOf('decrypt-failed').length === 1, { message: 'decrypt-failed' })
    await waitFor(() => relay.forwarded.filter((f) => f.to === w2.id).length === 5)
    await settle(150)
    assert.equal(w2.errorsOf('decrypt-failed').length, 1, 'throttled')
    assert.equal(w2.received.length, 0)
    await waitFor(() => p1.state === 'online' && p2.state === 'online')
    assert.deepEqual(p1.roster, [])
    assert.deepEqual(p2.roster, [])
    assert.equal(new Set(relay.queryRooms).size, 3)
  })

  it('password room rejects plaintext, malformed, and undecodable frames with decrypt-failed', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())
    relay.setForwardVerbatim(true)
    const roomKey = namespaceHash('unit-app:inject')
    const variants = [
      [{ signal: offer(1) }, /unencrypted/],
      [{ box: 'A'.repeat(40), signal: offer(1) }, /malformed/],
      [{ box: '!!!' }, /decode/],
      [{ box: 'A'.repeat(64) }, /decrypt/]
    ]
    for (const [extra, pattern] of variants) {
      const b = createPeer({ room: 'inject', password: 'pw' })
      start(t, wsSignaling(relay.url, { privateTopic: false }), b)
      await waitFor(() => b.state === 'online')
      const raw = await rawWebSocket(`${relay.url}?room=${roomKey}`)
      const rawId = '22222222-2222-4222-8222-222222222222'
      raw.send(JSON.stringify({ type: 'join', room: roomKey, id: rawId }))
      await waitFor(() => b.roster.includes(rawId))
      // The relay forwards only signal/box as given (the worker would drop some of these; the client must too).
      raw.send(JSON.stringify({ type: 'signal', to: b.id, ...extra }))
      await waitFor(() => b.errorsOf('decrypt-failed').length === 1, { message: String(pattern) })
      assert.match(b.errorsOf('decrypt-failed')[0].message, pattern)
      assert.equal(b.received.length, 0)
      raw.close()
      await waitFor(() => !b.roster.includes(rawId))
    }
  })

  it('replayed box frames are dropped; clock-skewed boxes raise clock-skew', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())
    const rec = recordingWebSocket()
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const sa = start(t, wsSignaling(relay.url, { WebSocket: rec.WebSocket }), a)
    start(t, wsSignaling(relay.url), b)
    await mutualRoster(a, b)
    sa.send(b.id, offer(1))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
    const captured = rec.sent.filter((f) => JSON.parse(f.data).type === 'signal').at(-1)
    captured.socket.sendRaw(captured.data)
    captured.socket.sendRaw(captured.data)
    withClockOffset(5 * 60_000, () => sa.send(b.id, offer(2)))
    sa.send(b.id, offer(3))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length >= 2)
    await waitFor(() => b.errorsOf('clock-skew').length === 1, { message: 'clock-skew' })
    await settle(100)
    assert.deepEqual(
      b.receivedFrom(a.id, 'offer').map((r) => r.signal.attempt),
      [1, 3]
    )
    assert.equal(
      relay.forwarded.filter((f) => f.to === b.id).length,
      5,
      'relay did forward the replays'
    )
    assert.match(b.errorsOf('clock-skew')[0].message, /WebSocket/)
  })

  it('missed pong -> offline + signaling-error, then reconnects online and re-joins the roster', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())
    const a = createPeer()
    const b = createPeer()
    const sa = start(t, wsSignaling(relay.url, { pingIntervalMs: 80 }), a)
    start(t, wsSignaling(relay.url, { pingIntervalMs: 80 }), b)
    await mutualRoster(a, b)
    relay.setRespondToPing(false)
    await waitFor(() => a.state === 'offline' && b.state === 'offline', { message: 'pong timeout' })
    assert.equal(a.statuses.at(-1).reason, 'WebSocket signaling disconnected')
    assert.equal(a.errorsOf('signaling-error').length, 1)
    relay.setRespondToPing(true)
    await waitFor(() => a.state === 'online' && b.state === 'online', {
      timeout: 4_000,
      message: 'reconnect'
    })
    assert.deepEqual(
      a.statuses.map((s) => s.state),
      ['online', 'offline', 'online']
    )
    await mutualRoster(a, b)
    sa.send(b.id, offer(1))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
  })

  it('server close code is reported without server-supplied reason text; close() during backoff stops reconnects', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())
    const a = createPeer()
    const sa = start(t, wsSignaling(relay.url), a)
    await waitFor(() => a.state === 'online')
    relay.dropAll(4001, 'untrusted-server-text')
    await waitFor(() => a.state === 'offline')
    assert.deepEqual(a.statuses.at(-1), {
      state: 'offline',
      reason: 'WebSocket signaling disconnected (4001)'
    })
    assert.equal(
      a.errorsOf('signaling-error')[0].message,
      'WebSocket signaling disconnected (4001)'
    )
    assert.ok(!JSON.stringify(a.statuses).includes('untrusted'))
    await waitFor(() => a.state === 'online', { timeout: 3_000, message: 'auto reconnect' })
    assert.equal(relay.upgrades, 2)
    relay.dropAll(4001)
    await waitFor(() => a.state === 'offline')
    sa.close()
    await sleep(1_200)
    assert.equal(relay.upgrades, 2, 'no reconnect after close()')
  })

  it('handshake timeout reason, reconnect:false stays offline; refused URL keeps reconnecting until close()', async (t) => {
    const hang = await startHangingServer()
    t.after(() => hang.close())
    const a = createPeer()
    start(
      t,
      wsSignaling(hang.url, {
        handshakeTimeoutMs: 120,
        reconnect: false,
        WebSocket: BrowserLikeWebSocket
      }),
      a
    )
    await waitFor(() => a.state === 'offline')
    assert.deepEqual(a.statuses, [
      { state: 'offline', reason: 'WebSocket signaling handshake timed out' }
    ])
    await sleep(100)
    const connections = hang.connections // undici may open one extra TCP connection while aborting
    await sleep(700)
    assert.equal(hang.connections, connections, 'reconnect:false never retries')
    assert.equal(a.statuses.length, 1)

    const rec = recordingWebSocket()
    const b = createPeer()
    const sb = start(t, wsSignaling(await refusedUrl('/ws'), { WebSocket: rec.WebSocket }), b)
    await waitFor(() => b.state === 'offline')
    assert.equal(b.statuses.at(-1).reason, 'WebSocket signaling connection failed')
    await waitFor(() => rec.sockets.length >= 2, { timeout: 2_000, message: 'reconnect attempt' })
    assert.equal(b.statuses.length, 1, 'offline reported once across failed retries')
    assert.equal(b.errorsOf('signaling-error').length, 1)
    sb.close()
    const n = rec.sockets.length
    await sleep(1_200)
    assert.equal(rec.sockets.length, n)
  })

  it('optionalWsSignaling reports closed (no signaling-error) and never reconnects', async (t) => {
    const relay = await startWsRelay()
    t.after(() => relay.close())

    const rec = recordingWebSocket()
    const refused = createPeer()
    start(t, optionalWsSignaling(await refusedUrl('/ws'), { WebSocket: rec.WebSocket }), refused)
    await waitFor(() => refused.state === 'closed')
    assert.deepEqual(refused.statuses, [
      { state: 'closed', reason: 'WebSocket signaling connection failed' }
    ])

    const live = createPeer()
    const sLive = start(t, optionalWsSignaling(relay.url, { pingIntervalMs: 60 }), live)
    await waitFor(() => live.state === 'online')
    relay.dropAll(4002, 'quota')
    await waitFor(() => live.state === 'closed')
    assert.equal(live.statuses.at(-1).reason, 'WebSocket signaling disconnected (4002)')
    assert.equal(sLive.send(refused.id, offer()), false)

    relay.setRejectUpgrades(true)
    const rejected = createPeer()
    start(t, optionalWsSignaling(relay.url, { WebSocket: BrowserLikeWebSocket }), rejected)
    await waitFor(() => rejected.state === 'closed')
    assert.equal(rejected.statuses.at(-1).reason, 'WebSocket signaling connection failed')

    const upgrades = relay.upgrades
    await sleep(1_000)
    assert.equal(relay.upgrades, upgrades, 'optional adapter never reconnects')
    assert.equal(rec.sockets.length, 1)
    for (const p of [refused, live, rejected]) {
      assert.equal(p.errors.length, 0, 'optional adapter suppresses signaling-error')
      assert.equal(p.statuses.filter((s) => s.state === 'closed').length, 1)
    }
  })

  it('validates options eagerly', () => {
    assert.throws(() => wsSignaling('http://x.example/ws'), TypeError)
    assert.throws(() => wsSignaling(''), TypeError)
    assert.throws(() => wsSignaling('ws://x.example/ws', { pingIntervalMs: 0 }), RangeError)
    assert.throws(
      () => optionalWsSignaling('ws://x.example/ws', { handshakeTimeoutMs: 1.5 }),
      RangeError
    )
    assert.throws(() => wsSignaling('ws://x.example/ws', { wsEncrypt: true }), TypeError)
    assert.throws(() => wsSignaling('ws://x.example/ws', { WebSocket: 'nope' }), TypeError)
  })
})

// ---------------------------------------------------------------------------------------------
describe('publicSignaling over live ws + mqtt + nostr', () => {
  it('dedupes wsUrls, unions rosters, dedupes ICE across transports, close() removes the peer everywhere', async (t) => {
    const [relay, broker, nostr] = await Promise.all([
      startWsRelay(),
      startMqttBroker(),
      startNostrRelay()
    ])
    t.after(() => Promise.all([relay.close(), broker.close(), nostr.close()]))
    const rec = recordingWebSocket()
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const common = { mqtt: [broker.url], nostr: [nostr.url], localTabs: false }
    const sa = start(
      t,
      publicSignaling({
        ...common,
        wsUrls: [relay.url, relay.url, relay.url.replace('ws://', 'WS://')],
        WebSocket: rec.WebSocket
      }),
      a
    )
    const sb = start(t, publicSignaling({ ...common, wsUrls: relay.url }), b)
    await mutualRoster(a, b)
    assert.equal(sa.trickle, true)
    assert.equal(sa.canReach(b.id), true)
    await waitFor(() => relay.rooms.size === 1 && [...relay.rooms.values()][0].size === 2)
    assert.equal(
      rec.sockets.filter((s) => s.recordedUrl.startsWith(relay.url)).length,
      1,
      'duplicate wsUrls collapse into one socket'
    )
    // Let every child see the peer so a send fans out over all three transports.
    await settle(300)
    sa.send(b.id, ice(1, 'candidate:x1', 'candidate:x2'))
    sa.send(b.id, ice(1, 'candidate:x1', 'candidate:x2'))
    await waitFor(() => b.receivedFrom(a.id, 'ice').length >= 1)
    await settle(300)
    const delivered = b
      .receivedFrom(a.id, 'ice')
      .flatMap((r) => r.signal.candidates.map((c) => c.candidate))
    assert.deepEqual(
      delivered.sort(),
      ['candidate:x1', 'candidate:x2'],
      'ICE deduped across children'
    )
    sb.send(a.id, answer(1))
    await waitFor(() => a.receivedFrom(b.id, 'answer').length >= 1)
    assert.equal(a.errors.length + b.errors.length, 0)
    sa.close()
    await waitFor(() => b.roster.length === 0, { message: 'A removed from union roster' })
    assert.equal(b.state, 'online')
  })

  it('onTransportChange: frozen events per transport (incl. tabs), callback throw isolated, closed once each', async (t) => {
    const [relay, broker, nostr] = await Promise.all([
      startWsRelay(),
      startMqttBroker(),
      startNostrRelay()
    ])
    t.after(() => Promise.all([relay.close(), broker.close(), nostr.close()]))
    const { FakeBroadcastChannel } = createFakeBroadcastChannelEnv()
    const events = []
    const reported = []
    const prevReportError = globalThis.reportError
    globalThis.reportError = (err) => reported.push(err)
    t.after(() => {
      globalThis.reportError = prevReportError
    })
    await withBroadcastChannel(FakeBroadcastChannel, async () => {
      const a = createPeer()
      let threw = false
      const session = publicSignaling({
        wsUrls: [relay.url],
        mqtt: [broker.url],
        nostr: [nostr.url],
        onTransportChange(ev) {
          events.push(ev)
          if (!threw) {
            threw = true
            throw new Error('intentional observer failure')
          }
        }
      })(a.discovery)
      try {
        await waitFor(
          () =>
            ['ws', 'mqtt', 'nostr', 'tabs'].every((k) =>
              events.some((e) => e.transport === k && e.state === 'online')
            ),
          { message: 'all transports online' }
        )
        assert.equal(a.state, 'online')
      } finally {
        session.close()
      }
    })
    assert.equal(reported.length, 1)
    assert.ok(events.every((e) => Object.isFrozen(e)))
    assert.equal(events.find((e) => e.transport === 'ws' && e.state === 'online').url, relay.url)
    assert.equal(events.find((e) => e.transport === 'mqtt').url, undefined)
    const closed = {}
    for (const e of events)
      if (e.state === 'closed') closed[e.transport] = (closed[e.transport] ?? 0) + 1
    assert.deepEqual(closed, { ws: 1, mqtt: 1, nostr: 1, tabs: 1 })
  })

  it('all transports dead -> offline exactly once with exactly one signaling-error', async (t) => {
    const a = createPeer()
    const dead = await refusedUrl()
    start(
      t,
      publicSignaling({
        wsUrls: [dead],
        mqtt: [dead],
        nostr: [dead],
        localTabs: false,
        wsHandshakeTimeoutMs: 300,
        handshakeTimeoutMs: 300,
        WebSocket: BrowserLikeWebSocket
      }),
      a
    )
    await waitFor(() => a.state === 'offline', { message: 'aggregate offline' })
    await settle(400)
    assert.equal(a.statuses.filter((s) => s.state === 'offline').length, 1)
    assert.deepEqual(
      a.errors.map((e) => e.code),
      ['signaling-error']
    )
    assert.ok(a.errors[0].message.length > 0)
  })

  it('dead/hung/1008-rejected ws URLs close silently with sanitized reasons while MQTT carries the room', async (t) => {
    const broker = await startMqttBroker()
    t.after(() => broker.close())
    const dead = await refusedUrl('/ws')
    class MockWS {
      constructor(url, protocols) {
        if (url.includes('hang.invalid')) {
          this.readyState = 0
          this.close = () => {
            this.readyState = 3
            setTimeout(() => this.onclose?.({ code: 1006, reason: '' }), 0)
          }
          return
        }
        if (url.includes('reject1008.invalid')) {
          this.readyState = 0
          this.close = () => {}
          setTimeout(() => {
            this.readyState = 3
            this.onclose?.({ code: 1008, reason: 'untrusted-server-text' })
          }, 15)
          return
        }
        return protocols !== undefined
          ? new BrowserLikeWebSocket(url, protocols)
          : new BrowserLikeWebSocket(url)
      }
    }
    const events = []
    const a = createPeer()
    start(
      t,
      publicSignaling({
        wsUrls: ['wss://hang.invalid/ws', 'wss://reject1008.invalid/ws', dead],
        wsHandshakeTimeoutMs: 80,
        mqtt: [broker.url],
        nostr: false,
        localTabs: false,
        WebSocket: MockWS,
        onTransportChange: (ev) => events.push(ev)
      }),
      a
    )
    await waitFor(
      () =>
        events.filter((e) => e.transport === 'ws' && e.state === 'closed').length === 3 &&
        events.some((e) => e.transport === 'mqtt' && e.state === 'online'),
      { message: 'ws closed + mqtt online' }
    )
    const reason = (u) => events.find((e) => e.url === u && e.state === 'closed').reason
    assert.equal(reason('wss://hang.invalid/ws'), 'WebSocket signaling handshake timed out')
    assert.equal(
      reason('wss://reject1008.invalid/ws'),
      'WebSocket signaling connection failed (1008)'
    )
    assert.equal(reason(dead), 'WebSocket signaling connection failed')
    assert.ok(!JSON.stringify(events).includes('untrusted'))
    assert.equal(a.state, 'online')
    assert.equal(a.errors.length, 0)
  })

  it('wrong passwords across ws + mqtt + nostr (privateTopic:false) yield at most one decrypt-failed per peer', async (t) => {
    const [relay, broker, nostr] = await Promise.all([
      startWsRelay(),
      startMqttBroker(),
      startNostrRelay()
    ])
    t.after(() => Promise.all([relay.close(), broker.close(), nostr.close()]))
    const opts = {
      wsUrls: [relay.url],
      mqtt: [broker.url],
      nostr: [nostr.url],
      localTabs: false,
      privateTopic: false
    }
    const a = createPeer({ password: 'one' })
    const b = createPeer({ password: 'two' })
    const sa = start(t, publicSignaling(opts), a)
    start(t, publicSignaling(opts), b)
    await waitFor(() => a.state === 'online' && b.state === 'online')
    await waitFor(() => a.errors.length + b.errors.length >= 1, { message: 'decrypt-failed' })
    await waitFor(() => b.roster.includes(a.id) && a.roster.includes(b.id), {
      message: 'ws roster'
    })
    for (let i = 1; i <= 3; i++) sa.send(b.id, offer(i))
    await settle(400)
    assert.ok(a.errorsOf('decrypt-failed').length <= 1)
    assert.equal(b.errorsOf('decrypt-failed').length, 1)
    assert.equal(b.received.length, 0)
    assert.equal(a.errorsOf('signaling-error').length + b.errorsOf('signaling-error').length, 0)
  })

  it('validates options eagerly', () => {
    assert.throws(() => publicSignaling({ mqtt: false, nostr: false }), RangeError)
    assert.throws(() => publicSignaling({ mqtt: [] }), RangeError)
    assert.throws(() => publicSignaling({ wsUrls: '' }), TypeError)
    assert.throws(() => publicSignaling({ wsUrls: {} }), TypeError)
    assert.throws(
      () =>
        publicSignaling({ wsUrls: Array.from({ length: 9 }, (_, i) => `wss://r${i}.example/ws`) }),
      RangeError
    )
    assert.throws(() => publicSignaling({ localTabs: 'yes' }), TypeError)
    assert.throws(() => publicSignaling({ appId: '' }), TypeError)
    assert.throws(() => publicSignaling({ onTransportChange: 1 }), TypeError)
    assert.throws(() => publicSignaling({ mqtt: 'yes' }), TypeError)
    assert.throws(() => publicSignaling({ nostr: 'yes' }), TypeError)
    assert.throws(() => publicSignaling([]), TypeError)
    assert.equal(typeof publicSignaling({ wsUrls: [], localTabs: false }), 'function')
  })
})

// ---------------------------------------------------------------------------------------------
function scriptedChild({ trickle = true } = {}) {
  const h = { d: undefined, sent: [], closed: 0 }
  h.adapter = (d) => {
    h.d = d
    return {
      trickle,
      send(to, signal) {
        h.sent.push({ to, signal })
        return true
      },
      close() {
        h.closed++
      }
    }
  }
  return h
}

describe('combineSignaling', () => {
  const x = '33333333-3333-4333-8333-333333333333'
  const y = '44444444-4444-4444-8444-444444444444'

  it('unions rosters of online children, routes to the child listing the peer, drops entries of offline children', () => {
    const c1 = scriptedChild()
    const c2 = scriptedChild()
    const p = createPeer()
    const s = combineSignaling(c1.adapter, c2.adapter)(p.discovery)
    assert.equal(p.statuses.length, 0, 'still connecting')
    c1.d.status('online')
    c1.d.roster([x])
    c2.d.roster([y]) // c2 still connecting: not reachable yet
    assert.deepEqual(p.roster, [x])
    c2.d.status('online')
    assert.deepEqual(new Set(p.roster), new Set([x, y]))
    assert.equal(s.send(y, offer()), true)
    assert.deepEqual(
      c2.sent.map((m) => m.to),
      [y]
    )
    assert.equal(c1.sent.length, 0)
    assert.equal(s.send('55555555-5555-4555-8555-555555555555', offer()), false)
    c2.d.status('offline')
    assert.deepEqual(p.roster, [x])
    assert.equal(s.canReach(y), false)
    assert.equal(p.state, 'online', 'one online child keeps the aggregate online')
    c1.d.status('offline', 'c1 down')
    assert.deepEqual(p.roster, [])
    assert.deepEqual(p.statuses.at(-1), { state: 'offline', reason: 'c1 down' })
    c1.d.status('online')
    assert.deepEqual(
      p.statuses.map((st) => st.state),
      ['online', 'offline', 'online']
    )
    c1.d.receive(x, offer(2)) // a signal from an unlisted peer re-adds it
    assert.deepEqual(p.roster, [x])
    s.close()
    assert.equal(c1.closed + c2.closed, 2)
    assert.equal(s.send(x, offer()), false)
    assert.equal(s.canReach(x), false)
  })

  it('aggregate status: connecting while any child connects, closed only when all closed', () => {
    const c1 = scriptedChild()
    const c2 = scriptedChild()
    const p = createPeer()
    combineSignaling(c1.adapter, c2.adapter)(p.discovery)
    c1.d.status('offline')
    assert.equal(p.state, undefined, 'c2 still connecting')
    c2.d.status('offline')
    assert.equal(p.state, 'offline')
    c1.d.status('closed')
    assert.equal(p.state, 'offline')
    c2.d.status('closed')
    assert.equal(p.state, 'closed')
  })

  it('buffers synchronous events during construction and replays them in order', () => {
    const p = createPeer()
    const eager = (d) => {
      d.status('online')
      d.roster([x])
      d.receive(x, offer(1))
      d.error('decrypt-failed', 'bad box')
      d.error('signaling-error', 'child error')
      return { trickle: true, send: () => true, close() {} }
    }
    const other = scriptedChild({ trickle: false })
    const s = combineSignaling(eager, other.adapter)(p.discovery)
    assert.equal(s.trickle, false, 'trickle only when every child trickles')
    assert.deepEqual(p.statuses, [{ state: 'online', reason: undefined }])
    assert.deepEqual(p.roster, [x])
    assert.deepEqual(p.received, [{ from: x, signal: offer(1) }])
    assert.deepEqual(
      p.errors.map((e) => e.code),
      ['decrypt-failed', 'signaling-error']
    )
  })

  it('dedupes ICE candidates across children but not offers; throttles decrypt-failed across children', () => {
    const c1 = scriptedChild()
    const c2 = scriptedChild()
    const p = createPeer()
    combineSignaling(c1.adapter, c2.adapter)(p.discovery)
    c1.d.status('online')
    c2.d.status('online')
    c1.d.receive(x, ice(1, 'cand-1', 'cand-2'))
    c2.d.receive(x, ice(1, 'cand-2', 'cand-3'))
    c2.d.receive(x, ice(1, 'cand-1'))
    c1.d.receive(x, offer(1))
    c2.d.receive(x, offer(1))
    assert.deepEqual(
      p.received.map((r) =>
        r.signal.kind === 'ice' ? r.signal.candidates.map((c) => c.candidate) : r.signal.kind
      ),
      [['cand-1', 'cand-2'], ['cand-3'], 'offer', 'offer']
    )
    c1.d.error('decrypt-failed', 'one')
    c2.d.error('decrypt-failed', 'two')
    c2.d.error('clock-skew', 'skew')
    assert.deepEqual(
      p.errors.map((e) => e.code),
      ['decrypt-failed', 'clock-skew']
    )
  })

  it('spoofed high-attempt ICE (and attempt-table flooding) cannot blackhole a later real attempt', () => {
    const c1 = scriptedChild()
    const c2 = scriptedChild()
    const p = createPeer()
    combineSignaling(c1.adapter, c2.adapter)(p.discovery)
    c1.d.status('online')
    c2.d.status('online')
    c1.d.receive(x, ice(0x7fffffff, ''))
    c2.d.receive(x, ice(5, 'candidate:1'))
    for (let a = 100; a < 110; a++) c1.d.receive(x, ice(a, 'candidate:1'))
    c2.d.receive(x, ice(6, 'candidate:1'))
    c1.d.receive(x, ice(6, 'candidate:1'))
    const attempts = p.received.map((r) => r.signal.attempt)
    assert.deepEqual(attempts.slice(0, 2), [0x7fffffff, 5])
    assert.equal(attempts.at(-1), 6)
    assert.equal(
      attempts.filter((a) => a === 6).length,
      1,
      'duplicate of the real attempt is still deduped'
    )
  })

  it('a child throwing during construction closes the already-started siblings and rethrows', () => {
    const c1 = scriptedChild()
    const boom = () => {
      throw new Error('child boom')
    }
    assert.throws(() => combineSignaling(c1.adapter, boom)(createPeer().discovery), /child boom/)
    assert.equal(c1.closed, 1)
    assert.throws(() => combineSignaling(), RangeError)
    assert.throws(() => combineSignaling(c1.adapter, 'x'), TypeError)
    assert.equal(combineSignaling(c1.adapter), c1.adapter)
  })

  it('real mqtt + nostr children: roster union survives one transport dying; sends keep flowing', async (t) => {
    const [broker, relay] = await Promise.all([startMqttBroker(), startNostrRelay()])
    t.after(() => Promise.all([broker.close(), relay.close()]))
    const adapter = () =>
      combineSignaling(mqttSignaling({ urls: [broker.url] }), nostrSignaling({ urls: [relay.url] }))
    const a = createPeer({ password: 'pw' })
    const b = createPeer({ password: 'pw' })
    const sa = start(t, adapter(), a)
    start(t, adapter(), b)
    await mutualRoster(a, b)
    await settle(200)
    sa.send(b.id, ice(1, 'candidate:z'))
    await waitFor(() => b.receivedFrom(a.id, 'ice').length === 1)
    await relay.close()
    await waitFor(() => a.errorsOf('signaling-error').length === 1, {
      message: 'nostr child error'
    })
    assert.equal(a.state, 'online')
    assert.deepEqual(a.roster, [b.id], 'peer still reachable via mqtt')
    sa.send(b.id, offer(1))
    await waitFor(() => b.receivedFrom(a.id, 'offer').length === 1)
  })
})

// ---------------------------------------------------------------------------------------------
describe('withLocalTabs / tabSignaling over a fake BroadcastChannel', () => {
  function scriptedPrimary(initial) {
    const h = scriptedChild()
    const inner = h.adapter
    h.calls = 0
    h.adapter = (d) => {
      h.calls++
      const s = inner(d)
      if (initial) d.status(initial, 'no-internet')
      h.session = s
      return s
    }
    return h
  }

  it('tabs connect and route signals while the primary is offline; aggregate status follows the primary', async (t) => {
    const { FakeBroadcastChannel } = createFakeBroadcastChannelEnv()
    await withBroadcastChannel(FakeBroadcastChannel, async () => {
      const pa = scriptedPrimary('offline')
      const pb = scriptedPrimary('offline')
      const a = createPeer()
      const b = createPeer()
      const tabStates = []
      const sa = start(t, withLocalTabs(pa.adapter, { onTabsState: (s) => tabStates.push(s) }), a)
      const sb = start(t, withLocalTabs(pb.adapter), b)
      await mutualRoster(a, b)
      assert.equal(a.state, 'offline')
      assert.equal(a.statuses.at(-1).reason, 'no-internet')
      assert.equal(sa.canReach(b.id), true)
      await exchangeBothWays(a, sa, b, sb)
      assert.equal(pa.sent.length + pb.sent.length, 0, 'signals went over tabs')
      pa.d.status('online')
      assert.equal(a.state, 'online')
      sa.close()
      await waitFor(() => b.roster.length === 0, { message: 'tab bye' })
      assert.deepEqual(tabStates, ['connecting', 'online', 'closed'])
      assert.equal(pa.closed, 1)
    })
  })

  it('falls back to the primary alone when BroadcastChannel throws SecurityError or is missing', async () => {
    class ThrowingBC {
      constructor() {
        throw new DOMException('Blocked', 'SecurityError')
      }
    }
    for (const Ctor of [ThrowingBC, undefined]) {
      await withBroadcastChannel(Ctor, async () => {
        const primary = scriptedPrimary('online')
        const p = createPeer()
        const session = withLocalTabs(primary.adapter)(p.discovery)
        assert.equal(primary.calls, 1)
        assert.equal(session, primary.session, 'primary session returned as-is')
        assert.deepEqual(p.statuses, [{ state: 'online', reason: 'no-internet' }])
        session.close()
      })
    }
  })

  it('a channel that fails after the probe reports tabs offline without surfacing signaling-error', async (t) => {
    const { FakeBroadcastChannel } = createFakeBroadcastChannelEnv()
    class ProbeOnlyBC extends FakeBroadcastChannel {
      constructor(name) {
        if (name !== 'meshpost/probe') throw new DOMException('Blocked', 'SecurityError')
        super(name)
      }
    }
    await withBroadcastChannel(ProbeOnlyBC, async () => {
      const primary = scriptedPrimary()
      const p = createPeer()
      const tabStates = []
      start(t, withLocalTabs(primary.adapter, { onTabsState: (s, r) => tabStates.push([s, r]) }), p)
      await waitFor(() => tabStates.some(([s]) => s === 'offline'))
      assert.deepEqual(tabStates.at(-1), ['offline', 'BroadcastChannel unavailable'])
      assert.equal(p.errors.length, 0)
      assert.equal(p.state, undefined, 'aggregate follows the still-connecting primary')
      primary.d.status('online')
      assert.equal(p.state, 'online')
    })
  })

  it('password tabs: private channel, ciphertext-only messages, replays dropped, encrypted bye', async (t) => {
    const env = createFakeBroadcastChannelEnv()
    await withBroadcastChannel(env.FakeBroadcastChannel, async () => {
      const a = createPeer({ password: 'pw' })
      const b = createPeer({ password: 'pw' })
      const sa = start(t, tabSignaling(), a)
      const sb = start(t, tabSignaling(), b)
      await mutualRoster(a, b)
      await exchangeBothWays(a, sa, b, sb)
      for (const { name, data } of env.posted) {
        assert.match(name, /^meshpost\/2\/tabs\/p\/[0-9a-f]+$/)
        assert.equal(data.v, 1)
        assert.ok(data.box instanceof Uint8Array)
        assert.deepEqual(
          Object.keys(data).filter((k) => !['v', 'to', 'box'].includes(k)),
          []
        )
        assert.ok(!Buffer.from(data.box).toString('latin1').includes(marker))
      }
      const captured = env.posted.filter((m) => m.data.to === b.id).at(-1)
      const injector = new env.FakeBroadcastChannel(captured.name)
      injector.postMessage(captured.data)
      injector.postMessage(captured.data)
      sa.send(b.id, ice(2, 'candidate:fresh'))
      await waitFor(() => b.receivedFrom(a.id, 'ice').length === 1)
      await settle(100)
      assert.equal(
        b.receivedFrom(a.id, 'offer').length,
        1,
        'replayed ciphertexts are not re-delivered'
      )
      assert.equal(b.received.length, 2)
      injector.close()
      sa.close()
      await waitFor(() => b.roster.length === 0, { message: 'encrypted bye' })
      assert.equal(a.errors.length + b.errors.length, 0)
    })
  })

  it('tabs isolation: different password is invisible; privateTopic:false wrong password and plaintext injection -> decrypt-failed', async (t) => {
    const env = createFakeBroadcastChannelEnv()
    await withBroadcastChannel(env.FakeBroadcastChannel, async () => {
      const p1 = createPeer({ password: 'pw-1' })
      const p2 = createPeer({ password: 'pw-2' })
      start(t, tabSignaling(), p1)
      start(t, tabSignaling(), p2)
      const w1 = createPeer({ room: 'shared', password: 'right' })
      const w2 = createPeer({ room: 'shared', password: 'wrong' })
      const sw1 = start(t, tabSignaling({ privateTopic: false }), w1)
      start(t, tabSignaling({ privateTopic: false }), w2)
      await waitFor(() => w1.errors.length + w2.errors.length >= 1, { message: 'decrypt-failed' })
      for (let i = 1; i <= 4; i++) sw1.send(w2.id, offer(i))
      await settle(200)
      assert.equal(w2.errorsOf('decrypt-failed').length, 1)
      assert.equal(w2.received.length, 0)
      for (const p of [p1, p2]) {
        assert.deepEqual(p.roster, [])
        assert.equal(p.errors.length, 0)
      }

      const v = createPeer({ room: 'plain-inject', password: 'pw' })
      start(t, tabSignaling({ privateTopic: false }), v)
      await waitFor(() => v.state === 'online')
      const injector = new env.FakeBroadcastChannel(
        'meshpost/1/' + namespaceHash('unit-app:plain-inject')
      )
      injector.postMessage({ type: 'hello', from: '66666666-6666-4666-8666-666666666666' })
      await waitFor(() => v.errorsOf('decrypt-failed').length === 1)
      assert.deepEqual(v.roster, [], 'plaintext hello is not accepted in a password room')
      injector.close()
    })
  })

  it('open tabs: plaintext presence, directed messages for other tabs ignored, close() posts bye', async (t) => {
    const env = createFakeBroadcastChannelEnv()
    await withBroadcastChannel(env.FakeBroadcastChannel, async () => {
      const a = createPeer()
      const b = createPeer()
      const sa = start(t, tabSignaling(), a)
      const sb = start(t, tabSignaling(), b)
      await mutualRoster(a, b)
      await exchangeBothWays(a, sa, b, sb)
      const channel = 'meshpost/1/' + namespaceHash('unit-app:unit-room')
      assert.ok(env.posted.every((m) => m.name === channel))
      const injector = new env.FakeBroadcastChannel(channel)
      const other = '77777777-7777-4777-8777-777777777777'
      injector.postMessage({ type: 'signal', from: other, to: a.id, signal: offer(5) })
      injector.postMessage({ type: 'signal', from: other, to: b.id, signal: offer(6) })
      injector.postMessage({ v: 1, box: new Uint8Array(40), from: other })
      await waitFor(() => b.receivedFrom(other).length === 1)
      await settle(50)
      assert.deepEqual(
        b.receivedFrom(other).map((r) => r.signal.attempt),
        [6]
      )
      sa.close()
      await waitFor(() => !b.roster.includes(a.id))
      assert.ok(env.posted.some((m) => m.data.type === 'bye' && m.data.from === a.id))
      injector.close()
    })
  })
})

// ---------------------------------------------------------------------------------------------
describe("headless Node.js: adapters on the runtime's built-in WebSocket", () => {
  // Node's built-in WebSocket (undici) never dispatches `close` for a handshake that fails or is
  // aborted before `open`; the adapters treat such an error as the close itself, so a headless
  // peer (a supported configuration) still detects unreachable relays and keeps retrying.
  it('refused and hung relays are reported offline with the default (native) WebSocket', async (t) => {
    const hang = await startHangingServer()
    t.after(() => hang.close())
    const dead = await refusedUrl()
    const peers = {
      mqttRefused: [createPeer(), mqttSignaling({ urls: [dead], handshakeTimeoutMs: 300 })],
      mqttHung: [createPeer(), mqttSignaling({ urls: [hang.url], handshakeTimeoutMs: 300 })],
      nostrRefused: [createPeer(), nostrSignaling({ urls: [dead], handshakeTimeoutMs: 300 })],
      nostrHung: [createPeer(), nostrSignaling({ urls: [hang.url], handshakeTimeoutMs: 300 })],
      wsRefused: [createPeer(), wsSignaling(dead, { handshakeTimeoutMs: 300 })],
      wsHung: [createPeer(), wsSignaling(hang.url, { handshakeTimeoutMs: 300 })]
    }
    for (const [peer, adapter] of Object.values(peers)) start(t, adapter, peer)
    const notOffline = () =>
      Object.entries(peers)
        .filter(([, [peer]]) => peer.state !== 'offline')
        .map(([name]) => name)
    await waitFor(() => notOffline().length === 0, { timeout: 5_000 }).catch(() => {})
    assert.deepEqual(notOffline(), [], 'adapters stuck without an offline report')
    // Offline is reported once per adapter, and each keeps retrying (no single-shot give-up).
    for (const [name, [peer]] of Object.entries(peers)) {
      assert.equal(peer.statuses.filter((st) => st.state === 'offline').length, 1, name)
    }
  })
})
