import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { startMqttBroker } from './mqtt-broker.mjs'
import { startNostrRelay } from './nostr-relay.mjs'
import turnWorker from '../examples/turn-worker/worker.js'

const library = (
  await build({
    entryPoints: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    bundle: true,
    globalName: 'Meshpost',
    format: 'iife',
    write: false
  })
).outputFiles[0].text
const origin = `http://127.0.0.1:${process.env.MESHPOST_TEST_PORT ?? '4174'}`
const file = new URL('../dist/playground.html', import.meta.url).href

async function leavePlayground(page) {
  const btn = page.locator('#leave')
  await btn.click()
  if (await btn.isVisible()) {
    if ((await btn.textContent())?.trim() === 'Confirm leave?') {
      await btn.click()
    }
  }
}

async function peer(context, name, opts = {}) {
  const {
    loseAnswer = false,
    loseOffer = false,
    handshakeTimeoutMs,
    iceGatheringTimeoutMs,
    rtcConfig = { iceServers: [] },
    maxPeers
  } = opts
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })
  await page.evaluate(
    ([
      name,
      loseAnswer,
      loseOffer,
      handshakeTimeoutMs,
      iceGatheringTimeoutMs,
      rtcConfig,
      maxPeers
    ]) => {
      window.received = []
      window.lifecycle = []
      window.statusHistory = []
      window.links = []
      window.pcs = []
      window.drains = []
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Native {
        constructor(config) {
          super(config)
          pcs.push(this)
        }
        createDataChannel(label, options) {
          const channel = super.createDataChannel(label, options)
          links.push(channel)
          return channel
        }
      }
      const adapter = Meshpost.tabSignaling()
      const signaling = (discovery) => {
        let session = adapter(discovery)
        let activeDiscovery = discovery
        window.pauseDiscovery = () => {
          session.close()
          activeDiscovery.status('offline')
        }
        window.resumeDiscovery = () => {
          session = adapter(activeDiscovery)
        }
        window.setDiscoveryStatus = (next) => activeDiscovery.status(next)
        let heldAnswer
        let droppedOffer = false
        return {
          send(to, signal) {
            if (loseOffer && signal.kind === 'offer' && !droppedOffer) {
              droppedOffer = true
              window.droppedOffer = true
              return true
            }
            if (loseAnswer && signal.kind === 'answer') {
              if (!heldAnswer) {
                heldAnswer = signal
                return true
              }
              if (heldAnswer.attempt !== signal.attempt) {
                window.replayedAnswer = true
                session.send(to, heldAnswer)
              }
            }
            return session.send(to, signal)
          },
          close: () => session.close()
        }
      }
      const roomOptions = { signaling, rtcConfig }
      if (handshakeTimeoutMs !== undefined) roomOptions.handshakeTimeoutMs = handshakeTimeoutMs
      if (iceGatheringTimeoutMs !== undefined)
        roomOptions.iceGatheringTimeoutMs = iceGatheringTimeoutMs
      if (maxPeers !== undefined) roomOptions.maxPeers = maxPeers
      const room = (window.room = Meshpost.joinRoom(name, roomOptions))
      room.onPeerJoin((id) => lifecycle.push(['join', id]))
      room.onPeerLeave((id) => lifecycle.push(['leave', id, room.signalingState]))
      room.onSignalingChange((state) => statusHistory.push(state))
      room.onPacket((id, bytes, mode) => received.push([id, [...bytes], mode]))
      room.onDrain((id, mode) => drains.push([id, mode]))
    },
    [name, loseAnswer, loseOffer, handshakeTimeoutMs, iceGatheringTimeoutMs, rtcConfig, maxPeers]
  )
  return page
}
const ids = (p) => p.evaluate(() => room.peers)
const self = (p) => p.evaluate(() => room.id)
const count = (p, n) => expect.poll(() => ids(p)).toHaveLength(n)
const records = (p) => p.evaluate(() => received)
const send = (p, bytes, options = {}) =>
  p.evaluate(
    ([data, opts]) => Object.fromEntries(room.send(Uint8Array.from(data), opts)),
    [bytes, options]
  )

test('mesh delivers actual binary messages, with explicit addressing and channel properties', async ({
  context
}) => {
  const a = await peer(context, 'match'),
    b = await peer(context, 'match')
  const c = await peer(context, 'match'),
    outsider = await peer(context, 'other')
  await Promise.all([a, b, c].map((p) => count(p, 2)))
  const [aid, bid, cid] = await Promise.all([a, b, c].map(self))
  const payload = Array.from({ length: 160 }, (_, i) => i)
  expect(await send(a, payload)).toEqual({ [bid]: 'accepted', [cid]: 'accepted' })
  for (const p of [b, c])
    await expect.poll(() => records(p)).toContainEqual([aid, payload, 'unreliable'])
  expect(await send(b, [0, 255], { to: cid, delivery: 'reliable' })).toEqual({ [cid]: 'accepted' })
  await expect.poll(() => records(c)).toContainEqual([bid, [0, 255], 'reliable'])
  expect(await records(a)).toEqual([])
  expect(await records(outsider)).toEqual([])
  expect(await ids(outsider)).toEqual([])
  expect(
    await a.evaluate(() => links.map((c) => [c.ordered, c.maxRetransmits, c.protocol]))
  ).toEqual([
    [false, 0, 'meshpost'],
    [true, null, 'meshpost'],
    [false, 0, 'meshpost'],
    [true, null, 'meshpost']
  ])
})

test('an offline discovery adapter and the departure of the first participant preserve other links', async ({
  context
}) => {
  const a = await peer(context, 'survive'),
    b = await peer(context, 'survive'),
    c = await peer(context, 'survive')
  await Promise.all([a, b, c].map((p) => count(p, 2)))
  const [aid, bid, cid] = await Promise.all([a, b, c].map(self))
  await b.evaluate(() => pauseDiscovery())
  await a.evaluate(() => room.leave())
  await expect.poll(() => ids(b)).toEqual([cid])
  await expect.poll(() => ids(c)).toEqual([bid])
  const marker = [17, 41]
  expect(await send(b, marker)).toEqual({ [cid]: 'accepted' })
  await expect.poll(() => records(c)).toContainEqual([bid, marker, 'unreliable'])
  await b.evaluate(() => resumeDiscovery())
  const d = await peer(context, 'survive')
  await Promise.all([b, c, d].map((p) => count(p, 2)))
  expect(
    await c.evaluate(() => lifecycle.filter(([kind]) => kind === 'leave').map(([, id]) => id))
  ).toEqual([aid])
  expect(await send(c, [5], { to: bid, delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
  await expect.poll(() => records(b)).toContainEqual([cid, [5], 'reliable'])
})

test('the survivors can send immediately after the first tab is closed abruptly', async ({
  context
}) => {
  const a = await peer(context, 'crash'),
    b = await peer(context, 'crash'),
    c = await peer(context, 'crash')
  await Promise.all([a, b, c].map((p) => count(p, 2)))
  const bid = await self(b),
    cid = await self(c)
  await a.close()
  // RTC failure detection is asynchronous. Delivery between the survivors is independent.
  expect((await send(b, [71], { delivery: 'reliable' }))[cid]).toBe('accepted')
  await expect.poll(() => records(c)).toContainEqual([bid, [71], 'reliable'])
})

test('a lost answer is retried and an answer from the previous attempt is ignored', async ({
  context
}) => {
  const a = await peer(context, 'retry-answer', { loseAnswer: true, handshakeTimeoutMs: 1500 }),
    b = await peer(context, 'retry-answer', { loseAnswer: true, handshakeTimeoutMs: 1500 })
  for (const p of [a, b]) await expect.poll(() => ids(p), { timeout: 15000 }).toHaveLength(1)
  expect(
    (await a.evaluate(() => Boolean(window.replayedAnswer))) ||
      (await b.evaluate(() => Boolean(window.replayedAnswer)))
  ).toBe(true)
  const aid = await self(a)
  await send(a, [38], { delivery: 'reliable' })
  await expect.poll(() => records(b)).toContainEqual([aid, [38], 'reliable'])
  for (const p of [a, b])
    expect(await p.evaluate(() => lifecycle.map(([kind]) => kind))).toEqual(['join'])
})

test('a lost offer is re-sent on need without waiting for handshakeTimeoutMs', async ({
  context
}) => {
  const a = await peer(context, 'retry-offer', { loseOffer: true, handshakeTimeoutMs: 30_000 }),
    b = await peer(context, 'retry-offer', { loseOffer: true, handshakeTimeoutMs: 30_000 })
  // Must recover in well under the 30s handshake timeout via offer re-send on `need`.
  for (const p of [a, b]) await expect.poll(() => ids(p), { timeout: 8000 }).toHaveLength(1)
  expect(
    (await a.evaluate(() => Boolean(window.droppedOffer))) ||
      (await b.evaluate(() => Boolean(window.droppedOffer)))
  ).toBe(true)
  const aid = await self(a)
  await send(a, [99], { delivery: 'reliable' })
  await expect.poll(() => records(b)).toContainEqual([aid, [99], 'reliable'])
  for (const p of [a, b])
    expect(await p.evaluate(() => lifecycle.map(([kind]) => kind))).toEqual(['join'])
})

test('signaling offline->online resumes discovery for advertised peers whose link dropped', async ({
  context
}) => {
  const a = await peer(context, 'resume-existing'),
    b = await peer(context, 'resume-existing')
  await Promise.all([a, b].map((p) => count(p, 1)))
  const [aid, bid] = await Promise.all([a, b].map(self))

  // Take A's signaling offline, then tear down A's peer connection while offline.
  await a.evaluate(() => setDiscoveryStatus('offline'))
  await a.evaluate(() => {
    for (const pc of pcs) pc.close()
  })
  await expect.poll(() => ids(a)).toEqual([])
  await expect.poll(() => ids(b)).toEqual([])

  // Bring A's signaling back online WITHOUT emitting a new roster event.
  await a.evaluate(() => setDiscoveryStatus('online'))
  await expect.poll(() => ids(a), { timeout: 10_000 }).toEqual([bid])
  await expect.poll(() => ids(b), { timeout: 10_000 }).toEqual([aid])
  expect(await send(a, [12, 34], { delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
  await expect.poll(() => records(b)).toContainEqual([aid, [12, 34], 'reliable'])
})

test('asymmetric one-sided link drop recovers immediately via need(previous)', async ({
  context
}) => {
  const a = await peer(context, 'asymmetric-drop'),
    b = await peer(context, 'asymmetric-drop')
  await Promise.all([a, b].map((p) => count(p, 1)))
  const [aid, bid] = await Promise.all([a, b].map(self))
  const answerer = aid > bid ? a : b
  const offerer = aid > bid ? b : a
  const offererId = await self(offerer)

  // Drop only the answerer's RTCPeerConnection; it should request a fresh attempt with previous=1.
  await answerer.evaluate(() => {
    pcs[pcs.length - 1].close()
  })
  await expect
    .poll(() => answerer.evaluate(() => lifecycle.length), { timeout: 10_000 })
    .toBeGreaterThanOrEqual(3)
  await expect.poll(() => ids(answerer), { timeout: 10_000 }).toEqual([offererId])
  expect(await send(offerer, [88], { delivery: 'reliable' })).toEqual({
    [await self(answerer)]: 'accepted'
  })
  await expect.poll(() => records(answerer)).toContainEqual([offererId, [88], 'reliable'])
})

test('unreachable STUN server does not stall connection beyond iceGatheringTimeoutMs', async ({
  context
}) => {
  const blackholeStun = { iceServers: [{ urls: 'stun:192.0.2.1:3478' }] }
  const a = await peer(context, 'stun-timeout', {
    rtcConfig: blackholeStun,
    iceGatheringTimeoutMs: 500,
    handshakeTimeoutMs: 30_000
  })
  const b = await peer(context, 'stun-timeout', {
    rtcConfig: blackholeStun,
    iceGatheringTimeoutMs: 500,
    handshakeTimeoutMs: 30_000
  })
  // Without soft gathering timeout, unreachable STUN hangs 20-40s.
  await Promise.all([a, b].map((p) => expect.poll(() => ids(p), { timeout: 8000 }).toHaveLength(1)))
})

test('size limits, empty packets, per-peer backpressure, unsubscribe, validation and leave state', async ({
  context
}) => {
  const a = await peer(context, 'limits'),
    b = await peer(context, 'limits')
  await count(a, 1)
  const c = await peer(context, 'limits')
  await Promise.all([a, b, c].map((p) => count(p, 2)))
  const [aid, bid, cid] = await Promise.all([a, b, c].map(self))

  // Boundary sizes: 0 bytes and 16,384 bytes succeed; 16,385 bytes is too-large.
  expect(await send(a, [], { to: bid, delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
  await expect.poll(() => records(b)).toContainEqual([aid, [], 'reliable'])
  expect(
    await a.evaluate(
      (target) =>
        room.send(new Uint8Array(16384), { to: target, delivery: 'reliable' }).get(target),
      bid
    )
  ).toBe('accepted')
  await expect
    .poll(() => b.evaluate(() => received.some(([, bytes]) => bytes.length === 16384)))
    .toBe(true)
  expect(await a.evaluate(() => [...room.send(new Uint8Array(16385)).values()])).toEqual([
    'too-large',
    'too-large'
  ])
  expect(await send(a, [1], { to: 'absent' })).toEqual({ absent: 'unavailable' })
  expect(await send(a, [1], { to: aid })).toEqual({ [aid]: 'unavailable' })

  // Force one full browser buffer deterministically while keeping real data channels.
  await a.evaluate(
    () =>
      Object.defineProperty(links[0], 'bufferedAmount', { value: 65536, configurable: true }) &&
      true
  )
  expect(await send(a, [42])).toEqual({ [bid]: 'busy', [cid]: 'accepted' })
  await expect.poll(() => records(c)).toContainEqual([aid, [42], 'unreliable'])
  expect(
    await b.evaluate(() => received.some(([, bytes]) => bytes.length === 1 && bytes[0] === 42))
  ).toBe(false)

  await b.evaluate(() => {
    const off = room.onPacket(() => {
      window.unexpected = true
    })
    off()
  })
  expect(await send(a, [9], { to: bid, delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
  await expect.poll(() => records(b)).toContainEqual([aid, [9], 'reliable'])
  expect(await b.evaluate(() => Boolean(window.unexpected))).toBe(false)

  // Validation and consistent closed state during leave() (including no duplicate 'closed' event).
  const check = await a.evaluate(() => {
    const errors = []
    try {
      Meshpost.joinRoom('bad name!', { signaling: Meshpost.tabSignaling() })
    } catch (e) {
      errors.push(e.name)
    }
    try {
      Meshpost.joinRoom('bad-rtc', {
        signaling: Meshpost.tabSignaling(),
        rtcConfig: { iceServers: [{ urls: 'not-a-valid-url' }] }
      })
    } catch (e) {
      errors.push(e.name)
    }
    // Synchronous adapter callbacks must not throw a TDZ error.
    const syncRoom = Meshpost.joinRoom('sync-adapter', {
      rtcConfig: { iceServers: [] },
      signaling: (d) => {
        d.status('online')
        d.roster(['00000000-0000-4000-8000-000000000001'])
        return { send: () => true, close: () => {} }
      }
    })
    const syncOk = syncRoom.signalingState === 'online'
    syncRoom.leave()

    // Leave sees signalingState === 'closed' inside onPeerLeave and emits 'closed' only once.
    room.leave()
    room.leave()
    let sendAfterLeaveThrew = false
    try {
      room.send(new Uint8Array())
    } catch {
      sendAfterLeaveThrew = true
    }
    const leaveStates = lifecycle.filter(([k]) => k === 'leave').map(([, , s]) => s)
    const closedCount = statusHistory.filter((s) => s === 'closed').length
    return {
      errors,
      syncOk,
      sendAfterLeaveThrew,
      state: room.signalingState,
      leaveStates,
      closedCount
    }
  })
  expect(check.errors.length).toBe(2)
  expect(check.syncOk).toBe(true)
  expect(check.sendAfterLeaveThrew).toBe(true)
  expect(check.state).toBe('closed')
  expect(check.leaveStates).toEqual(['closed', 'closed'])
  expect(check.closedCount).toBe(1)
})

test('playground auto-generates password, shares display names via profile channel, and supports direct chat', async ({
  browser
}) => {
  const first = await browser.newContext(),
    second = await browser.newContext(),
    third = await browser.newContext()
  try {
    const alice = await first.newPage()
    await alice.goto(origin + '/')
    // Fresh room on localhost pre-fills a 128-bit (22-char base64url) password masked by default, with eye toggle.
    await expect(alice.locator('#password')).toHaveAttribute('type', 'password')
    const generatedPass = await alice.locator('#password').inputValue()
    expect(generatedPass).toMatch(/^[A-Za-z0-9_-]{22}$/)
    await expect(alice.locator('#privateTopic')).toBeChecked()
    await alice.locator('#togglePassword').click()
    await expect(alice.locator('#password')).toHaveAttribute('type', 'text')
    await alice.locator('#togglePassword').click()
    await expect(alice.locator('#password')).toHaveAttribute('type', 'password')

    await alice.locator('#displayName').fill('Alice')
    await alice.getByRole('button', { name: 'Join room' }).click()
    await expect(alice.locator('#lockBadge')).toBeVisible()

    // Address bar no longer exposes room or password, while invite link encodes them in #c=.
    expect(alice.url()).not.toContain('pass=')
    expect(alice.url()).not.toContain('room=')
    expect(alice.url()).not.toContain('#c=')
    const inviteUrl = await alice.locator('#invite').getAttribute('href')
    expect(inviteUrl).toContain('#c=')
    expect(inviteUrl).not.toContain('pass=')
    expect(inviteUrl).not.toContain(generatedPass)

    const bob = await second.newPage()
    const carol = await third.newPage()
    await bob.goto(inviteUrl)
    await bob.locator('#displayName').fill('Bob')
    await bob.getByRole('button', { name: 'Join room' }).click()

    await carol.goto(inviteUrl)
    await carol.locator('#displayName').fill('Carol')
    await carol.getByRole('button', { name: 'Join room' }).click()

    await expect(alice.locator('#status')).toContainText('Connected peers: 2', { timeout: 15_000 })
    await expect(bob.locator('#status')).toContainText('Connected peers: 2', { timeout: 15_000 })
    await expect(carol.locator('#status')).toContainText('Connected peers: 2', { timeout: 15_000 })

    // Display names propagate via the 'profile' logical channel.
    await expect(alice.locator('#peerList')).toContainText('Bob (')
    await expect(alice.locator('#peerList')).toContainText('Carol (')

    // Clicking Bob's pill inspects Bob (without silently switching DM target);
    // clicking "Message directly" inside #peerDetails selects Bob in #chatTargetSelect.
    await alice.locator('#peerList button', { hasText: 'Bob (' }).click()
    await expect(alice.locator('#peerDetails')).toBeVisible()
    await expect(alice.locator('#chatTargetSelect')).toHaveValue('')
    await alice.locator('#messagePeerBtn').click()
    await expect(alice.locator('#chatTargetBar')).toHaveClass(/private-mode/)
    await alice.getByLabel('Message', { exact: true }).fill('Secret for Bob')
    await alice.getByRole('button', { name: 'Send to peers' }).click()

    await expect(bob.locator('#messages')).toContainText('Secret for Bob')
    await expect(bob.locator('#messages')).toContainText('Alice (')
    await expect(bob.locator('#messages .msg.direct')).toContainText('Private')
    expect(await carol.locator('#messages').innerText()).not.toContain('Secret for Bob')

    // Peer pills show live connection stats (Direct P2P + Sent/Received bytes) via room.getStats().
    await expect
      .poll(
        async () => alice.locator('#peerList button', { hasText: 'Bob (' }).getAttribute('title'),
        {
          timeout: 10_000
        }
      )
      .toMatch(/Direct P2P.*Sent .*Received /)

    // Chat displays system join/leave notices with updated display names.
    await expect(bob.locator('#messages .msg-system', { hasText: 'Alice (' })).toContainText(
      'joined'
    )
    await alice.locator('#leave').click()
    await expect(alice.locator('#leave')).toHaveText('Confirm leave?')
    await expect(alice.locator('#cancelLeave')).toBeVisible()
    await alice.locator('#leave').click()
    await expect(bob.locator('#messages .msg-system', { hasText: 'left' }).first()).toContainText(
      'Alice ('
    )
  } finally {
    await first.close()
    await second.close()
    await third.close()
  }
})

test('playground automatically connects two isolated browser profiles without checkboxes or config', async ({
  browser
}) => {
  const first = await browser.newContext(),
    second = await browser.newContext()
  try {
    const a = await first.newPage(),
      b = await second.newPage()
    for (const page of [a, b]) {
      await page.goto(origin + '/#room=auto-isolated')
      await page.getByRole('button', { name: 'Join room' }).click()
    }
    await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await a.getByLabel('Message', { exact: true }).fill('Hello across browsers')
    await a.getByRole('button', { name: 'Send to peers' }).click()
    await expect(b.locator('#messages')).toContainText('Hello across browsers')
    await a.locator('#field').hover({ position: { x: 60, y: 60 } })
    await expect(b.locator('#field .pointer')).toHaveCount(1)
  } finally {
    await first.close()
    await second.close()
  }
})

test('maxPeers caps simultaneous peer links for a room', async ({ context }) => {
  const limited = await peer(context, 'capped', { maxPeers: 1 })
  const b = await peer(context, 'capped')
  const c = await peer(context, 'capped')
  await expect.poll(() => ids(limited)).toHaveLength(1)
  // b and c can still connect to each other while limited stays capped at 1 peer.
  await expect.poll(() => ids(b)).toContain(await self(c))
  await expect.poll(() => ids(c)).toContain(await self(b))
  expect(await ids(limited)).toHaveLength(1)
})

test('playground falls back to BroadcastChannel when hosted statically without /ws or /events', async ({
  context
}) => {
  await context.route('**/events*', (route) => route.fulfill({ status: 404 }))
  await context.routeWebSocket(/\/ws(?:\?|$)/, (ws) => ws.close({ code: 1006, reason: 'no-ws' }))
  const a = await context.newPage()
  const b = await context.newPage()
  for (const page of [a, b]) {
    await page.goto(origin + '/#room=static-fallback')
    await page.getByRole('button', { name: 'Join room' }).click()
  }
  await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
  await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
})

test('standalone HTML connects isolated profiles using only pasted text and no checkboxes', async ({
  browser
}) => {
  const first = await browser.newContext(),
    second = await browser.newContext()
  try {
    const a = await first.newPage(),
      b = await second.newPage()
    const network = []
    for (const page of [a, b]) {
      page.on('request', (req) => {
        if (/^https?:/.test(req.url())) network.push(req.url())
      })
      page.on('websocket', (ws) => network.push(ws.url()))
      await page.goto(file + '#room=manual-test&mode=manual')
      await page.getByRole('button', { name: 'Join room' }).click()
    }
    async function apply(page, text) {
      await page.locator('#incoming').fill(text)
      await page.getByRole('button', { name: 'Apply code' }).click()
    }
    const contact = await a.locator('#contact').inputValue()
    await apply(b, contact.replace('manual-test', 'different-room'))
    await expect(b.locator('#manualError')).toContainText('Wrong room')
    await apply(b, contact)
    const used = new Set()
    await expect
      .poll(
        async () => {
          for (const [source, target] of [
            [b, a],
            [a, b]
          ]) {
            const text = await source.locator('#outgoing').inputValue()
            if (text && !used.has(text)) {
              used.add(text)
              await apply(target, text)
            }
          }
          return (
            (await a.locator('#status').innerText()).includes('Connected peers: 1') &&
            (await b.locator('#status').innerText()).includes('Connected peers: 1')
          )
        },
        { timeout: 20_000 }
      )
      .toBe(true)
    await a.getByLabel('Message', { exact: true }).fill('Hello from a file')
    await a.getByRole('button', { name: 'Send to peers' }).click()
    await expect(b.locator('#messages')).toContainText('Hello from a file')
    await a.locator('#field').hover({ position: { x: 50, y: 50 } })
    await expect(b.locator('#field .pointer')).toHaveCount(1)
    expect(network).toEqual([])
  } finally {
    await first.close()
    await second.close()
  }
})

test('room.getStats returns connection stats for connected peers and null otherwise', async ({
  context
}) => {
  const a = await peer(context, 'stats-room')
  const b = await peer(context, 'stats-room')
  await Promise.all([a, b].map((p) => count(p, 1)))
  const [aid, bid] = await Promise.all([a, b].map(self))

  expect(await a.evaluate((id) => room.getStats(id), 'unknown-id')).toBeNull()
  expect(await a.evaluate((id) => room.getStats(id), aid)).toBeNull()

  const payload = Array.from({ length: 512 }, (_, i) => i & 0xff)
  expect(await send(a, payload, { to: bid, delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
  await expect.poll(() => records(b)).toContainEqual([aid, payload, 'reliable'])

  await expect
    .poll(async () => {
      const s = await a.evaluate((id) => room.getStats(id), bid)
      return s && s.bytesSent >= 512 ? s : null
    })
    .not.toBeNull()

  const statsA = await a.evaluate((id) => room.getStats(id), bid)
  expect(statsA).not.toBeNull()
  expect(statsA.route).toBe('direct')
  expect(statsA.rttMs === null || (Number.isInteger(statsA.rttMs) && statsA.rttMs >= 0)).toBe(true)
  expect(statsA.bytesSent).toBeGreaterThanOrEqual(512)
  expect(statsA.bufferedUnreliable).toBeGreaterThanOrEqual(0)
  expect(statsA.bufferedReliable).toBeGreaterThanOrEqual(0)

  await expect
    .poll(async () => {
      const s = await b.evaluate((id) => room.getStats(id), aid)
      return s && s.bytesReceived >= 512 ? s : null
    })
    .not.toBeNull()

  // Exercise all parsePeerStats branches and async edge cases deterministically on the live peer.
  const edgeCases = await a.evaluate(async (id) => {
    const pc = pcs[pcs.length - 1]
    const makeReport = (entries) => new Map(entries)

    // 1. Relay route (remote relay with missing local candidate) + dual data-channel sum + RTT rounding + distinct buffers.
    Object.defineProperty(links[0], 'bufferedAmount', { value: 123, configurable: true })
    Object.defineProperty(links[1], 'bufferedAmount', { value: 456, configurable: true })
    pc.getStats = async () =>
      makeReport([
        ['t1', { type: 'transport', selectedCandidatePairId: 'p1' }],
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
        ['dc1', { type: 'data-channel', bytesSent: 50, bytesReceived: 75 }]
      ])
    const relay = await room.getStats(id)

    // 2. Firefox fallback (no transport, pair.selected === true wins over other succeeded+nominated pairs) + 0ms RTT.
    pc.getStats = async () =>
      makeReport([
        [
          'p_other',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            nominated: true,
            currentRoundTripTime: 0.5,
            localCandidateId: 'lc_host',
            remoteCandidateId: 'rc_host'
          }
        ],
        [
          'p_selected',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            selected: true,
            currentRoundTripTime: 0,
            localCandidateId: 'lc_relay',
            remoteCandidateId: 'rc_host'
          }
        ],
        ['lc_host', { type: 'local-candidate', candidateType: 'host' }],
        ['lc_relay', { type: 'local-candidate', candidateType: 'relay' }],
        ['rc_host', { type: 'remote-candidate', candidateType: 'srflx' }]
      ])
    const firefoxSelected = await room.getStats(id)

    // 3. Nominated fallback + unknown route when only one non-relay candidate is known + negative/NaN RTT -> null.
    pc.getStats = async () =>
      makeReport([
        [
          'p_nom',
          {
            type: 'candidate-pair',
            state: 'succeeded',
            nominated: true,
            currentRoundTripTime: -0.1,
            localCandidateId: 'lc_only'
          }
        ],
        ['lc_only', { type: 'local-candidate', candidateType: 'host' }]
      ])
    const singleCandidate = await room.getStats(id)

    // 4. Succeeded-only fallback with Infinity RTT and no candidates -> route 'unknown', rttMs null.
    pc.getStats = async () =>
      makeReport([
        ['p_succ', { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: Infinity }]
      ])
    const succeededFallback = await room.getStats(id)

    // 5. Rejected pc.getStats() resolves to null instead of rejecting.
    pc.getStats = async () => {
      throw new Error('pc closed')
    }
    const rejected = await room.getStats(id)

    // 6. Calling room.leave() while pc.getStats() is still pending resolves to null.
    let resolvePending
    pc.getStats = () =>
      new Promise((resolve) => {
        resolvePending = resolve
      })
    const pendingPromise = room.getStats(id)
    room.leave()
    resolvePending(makeReport([]))
    const midAwaitLeave = await pendingPromise

    // 7. Calling getStats() after leave() resolves to null.
    const afterLeave = await room.getStats(id)

    return {
      relay,
      firefoxSelected,
      singleCandidate,
      succeededFallback,
      rejected,
      midAwaitLeave,
      afterLeave
    }
  }, bid)

  expect(edgeCases.relay).toEqual({
    rttMs: 24,
    route: 'relay',
    bytesSent: 150,
    bytesReceived: 275,
    bufferedUnreliable: 123,
    bufferedReliable: 456
  })
  expect(edgeCases.firefoxSelected.route).toBe('relay')
  expect(edgeCases.firefoxSelected.rttMs).toBe(0)
  expect(edgeCases.singleCandidate.route).toBe('unknown')
  expect(edgeCases.singleCandidate.rttMs).toBeNull()
  expect(edgeCases.succeededFallback.route).toBe('unknown')
  expect(edgeCases.succeededFallback.rttMs).toBeNull()
  expect(edgeCases.rejected).toBeNull()
  expect(edgeCases.midAwaitLeave).toBeNull()
  expect(edgeCases.afterLeave).toBeNull()
})

test('createChannel multiplexes named logical channels without cross-talk or collisions', async ({
  context
}) => {
  const a = await peer(context, 'channels')
  const b = await peer(context, 'channels')
  await Promise.all([a, b].map((p) => count(p, 1)))
  const [aid, bid] = await Promise.all([a, b].map(self))

  await b.evaluate(() => {
    window.chatMsgs = []
    window.moveMsgs = []
    window.chat2Msgs = []
    Meshpost.createChannel(room, 'chat', { delivery: 'reliable' }).onPacket((from, bytes) =>
      chatMsgs.push([from, [...bytes]])
    )
    // Prefix-overlapping name ('chat2') and different delivery mode must never cross-talk.
    Meshpost.createChannel(room, 'chat2', { delivery: 'reliable' }).onPacket((from, bytes) =>
      chat2Msgs.push([from, [...bytes]])
    )
    Meshpost.createChannel(room, 'move', { delivery: 'unreliable' }).onPacket((from, bytes) =>
      moveMsgs.push([from, [...bytes]])
    )
  })

  const results = await a.evaluate((target) => {
    const errors = []
    for (const args of [
      ['', {}],
      ['x'.repeat(65), {}],
      ['ok', { delivery: 'bogus' }]
    ]) {
      try {
        Meshpost.createChannel(room, args[0], args[1])
      } catch (e) {
        errors.push(e.name)
      }
    }
    const chat = Meshpost.createChannel(room, 'chat', { delivery: 'reliable' })
    const move = Meshpost.createChannel(room, 'move')
    const r1 = Object.fromEntries(chat.send(Uint8Array.from([1, 2, 3]), { to: target }))
    const r2 = Object.fromEntries(move.send(Uint8Array.from([9, 8])))
    const r3 = Object.fromEntries(chat.send(new Uint8Array(0)))
    return { errors, r1, r2, r3 }
  }, bid)

  expect(results.errors).toEqual(['TypeError', 'RangeError', 'TypeError'])
  expect(results.r1).toEqual({ [bid]: 'accepted' })
  expect(results.r2).toEqual({ [bid]: 'accepted' })
  expect(results.r3).toEqual({ [bid]: 'accepted' })

  await expect
    .poll(() => b.evaluate(() => chatMsgs))
    .toEqual([
      [aid, [1, 2, 3]],
      [aid, []]
    ])
  await expect.poll(() => b.evaluate(() => moveMsgs)).toEqual([[aid, [9, 8]]])
  expect(await b.evaluate(() => chat2Msgs)).toEqual([])
})

test('standalone file:// playground automatically connects isolated browsers via mqttSignaling', async ({
  browser
}) => {
  const broker = await startMqttBroker()
  const first = await browser.newContext(),
    second = await browser.newContext()
  try {
    const a = await first.newPage(),
      b = await second.newPage()
    const hash = '#room=file-auto-mqtt&relay=' + encodeURIComponent(broker.url)
    for (const page of [a, b]) {
      await page.goto(file + hash)
      await page.getByRole('button', { name: 'Join room' }).click()
    }
    await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await a.getByLabel('Message', { exact: true }).fill('Auto over file://')
    await a.getByRole('button', { name: 'Send to peers' }).click()
    await expect(b.locator('#messages')).toContainText('Auto over file://')
    await a.locator('#field').hover({ position: { x: 40, y: 40 } })
    await expect(b.locator('#field .pointer')).toHaveCount(1)

    // Stopping the MQTT relay must preserve the already-established P2P WebRTC connection.
    await broker.close()
    await b.getByLabel('Message', { exact: true }).fill('Still alive without broker')
    await b.getByRole('button', { name: 'Send to peers' }).click()
    await expect(a.locator('#messages')).toContainText('Still alive without broker')
  } finally {
    await first.close()
    await second.close()
    await broker.close().catch(() => {})
  }
})

test('duplicate answer delivery and malformed signals do not break a live connection', async ({
  context
}) => {
  async function dupPeer(roomName) {
    const page = await context.newPage()
    await page.goto(origin)
    await page.addScriptTag({ content: library })
    await page.evaluate((roomName) => {
      window.received = []
      window.lifecycle = []
      const base = Meshpost.tabSignaling()
      const signaling = (discovery) => {
        window.injectBadSignal = (from) => {
          discovery.receive(from, { kind: 'offer' })
          discovery.receive(from, { kind: 'bogus' })
          // Forged extreme attempt or invalid SDP must not poison peer.previous or break the link.
          discovery.receive(from, {
            kind: 'offer',
            attempt: Number.MAX_SAFE_INTEGER,
            sdp: 'v=0\r\ninvalid'
          })
          discovery.receive(from, {
            kind: 'offer',
            attempt: 0x7fffffff,
            sdp: 'v=0\r\ninvalid'
          })
        }
        const session = base(discovery)
        return {
          send(to, signal) {
            if (signal.kind === 'answer') {
              // Deliver the exact same answer twice back-to-back before setRemoteDescription settles.
              session.send(to, signal)
              return session.send(to, signal)
            }
            return session.send(to, signal)
          },
          close: () => session.close()
        }
      }
      const room = (window.room = Meshpost.joinRoom(roomName, {
        signaling,
        rtcConfig: { iceServers: [] }
      }))
      room.onPeerJoin((id) => lifecycle.push(['join', id]))
      room.onPeerLeave((id) => lifecycle.push(['leave', id]))
      room.onPacket((from, bytes, delivery) => received.push([from, [...bytes], delivery]))
    }, roomName)
    return page
  }

  const a = await dupPeer('dup-answer')
  const b = await dupPeer('dup-answer')
  await Promise.all([a, b].map((p) => count(p, 1)))
  const [aid, bid] = await Promise.all([a, b].map(self))
  await a.evaluate((id) => injectBadSignal(id), bid)
  await b.evaluate((id) => injectBadSignal(id), aid)
  expect(await send(a, [55, 66], { delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
  await expect.poll(() => records(b)).toContainEqual([aid, [55, 66], 'reliable'])
  for (const p of [a, b])
    expect(await p.evaluate(() => lifecycle.map(([kind]) => kind))).toEqual(['join'])
})

test('top-level appId and password isolate rooms across tabSignaling and mqttSignaling', async ({
  context
}) => {
  const broker = await startMqttBroker()
  try {
    async function tabPeer(roomName, appId, password) {
      const page = await context.newPage()
      await page.goto(origin)
      await page.addScriptTag({ content: library })
      await page.evaluate(
        ([roomName, appId, password]) => {
          const opts = { signaling: Meshpost.tabSignaling(), rtcConfig: { iceServers: [] } }
          if (appId !== undefined) opts.appId = appId
          if (password !== undefined) opts.password = password
          window.room = Meshpost.joinRoom(roomName, opts)
        },
        [roomName, appId, password]
      )
      return page
    }

    const a1 = await tabPeer('shared', 'app-alpha', 'pw-1')
    const a2 = await tabPeer('shared', 'app-alpha', 'pw-1')
    const wrongApp = await tabPeer('shared', 'app-beta', 'pw-1')
    const wrongPass = await tabPeer('shared', 'app-alpha', 'pw-2')
    const noPass = await tabPeer('shared', 'app-alpha', undefined)

    await Promise.all([a1, a2].map((p) => count(p, 1)))
    expect(await ids(wrongApp)).toEqual([])
    expect(await ids(wrongPass)).toEqual([])
    expect(await ids(noPass)).toEqual([])

    // Also verify top-level appId + password propagate cleanly into mqttSignaling().
    async function mqttTopPeer(roomName, appId, password) {
      const page = await context.newPage()
      await page.goto(origin)
      await page.addScriptTag({ content: library })
      await page.evaluate(
        ([roomName, appId, password, url]) => {
          window.room = Meshpost.joinRoom(roomName, {
            appId,
            password,
            signaling: Meshpost.mqttSignaling({ urls: [url] }),
            rtcConfig: { iceServers: [] }
          })
        },
        [roomName, appId, password, broker.url]
      )
      return page
    }

    const m1 = await mqttTopPeer('shared', 'app-one', 'secret')
    const m2 = await mqttTopPeer('shared', 'app-one', 'secret')
    const mOtherApp = await mqttTopPeer('shared', 'app-two', 'secret')
    const mOtherPass = await mqttTopPeer('shared', 'app-one', 'different')

    await Promise.all(
      [m1, m2].map((p) => expect.poll(() => ids(p), { timeout: 15_000 }).toHaveLength(1))
    )
    expect(await ids(mOtherApp)).toEqual([])
    expect(await ids(mOtherPass)).toEqual([])

    // Invalid appId or empty password throw synchronously.
    const invalid = await a1.evaluate(() => {
      const errs = []
      for (const opts of [
        { appId: 'bad app!', signaling: Meshpost.tabSignaling() },
        { password: '', signaling: Meshpost.tabSignaling() }
      ]) {
        try {
          Meshpost.joinRoom('valid', opts)
        } catch (e) {
          errs.push(e.name)
        }
      }
      return errs
    })
    expect(invalid).toEqual(['TypeError', 'TypeError'])
  } finally {
    await broker.close()
  }
})

test('mqttSignaling deduplicates across multiple live brokers, splits unicast topics, sends encrypted bye, and reports initial offline', async ({
  context
}) => {
  const broker1 = await startMqttBroker()
  const broker2 = await startMqttBroker()
  try {
    async function mqttPeer(roomName, urls, password) {
      const page = await context.newPage()
      await page.goto(origin)
      await page.addScriptTag({ content: library })
      await page.evaluate(
        ([roomName, urls, password]) => {
          window.received = []
          window.lifecycle = []
          const room = (window.room = Meshpost.joinRoom(roomName, {
            ...(password !== undefined ? { password } : {}),
            signaling: Meshpost.mqttSignaling({ urls }),
            rtcConfig: { iceServers: [] },
            turnConfig: [{ urls: 'stun:192.0.2.1:3478' }],
            iceGatheringTimeoutMs: 500
          }))
          room.onPeerJoin((id) => lifecycle.push(['join', id]))
          room.onPeerLeave((id) => lifecycle.push(['leave', id]))
          room.onPacket((from, bytes, delivery) => received.push([from, [...bytes], delivery]))
        },
        [roomName, urls, password]
      )
      return page
    }

    const urls = ['ws://127.0.0.1:1/unreachable', broker1.url, broker2.url]
    const a = await mqttPeer('encrypted-room', urls, 'shared-secret')
    const b = await mqttPeer('encrypted-room', urls, 'shared-secret')
    const wrong = await mqttPeer('encrypted-room', urls, 'wrong-secret')

    await Promise.all(
      [a, b].map((p) => expect.poll(() => ids(p), { timeout: 15_000 }).toHaveLength(1))
    )
    const [aid, bid] = await Promise.all([a, b].map(self))
    expect(await send(a, [7, 8, 9], { delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
    await expect.poll(() => records(b)).toContainEqual([aid, [7, 8, 9], 'reliable'])
    expect(await ids(wrong)).toEqual([])
    // Both peers saw only a single join despite 2 live brokers carrying every frame.
    for (const p of [a, b])
      expect(await p.evaluate(() => lifecycle.map(([kind]) => kind))).toEqual(['join'])
    // Unicast SDP/present messages were published to per-peer inbox topics, not the room topic.
    const topics = [...broker1.publishedTopics]
    expect(topics.some((t) => t.endsWith('/' + aid) || t.endsWith('/' + bid))).toBe(true)

    // Encrypted bye notifies B on leave cleanly.
    await a.evaluate(() => room.leave())
    await expect.poll(() => ids(b)).toEqual([])

    // When all MQTT relays are unreachable or hang without CONNACK/SUBACK, signalingState transitions to 'offline'.
    const offlinePage = await mqttPeer('offline-room', ['ws://127.0.0.1:1/dead'], undefined)
    await expect
      .poll(() => offlinePage.evaluate(() => room.signalingState), { timeout: 10_000 })
      .toBe('offline')

    const hungBroker = await startMqttBroker({ silent: true })
    try {
      const hungPage = await context.newPage()
      await hungPage.goto(origin)
      await hungPage.addScriptTag({ content: library })
      const emptyPassRejected = await hungPage.evaluate((url) => {
        let threw = false
        try {
          Meshpost.mqttSignaling({ urls: [url], password: '' })
        } catch (e) {
          threw = e.name === 'TypeError'
        }
        window.room = Meshpost.joinRoom('hung-room', {
          signaling: Meshpost.mqttSignaling({ urls: [url], handshakeTimeoutMs: 400 }),
          rtcConfig: { iceServers: [] }
        })
        return threw
      }, hungBroker.url)
      expect(emptyPassRejected).toBe(true)
      await expect
        .poll(() => hungPage.evaluate(() => room.signalingState), { timeout: 5_000 })
        .toBe('offline')
    } finally {
      await hungBroker.close()
    }
  } finally {
    await broker1.close()
    await broker2.close()
  }
})

test('playground works cleanly on mobile viewports without horizontal overflow', async ({
  browser
}) => {
  const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })
  const ctxB = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true })
  try {
    const a = await ctxA.newPage()
    const b = await ctxB.newPage()
    const consoleErrors = []
    for (const page of [a, b]) {
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text())
      })
    }
    const checkNoOverflow = async (page) => {
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      }))
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth)
    }

    await a.goto(origin + '/#room=mobile-check')
    await b.goto(origin + '/#room=mobile-check')
    await checkNoOverflow(a)
    await checkNoOverflow(b)

    // Inputs must stay >= 16px on mobile to prevent iOS Safari auto-zoom on focus.
    const inputFontSize = await a
      .locator('#name')
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    expect(inputFontSize).toBeGreaterThanOrEqual(16)

    // Join with a max-length 24-char display name on the narrowest 320px screen.
    await a.locator('#displayName').fill('MobileTesterAlpha')
    await b.locator('#displayName').fill('VeryLongMobileDisplayNam')
    await a.getByRole('button', { name: 'Join room' }).click()
    await b.getByRole('button', { name: 'Join room' }).click()

    await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await checkNoOverflow(a)
    await checkNoOverflow(b)

    // Verify touch interaction on the shared pointer field and sending a message.
    await a.locator('#field').tap({ position: { x: 80, y: 80 } })
    await expect(b.locator('#field .pointer')).toHaveCount(1)
    await b.getByLabel('Message', { exact: true }).fill('Hello from mobile!')
    await b.getByRole('button', { name: 'Send to peers' }).click()
    await expect(a.locator('#messages')).toContainText('Hello from mobile!')

    // Verify tapping a peer pill on a narrow 320px touch screen reveals live connection details without overflow.
    const peerPill = b.locator('#peerList button[data-peer-id]').first()
    await expect(b.locator('#peerDetails')).toBeHidden()
    await peerPill.tap()
    await expect(b.locator('#peerDetails')).toBeVisible()
    await expect(b.locator('#peerDetails')).toContainText('Direct P2P', { timeout: 5_000 })
    await expect(b.locator('#peerDetails')).toContainText('Sent')
    await expect(b.locator('#peerDetails')).toContainText('Received')
    await checkNoOverflow(b)
    await peerPill.tap()
    await expect(b.locator('#peerDetails')).toBeHidden()

    await checkNoOverflow(a)
    await checkNoOverflow(b)
    expect(consoleErrors).toEqual([])
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('playground collaborative canvas syncs strokes, clear mine, late-join snapshot, and clear all', async ({
  browser
}) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const ctxC = await browser.newContext()
  try {
    const a = await ctxA.newPage()
    const b = await ctxB.newPage()

    for (const page of [a, b]) {
      await page.goto(origin + '/#room=draw-sync')
      await page.getByRole('button', { name: 'Join room' }).click()
    }
    await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })

    // Helper: count non-transparent pixels in left or right half of #canvas.
    const inkPixels = (page, half) =>
      page.evaluate((side) => {
        const canvas = document.getElementById('canvas')
        const ctx = canvas.getContext('2d')
        const mid = Math.floor(canvas.width / 2)
        const x = side === 'left' ? 0 : mid
        const w = side === 'left' ? mid : canvas.width - mid
        const data = ctx.getImageData(x, 0, w, canvas.height).data
        let count = 0
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) count++
        return count
      }, half)

    const dragInHalf = async (page, side) => {
      const box = await page.locator('#field').boundingBox()
      const x1 = side === 'left' ? box.x + box.width * 0.15 : box.x + box.width * 0.65
      const x2 = side === 'left' ? box.x + box.width * 0.35 : box.x + box.width * 0.85
      const y1 = box.y + box.height * 0.25
      const y2 = box.y + box.height * 0.75
      await page.mouse.move(x1, y1)
      await page.mouse.down()
      await page.mouse.move(x2, y2, { steps: 6 })
      await page.mouse.up()
    }

    // Initially buttons are disabled and canvas is blank.
    await expect(a.locator('#clearMine')).toBeDisabled()
    await expect(a.locator('#clearAll')).toBeDisabled()

    // Peer A draws in left half, Peer B draws in right half.
    await dragInHalf(a, 'left')
    await dragInHalf(b, 'right')

    await expect.poll(() => inkPixels(b, 'left')).toBeGreaterThan(20)
    await expect.poll(() => inkPixels(a, 'right')).toBeGreaterThan(20)
    await expect(a.locator('#clearMine')).toBeEnabled()
    await expect(a.locator('#clearAll')).toBeEnabled()

    // Clear mine on A removes only left-half ink on both peers, preserving B's right-half ink.
    await a.locator('#canvasMoreBtn').click()
    await a.locator('#clearMine').click()
    await expect.poll(() => inkPixels(a, 'left')).toBe(0)
    await expect.poll(() => inkPixels(b, 'left')).toBe(0)
    expect(await inkPixels(a, 'right')).toBeGreaterThan(20)
    expect(await inkPixels(b, 'right')).toBeGreaterThan(20)
    await expect(a.locator('#clearMine')).toBeDisabled()
    await expect(a.locator('#clearAll')).toBeEnabled()

    // Late-joining Peer C receives Peer B's right-half drawing via snapshot on join.
    const c = await ctxC.newPage()
    await c.goto(origin + '/#room=draw-sync')
    await c.getByRole('button', { name: 'Join room' }).click()
    await expect(c.locator('#status')).toContainText('Connected peers: 2', { timeout: 15_000 })
    await expect.poll(() => inkPixels(c, 'right')).toBeGreaterThan(20)
    expect(await inkPixels(c, 'left')).toBe(0)

    // Clear all requires two-step confirmation with explicit Cancel and then clears canvases for everyone.
    await a.locator('#canvasMoreBtn').click()
    await a.locator('#clearAll').click()
    await expect(a.locator('#clearAll')).toHaveText('Confirm clear?')
    await expect(a.locator('#cancelClearAll')).toBeVisible()
    expect(await inkPixels(a, 'right')).toBeGreaterThan(20)
    await a.locator('#clearAll').click()
    await expect.poll(() => inkPixels(a, 'right')).toBe(0)
    await expect.poll(() => inkPixels(b, 'right')).toBe(0)
    await expect.poll(() => inkPixels(c, 'right')).toBe(0)
    await expect(a.locator('#clearAll')).toBeDisabled()
    await expect(b.locator('#clearAll')).toBeDisabled()
  } finally {
    await ctxA.close()
    await ctxB.close()
    await ctxC.close()
  }
})

test('playground auto-rejoins active room on reload until explicit Leave room', async ({
  browser
}) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  try {
    const a = await ctxA.newPage()
    const b = await ctxB.newPage()

    for (const page of [a, b]) {
      await page.goto(origin + '/#room=rejoin-room&pass=keep-me-123')
      await page.getByRole('button', { name: 'Join room' }).click()
    }
    await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })

    // Reloading Peer A (whose URL hash was stripped) automatically rejoins the same protected room.
    await a.reload()
    await expect(a.locator('#session')).toBeVisible()
    await expect(a.locator('#roomTitle')).toHaveText('rejoin-room')
    await expect(a.locator('#lockBadge')).toBeVisible()
    await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })

    // Navigating to a new invite URL takes precedence over the saved session.
    await a.goto(origin + '/#room=other-room')
    await expect(a.locator('#setupCard')).toBeVisible()
    await expect(a.locator('#name')).toHaveValue('other-room')

    // Returning to the bare URL still resumes the saved session until explicit Leave room.
    await a.goto(origin + '/')
    await expect(a.locator('#session')).toBeVisible()
    await expect(a.locator('#roomTitle')).toHaveText('rejoin-room')

    // Explicit Leave room clears sessionStorage; reload then offers a fresh random room.
    await a.locator('#leave').click()
    await expect(a.locator('#setupCard')).toBeVisible()
    await a.reload()
    await expect(a.locator('#setupCard')).toBeVisible()
    await expect(a.locator('#session')).toBeHidden()
    expect(await a.locator('#name').inputValue()).not.toBe('rejoin-room')
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('playground fetches TURN credentials from protected worker, encodes #c= invite, and isolates localStorage', async ({
  browser
}) => {
  const validKey = 'secret-turn-key-42'
  const receivedAuth = []
  const server = createServer((req, res) => {
    const reqOrigin = req.headers.origin
    const cors = {
      'Access-Control-Allow-Origin': reqOrigin || origin,
      Vary: 'Origin'
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization'
      })
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { ...cors, 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
      return
    }
    const auth = req.headers.authorization || ''
    receivedAuth.push(auth)
    if (auth !== `Bearer ${validKey}`) {
      res.writeHead(401, { ...cors, 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid access key' }))
      return
    }
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        iceServers: [
          {
            urls: ['turn:mock.turn.example:443?transport=tcp'],
            username: 'temp-user',
            credential: 'temp-pass'
          }
        ]
      })
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const turnWorkerUrl = `http://127.0.0.1:${server.address().port}`

  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const ctxC = await browser.newContext()
  try {
    // Capture RTCPeerConnection configs on ctxA and ctxB to verify turnConfig injection.
    for (const ctx of [ctxA, ctxB]) {
      await ctx.addInitScript(() => {
        window.__iceConfigs = []
        const OrigPC = window.RTCPeerConnection
        window.RTCPeerConnection = function (config, ...rest) {
          window.__iceConfigs.push(config)
          return new OrigPC(config, ...rest)
        }
        window.RTCPeerConnection.prototype = OrigPC.prototype
      })
    }

    const a = await ctxA.newPage()
    await a.goto(origin + '/')

    // Expand Advanced, enter wrong access key -> 401 stays on setupCard with error.
    await a.locator('#advancedSummary').click()
    await a.locator('#turnUrl').fill(turnWorkerUrl)
    await a.locator('#turnKey').fill('wrong-key')
    await a.getByRole('button', { name: 'Join room' }).click()
    await expect(a.locator('#error')).toContainText('401')
    await expect(a.locator('#setupCard')).toBeVisible()

    // Enter valid key, check Remember, join -> #turnBadge visible, compact #c= invite hides secrets.
    await a.locator('#turnKey').fill(validKey)
    await a.locator('#rememberTurn').check()
    await a.getByRole('button', { name: 'Join room' }).click()
    await expect(a.locator('#session')).toBeVisible()
    await expect(a.locator('#turnBadge')).toBeVisible()
    const inviteUrl = await a.locator('#invite').getAttribute('href')
    expect(inviteUrl).toContain('#c=')
    expect(inviteUrl).not.toContain(validKey)
    expect(inviteUrl).not.toContain('pass=')

    // Opening the #c= invite link in Peer B pre-fills TURN settings and connects with TURN injected.
    const b = await ctxB.newPage()
    await b.goto(inviteUrl)
    await expect(b.locator('#advancedSummary')).toContainText('configured')
    await b.getByRole('button', { name: 'Join room' }).click()
    await expect(b.locator('#session')).toBeVisible()
    await expect(b.locator('#turnBadge')).toBeVisible()
    await expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
    await expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })

    // Verify mock TURN iceServer was actually passed into RTCPeerConnection.
    const hasTurnInPc = await b.evaluate(() =>
      window.__iceConfigs.some((cfg) =>
        cfg?.iceServers?.some((s) =>
          (Array.isArray(s.urls) ? s.urls : [s.urls]).includes(
            'turn:mock.turn.example:443?transport=tcp'
          )
        )
      )
    )
    expect(hasTurnInPc).toBe(true)

    // Reloading Peer A auto-rejoins by re-fetching TURN credentials from the worker.
    const authCountBeforeReload = receivedAuth.length
    await a.reload()
    await expect(a.locator('#session')).toBeVisible()
    await expect(a.locator('#turnBadge')).toBeVisible()
    expect(receivedAuth.length).toBeGreaterThan(authCountBeforeReload)

    // Security check: an invite with `tu` (no `tk`) must NOT leak personal localStorage key or wipe localStorage.
    const c = await ctxC.newPage()
    await c.goto(origin + '/')
    await c.evaluate((saved) => localStorage.setItem('meshpost-turn', JSON.stringify(saved)), {
      url: turnWorkerUrl,
      key: 'personal-secret-do-not-leak'
    })
    const craftedPayload = Buffer.from(JSON.stringify({ r: 'crafted-room', tu: turnWorkerUrl }))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    await c.goto(origin + '/#c=' + craftedPayload)
    expect(await c.locator('#turnKey').inputValue()).toBe('')
    await expect(c.locator('#rememberTurn')).not.toBeChecked()
    await c.getByRole('button', { name: 'Join room' }).click()
    await expect(c.locator('#error')).toContainText('401')
    expect(receivedAuth).not.toContain('Bearer personal-secret-do-not-leak')
    const stillSaved = await c.evaluate(() => JSON.parse(localStorage.getItem('meshpost-turn')))
    expect(stillSaved).toEqual({ url: turnWorkerUrl, key: 'personal-secret-do-not-leak' })

    // Malformed #c= hash does not crash the playground.
    await c.goto(origin + '/#c=!!!not-valid-base64!!!')
    await expect(c.locator('#setupCard')).toBeVisible()
    expect(await c.locator('#name').inputValue()).toMatch(/^room-/)
  } finally {
    await ctxA.close()
    await ctxB.close()
    await ctxC.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('turn-worker enforces Origin + ACCESS_KEY and signs RFC HMAC-SHA1 credentials for coturn', async () => {
  const prevTimingSafeEqual = globalThis.crypto.subtle.timingSafeEqual
  globalThis.crypto.subtle.timingSafeEqual = timingSafeEqual
  try {
    const baseEnv = {
      ALLOWED_ORIGINS: 'https://dimchansky.github.io',
      ACCESS_KEY: 'worker-secret-key',
      TURN_TTL_SECONDS: '600',
      COTURN_URLS:
        'turn:myhome.keenetic.link:3478?transport=udp, turn:myhome.keenetic.link:3478?transport=tcp',
      COTURN_SECRET: 'coturn-shared-hmac-secret'
    }

    // 1. Disallowed origin -> 403 without ACAO
    const badOriginRes = await turnWorker.fetch(
      new Request('https://worker.example/', {
        method: 'POST',
        headers: { Origin: 'https://evil.example', Authorization: 'Bearer worker-secret-key' }
      }),
      baseEnv
    )
    expect(badOriginRes.status).toBe(403)
    expect(badOriginRes.headers.get('Access-Control-Allow-Origin')).toBeNull()

    // 2. Valid CORS preflight -> 204
    const preflightRes = await turnWorker.fetch(
      new Request('https://worker.example/', {
        method: 'OPTIONS',
        headers: { Origin: 'https://dimchansky.github.io' }
      }),
      baseEnv
    )
    expect(preflightRes.status).toBe(204)
    expect(preflightRes.headers.get('Access-Control-Allow-Origin')).toBe(
      'https://dimchansky.github.io'
    )

    // 3. Wrong ACCESS_KEY -> 401 WITH ACAO so browser JS can read the error
    const badKeyRes = await turnWorker.fetch(
      new Request('https://worker.example/', {
        method: 'POST',
        headers: { Origin: 'https://dimchansky.github.io', Authorization: 'Bearer wrong-key' }
      }),
      baseEnv
    )
    expect(badKeyRes.status).toBe(401)
    expect(badKeyRes.headers.get('Access-Control-Allow-Origin')).toBe(
      'https://dimchansky.github.io'
    )

    // 4. Invalid COTURN_URLS -> 500
    const badUrlRes = await turnWorker.fetch(
      new Request('https://worker.example/', {
        method: 'POST',
        headers: {
          Origin: 'https://dimchansky.github.io',
          Authorization: 'Bearer worker-secret-key'
        }
      }),
      { ...baseEnv, COTURN_URLS: 'https://not-a-turn-url.example' }
    )
    expect(badUrlRes.status).toBe(500)

    // 5. Valid request -> 200 with RFC HMAC-SHA1 credentials and unique per-request username suffix
    const before = Math.floor(Date.now() / 1000)
    const okRes = await turnWorker.fetch(
      new Request('https://worker.example/', {
        method: 'POST',
        headers: {
          Origin: 'https://dimchansky.github.io',
          Authorization: 'bearer worker-secret-key'
        }
      }),
      baseEnv
    )
    const after = Math.floor(Date.now() / 1000)
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('Cache-Control')).toBe('no-store')
    const data = await okRes.json()
    expect(data.iceServers).toHaveLength(1)
    const server = data.iceServers[0]
    expect(server.urls).toEqual([
      'turn:myhome.keenetic.link:3478?transport=udp',
      'turn:myhome.keenetic.link:3478?transport=tcp'
    ])
    const [expiryStr, suffix] = server.username.split(':')
    const expiry = Number(expiryStr)
    expect(expiry).toBeGreaterThanOrEqual(before + 600)
    expect(expiry).toBeLessThanOrEqual(after + 600)
    expect(suffix).toMatch(/^[0-9a-f]{8}$/)
    const expectedCred = createHmac('sha1', baseEnv.COTURN_SECRET)
      .update(server.username)
      .digest('base64')
    expect(server.credential).toBe(expectedCred)
  } finally {
    if (prevTimingSafeEqual === undefined) {
      delete globalThis.crypto.subtle.timingSafeEqual
    } else {
      globalThis.crypto.subtle.timingSafeEqual = prevTimingSafeEqual
    }
  }
})

test('ListenOptions ({ once, signal }) on Room and Channel subscriptions', async ({ context }) => {
  const [a, b] = await Promise.all([peer(context, 'listen-opts'), peer(context, 'listen-opts')])
  await Promise.all([count(a, 1), count(b, 1)])

  await b.evaluate(() => {
    window.oncePackets = []
    window.signalPackets = []
    window.preAbortedCalls = 0
    window.chatOnce = []
    window.chatSignal = []
    window.otherChan = []
    window.abortOrder = []

    // 1. Room-level once
    room.onPacket((_from, bytes) => window.oncePackets.push([...bytes]), { once: true })

    // 2. Room-level AbortSignal
    window.roomCtrl = new AbortController()
    room.onPacket((_from, bytes) => window.signalPackets.push([...bytes]), {
      signal: window.roomCtrl.signal
    })

    // 3. Pre-aborted signal never attaches or fires
    const dead = new AbortController()
    dead.abort()
    let deadAddCount = 0
    const origAdd = dead.signal.addEventListener.bind(dead.signal)
    dead.signal.addEventListener = (...args) => {
      deadAddCount++
      return origAdd(...args)
    }
    room.onPacket(() => window.preAbortedCalls++, { signal: dead.signal })
    window.deadAddCount = deadAddCount

    // 4. Channel-level once must ignore packets on other channels/deliveries
    const chat = Meshpost.createChannel(room, 'chat', { delivery: 'reliable' })
    const other = Meshpost.createChannel(room, 'other', { delivery: 'reliable' })
    const chatUnrel = Meshpost.createChannel(room, 'chat', { delivery: 'unreliable' })
    chat.onPacket((_from, bytes) => window.chatOnce.push([...bytes]), { once: true })
    window.chatCtrl = new AbortController()
    chat.onPacket((_from, bytes) => window.chatSignal.push([...bytes]), {
      signal: window.chatCtrl.signal
    })
    other.onPacket((_from, bytes) => window.otherChan.push([...bytes]))
    chatUnrel.onPacket(() => {})

    // 5. Same-tick abort: listener A aborts shared controller before listener B runs
    const shared = new AbortController()
    room.onPacket(
      () => {
        window.abortOrder.push('A')
        shared.abort()
      },
      { signal: shared.signal }
    )
    room.onPacket(() => window.abortOrder.push('B'), { signal: shared.signal })

    // 6. Detach abort listener on explicit unsubscribe and on room.leave()
    const detachCtrl = new AbortController()
    let removedCount = 0
    const origRemove = detachCtrl.signal.removeEventListener.bind(detachCtrl.signal)
    detachCtrl.signal.removeEventListener = (...args) => {
      removedCount++
      return origRemove(...args)
    }
    const unsub = room.onPacket(() => {}, { signal: detachCtrl.signal })
    unsub()
    unsub() // idempotent
    window.explicitRemovedCount = removedCount

    window.leaveCtrl = new AbortController()
    window.leaveRemovedCount = 0
    const origLeaveRemove = window.leaveCtrl.signal.removeEventListener.bind(
      window.leaveCtrl.signal
    )
    window.leaveCtrl.signal.removeEventListener = (...args) => {
      window.leaveRemovedCount++
      return origLeaveRemove(...args)
    }
    room.onPeerLeave(() => {}, { signal: window.leaveCtrl.signal })
  })

  // Send on 'other' channel first, then unreliable 'chat', then two reliable 'chat' packets
  await a.evaluate(() => {
    const other = Meshpost.createChannel(room, 'other', { delivery: 'reliable' })
    const chatUnrel = Meshpost.createChannel(room, 'chat', { delivery: 'unreliable' })
    const chat = Meshpost.createChannel(room, 'chat', { delivery: 'reliable' })
    other.send(Uint8Array.from([1]))
    chatUnrel.send(Uint8Array.from([2]))
    chat.send(Uint8Array.from([3]))
    chat.send(Uint8Array.from([4]))
  })

  await expect.poll(() => b.evaluate(() => window.chatSignal.length)).toBe(2)

  // Now abort both roomCtrl and chatCtrl and send another packet
  const beforeAbortSend = await b.evaluate(() => {
    window.roomCtrl.abort()
    window.chatCtrl.abort()
    return received.length
  })
  await a.evaluate(() => {
    const chat = Meshpost.createChannel(room, 'chat', { delivery: 'reliable' })
    chat.send(Uint8Array.from([5]))
  })
  await expect
    .poll(() => b.evaluate(() => received.length))
    .toBeGreaterThanOrEqual(beforeAbortSend + 1)

  const results = await b.evaluate(() => {
    room.leave()
    // Subscribing after leave() must not attach an abort listener
    const postLeaveCtrl = new AbortController()
    let postLeaveAdd = 0
    postLeaveCtrl.signal.addEventListener = () => {
      postLeaveAdd++
    }
    room.onPacket(() => {}, { signal: postLeaveCtrl.signal })
    return {
      onceCount: window.oncePackets.length,
      signalCount: window.signalPackets.length,
      preAbortedCalls: window.preAbortedCalls,
      deadAddCount: window.deadAddCount,
      chatOnce: window.chatOnce,
      chatSignal: window.chatSignal,
      otherChan: window.otherChan,
      abortOrder: window.abortOrder,
      explicitRemovedCount: window.explicitRemovedCount,
      leaveRemovedCount: window.leaveRemovedCount,
      postLeaveAdd
    }
  })

  expect(results.onceCount).toBe(1)
  expect(results.signalCount).toBeGreaterThanOrEqual(3)
  expect(results.preAbortedCalls).toBe(0)
  expect(results.deadAddCount).toBe(0)
  expect(results.chatOnce).toEqual([[3]])
  expect(results.chatSignal).toEqual([[3], [4]])
  expect(results.otherChan).toEqual([[1]])
  expect(results.abortOrder).toEqual(['A'])
  expect(results.explicitRemovedCount).toBe(1)
  expect(results.leaveRemovedCount).toBe(1)
  expect(results.postLeaveAdd).toBe(0)

  await a.evaluate(() => room.leave())
})

test('room.onError reports room-full, ice-failed, decrypt-failed, and signaling-error with deduplication', async ({
  context
}) => {
  // 1. A full PENDING quota is not room-full: p1 only holds the single pending slot (it never
  //    connects), so p2 waits for a slot instead of being told the room is full. (room-full with
  //    real links and its dedupe are covered by the maxPeers test and tests/unit/room-admission.)
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })
  const roomFullResult = await page.evaluate(() => {
    const errors = []
    let rosterFn
    const room = Meshpost.joinRoom('full-err', {
      maxPeers: 1,
      rtcConfig: { iceServers: [] },
      signaling(discovery) {
        rosterFn = discovery.roster
        discovery.status('online')
        return { send: () => true, close() {} }
      }
    })
    room.onError((e) => errors.push(e))
    const p1 = '00000000-0000-4000-8000-000000000001'
    const p2 = '00000000-0000-4000-8000-000000000002'
    rosterFn([p1, p2])
    rosterFn([p1, p2])
    rosterFn([p1]) // p2 leaves roster
    rosterFn([p1, p2]) // p2 re-enters
    room.leave()
    return errors
  })
  expect(roomFullResult.map((e) => [e.code, e.peerId])).toEqual([])

  // 2. ice-failed emitted once on handshakeTimeoutMs expiry (not spammed across retries)
  const iceFailedResult = await page.evaluate(async () => {
    const errors = []
    let rosterFn
    const room = Meshpost.joinRoom('ice-err', {
      handshakeTimeoutMs: 150,
      iceGatheringTimeoutMs: 50,
      rtcConfig: { iceServers: [] },
      signaling(discovery) {
        rosterFn = discovery.roster
        discovery.status('online')
        // Drop all outgoing offers so handshake times out repeatedly
        return { send: () => true, close() {} }
      }
    })
    room.onError((e) => errors.push(e))
    // Use a peer ID strictly greater than room.id so local peer is the offerer
    const remote = 'ffffffff-ffff-4fff-bfff-ffffffffffff'
    rosterFn([remote])
    await new Promise((r) => setTimeout(r, 900))
    room.leave()
    return errors
  })
  expect(iceFailedResult).toHaveLength(1)
  expect(iceFailedResult[0].code).toBe('ice-failed')
  expect(iceFailedResult[0].peerId).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff')

  // 3. decrypt-failed on mismatched MQTT passwords (rate-limited) + signaling-error on unreachable relay
  const broker = await startMqttBroker()
  try {
    const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all([pA.goto(origin), pB.goto(origin)])
    await Promise.all([
      pA.addScriptTag({ content: library }),
      pB.addScriptTag({ content: library })
    ])

    await pA.evaluate((url) => {
      window.errors = []
      window.room = Meshpost.joinRoom('mqtt-err-room', {
        appId: 'err-app',
        password: 'correct-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.mqttSignaling({ urls: [url], privateTopic: false })
      })
      window.room.onError((e) => window.errors.push(e))
    }, broker.url)

    await expect.poll(() => pA.evaluate(() => window.room.signalingState)).toBe('online')

    await pB.evaluate((url) => {
      window.room = Meshpost.joinRoom('mqtt-err-room', {
        appId: 'err-app',
        password: 'wrong-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.mqttSignaling({ urls: [url], privateTopic: false })
      })
    }, broker.url)

    await expect.poll(() => pA.evaluate(() => window.errors.length)).toBe(1)
    const decryptErrors = await pA.evaluate(() => window.errors)
    expect(decryptErrors[0].code).toBe('decrypt-failed')

    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => window.room.leave())
    ])

    // 4. signaling-error when all MQTT relays fail on startup (polled, no fixed sleep)
    await page.evaluate(() => {
      window.sigErrors = []
      window.deadRoom = Meshpost.joinRoom('dead-relay', {
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.mqttSignaling({
          urls: ['ws://127.0.0.1:1/mqtt'],
          handshakeTimeoutMs: 500
        })
      })
      window.deadRoom.onError((e) => window.sigErrors.push(e))
    })
    await expect
      .poll(() => page.evaluate(() => window.sigErrors.some((e) => e.code === 'signaling-error')), {
        timeout: 5_000
      })
      .toBe(true)
    await page.evaluate(() => window.deadRoom.leave())
  } finally {
    await broker.close()
  }
})

test('wsSignaling connects peers, recovers on disconnect/missed pong, and reports signaling-error', async ({
  context
}) => {
  const { createHash } = await import('node:crypto')
  const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  let respondToPing = true
  const sockets = new Set()
  const wsRooms = new Map()

  function makeFrame(opcode, payload) {
    const len = payload.length
    const header =
      len < 126
        ? Buffer.from([0x80 | opcode, len])
        : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff])
    return Buffer.concat([header, payload])
  }

  const srv = createServer((_req, res) => res.writeHead(404).end())
  srv.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(key + wsGuid)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    sockets.add(socket)
    let roomKey = null
    let peerId = null
    let buf = Buffer.alloc(0)
    const sendJson = (msg) => {
      if (!socket.destroyed) socket.write(makeFrame(0x1, Buffer.from(JSON.stringify(msg), 'utf8')))
    }
    const broadcast = (r) => {
      const m = wsRooms.get(r)
      if (!m) return
      const peers = [...m.keys()]
      for (const fn of m.values()) fn({ type: 'roster', peers })
    }
    const cleanup = () => {
      sockets.delete(socket)
      if (roomKey && peerId) {
        const m = wsRooms.get(roomKey)
        if (m?.get(peerId) === sendJson) {
          m.delete(peerId)
          if (m.size === 0) wsRooms.delete(roomKey)
          else broadcast(roomKey)
        }
      }
      roomKey = null
      peerId = null
    }
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        }
        if (buf.length < off + 4 + len) return
        const mask = buf.subarray(off, off + 4)
        const payload = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i & 3]
        buf = buf.subarray(off + 4 + len)
        if (opcode === 0x8) {
          cleanup()
          socket.end()
          return
        }
        if (opcode !== 0x1) continue
        const msg = JSON.parse(payload.toString('utf8'))
        if (msg.type === 'ping') {
          if (respondToPing) sendJson({ type: 'pong' })
        } else if (msg.type === 'join') {
          roomKey = msg.room
          peerId = msg.id
          let m = wsRooms.get(roomKey)
          if (!m) {
            m = new Map()
            wsRooms.set(roomKey, m)
          }
          m.set(peerId, sendJson)
          broadcast(roomKey)
        } else if (msg.type === 'signal' && roomKey && peerId) {
          wsRooms.get(roomKey)?.get(msg.to)?.({
            type: 'signal',
            from: peerId,
            ...(msg.box !== undefined ? { box: msg.box } : { signal: msg.signal })
          })
        }
      }
    })
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  })

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const wsUrl = `ws://127.0.0.1:${srv.address().port}/ws`

  try {
    const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all([pA.goto(origin), pB.goto(origin)])
    await Promise.all([
      pA.addScriptTag({ content: library }),
      pB.addScriptTag({ content: library })
    ])

    for (const p of [pA, pB]) {
      await p.evaluate((url) => {
        window.received = []
        window.states = []
        window.errors = []
        window.room = Meshpost.joinRoom('ws-room', {
          appId: 'ws-app',
          password: 'ws-secret',
          rtcConfig: { iceServers: [] },
          signaling: Meshpost.wsSignaling(url, { pingIntervalMs: 250 })
        })
        window.room.onPacket((from, bytes, mode) => window.received.push([from, [...bytes], mode]))
        window.room.onSignalingChange((s) => window.states.push(s))
        window.room.onError((e) => window.errors.push(e))
      }, wsUrl)
    }

    await Promise.all([count(pA, 1), count(pB, 1)])
    await pA.evaluate(() => window.room.send(Uint8Array.from([42, 99]), { delivery: 'reliable' }))
    await expect.poll(() => pB.evaluate(() => window.received.length)).toBe(1)
    expect(await pB.evaluate(() => window.received[0][1])).toEqual([42, 99])

    // Stop responding to pings -> awaitingPong triggers disconnect -> reconnects automatically
    respondToPing = false
    await expect.poll(() => pA.evaluate(() => window.states.includes('offline'))).toBe(true)
    respondToPing = true
    await expect
      .poll(() => pA.evaluate(() => window.room.signalingState), { timeout: 10_000 })
      .toBe('online')
    expect(await pA.evaluate(() => window.errors.some((e) => e.code === 'signaling-error'))).toBe(
      true
    )

    // Existing P2P link survived signaling blip
    expect(await pA.evaluate(() => window.room.peers.length)).toBe(1)

    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => window.room.leave())
    ])
  } finally {
    for (const s of sockets) s.destroy()
    await new Promise((resolve) => srv.close(resolve))
  }
})

test('combineSignaling merges rosters, preserves links on child offline, and cleans up on startup throw', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const result = await page.evaluate(() => {
    // 1. Startup throw cleans up already-started child without mutating parent Discovery
    let childAClosed = false
    let parentMutated = false
    const childA = (d) => {
      d.status('online')
      d.roster(['00000000-0000-4000-8000-000000000001'])
      return {
        send: () => true,
        close() {
          childAClosed = true
        }
      }
    }
    const childB = () => {
      throw new Error('boom')
    }
    let threw = false
    try {
      Meshpost.combineSignaling(
        childA,
        childB
      )({
        appId: 'a',
        room: 'r',
        self: '00000000-0000-4000-8000-000000000099',
        status() {
          parentMutated = true
        },
        roster() {
          parentMutated = true
        },
        receive() {
          parentMutated = true
        },
        error() {
          parentMutated = true
        }
      })
    } catch {
      threw = true
    }

    // 2. Roster merge, state aggregation, selective send routing, and child offline cleanup
    const states = []
    const rosters = []
    const forwardedErrors = []
    const sentA = []
    const sentB = []
    let dA
    let dB

    const composite = Meshpost.combineSignaling(
      (d) => {
        dA = d
        d.status('online')
        d.roster(['00000000-0000-4000-8000-000000000001'])
        return {
          send(to, sig) {
            sentA.push([to, sig.kind])
            return true
          },
          close() {}
        }
      },
      (d) => {
        dB = d
        d.status('online')
        d.roster(['00000000-0000-4000-8000-000000000002'])
        return {
          send(to, sig) {
            sentB.push([to, sig.kind])
            return true
          },
          close() {}
        }
      }
    )

    const session = composite({
      appId: 'a',
      room: 'r',
      self: '00000000-0000-4000-8000-000000000099',
      status: (s) => states.push(s),
      roster: (r) => rosters.push([...r].sort()),
      receive() {},
      error: (code, msg) => forwardedErrors.push([code, msg])
    })

    const send1 = session.send('00000000-0000-4000-8000-000000000001', {
      kind: 'need',
      previous: null
    })
    const send2 = session.send('00000000-0000-4000-8000-000000000002', {
      kind: 'need',
      previous: null
    })

    // Child B goes offline -> composite stays 'online', peer 2 removed from merged roster, error forwarded
    dB.status('offline', 'B down')
    dB.error('signaling-error', 'B down')
    const stateAfterBOffline = states[states.length - 1]
    // Child A also goes offline -> composite transitions to 'offline'
    dA.status('offline', 'A down')
    session.close()

    return {
      threw,
      childAClosed,
      parentMutated,
      states,
      rosters,
      sentA,
      sentB,
      send1,
      send2,
      stateAfterBOffline,
      forwardedErrors
    }
  })

  expect(result.threw).toBe(true)
  expect(result.childAClosed).toBe(true)
  expect(result.parentMutated).toBe(false)
  expect(result.states).toEqual(['online', 'offline'])
  expect(result.stateAfterBOffline).toBe('online')
  expect(result.rosters).toEqual([
    ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'],
    ['00000000-0000-4000-8000-000000000001'],
    []
  ])
  expect(result.send1).toBe(true)
  expect(result.send2).toBe(true)
  expect(result.sentA).toEqual([['00000000-0000-4000-8000-000000000001', 'need']])
  expect(result.sentB).toEqual([['00000000-0000-4000-8000-000000000002', 'need']])
  expect(result.forwardedErrors).toEqual([['signaling-error', 'B down']])
})

test('opt-in Trickle ICE accelerates connection, handles out-of-order candidates, and respects combineSignaling/non-trickle', async ({
  context
}) => {
  // 1. withLoopbackFallback on 'ice' signals (candidate: without a= prefix) + combineSignaling trickle/dedupe rules
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const unitResult = await page.evaluate(() => {
    const iceSignal = {
      kind: 'ice',
      attempt: 1,
      candidates: [
        {
          candidate:
            'candidate:1 1 udp 2122260223 abcdef12-3456-7890-abcd-ef1234567890.local 54321 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0
        }
      ]
    }
    const valid = Meshpost.isSignal(iceSignal)
    const augmented = Meshpost.withLoopbackFallback(iceSignal)

    // combineSignaling: mixed trickle + non-trickle -> trickle === false
    const trickleAdapter = (d) => {
      d.status('online')
      return { trickle: true, send: () => true, close() {} }
    }
    const nonTrickleAdapter = (d) => {
      d.status('online')
      return { send: () => true, close() {} }
    }
    const mixedSession = Meshpost.combineSignaling(
      trickleAdapter,
      nonTrickleAdapter
    )({
      appId: 'a',
      room: 'r',
      self: '00000000-0000-4000-8000-000000000099',
      status() {},
      roster() {},
      receive() {}
    })
    const mixedTrickle = mixedSession.trickle
    mixedSession.close()

    // combineSignaling: all-trickle -> trickle === true and deduplicates identical ICE batches
    let d1
    let d2
    const receivedIce = []
    const allTrickleSession = Meshpost.combineSignaling(
      (d) => {
        d1 = d
        d.status('online')
        return { trickle: true, send: () => true, close() {} }
      },
      (d) => {
        d2 = d
        d.status('online')
        return { trickle: true, send: () => true, close() {} }
      }
    )({
      appId: 'a',
      room: 'r',
      self: '00000000-0000-4000-8000-000000000099',
      status() {},
      roster() {},
      receive(_from, sig) {
        if (sig.kind === 'ice') receivedIce.push(sig.candidates.length)
      }
    })
    const remote = '00000000-0000-4000-8000-000000000001'
    d1.receive(remote, iceSignal)
    d2.receive(remote, iceSignal) // exact duplicate should be dropped completely
    const allTrickle = allTrickleSession.trickle
    allTrickleSession.close()

    return {
      valid,
      augmentedCount: augmented.candidates.length,
      loopbackCandidate: augmented.candidates[1]?.candidate ?? null,
      loopbackMid: augmented.candidates[1]?.sdpMid ?? null,
      mixedTrickle,
      allTrickle,
      receivedIce
    }
  })

  expect(unitResult.valid).toBe(true)
  expect(unitResult.augmentedCount).toBe(2)
  expect(unitResult.loopbackCandidate).toBe('candidate:mp1 1 udp 1 127.0.0.1 54321 typ host')
  expect(unitResult.loopbackMid).toBe('0')
  expect(unitResult.mixedTrickle).toBe(false)
  expect(unitResult.allTrickle).toBe(true)
  expect(unitResult.receivedIce).toEqual([1])

  // 2. Real browser Trickle ICE with unreachable STUN + deterministic out-of-order 'ice' before 'offer'
  const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin), pB.goto(origin)])
  await Promise.all([pA.addScriptTag({ content: library }), pB.addScriptTag({ content: library })])

  const start = Date.now()
  for (const p of [pA, pB]) {
    await p.evaluate(() => {
      const base = Meshpost.tabSignaling()
      window.sawIceSignal = false
      const signaling = (discovery) => {
        const session = base(discovery)
        return {
          trickle: true,
          send(to, signal) {
            if (signal.kind === 'ice') window.sawIceSignal = true
            // Delay offers on both peers so early trickle 'ice' deterministically arrives before 'offer'
            if (signal.kind === 'offer') {
              setTimeout(() => session.send(to, signal), 120)
              return true
            }
            return session.send(to, signal)
          },
          close: () => session.close()
        }
      }
      window.room = Meshpost.joinRoom('trickle-room', {
        signaling,
        // Unreachable STUN + long iceGatheringTimeoutMs: Trickle ICE must still connect quickly!
        iceGatheringTimeoutMs: 15_000,
        rtcConfig: { iceServers: [{ urls: 'stun:192.0.2.1:3478' }] }
      })
    })
  }

  await Promise.all([count(pA, 1), count(pB, 1)])
  const elapsed = Date.now() - start
  expect(elapsed).toBeLessThan(8000)
  const sawIce = await Promise.all([
    pA.evaluate(() => window.sawIceSignal),
    pB.evaluate(() => window.sawIceSignal)
  ])
  expect(sawIce.some(Boolean)).toBe(true)

  // 3. Dedicated non-trickle adapter (trickle omitted) still respects iceGatheringTimeoutMs and never emits 'ice'
  const [pC, pD] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([pC.goto(origin), pD.goto(origin)])
  await Promise.all([pC.addScriptTag({ content: library }), pD.addScriptTag({ content: library })])

  for (const p of [pC, pD]) {
    await p.evaluate(() => {
      const base = Meshpost.tabSignaling()
      window.sawIce = false
      const nonTrickle = (discovery) => {
        const session = base(discovery)
        return {
          send(to, signal) {
            if (signal.kind === 'ice') window.sawIce = true
            return session.send(to, signal)
          },
          close: () => session.close()
        }
      }
      window.room = Meshpost.joinRoom('nontrickle-room', {
        signaling: nonTrickle,
        iceGatheringTimeoutMs: 400,
        rtcConfig: { iceServers: [{ urls: 'stun:192.0.2.1:3478' }] }
      })
    })
  }

  await Promise.all([count(pC, 1), count(pD, 1)])
  expect(await pC.evaluate(() => window.sawIce)).toBe(false)
  expect(await pD.evaluate(() => window.sawIce)).toBe(false)

  await Promise.all([pA, pB, pC, pD].map((p) => p.evaluate(() => window.room.leave())))
})

test('createBlobChannel transfers 0-byte, small, and large (512 KiB) blobs with backpressure, maxReceiveBytes, and AbortSignal', async ({
  context
}) => {
  const [a, b, c] = await Promise.all([
    peer(context, 'blob-room'),
    peer(context, 'blob-room'),
    peer(context, 'blob-room')
  ])
  await Promise.all([count(a, 2), count(b, 2), count(c, 2)])

  // b accepts up to 1 MiB; c caps at 64 KiB
  await b.evaluate(() => {
    window.blobs = []
    window.progresses = []
    window.blobCh = Meshpost.createBlobChannel(room, 'files', { maxReceiveBytes: 1024 * 1024 })
    window.blobCh.onBlob((from, bytes) =>
      window.blobs.push([from, bytes.byteLength, bytes[0], bytes[bytes.byteLength - 1]])
    )
    window.blobCh.onProgress((from, p) =>
      window.progresses.push([from, p.receivedBytes, p.totalBytes])
    )
  })
  await c.evaluate(() => {
    window.blobs = []
    window.blobCh = Meshpost.createBlobChannel(room, 'files', { maxReceiveBytes: 64 * 1024 })
    window.blobCh.onBlob((from, bytes) => window.blobs.push([from, bytes.byteLength]))
  })

  // 1. 0-byte blob + 512 KiB broadcast blob (triggers reliable backpressure drain!)
  const sendOutcome = await a.evaluate(async () => {
    const ch = Meshpost.createBlobChannel(room, 'files')
    window.blobCh = ch
    const emptyRes = Object.fromEntries(await ch.send(new Uint8Array(0)))

    const big = new Uint8Array(512 * 1024)
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff
    const progressPeers = new Set()
    const bigRes = Object.fromEntries(
      await ch.send(big, {
        onProgress(peerId) {
          progressPeers.add(peerId)
        }
      })
    )
    return { emptyRes, bigRes, progressCount: progressPeers.size }
  })

  expect(Object.values(sendOutcome.emptyRes)).toEqual(['sent', 'sent'])
  expect(Object.values(sendOutcome.bigRes)).toEqual(['sent', 'sent'])
  expect(sendOutcome.progressCount).toBe(2)

  // b receives both 0-byte and 512 KiB blobs intact
  await expect.poll(() => b.evaluate(() => window.blobs.length)).toBe(2)
  const bBlobs = await b.evaluate(() => window.blobs)
  expect(bBlobs[0][1]).toBe(0)
  expect(bBlobs[1][1]).toBe(512 * 1024)
  expect(bBlobs[1][2]).toBe(0)
  expect(bBlobs[1][3]).toBe(255)
  expect(await b.evaluate(() => window.progresses.length)).toBeGreaterThan(5)

  // c receives only the 0-byte blob + a small sentinel blob (proving the 512 KiB blob was dropped, not still in flight)
  await a.evaluate(() => window.blobCh.send(Uint8Array.from([9, 8, 7])))
  await expect.poll(() => c.evaluate(() => window.blobs.length)).toBe(2)
  expect(await c.evaluate(() => window.blobs.map((b) => b[1]))).toEqual([0, 3])

  // 2. AbortSignal cancellation mid-transfer
  const abortRes = await a.evaluate(async () => {
    const ctrl = new AbortController()
    const huge = new Uint8Array(512 * 1024)
    const res = await window.blobCh.send(huge, {
      signal: ctrl.signal,
      onProgress(_peerId, sentBytes) {
        if (sentBytes > 0) ctrl.abort()
      }
    })
    return Object.fromEntries(res)
  })
  expect(Object.values(abortRes)).toEqual(['aborted', 'aborted'])

  // 3. Clean teardown
  await b.evaluate(() => window.blobCh.close())
  await c.evaluate(() => window.blobCh.close())
  await Promise.all([a, b, c].map((p) => p.evaluate(() => room.leave())))
})

test('MediaStream support: offline in-band renegotiation, glare collision, removeStream, late-joiner, and selective per-peer stream', async ({
  context
}) => {
  const [a, b] = await Promise.all([peer(context, 'voice-room'), peer(context, 'voice-room')])
  await Promise.all([count(a, 1), count(b, 1)])

  const initVoiceHelpers = async (p) => {
    await p.evaluate(() => {
      window.remoteStreams = []
      window.endedStreams = []
      window.makeAudioStream = () => {
        const ctx = new AudioContext()
        const osc = ctx.createOscillator()
        const dest = ctx.createMediaStreamDestination()
        osc.connect(dest)
        osc.start()
        window._audioCtxs = window._audioCtxs || []
        window._audioCtxs.push(ctx)
        return dest.stream
      }
      room.onPeerStream((peerId, stream) => {
        window.remoteStreams.push([peerId, stream.id, stream.getAudioTracks().length])
      })
      room.onPeerStreamEnd((peerId, stream) => {
        window.endedStreams.push([peerId, stream.id])
      })
    })
  }
  await Promise.all([initVoiceHelpers(a), initVoiceHelpers(b)])

  // 1. Pause discovery on both peers to prove mid-session renegotiation works completely offline!
  await Promise.all([a.evaluate(() => pauseDiscovery()), b.evaluate(() => pauseDiscovery())])

  // 2. Simultaneous addStream glare collision (both peers add a broadcast audio stream at once)
  await Promise.all([
    a.evaluate(() => {
      window.myStream = window.makeAudioStream()
      room.addStream(window.myStream)
    }),
    b.evaluate(() => {
      window.myStream = window.makeAudioStream()
      room.addStream(window.myStream)
    })
  ])

  await Promise.all([
    expect.poll(() => a.evaluate(() => window.remoteStreams.length)).toBe(1),
    expect.poll(() => b.evaluate(() => window.remoteStreams.length)).toBe(1)
  ])
  expect(await a.evaluate(() => window.remoteStreams[0][2])).toBe(1)
  expect(await b.evaluate(() => window.remoteStreams[0][2])).toBe(1)

  // 3. removeStream on b fires onPeerStreamEnd on a while data channels keep working
  await b.evaluate(() => room.removeStream(window.myStream))
  await expect.poll(() => a.evaluate(() => window.endedStreams.length)).toBe(1)
  await send(b, [7, 8, 9], { delivery: 'reliable' })
  await expect.poll(() => records(a)).toHaveLength(1)

  // 4. Resume discovery and join a 3rd peer (c): c automatically receives a's active broadcast stream
  await Promise.all([a.evaluate(() => resumeDiscovery()), b.evaluate(() => resumeDiscovery())])
  const c = await peer(context, 'voice-room')
  await initVoiceHelpers(c)
  await Promise.all([count(a, 2), count(b, 2), count(c, 2)])
  await expect.poll(() => c.evaluate(() => window.remoteStreams.length)).toBe(1)

  // 5. Selective per-peer stream: b sends a targeted stream ONLY to c (a must not receive a new stream)
  const cId = await self(c)
  const aBefore = await a.evaluate(() => window.remoteStreams.length)
  await b.evaluate((targetId) => {
    window.directStream = window.makeAudioStream()
    room.addStream(window.directStream, targetId)
  }, cId)
  await expect.poll(() => c.evaluate(() => window.remoteStreams.length)).toBe(2)
  expect(await a.evaluate(() => window.remoteStreams.length)).toBe(aBefore)

  await Promise.all([a, b, c].map((p) => p.evaluate(() => room.leave())))
})

test('playground shares a >16 KiB file P2P over createBlobChannel with sanitized filename', async ({
  context
}) => {
  const [a, b] = await Promise.all([context.newPage(), context.newPage()])
  const url = `${origin}/#room=file-demo&pass=demo-secret`
  await Promise.all([a.goto(url), b.goto(url)])
  await Promise.all([a.locator('#joinBtn').click(), b.locator('#joinBtn').click()])
  await Promise.all([
    expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 }),
    expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
  ])

  const payload = Buffer.alloc(32 * 1024, 0x61)
  await a.locator('#fileInput').setInputFiles({
    name: 'report-32k.txt',
    mimeType: 'text/plain',
    buffer: payload
  })

  await expect(b.locator('#messages .msg-file-link')).toHaveText('report-32k.txt', {
    timeout: 15_000
  })
  await expect(b.locator('#messages .msg-file-link')).toHaveAttribute('download', 'report-32k.txt')

  // Send a valid 1x1 PNG image and verify clicking its preview opens and closes the lightbox.
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
  await a.locator('#fileInput').setInputFiles({
    name: 'pixel.png',
    mimeType: 'image/png',
    buffer: png1x1
  })
  await expect(b.locator('#messages .msg-img-btn')).toBeVisible({ timeout: 15_000 })
  await b.locator('#messages .msg-img-btn').click()
  await expect(b.locator('#lightbox')).toHaveAttribute('open', '')
  await expect(b.locator('#lightboxCaption')).toHaveText('pixel.png')
  await b.locator('#lightboxClose').click()
  await expect(b.locator('#lightbox')).not.toHaveAttribute('open', '')

  await Promise.all([a.locator('#leave').click(), b.locator('#leave').click()])
})

test('v0.2 audit regressions: blob timeout/disconnect/ListenOptions/flood, combineSignaling recovery/spoof, wsSignaling reconnect:false, and MediaStream edge cases', async ({
  context
}) => {
  // 1. combineSignaling: offline->online recovery, overlapping peer survival, and spoofed attempt:0x7fffffff ICE resilience
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const combineAudit = await page.evaluate(() => {
    let d1
    let d2
    const states = []
    const rosters = []
    const iceReceived = []
    const sent2 = []
    const peer1 = '00000000-0000-4000-8000-000000000001'
    const session = Meshpost.combineSignaling(
      (d) => {
        d1 = d
        d.status('online')
        d.roster([peer1])
        return { trickle: true, send: () => true, close() {} }
      },
      (d) => {
        d2 = d
        d.status('online')
        d.roster([peer1])
        return {
          trickle: true,
          send(to, sig) {
            sent2.push([to, sig.kind])
            return true
          },
          close() {}
        }
      }
    )({
      appId: 'a',
      room: 'r',
      self: '00000000-0000-4000-8000-000000000099',
      status: (s) => states.push(s),
      roster: (r) => rosters.push([...r]),
      receive(_from, sig) {
        if (sig.kind === 'ice') iceReceived.push(sig.attempt)
      }
    })

    // Overlapping peer1 survives child1 going offline and send routes through child2
    d1.status('offline')
    const routedViaChild2 = session.send(peer1, { kind: 'need', previous: null })

    // Both offline -> composite offline -> child2 recovers -> composite online
    d2.status('offline')
    d2.status('online')

    // Spoofed attempt 0x7fffffff does not blackhole legitimate lower attempt 5
    d1.receive(peer1, { kind: 'ice', attempt: 0x7fffffff, candidates: [{ candidate: '' }] })
    d2.receive(peer1, { kind: 'ice', attempt: 5, candidates: [{ candidate: 'candidate:1' }] })
    session.close()
    return { states, rosters, routedViaChild2, sent2Count: sent2.length, iceReceived }
  })
  expect(combineAudit.routedViaChild2).toBe(true)
  expect(combineAudit.sent2Count).toBe(1)
  expect(combineAudit.states).toEqual(['online', 'offline', 'online'])
  expect(combineAudit.iceReceived).toEqual([0x7fffffff, 5])

  // 2. wsSignaling with reconnect:false stays offline after startup failure
  await page.evaluate(() => {
    window.wsStates = []
    window.wsNoReconnectRoom = Meshpost.joinRoom('ws-noreconnect', {
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.wsSignaling('ws://127.0.0.1:1/ws', {
        reconnect: false,
        handshakeTimeoutMs: 300
      })
    })
    window.wsNoReconnectRoom.onSignalingChange((s) => window.wsStates.push(s))
  })
  await expect
    .poll(() => page.evaluate(() => window.wsNoReconnectRoom.signalingState), { timeout: 5_000 })
    .toBe('offline')
  await page.evaluate(() => window.wsNoReconnectRoom.leave())

  // 3. createBlobChannel: receiveTimeoutMs, ListenOptions ({ once, signal }), 1-byte flood drop, and peer disconnect mid-transfer
  const [a, b] = await Promise.all([peer(context, 'audit-blob'), peer(context, 'audit-blob')])
  await Promise.all([count(a, 1), count(b, 1)])

  await b.evaluate(() => {
    window.onceBlobs = 0
    window.signalBlobs = 0
    window.allBlobs = []
    window.blobCtrl = new AbortController()
    window.blobCh = Meshpost.createBlobChannel(room, 'audit-files', { receiveTimeoutMs: 150 })
    window.blobCh.onBlob(() => window.onceBlobs++, { once: true })
    window.blobCh.onBlob(() => window.signalBlobs++, { signal: window.blobCtrl.signal })
    window.blobCh.onBlob((_from, bytes) => window.allBlobs.push(bytes.byteLength))
  })

  // Send two small blobs -> onceBlobs === 1, signalBlobs === 2; then abort signal and send 3rd
  await a.evaluate(async () => {
    window.blobCh = Meshpost.createBlobChannel(room, 'audit-files')
    await window.blobCh.send(Uint8Array.from([1]))
    await window.blobCh.send(Uint8Array.from([2]))
  })
  await expect.poll(() => b.evaluate(() => window.signalBlobs)).toBe(2)
  await b.evaluate(() => window.blobCtrl.abort())
  await a.evaluate(async () => {
    await window.blobCh.send(Uint8Array.from([3]))
  })

  // Send a stalled START frame (totalBytes=100, 0 payload) -> receiveTimeoutMs drops it; then send 1-byte flood -> dropped
  await a.evaluate(() => {
    const raw = Meshpost.createChannel(room, 'audit-files', { delivery: 'reliable' })
    const stalledStart = new Uint8Array(9)
    stalledStart[0] = 0x01
    new DataView(stalledStart.buffer).setUint32(1, 777)
    new DataView(stalledStart.buffer).setUint32(5, 100)
    raw.send(stalledStart)

    // 1-byte flood exceeding maxFrames (Math.ceil(100/256)+64 = 65 frames)
    const floodStart = new Uint8Array(9)
    floodStart[0] = 0x01
    new DataView(floodStart.buffer).setUint32(1, 888)
    new DataView(floodStart.buffer).setUint32(5, 100)
    raw.send(floodStart)
    for (let i = 0; i < 70; i++) {
      const f = new Uint8Array(6)
      f[0] = 0x02
      new DataView(f.buffer).setUint32(1, 888)
      f[5] = i & 0xff
      raw.send(f)
    }
  })

  // Send a sentinel blob after 777 (stalled) and 888 (1-byte flood) to prove neither 777 nor 888 delivered
  await a.evaluate(() => window.blobCh.send(Uint8Array.from([4, 5])))
  await expect.poll(() => b.evaluate(() => window.allBlobs.length)).toBe(4)
  expect(await b.evaluate(() => window.allBlobs)).toEqual([1, 1, 1, 2])
  expect(await b.evaluate(() => [window.onceBlobs, window.signalBlobs])).toEqual([1, 2])

  // 4. MediaStream: selective removeStream + onPeerStreamEnd on peer disconnect
  await b.evaluate(() => {
    window.ended = []
    window.started = []
    room.onPeerStream((id, s) => window.started.push([id, s.id]))
    room.onPeerStreamEnd((id, s) => window.ended.push([id, s.id]))
  })
  const bId = await self(b)
  await a.evaluate((targetId) => {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const dest = ctx.createMediaStreamDestination()
    osc.connect(dest)
    osc.start()
    window._s1 = dest.stream
    const dest2 = ctx.createMediaStreamDestination()
    osc.connect(dest2)
    window._s2 = dest2.stream
    room.addStream(window._s1, targetId)
    room.addStream(window._s2)
  }, bId)
  await expect.poll(() => b.evaluate(() => window.started.length)).toBe(2)

  // Selective removeStream(s1, bId) fires first onPeerStreamEnd
  await a.evaluate((targetId) => room.removeStream(window._s1, targetId), bId)
  await expect.poll(() => b.evaluate(() => window.ended.length)).toBe(1)

  // Peer a leaves -> b receives onPeerStreamEnd for remaining s2 before onPeerLeave
  await a.evaluate(() => room.leave())
  await expect.poll(() => b.evaluate(() => window.ended.length)).toBe(2)
  await b.evaluate(() => room.leave())
})

test('playground voice UX: 3-state mic toggle, KeyM shortcut, Stop mic, and autoplay-blocked unlock', async ({
  context
}) => {
  const [a, b] = await Promise.all([context.newPage(), context.newPage()])
  const url = `${origin}/#room=voice-ux-demo&pass=demo-secret`

  // Mock getUserMedia on page `a` with a real Web Audio MediaStream and capture constraints.
  await a.addInitScript(() => {
    window.__micConstraints = null
    window.__micTrack = null
    const mockGetUserMedia = async (constraints) => {
      window.__micConstraints = constraints
      const ctx = new AudioContext()
      const osc = ctx.createOscillator()
      const dest = ctx.createMediaStreamDestination()
      osc.connect(dest)
      osc.start()
      window.__micTrack = dest.stream.getAudioTracks()[0]
      return dest.stream
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: mockGetUserMedia }
    })
  })

  // Simulate real iOS Safari Autoplay + Web Audio behavior on page `b`:
  // - AudioContext starts in iOS `'interrupted'` state; resume() outside a valid
  //   activation gesture (e.g. during initial load or `pointerdown`) NEVER rejects —
  //   its Promise stays pending forever until `touchend`/`click` activates audio.
  // - HTMLMediaElement.play() rejects with `NotAllowedError` both initially and on `pointerdown`,
  //   succeeding only once `touchend`/`click` grants activation.
  await b.addInitScript(() => {
    const origPlay = HTMLMediaElement.prototype.play
    const origResume = AudioContext.prototype.resume
    const origStateDesc = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'state')

    window.__iosArmGate = false
    window.__inIosGesture = false
    window.__ctxUnlocked = false
    window.__mediaUnlocked = false
    window.__playAttempts = 0
    window.__resumeCalls = 0
    const pendingResumes = []
    const trackedContexts = new Set()

    const enterIosGesture = () => {
      if (!window.__iosArmGate) return
      window.__inIosGesture = true
      queueMicrotask(() => {
        window.__inIosGesture = false
      })
    }

    // Register BEFORE app scripts so touchend/click open a synchronous gesture window,
    // while pointerdown deliberately does NOT open a gesture window on iOS Safari.
    window.addEventListener('touchend', enterIosGesture, { capture: true })
    window.addEventListener('click', enterIosGesture, { capture: true })

    Object.defineProperty(BaseAudioContext.prototype, 'state', {
      configurable: true,
      get() {
        trackedContexts.add(this)
        if (!window.__ctxUnlocked) return 'interrupted'
        return origStateDesc ? origStateDesc.get.call(this) : 'running'
      }
    })

    AudioContext.prototype.resume = function (...args) {
      trackedContexts.add(this)
      window.__resumeCalls++
      if (!window.__ctxUnlocked && !window.__inIosGesture) {
        return new Promise((resolve) => {
          pendingResumes.push(() => {
            void origResume.apply(this, args).then(resolve, resolve)
          })
        })
      }
      if (!window.__ctxUnlocked) {
        window.__ctxUnlocked = true
        queueMicrotask(() => {
          for (const ctx of trackedContexts) {
            try {
              ctx.dispatchEvent(new Event('statechange'))
            } catch {
              // ignore
            }
          }
          while (pendingResumes.length > 0) pendingResumes.shift()()
        })
      }
      return origResume.apply(this, args)
    }

    HTMLMediaElement.prototype.play = function (...args) {
      window.__playAttempts++
      if (!window.__mediaUnlocked && !window.__inIosGesture) {
        this.pause()
        return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'))
      }
      window.__mediaUnlocked = true
      return origPlay.apply(this, args)
    }
  })

  await Promise.all([a.goto(url), b.goto(url)])
  await Promise.all([a.locator('#joinBtn').click(), b.locator('#joinBtn').click()])
  await Promise.all([
    expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 }),
    expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
  ])

  await expect(a.locator('#voiceToggle')).toHaveText('Mic: OFF')
  await expect(a.locator('#stopMic')).toBeHidden()
  await expect(b.locator('#audioUnlock')).toBeHidden()

  // First click on Mic: OFF acquires mic with voice constraints and starts streaming.
  await a.locator('#voiceToggle').click()
  await expect(a.locator('#voiceToggle')).toHaveText('Mic: ON')
  await expect(a.locator('#stopMic')).toBeVisible()
  const constraints = await a.evaluate(() => window.__micConstraints)
  expect(constraints).toEqual({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    }
  })

  // Page `b` receives the remote stream, hits NotAllowedError + interrupted AudioContext,
  // and shows the unlock banner.
  await expect(b.locator('#audioUnlock')).toBeVisible({ timeout: 15_000 })

  // Arm the iOS gesture gate: fire `pointerdown` first (leaves AudioContext.resume() hanging
  // in pending and rejects audio.play() with NotAllowedError), then fire `touchend` and verify
  // there is NO deadlock — both <audio> and AudioContext unlock cleanly.
  await b.evaluate(() => {
    window.__iosArmGate = true
    document
      .getElementById('audioUnlock')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  })
  await expect(b.locator('#audioUnlock')).toBeVisible()
  expect(await b.evaluate(() => window.__playAttempts)).toBe(2)

  await b.evaluate(() => {
    document.getElementById('audioUnlock').dispatchEvent(new Event('touchend', { bubbles: true }))
  })
  await expect(b.locator('#audioUnlock')).toBeHidden({ timeout: 10_000 })
  const iosStats = await b.evaluate(() => ({
    playAttempts: window.__playAttempts,
    resumeCalls: window.__resumeCalls,
    anyPaused: [...document.querySelectorAll('audio')].some((el) => el.paused)
  }))
  expect(iosStats.playAttempts).toBeGreaterThanOrEqual(3)
  expect(iosStats.resumeCalls).toBeGreaterThanOrEqual(3)
  expect(iosStats.anyPaused).toBe(false)

  // KeyM soft-mutes local mic without releasing hardware.
  await a.keyboard.press('KeyM')
  await expect(a.locator('#voiceToggle')).toHaveText('Mic: Muted')
  await expect(a.locator('#stopMic')).toBeVisible()
  expect(await a.evaluate(() => window.__micTrack.enabled)).toBe(false)

  // KeyM inside text input does not toggle mic.
  await a.locator('#message').focus()
  await a.keyboard.press('KeyM')
  await expect(a.locator('#voiceToggle')).toHaveText('Mic: Muted')
  await a.locator('#message').blur()

  // KeyM outside input unmutes local mic.
  await a.keyboard.press('KeyM')
  await expect(a.locator('#voiceToggle')).toHaveText('Mic: ON')
  expect(await a.evaluate(() => window.__micTrack.enabled)).toBe(true)

  // Stop mic releases hardware track and resets to Mic: OFF.
  await a.locator('#stopMic').click()
  await expect(a.locator('#voiceToggle')).toHaveText('Mic: OFF')
  await expect(a.locator('#stopMic')).toBeHidden()
  expect(await a.evaluate(() => window.__micTrack.readyState)).toBe('ended')

  await Promise.all([a.locator('#leave').click(), b.locator('#leave').click()])
})

test('playground pro UX: stroke undo/redo sync, brush color/size, inline rename, and dark theme', async ({
  context
}) => {
  const [a, b] = await Promise.all([context.newPage(), context.newPage()])
  const url = `${origin}/#room=pro-ux-demo&pass=demo-secret`
  await Promise.all([a.goto(url), b.goto(url)])

  // Dark theme toggle updates data-theme attribute.
  await a.locator('#themeToggle').click()
  const themeAfterToggle = await a.evaluate(() => document.documentElement.dataset.theme)
  expect(['dark', 'light']).toContain(themeAfterToggle)

  await Promise.all([a.locator('#joinBtn').click(), b.locator('#joinBtn').click()])
  await Promise.all([
    expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 }),
    expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
  ])

  const inkPixels = (page, region) =>
    page.evaluate((side) => {
      const c = document.getElementById('canvas')
      const ctx = c.getContext('2d')
      const half = Math.floor(c.width / 2)
      const x = side === 'right' ? half : 0
      const w = side === 'right' ? c.width - half : half
      const { data } = ctx.getImageData(x, 0, w, c.height)
      let count = 0
      for (let i = 3; i < data.length; i += 4) if (data[i] > 20) count++
      return count
    }, region)

  const stroke = async (page, x1, y1, x2, y2) => {
    const box = await page.locator('#field').boundingBox()
    await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 6 })
    await page.mouse.up()
  }

  // Pick Red color + Large brush on A and draw two strokes on the left half; B draws on the right.
  await a.locator('#colorMenuBtn').click()
  await a.getByRole('button', { name: 'Brush color Red' }).click()
  await a.getByRole('button', { name: 'Large brush' }).click()
  await stroke(a, 0.1, 0.25, 0.35, 0.25)
  await stroke(a, 0.1, 0.65, 0.35, 0.65)
  await stroke(b, 0.65, 0.3, 0.9, 0.7)

  await expect.poll(() => inkPixels(b, 'left')).toBeGreaterThan(100)
  await expect.poll(() => inkPixels(a, 'right')).toBeGreaterThan(20)
  const bothStrokesOnB = await inkPixels(b, 'left')

  // Undo one stroke via button -> partial left ink remains on both peers, B's right ink untouched.
  await a.locator('#undoStroke').click()
  await expect.poll(() => inkPixels(b, 'left')).toBeLessThan(bothStrokesOnB)
  expect(await inkPixels(b, 'left')).toBeGreaterThan(20)
  expect(await inkPixels(a, 'right')).toBeGreaterThan(20)

  // Undo second stroke via Ctrl+Z -> left half clears completely on both peers.
  await a.keyboard.press('Control+KeyZ')
  await expect.poll(() => inkPixels(a, 'left')).toBe(0)
  await expect.poll(() => inkPixels(b, 'left')).toBe(0)
  expect(await inkPixels(b, 'right')).toBeGreaterThan(20)

  // Redo via Ctrl+Shift+Z restores the stroke on both peers.
  await a.keyboard.press('Control+Shift+KeyZ')
  await expect.poll(() => inkPixels(a, 'left')).toBeGreaterThan(20)
  await expect.poll(() => inkPixels(b, 'left')).toBeGreaterThan(20)

  // Single click (no drag) on canvas leaves a dot and can be undone cleanly.
  await a.locator('#canvasMoreBtn').click()
  await a.locator('#clearMine').click()
  await expect.poll(() => inkPixels(a, 'left')).toBe(0)
  const fieldBox = await a.locator('#field').boundingBox()
  await a.mouse.click(fieldBox.x + fieldBox.width * 0.25, fieldBox.y + fieldBox.height * 0.5)
  await expect.poll(() => inkPixels(a, 'left')).toBeGreaterThan(5)
  await expect.poll(() => inkPixels(b, 'left')).toBeGreaterThan(5)
  await a.locator('#undoStroke').click()
  await expect.poll(() => inkPixels(a, 'left')).toBe(0)
  await expect.poll(() => inkPixels(b, 'left')).toBe(0)

  // Inline rename inside room updates peer pills on both sides without leaving.
  await a.locator('#peerList .peer-pill.self').click()
  await expect(a.locator('#renameForm')).toBeVisible()
  await a.locator('#renameInput').fill('Nova')
  await a.locator('#renameForm button[type="submit"]').click()
  await expect(a.locator('#renameForm')).toBeHidden()
  await expect(a.locator('#peerList .peer-pill.self')).toContainText('Nova (You)')
  await expect(b.locator('#peerList')).toContainText('Nova (', { timeout: 10_000 })

  await Promise.all([a.locator('#leave').click(), b.locator('#leave').click()])
})

test('v0.3 withLocalTabs and fetchTurnCredentials: offline local-tab connect, primary signalingState, SecurityError fallback, and hardened TURN fetch', async ({
  context
}) => {
  const [p1, p2] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([p1.goto(origin), p2.goto(origin)])
  await Promise.all([p1.addScriptTag({ content: library }), p2.addScriptTag({ content: library })])

  // 1. Two tabs using withLocalTabs(offlinePrimary) connect P2P while room.signalingState === 'offline'
  const setupOfflineWithTabs = () => {
    window.__states = []
    const primary = (d) => {
      window.__primaryDiscovery = d
      queueMicrotask(() => d.status('offline', 'no-internet'))
      return { trickle: true, send: () => false, close() {} }
    }
    const otherOffline = (d) => {
      queueMicrotask(() => d.status('offline'))
      return { trickle: true, send: () => false, close() {} }
    }
    window.room = Meshpost.joinRoom('with-local-tabs-test', {
      rtcConfig: { iceServers: [] },
      // Also test nested inside combineSignaling!
      signaling: Meshpost.combineSignaling(Meshpost.withLocalTabs(primary), otherOffline)
    })
    window.room.onSignalingChange((s) => window.__states.push(s))
  }

  await Promise.all([p1.evaluate(setupOfflineWithTabs), p2.evaluate(setupOfflineWithTabs)])

  // Both rooms report 'offline' (reflecting network adapters), yet local tabs connect P2P!
  await expect.poll(() => p1.evaluate(() => window.room.signalingState)).toBe('offline')
  await expect.poll(() => p2.evaluate(() => window.room.signalingState)).toBe('offline')
  await expect.poll(() => p1.evaluate(() => window.room.peers.length), { timeout: 10_000 }).toBe(1)
  await expect.poll(() => p2.evaluate(() => window.room.peers.length), { timeout: 10_000 }).toBe(1)

  // Bringing primary back 'online' transitions room.signalingState -> 'online' cleanly
  await p1.evaluate(() => window.__primaryDiscovery.status('online'))
  await expect.poll(() => p1.evaluate(() => window.room.signalingState)).toBe('online')

  // 2. withLocalTabs falls back cleanly when BroadcastChannel throws SecurityError
  const fallbackOk = await p1.evaluate(() => {
    const OrigBC = window.BroadcastChannel
    window.BroadcastChannel = function () {
      throw new DOMException('Blocked', 'SecurityError')
    }
    try {
      let primaryCalled = false
      const session = Meshpost.withLocalTabs(() => {
        primaryCalled = true
        return { send: () => false, close() {} }
      })({
        appId: 'a',
        room: 'r',
        self: '00000000-0000-4000-8000-000000000001',
        status() {},
        roster() {},
        receive() {}
      })
      session.close()
      return primaryCalled
    } finally {
      window.BroadcastChannel = OrigBC
    }
  })
  expect(fallbackOk).toBe(true)

  // 3. fetchTurnCredentials validation, redirect:'error', 64 KiB cap, timeoutMs, and sanitization
  const turnAudit = await p1.evaluate(async () => {
    const checks = {}
    const expectReject = async (fn, errType) => {
      try {
        await fn()
        return false
      } catch (e) {
        return e instanceof errType || e?.name === errType.name
      }
    }

    checks.httpNonLocal = await expectReject(
      () => Meshpost.fetchTurnCredentials('http://example.com/turn'),
      TypeError
    )
    checks.embeddedCreds = await expectReject(
      () => Meshpost.fetchTurnCredentials('https://user:pass@example.com/turn'),
      TypeError
    )
    checks.badKey = await expectReject(
      () =>
        Meshpost.fetchTurnCredentials('https://example.com/turn', { accessKey: 'bad\r\nheader' }),
      TypeError
    )
    checks.badTimeout = await expectReject(
      () => Meshpost.fetchTurnCredentials('https://example.com/turn', { timeoutMs: -5 }),
      RangeError
    )

    const origFetch = window.fetch
    let fetchCalls = 0
    let lastInit = null
    try {
      const preAborted = new AbortController()
      preAborted.abort()
      window.fetch = async () => {
        fetchCalls++
        return new Response('{}')
      }
      await Meshpost.fetchTurnCredentials('https://example.com/turn', {
        signal: preAborted.signal
      }).catch(() => {})
      checks.preAbortedNoFetch = fetchCalls === 0

      // Timeout check
      window.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason))
        })
      try {
        await Meshpost.fetchTurnCredentials('https://example.com/turn', { timeoutMs: 40 })
      } catch (e) {
        checks.timedOut = e?.name === 'TimeoutError'
      }

      // >64 KiB body cap check
      window.fetch = async () =>
        new Response('{"iceServers":[],"pad":"' + 'x'.repeat(70_000) + '"}', { status: 200 })
      try {
        await Meshpost.fetchTurnCredentials('https://example.com/turn')
      } catch (e) {
        checks.oversizeRejected = String(e.message).includes('64 KiB')
      }

      // Valid broker response + sanitization + fetch options check
      window.fetch = async (_url, init) => {
        lastInit = init
        return new Response(
          JSON.stringify({
            iceServers: [
              { urls: 'https://evil.example', username: 'x' },
              {
                urls: ['stun:stun.example.org:3478', 'turns:turn.example.org:5349'],
                username: 'u1',
                credential: 'c1',
                extra: 'ignored'
              }
            ]
          }),
          { status: 200 }
        )
      }
      const servers = await Meshpost.fetchTurnCredentials('http://[::1]:8787/turn', {
        accessKey: ' secret-token '
      })
      checks.redirectError = lastInit.redirect === 'error'
      checks.credentialsOmit = lastInit.credentials === 'omit'
      checks.authHeader = lastInit.headers.Authorization === 'Bearer secret-token'
      checks.sanitized =
        servers.length === 1 &&
        Array.isArray(servers[0].urls) &&
        servers[0].urls.length === 2 &&
        servers[0].username === 'u1' &&
        !('extra' in servers[0])
    } finally {
      window.fetch = origFetch
    }
    return checks
  })

  expect(turnAudit).toEqual({
    httpNonLocal: true,
    embeddedCreds: true,
    badKey: true,
    badTimeout: true,
    preAbortedNoFetch: true,
    timedOut: true,
    oversizeRejected: true,
    redirectError: true,
    credentialsOmit: true,
    authHeader: true,
    sanitized: true
  })

  await Promise.all([
    p1.evaluate(() => window.room.leave()),
    p2.evaluate(() => window.room.leave())
  ])
})

test('v0.3 createVoice: late-mount hydration, 4-stream cap, coalesced getUserMedia, stopMic cancellation race, 6-path audioSession restore, and room.leave auto-close', async ({
  context
}) => {
  const [a, b] = await Promise.all([
    peer(context, 'voice-headless-v03'),
    peer(context, 'voice-headless-v03')
  ])
  await Promise.all([count(a, 1), count(b, 1)])

  // 1. Peer A attaches 5 audio streams BEFORE Peer B instantiates createVoice(room).
  await a.evaluate(() => {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    osc.start()
    window.__streams = []
    for (let i = 0; i < 5; i++) {
      const dest = ctx.createMediaStreamDestination()
      osc.connect(dest)
      window.__streams.push(dest.stream)
      room.addStream(dest.stream, { tag: 'voice' })
    }
  })

  await b.evaluate(() => {
    window.__rawStreamCount = 0
    room.onPeerStream(() => window.__rawStreamCount++)
  })
  await expect
    .poll(() =>
      b.evaluate(() => {
        if (!window.__voice && window.__rawStreamCount >= 1) {
          window.__voice = Meshpost.createVoice(room)
        }
        return document.querySelectorAll('audio').length
      })
    )
    .toBe(4)

  const aId = await self(a)
  expect(await b.evaluate(() => window.__voice.remotePeers)).toEqual([aId])

  // 2. Coalesced toggleMic/startMic, getUserMedia cancellation on stopMic(), and 6-path navigator.audioSession save/restore
  const micAudit = await b.evaluate(async () => {
    const voice = window.__voice
    const fakeSession = { type: 'playback' }
    Object.defineProperty(navigator, 'audioSession', {
      configurable: true,
      value: fakeSession
    })

    let gumCalls = 0
    let pendingResolve = null
    let stoppedPendingTracks = 0

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => {
          gumCalls++
          if (gumCalls === 1) {
            return new Promise((resolve) => {
              pendingResolve = resolve
            })
          }
          if (gumCalls === 2) {
            return Promise.reject(new DOMException('Denied', 'NotAllowedError'))
          }
          const ctx = new AudioContext()
          const osc = ctx.createOscillator()
          const dest = ctx.createMediaStreamDestination()
          osc.connect(dest)
          osc.start()
          window.__liveTrack = dest.stream.getAudioTracks()[0]
          return Promise.resolve(dest.stream)
        }
      }
    })

    // Double call coalesces onto one getUserMedia and switches audioSession to 'play-and-record'
    const p1 = voice.toggleMic()
    const p2 = voice.startMic()
    const coalesced = p1 === p2 && voice.micStatus === 'requesting' && gumCalls === 1
    const switchedDuringPending = fakeSession.type === 'play-and-record'

    // Cancel mid-flight via stopMic() -> audioSession restores immediately to 'playback'!
    voice.stopMic()
    const restoredOnStopPending = fakeSession.type === 'playback' && voice.micStatus === 'off'

    // Resolve the stale getUserMedia -> its track must be stopped immediately and NOT attached!
    const dummyCtx = new AudioContext()
    const dummyDest = dummyCtx.createMediaStreamDestination()
    const dummyTrack = dummyDest.stream.getAudioTracks()[0]
    const origStop = dummyTrack.stop.bind(dummyTrack)
    dummyTrack.stop = () => {
      stoppedPendingTracks++
      origStop()
    }
    pendingResolve(dummyDest.stream)
    const cancelledResult = await p1

    // Rejection path restores audioSession and sets 'permission-denied'
    const rejectedResult = await voice.toggleMic()
    const errCode = voice.micError?.code
    const restoredOnReject = fakeSession.type === 'playback'

    // Success path -> soft-mute -> unmute -> volume & deafen -> ListenOptions
    const liveResult = await voice.toggleMic()
    const liveSession = fakeSession.type === 'play-and-record'

    let onceCount = 0
    voice.onChange(() => onceCount++, { once: true })
    await voice.toggleMic() // 'muted'
    voice.setMuted(false) // 'live'
    voice.setVolume(0.5)
    voice.setDeafened(true)
    voice.setDeafened(false)

    // External track 'ended' restores audioSession and resets micStatus to 'off'
    window.__liveTrack.dispatchEvent(new Event('ended'))
    const restoredOnTrackEnd = fakeSession.type === 'playback' && voice.micStatus === 'off'

    // Re-acquire mic, then call room.leave() -> auto-closes voice, stops track, removes <audio>, restores audioSession!
    await voice.startMic()
    room.leave()
    const afterRoomLeave = {
      session: fakeSession.type,
      trackState: window.__liveTrack.readyState,
      audioEls: document.querySelectorAll('audio').length,
      postCloseToggle: await voice.toggleMic()
    }

    return {
      coalesced,
      switchedDuringPending,
      restoredOnStopPending,
      cancelledResult,
      stoppedPendingTracks,
      rejectedResult,
      errCode,
      restoredOnReject,
      liveResult,
      liveSession,
      onceCount,
      restoredOnTrackEnd,
      afterRoomLeave
    }
  })

  expect(micAudit).toEqual({
    coalesced: true,
    switchedDuringPending: true,
    restoredOnStopPending: true,
    cancelledResult: 'off',
    stoppedPendingTracks: 1,
    rejectedResult: 'error',
    errCode: 'permission-denied',
    restoredOnReject: true,
    liveResult: 'live',
    liveSession: true,
    onceCount: 1,
    restoredOnTrackEnd: true,
    afterRoomLeave: {
      session: 'playback',
      trackState: 'ended',
      audioEls: 0,
      postCloseToggle: 'off'
    }
  })

  await a.evaluate(() => room.leave())
})

test('playground drawing v2: non-blocking brush ring, custom RGB color picker, adaptive eraser, and eraser undo', async ({
  context
}) => {
  const [a, b] = await Promise.all([context.newPage(), context.newPage()])
  const url = `${origin}/#room=draw-v2-demo&pass=demo-secret`
  await Promise.all([a.goto(url), b.goto(url)])
  await Promise.all([a.locator('#joinBtn').click(), b.locator('#joinBtn').click()])
  await Promise.all([
    expect(a.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 }),
    expect(b.locator('#status')).toContainText('Connected peers: 1', { timeout: 15_000 })
  ])

  // 12 preset swatches + 1 custom color picker swatch exist
  await expect(a.locator('#colorPicker .color-swatch')).toHaveCount(13)

  // Moving mouse on A shows A's non-blocking brush ring (0 self .pointer text pills), while B shows A's remote .pointer pill
  await a.locator('#field').hover({ position: { x: 80, y: 80 } })
  await expect(a.locator('#field .brush-ring')).toBeVisible()
  await expect(a.locator('#field .pointer')).toHaveCount(0)
  await expect(b.locator('#field .pointer')).toHaveCount(1)

  const stroke = async (page, x1, y1, x2, y2) => {
    const box = await page.locator('#field').boundingBox()
    await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 8 })
    await page.mouse.up()
  }

  const countMatchingPixels = (page, targetRgb = null) =>
    page.evaluate((rgb) => {
      const c = document.getElementById('canvas')
      const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height)
      let count = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 200) continue
        if (!rgb) {
          count++
        } else if (
          Math.abs(data[i] - rgb[0]) <= 8 &&
          Math.abs(data[i + 1] - rgb[1]) <= 8 &&
          Math.abs(data[i + 2] - rgb[2]) <= 8
        ) {
          count++
        }
      }
      return count
    }, targetRgb)

  // Pick custom color #00ff88 + Large brush and draw a horizontal line
  await a.locator('.custom-color-input').evaluate((el) => {
    el.value = '#00ff88'
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await a.getByRole('button', { name: 'Large brush' }).click()
  await stroke(a, 0.15, 0.5, 0.85, 0.5)

  await expect.poll(() => countMatchingPixels(b, [0, 255, 136])).toBeGreaterThan(200)
  const fullStrokePixels = await countMatchingPixels(b, [0, 255, 136])

  // Press KeyE to switch to Eraser and rub vertically across the middle of the line
  await a.keyboard.press('KeyE')
  await expect(a.locator('#eraserToggle')).toHaveAttribute('aria-pressed', 'true')
  await stroke(a, 0.5, 0.25, 0.5, 0.75)

  // Middle gap is erased on both peers, while outer parts of the line remain!
  await expect
    .poll(() => countMatchingPixels(b, [0, 255, 136]))
    .toBeLessThan(fullStrokePixels - 200)
  expect(await countMatchingPixels(a, [0, 255, 136])).toBeGreaterThan(80)
  expect(await countMatchingPixels(b, [0, 255, 136])).toBeGreaterThan(80)

  // Undo (Ctrl+Z) undoes the eraser stroke and restores the full line on both peers!
  await a.keyboard.press('Control+KeyZ')
  await expect
    .poll(() => countMatchingPixels(b, [0, 255, 136]))
    .toBeGreaterThanOrEqual(fullStrokePixels - 10)

  // KeyB switches back to Brush mode (or picking a color swatch also exits Eraser)
  await a.keyboard.press('KeyB')
  await expect(a.locator('#eraserToggle')).toHaveAttribute('aria-pressed', 'false')

  await Promise.all([a.locator('#leave').click(), b.locator('#leave').click()])
})

test('Step 1: wsSignaling E2E encryption, clock-skew diagnostics (MQTT & WS), privateTopic isolation, and playground E2E · Private invite', async ({
  context
}) => {
  const { createHash } = await import('node:crypto')
  const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const observedFrames = []
  const wsRooms = new Map()
  const sockets = new Set()

  function makeFrame(opcode, payload) {
    const len = payload.length
    const header =
      len < 126
        ? Buffer.from([0x80 | opcode, len])
        : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff])
    return Buffer.concat([header, payload])
  }

  const srv = createServer((_req, res) => res.writeHead(404).end())
  srv.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(key + wsGuid)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    sockets.add(socket)
    let roomKey = null
    let peerId = null
    let buf = Buffer.alloc(0)
    const sendJson = (msg) => {
      if (!socket.destroyed) socket.write(makeFrame(0x1, Buffer.from(JSON.stringify(msg), 'utf8')))
    }
    const broadcast = (r) => {
      const m = wsRooms.get(r)
      if (!m) return
      const peers = [...m.keys()]
      for (const fn of m.values()) fn({ type: 'roster', peers })
    }
    const cleanup = () => {
      sockets.delete(socket)
      if (roomKey && peerId) {
        const m = wsRooms.get(roomKey)
        if (m?.get(peerId) === sendJson) {
          m.delete(peerId)
          if (m.size === 0) wsRooms.delete(roomKey)
          else broadcast(roomKey)
        }
      }
      roomKey = null
      peerId = null
    }
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        }
        if (buf.length < off + 4 + len) return
        const mask = buf.subarray(off, off + 4)
        const payload = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i & 3]
        buf = buf.subarray(off + 4 + len)
        if (opcode === 0x8) {
          cleanup()
          socket.end()
          return
        }
        if (opcode !== 0x1) continue
        const msg = JSON.parse(payload.toString('utf8'))
        observedFrames.push(msg)
        if (msg.type === 'ping') {
          sendJson({ type: 'pong' })
        } else if (msg.type === 'join') {
          roomKey = msg.room
          peerId = msg.id
          let m = wsRooms.get(roomKey)
          if (!m) {
            m = new Map()
            wsRooms.set(roomKey, m)
          }
          m.set(peerId, sendJson)
          broadcast(roomKey)
        } else if (msg.type === 'signal' && roomKey && peerId) {
          wsRooms.get(roomKey)?.get(msg.to)?.({
            type: 'signal',
            from: peerId,
            ...(msg.box !== undefined ? { box: msg.box } : { signal: msg.signal })
          })
        }
      }
    })
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  })

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const wsUrl = `ws://127.0.0.1:${srv.address().port}/ws`
  const broker = await startMqttBroker()

  try {
    const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all([pA.goto(origin), pB.goto(origin)])
    await Promise.all([
      pA.addScriptTag({ content: library }),
      pB.addScriptTag({ content: library })
    ])

    // 1. Fail-closed synchronous validation for privateTopic without password / encrypt: false
    const syncErrors = await pA.evaluate((url) => {
      const results = []
      try {
        Meshpost.joinRoom('no-pass-ws', {
          signaling: Meshpost.wsSignaling(url, { privateTopic: true })
        })
      } catch (e) {
        results.push(e.name + ':' + e.message)
      }
      try {
        Meshpost.joinRoom('no-enc-ws', {
          password: 'secret',
          signaling: Meshpost.wsSignaling(url, { privateTopic: true, encrypt: false })
        })
      } catch (e) {
        results.push(e.name + ':' + e.message)
      }
      try {
        Meshpost.joinRoom('no-pass-mqtt', {
          signaling: Meshpost.mqttSignaling({ urls: [url], privateTopic: true })
        })
      } catch (e) {
        results.push(e.name + ':' + e.message)
      }
      return results
    }, wsUrl)
    expect(syncErrors).toEqual([
      'TypeError:privateTopic requires a room password',
      'TypeError:encrypt option was removed; password-protected rooms always require encryption',
      'TypeError:privateTopic requires a room password'
    ])

    // 2. wsSignaling with password (explicit privateTopic: false) encrypts SDP/ICE into opaque `box` & detects wrong password ('decrypt-failed') + anti-downgrade
    await pA.evaluate((url) => {
      window.errors = []
      window.room = Meshpost.joinRoom('ws-e2e-room', {
        appId: 'e2e-app',
        password: 'correct-ws-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.wsSignaling(url, { privateTopic: false })
      })
      window.room.onError((e) => window.errors.push(e))
    }, wsUrl)
    await expect.poll(() => pA.evaluate(() => window.room.signalingState)).toBe('online')

    await pB.evaluate((url) => {
      window.errors = []
      window.room = Meshpost.joinRoom('ws-e2e-room', {
        appId: 'e2e-app',
        password: 'wrong-ws-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.wsSignaling(url, { privateTopic: false })
      })
      window.room.onError((e) => window.errors.push(e))
    }, wsUrl)

    await expect
      .poll(() =>
        pA.evaluate(() => window.errors.some((e) => e.code === 'decrypt-failed') || false)
      )
      .toBe(true)
    await pB.evaluate(() => window.room.leave())

    // Matching password connects P2P while WS server sees ONLY opaque `box` (never `signal`/`sdp`)
    observedFrames.length = 0
    await pB.evaluate((url) => {
      window.room = Meshpost.joinRoom('ws-e2e-room', {
        appId: 'e2e-app',
        password: 'correct-ws-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.wsSignaling(url, { privateTopic: false })
      })
    }, wsUrl)

    await expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(1)
    const signalFrames = observedFrames.filter((f) => f.type === 'signal')
    expect(signalFrames.length).toBeGreaterThan(0)
    for (const frame of signalFrames) {
      expect(typeof frame.box).toBe('string')
      expect(frame.signal).toBeUndefined()
      expect(JSON.stringify(frame)).not.toContain('v=0')
    }
    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => window.room.leave())
    ])

    // 3. 'clock-skew' emitted on BOTH wsSignaling and mqttSignaling when valid AEAD peer is skewed > 60s
    await pA.evaluate((url) => {
      window.errors = []
      window.room = Meshpost.joinRoom('skew-ws', {
        appId: 'skew-app',
        password: 'same-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.wsSignaling(url)
      })
      window.room.onError((e) => window.errors.push(e))
    }, wsUrl)
    await expect.poll(() => pA.evaluate(() => window.room.signalingState)).toBe('online')

    await pB.evaluate((url) => {
      const realNow = Date.now.bind(Date)
      window.__restoreNow = () => {
        Date.now = realNow
      }
      Date.now = () => realNow() + 120_000
      window.room = Meshpost.joinRoom('skew-ws', {
        appId: 'skew-app',
        password: 'same-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.wsSignaling(url)
      })
    }, wsUrl)

    await expect
      .poll(() => pA.evaluate(() => window.errors.some((e) => e.code === 'clock-skew')))
      .toBe(true)
    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => {
        window.room.leave()
        window.__restoreNow()
      })
    ])

    // Same 'clock-skew' check on mqttSignaling (and verify skewed peer is NOT added to peers)
    await pA.evaluate((url) => {
      window.errors = []
      window.room = Meshpost.joinRoom('skew-mqtt', {
        appId: 'skew-app',
        password: 'same-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.mqttSignaling({ urls: [url] })
      })
      window.room.onError((e) => window.errors.push(e))
    }, broker.url)
    await expect.poll(() => pA.evaluate(() => window.room.signalingState)).toBe('online')

    await pB.evaluate((url) => {
      const realNow = Date.now.bind(Date)
      window.__restoreNow = () => {
        Date.now = realNow
      }
      Date.now = () => realNow() - 120_000
      window.room = Meshpost.joinRoom('skew-mqtt', {
        appId: 'skew-app',
        password: 'same-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.mqttSignaling({ urls: [url] })
      })
    }, broker.url)

    await expect
      .poll(() => pA.evaluate(() => window.errors.some((e) => e.code === 'clock-skew')))
      .toBe(true)
    expect(await pA.evaluate(() => window.room.peers.length)).toBe(0)
    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => {
        window.room.leave()
        window.__restoreNow()
      })
    ])

    // 4. privateTopic: true isolates topics cryptographically (wrong password = zero decrypt-failed, matching = connects)
    observedFrames.length = 0
    await pA.evaluate(
      ({ mUrl }) => {
        window.errors = []
        window.room = Meshpost.joinRoom('secret-lobby', {
          appId: 'priv-app',
          password: 'alpha-password',
          rtcConfig: { iceServers: [] },
          signaling: Meshpost.mqttSignaling({ urls: [mUrl], privateTopic: true })
        })
        window.room.onError((e) => window.errors.push(e))
      },
      { mUrl: broker.url }
    )
    await expect.poll(() => pA.evaluate(() => window.room.signalingState)).toBe('online')

    await pB.evaluate(
      ({ mUrl }) => {
        window.room = Meshpost.joinRoom('secret-lobby', {
          appId: 'priv-app',
          password: 'beta-wrong-password',
          rtcConfig: { iceServers: [] },
          signaling: Meshpost.mqttSignaling({ urls: [mUrl], privateTopic: true })
        })
      },
      { mUrl: broker.url }
    )
    await expect.poll(() => pB.evaluate(() => window.room.signalingState)).toBe('online')
    await pA.waitForTimeout(250)
    expect(await pA.evaluate(() => window.errors.length)).toBe(0)
    await pB.evaluate(() => window.room.leave())

    await pB.evaluate(
      ({ mUrl }) => {
        window.room = Meshpost.joinRoom('secret-lobby', {
          appId: 'priv-app',
          password: 'alpha-password',
          rtcConfig: { iceServers: [] },
          signaling: Meshpost.mqttSignaling({ urls: [mUrl], privateTopic: true })
        })
      },
      { mUrl: broker.url }
    )
    await expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(1)
    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => window.room.leave())
    ])
    await Promise.all([pA.close(), pB.close()])

    // 5. Playground E2E: #privateTopic toggle -> 'E2E · Private' badge -> #c= invite (pt: 1) across isolated contexts over /ws
    const ctx1 = await context.browser().newContext()
    const ctx2 = await context.browser().newContext()
    try {
      const [u1, u2] = await Promise.all([ctx1.newPage(), ctx2.newPage()])
      await u1.goto(origin)
      await u1.locator('#name').fill('priv-demo-room')
      await u1.locator('#password').fill('top-secret-pass')
      await u1.locator('#advancedSummary').click()
      await expect(u1.locator('#privateTopic')).toBeChecked()
      // Default privateTopic: true does NOT mark Advanced as configured; opting out (unchecking) does
      await expect(u1.locator('#advancedSummary')).not.toContainText('configured')
      await u1.locator('#privateTopic').uncheck()
      await expect(u1.locator('#advancedSummary')).toContainText('configured')
      await u1.locator('#privateTopic').check()
      await expect(u1.locator('#advancedSummary')).not.toContainText('configured')
      await u1.locator('#joinBtn').click()

      await expect(u1.locator('#lockBadge')).toHaveText('E2E · Private')
      const inviteHref = await u1.locator('#invite').getAttribute('href')
      expect(inviteHref).toContain('#c=')

      await u2.goto(inviteHref)
      await expect(u2.locator('#privateTopic')).toBeChecked()
      await expect(u2.locator('#advancedSummary')).not.toContainText('configured')
      await u2.locator('#joinBtn').click()

      await expect(u2.locator('#lockBadge')).toHaveText('E2E · Private')
      await expect(u1.locator('#status')).toContainText('Connected peers: 1')
      await expect(u2.locator('#status')).toContainText('Connected peers: 1')

      await Promise.all([u1.locator('#leave').click(), u2.locator('#leave').click()])
    } finally {
      await Promise.all([ctx1.close(), ctx2.close()])
    }
  } finally {
    for (const s of sockets) s.destroy()
    await new Promise((resolve) => srv.close(resolve))
    await broker.close()
  }
})

test('Step 2: O(1) ChannelRouter isolation, createCodecChannel ({ once } safety & backpressure), createRpc error/anti-spoofing matrix, and playground Ping (RPC)', async ({
  context
}) => {
  const [pA, pB, pC] = await Promise.all([context.newPage(), context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin), pB.goto(origin), pC.goto(origin)])
  await Promise.all([
    pA.addScriptTag({ content: library }),
    pB.addScriptTag({ content: library }),
    pC.addScriptTag({ content: library })
  ])

  for (const [idx, p] of [pA, pB, pC].entries()) {
    await p.evaluate((i) => {
      window.room = Meshpost.joinRoom('step2-mesh', {
        appId: 'step2-app',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.tabSignaling()
      })
      window.peerIdx = i
    }, idx)
  }
  await expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(2)
  await expect.poll(() => pB.evaluate(() => window.room.peers.length)).toBe(2)
  await expect.poll(() => pC.evaluate(() => window.room.peers.length)).toBe(2)

  // 1. O(1) ChannelRouter: 30 channels, throwing sibling isolation, and invalid UTF-8 [1, 0xff] vs '\uFFFD'
  await pB.evaluate(() => {
    window.routerHits = []
    for (let i = 0; i < 30; i++) {
      const ch = Meshpost.createChannel(window.room, 'ch-' + i, { delivery: 'reliable' })
      if (i === 17) {
        ch.onPacket(() => {
          throw new Error('boom inside first subscriber')
        })
      }
      ch.onPacket((_from, bytes) => {
        window.routerHits.push([i, bytes[0]])
      })
    }
    const replacementCh = Meshpost.createChannel(window.room, '\uFFFD', { delivery: 'reliable' })
    replacementCh.onPacket((_from, bytes) => {
      window.routerHits.push(['fffd', bytes[0]])
    })
  })

  await pA.evaluate(() => {
    // Send invalid UTF-8 channel name [1, 0xff, 99] — must NOT trigger '\uFFFD' channel!
    window.room.send(new Uint8Array([1, 0xff, 99]), { delivery: 'reliable' })
    const ch17 = Meshpost.createChannel(window.room, 'ch-17', { delivery: 'reliable' })
    ch17.send(new Uint8Array([42]))
    const ch29 = Meshpost.createChannel(window.room, 'ch-29', { delivery: 'reliable' })
    ch29.send(new Uint8Array([77]))
  })

  await expect
    .poll(() => pB.evaluate(() => window.routerHits))
    .toEqual([
      [17, 42],
      [29, 77]
    ])

  // 2. createCodecChannel + jsonCodec: malformed frame must NOT consume { once: true }, valid frame delivers & unsubscribes
  await pB.evaluate(() => {
    window.onceMessages = []
    const isItem = (v) => Boolean(v) && typeof v === 'object' && typeof v.n === 'number'
    const typed = Meshpost.createCodecChannel(window.room, 'items', Meshpost.jsonCodec(isItem), {
      delivery: 'reliable'
    })
    typed.onMessage(
      (_from, val) => {
        window.onceMessages.push(val.n)
      },
      { once: true }
    )
  })

  const codecSendChecks = await pA.evaluate(() => {
    const raw = Meshpost.createChannel(window.room, 'items', { delivery: 'reliable' })
    // Send garbage JSON and schema-failing JSON first
    raw.send(new Uint8Array([0x7b, 0x7b]))
    raw.send(new TextEncoder().encode(JSON.stringify({ n: 'wrong-type' })))

    const typed = Meshpost.createCodecChannel(
      window.room,
      'items',
      Meshpost.jsonCodec((v) => Boolean(v) && typeof v === 'object' && typeof v.n === 'number'),
      { delivery: 'reliable' }
    )
    let undefErr = ''
    try {
      typed.send(undefined)
    } catch (e) {
      undefErr = e.name
    }
    const r1 = [...typed.send({ n: 101 }).values()]
    const r2 = [...typed.send({ n: 202 }).values()]
    return { undefErr, r1, r2 }
  })
  expect(codecSendChecks.undefErr).toBe('TypeError')
  expect(codecSendChecks.r1).toEqual(['accepted', 'accepted'])
  await expect.poll(() => pB.evaluate(() => window.onceMessages)).toEqual([101])

  // 3. createRpc matrix: unhandled, typed call, remote-error truncation, too-large, busy, anti-spoofing, abort, timeout, & disconnect
  const idB = await pB.evaluate(() => window.room.id)
  const idC = await pC.evaluate(() => window.room.id)

  // 3a. Calling peer B after createRpc() exists on B but before B registers .handle() -> immediate 'unhandled'
  await pB.evaluate(() => {
    window.rpcB = Meshpost.createRpc(window.room, 'calc', {
      timeoutMs: 2000,
      maxConcurrentPerPeer: 1
    })
  })

  const unhandledCode = await pA.evaluate(async (target) => {
    window.rpcA = Meshpost.createRpc(window.room, 'calc', { timeoutMs: 2000 })
    try {
      await window.rpcA.call(target, { op: 'add', a: 2, b: 3 })
      return 'ok'
    } catch (e) {
      return `${e.name}:${e.code}`
    }
  }, idB)
  expect(unhandledCode).toBe('RpcError:unhandled')

  // 3b. Register handler on B supporting add, throw, huge (>16 KiB), and slow
  await pB.evaluate(() => {
    window.rpcB.handle(async (_from, req) => {
      if (req.op === 'add') return { sum: req.a + req.b }
      if (req.op === 'throw') throw new Error('bad\ninput_' + 'x'.repeat(400))
      if (req.op === 'huge') return { blob: 'z'.repeat(20_000) }
      if (req.op === 'slow') {
        await new Promise((r) => setTimeout(r, req.ms))
        return { done: true }
      }
      return { ok: true }
    })
  })

  const rpcMatrix = await pA.evaluate(
    async ({ targetB, peerCId }) => {
      const sumRes = await window.rpcA.call(targetB, { op: 'add', a: 19, b: 23 })

      let remoteErr = null
      try {
        await window.rpcA.call(targetB, { op: 'throw' })
      } catch (e) {
        remoteErr = {
          code: e.code,
          len: new TextEncoder().encode(e.message).byteLength,
          hasNewline: e.message.includes('\n')
        }
      }

      let hugeCode = ''
      try {
        await window.rpcA.call(targetB, { op: 'huge' })
      } catch (e) {
        hugeCode = e.code
      }

      // maxConcurrentPerPeer = 1 -> second concurrent slow call rejects immediately with 'busy'
      const pSlow1 = window.rpcA.call(targetB, { op: 'slow', ms: 250 })
      let busyCode = ''
      try {
        await window.rpcA.call(targetB, { op: 'slow', ms: 250 })
      } catch (e) {
        busyCode = e.code
      }
      await pSlow1

      // AbortSignal cancellation
      const ac = new AbortController()
      const pAborted = window.rpcA.call(targetB, { op: 'slow', ms: 120 }, { signal: ac.signal })
      setTimeout(() => ac.abort(), 25)
      let abortCode = ''
      try {
        await pAborted
      } catch (e) {
        abortCode = e.code
      }
      // Wait for B's maxConcurrentPerPeer=1 slot from the 120ms call to clear
      await new Promise((r) => setTimeout(r, 140))

      // Per-call timeoutMs
      let timeoutCode = ''
      try {
        await window.rpcA.call(targetB, { op: 'slow', ms: 200 }, { timeoutMs: 40 })
      } catch (e) {
        timeoutCode = e.code
      }
      await new Promise((r) => setTimeout(r, 200))

      return { sumRes, remoteErr, hugeCode, busyCode, abortCode, timeoutCode, peerCId }
    },
    { targetB: idB, peerCId: idC }
  )

  expect(rpcMatrix.sumRes).toEqual({ sum: 42 })
  expect(rpcMatrix.remoteErr).toEqual({ code: 'remote-error', len: 256, hasNewline: false })
  expect(rpcMatrix.hugeCode).toBe('too-large')
  expect(rpcMatrix.busyCode).toBe('busy')
  expect(rpcMatrix.abortCode).toBe('aborted')
  expect(rpcMatrix.timeoutCode).toBe('timeout')

  // 3c. Cross-peer spoofing: Peer C floods RES_OK reqIds 1..64 pretending to answer A->B slow call, then B disconnects -> 'disconnected'
  const disconnectResult = await (async () => {
    const callPromise = pA.evaluate(async (targetB) => {
      try {
        const res = await window.rpcA.call(targetB, { op: 'slow', ms: 5000 })
        return 'spoofed:' + JSON.stringify(res)
      } catch (e) {
        return e.code
      }
    }, idB)

    const idA = await pA.evaluate(() => window.room.id)
    await pC.evaluate((targetA) => {
      const ch = Meshpost.createChannel(window.room, 'calc', { delivery: 'reliable' })
      const body = new TextEncoder().encode(JSON.stringify({ spoofed: true }))
      // Try brute-forcing reqId around current counter; also send reqId=1
      for (const id of [1, 2, 3, 4, 5, 6, 7, 8]) {
        const frame = new Uint8Array(5 + body.length)
        frame[0] = 0x02
        new DataView(frame.buffer).setUint32(1, id)
        frame.set(body, 5)
        ch.send(frame, { to: targetA })
      }
    }, idA)

    await pB.waitForTimeout(80)
    await pB.evaluate(() => window.room.leave())
    return callPromise
  })()
  expect(disconnectResult).toBe('disconnected')

  await Promise.all([
    pA.evaluate(() => window.room.leave()),
    pC.evaluate(() => window.room.leave())
  ])
  await Promise.all([pA.close(), pB.close(), pC.close()])

  // 4. Playground UI E2E: typed chat/profile + #pingPeerBtn ('Ping (RPC)') in #peerDetails
  const [u1, u2] = await Promise.all([context.newPage(), context.newPage()])
  await u1.goto(origin)
  await u1.locator('#displayName').fill('Alice')
  await u1.locator('#name').fill('rpc-demo-room')
  await u1.locator('#joinBtn').click()

  const inviteHref = await u1.locator('#invite').getAttribute('href')
  await u2.goto(inviteHref)
  await u2.locator('#displayName').fill('Bob')
  await u2.locator('#joinBtn').click()

  await expect(u1.locator('#status')).toContainText('Connected peers: 1')
  await expect(u1.locator('#peerList')).toContainText('Bob')

  // Inspect Bob's peer pill and trigger live RPC Ping
  await u1.locator('#peerList button[data-peer-id]').click()
  await expect(u1.locator('#peerDetails')).toBeVisible()
  await u1.locator('#pingPeerBtn').click()
  await expect(u1.locator('#peerDetailsText')).toContainText('RPC ping')
  await expect(u1.locator('#peerDetailsText')).toContainText('clock Δ')

  // Verify typed chatChannel + directChannel work end-to-end
  await u1.locator('#message').fill('Hello over CodecChannel!')
  await u1.locator('#message').press('Enter')
  await expect(u2.locator('#messages')).toContainText('Hello over CodecChannel!')

  await Promise.all([u1.locator('#leave').click(), u2.locator('#leave').click()])
  await Promise.all([u1.close(), u2.close()])
})

test('Step 3: createPeerState u32 wrap-around & decode safety, reliable late-joiner hydration, O(1) onDrain coalescing, and playground presence/cursor sync', async ({
  context
}) => {
  const [pA, pB, pC] = await Promise.all([context.newPage(), context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin), pB.goto(origin), pC.goto(origin)])
  await Promise.all([
    pA.addScriptTag({ content: library }),
    pB.addScriptTag({ content: library }),
    pC.addScriptTag({ content: library })
  ])

  // 1. Deterministic O(1) onDrain coalescing + dirtyReliable independence on a controlled mock Room
  const mockChecks = await pA.evaluate(() => {
    const drainHandlers = []
    const joinHandlers = []
    const sentLog = []
    let unreliableBusy = true
    let reliableBusy = true

    const mockRoom = {
      id: '00000000-0000-4000-8000-000000000001',
      peers: ['peer-b'],
      signalingState: 'online',
      send(bytes, opts = {}) {
        const mode = opts.delivery ?? 'unreliable'
        if (mode === 'reliable' && reliableBusy) return new Map([['peer-b', 'busy']])
        if (mode === 'unreliable' && unreliableBusy) return new Map([['peer-b', 'busy']])
        sentLog.push({ mode, to: opts.to ?? '*', bytes: [...bytes] })
        return new Map([['peer-b', 'accepted']])
      },
      onPacket: () => () => {},
      onPeerJoin: (fn) => {
        joinHandlers.push(fn)
        return () => {}
      },
      onPeerLeave: () => () => {},
      onDrain: (fn) => {
        drainHandlers.push(fn)
        return () => {}
      }
    }

    const ps = Meshpost.createPeerState(mockRoom, 'pos', {
      delivery: 'unreliable',
      coalesce: true
    })

    // Trigger v1..v4 while unreliable buffer is busy -> coalesces to ONLY v4!
    ps.set({ x: 1 })
    ps.set({ x: 2 })
    ps.set({ x: 3 })
    ps.set({ x: 4 })
    if (sentLog.length !== 0) throw new Error('Expected 0 sends while busy')

    // Simulate peer-b joining while reliable buffer is ALSO busy -> queues dirtyReliable
    for (const fn of joinHandlers) fn('peer-b')

    // Unreliable drains and sends v5 ('accepted'), which MUST NOT clear dirtyReliable!
    unreliableBusy = false
    ps.set({ x: 5 })
    const afterUnreliableAccept = sentLog.length

    // Now reliable drains -> MUST still flush latest frame (v5) reliably!
    reliableBusy = false
    for (const fn of drainHandlers) fn('peer-b', 'reliable')

    // Validation checks: undefined value -> TypeError, >16 KiB -> RangeError without mutating getSelf()
    let undefErr = ''
    let rangeErr = ''
    try {
      ps.set(undefined)
    } catch (e) {
      undefErr = e.name
    }
    try {
      ps.set({ big: 'a'.repeat(20_000) })
    } catch (e) {
      rangeErr = e.name
    }
    const finalSelf = ps.getSelf()
    ps.close()
    return {
      afterUnreliableAccept,
      totalSent: sentLog.length,
      modes: sentLog.map((s) => s.mode),
      undefErr,
      rangeErr,
      finalSelf
    }
  })
  expect(mockChecks).toEqual({
    afterUnreliableAccept: 1,
    totalSent: 2,
    modes: ['unreliable', 'reliable'],
    undefErr: 'TypeError',
    rangeErr: 'RangeError',
    finalSelf: { x: 5 }
  })

  // 2. Real P2P: initial state, unreliable set(), reliable late-joiner hydration, u32 wrap-around & poison immunity, clear(), and onPeerLeave
  await pA.evaluate(() => {
    window.room = Meshpost.joinRoom('step3-room', {
      appId: 'step3-app',
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.stateA = Meshpost.createPeerState(window.room, 'cursor', {
      delivery: 'unreliable',
      initial: { step: 'init-from-A' }
    })
  })

  await pB.evaluate(() => {
    window.events = []
    window.room = Meshpost.joinRoom('step3-room', {
      appId: 'step3-app',
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.stateB = Meshpost.createPeerState(window.room, 'cursor', {
      delivery: 'unreliable',
      codec: Meshpost.jsonCodec(
        (v) => Boolean(v) && typeof v === 'object' && typeof v.step === 'string'
      )
    })
    window.stateB.onChange((peerId, next, prev) => {
      window.events.push([peerId, next ?? null, prev ?? null])
    })
  })

  const idA = await pA.evaluate(() => window.room.id)
  await expect
    .poll(() => pB.evaluate((a) => window.stateB.get(a), idA))
    .toEqual({
      step: 'init-from-A'
    })

  // Inject u32 wrap-around frames (0xffff_fffe -> 0xffff_ffff -> 0 -> 1), stale frame, and malformed high-seq poison attempt!
  await pA.evaluate(() => {
    const raw = Meshpost.createChannel(window.room, 'cursor', { delivery: 'reliable' })
    const makeSet = (seq, bodyBytes) => {
      const f = new Uint8Array(5 + bodyBytes.length)
      f[0] = 0x01
      new DataView(f.buffer).setUint32(1, seq >>> 0)
      f.set(bodyBytes, 5)
      return f
    }
    const enc = (obj) => new TextEncoder().encode(JSON.stringify(obj))
    // Advance legitimately from seq=1 in safe <2^31 steps up to 0xffff_ffff -> 0 -> 1!
    raw.send(makeSet(0x7000_0000, enc({ step: 'mid-1' })))
    raw.send(makeSet(0xe000_0000, enc({ step: 'mid-2' })))
    raw.send(makeSet(0xffff_ffff, enc({ step: 'at-max-u32' })))
    // Attempt to poison lastSeqByPeer with seq = 0x4000_0000 carrying INVALID payload — must NOT advance lastSeq!
    raw.send(makeSet(0x4000_0000, enc({ step: 12345 })))
    // Wrap around across 0 -> 1, and send stale 0xffff_fffe (must be ignored!)
    raw.send(makeSet(0, enc({ step: 'wrapped-0' })))
    raw.send(makeSet(0xffff_fffe, enc({ step: 'stale-ignored' })))
    raw.send(makeSet(1, enc({ step: 'wrapped-1' })))
  })

  await expect
    .poll(() => pB.evaluate((a) => window.stateB.get(a), idA))
    .toEqual({
      step: 'wrapped-1'
    })

  // Late joiner C joins AFTER A updated state and hydrates A's state automatically!
  await pA.evaluate(() => {
    window.stateA.set({ step: 'latest-for-late-joiner' })
  })
  await pC.evaluate(() => {
    window.room = Meshpost.joinRoom('step3-room', {
      appId: 'step3-app',
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.stateC = Meshpost.createPeerState(window.room, 'cursor', { delivery: 'unreliable' })
  })
  await expect
    .poll(() => pC.evaluate((a) => window.stateC.get(a), idA))
    .toEqual({
      step: 'latest-for-late-joiner'
    })

  // clear() removes state reliably, and onPeerLeave fires undefined removal on disconnect
  await pA.evaluate(() => window.stateA.clear())
  await expect.poll(() => pC.evaluate((a) => window.stateC.get(a) ?? null, idA)).toBeNull()

  await pA.evaluate(() => window.stateA.set({ step: 'before-leave' }))
  await expect
    .poll(() => pC.evaluate((a) => window.stateC.get(a), idA))
    .toEqual({
      step: 'before-leave'
    })
  await pA.evaluate(() => window.room.leave())
  await expect.poll(() => pC.evaluate((a) => window.stateC.get(a) ?? null, idA)).toBeNull()

  await Promise.all([
    pB.evaluate(() => window.room.leave()),
    pC.evaluate(() => window.room.leave())
  ])
  await Promise.all([pA.close(), pB.close(), pC.close()])

  // 3. Playground UI E2E: Alice sets name + custom color + Eraser BEFORE Bob joins -> Bob auto-hydrates presence & tool badge!
  const [u1, u2] = await Promise.all([context.newPage(), context.newPage()])
  await u1.goto(origin)
  await u1.locator('#displayName').fill('Alice')
  await u1.locator('#name').fill('state-demo-room')
  await u1.locator('#joinBtn').click()

  // Alice switches to Eraser before Bob joins (note: joinBtn focuses #message input, so click #eraserToggle)
  await u1.locator('#eraserToggle').click()
  await expect(u1.locator('#peerList .peer-pill.self .peer-tool-swatch.eraser')).toBeVisible()

  const inviteHref = await u1.locator('#invite').getAttribute('href')
  await u2.goto(inviteHref)
  await u2.locator('#displayName').fill('Bob')
  await u2.locator('#joinBtn').click()

  await expect(u2.locator('#status')).toContainText('Connected peers: 1')
  // Bob automatically hydrated Alice's name AND her active Eraser tool swatch via createPeerState!
  const alicePillOnBob = u2.locator('#peerList button[data-peer-id]')
  await expect(alicePillOnBob).toContainText('Alice')
  await expect(alicePillOnBob.locator('.peer-tool-swatch.eraser')).toBeVisible()

  // Inspecting Alice on Bob shows 'Tool: Eraser', and when Alice clicks a brush swatch it updates live to 'Tool: Brush'!
  await alicePillOnBob.click()
  await expect(u2.locator('#peerDetailsText')).toContainText('Tool: Eraser')
  await u1.locator('#eraserToggle').click()
  await expect(u2.locator('#peerDetailsText')).toContainText('Tool: Brush')

  await Promise.all([u1.locator('#leave').click(), u2.locator('#leave').click()])
  await Promise.all([u1.close(), u2.close()])
})

test('Step 4: BIP-340 Schnorr vectors, nostrSignaling (E2E crypto, clock-skew, privateTopic, bye), ws-worker Durable Object Hibernation, and playground Nostr :443 mode', async ({
  context
}) => {
  // 1. Official BIP-340 test vector 0 + odd-Y secret key + tamper rejection against pure-TS src/bip340.ts
  const { schnorrPublicKey, schnorrSign, verifySchnorr } = await import('../dist/bip340.js')
  const fromHex = (h) => Uint8Array.from(Buffer.from(h, 'hex'))
  const toHex = (b) => Buffer.from(b).toString('hex')

  const sk0 = fromHex('0000000000000000000000000000000000000000000000000000000000000003')
  const pk0 = schnorrPublicKey(sk0)
  expect(toHex(pk0)).toBe('f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9')
  const msg0 = new Uint8Array(32)
  const aux0 = new Uint8Array(32)
  const sig0 = schnorrSign(msg0, sk0, aux0)
  expect(toHex(sig0)).toBe(
    'e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0'
  )
  expect(verifySchnorr(sig0, msg0, pk0)).toBe(true)

  // Odd P.y secret key (sk = 2 -> 2*G has odd Y!) + tamper rejection
  const skOddY = fromHex('0000000000000000000000000000000000000000000000000000000000000002')
  const pkOddY = schnorrPublicKey(skOddY)
  const sigOddY = schnorrSign(
    fromHex('243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89'),
    skOddY
  )
  expect(
    verifySchnorr(
      sigOddY,
      fromHex('243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89'),
      pkOddY
    )
  ).toBe(true)
  const tamperedSig = sigOddY.slice()
  tamperedSig[10] ^= 0xff
  expect(
    verifySchnorr(
      tamperedSig,
      fromHex('243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89'),
      pkOddY
    )
  ).toBe(false)

  // 2. Cloudflare Durable Object WebSocket Hibernation test for examples/ws-worker/worker.js
  const wsWorkerCode = (
    await build({
      entryPoints: [fileURLToPath(new URL('../examples/ws-worker/worker.js', import.meta.url))],
      bundle: true,
      format: 'esm',
      write: false,
      plugins: [
        {
          name: 'cf-workers-stub',
          setup(b) {
            b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
              path: 'cf-stub',
              namespace: 'cf-stub'
            }))
            b.onLoad({ filter: /.*/, namespace: 'cf-stub' }, () => ({
              contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
              loader: 'js'
            }))
          }
        }
      ]
    })
  ).outputFiles[0].text

  const prevPair = globalThis.WebSocketPair
  const prevAuto = globalThis.WebSocketRequestResponsePair
  const prevResp = globalThis.Response
  const prevTimingSafeEqual = crypto.subtle.timingSafeEqual
  try {
    crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b))
    // Minimal CF runtime primitives to exercise SignalingRoom including full hibernation memory wipe!
    globalThis.WebSocketRequestResponsePair = class {
      constructor(request, response) {
        this.request = request
        this.response = response
      }
    }
    class MockCfSocket {
      constructor() {
        this.peer = null
        this.sent = []
        this.closedCode = null
        this._att = null
      }
      serializeAttachment(v) {
        this._att = JSON.parse(JSON.stringify(v))
      }
      deserializeAttachment() {
        return this._att ? JSON.parse(JSON.stringify(this._att)) : null
      }
      send(msg) {
        this.sent.push(msg)
      }
      close(code) {
        this.closedCode = code
      }
    }
    globalThis.WebSocketPair = class {
      constructor() {
        const c = new MockCfSocket()
        const s = new MockCfSocket()
        c.peer = s
        s.peer = c
        this[0] = c
        this[1] = s
      }
    }
    globalThis.Response = class extends prevResp {
      constructor(body, init = {}) {
        const { webSocket, status, ...rest } = init
        super(body, { ...rest, status: status === 101 ? 200 : status })
        this.cfStatus = status
        this.webSocket = webSocket
      }
    }

    const modUrl = `data:text/javascript;base64,${Buffer.from(wsWorkerCode).toString('base64')}`
    const { default: wsWorker, SignalingRoom } = await import(modUrl)

    // Persistent hibernation socket store per room name (survives DO class re-instantiation!)
    const roomSocketStores = new Map()
    const getCtx = (name) => {
      let store = roomSocketStores.get(name)
      if (!store) {
        store = { sockets: [], autoPair: null }
        roomSocketStores.set(name, store)
      }
      return {
        setWebSocketAutoResponse(pair) {
          store.autoPair = pair
        },
        acceptWebSocket(ws) {
          store.sockets.push(ws)
        },
        getWebSockets() {
          return store.sockets.filter((s) => s.closedCode === null)
        }
      }
    }
    const env = {
      ALLOWED_ORIGINS: 'https://dimchansky.github.io',
      ACCESS_TOKEN: 'edge-token-123',
      SIGNALING_ROOM: {
        getByName(name) {
          // Fresh SignalingRoom on every call simulates Durable Object waking up from hibernation with 0 in-memory fields!
          return new SignalingRoom(getCtx(name), env)
        }
      }
    }

    // Edge auth & validation checks
    const badOrigin = await wsWorker.fetch(
      new Request('https://relay.example/ws?room=abc&token=edge-token-123', {
        headers: { Origin: 'https://evil.example', Upgrade: 'websocket' }
      }),
      env
    )
    expect(badOrigin.status).toBe(403)

    const badToken = await wsWorker.fetch(
      new Request('https://relay.example/ws?room=abc&token=short', {
        headers: { Origin: 'https://dimchansky.github.io', Upgrade: 'websocket' }
      }),
      env
    )
    expect(badToken.status).toBe(401)

    // Connect two peers into room 'r_hash_1', hibernate (new SignalingRoom instance!), join, and exchange E2E box!
    const upA = await wsWorker.fetch(
      new Request('https://relay.example/ws?room=r_hash_1&token=edge-token-123', {
        headers: { Origin: 'https://dimchansky.github.io', Upgrade: 'websocket' }
      }),
      env
    )
    const upB = await wsWorker.fetch(
      new Request('https://relay.example/ws?room=r_hash_1&token=edge-token-123', {
        headers: { Origin: 'https://dimchansky.github.io', Upgrade: 'websocket' }
      }),
      env
    )
    expect(upA.cfStatus).toBe(101)
    expect(upB.cfStatus).toBe(101)
    expect(roomSocketStores.get('r_hash_1').autoPair.request).toBe('{"type":"ping"}')
    expect(roomSocketStores.get('r_hash_1').autoPair.response).toBe('{"type":"pong"}')

    const srvA = upA.webSocket.peer
    const srvB = upB.webSocket.peer
    const uuidA = '00000000-0000-4000-8000-0000000000aa'
    const uuidB = '00000000-0000-4000-8000-0000000000bb'

    // Wake DO #1 -> join A; Wake fresh DO #2 -> join B; Wake fresh DO #3 -> forward E2E box A -> B; Wake fresh DO #4 -> close A!
    await new SignalingRoom(getCtx('r_hash_1'), env).webSocketMessage(
      srvA,
      JSON.stringify({ type: 'join', room: 'r_hash_1', id: uuidA })
    )
    await new SignalingRoom(getCtx('r_hash_1'), env).webSocketMessage(
      srvB,
      JSON.stringify({ type: 'join', room: 'r_hash_1', id: uuidB })
    )
    expect(JSON.parse(srvA.sent.at(-1))).toEqual({ type: 'roster', peers: [uuidA, uuidB] })

    const fakeBox = 'A'.repeat(40)
    await new SignalingRoom(getCtx('r_hash_1'), env).webSocketMessage(
      srvA,
      JSON.stringify({ type: 'signal', to: uuidB, box: fakeBox })
    )
    expect(JSON.parse(srvB.sent.at(-1))).toEqual({ type: 'signal', from: uuidA, box: fakeBox })

    await new SignalingRoom(getCtx('r_hash_1'), env).webSocketClose(srvA)
    expect(JSON.parse(srvB.sent.at(-1))).toEqual({ type: 'roster', peers: [uuidB] })
  } finally {
    globalThis.WebSocketPair = prevPair
    globalThis.WebSocketRequestResponsePair = prevAuto
    globalThis.Response = prevResp
    if (prevTimingSafeEqual === undefined) delete crypto.subtle.timingSafeEqual
    else crypto.subtle.timingSafeEqual = prevTimingSafeEqual
  }

  // 3. nostrSignaling E2E over local NIP-01 relay: AES-256-GCM encryption, decrypt-failed, clock-skew, privateTopic, & Playground tr:'nostr'
  const relay = await startNostrRelay()
  try {
    const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all([pA.goto(origin), pB.goto(origin)])
    await Promise.all([
      pA.addScriptTag({ content: library }),
      pB.addScriptTag({ content: library })
    ])

    await pA.evaluate((url) => {
      window.errors = []
      window.received = []
      window.room = Meshpost.joinRoom('nostr-room', {
        appId: 'nostr-app',
        password: 'nostr-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.nostrSignaling({ urls: [url], privateTopic: false })
      })
      window.room.onError((e) => window.errors.push(e))
      window.room.onPacket((from, bytes) => window.received.push([from, [...bytes]]))
    }, relay.url)
    await expect.poll(() => pA.evaluate(() => window.room.signalingState)).toBe('online')

    // Wrong password triggers 'decrypt-failed'
    await pB.evaluate((url) => {
      window.room = Meshpost.joinRoom('nostr-room', {
        appId: 'nostr-app',
        password: 'wrong-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.nostrSignaling({ urls: [url], privateTopic: false })
      })
    }, relay.url)
    await expect
      .poll(() => pA.evaluate(() => window.errors.some((e) => e.code === 'decrypt-failed')))
      .toBe(true)
    await pB.evaluate(() => window.room.leave())

    // Clock skew > 60s with right password triggers 'clock-skew'
    await pB.evaluate((url) => {
      const realNow = Date.now.bind(Date)
      window.__restoreNow = () => {
        Date.now = realNow
      }
      Date.now = () => realNow() + 95_000
      window.room = Meshpost.joinRoom('nostr-room', {
        appId: 'nostr-app',
        password: 'nostr-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.nostrSignaling({ urls: [url], privateTopic: false })
      })
    }, relay.url)
    await expect
      .poll(() => pA.evaluate(() => window.errors.some((e) => e.code === 'clock-skew')))
      .toBe(true)
    await pB.evaluate(() => {
      window.room.leave()
      window.__restoreNow()
    })

    // Matching password connects P2P over Nostr ephemeral kind 25050 with zero plaintext SDP on relay!
    relay.publishedEvents.length = 0
    await pB.evaluate((url) => {
      window.room = Meshpost.joinRoom('nostr-room', {
        appId: 'nostr-app',
        password: 'nostr-password',
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.nostrSignaling({ urls: [url], privateTopic: false })
      })
    }, relay.url)
    await expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(1)
    expect(relay.publishedEvents.length).toBeGreaterThan(0)
    for (const ev of relay.publishedEvents) {
      expect(ev.kind).toBe(25050)
      expect(ev.content).not.toContain('v=0')
      expect(verifySchnorr(fromHex(ev.sig), fromHex(ev.id), fromHex(ev.pubkey))).toBe(true)
    }

    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => window.room.leave())
    ])
    await Promise.all([pA.close(), pB.close()])

    // 4. Playground E2E: #publicTransport = 'nostr' + #relay=<localNostr> + #c= invite (tr: 'nostr') connects two isolated contexts!
    const ctx1 = await context.browser().newContext()
    const ctx2 = await context.browser().newContext()
    try {
      const [u1, u2] = await Promise.all([ctx1.newPage(), ctx2.newPage()])
      await u1.goto(`${origin}/#relay=${encodeURIComponent(relay.url)}`)
      await u1.locator('#name').fill('nostr-playground')
      await u1.locator('#password').fill('nostr-invite-pass')
      await u1.locator('#advancedSummary').click()
      await u1.locator('#publicTransport').selectOption('nostr')
      await expect(u1.locator('#advancedSummary')).toContainText('configured')
      await u1.locator('#joinBtn').click()

      const inviteHref = await u1.locator('#invite').getAttribute('href')
      await u2.goto(inviteHref)
      await expect(u2.locator('#publicTransport')).toHaveValue('nostr')
      await u2.locator('#joinBtn').click()

      await expect(u1.locator('#status')).toContainText('Connected peers: 1')
      await expect(u2.locator('#status')).toContainText('Connected peers: 1')

      await Promise.all([u1.locator('#leave').click(), u2.locator('#leave').click()])
    } finally {
      await Promise.all([ctx1.close(), ctx2.close()])
    }
  } finally {
    await relay.close()
  }
})
test('Step 5: WebCrypto ECDSA P-256 identity, DTLS single-fingerprint MitM defense, F5 ghost-session reclaim, and playground Verified ID', async ({
  context
}) => {
  // 1. Unit checks on extractUniqueDtlsFingerprint (RFC 8122 §5 multi-fingerprint MitM defense)
  const { extractUniqueDtlsFingerprint } = await import('../dist/identity.js')
  const fpA =
    '00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff'
  const fpB =
    'ff:ee:dd:cc:bb:aa:99:88:77:66:55:44:33:22:11:00:ff:ee:dd:cc:bb:aa:99:88:77:66:55:44:33:22:11:00'
  expect(
    extractUniqueDtlsFingerprint(
      `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:SHA-256 ${fpA}\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 ${fpA}\r\n`
    )
  ).toBe(`sha-256 ${fpA.toUpperCase()}`)
  // Reject multi-fingerprint SDP injection (RFC 8122 §5 MitM)
  expect(
    extractUniqueDtlsFingerprint(
      `v=0\r\na=fingerprint:sha-256 ${fpA}\r\na=fingerprint:sha-256 ${fpB}\r\n`
    )
  ).toBeNull()
  // Reject weak sha-1 hash
  expect(
    extractUniqueDtlsFingerprint(
      'v=0\r\na=fingerprint:sha-1 00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33\r\n'
    )
  ).toBeNull()

  const relay = await startNostrRelay()
  try {
    const [pA, pB, pC] = await Promise.all([
      context.newPage(),
      context.newPage(),
      context.newPage()
    ])
    await Promise.all([pA.goto(origin), pB.goto(origin), pC.goto(origin)])
    await Promise.all([
      pA.addScriptTag({ content: library }),
      pB.addScriptTag({ content: library }),
      pC.addScriptTag({ content: library })
    ])

    // 2. createIdentity / exportIdentity / importIdentity / non-extractable / tampered (x,y)<->d checks
    const cryptoChecks = await pA.evaluate(async () => {
      const id1 = await Meshpost.createIdentity()
      const exported1 = await Meshpost.exportIdentity(id1)
      const reimported1 = await Meshpost.importIdentity(exported1)

      const nonExt = await Meshpost.createIdentity({ extractable: false })
      let nonExtBlocked = false
      try {
        await Meshpost.exportIdentity(nonExt)
      } catch (e) {
        nonExtBlocked = e.message.includes('not extractable')
      }

      // Tamper: take (x, y) of id1 (victim) + d of attacker -> importIdentity MUST fail closed!
      const attacker = await Meshpost.exportIdentity(await Meshpost.createIdentity())
      let tamperedBlocked = false
      try {
        await Meshpost.importIdentity({ ...exported1, d: attacker.d })
      } catch (e) {
        tamperedBlocked = e.message.includes('Invalid identity keypair')
      }

      // Forged plain object passed to joinRoom MUST throw TypeError synchronously!
      let forgedBlocked = false
      try {
        Meshpost.joinRoom('forged-room', {
          identity: { userId: id1.userId, publicKey: id1.publicKey },
          signaling: () => ({ send: () => false, close() {} })
        })
      } catch (e) {
        forgedBlocked = e instanceof TypeError
      }

      window.__idA = id1
      window.__exportedA = exported1
      return {
        userIdLen: id1.userId.length,
        roundTripMatch:
          reimported1.userId === id1.userId && reimported1.publicKey === id1.publicKey,
        isValidGuard:
          Meshpost.isSerializedIdentity(exported1) &&
          !Meshpost.isSerializedIdentity({ ...exported1, v: 2 }),
        nonExtBlocked,
        tamperedBlocked,
        forgedBlocked
      }
    })
    expect(cryptoChecks).toEqual({
      userIdLen: 22,
      roundTripMatch: true,
      isValidGuard: true,
      nonExtBlocked: true,
      tamperedBlocked: true,
      forgedBlocked: true
    })

    // 3. Synchronous room.peerUserId(peerId) inside onPeerJoin across authenticated + anonymous peers,
    //    AND tampered hello signature rejection ('auth-failed')!
    await pA.evaluate((url) => {
      window.joinSnapshot = {}
      window.authErrors = []
      window.room = Meshpost.joinRoom('id-room', {
        rtcConfig: { iceServers: [] },
        identity: window.__idA,
        signaling: Meshpost.nostrSignaling({ urls: [url] })
      })
      window.room.onPeerJoin((pid) => {
        window.joinSnapshot[pid] = window.room.peerUserId(pid)
      })
      window.room.onError((err) => {
        if (err.code === 'auth-failed') window.authErrors.push(err.peerId)
      })
    }, relay.url)

    const idB = await pB.evaluate(async (url) => {
      window.__idB = await Meshpost.createIdentity()
      window.joinSnapshot = {}
      window.room = Meshpost.joinRoom('id-room', {
        rtcConfig: { iceServers: [] },
        identity: window.__idB,
        signaling: Meshpost.nostrSignaling({ urls: [url] })
      })
      window.room.onPeerJoin((pid) => {
        window.joinSnapshot[pid] = window.room.peerUserId(pid)
      })
      return window.__idB.userId
    }, relay.url)

    // Anonymous peer C joins the same room without identity
    await pC.evaluate((url) => {
      window.joinSnapshot = {}
      window.room = Meshpost.joinRoom('id-room', {
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.nostrSignaling({ urls: [url] })
      })
      window.room.onPeerJoin((pid) => {
        window.joinSnapshot[pid] = window.room.peerUserId(pid)
      })
    }, relay.url)

    await Promise.all([
      expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(2),
      expect.poll(() => pB.evaluate(() => window.room.peers.length)).toBe(2),
      expect.poll(() => pC.evaluate(() => window.room.peers.length)).toBe(2)
    ])

    const [peerAId, userAId, peerBId, peerCId] = await Promise.all([
      pA.evaluate(() => window.room.id),
      pA.evaluate(() => window.room.userId),
      pB.evaluate(() => window.room.id),
      pC.evaluate(() => window.room.id)
    ])

    expect(await pA.evaluate(() => window.joinSnapshot)).toEqual({
      [peerBId]: idB,
      [peerCId]: null
    })
    expect(await pC.evaluate(() => [window.room.userId, window.joinSnapshot])).toEqual([
      null,
      { [peerAId]: userAId, [peerBId]: idB }
    ])

    // Leave pC, then make pC intercept RTCDataChannel.prototype.send to corrupt hello.id.sig -> pA emits 'auth-failed'!
    await pC.evaluate(() => window.room.leave())
    await expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(1)

    const forgedPeerId = await pC.evaluate(async (url) => {
      const origSend = RTCDataChannel.prototype.send
      window.__restoreSend = () => {
        RTCDataChannel.prototype.send = origSend
      }
      RTCDataChannel.prototype.send = function (data) {
        if (typeof data === 'string' && data.startsWith('meshpost/1/hello:')) {
          const obj = JSON.parse(data.slice('meshpost/1/hello:'.length))
          if (obj.id) {
            const badFirst = obj.id.sig[0] === 'A' ? 'B' : 'A'
            obj.id.sig = badFirst + obj.id.sig.slice(1)
            return origSend.call(this, 'meshpost/1/hello:' + JSON.stringify(obj))
          }
        }
        return origSend.call(this, data)
      }
      const rogueId = await Meshpost.createIdentity()
      window.rogueRoom = Meshpost.joinRoom('id-room', {
        rtcConfig: { iceServers: [] },
        identity: rogueId,
        signaling: Meshpost.nostrSignaling({ urls: [url] })
      })
      return window.rogueRoom.id
    }, relay.url)

    await expect
      .poll(() => pA.evaluate((id) => window.authErrors.includes(id), forgedPeerId))
      .toBe(true)
    expect(await pA.evaluate((id) => window.room.peers.includes(id), forgedPeerId)).toBe(false)
    await pC.evaluate(() => {
      window.rogueRoom.leave()
      window.__restoreSend()
    })

    // 4. Fast F5 ghost-session reclaim (even when leaveNotice is dropped in network transit!) + anti-spoof!
    // First verify spoofed reclaim from pC with wrong secret CANNOT kick live pA from pB!
    await pC.evaluate(
      ([url, victimId]) => {
        const origSend = RTCDataChannel.prototype.send
        window.__restoreSpoof = () => {
          RTCDataChannel.prototype.send = origSend
        }
        RTCDataChannel.prototype.send = function (data) {
          if (typeof data === 'string' && data.startsWith('meshpost/1/hello:')) {
            const obj = JSON.parse(data.slice('meshpost/1/hello:'.length))
            obj.reclaim = { id: victimId, secret: 'A'.repeat(22) }
            return origSend.call(this, 'meshpost/1/hello:' + JSON.stringify(obj))
          }
          return origSend.call(this, data)
        }
        window.spoofRoom = Meshpost.joinRoom('id-room', {
          rtcConfig: { iceServers: [] },
          signaling: Meshpost.nostrSignaling({ urls: [url] })
        })
      },
      [relay.url, peerAId]
    )
    await expect.poll(() => pB.evaluate(() => window.room.peers.length)).toBe(2)
    // Live pA was NOT kicked by pC's spoofed reclaim!
    expect(await pB.evaluate((id) => window.room.peers.includes(id), peerAId)).toBe(true)
    await pC.evaluate(() => {
      window.spoofRoom.leave()
      window.__restoreSpoof()
    })
    await expect.poll(() => pB.evaluate(() => window.room.peers.length)).toBe(1)

    // Record exact event sequence on pB, drop outgoing 'meshpost/1/leave' on pA so ONLY Lamport reclaim can evict ghost pA!
    await pB.evaluate(() => {
      window.events = []
      window.room.onPeerLeave((id) => window.events.push('leave:' + id))
      window.room.onPeerJoin((id) =>
        window.events.push('join:' + id + ':' + window.room.peerUserId(id))
      )
    })
    const exportedA = await pA.evaluate(() => {
      const origSend = RTCDataChannel.prototype.send
      RTCDataChannel.prototype.send = function (data) {
        if (data === 'meshpost/1/leave') return // Simulate abrupt network drop on F5!
        return origSend.call(this, data)
      }
      return window.__exportedA
    })

    const reloadStart = Date.now()
    await pA.reload()
    await pA.addScriptTag({ content: library })
    const newPeerAId = await pA.evaluate(
      async ([url, savedId]) => {
        const id = await Meshpost.importIdentity(savedId)
        window.room = Meshpost.joinRoom('id-room', {
          rtcConfig: { iceServers: [] },
          identity: id,
          signaling: Meshpost.nostrSignaling({ urls: [url] })
        })
        return window.room.id
      },
      [relay.url, exportedA]
    )

    // pB evicts ghost peerAId strictly BEFORE firing join for newPeerAId, well under 8,000ms disconnectGrace!
    await expect
      .poll(() => pB.evaluate(() => window.events))
      .toEqual([`leave:${peerAId}`, `join:${newPeerAId}:${userAId}`])
    expect(Date.now() - reloadStart).toBeLessThan(4000)
    expect(await pB.evaluate(() => window.room.peers)).toEqual([newPeerAId])

    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => window.room.leave())
    ])
    await Promise.all([pA.close(), pB.close(), pC.close()])

    // 5. Playground E2E: Verified ID badges, #peerDetails Verified ID, and F5 reload keeping exact same Verified ID!
    const ctx1 = await context.browser().newContext()
    const ctx2 = await context.browser().newContext()
    try {
      const [u1, u2] = await Promise.all([ctx1.newPage(), ctx2.newPage()])
      await u1.goto(origin)
      await u1.locator('#displayName').fill('Alice')
      await u1.locator('#name').fill('id-playground')
      await u1.locator('#password').fill('id-pass-123')
      await u1.locator('#advancedSummary').click()
      await expect(u1.locator('#identityPreview')).toContainText('✓ ID ')
      // Auto-generated identity must NOT mark Advanced summary as "configured"
      await expect(u1.locator('#advancedSummary')).not.toContainText('configured')
      await u1.locator('#joinBtn').click()

      await expect(u1.locator('#myId')).toContainText('✓ ID ')
      const aliceShortId = (await u1.locator('#myId').textContent()).split('✓ ID ')[1].trim()

      const inviteHref = await u1.locator('#invite').getAttribute('href')
      await u2.goto(inviteHref)
      await u2.locator('#displayName').fill('Bob')
      await u2.locator('#joinBtn').click()

      await expect(u1.locator('#status')).toContainText('Connected peers: 1')
      await expect(u2.locator('#status')).toContainText('Connected peers: 1')

      // Inspect Alice's pill on Bob's screen -> shows Verified ID matching Alice's short userId!
      await u2.locator('#peerList button[data-peer-id]').click()
      await expect(u2.locator('#peerDetailsText')).toContainText(`Verified ID: ${aliceShortId}`)
      await expect(u2.locator('#peerList .verified-id-badge')).toHaveCount(2)

      // Reload Alice's tab (F5) -> auto-rejoins with the EXACT SAME Verified ID and 1 connected peer (no ghost)!
      await u1.reload()
      await expect(u1.locator('#status')).toContainText('Connected peers: 1')
      await expect(u2.locator('#status')).toContainText('Connected peers: 1')
      await expect(u1.locator('#myId')).toContainText(`✓ ID ${aliceShortId}`)
      await u2.locator('#peerList button[data-peer-id]').click()
      await expect(u2.locator('#peerDetailsText')).toContainText(`Verified ID: ${aliceShortId}`)

      await Promise.all([u1.locator('#leave').click(), u2.locator('#leave').click()])
    } finally {
      await Promise.all([ctx1.close(), ctx2.close()])
    }
  } finally {
    await relay.close()
  }
})

test('Step 6: stream tags (0-RTT, mid-session, glare), createVoice tag isolation, zero-renegotiation switchDevice, per-peer audio, and playground voice v2', async ({
  context
}) => {
  // 1. 0-RTT initial offer tags, simultaneous glare tags, createVoice('voice') ignoring 'screen',
  //    zero-renegotiation switchDevice (including rapid concurrent switch), and per-peer volume/mute!
  const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin), pB.goto(origin)])
  await Promise.all([pA.addScriptTag({ content: library }), pB.addScriptTag({ content: library })])

  const installAudioMocks = (page) =>
    page.evaluate(() => {
      window.__createdTracks = []
      window.__rtcControlSent = 0
      const origSend = RTCDataChannel.prototype.send
      RTCDataChannel.prototype.send = function (data) {
        if (typeof data === 'string' && data.startsWith('meshpost/1/rtc:')) {
          window.__rtcControlSent++
        }
        return origSend.call(this, data)
      }
      window.makeOscStream = (freq = 440) => {
        const ctx = new AudioContext()
        const osc = ctx.createOscillator()
        osc.frequency.value = freq
        const dest = ctx.createMediaStreamDestination()
        osc.connect(dest)
        osc.start()
        return dest.stream
      }
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          enumerateDevices: async () => [
            { kind: 'audioinput', deviceId: 'mic-1', label: 'Built-in Mic' },
            { kind: 'audioinput', deviceId: 'mic-2', label: 'USB Mic' },
            { kind: 'audioinput', deviceId: 'mic-3', label: 'Boom Mic' }
          ],
          getUserMedia: async (constraints) => {
            const devObj =
              typeof constraints?.audio === 'object' ? constraints.audio.deviceId : undefined
            const devId =
              typeof devObj === 'string'
                ? devObj
                : devObj && typeof devObj === 'object'
                  ? (devObj.exact ?? devObj.ideal ?? 'mic-1')
                  : 'mic-1'
            if (devId === 'missing-mic') {
              throw new DOMException('Device missing', 'OverconstrainedError')
            }
            const s = window.makeOscStream(devId === 'mic-3' ? 880 : devId === 'mic-2' ? 660 : 440)
            const t = s.getAudioTracks()[0]
            t.getSettings = () => ({ deviceId: devId })
            window.__createdTracks.push({ devId, track: t })
            return s
          }
        }
      })
    })
  await Promise.all([installAudioMocks(pA), installAudioMocks(pB)])

  // Start pA first with an attached 'screen' audio stream BEFORE pB joins (tests 0-RTT / initial tag delivery + createVoice ignoring 'screen'!)
  await pA.evaluate(() => {
    window.receivedStreams = []
    window.endedStreams = []
    window.room = Meshpost.joinRoom('step6-media', {
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.room.onPeerStream((pid, s, meta) => window.receivedStreams.push([pid, s.id, meta.tag]))
    window.room.onPeerStreamEnd((pid, s, meta) => window.endedStreams.push([pid, s.id, meta.tag]))
    window.screenStream = window.makeOscStream(220)
    window.room.addStream(window.screenStream, { tag: 'screen' })
    window.voice = Meshpost.createVoice(window.room)
  })

  await pB.evaluate(() => {
    window.receivedStreams = []
    window.endedStreams = []
    window.room = Meshpost.joinRoom('step6-media', {
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.room.onPeerStream((pid, s, meta) => window.receivedStreams.push([pid, s.id, meta.tag]))
    window.room.onPeerStreamEnd((pid, s, meta) => window.endedStreams.push([pid, s.id, meta.tag]))
    window.voice = Meshpost.createVoice(window.room)
  })

  await expect.poll(() => pB.evaluate(() => window.receivedStreams.length)).toBe(1)
  expect(await pB.evaluate(() => window.receivedStreams[0][2])).toBe('screen')
  // createVoice on pB MUST NOT hijack the 'screen' audio stream!
  expect(await pB.evaluate(() => window.voice.remotePeers)).toEqual([])
  expect(await pB.evaluate(() => document.querySelectorAll('audio').length)).toBe(0)

  // Simultaneous glare: pA starts voice ('voice') AND pB adds a 'camera' stream at the exact same instant!
  await Promise.all([
    pA.evaluate(() => window.voice.startMic()),
    pB.evaluate(() => {
      window.camStream = window.makeOscStream(330)
      window.room.addStream(window.camStream, { tag: 'camera' })
    })
  ])

  const aId = await pA.evaluate(() => window.room.id)
  await Promise.all([
    expect.poll(() => pB.evaluate(() => window.voice.remotePeers)).toEqual([aId]),
    expect.poll(() => pA.evaluate(() => window.receivedStreams.length)).toBe(1)
  ])
  expect(await pB.evaluate(() => window.receivedStreams[1][2])).toBe('voice')
  expect(await pA.evaluate(() => window.receivedStreams[0][2])).toBe('camera')
  expect(await pA.evaluate(() => window.voice.remotePeers)).toEqual([])

  // Detach 'screen' stream on pA -> onPeerStreamEnd on pB receives meta.tag === 'screen'!
  await pA.evaluate(() => window.room.removeStream(window.screenStream))
  await expect.poll(() => pB.evaluate(() => window.endedStreams.length)).toBe(1)
  expect(await pB.evaluate(() => window.endedStreams[0][2])).toBe('screen')

  // Zero-renegotiation rapid switchDevice('mic-2') -> switchDevice('mic-3') while soft-muted!
  const switchAudit = await pA.evaluate(async () => {
    window.voice.setMuted(true)
    const rtcBefore = window.__rtcControlSent
    const [s2, s3] = await Promise.all([
      window.voice.switchDevice('mic-2'),
      window.voice.switchDevice('mic-3')
    ])
    const rtcAfterValid = window.__rtcControlSent
    // Failed switch to non-existent device keeps 'mic-3' live/muted and sets 'not-found' error!
    const sMissing = await window.voice.switchDevice('missing-mic')
    const errCode = window.voice.micError?.code
    return {
      s2,
      s3,
      sMissing,
      errCode,
      rtcDelta: rtcAfterValid - rtcBefore,
      deviceId: window.voice.deviceId,
      micStatus: window.voice.micStatus,
      trackStates: window.__createdTracks.map((x) => [x.devId, x.track.readyState, x.track.enabled])
    }
  })
  expect(switchAudit).toEqual({
    s2: 'muted',
    s3: 'muted',
    sMissing: 'muted',
    errCode: 'not-found',
    rtcDelta: 0,
    deviceId: 'mic-3',
    micStatus: 'muted',
    trackStates: [
      ['mic-1', 'ended', false],
      ['mic-2', 'ended', true],
      ['mic-3', 'live', false]
    ]
  })

  // Per-peer volume & mute multiplicative composition on pB
  const peerAudioAudit = await pB.evaluate((targetId) => {
    window.voice.setVolume(0.5)
    window.voice.setPeerVolume(targetId, 0.4)
    const audioEl = document.querySelector('audio')
    const scaledVol = Math.round(audioEl.volume * 100) / 100
    window.voice.setPeerMuted(targetId, true)
    const mutedAfterPeer = audioEl.muted
    window.voice.setDeafened(true)
    window.voice.setDeafened(false)
    // Stays muted after undeafen because peer is individually muted!
    const stillMutedAfterUndeafen = audioEl.muted && window.voice.isPeerMuted(targetId)
    return {
      scaledVol,
      peerVol: window.voice.getPeerVolume(targetId),
      mutedAfterPeer,
      stillMutedAfterUndeafen,
      mutedPeers: window.voice.mutedPeers
    }
  }, aId)
  expect(peerAudioAudit).toEqual({
    scaledVol: 0.2,
    peerVol: 0.4,
    mutedAfterPeer: true,
    stillMutedAfterUndeafen: true,
    mutedPeers: [aId]
  })

  await Promise.all([
    pA.evaluate(() => window.room.leave()),
    pB.evaluate(() => window.room.leave())
  ])
  await Promise.all([pA.close(), pB.close()])

  // 2. Playground E2E: #micSelect hot device switching + #peerDetails #mutePeerBtn (🔇) & #peerVolume slider!
  const [u1, u2] = await Promise.all([context.newPage(), context.newPage()])
  const installPlaygroundMicMock = (page) =>
    page.addInitScript(() => {
      window.__switchedDevices = []
      const makeStream = (devId) => {
        const ctx = new AudioContext()
        const osc = ctx.createOscillator()
        const dest = ctx.createMediaStreamDestination()
        osc.connect(dest)
        osc.start()
        const t = dest.stream.getAudioTracks()[0]
        t.getSettings = () => ({ deviceId: devId })
        return dest.stream
      }
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          addEventListener() {},
          removeEventListener() {},
          enumerateDevices: async () => [
            { kind: 'audioinput', deviceId: 'studio-mic', label: 'Studio Mic' },
            { kind: 'audioinput', deviceId: 'headset-mic', label: 'Headset Mic' }
          ],
          getUserMedia: async (c) => {
            const devObj = typeof c?.audio === 'object' ? c.audio.deviceId : undefined
            const devId =
              devObj && typeof devObj === 'object' ? devObj.exact || 'studio-mic' : 'studio-mic'
            window.__switchedDevices.push(devId)
            return makeStream(devId)
          }
        }
      })
    })
  await Promise.all([installPlaygroundMicMock(u1), installPlaygroundMicMock(u2)])
  const roomUrl = `${origin}/#room=voice-v2-demo&pass=voice-secret`
  await Promise.all([u1.goto(roomUrl), u2.goto(roomUrl)])
  await Promise.all([u1.locator('#joinBtn').click(), u2.locator('#joinBtn').click()])
  await Promise.all([
    expect(u1.locator('#status')).toContainText('Connected peers: 1'),
    expect(u2.locator('#status')).toContainText('Connected peers: 1')
  ])

  // u1 sees #micSelect immediately (System default + 2 mics), turns mic ON, and switches to 'headset-mic'!
  await expect(u1.locator('#micSelect')).toBeVisible()
  await expect(u1.locator('#micSelect option')).toHaveCount(3)
  await u1.locator('#voiceToggle').click()
  await expect(u1.locator('#micSelect')).toBeVisible()
  await u1.locator('#micSelect').selectOption('headset-mic')
  await expect
    .poll(() => u1.evaluate(() => window.__switchedDevices))
    .toEqual(['studio-mic', 'headset-mic'])

  // u2 sees live audio SVG badge on u1's pill, inspects u1 -> sets volume to 35% and clicks Mute -> muted SVG badge!
  await expect(u2.locator('#peerList button[data-peer-id]')).toHaveAttribute(
    'data-audio-state',
    'live'
  )
  await u2.locator('#peerList button[data-peer-id]').click()
  await expect(u2.locator('#peerDetails')).toBeVisible()
  await u2.locator('#peerVolume').evaluate((el) => {
    el.value = '35'
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await expect(u2.locator('#peerVolumeValue')).toHaveText('35%')
  await expect
    .poll(() => u2.evaluate(() => Math.round(document.querySelector('audio').volume * 100)))
    .toBe(35)

  await u2.locator('#mutePeerBtn').click()
  await expect(u2.locator('#mutePeerBtn')).toHaveText('Unmute')
  await expect(u2.locator('#mutePeerBtn')).toHaveAttribute('aria-pressed', 'true')
  await expect(u2.locator('#peerList button[data-peer-id]')).toHaveAttribute(
    'data-audio-state',
    'muted'
  )
  expect(await u2.evaluate(() => document.querySelector('audio').muted)).toBe(true)

  await Promise.all([leavePlayground(u1), leavePlayground(u2)])
  await Promise.all([u1.close(), u2.close()])
})

test('Step 7: subpath exports, bundler-free <script type="importmap">, and custom RTCPeerConnection/WebSocket constructor injection', async ({
  context
}) => {
  // 1. Node.js ESM subpath resolution check across all 16 public entry points + private ./crypto block
  const subpaths = [
    '@dimchansky/meshpost',
    '@dimchansky/meshpost/room',
    '@dimchansky/meshpost/channel',
    '@dimchansky/meshpost/rpc',
    '@dimchansky/meshpost/state',
    '@dimchansky/meshpost/blob',
    '@dimchansky/meshpost/voice',
    '@dimchansky/meshpost/turn',
    '@dimchansky/meshpost/identity',
    '@dimchansky/meshpost/mqtt',
    '@dimchansky/meshpost/nostr',
    '@dimchansky/meshpost/ws',
    '@dimchansky/meshpost/tabs',
    '@dimchansky/meshpost/manual',
    '@dimchansky/meshpost/combine',
    '@dimchansky/meshpost/signaling'
  ]
  const loaded = await Promise.all(subpaths.map((sp) => import(sp)))
  expect(typeof loaded[0].joinRoom).toBe('function')
  expect(typeof loaded[1].joinRoom).toBe('function')
  expect(typeof loaded[2].createCodecChannel).toBe('function')
  expect(typeof loaded[3].createRpc).toBe('function')
  expect(typeof loaded[4].createPeerState).toBe('function')
  expect(typeof loaded[5].createBlobChannel).toBe('function')
  expect(typeof loaded[6].createVoice).toBe('function')
  expect(typeof loaded[7].fetchTurnCredentials).toBe('function')
  expect(typeof loaded[8].createIdentity).toBe('function')
  expect(typeof loaded[9].mqttSignaling).toBe('function')
  expect(typeof loaded[10].nostrSignaling).toBe('function')
  expect(typeof loaded[11].wsSignaling).toBe('function')
  expect(typeof loaded[12].tabSignaling).toBe('function')
  expect(typeof loaded[13].manualSignaling).toBe('function')
  expect(typeof loaded[14].withLocalTabs).toBe('function')
  expect(typeof loaded[15].isSignal).toBe('function')

  let cryptoBlocked = false
  try {
    await import('@dimchansky/meshpost/crypto')
  } catch (err) {
    cryptoBlocked = err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  }
  expect(cryptoBlocked).toBe(true)

  // Verify examples/serve.mjs /dist/*.js GET, HEAD, and 404 safety
  const [getRoomJs, headRoomJs, missingJs] = await Promise.all([
    fetch(`${origin}/dist/room.js`),
    fetch(`${origin}/dist/room.js`, { method: 'HEAD' }),
    fetch(`${origin}/dist/does-not-exist.js`)
  ])
  expect(getRoomJs.status).toBe(200)
  expect(getRoomJs.headers.get('content-type')).toContain('text/javascript')
  expect(getRoomJs.headers.get('x-content-type-options')).toBe('nosniff')
  expect(headRoomJs.status).toBe(200)
  expect(missingJs.status).toBe(404)

  // 2. Bundler-free browser <script type="importmap"> E2E (zero bundler, only downloads imported subpaths!)
  const importmapHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <script type="importmap">
      {
        "imports": {
          "@dimchansky/meshpost/room": "${origin}/dist/room.js",
          "@dimchansky/meshpost/tabs": "${origin}/dist/tabs.js",
          "@dimchansky/meshpost/channel": "${origin}/dist/channel.js"
        }
      }
    </script>
  </head>
  <body>
    <script type="module">
      import { joinRoom } from '@dimchansky/meshpost/room'
      import { tabSignaling } from '@dimchansky/meshpost/tabs'
      import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'

      window.received = []
      window.room = joinRoom('importmap-room', {
        rtcConfig: { iceServers: [] },
        signaling: tabSignaling()
      })
      window.chat = createCodecChannel(window.room, 'chat', textCodec, { delivery: 'reliable' })
      window.chat.onMessage((from, text) => window.received.push([from, text]))
      window.__ready = true
    </script>
  </body>
</html>`

  await context.route(`${origin}/importmap-test.html`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: importmapHtml })
  )
  const [imA, imB] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([
    imA.goto(`${origin}/importmap-test.html`),
    imB.goto(`${origin}/importmap-test.html`)
  ])
  await Promise.all([
    expect
      .poll(() => imA.evaluate(() => Boolean(window.__ready && window.room.peers.length === 1)))
      .toBe(true),
    expect
      .poll(() => imB.evaluate(() => Boolean(window.__ready && window.room.peers.length === 1)))
      .toBe(true)
  ])
  await imA.evaluate(() => window.chat.send('zero-bundler-hello'))
  await expect
    .poll(() => imB.evaluate(() => window.received.map((r) => r[1])))
    .toEqual(['zero-bundler-hello'])
  const loadedDistUrls = await imA.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((e) => e.name)
      .filter((u) => u.includes('/dist/'))
  )
  expect(loadedDistUrls.some((u) => u.endsWith('/dist/room.js'))).toBe(true)
  expect(loadedDistUrls.some((u) => u.endsWith('/dist/nostr.js'))).toBe(false)
  expect(loadedDistUrls.some((u) => u.endsWith('/dist/mqtt.js'))).toBe(false)
  expect(loadedDistUrls.some((u) => u.endsWith('/dist/voice.js'))).toBe(false)
  await Promise.all([
    imA.evaluate(() => window.room.leave()),
    imB.evaluate(() => window.room.leave())
  ])
  await Promise.all([imA.close(), imB.close()])
  await context.unroute(`${origin}/importmap-test.html`)

  // 3. Headless constructor injection with globalThis.RTCPeerConnection, WebSocket, & MediaStream deleted!
  const [mqttBroker, nostrRelay] = await Promise.all([startMqttBroker(), startNostrRelay()])
  try {
    const [pHeadless, pNormal] = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all([pHeadless.goto(origin), pNormal.goto(origin)])
    await Promise.all([
      pHeadless.addScriptTag({ content: library }),
      pNormal.addScriptTag({ content: library })
    ])

    const wsUrl = origin.replace(/^http/, 'ws') + '/ws'
    const headlessInit = await pHeadless.evaluate(
      async ([wsRelayUrl, mqttUrl, nostrUrl]) => {
        const SavedPC = globalThis.RTCPeerConnection
        const SavedWS = globalThis.WebSocket
        delete globalThis.RTCPeerConnection
        delete globalThis.WebSocket
        delete globalThis.MediaStream

        let badPcType = false
        let badWsType = false
        let missingPcErr = false
        let missingWsErr = false
        let missingMqttWsErr = false
        let missingNostrWsErr = false

        try {
          Meshpost.joinRoom('err', {
            RTCPeerConnection: 'not-a-fn',
            signaling: () => ({ send: () => false, close() {} })
          })
        } catch (e) {
          badPcType = e instanceof TypeError
        }
        try {
          Meshpost.wsSignaling(wsRelayUrl, { WebSocket: 123 })
        } catch (e) {
          badWsType = e instanceof TypeError
        }
        try {
          Meshpost.joinRoom('err', {
            signaling: () => ({ send: () => false, close() {} })
          })
        } catch (e) {
          missingPcErr = e instanceof Error && e.message.includes('RTCPeerConnection')
        }
        const dummyDiscovery = {
          appId: 'a',
          room: 'r',
          self: '00000000-0000-4000-8000-000000000001',
          roster() {},
          receive() {},
          status() {}
        }
        try {
          Meshpost.wsSignaling(wsRelayUrl)(dummyDiscovery)
        } catch (e) {
          missingWsErr = e instanceof Error && e.message.includes('WebSocket')
        }
        try {
          Meshpost.mqttSignaling({ urls: [mqttUrl] })(dummyDiscovery)
        } catch (e) {
          missingMqttWsErr = e instanceof Error && e.message.includes('WebSocket')
        }
        try {
          Meshpost.nostrSignaling({ urls: [nostrUrl] })(dummyDiscovery)
        } catch (e) {
          missingNostrWsErr = e instanceof Error && e.message.includes('WebSocket')
        }

        let pcCreated = 0
        let wsCreated = 0
        class InjectedPC extends SavedPC {
          constructor(cfg) {
            super(cfg)
            pcCreated++
          }
        }
        class InjectedWS extends SavedWS {
          constructor(u, protocols) {
            if (protocols !== undefined) super(u, protocols)
            else super(u)
            wsCreated++
          }
        }

        const botIdentity = await Meshpost.createIdentity({ extractable: false })
        window.botRoom = Meshpost.joinRoom('headless-bot-room', {
          password: 'bot-secret',
          rtcConfig: { iceServers: [] },
          identity: botIdentity,
          RTCPeerConnection: InjectedPC,
          signaling: Meshpost.combineSignaling(
            Meshpost.wsSignaling(wsRelayUrl, { WebSocket: InjectedWS }),
            Meshpost.mqttSignaling({ urls: [mqttUrl], WebSocket: InjectedWS }),
            Meshpost.nostrSignaling({ urls: [nostrUrl], WebSocket: InjectedWS })
          )
        })
        window.botState = Meshpost.createPeerState(window.botRoom, 'bot-status', {
          initial: { role: 'bot', ready: true }
        })
        window.botRpc = Meshpost.createRpc(window.botRoom, 'bot-echo')
        window.botRpc.handle((from, req) => ({
          echo: req.msg,
          callerVerifiedId: window.botRoom.peerUserId(from)
        }))

        window.__getInjectedCounts = () => ({ pcCreated, wsCreated })
        return {
          badPcType,
          badWsType,
          missingPcErr,
          missingWsErr,
          missingMqttWsErr,
          missingNostrWsErr,
          botUserId: botIdentity.userId
        }
      },
      [wsUrl, mqttBroker.url, nostrRelay.url]
    )

    expect(headlessInit.badPcType).toBe(true)
    expect(headlessInit.badWsType).toBe(true)
    expect(headlessInit.missingPcErr).toBe(true)
    expect(headlessInit.missingWsErr).toBe(true)
    expect(headlessInit.missingMqttWsErr).toBe(true)
    expect(headlessInit.missingNostrWsErr).toBe(true)

    const humanUserId = await pNormal.evaluate(
      async ([wsRelayUrl, mqttUrl, nostrUrl]) => {
        const humanId = await Meshpost.createIdentity()
        window.stateSnapshots = {}
        window.humanRoom = Meshpost.joinRoom('headless-bot-room', {
          password: 'bot-secret',
          rtcConfig: { iceServers: [] },
          identity: humanId,
          signaling: Meshpost.combineSignaling(
            Meshpost.wsSignaling(wsRelayUrl),
            Meshpost.mqttSignaling({ urls: [mqttUrl] }),
            Meshpost.nostrSignaling({ urls: [nostrUrl] })
          )
        })
        window.humanState = Meshpost.createPeerState(window.humanRoom, 'bot-status')
        window.humanState.onChange((pid, next) => {
          window.stateSnapshots[pid] = next
        })
        window.humanRpc = Meshpost.createRpc(window.humanRoom, 'bot-echo')
        return humanId.userId
      },
      [wsUrl, mqttBroker.url, nostrRelay.url]
    )

    await Promise.all([
      expect.poll(() => pHeadless.evaluate(() => window.botRoom.peers.length)).toBe(1),
      expect.poll(() => pNormal.evaluate(() => window.humanRoom.peers.length)).toBe(1)
    ])

    const botPeerId = await pHeadless.evaluate(() => window.botRoom.id)
    await expect
      .poll(() => pNormal.evaluate((id) => window.stateSnapshots[id], botPeerId))
      .toEqual({ role: 'bot', ready: true })

    const rpcReply = await pNormal.evaluate(async (id) => {
      return {
        botVerifiedId: window.humanRoom.peerUserId(id),
        res: await window.humanRpc.call(id, { msg: 'ping-headless' })
      }
    }, botPeerId)
    expect(rpcReply).toEqual({
      botVerifiedId: headlessInit.botUserId,
      res: { echo: 'ping-headless', callerVerifiedId: humanUserId }
    })

    const counts = await pHeadless.evaluate(() => window.__getInjectedCounts())
    expect(counts.pcCreated).toBeGreaterThanOrEqual(2)
    expect(counts.wsCreated).toBeGreaterThanOrEqual(3)

    await Promise.all([
      pHeadless.evaluate(() => window.botRoom.leave()),
      pNormal.evaluate(() => window.humanRoom.leave())
    ])
    await Promise.all([pHeadless.close(), pNormal.close()])
  } finally {
    await Promise.all([mqttBroker.close(), nostrRelay.close()])
  }
})

test('ws-worker zombie eviction + token bucket and Playground hosted Cloudflare WS fast-path with silent fallback', async ({
  browser
}) => {
  // 1. Verify examples/ws-worker/worker.js zombie-socket eviction, Join required, and 400-burst token bucket.
  const fs = await import('node:fs')
  const OrigResponse = globalThis.Response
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
  globalThis.__BaseDO = class {
    constructor(ctx, env) {
      this.ctx = ctx
      this.env = env
    }
  }

  const realDateNow = Date.now
  try {
    const workerSrc = fs
      .readFileSync(new URL('../examples/ws-worker/worker.js', import.meta.url), 'utf8')
      .replace(
        "import { DurableObject } from 'cloudflare:workers'",
        'const DurableObject = globalThis.__BaseDO'
      )
    const { SignalingRoom } = await import(
      'data:text/javascript;base64,' + Buffer.from(workerSrc).toString('base64')
    )
    const sockets = []
    const doRoom = new SignalingRoom(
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

    let fakeNow = 5_000_000
    Date.now = () => fakeNow
    for (let i = 0; i < 64; i++) {
      const r = await doRoom.fetch(
        new OrigResponse() &&
          new Request('https://x/ws?room=lobby', { headers: { Upgrade: 'websocket' } })
      )
      expect(r.status).toBe(101)
    }
    expect(
      (
        await doRoom.fetch(
          new Request('https://x/ws?room=lobby', { headers: { Upgrade: 'websocket' } })
        )
      ).status
    ).toBe(503)

    // After 10s grace, unjoined zombie sockets are evicted instead of permanently blocking the room
    fakeNow += 10_001
    expect(
      (
        await doRoom.fetch(
          new Request('https://x/ws?room=lobby', { headers: { Upgrade: 'websocket' } })
        )
      ).status
    ).toBe(101)
    expect(sockets.length).toBe(1)

    // Unjoined socket sending signal is closed with 1008 Join required
    await doRoom.webSocketMessage(
      sockets[0],
      JSON.stringify({
        type: 'signal',
        to: '00000000-0000-0000-0000-000000000002',
        signal: { kind: 'need', previous: null }
      })
    )
    expect(sockets[0]).toBeUndefined()

    // Token bucket allows 400 initial join burst and closes 1008 on 401st immediate frame
    await doRoom.fetch(
      new Request('https://x/ws?room=lobby', { headers: { Upgrade: 'websocket' } })
    )
    const activeWs = sockets[0]
    await doRoom.webSocketMessage(
      activeWs,
      JSON.stringify({ type: 'join', room: 'lobby', id: '00000000-0000-0000-0000-000000000001' })
    )
    for (let i = 1; i < 400; i++) {
      await doRoom.webSocketMessage(activeWs, JSON.stringify({ type: 'ping' }))
    }
    expect(activeWs.closed).toBeNull()
    await doRoom.webSocketMessage(activeWs, JSON.stringify({ type: 'ping' }))
    expect(activeWs.closed).toEqual({ code: 1008, reason: 'Rate limit exceeded' })
  } finally {
    Date.now = realDateNow
    globalThis.Response = OrigResponse
    delete globalThis.WebSocketRequestResponsePair
    delete globalThis.WebSocketPair
    delete globalThis.__BaseDO
  }

  // 2. Playground E2E at https://dimchansky.github.io: hosted WS fast-path + silent fallback when WS rejects.
  const playgroundHtml = fs.readFileSync(
    new URL('../dist/playground.html', import.meta.url),
    'utf8'
  )
  const nostrRelay = await startNostrRelay()
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  try {
    let wsConnections = 0
    let rejectHostedWs = false
    const mockRooms = new Map()

    const wireContext = async (ctx) => {
      await ctx.route('https://dimchansky.github.io/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: playgroundHtml
        })
      })
      // Block external MQTT brokers in test; redirect public Nostr relays to local nostrRelay when needed
      await ctx.routeWebSocket(
        /wss:\/\/(broker\.emqx\.io|broker\.hivemq\.com|test\.mosquitto\.org).*/,
        (ws) => {
          ws.close({ code: 1001, reason: 'blocked in test' })
        }
      )
      await ctx.routeWebSocket(/wss:\/\/(relay\.damus\.io|nos\.lol|relay\.primal\.net).*/, (ws) => {
        if (!rejectHostedWs) {
          ws.close({ code: 1001, reason: 'blocked during fast-path subtest' })
          return
        }
        const server = ws.connectToServer()
        // Cannot rewrite target host via connectToServer, so proxy to local nostrRelay via Node WebSocket:
        void server
      })
      await ctx.routeWebSocket('wss://meshpost-ws-relay.dimchansky.workers.dev/**', (ws) => {
        wsConnections++
        if (rejectHostedWs) {
          ws.close({ code: 1013, reason: 'Daily quota' })
          return
        }
        let joinedRoom = null
        let joinedId = null
        const broadcast = (room) => {
          const members = mockRooms.get(room)
          if (!members) return
          const peers = [...members.keys()]
          for (const client of members.values()) {
            client.send(JSON.stringify({ type: 'roster', peers }))
          }
        }
        ws.onMessage((raw) => {
          const msg = JSON.parse(String(raw))
          if (msg.type === 'ping') {
            ws.send('{"type":"pong"}')
          } else if (msg.type === 'join') {
            joinedRoom = msg.room
            joinedId = msg.id
            if (!mockRooms.has(joinedRoom)) mockRooms.set(joinedRoom, new Map())
            mockRooms.get(joinedRoom).set(joinedId, ws)
            broadcast(joinedRoom)
          } else if (msg.type === 'signal' && joinedRoom && joinedId) {
            const dest = mockRooms.get(joinedRoom)?.get(msg.to)
            if (dest) {
              dest.send(
                JSON.stringify(
                  msg.box
                    ? { type: 'signal', from: joinedId, box: msg.box }
                    : { type: 'signal', from: joinedId, signal: msg.signal }
                )
              )
            }
          }
        })
        ws.onClose(() => {
          if (joinedRoom && joinedId) {
            const members = mockRooms.get(joinedRoom)
            if (members?.get(joinedId) === ws) {
              members.delete(joinedId)
              broadcast(joinedRoom)
            }
          }
        })
      })
    }

    await Promise.all([wireContext(ctxA), wireContext(ctxB)])
    const [pA, pB] = await Promise.all([ctxA.newPage(), ctxB.newPage()])

    // Subtest A: Hosted Cloudflare WS fast-path connects Alice & Bob at https://dimchansky.github.io/meshpost/ with MQTT & Nostr blocked!
    await pA.goto('https://dimchansky.github.io/meshpost/')
    await pA.locator('#displayName').fill('Alice')
    await pA.locator('#name').fill('cf-fast-room')
    await pA.locator('#password').fill('cf-secret-123')
    await pA.locator('#joinBtn').click()

    const inviteHref = await pA.locator('#invite').getAttribute('href')
    expect(inviteHref.startsWith('https://dimchansky.github.io/meshpost/#c=')).toBe(true)
    await pB.goto(inviteHref)
    await pB.locator('#displayName').fill('Bob')
    await pB.locator('#joinBtn').click()

    await expect(pA.locator('#status')).toContainText('Connected peers: 1')
    await expect(pB.locator('#status')).toContainText('Connected peers: 1')
    expect(wsConnections).toBe(2)

    await Promise.all([leavePlayground(pA), leavePlayground(pB)])

    // Subtest B: Hosted Cloudflare WS rejects (1013) -> zero reconnect storm and zero 'signaling-error' spam!
    rejectHostedWs = true
    wsConnections = 0
    await ctxA.unrouteAll({ behavior: 'ignoreErrors' })
    await ctxB.unrouteAll({ behavior: 'ignoreErrors' })

    const wireFallbackContext = async (ctx) => {
      await ctx.route('https://dimchansky.github.io/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: playgroundHtml
        })
      })
      await ctx.routeWebSocket(
        /wss:\/\/(broker\.emqx\.io|broker\.hivemq\.com|test\.mosquitto\.org).*/,
        (ws) => {
          ws.close({ code: 1001, reason: 'blocked' })
        }
      )
      await ctx.routeWebSocket(/wss:\/\/(nos\.lol|relay\.primal\.net).*/, (ws) => {
        ws.close({ code: 1001, reason: 'blocked' })
      })
      await ctx.routeWebSocket(/wss:\/\/relay\.damus\.io.*/, (ws) => {
        const upstream = new WebSocket(nostrRelay.url)
        const pending = []
        upstream.onopen = () => {
          for (const item of pending.splice(0)) upstream.send(item)
        }
        upstream.onmessage = (ev) => ws.send(String(ev.data))
        upstream.onclose = () => ws.close()
        ws.onMessage((msg) => {
          if (upstream.readyState === WebSocket.OPEN) upstream.send(String(msg))
          else pending.push(String(msg))
        })
        ws.onClose(() => upstream.close())
      })
      await ctx.routeWebSocket('wss://meshpost-ws-relay.dimchansky.workers.dev/**', (ws) => {
        wsConnections++
        ws.close({ code: 1013, reason: 'Daily quota' })
      })
    }

    await Promise.all([wireFallbackContext(ctxA), wireFallbackContext(ctxB)])
    await pA.goto('https://dimchansky.github.io/meshpost/')
    await pA.locator('#displayName').fill('Alice')
    await pA.locator('#name').fill('cf-fallback-room')
    await pA.locator('#password').fill('cf-secret-456')
    await pA.locator('#joinBtn').click()

    const fallbackInvite = await pA.locator('#invite').getAttribute('href')
    await pB.goto(fallbackInvite)
    await pB.locator('#displayName').fill('Bob')
    await pB.locator('#joinBtn').click()

    await expect(pA.locator('#status')).toContainText('Connected peers: 1')
    await expect(pB.locator('#status')).toContainText('Connected peers: 1')
    // Zero 'WebSocket signaling disconnected' error messages in chat, and exactly 1 attempt per peer (no reconnect storm)!
    await expect(pA.locator('#messages')).not.toContainText('WebSocket signaling')
    await expect(pB.locator('#messages')).not.toContainText('WebSocket signaling')
    await new Promise((r) => setTimeout(r, 900))
    expect(wsConnections).toBe(2)

    await Promise.all([leavePlayground(pA), leavePlayground(pB)])
    await Promise.all([pA.close(), pB.close()])
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), nostrRelay.close()])
  }
})

test('publicSignaling multi-wsUrls + subpath import + validation and combineSignaling cross-transport error dedupe', async ({
  browser
}) => {
  const mqttBroker = await startMqttBroker()
  const nostrRelay = await startNostrRelay()
  const wsUrl = origin.replace('http://', 'ws://') + '/ws'
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  try {
    const [pA, pB] = await Promise.all([ctxA.newPage(), ctxB.newPage()])
    await Promise.all([pA.goto(origin), pB.goto(origin)])
    await Promise.all([
      pA.addScriptTag({ content: library }),
      pB.addScriptTag({ content: library })
    ])

    // 1. Subpath `/dist/public.js` import + eager validation matrix
    const validation = await pA.evaluate(async () => {
      const pubMod = await import('/dist/public.js')
      const catches = (fn, ErrType) => {
        try {
          fn()
          return false
        } catch (err) {
          return err instanceof ErrType
        }
      }
      return {
        hasSubpathExport: typeof pubMod.publicSignaling === 'function',
        bothDisabled: catches(
          () =>
            Meshpost.publicSignaling({ mqtt: false, nostr: false, wsUrls: ['wss://a.example/ws'] }),
          RangeError
        ),
        emptyMqttArr: catches(() => Meshpost.publicSignaling({ mqtt: [] }), RangeError),
        emptyNostrArr: catches(() => Meshpost.publicSignaling({ nostr: [] }), RangeError),
        emptyWsStr: catches(() => Meshpost.publicSignaling({ wsUrls: '' }), TypeError),
        badWsScheme: catches(
          () => Meshpost.publicSignaling({ wsUrls: ['https://not-ws.example/ws'] }),
          TypeError
        ),
        tooManyWs: catches(
          () =>
            Meshpost.publicSignaling({
              wsUrls: Array.from({ length: 9 }, (_, i) => `wss://r${i}.example/ws`)
            }),
          RangeError
        ),
        badTimeout: catches(
          () => Meshpost.publicSignaling({ wsHandshakeTimeoutMs: 0 }),
          RangeError
        ),
        badLocalTabs: catches(() => Meshpost.publicSignaling({ localTabs: 'yes' }), TypeError),
        emptyWsArrOk: typeof Meshpost.publicSignaling({ wsUrls: [] }) === 'function'
      }
    })
    expect(validation).toEqual({
      hasSubpathExport: true,
      bothDisabled: true,
      emptyMqttArr: true,
      emptyNostrArr: true,
      emptyWsStr: true,
      badWsScheme: true,
      tooManyWs: true,
      badTimeout: true,
      badLocalTabs: true,
      emptyWsArrOk: true
    })

    // 2. Multi-URL wsUrls (`[deadWs, liveWs, duplicateLiveWs]`) connects isolated contexts with 0 signaling-error
    //    even while MQTT & Nostr relays are unreachable!
    const deadWs = 'ws://127.0.0.1:1/dead-ws'
    const deadMqtt = 'ws://127.0.0.1:1/dead-mqtt'
    const deadNostr = 'ws://127.0.0.1:1/dead-nostr'

    await Promise.all([
      pA.evaluate(
        ([dWs, lWs, dMqtt, dNostr]) => {
          window.errorsA = []
          window.wsCountA = 0
          const NativeWs = window.WebSocket
          class CountingWs extends NativeWs {
            constructor(url, protocols) {
              if (String(url).startsWith(lWs)) window.wsCountA++
              super(url, protocols)
            }
          }
          window.roomA = Meshpost.joinRoom('multi-ws-room', {
            password: 'multi-ws-secret',
            rtcConfig: { iceServers: [] },
            signaling: Meshpost.publicSignaling({
              wsUrls: [dWs, lWs, lWs],
              mqtt: [dMqtt],
              nostr: [dNostr],
              localTabs: false,
              wsHandshakeTimeoutMs: 1500,
              handshakeTimeoutMs: 1500,
              WebSocket: CountingWs
            })
          })
          window.roomA.onError((e) => window.errorsA.push(e.code))
        },
        [deadWs, wsUrl, deadMqtt, deadNostr]
      ),
      pB.evaluate(
        ([dWs, lWs, dMqtt, dNostr]) => {
          window.errorsB = []
          window.roomB = Meshpost.joinRoom('multi-ws-room', {
            password: 'multi-ws-secret',
            rtcConfig: { iceServers: [] },
            signaling: Meshpost.publicSignaling({
              wsUrls: [dWs, lWs],
              mqtt: [dMqtt],
              nostr: [dNostr],
              localTabs: false,
              wsHandshakeTimeoutMs: 1500,
              handshakeTimeoutMs: 1500
            })
          })
          window.roomB.onError((e) => window.errorsB.push(e.code))
        },
        [deadWs, wsUrl, deadMqtt, deadNostr]
      )
    ])

    await Promise.all([
      expect.poll(() => pA.evaluate(() => window.roomA.peers.length)).toBe(1),
      expect.poll(() => pB.evaluate(() => window.roomB.peers.length)).toBe(1)
    ])
    // Duplicate `lWs` in `[dWs, lWs, lWs]` was deduplicated to exactly 1 socket!
    expect(await pA.evaluate(() => window.wsCountA)).toBe(1)
    expect(await pA.evaluate(() => window.errorsA.includes('signaling-error'))).toBe(false)

    await Promise.all([
      pA.evaluate(() => window.roomA.leave()),
      pB.evaluate(() => window.roomB.leave())
    ])

    // 3. Cross-transport 'decrypt-failed' deduplication in combineSignaling / publicSignaling:
    //    Peer A & Peer B join across live WS + live MQTT + live Nostr simultaneously with WRONG passwords ->
    //    each peer receives at most 1 'decrypt-failed' event (not 3)!
    await Promise.all([
      pA.evaluate(
        ([lWs, mUrl, nUrl]) => {
          window.decryptErrorsA = []
          window.roomBadA = Meshpost.joinRoom('dedupe-err-room', {
            password: 'correct-password-1',
            rtcConfig: { iceServers: [] },
            signaling: Meshpost.publicSignaling({
              wsUrls: [lWs],
              mqtt: [mUrl],
              nostr: [nUrl],
              localTabs: false,
              privateTopic: false
            })
          })
          window.roomBadA.onError((e) => {
            if (e.code === 'decrypt-failed') window.decryptErrorsA.push(e)
          })
        },
        [wsUrl, mqttBroker.url, nostrRelay.url]
      ),
      pB.evaluate(
        ([lWs, mUrl, nUrl]) => {
          window.decryptErrorsB = []
          window.roomBadB = Meshpost.joinRoom('dedupe-err-room', {
            password: 'wrong-password-2',
            rtcConfig: { iceServers: [] },
            signaling: Meshpost.publicSignaling({
              wsUrls: [lWs],
              mqtt: [mUrl],
              nostr: [nUrl],
              localTabs: false,
              privateTopic: false
            })
          })
          window.roomBadB.onError((e) => {
            if (e.code === 'decrypt-failed') window.decryptErrorsB.push(e)
          })
        },
        [wsUrl, mqttBroker.url, nostrRelay.url]
      )
    ])

    await expect
      .poll(async () => {
        const [a, b] = await Promise.all([
          pA.evaluate(() => window.decryptErrorsA.length),
          pB.evaluate(() => window.decryptErrorsB.length)
        ])
        return a + b
      })
      .toBeGreaterThanOrEqual(1)
    // Wait briefly for all 3 transports to deliver the bad-password signals and confirm deduplication (<= 1 per peer)!
    await new Promise((r) => setTimeout(r, 350))
    expect(await pA.evaluate(() => window.decryptErrorsA.length)).toBeLessThanOrEqual(1)
    expect(await pB.evaluate(() => window.decryptErrorsB.length)).toBeLessThanOrEqual(1)

    await Promise.all([
      pA.evaluate(() => window.roomBadA.leave()),
      pB.evaluate(() => window.roomBadB.leave())
    ])

    // 4. When ALL transports in publicSignaling fail, aggregate status becomes 'offline' and emits exactly 1 'signaling-error'
    const allDeadResult = await pA.evaluate(
      async ([dWs, dMqtt, dNostr]) => {
        const errors = []
        const states = []
        const r = Meshpost.joinRoom('all-dead-room', {
          rtcConfig: { iceServers: [] },
          signaling: Meshpost.publicSignaling({
            wsUrls: [dWs],
            mqtt: [dMqtt],
            nostr: [dNostr],
            localTabs: false,
            wsHandshakeTimeoutMs: 500,
            handshakeTimeoutMs: 500
          })
        })
        r.onSignalingChange((s) => states.push(s))
        r.onError((e) => errors.push(e.code))
        await new Promise((res) => setTimeout(res, 650))
        const finalState = r.signalingState
        r.leave()
        return { finalState, states, errors }
      },
      [deadWs, deadMqtt, deadNostr]
    )
    expect(allDeadResult.finalState).toBe('offline')
    expect(allDeadResult.errors).toEqual(['signaling-error'])

    await Promise.all([pA.close(), pB.close()])
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), mqttBroker.close(), nostrRelay.close()])
  }
})

test('v0.4.2 Step 1: voice switchDevice clears error, preserves ideal vs exact constraints, and exposes peerVolumes in VoiceSnapshot', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const res = await page.evaluate(async () => {
    const calls = []
    let failNext = false
    const makeStream = (devId) => {
      const ctx = new AudioContext()
      const dest = ctx.createMediaStreamDestination()
      const track = dest.stream.getAudioTracks()[0]
      track.getSettings = () => ({ deviceId: devId })
      return { stream: dest.stream, ctx }
    }
    const createdCtxs = []
    const origGum = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices)
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        async getUserMedia(constraints) {
          calls.push(structuredClone(constraints))
          if (failNext) {
            failNext = false
            const err = new DOMException('Device not found', 'OverconstrainedError')
            throw err
          }
          const dev = constraints?.audio?.deviceId
          const resolvedId =
            typeof dev === 'string'
              ? dev
              : typeof dev?.exact === 'string'
                ? dev.exact
                : typeof dev?.ideal === 'string'
                  ? dev.ideal
                  : 'sys-default-1'
          const built = makeStream(resolvedId)
          createdCtxs.push(built.ctx)
          return built.stream
        }
      }
    })

    try {
      const room = Meshpost.joinRoom('voice-step1', {
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.tabSignaling()
      })

      // 1. audioConstraints.deviceId.ideal must NOT be forced to exact
      const vIdeal = Meshpost.createVoice(room, {
        audioConstraints: { deviceId: { ideal: 'usb-ideal' } }
      })
      const idealSnapshots = []
      vIdeal.onChange((s) => idealSnapshots.push(s))

      await vIdeal.startMic()
      vIdeal.stopMic()

      // 2. Peer volumes reflected immutably & sparsely in VoiceSnapshot and voice.peerVolumes
      // onChange is delivered asynchronously (coalesced after the change commits).
      const settleOnChange = () => new Promise((r) => setTimeout(r, 0))
      vIdeal.setPeerVolume('peer-a', 0.4)
      await settleOnChange()
      const snapAfterVol = idealSnapshots[idealSnapshots.length - 1]
      const volFrozen = Object.isFrozen(snapAfterVol.peerVolumes)
      const volVal = snapAfterVol.peerVolumes['peer-a']
      const getterVal = vIdeal.peerVolumes['peer-a']
      vIdeal.setPeerVolume('peer-a', 1)
      await settleOnChange()
      const snapAfterReset = idealSnapshots[idealSnapshots.length - 1]

      // 3. switchDevice() from 'error' resets micStatus -> 'off' and micError -> null
      failNext = true
      await vIdeal.switchDevice('broken-mic')
      const errStatus = await vIdeal.startMic()
      const errCodeBefore = vIdeal.micError?.code ?? null
      const statusAfterSwitch = await vIdeal.switchDevice(null)
      const errAfterSwitch = vIdeal.micError
      const devAfterSwitch = vIdeal.deviceId

      // 4. Acquiring system default -> stopMic -> startMic must never escalate to { exact }
      await vIdeal.startMic()
      vIdeal.stopMic()
      await vIdeal.startMic()

      // 5. Explicit live switchDevice('usb-2') uses { exact: 'usb-2' }, then switchDevice(null) drops exact
      await vIdeal.switchDevice('usb-2')
      await vIdeal.switchDevice(null)
      vIdeal.stopMic()
      await vIdeal.startMic()

      vIdeal.close()
      room.leave()

      return {
        calls: calls.map((c) => c.audio?.deviceId ?? null),
        volFrozen,
        volVal,
        getterVal,
        resetKeys: Object.keys(snapAfterReset.peerVolumes),
        errStatus,
        errCodeBefore,
        statusAfterSwitch,
        errAfterSwitch,
        devAfterSwitch
      }
    } finally {
      for (const c of createdCtxs) await c.close().catch(() => {})
      if (origGum) navigator.mediaDevices.getUserMedia = origGum
    }
  })

  expect(res.calls).toEqual([
    { ideal: 'usb-ideal' }, // 1. initial ideal preserved
    { exact: 'broken-mic' }, // 3. explicit switchDevice before failed startMic
    null, // 4a. system default after switchDevice(null)
    null, // 4b. stopMic -> startMic keeps requesting the system default (never exact!)
    { exact: 'usb-2' }, // 5a. explicit live switchDevice('usb-2') uses exact
    null, // 5b. live switchDevice(null) uses system default
    null // 5c. subsequent stopMic -> startMic stays system default (never exact!)
  ])
  expect(res.volFrozen).toBe(true)
  expect(res.volVal).toBe(0.4)
  expect(res.getterVal).toBe(0.4)
  expect(res.resetKeys).toEqual([])
  expect(res.errStatus).toBe('error')
  expect(res.errCodeBefore).toBe('not-found')
  expect(res.statusAfterSwitch).toBe('off')
  expect(res.errAfterSwitch).toBeNull()
  expect(res.devAfterSwitch).toBeNull()
})

test('v0.4.2 Step 2: PeerState onChange passes reason (set/clear/leave) and onRoomClose falls back cleanly on duck-typed mock Rooms', async ({
  context
}) => {
  const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin), pB.goto(origin)])
  await Promise.all([pA.addScriptTag({ content: library }), pB.addScriptTag({ content: library })])

  // 1. Live WebRTC E2E: set -> clear -> set -> leave emit exact reasons 'set' | 'clear' | 'set' | 'leave'
  await Promise.all([
    pA.evaluate(() => {
      window.roomA = Meshpost.joinRoom('state-reason-room', {
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.tabSignaling()
      })
      window.stateA = Meshpost.createPeerState(window.roomA, 'pilot', {
        initial: { callsign: 'Alpha' }
      })
      window.eventsA = []
      window.stateA.onChange((peerId, next, prev, reason) => {
        window.eventsA.push({ next, prev, reason })
      })
    }),
    pB.evaluate(() => {
      window.roomB = Meshpost.joinRoom('state-reason-room', {
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.tabSignaling()
      })
      window.stateB = Meshpost.createPeerState(window.roomB, 'pilot', {
        initial: { callsign: 'Bravo' }
      })
    })
  ])

  await expect.poll(() => pA.evaluate(() => window.eventsA.length)).toBe(1)
  await pB.evaluate(() => window.stateB.clear())
  await expect.poll(() => pA.evaluate(() => window.eventsA.length)).toBe(2)
  await pB.evaluate(() => window.stateB.set({ callsign: 'Bravo-2' }))
  await expect.poll(() => pA.evaluate(() => window.eventsA.length)).toBe(3)
  await pB.evaluate(() => window.roomB.leave())
  await expect.poll(() => pA.evaluate(() => window.eventsA.length)).toBe(4)

  const eventsA = await pA.evaluate(() => window.eventsA)
  expect(eventsA).toEqual([
    { next: { callsign: 'Bravo' }, prev: undefined, reason: 'set' },
    { next: undefined, prev: { callsign: 'Bravo' }, reason: 'clear' },
    { next: { callsign: 'Bravo-2' }, prev: undefined, reason: 'set' },
    { next: undefined, prev: { callsign: 'Bravo-2' }, reason: 'leave' }
  ])
  await pA.evaluate(() => window.roomA.leave())

  // 2. Duck-typed mock Room (not created by joinRoom): createPeerState & createRpc shut down cleanly via onSignalingChange('closed')
  const mockRes = await pA.evaluate(async () => {
    const sigListeners = new Set()
    let signalingState = 'online'
    const mockRoom = {
      id: '00000000-0000-4000-8000-000000000001',
      userId: null,
      peers: ['00000000-0000-4000-8000-000000000002'],
      get signalingState() {
        return signalingState
      },
      send: () => new Map([['00000000-0000-4000-8000-000000000002', 'accepted']]),
      onPacket: () => () => {},
      onDrain: () => () => {},
      onPeerJoin: () => () => {},
      onPeerLeave: () => () => {},
      onSignalingChange(fn) {
        sigListeners.add(fn)
        return () => sigListeners.delete(fn)
      },
      onError: () => () => {},
      leave() {
        signalingState = 'closed'
        for (const fn of [...sigListeners]) fn('closed')
        // Deliberately emit 'closed' twice to confirm idempotency
        for (const fn of [...sigListeners]) fn('closed')
      }
    }

    const st = Meshpost.createPeerState(mockRoom, 'mock-st')
    const rpc = Meshpost.createRpc(mockRoom, 'mock-rpc')
    const pendingCall = rpc.call('00000000-0000-4000-8000-000000000002', { hi: 1 })
    mockRoom.leave()

    let rpcErrCode = null
    try {
      await pendingCall
    } catch (err) {
      rpcErrCode = err?.code ?? null
    }
    let stateClosedThrows = false
    try {
      st.set({ x: 1 })
    } catch {
      stateClosedThrows = true
    }
    return { rpcErrCode, stateClosedThrows, remainingListeners: sigListeners.size }
  })

  expect(mockRes).toEqual({
    rpcErrCode: 'closed',
    stateClosedThrows: true,
    remainingListeners: 0
  })

  await Promise.all([pA.close(), pB.close()])
})

test('v0.4.2 Step 3: AbortSignal fan-out attaches exactly 1 native listener across 20+ subscriptions and keeps listeners private', async ({
  context
}) => {
  // 1. `@dimchansky/meshpost/listeners` is private (ERR_PACKAGE_PATH_NOT_EXPORTED)
  let listenersBlocked = false
  try {
    await import('@dimchansky/meshpost/listeners')
  } catch (err) {
    listenersBlocked = err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  }
  expect(listenersBlocked).toBe(true)

  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const res = await page.evaluate(async () => {
    const ctrl = new AbortController()
    let addCount = 0
    let removeCount = 0
    const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal)
    const origRemove = ctrl.signal.removeEventListener.bind(ctrl.signal)
    ctrl.signal.addEventListener = (type, fn, opts) => {
      if (type === 'abort') addCount++
      return origAdd(type, fn, opts)
    }
    ctrl.signal.removeEventListener = (type, fn, opts) => {
      if (type === 'abort') removeCount++
      return origRemove(type, fn, opts)
    }

    const listen = { signal: ctrl.signal }
    const makeRoom = (name) =>
      Meshpost.joinRoom(name, {
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.tabSignaling()
      })

    // Phase A: 20+ subscriptions across all primitives share 1 AbortSignal -> addCount === 1
    const r1 = makeRoom('abort-hub-1')
    const ch1 = Meshpost.createChannel(r1, 'ch', { delivery: 'reliable' })
    const st1 = Meshpost.createPeerState(r1, 'st')
    const blob1 = Meshpost.createBlobChannel(r1, 'bl')
    const voice1 = Meshpost.createVoice(r1)
    const rpc1 = Meshpost.createRpc(r1, 'rpc')

    r1.onPacket(() => {}, listen)
    r1.onDrain(() => {}, listen)
    r1.onPeerJoin(() => {}, listen)
    r1.onPeerLeave(() => {}, listen)
    r1.onSignalingChange(() => {}, listen)
    r1.onError(() => {}, listen)
    r1.onPeerStream(() => {}, listen)
    r1.onPeerStreamEnd(() => {}, listen)
    for (let i = 0; i < 6; i++) ch1.onPacket(() => {}, listen)
    for (let i = 0; i < 3; i++) st1.onChange(() => {}, listen)
    blob1.onBlob(() => {}, listen)
    blob1.onProgress(() => {}, listen)
    voice1.onChange(() => {}, listen)
    rpc1.handle(() => ({ ok: true }), listen)

    const addAfter21Subs = addCount
    const removeBeforeLeave = removeCount

    // Leaving r1 cleans up every listener and detaches the single native 'abort' listener (without aborting ctrl!)
    r1.leave()
    const removeAfterLeave = removeCount

    // Phase B: Re-subscribing to the same still-live AbortSignal works cleanly, and ctrl.abort() cleans up everything
    const r2 = makeRoom('abort-hub-2')
    const rpc2 = Meshpost.createRpc(r2, 'rpc2')
    const st2 = Meshpost.createPeerState(r2, 'st2')
    let offSibling = null
    r2.onPacket(() => {}, listen)
    offSibling = r2.onPeerJoin(() => {}, listen)
    // Register a custom abort listener via state + rpc handler, then abort
    st2.onChange(() => {}, listen)
    rpc2.handle(() => ({ ok: 2 }), listen)
    const addAfterResub = addCount
    offSibling() // manual unsubscribe of one sibling before abort
    ctrl.abort()
    r2.leave()

    return {
      addAfter21Subs,
      removeBeforeLeave,
      removeAfterLeave,
      addAfterResub,
      finalRemoveCount: removeCount
    }
  })

  expect(res.addAfter21Subs).toBe(1)
  expect(res.removeBeforeLeave).toBe(0)
  expect(res.removeAfterLeave).toBe(1)
  expect(res.addAfterResub).toBe(2)

  await page.close()
})

test('v0.5.0 Step 4: VoiceOptions.deviceId + fallbackToDefaultOnNotFound, listAudioInputs/onAudioInputsChange, and Playground persistent mic selector', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  // 1. Unit/integration checks on VoiceOptions.deviceId, fallbackToDefaultOnNotFound, listAudioInputs & onAudioInputsChange
  const libRes = await page.evaluate(async () => {
    const gumCalls = []
    const deviceChangeListeners = new Set()
    let devicesList = [
      { kind: 'audiooutput', deviceId: 'spk-1', label: 'Speaker', groupId: 'g0' },
      { kind: 'audioinput', deviceId: '', label: '', groupId: '' },
      { kind: 'audioinput', deviceId: 'usb-1', label: '  USB Mic  ', groupId: 'g1' },
      { kind: 'audioinput', deviceId: 'usb-1', label: 'Duplicate USB', groupId: 'g1' },
      { kind: 'audioinput', deviceId: 'usb-2', label: 'Headset', groupId: 'g2' }
    ]
    const createdCtxs = []
    const makeStream = (devId) => {
      const ctx = new AudioContext()
      createdCtxs.push(ctx)
      const dest = ctx.createMediaStreamDestination()
      const track = dest.stream.getAudioTracks()[0]
      track.getSettings = () => ({ deviceId: devId })
      return dest.stream
    }
    const brokenIds = new Set(['unplugged-usb', 'broken-live'])

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => [...devicesList],
        addEventListener: (t, fn) => {
          if (t === 'devicechange') deviceChangeListeners.add(fn)
        },
        removeEventListener: (t, fn) => {
          if (t === 'devicechange') deviceChangeListeners.delete(fn)
        },
        async getUserMedia(constraints) {
          gumCalls.push(structuredClone(constraints))
          const dev = constraints?.audio?.deviceId
          const exactId = dev && typeof dev === 'object' ? dev.exact : null
          if (exactId && brokenIds.has(exactId)) {
            throw new DOMException('Requested device not found', 'OverconstrainedError')
          }
          return makeStream(exactId ?? 'sys-default')
        }
      }
    })

    try {
      const listed = await Meshpost.listAudioInputs()
      const changeEvents = []
      const abort = new AbortController()
      Meshpost.onAudioInputsChange((devs) => changeEvents.push(devs.map((d) => d.deviceId)), {
        signal: abort.signal
      })
      devicesList = [{ kind: 'audioinput', deviceId: 'usb-3', label: 'New Mic', groupId: 'g3' }]
      for (const fn of [...deviceChangeListeners]) fn()
      await new Promise((r) => setTimeout(r, 30))
      const listenersBeforeAbort = deviceChangeListeners.size
      abort.abort()
      const listenersAfterAbort = deviceChangeListeners.size

      const room = Meshpost.joinRoom('voice-step4', {
        rtcConfig: { iceServers: [] },
        signaling: Meshpost.tabSignaling()
      })
      const v = Meshpost.createVoice(room, {
        deviceId: 'unplugged-usb',
        fallbackToDefaultOnNotFound: true
      })
      const statuses = []
      v.onChange((s) => statuses.push(s.micStatus))

      // Initial toggleMic fails on 'unplugged-usb' -> falls back silently without emitting 'error'!
      const status1 = await v.toggleMic()
      const devAfterFallback = v.deviceId
      const hadErrorFlash = statuses.includes('error')

      // Explicit live switchDevice('broken-live') must NOT auto-fallback; preserves live mic + sets micError
      const statusAfterBrokenLive = await v.switchDevice('broken-live')
      const liveErrCode = v.micError?.code ?? null
      const devAfterBrokenLive = v.deviceId

      v.close()
      room.leave()

      return {
        listed: listed.map((d) => ({ deviceId: d.deviceId, label: d.label })),
        changeEvents,
        listenersBeforeAbort,
        listenersAfterAbort,
        status1,
        devAfterFallback,
        hadErrorFlash,
        statusAfterBrokenLive,
        liveErrCode,
        devAfterBrokenLive,
        gumCalls: gumCalls.map((c) => c.audio?.deviceId ?? null)
      }
    } finally {
      for (const c of createdCtxs) await c.close().catch(() => {})
    }
  })

  expect(libRes.listed).toEqual([
    { deviceId: 'usb-1', label: 'USB Mic' },
    { deviceId: 'usb-2', label: 'Headset' }
  ])
  expect(libRes.changeEvents).toEqual([['usb-3']])
  expect(libRes.listenersBeforeAbort).toBe(1)
  expect(libRes.listenersAfterAbort).toBe(0)
  expect(libRes.status1).toBe('live')
  expect(libRes.devAfterFallback).toBe('sys-default')
  expect(libRes.hadErrorFlash).toBe(false)
  expect(libRes.statusAfterBrokenLive).toBe('live')
  expect(libRes.liveErrCode).toBe('not-found')
  expect(libRes.devAfterBrokenLive).toBe('sys-default')
  expect(libRes.gumCalls).toEqual([{ exact: 'unplugged-usb' }, null, { exact: 'broken-live' }])
  await page.close()

  // 2. Playground E2E: #micSelect visible BEFORE Mic: ON, persists choice, and auto-falls back if saved mic is unplugged
  const pg = await context.newPage()
  await pg.addInitScript(() => {
    const makeStream = (devId) => {
      const ctx = new AudioContext()
      const dest = ctx.createMediaStreamDestination()
      const track = dest.stream.getAudioTracks()[0]
      track.getSettings = () => ({ deviceId: devId })
      return dest.stream
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        addEventListener() {},
        removeEventListener() {},
        enumerateDevices: async () => [
          {
            kind: 'audioinput',
            deviceId: 'default',
            label: 'Default - Built-in Mic',
            groupId: 'g0'
          },
          { kind: 'audioinput', deviceId: 'builtin-mic', label: 'Built-in Mic', groupId: 'g0' }
        ],
        async getUserMedia(c) {
          const exact = c?.audio?.deviceId?.exact
          if (exact === 'gone-usb-mic') {
            throw new DOMException('Gone', 'OverconstrainedError')
          }
          return makeStream(exact ?? 'builtin-mic')
        }
      }
    })
    localStorage.setItem('meshpost-mic-device', 'gone-usb-mic')
  })
  await pg.goto(`${origin}/#room=pg-mic-fallback&pass=secret123`)
  await pg.locator('#joinBtn').click()
  // Visible BEFORE Mic: ON with System default + Built-in Mic (raw 'default' filtered out -> 2 options)
  await expect(pg.locator('#micSelect')).toBeVisible()
  await expect(pg.locator('#micSelect option')).toHaveCount(2)
  await pg.locator('#voiceToggle').click()
  await expect(pg.locator('#voiceToggle')).toHaveText('Mic: ON')
  await expect(pg.locator('#messages')).toContainText('Saved microphone unavailable; using default')
  expect(await pg.evaluate(() => localStorage.getItem('meshpost-mic-device'))).toBeNull()
  await pg.locator('#leave').click()
  await pg.close()
})

test('v0.5.0 Step 5: createIdentityStore persistence, self-healing, race safety, fallback, and Playground migration', async ({
  context
}) => {
  // 1. Library unit/browser verification for createIdentityStore
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const storeRes = await page.evaluate(async () => {
    const makeMemoryStorage = () => {
      const map = new Map()
      let sets = 0
      let removes = 0
      return {
        map,
        get sets() {
          return sets
        },
        get removes() {
          return removes
        },
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => {
          sets++
          map.set(k, String(v))
        },
        removeItem: (k) => {
          removes++
          map.delete(k)
        }
      }
    }

    // 1a. Validation
    const validation = {
      badOpts: false,
      emptyKey: false,
      longKey: false,
      badStorage: false
    }
    try {
      Meshpost.createIdentityStore(null)
    } catch (e) {
      validation.badOpts = e instanceof TypeError
    }
    try {
      Meshpost.createIdentityStore({ key: '' })
    } catch (e) {
      validation.emptyKey = e instanceof TypeError
    }
    try {
      Meshpost.createIdentityStore({ key: 'k'.repeat(257) })
    } catch (e) {
      validation.longKey = e instanceof TypeError
    }
    try {
      Meshpost.createIdentityStore({ key: 'id', storage: { getItem: () => null } })
    } catch (e) {
      validation.badStorage = e instanceof TypeError
    }

    // 1b. Persistence across separate store instances + concurrent load() coalescing
    const mem = makeMemoryStorage()
    const s1 = Meshpost.createIdentityStore({ key: 'app-id', storage: mem })
    const [a1, a2] = await Promise.all([s1.load(), s1.load()])
    const s2 = Meshpost.createIdentityStore({ key: 'app-id', storage: mem })
    const a3 = await s2.load()
    const coalescedSameRef = a1 === a2
    const persistedSameUserId = a1.userId === a3.userId && a1.publicKey === a3.publicKey
    const storedBeforeCorrupt = mem.getItem('app-id')

    // 1c. Self-healing on corrupt JSON, oversized (>1024 chars), and forged keypair (mismatched d)
    mem.setItem('app-id', '{not-json')
    const sCorrupt = Meshpost.createIdentityStore({ key: 'app-id', storage: mem })
    const healedJson = await sCorrupt.load()

    mem.setItem('app-id', 'x'.repeat(1025))
    const sOversized = Meshpost.createIdentityStore({ key: 'app-id', storage: mem })
    const healedOversized = await sOversized.load()

    const validObj = JSON.parse(storedBeforeCorrupt)
    const otherId = await Meshpost.createIdentity()
    const otherObj = await Meshpost.exportIdentity(otherId)
    mem.setItem('app-id', JSON.stringify({ ...validObj, d: otherObj.d }))
    const sForged = Meshpost.createIdentityStore({ key: 'app-id', storage: mem })
    const healedForged = await sForged.load()

    // 1d. load() vs rotate() race safety + rotate() vs rotate() race safety
    const raceMem = makeMemoryStorage()
    raceMem.setItem('race-id', storedBeforeCorrupt)
    const sRace = Meshpost.createIdentityStore({ key: 'race-id', storage: raceMem })
    const pLoad = sRace.load()
    const pRot1 = sRace.rotate()
    const pRot2 = sRace.rotate()
    const [rLoad, rRot1, rRot2] = await Promise.all([pLoad, pRot1, pRot2])
    const sRaceVerify = Meshpost.createIdentityStore({ key: 'race-id', storage: raceMem })
    const persistedAfterRace = await sRaceVerify.load()
    const raceAllMatchLatest =
      rLoad.userId === rRot2.userId &&
      rRot1.userId === rRot2.userId &&
      persistedAfterRace.userId === rRot2.userId &&
      rRot2.userId !== a1.userId

    // 1e. clear() removes storage, resets cache, and is not resurrected by an in-flight load()
    const clearMem = makeMemoryStorage()
    clearMem.setItem('clear-id', storedBeforeCorrupt)
    const sClear = Meshpost.createIdentityStore({ key: 'clear-id', storage: clearMem })
    const inflightBeforeClear = sClear.load()
    sClear.clear()
    await inflightBeforeClear
    const emptyAfterClear = clearMem.getItem('clear-id') === null
    const freshAfterClear = await sClear.load()
    const regeneratedAfterClear =
      freshAfterClear.userId !== a1.userId && clearMem.getItem('clear-id') !== null

    // 1f. Throwing SecurityError storage degrades cleanly to in-memory caching
    const throwingStorage = {
      getItem() {
        throw new DOMException('Blocked', 'SecurityError')
      },
      setItem() {
        throw new DOMException('Blocked', 'SecurityError')
      },
      removeItem() {
        throw new DOMException('Blocked', 'SecurityError')
      }
    }
    const sThrow = Meshpost.createIdentityStore({ key: 'blocked-id', storage: throwingStorage })
    const t1 = await sThrow.load()
    const t2 = await sThrow.load()
    const t3 = await sThrow.rotate()
    sThrow.clear()
    const throwingOk = t1 === t2 && t3.userId !== t1.userId

    // 1g. storage: null ephemeral mode does not touch localStorage
    localStorage.removeItem('ephemeral-id')
    const sEph = Meshpost.createIdentityStore({ key: 'ephemeral-id', storage: null })
    const e1 = await sEph.load()
    const e2 = await sEph.load()
    const ephemeralOk = e1 === e2 && localStorage.getItem('ephemeral-id') === null

    // 1h. Missing crypto.subtle rejects WITHOUT deleting an existing valid stored identity
    const safeMem = makeMemoryStorage()
    safeMem.setItem('safe-id', storedBeforeCorrupt)
    const sNoSubtle = Meshpost.createIdentityStore({ key: 'safe-id', storage: safeMem })
    const origCrypto = globalThis.crypto
    let subtleRejected = false
    try {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: { getRandomValues: origCrypto.getRandomValues.bind(origCrypto) }
      })
      try {
        await sNoSubtle.load()
      } catch (err) {
        subtleRejected = err instanceof Error && err.message.includes('crypto.subtle')
      }
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: origCrypto
      })
    }
    const storedPreservedWithoutSubtle = safeMem.getItem('safe-id') === storedBeforeCorrupt

    return {
      validation,
      coalescedSameRef,
      persistedSameUserId,
      healedAllDistinct:
        healedJson.userId !== a1.userId &&
        healedOversized.userId !== healedJson.userId &&
        healedForged.userId !== a1.userId,
      raceAllMatchLatest,
      emptyAfterClear,
      regeneratedAfterClear,
      throwingOk,
      ephemeralOk,
      subtleRejected,
      storedPreservedWithoutSubtle
    }
  })

  expect(storeRes).toEqual({
    validation: {
      badOpts: true,
      emptyKey: true,
      longKey: true,
      badStorage: true
    },
    coalescedSameRef: true,
    persistedSameUserId: true,
    healedAllDistinct: true,
    raceAllMatchLatest: true,
    emptyAfterClear: true,
    regeneratedAfterClear: true,
    throwingOk: true,
    ephemeralOk: true,
    subtleRejected: true,
    storedPreservedWithoutSubtle: true
  })
  await page.close()

  // 2. Playground E2E: #regenIdentity rotates identity via createIdentityStore and persists across reload
  const pgCtx = await context.browser().newContext()
  try {
    const pg = await pgCtx.newPage()
    await pg.goto(origin)
    await pg.locator('#advancedSummary').click()
    await expect(pg.locator('#identityPreview')).toContainText('✓ ID ')
    const idBefore = (await pg.locator('#identityPreview').textContent()).trim()

    // Two-step Reset ID confirmation protects against accidental rotation
    await pg.locator('#regenIdentity').click()
    await expect(pg.locator('#regenIdentity')).toHaveText('Confirm reset ID')
    await expect(pg.locator('#cancelRegenIdentity')).toBeVisible()
    await pg.locator('#cancelRegenIdentity').click()
    await expect(pg.locator('#regenIdentity')).toHaveText('Reset ID')
    await expect(pg.locator('#identityPreview')).toHaveText(idBefore)

    await pg.locator('#regenIdentity').click()
    await pg.locator('#regenIdentity').click()
    await expect
      .poll(async () => (await pg.locator('#identityPreview').textContent()).trim())
      .not.toBe(idBefore)
    const idAfter = (await pg.locator('#identityPreview').textContent()).trim()
    expect(idAfter).toContain('✓ ID ')

    await pg.reload()
    await pg.locator('#advancedSummary').click()
    await expect(pg.locator('#identityPreview')).toHaveText(idAfter)
  } finally {
    await pgCtx.close()
  }
})

test('v0.5.0 Step 6: publicSignaling onTransportChange, wsSignaling timeout/close reasons, and Playground transport badge', async ({
  context
}) => {
  const [mqttBroker, nostrRelay] = await Promise.all([startMqttBroker(), startNostrRelay()])
  try {
    const wsUrl = origin.replace(/^http/, 'ws') + '/ws'

    // 1. Validation, frozen events across ws/mqtt/nostr/tabs, callback throw isolation, Trickle/canReach, and clean close
    const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
    await Promise.all([pA.goto(origin), pB.goto(origin)])
    await Promise.all([
      pA.addScriptTag({ content: library }),
      pB.addScriptTag({ content: library })
    ])

    const initCheck = await pA.evaluate(
      ([wsRelayUrl, mqttUrl, nostrUrl]) => {
        let badCbType = false
        try {
          Meshpost.publicSignaling({ onTransportChange: 'not-a-fn' })
        } catch (e) {
          badCbType = e instanceof TypeError
        }

        window.__transportEvents = []
        window.__allFrozen = true
        window.__errors = []
        let threwOnce = false

        const signaling = Meshpost.publicSignaling({
          wsUrls: [wsRelayUrl],
          mqtt: [mqttUrl],
          nostr: [nostrUrl],
          localTabs: true,
          onTransportChange(ev) {
            if (!Object.isFrozen(ev)) window.__allFrozen = false
            window.__transportEvents.push({ ...ev })
            if (!threwOnce) {
              threwOnce = true
              throw new Error('Intentional diagnostic callback error')
            }
          }
        })

        // Suppress expected reportError console noise from the intentional throw test
        window.addEventListener(
          'error',
          (e) => {
            if (e.message?.includes('Intentional diagnostic callback error')) e.preventDefault()
          },
          { once: true }
        )

        window.room = Meshpost.joinRoom('step6-transport-diag', {
          rtcConfig: { iceServers: [] },
          signaling
        })
        window.room.onError((err) => window.__errors.push(err))
        return { badCbType }
      },
      [wsUrl, mqttBroker.url, nostrRelay.url]
    )
    expect(initCheck.badCbType).toBe(true)

    await pB.evaluate(
      ([wsRelayUrl, mqttUrl, nostrUrl]) => {
        window.room = Meshpost.joinRoom('step6-transport-diag', {
          rtcConfig: { iceServers: [] },
          signaling: Meshpost.publicSignaling({
            wsUrls: [wsRelayUrl],
            mqtt: [mqttUrl],
            nostr: [nostrUrl],
            localTabs: true
          })
        })
      },
      [wsUrl, mqttBroker.url, nostrRelay.url]
    )

    // Wait for all 4 transports ('ws', 'mqtt', 'nostr', 'tabs') to reach 'online' AND P2P peers to connect
    await Promise.all([
      expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(1),
      expect
        .poll(() =>
          pA.evaluate(() => {
            const online = new Set(
              window.__transportEvents.filter((e) => e.state === 'online').map((e) => e.transport)
            )
            return ['ws', 'mqtt', 'nostr', 'tabs'].every((k) => online.has(k))
          })
        )
        .toBe(true)
    ])

    const onlineWsEvent = await pA.evaluate(() =>
      window.__transportEvents.find((e) => e.transport === 'ws' && e.state === 'online')
    )
    expect(onlineWsEvent.url).toBe(wsUrl)
    expect(await pA.evaluate(() => window.__allFrozen)).toBe(true)

    // Leave room -> each transport emits 'closed' exactly once
    await Promise.all([
      pA.evaluate(() => window.room.leave()),
      pB.evaluate(() => window.room.leave())
    ])

    const closedSummary = await pA.evaluate(() => {
      const closedCounts = {}
      for (const ev of window.__transportEvents) {
        if (ev.state === 'closed') {
          closedCounts[ev.transport] = (closedCounts[ev.transport] ?? 0) + 1
        }
      }
      return { closedCounts, errors: window.__errors }
    })
    expect(closedSummary.closedCounts).toEqual({ ws: 1, mqtt: 1, nostr: 1, tabs: 1 })
    expect(closedSummary.errors).toEqual([])

    // 2. wsSignaling handshake timeout reason + non-1006 close code (1008) via optionalWsSignaling -> onTransportChange
    //    AND BroadcastChannel unavailable omits 'tabs' events cleanly!
    const diagReasons = await pA.evaluate(
      async ([mqttUrl]) => {
        const events = []
        const roomErrors = []
        const OrigBC = globalThis.BroadcastChannel
        const OrigWS = globalThis.WebSocket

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
              setTimeout(() => {
                this.readyState = 3
                this.onclose?.({ code: 1008, reason: 'untrusted-server-text' })
              }, 15)
              this.close = () => {}
              return
            }
            return protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url)
          }
        }

        delete globalThis.BroadcastChannel
        try {
          const room = Meshpost.joinRoom('step6-reasons', {
            rtcConfig: { iceServers: [] },
            signaling: Meshpost.publicSignaling({
              wsUrls: ['wss://hang.invalid/ws', 'wss://reject1008.invalid/ws'],
              wsHandshakeTimeoutMs: 80,
              mqtt: [mqttUrl],
              nostr: false,
              localTabs: true,
              WebSocket: MockWS,
              onTransportChange(ev) {
                events.push({ ...ev })
              }
            })
          })
          room.onError((e) => roomErrors.push(e))

          await new Promise((resolve) => {
            const check = () => {
              const closedWs = events.filter((e) => e.transport === 'ws' && e.state === 'closed')
              const mqttOnline = events.some((e) => e.transport === 'mqtt' && e.state === 'online')
              if (closedWs.length === 2 && mqttOnline) resolve()
              else setTimeout(check, 20)
            }
            check()
          })
          room.leave()
        } finally {
          globalThis.BroadcastChannel = OrigBC
        }

        return {
          hasTabsEvent: events.some((e) => e.transport === 'tabs'),
          hangClosed: events.find((e) => e.url === 'wss://hang.invalid/ws' && e.state === 'closed'),
          rejectClosed: events.find(
            (e) => e.url === 'wss://reject1008.invalid/ws' && e.state === 'closed'
          ),
          roomErrors
        }
      },
      [mqttBroker.url]
    )

    expect(diagReasons.hasTabsEvent).toBe(false)
    expect(diagReasons.hangClosed.reason).toBe('WebSocket signaling handshake timed out')
    expect(diagReasons.rejectClosed.reason).toBe('WebSocket signaling connection failed (1008)')
    expect(diagReasons.rejectClosed.reason).not.toContain('untrusted-server-text')
    expect(diagReasons.roomErrors).toEqual([])
    await Promise.all([pA.close(), pB.close()])

    // 3. Playground E2E: #transportBadge live display, sanitized URL tooltip, leave reset, and hidden in manual mode
    const pg = await context.newPage()
    await pg.goto(`${origin}/#room=pg-transport-badge&pass=secret123`)
    await pg.locator('#joinBtn').click()
    await expect(pg.locator('#transportBadge')).toBeVisible()
    await expect(pg.locator('#transportBadge')).toHaveText('WS · Tabs')
    const badgeTitle = await pg.locator('#transportBadge').getAttribute('title')
    expect(badgeTitle).toContain('WS (')
    expect(badgeTitle).toContain('Tabs: online')

    await pg.locator('#leave').click()
    await expect(pg.locator('#transportBadge')).toBeHidden()

    // Explicit custom wsUrl with query token must NOT leak query string in tooltip!
    await pg.locator('#advancedSummary').click()
    await pg.locator('#wsUrl').fill(`${wsUrl}?token=super-secret-query`)
    await pg.locator('#joinBtn').click()
    await expect(pg.locator('#transportBadge')).toBeVisible()
    await expect(pg.locator('#transportBadge')).toHaveText('WS · Tabs')
    const sanitizedTitle = await pg.locator('#transportBadge').getAttribute('title')
    expect(sanitizedTitle).toContain('/ws): online')
    expect(sanitizedTitle).not.toContain('super-secret-query')
    await pg.locator('#leave').click()

    // Manual offline mode keeps #transportBadge hidden
    await pg.goto(`${origin}/#room=pg-manual-badge&mode=manual`)
    await pg.locator('#joinBtn').click()
    await expect(pg.locator('#manual')).toBeVisible()
    await expect(pg.locator('#transportBadge')).toBeHidden()
    await pg.locator('#leave').click()
    await pg.close()
  } finally {
    await Promise.all([mqttBroker.close(), nostrRelay.close()])
  }
})

test('v0.6.0 A.1: observeSignaling, IdentityStore.current, onAudioInputsChange({ immediate }), and BlobChannel onRoomClose fix', async ({
  context
}) => {
  const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin), pB.goto(origin)])
  await Promise.all([pA.addScriptTag({ content: library }), pB.addScriptTag({ content: library })])

  // 1. observeSignaling + IdentityStore.current + onAudioInputsChange({ immediate })
  const unitRes = await pA.evaluate(async () => {
    // 1a. observeSignaling validation, trickle/canReach preservation, dedupe, throw isolation
    let badAdapter = false
    let badCb = false
    try {
      Meshpost.observeSignaling('nope', () => {})
    } catch (e) {
      badAdapter = e instanceof TypeError
    }
    try {
      Meshpost.observeSignaling(() => ({ send: () => false, close() {} }), null)
    } catch (e) {
      badCb = e instanceof TypeError
    }

    const states = []
    let innerClosed = false
    let triggerStatus
    const inner = (d) => {
      triggerStatus = d.status
      return {
        trickle: true,
        canReach: (id) => id === 'peer-ok',
        send: () => true,
        close() {
          innerClosed = true
        }
      }
    }
    let threw = false
    window.addEventListener(
      'error',
      (e) => {
        if (e.message?.includes('obs-throw')) e.preventDefault()
      },
      { once: true }
    )
    const observed = Meshpost.observeSignaling(inner, (state, reason) => {
      states.push([state, reason ?? null])
      if (!threw) {
        threw = true
        throw new Error('obs-throw')
      }
    })
    const sess = observed({
      appId: 'a',
      room: 'r',
      self: '00000000-0000-4000-8000-000000000001',
      roster() {},
      receive() {},
      status() {}
    })
    triggerStatus('online')
    triggerStatus('online') // deduped
    triggerStatus('offline', 'net-drop')
    const trickleOk = sess.trickle === true
    const canReachOk = sess.canReach('peer-ok') === true && sess.canReach('peer-no') === false
    sess.close()
    sess.close() // deduped

    // 1b. IdentityStore.current lifecycle
    const store = Meshpost.createIdentityStore({ key: 'a1-current', storage: null })
    const beforeLoad = store.current
    const loaded = await store.load()
    const afterLoadSame = store.current === loaded
    const rotPromise = store.rotate()
    const duringRotate = store.current
    const rotated = await rotPromise
    const afterRotateSame = store.current === rotated && rotated.userId !== loaded.userId
    store.clear()
    const afterClear = store.current

    // 1c. onAudioInputsChange({ immediate: true }) + race safety + once + no-addEventListener fallback
    let badImmediate = false
    try {
      Meshpost.onAudioInputsChange(() => {}, { immediate: 'yes' })
    } catch (e) {
      badImmediate = e instanceof TypeError
    }

    const listeners = new Set()
    let callIdx = 0
    let resolveFirst
    const firstPromise = new Promise((r) => {
      resolveFirst = r
    })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        addEventListener: (t, fn) => {
          if (t === 'devicechange') listeners.add(fn)
        },
        removeEventListener: (t, fn) => {
          if (t === 'devicechange') listeners.delete(fn)
        },
        enumerateDevices: () => {
          callIdx++
          if (callIdx === 1) return firstPromise
          return Promise.resolve([{ kind: 'audioinput', deviceId: 'mic-new', label: 'New Mic' }])
        }
      }
    })

    const received = []
    const offRace = Meshpost.onAudioInputsChange(
      (devs) => received.push(devs.map((d) => d.deviceId)),
      { immediate: true }
    )
    // Trigger hot-plug BEFORE initial slow enumerateDevices resolves -> stale initial MUST be dropped!
    for (const fn of [...listeners]) fn()
    await new Promise((r) => setTimeout(r, 20))
    resolveFirst([{ kind: 'audioinput', deviceId: 'mic-stale', label: 'Stale Mic' }])
    await new Promise((r) => setTimeout(r, 20))
    offRace()

    // once: true + immediate: true detaches listener after first emission
    const onceReceived = []
    Meshpost.onAudioInputsChange((devs) => onceReceived.push(devs.map((d) => d.deviceId)), {
      immediate: true,
      once: true
    })
    await new Promise((r) => setTimeout(r, 20))
    const listenersAfterOnce = listeners.size

    // Runtime without addEventListener still delivers immediate list
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'mic-ro', label: 'RO Mic' }]
      }
    })
    const roReceived = []
    Meshpost.onAudioInputsChange((devs) => roReceived.push(devs.map((d) => d.deviceId)), {
      immediate: true
    })
    await new Promise((r) => setTimeout(r, 20))

    // 1d. Duck-typed mock Room closes BlobChannel cleanly on signaling 'closed'
    const sigCbs = []
    const mockRoom = {
      id: 'mock-self',
      peers: [],
      signalingState: 'online',
      maxPacketBytes: 16384,
      send: () => new Map(),
      onPacket: () => () => {},
      onDrain: () => () => {},
      onPeerJoin: () => () => {},
      onPeerLeave: () => () => {},
      onSignalingChange: (cb) => {
        sigCbs.push(cb)
        return () => {}
      },
      onError: () => () => {},
      leave() {}
    }
    const mockBlob = Meshpost.createBlobChannel(mockRoom, 'mock-blob')
    for (const cb of [...sigCbs]) cb('closed')
    let mockBlobClosed = false
    try {
      await mockBlob.send(new Uint8Array([1, 2, 3]))
    } catch (e) {
      mockBlobClosed = e instanceof Error && e.message.includes('closed')
    }

    return {
      badAdapter,
      badCb,
      states,
      innerClosed,
      trickleOk,
      canReachOk,
      beforeLoad,
      afterLoadSame,
      duringRotate,
      afterRotateSame,
      afterClear,
      badImmediate,
      received,
      onceReceived,
      listenersAfterOnce,
      roReceived,
      mockBlobClosed
    }
  })

  expect(unitRes).toEqual({
    badAdapter: true,
    badCb: true,
    states: [
      ['connecting', null],
      ['online', null],
      ['offline', 'net-drop'],
      ['closed', null]
    ],
    innerClosed: true,
    trickleOk: true,
    canReachOk: true,
    beforeLoad: null,
    afterLoadSame: true,
    duringRotate: null,
    afterRotateSame: true,
    afterClear: null,
    badImmediate: true,
    received: [['mic-new']],
    onceReceived: [['mic-new']],
    listenersAfterOnce: 0,
    roReceived: [['mic-ro']],
    mockBlobClosed: true
  })

  // 2. Real WebRTC room: signaling adapter emitting 'closed' MUST NOT prematurely destroy BlobChannel!
  await pA.evaluate(() => {
    window.receivedBlobs = []
    const base = Meshpost.tabSignaling()
    window.__closeSigA = null
    const closableTabs = (d) => {
      window.__closeSigA = () => d.status('closed')
      return base(d)
    }
    window.room = Meshpost.joinRoom('blob-sig-close', {
      rtcConfig: { iceServers: [] },
      signaling: closableTabs
    })
    window.blobs = Meshpost.createBlobChannel(window.room, 'files')
    window.blobs.onBlob((from, bytes) => window.receivedBlobs.push([from, bytes.byteLength]))
  })
  await pB.evaluate(() => {
    window.receivedBlobs = []
    window.room = Meshpost.joinRoom('blob-sig-close', {
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.blobs = Meshpost.createBlobChannel(window.room, 'files')
    window.blobs.onBlob((from, bytes) => window.receivedBlobs.push([from, bytes.byteLength]))
  })

  await Promise.all([
    expect.poll(() => pA.evaluate(() => window.room.peers.length)).toBe(1),
    expect.poll(() => pB.evaluate(() => window.room.peers.length)).toBe(1)
  ])

  // Signaling adapter on pA emits 'closed' while WebRTC link stays alive -> BlobChannel MUST still send!
  const blobSendStatus = await pA.evaluate(async () => {
    window.__closeSigA()
    const payload = new Uint8Array(24 * 1024)
    payload.fill(7)
    const res = await window.blobs.send(payload)
    return [...res.values()]
  })
  expect(blobSendStatus).toEqual(['sent'])
  await expect
    .poll(() => pB.evaluate(() => window.receivedBlobs.map((x) => x[1])))
    .toEqual([24 * 1024])

  await Promise.all([
    pA.evaluate(() => window.room.leave()),
    pB.evaluate(() => window.room.leave())
  ])
  await Promise.all([pA.close(), pB.close()])
})

test('v0.6.0 examples: minimal-chat.html zero-build importmap E2E and headless-bot.mjs syntax', async ({
  context
}) => {
  // 1. Verify examples/serve.mjs serves /minimal-chat.html cleanly on GET & HEAD
  const [getRes, headRes] = await Promise.all([
    fetch(`${origin}/minimal-chat.html`),
    fetch(`${origin}/minimal-chat.html`, { method: 'HEAD' })
  ])
  expect(getRes.status).toBe(200)
  expect(getRes.headers.get('content-type')).toContain('text/html')
  expect(headRes.status).toBe(200)

  // 2. Block outbound public relays so the test exercises real minimal-chat.html strictly offline via localTabs
  await context.routeWebSocket(/wss:\/\/.*/, (ws) => {
    ws.close({ code: 1001, reason: 'offline-test' })
  })

  const room = `minimal-e2e-${Date.now()}`
  const secret = 'AbCdEfGhIjKlMnOpQrStUA'

  // 2a. Query string ?pass= must be rejected fail-closed (never silently accepted)
  const badQueryTab = await context.newPage()
  await badQueryTab.goto(`${origin}/minimal-chat.html?room=${encodeURIComponent(room)}&pass=leak`)
  await expect(badQueryTab.locator('#error')).toContainText('URL query')
  await expect(badQueryTab.locator('#chatSection')).toBeHidden()
  await badQueryTab.close()

  // 2b. Malformed, contradictory, incomplete, and whitespace invites must all fail closed
  for (const [hash, expectedText] of [
    [`room=${encodeURIComponent(room)}&secret=%20%20`, 'empty or whitespace-only'],
    [`room=${encodeURIComponent(room)}&secret=${secret}&open=1`, 'contradictory'],
    [`room=${encodeURIComponent(room)}`, 'Incomplete invite'],
    [`room=${encodeURIComponent(room)}&open=0`, 'must be "1"'],
    ['broken=1', 'missing or invalid #room']
  ]) {
    const badTab = await context.newPage()
    await badTab.goto(`${origin}/minimal-chat.html#${hash}`)
    await expect(badTab.locator('#error')).toContainText(expectedText)
    await expect(badTab.locator('#chatSection')).toBeHidden()
    await badTab.close()
  }

  // 2c. Without crypto.subtle, default Join protected room must NOT silently downgrade to an open room
  const noCryptoTab = await context.newPage()
  await noCryptoTab.addInitScript(() => {
    Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
  })
  await noCryptoTab.goto(`${origin}/minimal-chat.html`)
  await expect(noCryptoTab.locator('#secretInput')).not.toHaveValue('')
  await noCryptoTab.locator('#joinBtn').click()
  await expect(noCryptoTab.locator('#error')).toContainText('crypto.subtle')
  await expect(noCryptoTab.locator('#chatSection')).toBeHidden()
  // Explicit Join open room button succeeds consciously with accurate label
  await noCryptoTab.locator('#joinOpenBtn').click()
  await expect(noCryptoTab.locator('#chatSection')).toBeVisible()
  await expect(noCryptoTab.locator('#title')).toContainText(
    'Open room — no shared-secret authentication'
  )
  await noCryptoTab.close()

  // 2d. Protected #room=...&secret=... connects two tabs, clears URL fragment via replaceState, and isolates wrong secret
  const chatUrl = `${origin}/minimal-chat.html#room=${encodeURIComponent(room)}&secret=${secret}`
  const wrongUrl = `${origin}/minimal-chat.html#room=${encodeURIComponent(room)}&secret=WrongSecret1234567890A`
  const [tabA, tabB, tabWrong] = await Promise.all([
    context.newPage(),
    context.newPage(),
    context.newPage()
  ])
  await Promise.all([tabA.goto(chatUrl), tabB.goto(chatUrl), tabWrong.goto(wrongUrl)])

  // URL fragment must be cleared from address bar after joining
  expect(await tabA.evaluate(() => location.hash)).toBe('')
  expect(await tabB.evaluate(() => location.hash)).toBe('')

  await expect(tabA.locator('#status')).toContainText('Peers: 1')
  await expect(tabB.locator('#status')).toContainText('Peers: 1')

  await tabA.locator('#input').fill('hello from tab A')
  await tabA.locator('#form button[type="submit"]').click()
  await expect(tabB.locator('#log')).toContainText('hello from tab A')
  await expect(tabWrong.locator('#log')).not.toContainText('hello from tab A')
  await expect(tabWrong.locator('#status')).toContainText('Peers: 0')

  await tabB.locator('#input').fill('reply from tab B')
  await tabB.locator('#form button[type="submit"]').click()
  await expect(tabA.locator('#log')).toContainText('reply from tab B')

  await Promise.all([tabA.close(), tabB.close(), tabWrong.close()])
  await context.unrouteAll({ behavior: 'ignoreErrors' })

  // 3. Verify examples/headless-bot.mjs parses cleanly as Node ESM
  const botPath = fileURLToPath(new URL('../examples/headless-bot.mjs', import.meta.url))
  execFileSync(process.execPath, ['--check', botPath], { stdio: 'pipe' })
})

test('playground studio UX: invite guest card, Mesh Inspector, shortcuts popover, undoable Clear mine & Leave confirm', async ({
  browser
}) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  try {
    const a = await ctxA.newPage()
    await a.goto(origin + '/')
    await a.locator('#displayName').fill('Host')
    await a.locator('#name').fill('studio-ux-' + Date.now())
    await a.locator('#joinBtn').click()

    // Calm guest defaults: chat empty state visible, protocol pills hidden, short Verified ID shown, waiting dot
    await expect(a.locator('#chatEmpty')).toBeVisible()
    await expect(a.locator('.pill-tag').first()).toBeHidden()
    await expect(a.locator('#statusDot')).toHaveClass(/waiting/)
    await expect(a.locator('#myId')).toContainText('✓ ID ')
    expect((await a.locator('#myId').textContent()).trim().startsWith('✓ ID ')).toBe(true)

    // Mesh Inspector reveals protocol pills and full 36-char session UUID
    await a.locator('#inspectorToggle').click()
    await expect(a.locator('#inspectorToggle')).toHaveAttribute('aria-pressed', 'true')
    await expect(a.locator('.pill-tag').first()).toBeVisible()
    await expect(a.locator('#myId')).toContainText('Session ')
    await a.locator('#inspectorToggle').click()
    await expect(a.locator('.pill-tag').first()).toBeHidden()

    // Keyboard shortcuts popover opens and closes on Escape
    await a.locator('#shortcutsBtn').click()
    await expect(a.locator('#shortcutsPopover')).toBeVisible()
    await a.keyboard.press('Escape')
    await expect(a.locator('#shortcutsPopover')).toBeHidden()

    // Invite link opens focused guest welcome card hiding room/password/advanced behind "Edit room settings"
    const inviteHref = await a.locator('#invite').getAttribute('href')
    const b = await ctxB.newPage()
    await b.goto(inviteHref)
    await expect(b.locator('#inviteBanner')).toBeVisible()
    await expect(b.locator('#roomSettingsFields')).toBeHidden()
    await b.locator('#toggleInviteSettings').click()
    await expect(b.locator('#roomSettingsFields')).toBeVisible()
    await b.locator('#displayName').fill('Guest')
    await b.locator('#joinBtn').click()

    await expect(a.locator('#status')).toContainText('Connected peers: 1')
    await expect(a.locator('#statusDot')).toHaveClass(/connected/)
    expect(await a.title()).toContain('studio-ux-')

    // Empty state stays visible through join system notice and hides on first real chat message
    await expect(a.locator('#chatEmpty')).toBeVisible()
    await a.locator('#message').fill('Hello Guest!')
    await a.locator('#chat button.primary').click()
    await expect(a.locator('#chatEmpty')).toBeHidden()

    // Private DM mode changes visible label text (not color alone)
    const guestId = await a.locator('#peerList button[data-peer-id]').getAttribute('data-peer-id')
    await a.locator('#chatTargetSelect').selectOption(guestId)
    await expect(a.locator('#chatTargetLabel')).toHaveText('Private to:')
    await a.locator('#chatTargetSelect').selectOption('')
    await expect(a.locator('#chatTargetLabel')).toHaveText('To:')

    // Keyboard color pick returns focus to #colorMenuBtn instead of dropping to body
    await a.locator('#colorMenuBtn').focus()
    await a.locator('#colorMenuBtn').click()
    await a.getByRole('button', { name: 'Brush color Red' }).click()
    expect(await a.evaluate(() => document.activeElement?.id)).toBe('colorMenuBtn')

    // Draw, Clear mine via More menu, then restore via Redo!
    const box = await a.locator('#field').boundingBox()
    await a.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3)
    await a.mouse.down()
    await a.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.6, { steps: 5 })
    await a.mouse.up()
    await a.locator('#canvasMoreBtn').click()
    await a.locator('#clearMine').click()
    await expect(a.locator('#redoStroke')).toBeEnabled()
    await a.locator('#redoStroke').click()
    await expect(a.locator('#undoStroke')).toBeEnabled()

    // Leave room confirmation can be cancelled cleanly and confirmed on second click
    await a.locator('#leave').click()
    await expect(a.locator('#leave')).toHaveText('Confirm leave?')
    await expect(a.locator('#cancelLeave')).toBeVisible()
    await a.locator('#cancelLeave').click()
    await expect(a.locator('#leave')).toHaveText('Leave room')
    await expect(a.locator('#session')).toBeVisible()
    await leavePlayground(a)
    await expect(a.locator('#setupCard')).toBeVisible()
    await leavePlayground(b)
  } finally {
    await Promise.all([ctxA.close(), ctxB.close()])
  }
})
