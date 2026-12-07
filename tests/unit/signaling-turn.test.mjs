import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, timingSafeEqual } from 'node:crypto'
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

  it('turn-worker enforces Origin + ACCESS_KEY and signs valid RFC HMAC-SHA1 coturn credentials', async () => {
    const prevTimingSafeEqual = crypto.subtle.timingSafeEqual
    crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b))
    try {
      const env = {
        ALLOWED_ORIGINS: 'https://app.example',
        ACCESS_KEY: 'top-secret',
        COTURN_URLS: 'turn:coturn.example:3478',
        COTURN_SECRET: 'hmac-secret-123'
      }
      const denied = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'POST',
          headers: { Origin: 'https://evil.example' }
        }),
        env
      )
      assert.equal(denied.status, 403)

      const ok = await turnWorker.fetch(
        new Request('https://worker.example', {
          method: 'POST',
          headers: { Origin: 'https://app.example', Authorization: 'Bearer top-secret' }
        }),
        env
      )
      assert.equal(ok.status, 200)
      const body = await ok.json()
      assert.equal(body.iceServers.length, 1)
      const { username, credential } = body.iceServers[0]
      const expected = createHmac('sha1', env.COTURN_SECRET).update(username).digest('base64')
      assert.equal(credential, expected)
    } finally {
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
