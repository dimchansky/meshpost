import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const library = (
  await build({
    entryPoints: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    bundle: true,
    globalName: 'Meshpost',
    format: 'iife',
    write: false
  })
).outputFiles[0].text
const origin = 'http://127.0.0.1:4173'
const file = new URL('../dist/playground.html', import.meta.url).href

async function peer(context, name, loseAnswer = false) {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })
  await page.evaluate(
    ([name, loseAnswer]) => {
      window.received = []
      window.lifecycle = []
      window.links = []
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Native {
        createDataChannel(label, options) {
          const channel = super.createDataChannel(label, options)
          links.push(channel)
          return channel
        }
      }
      const adapter = Meshpost.tabSignaling()
      const signaling = (discovery) => {
        let session = adapter(discovery)
        window.pauseDiscovery = () => {
          session.close()
          discovery.status('offline')
        }
        window.resumeDiscovery = () => {
          session = adapter(discovery)
        }
        let held
        return {
          send(to, signal) {
            if (loseAnswer && signal.kind === 'answer') {
              if (!held) {
                held = signal
                return true
              }
              if (held.attempt !== signal.attempt) {
                window.replayedAnswer = true
                session.send(to, held)
              }
            }
            return session.send(to, signal)
          },
          close: () => session.close()
        }
      }
      const room = (window.room = Meshpost.joinRoom(name, {
        signaling,
        handshakeTimeoutMs: loseAnswer ? 1500 : 35_000
      }))
      room.onPeerJoin((id) => lifecycle.push(['join', id]))
      room.onPeerLeave((id) => lifecycle.push(['leave', id]))
      room.onPacket((id, bytes, mode) => received.push([id, [...bytes], mode]))
    },
    [name, loseAnswer]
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
  expect(await a.evaluate(() => links.map((c) => [c.ordered, c.maxRetransmits]))).toEqual([
    [false, 0],
    [true, null],
    [false, 0],
    [true, null]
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
  expect(await c.evaluate(() => lifecycle.filter(([kind]) => kind === 'leave'))).toEqual([
    ['leave', aid]
  ])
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
  const a = await peer(context, 'retry', true),
    b = await peer(context, 'retry', true)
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

test('size limits, per-peer backpressure, unsubscribe and idempotent leave', async ({
  context
}) => {
  const a = await peer(context, 'limits'),
    b = await peer(context, 'limits')
  await count(a, 1)
  const c = await peer(context, 'limits')
  await Promise.all([a, b, c].map((p) => count(p, 2)))
  const [aid, bid, cid] = await Promise.all([a, b, c].map(self))
  expect(await a.evaluate(() => [...room.send(new Uint8Array(16385)).values()])).toEqual([
    'too-large',
    'too-large'
  ])
  expect(await send(a, [1], { to: 'absent' })).toEqual({ absent: 'unavailable' })
  // Force one full browser buffer deterministically while keeping real data channels.
  await a.evaluate(
    () =>
      Object.defineProperty(links[0], 'bufferedAmount', { value: 65536, configurable: true }) &&
      true
  )
  expect(await send(a, [42])).toEqual({ [bid]: 'busy', [cid]: 'accepted' })
  await expect.poll(() => records(c)).toContainEqual([aid, [42], 'unreliable'])
  expect(await records(b)).toEqual([])
  await b.evaluate(() => {
    const off = room.onPacket(() => {
      window.unexpected = true
    })
    off()
  })
  expect(await send(a, [9], { to: bid, delivery: 'reliable' })).toEqual({ [bid]: 'accepted' })
  await expect.poll(() => records(b)).toContainEqual([aid, [9], 'reliable'])
  expect(await b.evaluate(() => Boolean(window.unexpected))).toBe(false)
  expect(
    await a.evaluate(() => {
      room.leave()
      room.leave()
      try {
        room.send(new Uint8Array())
        return false
      } catch {
        return room.signalingState === 'closed'
      }
    })
  ).toBe(true)
})

test('standalone HTML connects isolated profiles using only pasted text', async ({ browser }) => {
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
      await page.getByLabel('Both browsers are on this device').check()
      await page.getByRole('button', { name: 'Join room' }).click()
    }
    async function apply(page, text) {
      await page.locator('#incoming').fill(text)
      await page.getByRole('button', { name: 'Apply connection text' }).click()
    }
    const contact = await a.locator('#contact').inputValue()
    await apply(b, contact.replace('manual-test', 'different-room'))
    await expect(b.locator('#error')).toContainText('Wrong room')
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
        { timeout: 20000 }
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
