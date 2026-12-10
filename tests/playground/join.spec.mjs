// Playground join flow: invite links (guest banner, URL clean-up, reload rejoin), room
// details, offline mode with a real text-code exchange, advanced settings, identity and theme.
import { expect, test } from '@playwright/test'
import { inviteOf, origin, uid } from '../helpers/playground.mjs'

const app = `${origin}/`

test('invite link: guest banner, private-topic choice, clean URL, reload rejoins', async ({
  browser
}) => {
  const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
  const errors = []
  ctx.on('weberror', (e) => errors.push(String(e.error())))
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'pg-invite-' + uid()
  try {
    await a.goto(app)
    await a.getByTestId('join-name').fill('Alice')
    await a.getByTestId('join-room').fill(room)
    await a.getByTestId('join-advanced').locator('summary').click()
    await expect(a.getByTestId('identity-id')).toHaveText(/^✓ ID [\w-]{8}$/)
    await a.getByTestId('join-private-topic').uncheck()
    await expect(a.getByTestId('join-advanced').locator('summary')).toContainText('configured')
    await a.getByTestId('join-submit').click()
    await expect(a.getByTestId('room-lock')).toHaveText('E2E encrypted')
    await expect(a.getByTestId('room-name')).toBeFocused()

    // Opening moves focus inside; Escape closes straight away and returns to the toggle.
    await a.getByTestId('room-info-toggle').click()
    await expect(a.getByTestId('room-copy-invite')).toBeFocused()
    await a.keyboard.press('Escape')
    await expect(a.getByTestId('room-info')).toHaveCount(0)
    await expect(a.getByTestId('room-info-toggle')).toBeFocused()
    await a.getByTestId('room-info-toggle').click()
    await expect(a.getByTestId('room-info')).toBeVisible()
    await expect(a.getByTestId('room-user-id')).not.toBeEmpty()
    await expect(a.getByTestId('room-turn')).toHaveText('Off')
    await a.getByTestId('room-copy-invite').click()
    await expect(a.getByTestId('room-copy-invite')).toContainText('Copied!')
    await expect(a.getByTestId('room-invite-warning')).toContainText('the room password')
    const link = await a.evaluate(() => navigator.clipboard.readText())
    expect(link.startsWith(app + '#c=')).toBe(true)
    await a.keyboard.press('Escape')
    await expect(a.getByTestId('room-info')).toHaveCount(0)
    await expect(a.getByTestId('room-info-toggle')).toBeFocused()

    await b.goto(link)
    await expect(b.getByTestId('invite-banner')).toContainText(room)
    await expect(b.getByTestId('invite-banner')).toContainText('E2E encrypted')
    await expect(b.getByTestId('join-room')).toBeHidden()
    await b.getByTestId('invite-edit').click()
    await expect(b.getByTestId('join-room')).toHaveValue(room)
    await expect(b.getByTestId('join-mode')).toBeVisible() // available once editing
    await expect(b.getByTestId('join-submit')).toHaveText('Join ' + room)
    await b.getByTestId('join-name').fill('Bob')
    await b.getByTestId('join-submit').click()
    await expect(b.getByTestId('room-lock')).toHaveText('E2E encrypted')
    await expect(b.getByTestId('room-status')).toHaveText('1 peer', { timeout: 30_000 })
    expect(new URL(b.url()).hash).toBe('')

    // The tab remembers its room: a reload rejoins without the invite.
    await b.reload()
    await expect(b.getByTestId('room-name')).toHaveText(room)
    await expect(b.getByTestId('room-status')).toHaveText('1 peer', { timeout: 30_000 })
    expect(errors).toEqual([])
  } finally {
    await ctx.close()
  }
})

test('invite link: corrupted links are refused without joining', async ({ page }) => {
  await page.goto(app + '#c=not-base64!!')
  await expect(page.getByTestId('join-error')).toContainText('Invalid or corrupted invite')
  await expect(page.getByTestId('room')).toHaveCount(0)
})

test('invite link: custom servers are carried into the room settings', async ({ page }) => {
  const payload = {
    r: 'custom-' + uid(),
    ws: 'wss://relay.example.net/ws',
    tu: 'https://t.example.org'
  }
  const c = Buffer.from(JSON.stringify(payload)).toString('base64url')
  await page.goto(app + '#c=' + c)
  await expect(page.getByTestId('invite-banner')).toBeVisible()
  await expect(page.getByTestId('join-mode')).toHaveCount(0)
  await page.getByTestId('invite-edit').click()
  await page.getByTestId('join-advanced').locator('summary').click()
  await expect(page.getByTestId('join-ws')).toHaveValue('wss://relay.example.net/ws')
  await expect(page.getByTestId('join-turn-url')).toHaveValue('https://t.example.org')
})

test('offline mode: two people connect by exchanging text codes', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const a = await ctxA.newPage()
  const b = await ctxB.newPage()
  const room = 'pg-manual-' + uid()
  try {
    for (const [page, name] of [
      [a, 'Ann'],
      [b, 'Ben']
    ]) {
      await page.goto(app)
      await page.getByTestId('join-mode').click()
      await expect(page.getByTestId('join-advanced')).toHaveCount(0)
      await page.getByTestId('join-name').fill(name)
      await page.getByTestId('join-room').fill(room)
      await page.getByTestId('join-password').fill('offline-secret')
      await page.getByTestId('join-submit').click()
      await expect(page.getByTestId('room-lock')).toHaveText('Offline mode')
      await expect(page.getByTestId('manual-contact')).not.toHaveValue('')
    }
    await expect(a.getByTestId('room-transport')).toHaveCount(0)

    // Garbage is explained, not thrown.
    await b.getByTestId('manual-incoming').fill('hello?')
    await b.getByTestId('manual-apply').click()
    await expect(b.getByTestId('manual-error')).toContainText('copy the whole code')

    const apply = async (page, code) => {
      await page.getByTestId('manual-incoming').fill(code)
      await page.getByTestId('manual-apply').click()
      await expect(page.getByTestId('manual-error')).toBeEmpty()
    }
    await apply(b, await a.getByTestId('manual-contact').inputValue())
    // Keep passing new replies across until both sides are connected (replies can take a while
    // on slow machines: ICE gathering finishes before the reply is produced).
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
          const states = await Promise.all(
            [a, b].map((p) => p.getByTestId('room-status').textContent())
          )
          return states.every((t) => t === '1 peer')
        },
        { timeout: 40_000 }
      )
      .toBe(true)
    // The panel folds away once connected and can be reopened to add someone else.
    await expect(a.getByTestId('manual-state')).toHaveText('Add another person')
    await expect(a.getByTestId('manual-contact')).toBeHidden()
    await a.getByTestId('manual-toggle').click()
    await expect(a.getByTestId('manual-contact')).toBeVisible()
    // No invite link in offline mode.
    await a.getByTestId('room-info-toggle').click()
    await expect(a.getByTestId('room-copy-invite')).toHaveCount(0)
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})

test('advanced settings: TURN URL validation, identity reset, theme', async ({ page }) => {
  await page.goto(app)
  await page.getByTestId('join-advanced').locator('summary').click()
  await page.getByTestId('join-turn-url').fill('turn:turn.example.com')
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('join-error')).toContainText('https://')
  await expect(page.getByTestId('room')).toHaveCount(0)
  await page.getByTestId('join-turn-url').fill('')

  const before = await page.getByTestId('identity-id').textContent()
  await page.getByTestId('identity-reset').click()
  await expect(page.getByTestId('identity-reset')).toHaveText('Confirm reset')
  await page.getByTestId('identity-cancel').click()
  await expect(page.getByTestId('identity-id')).toHaveText(before)
  await expect(page.getByTestId('identity-reset')).toBeFocused()
  await page.getByTestId('identity-reset').click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('identity-reset')).toHaveText('Reset ID')
  await page.getByTestId('identity-reset').click()
  await page.getByTestId('identity-reset').click()
  await expect(page.getByTestId('identity-id')).not.toHaveText(before)

  const theme = () => page.evaluate(() => document.documentElement.dataset.theme)
  const first = await theme()
  await page.getByTestId('theme-toggle').click()
  const flipped = first === 'dark' ? 'light' : 'dark'
  expect(await theme()).toBe(flipped)
  await page.reload()
  expect(await theme()).toBe(flipped)
})

test('join: password field, invite secrecy, saved session vs invite, identity, transport', async ({
  browser
}) => {
  const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await ctx.newPage()
  const other = await ctx.newPage()
  try {
    await page.goto(app)
    // Masked by default; "New" makes a fresh 22-character password; the eye reveals it.
    const pass = page.getByTestId('join-password')
    await expect(pass).toHaveAttribute('type', 'password')
    await page.getByTestId('join-password-new').click()
    await expect(pass).toHaveValue(/^[\w-]{22}$/)
    await page.getByTestId('join-password-toggle').click()
    await expect(pass).toHaveAttribute('type', 'text')
    await pass.fill('raw-secret-pass')

    // A custom WebSocket URL: the transport tooltip names the host, never the query string.
    const wsUrl = origin.replace(/^http/, 'ws') + '/ws?token=do-not-show'
    await page.getByTestId('join-advanced').locator('summary').click()
    await page.getByTestId('join-ws').fill(wsUrl)
    const room = 'pg-saved-' + uid()
    await page.getByTestId('join-room').fill(room)
    await page.getByTestId('join-submit').click()
    const transport = page.getByTestId('room-transport')
    await expect(transport).toHaveAttribute('title', /WS \([^)]*\/ws\): online/)
    await expect(transport).toHaveAttribute('title', /Tabs: online/)
    expect(await transport.getAttribute('title')).not.toContain('token')

    // The invite carries the password only inside the encoded payload, never in clear text.
    const link = await inviteOf(page)
    expect(link.startsWith(app + '#c=')).toBe(true)
    expect(link).not.toContain('raw-secret-pass')
    expect(link).not.toContain('pass=')

    // The lock badge and room survive a reload.
    await expect(page.getByTestId('room-lock')).toHaveText('E2E · Private')
    await page.reload()
    await expect(page.getByTestId('room-name')).toHaveText(room)
    await expect(page.getByTestId('room-lock')).toHaveText('E2E · Private')

    // An invite to another room wins over the tab's saved session.
    const otherRoom = 'pg-other-' + uid()
    await other.goto(app)
    await other.getByTestId('join-room').fill(otherRoom)
    await other.getByTestId('join-submit').click()
    const otherLink = await inviteOf(other)
    expect(otherLink.startsWith(app + '#c=')).toBe(true)
    await page.goto(otherLink)
    await expect(page.getByTestId('invite-banner')).toContainText(otherRoom)
    await page.getByTestId('join-submit').click()
    await expect(page.getByTestId('room-name')).toHaveText(otherRoom)

    // Leave, then reload: a fresh room, not an auto-rejoin.
    await page.getByTestId('leave').click()
    if (await page.getByTestId('room').count()) await page.getByTestId('leave').click()
    await expect(page.getByTestId('join-form')).toBeVisible()
    await page.reload()
    await expect(page.getByTestId('join-form')).toBeVisible()
    await expect(page.getByTestId('join-room')).not.toHaveValue(otherRoom)
    await expect(page.getByTestId('join-room')).toHaveValue(/^room-/)

    // A rotated identity is kept across reloads.
    await page.getByTestId('join-advanced').locator('summary').click()
    const before = await page.getByTestId('identity-id').textContent()
    await page.getByTestId('identity-reset').click()
    await page.getByTestId('identity-reset').click()
    await expect(page.getByTestId('identity-id')).not.toHaveText(before)
    const rotated = await page.getByTestId('identity-id').textContent()
    await page.reload()
    await page.getByTestId('join-advanced').locator('summary').click()
    await expect(page.getByTestId('identity-id')).toHaveText(rotated)
  } finally {
    await ctx.close()
  }
})
