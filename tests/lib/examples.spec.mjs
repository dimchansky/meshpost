// Example servers and pages (turn-worker, ws-worker, minimal-chat.html, headless-bot.mjs), not the playground.
import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import turnWorker from '../../examples/turn-worker/worker.js'
import { origin } from '../helpers/env.mjs'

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

test('ws-worker zombie eviction, Join required, and 400-burst token bucket', async ({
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
      .readFileSync(new URL('../../examples/ws-worker/worker.js', import.meta.url), 'utf8')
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
  const botPath = fileURLToPath(new URL('../../examples/headless-bot.mjs', import.meta.url))
  execFileSync(process.execPath, ['--check', botPath], { stdio: 'pipe' })
})
