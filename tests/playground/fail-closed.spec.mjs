// Playground fail-closed invite/privateTopic UX. CI runs this file on Chromium, Firefox and WebKit.
import { test, expect } from '@playwright/test'
import { origin } from '../helpers/playground.mjs'

test('playground fail-closed UX: rejects corrupted #c= invite and blocks password invite without crypto.subtle', async ({
  browser
}) => {
  const ctx = await browser.newContext()
  try {
    // 1. Corrupted & contradictory #c= invites show explicit error (never silently join open room)
    const p1 = await ctx.newPage()
    for (const badHash of [
      '#c=!!!corrupted-invite!!!',
      '#c=' + Buffer.from(JSON.stringify({ r: 'bad-null', p: null })).toString('base64url'),
      '#c=' + Buffer.from(JSON.stringify({ r: 'bad-pt', pt: 1 })).toString('base64url'),
      '#c=' + Buffer.from(JSON.stringify({ r: 'bad-ws', p: '   ' })).toString('base64url')
    ]) {
      await p1.goto('about:blank')
      await p1.goto(origin + '/' + badHash)
      await expect(p1.locator('#error')).toContainText('Invalid or corrupted invite link')
      await expect(p1.locator('#password')).not.toHaveValue('')
    }

    // 1b. Whitespace-only password typed manually in form is rejected fail-closed (not trimmed to open room)
    await p1.goto(origin + '/')
    await p1.locator('#password').fill('   ')
    await p1.locator('#joinBtn').click()
    await expect(p1.locator('#error')).toContainText('only of whitespace')
    await expect(p1.locator('#setupCard')).toBeVisible()
    await expect(p1.locator('#session')).toBeHidden()

    // 1c. privateTopic preference lifecycle:
    //     temporary password clear & manual toggle restore checked default; explicit uncheck is preserved!
    await p1.goto('about:blank')
    await p1.goto(origin + '/')
    await p1.locator('#advancedSummary').click()
    await expect(p1.locator('#privateTopic')).toBeChecked()
    // Clear password -> temporarily disabled & unchecked; regenerate -> restored to checked!
    await p1.locator('#password').fill('')
    await expect(p1.locator('#privateTopic')).toBeDisabled()
    await expect(p1.locator('#privateTopic')).not.toBeChecked()
    await p1.locator('#regenPassword').click()
    await expect(p1.locator('#privateTopic')).toBeEnabled()
    await expect(p1.locator('#privateTopic')).toBeChecked()
    // Toggle automatic -> manual -> automatic -> still checked!
    await p1.locator('#modeToggle').click()
    await p1.locator('#modeToggle').click()
    await expect(p1.locator('#privateTopic')).toBeChecked()
    // Explicit user opt-out (uncheck) is preserved across password clear & re-entry!
    await p1.locator('#privateTopic').uncheck()
    await p1.locator('#password').fill('')
    await p1.locator('#password').fill('reentered-secret')
    await expect(p1.locator('#privateTopic')).not.toBeChecked()

    // 1d. Exact whitespace-padded password in #c= is preserved verbatim (matches joinRoom semantics)
    const paddedHash =
      'c=' +
      Buffer.from(JSON.stringify({ r: 'padded-room', p: ' edge-pass ', pt: 1 })).toString(
        'base64url'
      )
    await p1.goto('about:blank')
    await p1.goto(origin + '/#' + paddedHash)
    await expect(p1.locator('#password')).toHaveValue(' edge-pass ')

    // 1e. Manual mode Refresh button generates a fresh encrypted contact card without leaving the room
    await p1.goto('about:blank')
    await p1.goto(origin + '/#mode=manual')
    await p1.locator('#password').fill('manual-refresh-secret')
    await p1.locator('#joinBtn').click()
    await expect(p1.locator('#contact')).not.toHaveValue('')
    const firstCard = await p1.locator('#contact').inputValue()
    expect(JSON.parse(firstCard).v).toBe(2)
    await p1.locator('#refreshContact').click()
    await expect(p1.locator('#manualHint')).toContainText('Fresh contact code generated')
    const secondCard = await p1.locator('#contact').inputValue()
    expect(secondCard).not.toBe(firstCard)
    expect(JSON.parse(secondCard).v).toBe(2)

    // 2. Password-protected #c= invite on simulated non-secure context (no crypto.subtle) blocks join fail-closed
    const p2 = await ctx.newPage()
    await p2.addInitScript(() => {
      Object.defineProperty(window.crypto, 'subtle', { value: undefined, configurable: true })
    })
    const inviteHash =
      'c=' +
      Buffer.from(JSON.stringify({ r: 'priv-room', p: 'secret-128-bit-val', pt: 1 })).toString(
        'base64url'
      )
    await p2.goto(origin + '/#' + inviteHash)
    await expect(p2.locator('#error')).toContainText('Web Crypto API is unavailable')
    await p2.locator('#joinBtn').click()
    await expect(p2.locator('#setupCard')).toBeVisible()
    await expect(p2.locator('#session')).toBeHidden()
  } finally {
    await ctx.close()
  }
})
