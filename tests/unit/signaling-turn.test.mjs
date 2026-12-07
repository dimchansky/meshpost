import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isSignal, isUuid, observeSignaling, withLoopbackFallback } from '../../dist/signaling.js'
import { manualSignaling } from '../../dist/manual.js'
import { combineSignaling, withLocalTabs } from '../../dist/combine.js'
import { publicSignaling } from '../../dist/public.js'
import { fetchTurnCredentials } from '../../dist/turn.js'
import { parsePeerStats } from '../../dist/room-stats.js'
import turnWorker from '../../examples/turn-worker/worker.js'

const idA = 'aaaaaaaa-0000-4000-8000-000000000001'
const idB = 'bbbbbbbb-0000-4000-8000-000000000002'

describe('signaling utilities: isUuid, isSignal, withLoopbackFallback, observeSignaling', () => {
  it('validates UUIDs and Signal shapes strictly', () => {
    assert.equal(isUuid(idA), true)
    assert.equal(isUuid(idA.toUpperCase()), false)
    assert.equal(isUuid('not-a-uuid'), false)

    assert.equal(isSignal({ kind: 'need', previous: null }), true)
    assert.equal(isSignal({ kind: 'need', previous: 3 }), true)
    assert.equal(isSignal({ kind: 'need', previous: 0 }), false)
    assert.equal(isSignal({ kind: 'offer', attempt: 1, sdp: 'v=0\r\n' }), true)
    assert.equal(isSignal({ kind: 'offer', attempt: 1, sdp: 'x'.repeat(64 * 1024 + 1) }), false)
    assert.equal(isSignal({ kind: 'offer', attempt: 0x80000000, sdp: 'v=0\r\n' }), false)
    assert.equal(
      isSignal({ kind: 'ice', attempt: 1, candidates: [{ candidate: 'candidate:1' }] }),
      true
    )
    assert.equal(isSignal({ kind: 'ice', attempt: 1, candidates: [] }), false)
  })

  it('appends loopback candidates only for .local host lines', () => {
    const sdp =
      'a=candidate:host 1 udp 100 peer.local 54123 typ host\r\n' +
      'a=candidate:relay 1 udp 90 192.0.2.1 43123 typ relay\r\n'
    const out = withLoopbackFallback({ kind: 'offer', attempt: 1, sdp })
    assert.match(out.sdp, /a=candidate:mp1 1 udp 1 127\.0\.0\.1 54123 typ host/)
    assert.doesNotMatch(out.sdp, /127\.0\.0\.1 43123/)
  })

  it('observeSignaling deduplicates states, isolates throws, and preserves trickle/canReach', () => {
    const seen = []
    const reported = []
    const prevReportError = globalThis.reportError
    globalThis.reportError = (err) => reported.push(err)
    try {
      let pushStatus
      const inner = (d) => {
        pushStatus = d.status
        return {
          trickle: true,
          canReach: (id) => id === idB,
          send: () => true,
          close: () => d.status('closed')
        }
      }
      const observed = observeSignaling(inner, (state, reason) => {
        seen.push([state, reason])
        if (state === 'offline') throw new Error('observer boom')
      })

      const statuses = []
      const session = observed({
        appId: 'app',
        room: 'r',
        self: idA,
        roster() {},
        receive() {},
        status: (s, r) => statuses.push([s, r])
      })

      assert.equal(session.trickle, true)
      assert.equal(session.canReach?.(idB), true)
      pushStatus('connecting')
      pushStatus('connecting')
      pushStatus('online')
      pushStatus('offline', 'dropped')
      session.close()

      assert.deepEqual(seen, [
        ['connecting', undefined],
        ['online', undefined],
        ['offline', 'dropped'],
        ['closed', undefined]
      ])
      assert.equal(reported.length, 1)
      assert.equal(reported[0].message, 'observer boom')
      assert.equal(statuses.at(-1)[0], 'offline')
    } finally {
      if (prevReportError === undefined) delete globalThis.reportError
      else globalThis.reportError = prevReportError
    }
  })
})

describe('manualSignaling & combineSignaling', () => {
  it('validates manual envelopes and deduplicates need retries', async () => {
    const sent = []
    const manual = manualSignaling((to, text) => sent.push([to, text]))
    const signals = []
    const session = manual.signaling({
      appId: 'app',
      room: 'r',
      self: idA,
      roster() {},
      receive: (_f, s) => signals.push(s),
      status() {}
    })

    await assert.rejects(() =>
      manual.accept(JSON.stringify({ v: 1, app: 'wrong', room: 'r', from: idB }))
    )
    const offer = { kind: 'offer', attempt: 1, sdp: 'v=0\r\n' }
    await manual.accept(
      JSON.stringify({ v: 1, app: 'app', room: 'r', from: idB, to: idA, signal: offer })
    )
    assert.deepEqual(signals, [offer])
    assert.equal(session.send(idB, { kind: 'need', previous: null }), true)
    assert.equal(session.send(idB, { kind: 'need', previous: null }), true)
    assert.equal(sent.length, 1)
    session.close()
  })

  it('combineSignaling cleans up started children if a later adapter throws and deduplicates ICE', () => {
    let firstClosed = false
    const good = (d) => {
      d.status('online')
      return {
        trickle: true,
        send: () => true,
        close() {
          firstClosed = true
        }
      }
    }
    const failing = () => {
      throw new Error('startup failure')
    }
    assert.throws(() =>
      combineSignaling(
        good,
        failing
      )({
        appId: 'app',
        room: 'r',
        self: idA,
        roster() {},
        receive() {},
        status() {}
      })
    )
    assert.equal(firstClosed, true)

    // ICE deduplication across two children
    const drivers = []
    const mkChild = () => (d) => {
      drivers.push(d)
      d.status('online')
      return { trickle: true, send: () => true, close() {} }
    }
    const received = []
    const combined = combineSignaling(
      mkChild(),
      mkChild()
    )({
      appId: 'app',
      room: 'r',
      self: idA,
      roster() {},
      receive: (f, s) => received.push([f, s]),
      status() {}
    })
    drivers[0].roster([idB])
    drivers[1].roster([idB])
    const cand = { candidate: 'candidate:1 1 udp 100 1.2.3.4 5000 typ host', sdpMid: '0' }
    drivers[0].receive(idB, { kind: 'ice', attempt: 1, candidates: [cand] })
    drivers[1].receive(idB, { kind: 'ice', attempt: 1, candidates: [cand] })
    assert.equal(received.length, 1)
    assert.equal(combined.trickle, true)
    combined.close()
  })

  it('withLocalTabs delegates cleanly when BroadcastChannel is absent & publicSignaling validates options', async () => {
    const primary = (d) => {
      d.status('online')
      return { send: () => true, close() {} }
    }
    const session = withLocalTabs(primary)({
      appId: 'app',
      room: 'r',
      self: idA,
      roster() {},
      receive() {},
      status() {}
    })
    session.close()

    assert.throws(() => withLocalTabs(primary, null), TypeError)
    assert.throws(() => withLocalTabs(primary, []), TypeError)
    assert.throws(() => withLocalTabs(primary, { onTabsState: 'nope' }), TypeError)

    // With BroadcastChannel available, onTabsState observes local tabs independently of primary
    const prevBC = globalThis.BroadcastChannel
    class FakeBroadcastChannel {
      constructor(name) {
        this.name = name
      }
      postMessage() {}
      close() {}
    }
    globalThis.BroadcastChannel = FakeBroadcastChannel
    let s
    try {
      const primaryStates = []
      const tabStates = []
      const offlinePrimary = (d) => {
        d.status('offline', 'net down')
        return { send: () => false, close() {} }
      }
      s = withLocalTabs(offlinePrimary, {
        onTabsState: (st) => tabStates.push(st)
      })({
        appId: 'app',
        room: 'r',
        self: idA,
        roster() {},
        receive() {},
        status: (st) => primaryStates.push(st)
      })
      await Promise.resolve()
      assert.deepEqual(primaryStates, ['offline'])
      assert.deepEqual(tabStates, ['connecting', 'online'])
      s.close()
      s = undefined
      assert.deepEqual(tabStates, ['connecting', 'online', 'closed'])
    } finally {
      s?.close()
      globalThis.BroadcastChannel = prevBC
    }

    assert.throws(() => publicSignaling({ mqtt: false, nostr: false }), RangeError)
    assert.throws(() => publicSignaling({ wsUrls: 'http://bad.example' }), TypeError)
    assert.throws(
      () =>
        publicSignaling({
          wsUrls: Array.from({ length: 9 }, (_, i) => `wss://r${i}.example/ws`)
        }),
      RangeError
    )
  })
})

describe('fetchTurnCredentials & turn-worker', () => {
  it('validates URLs, sends Authorization Bearer, and sanitizes iceServers', async () => {
    await assert.rejects(() => fetchTurnCredentials('http://evil.example/turn'), TypeError)
    await assert.rejects(
      () => fetchTurnCredentials('https://user:pass@turn.example/turn'),
      TypeError
    )

    let seenAuth = null
    const origFetch = globalThis.fetch
    globalThis.fetch = async (_input, init) => {
      seenAuth = init?.headers?.Authorization ?? null
      return new Response(
        JSON.stringify({
          iceServers: [
            {
              urls: ['turn:turn.example:3478?transport=udp', 'http://ignored.example'],
              username: 'u',
              credential: 'c'
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    try {
      const servers = await fetchTurnCredentials('https://turn.example/turn', {
        accessKey: 'secret-key'
      })
      assert.equal(seenAuth, 'Bearer secret-key')
      assert.deepEqual(servers, [
        { urls: 'turn:turn.example:3478?transport=udp', username: 'u', credential: 'c' }
      ])
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('turn-worker enforces Origin, CORS preflight, methods, ACCESS_KEY, TTL clamps, headers, and zero upstream secret leaks', async () => {
    const prevTimingSafeEqual = crypto.subtle.timingSafeEqual
    const origFetch = globalThis.fetch
    crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b))
    try {
      const env = {
        ALLOWED_ORIGINS: 'https://app.example',
        ACCESS_KEY: 'top-secret',
        COTURN_URLS: 'turn:coturn.example:3478',
        COTURN_SECRET: 'hmac-secret-123'
      }

      // 1. Missing ALLOWED_ORIGINS fails closed with 500
      const noOrigins = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'POST',
          headers: { Origin: 'https://app.example' }
        }),
        { ...env, ALLOWED_ORIGINS: '' }
      )
      assert.equal(noOrigins.status, 500)

      // 2. Missing or disallowed Origin -> 403
      const denied = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'POST',
          headers: { Origin: 'https://evil.example' }
        }),
        env
      )
      assert.equal(denied.status, 403)
      const missingOrigin = await turnWorker.fetch(
        new Request('https://worker.example', { method: 'POST' }),
        env
      )
      assert.equal(missingOrigin.status, 403)

      // 3. Valid CORS preflight OPTIONS -> 204
      const preflight = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'OPTIONS',
          headers: { Origin: 'https://app.example' }
        }),
        env
      )
      assert.equal(preflight.status, 204)
      assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://app.example')
      assert.match(preflight.headers.get('Access-Control-Allow-Methods') ?? '', /POST/)
      assert.match(preflight.headers.get('Access-Control-Allow-Headers') ?? '', /Authorization/)

      // 4. Invalid HTTP method -> 405
      const badMethod = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'GET',
          headers: { Origin: 'https://app.example' }
        }),
        env
      )
      assert.equal(badMethod.status, 405)

      // 5. Missing ACCESS_KEY config -> 500; missing/wrong Bearer token -> 401
      const noAccessKeyCfg = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'POST',
          headers: { Origin: 'https://app.example', Authorization: 'Bearer top-secret' }
        }),
        { ...env, ACCESS_KEY: '' }
      )
      assert.equal(noAccessKeyCfg.status, 500)

      for (const authHeader of [undefined, 'Bearer wrong', 'Basic dXNlcjpwYXNz']) {
        const headers = { Origin: 'https://app.example' }
        if (authHeader) headers.Authorization = authHeader
        const unauth = await turnWorker.fetch(
          new Request('https://worker.example', { method: 'POST', headers }),
          env
        )
        assert.equal(unauth.status, 401)
        assert.equal(unauth.headers.get('WWW-Authenticate'), 'Bearer')
        assert.equal(unauth.headers.get('Cache-Control'), 'no-store')
      }

      // 6. Unconfigured provider -> 500
      const noProvider = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'POST',
          headers: { Origin: 'https://app.example', Authorization: 'Bearer top-secret' }
        }),
        { ALLOWED_ORIGINS: 'https://app.example', ACCESS_KEY: 'top-secret' }
      )
      assert.equal(noProvider.status, 500)

      // 7. Upstream provider failures (Cloudflare & Metered): 502 with ZERO secret leakage
      const cfSecret = 'CF_SUPER_SECRET_TOKEN_XYZ'
      const meteredSecret = 'METERED_SUPER_SECRET_KEY_XYZ'
      const origConsoleError = console.error
      console.error = () => {}
      try {
        globalThis.fetch = async () => new Response(`leak ${cfSecret}`, { status: 500 })
        const cfErr = await turnWorker.fetch(
          new Request('https://worker.example', {
            method: 'POST',
            headers: { Origin: 'https://app.example', Authorization: 'Bearer top-secret' }
          }),
          {
            ALLOWED_ORIGINS: 'https://app.example',
            ACCESS_KEY: 'top-secret',
            CF_TURN_KEY_ID: 'key_123',
            CF_TURN_API_TOKEN: cfSecret
          }
        )
        assert.equal(cfErr.status, 502)
        const cfText = await cfErr.text()
        assert.equal(cfText.includes(cfSecret), false, 'CF token must never leak in error response')

        globalThis.fetch = async () => {
          throw new Error(`network fail with ${meteredSecret}`)
        }
        const mErr = await turnWorker.fetch(
          new Request('https://worker.example', {
            method: 'POST',
            headers: { Origin: 'https://app.example', Authorization: 'Bearer top-secret' }
          }),
          {
            ALLOWED_ORIGINS: 'https://app.example',
            ACCESS_KEY: 'top-secret',
            METERED_APP: 'my-app',
            METERED_API_KEY: meteredSecret
          }
        )
        assert.equal(mErr.status, 502)
        const mText = await mErr.text()
        assert.equal(
          mText.includes(meteredSecret),
          false,
          'Metered API key must never leak in error response'
        )
      } finally {
        console.error = origConsoleError
      }

      // 8. Valid coturn HMAC-SHA1 generation, TTL boundary clamping (60..86400), and security headers
      const nowSec = Math.floor(Date.now() / 1000)
      for (const [ttlInput, expectedTtl] of [
        ['10', 60],
        ['999999', 86400],
        ['not-a-number', 3600]
      ]) {
        const ok = await turnWorker.fetch(
          new Request('https://worker.example', {
            method: 'POST',
            headers: { Origin: 'https://app.example', Authorization: 'Bearer top-secret' }
          }),
          { ...env, TURN_TTL_SECONDS: ttlInput }
        )
        assert.equal(ok.status, 200)
        assert.equal(ok.headers.get('Cache-Control'), 'no-store')
        assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff')
        const body = await ok.json()
        assert.equal(body.iceServers.length, 1)
        const { username, credential } = body.iceServers[0]
        const expiry = Number(username.split(':')[0])
        assert.ok(
          Math.abs(expiry - (nowSec + expectedTtl)) <= 5,
          `TTL ${ttlInput} should clamp to ${expectedTtl}`
        )
        const expected = createHmac('sha1', env.COTURN_SECRET).update(username).digest('base64')
        assert.equal(credential, expected)
      }
    } finally {
      globalThis.fetch = origFetch
      if (prevTimingSafeEqual === undefined) delete crypto.subtle.timingSafeEqual
      else crypto.subtle.timingSafeEqual = prevTimingSafeEqual
    }
  })

  it('ws-worker validates HTTP/Origin/ACCESS_TOKEN/room key, bounds members & frames, prevents sender spoofing & cross-room injection, and cleans up on close', async () => {
    const prevTimingSafeEqual = crypto.subtle.timingSafeEqual
    const OrigResponse = globalThis.Response
    const prevWsPair = globalThis.WebSocketPair
    const prevAutoPair = globalThis.WebSocketRequestResponsePair
    const prevBaseDo = globalThis.__BaseWsDO

    crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b))
    globalThis.Response = class extends OrigResponse {
      constructor(body, init) {
        if (init?.status === 101) {
          super(null, { status: 200 })
          this._cfStatus = 101
          this.webSocket = init.webSocket
          return
        }
        super(body, init)
      }
      get status() {
        return this._cfStatus ?? super.status
      }
    }
    globalThis.WebSocketRequestResponsePair = class {
      constructor(req, res) {
        this.req = req
        this.res = res
      }
    }
    class FakeWS {
      constructor() {
        this.sent = []
        this.closed = null
        this._att = undefined
      }
      send(data) {
        this.sent.push(data)
      }
      close(code, reason) {
        this.closed = { code, reason }
        this._onClose?.()
      }
      serializeAttachment(v) {
        this._att = JSON.parse(JSON.stringify(v))
      }
      deserializeAttachment() {
        return this._att ? JSON.parse(JSON.stringify(this._att)) : undefined
      }
    }
    globalThis.WebSocketPair = class {
      constructor() {
        this[0] = new FakeWS()
        this[1] = new FakeWS()
      }
    }
    globalThis.__BaseWsDO = class {
      constructor(ctx, env) {
        this.ctx = ctx
        this.env = env
      }
    }

    try {
      const src = readFileSync(
        new URL('../../examples/ws-worker/worker.js', import.meta.url),
        'utf8'
      ).replace(
        "import { DurableObject } from 'cloudflare:workers'",
        'const DurableObject = globalThis.__BaseWsDO'
      )
      const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'))
      const { default: wsEntry, SignalingRoom } = mod

      const makeDo = () => {
        const sockets = []
        const room = new SignalingRoom(
          {
            setWebSocketAutoResponse() {},
            getWebSockets: () => [...sockets],
            acceptWebSocket(ws) {
              sockets.push(ws)
              ws._onClose = () => {
                const idx = sockets.indexOf(ws)
                if (idx >= 0) sockets.splice(idx, 1)
              }
            }
          },
          {}
        )
        return { room, sockets }
      }

      const dos = new Map()
      const env = {
        ALLOWED_ORIGINS: 'https://app.example',
        ACCESS_TOKEN: 'ws-secret-token',
        SIGNALING_ROOM: {
          getByName(name) {
            if (!dos.has(name)) dos.set(name, makeDo())
            return dos.get(name).room
          }
        }
      }

      // 1. Entrypoint guards: method, Origin, ACCESS_TOKEN, Upgrade, room key
      assert.equal(
        (
          await wsEntry.fetch(
            new Request('https://relay.example/ws?room=ok&token=ws-secret-token', {
              method: 'POST',
              headers: { Origin: 'https://app.example', Upgrade: 'websocket' }
            }),
            env
          )
        ).status,
        405
      )
      assert.equal(
        (
          await wsEntry.fetch(
            new Request('https://relay.example/ws?room=ok&token=ws-secret-token', {
              headers: { Origin: 'https://evil.example', Upgrade: 'websocket' }
            }),
            env
          )
        ).status,
        403
      )
      assert.equal(
        (
          await wsEntry.fetch(
            new Request('https://relay.example/ws?room=ok&token=wrong', {
              headers: { Origin: 'https://app.example', Upgrade: 'websocket' }
            }),
            env
          )
        ).status,
        401
      )
      assert.equal(
        (
          await wsEntry.fetch(
            new Request('https://relay.example/ws?room=ok&token=ws-secret-token', {
              headers: { Origin: 'https://app.example' }
            }),
            env
          )
        ).status,
        426
      )
      for (const badRoom of ['', '../etc', 'bad room', 'a'.repeat(65)]) {
        assert.equal(
          (
            await wsEntry.fetch(
              new Request(
                `https://relay.example/ws?room=${encodeURIComponent(badRoom)}&token=ws-secret-token`,
                {
                  headers: { Origin: 'https://app.example', Upgrade: 'websocket' }
                }
              ),
              env
            )
          ).status,
          400
        )
      }

      // 2. Join roomA with two peers, verify sender ID spoofing is overwritten & cross-room join/signal is blocked
      const resA = await wsEntry.fetch(
        new Request('https://relay.example/ws?room=roomA&token=ws-secret-token', {
          headers: { Origin: 'https://app.example', Upgrade: 'websocket' }
        }),
        env
      )
      const resB = await wsEntry.fetch(
        new Request('https://relay.example/ws?room=roomA&token=ws-secret-token', {
          headers: { Origin: 'https://app.example', Upgrade: 'websocket' }
        }),
        env
      )
      const resOtherRoom = await wsEntry.fetch(
        new Request('https://relay.example/ws?room=roomB&token=ws-secret-token', {
          headers: { Origin: 'https://app.example', Upgrade: 'websocket' }
        }),
        env
      )
      assert.equal(resA.status, 101)
      assert.equal(resB.status, 101)
      assert.equal(resOtherRoom.status, 101)

      const doA = dos.get('roomA')
      const doB = dos.get('roomB')
      const [wsA, wsB] = doA.sockets
      const [wsOther] = doB.sockets
      const idC = 'cccccccc-0000-4000-8000-000000000003'

      await doA.room.webSocketMessage(wsA, JSON.stringify({ type: 'join', room: 'roomA', id: idA }))
      await doA.room.webSocketMessage(wsB, JSON.stringify({ type: 'join', room: 'roomA', id: idB }))
      await doB.room.webSocketMessage(
        wsOther,
        JSON.stringify({ type: 'join', room: 'roomB', id: idC })
      )

      // Spoofed `from` in signal MUST be replaced by server with authenticated att.id (idA)
      await doA.room.webSocketMessage(
        wsA,
        JSON.stringify({
          type: 'signal',
          from: idC,
          to: idB,
          signal: { kind: 'need', previous: null }
        })
      )
      const delivered = JSON.parse(wsB.sent.at(-1))
      assert.equal(delivered.type, 'signal')
      assert.equal(delivered.from, idA)

      // Signal addressed to peer in another room MUST NOT cross Durable Object boundary
      const otherSentBefore = wsOther.sent.length
      await doA.room.webSocketMessage(
        wsA,
        JSON.stringify({
          type: 'signal',
          to: idC,
          signal: { kind: 'need', previous: null }
        })
      )
      assert.equal(wsOther.sent.length, otherSentBefore)

      // 3. Cross-room join mismatch, malformed JSON, and oversized frame (>128 KiB) close socket
      const openTemp = async () => {
        const before = doA.sockets.length
        const r = await wsEntry.fetch(
          new Request('https://relay.example/ws?room=roomA&token=ws-secret-token', {
            headers: { Origin: 'https://app.example', Upgrade: 'websocket' }
          }),
          env
        )
        assert.equal(r.status, 101)
        return doA.sockets[before]
      }
      const wsCross = await openTemp()
      await doA.room.webSocketMessage(
        wsCross,
        JSON.stringify({ type: 'join', room: 'roomB', id: idC })
      )
      assert.equal(wsCross.closed?.code, 1008)

      const wsBadJson = await openTemp()
      await doA.room.webSocketMessage(wsBadJson, '{not-json')
      assert.equal(wsBadJson.closed?.code, 1008)

      const wsHuge = await openTemp()
      await doA.room.webSocketMessage(wsHuge, 'x'.repeat(128 * 1024 + 1))
      assert.equal(wsHuge.closed?.code, 1009)

      // 4. Clean close removes peer and broadcasts updated roster without departed peer
      await doA.room.webSocketClose(wsB)
      assert.equal(doA.sockets.length, 1)
      const rosterAfterClose = JSON.parse(wsA.sent.at(-1))
      assert.deepEqual(rosterAfterClose, { type: 'roster', peers: [idA] })
    } finally {
      globalThis.Response = OrigResponse
      if (prevWsPair === undefined) delete globalThis.WebSocketPair
      else globalThis.WebSocketPair = prevWsPair
      if (prevAutoPair === undefined) delete globalThis.WebSocketRequestResponsePair
      else globalThis.WebSocketRequestResponsePair = prevAutoPair
      if (prevBaseDo === undefined) delete globalThis.__BaseWsDO
      else globalThis.__BaseWsDO = prevBaseDo
      if (prevTimingSafeEqual === undefined) delete crypto.subtle.timingSafeEqual
      else crypto.subtle.timingSafeEqual = prevTimingSafeEqual
    }
  })
})

describe('room-stats: parsePeerStats', () => {
  it('computes direct vs relay route, rounded RTT, and buffer/byte totals', () => {
    const report = new Map([
      ['dc1', { type: 'data-channel', bytesSent: 120, bytesReceived: 340 }],
      [
        'p1',
        {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'l1',
          remoteCandidateId: 'r1',
          currentRoundTripTime: 0.0236
        }
      ],
      ['l1', { type: 'local-candidate', candidateType: 'host' }],
      ['r1', { type: 'remote-candidate', candidateType: 'relay' }]
    ])
    const stats = parsePeerStats(report, 10, 25)
    assert.deepEqual(stats, {
      rttMs: 24,
      route: 'relay',
      bytesSent: 120,
      bytesReceived: 340,
      bufferedUnreliable: 10,
      bufferedReliable: 25
    })
  })
})
