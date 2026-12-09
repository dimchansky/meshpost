// Fail-closed join UX. CI runs this file on Chromium, Firefox and WebKit.
import { expect, test } from '@playwright/test'
import { app } from '../helpers/playground.mjs'

const c = (payload) => '#c=' + Buffer.from(JSON.stringify(payload)).toString('base64url')

test('corrupted or contradictory invites are refused, never joined as an open room', async ({
  page
}) => {
  for (const hash of [
    '#c=!!!corrupted-invite!!!',
    c({ r: 'bad-null', p: null }),
    c({ r: 'bad-pt', pt: 1 }), // private topic without a password
    c({ r: 'bad-ws', p: '   ' }) // whitespace-only password
  ]) {
    await page.goto('about:blank')
    await page.goto(app + hash)
    await expect(page.getByTestId('join-error')).toContainText('Invalid or corrupted invite link')
    await expect(page.getByTestId('invite-banner')).toHaveCount(0)
    // A fresh room with a strong password, not an open room named after the invite.
    await expect(page.getByTestId('join-password')).toHaveValue(/^[\w-]{22}$/)
    await expect(page.getByTestId('room')).toHaveCount(0)
  }
})

test('passwords: whitespace-only is rejected, padding is kept verbatim', async ({ page }) => {
  await page.goto(app)
  await page.getByTestId('join-password').fill('   ')
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('join-error')).toContainText('only spaces')
  await expect(page.getByTestId('room')).toHaveCount(0)

  await page.goto('about:blank')
  await page.goto(app + c({ r: 'padded', p: ' edge-pass ' }))
  await page.getByTestId('invite-edit').click()
  await expect(page.getByTestId('join-password')).toHaveValue(' edge-pass ')
})

test('private topic follows the password and keeps an explicit choice', async ({ page }) => {
  await page.goto(app)
  await page.getByTestId('join-advanced').locator('summary').click()
  const pt = page.getByTestId('join-private-topic')
  const summary = page.getByTestId('join-advanced').locator('summary')
  await expect(pt).toBeChecked()
  await expect(summary).not.toContainText('configured')

  // No password: not available.
  await page.getByTestId('join-password').fill('')
  await expect(pt).toBeDisabled()
  await expect(pt).not.toBeChecked()
  await page.getByTestId('join-password-new').click()
  await expect(pt).toBeEnabled()
  await expect(pt).toBeChecked()

  // An explicit opt-out survives clearing and re-entering the password and a mode round trip.
  await pt.uncheck()
  await expect(summary).toContainText('configured')
  await page.getByTestId('join-password').fill('')
  await page.getByTestId('join-password').fill('again-secret')
  await expect(pt).not.toBeChecked()
  await page.getByTestId('join-mode').click()
  await page.getByTestId('join-mode').click()
  await page.getByTestId('join-advanced').locator('summary').click()
  await expect(page.getByTestId('join-private-topic')).not.toBeChecked()
  await page.getByTestId('join-private-topic').check()
  await expect(page.getByTestId('join-advanced').locator('summary')).not.toContainText('configured')
})

test('offline mode: Refresh makes a fresh contact code', async ({ page }) => {
  await page.goto(app)
  await page.getByTestId('join-mode').click()
  await page.getByTestId('join-password').fill('manual-refresh-secret')
  await page.getByTestId('join-submit').click()
  const contact = page.getByTestId('manual-contact')
  await expect(contact).not.toHaveValue('')
  const first = await contact.inputValue()
  expect(JSON.parse(first)).toMatchObject({ v: 2 }) // encrypted card
  await page.getByTestId('manual-refresh').click()
  await expect(page.getByTestId('manual-hint')).toHaveText('Fresh contact code generated.')
  await expect(contact).not.toHaveValue(first)
})

test('without Web Crypto a protected invite is blocked, not downgraded', async ({ browser }) => {
  const ctx = await browser.newContext()
  try {
    await ctx.addInitScript(() => {
      Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true })
    })
    const page = await ctx.newPage()
    await page.goto(app + c({ r: 'needs-crypto', p: 'secret', pt: 1 }))
    await expect(page.getByTestId('join-error')).toContainText('Web Crypto API is unavailable')
    // Join is marked disabled; pressing it anyway still must not join.
    await expect(page.getByTestId('join-submit')).toHaveAttribute('aria-disabled', 'true')
    await page.getByTestId('join-submit').click({ force: true })
    await expect(page.getByTestId('join-error')).toContainText('Web Crypto API is unavailable')
    await expect(page.getByTestId('room')).toHaveCount(0)
    await expect(page.getByTestId('join-password')).toBeDisabled()
  } finally {
    await ctx.close()
  }
})
