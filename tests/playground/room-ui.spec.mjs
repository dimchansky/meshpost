// Playground UI e2e against the old app at / and file://dist/playground.html.
import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { startMqttBroker } from '../helpers/mqtt-broker.mjs'
import { startNostrRelay } from '../helpers/nostr-relay.mjs'
import { origin, file, leavePlayground } from '../helpers/playground.mjs'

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
    // B may already be reconnected, so Leave can ask for confirmation.
    await leavePlayground(a)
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

test('playground E2E · Private: #privateTopic toggle, lock badge, and pt:1 #c= invite across isolated contexts over /ws (from Step 1)', async ({
  context
}) => {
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
})

test('playground Ping (RPC) in #peerDetails and typed chat over CodecChannel (from Step 2)', async ({
  context
}) => {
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

test('playground presence/tool sync: late joiner hydrates name and Eraser badge via createPeerState (from Step 3)', async ({
  context
}) => {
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

test('playground Nostr mode: #publicTransport nostr + #relay= + tr:nostr #c= invite connects isolated contexts (from Step 4)', async ({
  context
}) => {
  const relay = await startNostrRelay()
  try {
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

test('playground Verified ID: badges, #peerDetails Verified ID, and F5 reload keeps the same ID (from Step 5)', async ({
  context
}) => {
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
})

test('playground voice v2: #micSelect hot device switch, #peerVolume, and #mutePeerBtn (from Step 6)', async ({
  context
}) => {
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

test('playground hosted Cloudflare WS fast-path with silent fallback at https://dimchansky.github.io', async ({
  browser
}) => {
  const fs = await import('node:fs')
  // 2. Playground E2E at https://dimchansky.github.io: hosted WS fast-path + silent fallback when WS rejects.
  const playgroundHtml = fs.readFileSync(
    new URL('../../dist/playground.html', import.meta.url),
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

test('playground persistent mic selector: visible before Mic ON, falls back when saved mic is unplugged (from v0.5.0 Step 4)', async ({
  context
}) => {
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

test('playground identity migration: #regenIdentity rotates via createIdentityStore and persists across reload (from v0.5.0 Step 5)', async ({
  context
}) => {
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

test('playground transport badge: live display, sanitized URL tooltip, leave reset, hidden in manual mode (from v0.5.0 Step 6)', async ({
  context
}) => {
  const wsUrl = origin.replace(/^http/, 'ws') + '/ws'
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
