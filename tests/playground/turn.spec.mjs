// TURN through a protected HTTPS broker (mocked on 127.0.0.1): wrong key stays on the form,
// valid key joins with relay servers in every RTCPeerConnection, the invite carries the broker
// URL and key (encoded, with a warning to the sender), reload re-fetches, and an invite's TURN URL
// never borrows a saved key.
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import { app, clipboardContext, expectPeers, inviteOf, uid } from '../helpers/playground.mjs'

const validKey = 'secret-turn-key-42'
// Loopback on a closed port: fails at once, with no DNS lookup to stall teardown on CI. The
// standard TURN port: Firefox refuses to construct RTCPeerConnection with a blocked one (9).
const turnUrl = 'turn:127.0.0.1:3478?transport=tcp'

function startBroker() {
  const auths = []
  const server = createServer((req, res) => {
    const cors = { 'Access-Control-Allow-Origin': req.headers.origin || '*', Vary: 'Origin' }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization'
      })
      res.end()
      return
    }
    const auth = req.headers.authorization || ''
    auths.push(auth)
    const ok = req.method === 'POST' && auth === `Bearer ${validKey}`
    res.writeHead(ok ? 200 : 401, { ...cors, 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify(
        ok
          ? { iceServers: [{ urls: [turnUrl], username: 'temp-user', credential: 'temp-pass' }] }
          : { error: 'Invalid access key' }
      )
    )
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        auths,
        close: () =>
          new Promise((r) => {
            server.close(r)
            server.closeAllConnections()
          })
      })
    )
  )
}

const capturePeerConfigs = () => {
  window.__iceConfigs = []
  const Orig = window.RTCPeerConnection
  window.RTCPeerConnection = function (config, ...rest) {
    window.__iceConfigs.push(config)
    return new Orig(config, ...rest)
  }
  window.RTCPeerConnection.prototype = Orig.prototype
}
const usesMockTurn = (page) =>
  page.evaluate(
    (url) =>
      window.__iceConfigs.length > 0 &&
      window.__iceConfigs.every((c) =>
        c?.iceServers?.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).includes(url))
      ),
    turnUrl
  )

test('TURN broker: key check, relay servers, invite, reload, and no key borrowing', async ({
  browser
}) => {
  // Two rounds of peer connections with an unreachable TURN server: slow on CI runners.
  test.setTimeout(180_000)
  const broker = await startBroker()
  const [ctxA, ctxB, ctxC] = [
    await clipboardContext(browser),
    await browser.newContext(),
    await browser.newContext()
  ]
  try {
    let a, b, link
    await test.step('wrong key stays on the form, valid key joins', async () => {
      for (const ctx of [ctxA, ctxB]) await ctx.addInitScript(capturePeerConfigs)
      a = await ctxA.newPage()
      await a.goto(app)
      await a.getByTestId('join-room').fill('pg-turn-' + uid())
      await a.getByTestId('join-advanced').locator('summary').click()
      await a.getByTestId('join-turn-url').fill(broker.url)
      await a.getByTestId('join-turn-key').fill('wrong-key')
      await a.getByTestId('join-submit').click()
      await expect(a.getByTestId('join-error')).toContainText('401')
      await expect(a.getByTestId('room')).toHaveCount(0)

      await a.getByTestId('join-turn-key').fill(validKey)
      await a.getByTestId('join-remember-turn').check()
      await a.getByTestId('join-submit').click()
      await expect(a.getByTestId('room-turn-badge')).toBeVisible()
      expect(await a.evaluate(() => JSON.parse(localStorage.getItem('meshpost-turn')))).toEqual({
        url: broker.url,
        key: validKey
      })
    })
    await test.step('invite carries the broker URL and key', async () => {
      link = await inviteOf(a)
      expect(link).toContain('#c=')
      const payload = JSON.parse(Buffer.from(link.split('#c=')[1], 'base64url').toString())
      expect(payload).toMatchObject({ tu: broker.url, tk: validKey }) // shared on purpose
      await a.getByTestId('room-info-toggle').click()
      await expect(a.getByTestId('room-invite-warning')).toContainText('TURN access key')
      await a.keyboard.press('Escape')
    })
    await test.step('invitee joins through the relay servers', async () => {
      b = await ctxB.newPage()
      await b.goto(link)
      await expect(b.getByTestId('invite-banner')).toBeVisible()
      await b.getByTestId('join-submit').click()
      await expect(b.getByTestId('room-turn-badge')).toBeVisible()
      await expectPeers(a, 1)
      await expectPeers(b, 1)
      expect(await usesMockTurn(b)).toBe(true)
    })
    await test.step('reload re-fetches credentials', async () => {
      // A reload rejoins and fetches fresh short-lived credentials.
      const before = broker.auths.length
      await a.reload()
      await expect(a.getByTestId('room-turn-badge')).toBeVisible()
      expect(broker.auths.length).toBeGreaterThan(before)
      await expectPeers(a, 1)
      await expect.poll(() => usesMockTurn(a)).toBe(true)
    })
    await test.step('an invite never borrows a saved key', async () => {
      // An invite naming only a TURN URL must not borrow (or wipe) this device's saved key.
      const c = await ctxC.newPage()
      await c.goto(app)
      const saved = { url: broker.url, key: 'personal-secret-do-not-leak' }
      await c.evaluate((v) => localStorage.setItem('meshpost-turn', JSON.stringify(v)), saved)
      const crafted = Buffer.from(
        JSON.stringify({ r: 'crafted-' + uid(), tu: broker.url })
      ).toString('base64url')
      await c.goto('about:blank')
      await c.goto(app + '#c=' + crafted)
      await c.getByTestId('invite-edit').click()
      await c.getByTestId('join-advanced').locator('summary').click()
      await expect(c.getByTestId('join-turn-key')).toHaveValue('')
      await expect(c.getByTestId('join-remember-turn')).not.toBeChecked()
      await c.getByTestId('join-submit').click()
      await expect(c.getByTestId('join-error')).toContainText('401')
      expect(broker.auths).not.toContain('Bearer personal-secret-do-not-leak')
      expect(await c.evaluate(() => JSON.parse(localStorage.getItem('meshpost-turn')))).toEqual(
        saved
      )
    })
  } finally {
    await Promise.all([ctxA.close(), ctxB.close(), ctxC.close()])
    await broker.close()
  }
})
