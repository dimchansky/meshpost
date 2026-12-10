// How the playground finds peers in each environment: dev server tabs without /ws
// (BroadcastChannel), file:// offline codes with zero network, file:// + MQTT relay, Nostr-only
// with an invite, and the hosted GitHub Pages WebSocket fast path with its silent fallback.
import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { startMqttBroker } from '../helpers/mqtt-broker.mjs'
import { startNostrRelay } from '../helpers/nostr-relay.mjs'
import {
  app,
  chatFeed,
  expectPeers,
  file,
  clipboardContext,
  inviteOf,
  joinRoom,
  leaveRoom,
  sendChat,
  uid
} from '../helpers/playground.mjs'

/** Pointer moves over open canvas (chat closed) show up as a cursor on the other side. */
async function seesCursor(from, to) {
  if ((await from.getByTestId('chat-toggle').getAttribute('aria-pressed')) === 'true') {
    await from.getByTestId('chat-toggle').click()
  }
  const { width, height } = from.viewportSize()
  await from.mouse.move(width * 0.55, height * 0.45)
  await from.mouse.move(width * 0.6, height * 0.5, { steps: 4 })
  await expect(to.getByTestId('remote-cursor')).toHaveCount(1)
}

test('static hosting without /ws: same-browser tabs connect over BroadcastChannel', async ({
  context
}) => {
  await context.routeWebSocket(/\/ws(?:\?|$)/, (ws) => ws.close({ code: 1006, reason: 'no-ws' }))
  const room = 'pg-static-' + uid()
  const [a, b] = [await context.newPage(), await context.newPage()]
  await joinRoom(a, { name: 'Ann', room, password: 'static-pass' })
  await joinRoom(b, { name: 'Ben', room, password: 'static-pass' })
  await expectPeers(a, 1, 15_000)
  await expectPeers(b, 1, 15_000)
  await expect(a.getByTestId('room-transport')).toHaveText(/Tabs/)
})

test('file:// offline mode: text codes only, wrong-room check, zero network', async ({
  browser
}) => {
  const [ctxA, ctxB] = [await browser.newContext(), await browser.newContext()]
  try {
    const [a, b] = [await ctxA.newPage(), await ctxB.newPage()]
    const network = []
    for (const page of [a, b]) {
      page.on('request', (req) => {
        if (/^https?:/.test(req.url())) network.push(req.url())
      })
      page.on('websocket', (ws) => network.push(ws.url()))
      await joinRoom(page, { url: file + '#room=manual-test&mode=manual' })
      await expect(page.getByTestId('room-lock')).toHaveText('Offline mode')
      await expect(page.getByTestId('manual-contact')).not.toHaveValue('')
    }
    const apply = async (page, code) => {
      await page.bringToFront() // Firefox types only into the active window (see sendChat)
      await page.getByTestId('manual-incoming').fill(code)
      await page.getByTestId('manual-apply').click()
    }
    const contact = await a.getByTestId('manual-contact').inputValue()
    await apply(b, contact.replace('manual-test', 'different-room'))
    await expect(b.getByTestId('manual-error')).toContainText('Wrong room')
    await apply(b, contact)
    const sent = new Set()
    await expect
      .poll(
        async () => {
          for (const [from, to] of [
            [b, a],
            [a, b]
          ]) {
            const reply = from.getByTestId('manual-reply')
            if ((await reply.count()) === 0) continue
            const text = await reply.inputValue()
            if (!text || sent.has(text)) continue
            sent.add(text)
            await apply(to, text)
          }
          const s = await Promise.all([a, b].map((p) => p.getByTestId('room-status').textContent()))
          return s.every((t) => t === '1 peer')
        },
        { timeout: 40_000 }
      )
      .toBe(true)
    await sendChat(a, 'Hello from a file')
    await expect(await chatFeed(b)).toContainText('Hello from a file')
    await seesCursor(a, b)
    expect(network).toEqual([])
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('file:// with an MQTT relay: isolated browsers connect and outlive the broker', async ({
  browser
}) => {
  const broker = await startMqttBroker()
  const [ctxA, ctxB] = [await browser.newContext(), await browser.newContext()]
  try {
    const [a, b] = [await ctxA.newPage(), await ctxB.newPage()]
    const hash = '#room=file-mqtt-' + uid() + '&relay=' + encodeURIComponent(broker.url)
    for (const page of [a, b]) await joinRoom(page, { url: file + hash })
    await expectPeers(a, 1)
    await expectPeers(b, 1)
    await sendChat(a, 'Auto over file://')
    await expect(await chatFeed(b)).toContainText('Auto over file://')
    await seesCursor(a, b)
    await broker.close()
    await sendChat(b, 'Still here without the broker')
    await expect(await chatFeed(a)).toContainText('Still here without the broker')
  } finally {
    await ctxA.close()
    await ctxB.close()
    await broker.close().catch(() => {})
  }
})

test('Nostr only: relay override and transport travel in the invite', async ({ browser }) => {
  const relay = await startNostrRelay()
  const [ctxA, ctxB] = [await clipboardContext(browser), await browser.newContext()]
  try {
    const [a, b] = [await ctxA.newPage(), await ctxB.newPage()]
    await a.goto(`${app}#relay=${encodeURIComponent(relay.url)}`)
    await a.getByTestId('join-room').fill('nostr-' + uid())
    await a.getByTestId('join-password').fill('nostr-invite-pass')
    await a.getByTestId('join-advanced').locator('summary').click()
    await a.getByTestId('join-transport').selectOption('nostr')
    await expect(a.getByTestId('join-advanced').locator('summary')).toContainText('configured')
    await a.getByTestId('join-submit').click()
    const link = await inviteOf(a)
    await b.goto(link)
    await expect(b.getByTestId('invite-banner')).toBeVisible()
    await b.getByTestId('invite-edit').click()
    await b.getByTestId('join-advanced').locator('summary').click()
    await expect(b.getByTestId('join-transport')).toHaveValue('nostr')
    await b.getByTestId('join-submit').click()
    await expectPeers(a, 1)
    await expectPeers(b, 1)
  } finally {
    await ctxA.close()
    await ctxB.close()
    await relay.close()
  }
})

test('hosted on GitHub Pages: WebSocket fast path, then silent fallback when it refuses', async ({
  browser
}) => {
  const html = readFileSync(new URL('../../dist/playground.html', import.meta.url), 'utf8')
  const hosted = 'https://dimchansky.github.io/meshpost/'
  const nostrRelay = await startNostrRelay()
  const [ctxA, ctxB] = [await clipboardContext(browser), await clipboardContext(browser)]
  if (browser.browserType().name() === 'chromium') {
    for (const ctx of [ctxA, ctxB]) {
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: 'https://dimchansky.github.io'
      })
    }
  }
  let attempts = 0
  let refuse = false
  const rooms = new Map()
  try {
    const wire = async (ctx) => {
      await ctx.route('https://dimchansky.github.io/**', (route) =>
        route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html })
      )
      await ctx.routeWebSocket(
        /wss:\/\/(broker\.emqx\.io|broker\.hivemq\.com|test\.mosquitto\.org).*/,
        (ws) => ws.close({ code: 1001, reason: 'blocked in test' })
      )
      await ctx.routeWebSocket(/wss:\/\/(nos\.lol|relay\.primal\.net).*/, (ws) =>
        ws.close({ code: 1001, reason: 'blocked in test' })
      )
      // Public Nostr is the fallback: proxy one public relay to the local one, only once the
      // hosted WebSocket refuses (so the fast path is proven to work on its own).
      await ctx.routeWebSocket(/wss:\/\/relay\.damus\.io.*/, (ws) => {
        if (!refuse) {
          ws.close({ code: 1001, reason: 'blocked during the fast-path part' })
          return
        }
        const upstream = new WebSocket(nostrRelay.url)
        const pending = []
        upstream.onopen = () => pending.splice(0).forEach((m) => upstream.send(m))
        upstream.onmessage = (ev) => ws.send(String(ev.data))
        upstream.onclose = () => ws.close()
        ws.onMessage((m) =>
          upstream.readyState === WebSocket.OPEN
            ? upstream.send(String(m))
            : pending.push(String(m))
        )
        ws.onClose(() => upstream.close())
      })
      await ctx.routeWebSocket('wss://meshpost-ws-relay.dimchansky.workers.dev/**', (ws) => {
        attempts++
        if (refuse) {
          ws.close({ code: 1013, reason: 'Daily quota' })
          return
        }
        let room = null
        let id = null
        const roster = (r) => {
          const members = rooms.get(r)
          if (!members) return
          const peers = [...members.keys()]
          for (const c of members.values()) c.send(JSON.stringify({ type: 'roster', peers }))
        }
        ws.onMessage((raw) => {
          const msg = JSON.parse(String(raw))
          if (msg.type === 'ping') ws.send('{"type":"pong"}')
          else if (msg.type === 'join') {
            room = msg.room
            id = msg.id
            if (!rooms.has(room)) rooms.set(room, new Map())
            rooms.get(room).set(id, ws)
            roster(room)
          } else if (msg.type === 'signal' && room && id) {
            rooms
              .get(room)
              ?.get(msg.to)
              ?.send(
                JSON.stringify(
                  msg.box
                    ? { type: 'signal', from: id, box: msg.box }
                    : { type: 'signal', from: id, signal: msg.signal }
                )
              )
          }
        })
        ws.onClose(() => {
          const members = room && rooms.get(room)
          if (members && members.get(id) === ws) {
            members.delete(id)
            roster(room)
          }
        })
      })
    }
    await Promise.all([wire(ctxA), wire(ctxB)])
    const [a, b] = [await ctxA.newPage(), await ctxB.newPage()]

    for (const [part, secret] of [
      ['fast', 'cf-secret-123'],
      ['fallback', 'cf-secret-456']
    ]) {
      refuse = part === 'fallback'
      attempts = 0
      await joinRoom(a, {
        url: hosted,
        name: 'Alice',
        room: 'cf-' + part + '-' + uid(),
        password: secret
      })
      const link = await inviteOf(a)
      expect(link.startsWith(hosted + '#c=')).toBe(true)
      await joinRoom(b, { url: link, name: 'Bob' })
      await expectPeers(a, 1)
      await expectPeers(b, 1)
      if (part === 'fast') {
        await expect(a.getByTestId('room-transport')).toContainText('WS')
      } else {
        // Refused quietly: no error lines, one attempt per peer (no reconnect storm).
        for (const p of [a, b]) {
          await expect(await chatFeed(p)).not.toContainText('WebSocket')
          await expect(p.getByTestId('call-notice')).not.toContainText('WebSocket')
        }
        // Longer than the first jittered WebSocket reconnect delay (base 500 ms).
        await new Promise((r) => setTimeout(r, 2500))
      }
      expect(attempts).toBe(2)
      await leaveRoom(a)
      await leaveRoom(b)
    }
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), nostrRelay.close()])
  }
})
