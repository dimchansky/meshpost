// Helpers for tests that drive the playground app (dist/playground.html).
import { expect } from '@playwright/test'
import { origin } from './env.mjs'
export { origin }

/** The playground as served by examples/serve.mjs. */
export const app = `${origin}/`
/** The same single-file build opened straight from disk. */
export const file = new URL('../../dist/playground.html', import.meta.url).href

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6)

/**
 * Fill the join form and join. Omitted fields keep what the form has (e.g. from an invite);
 * `url` defaults to the served app (skip navigation with `url: null`).
 */
export async function joinRoom(page, { url = app, name, room, password } = {}) {
  if (url !== null) await page.goto(url)
  if (name !== undefined) await page.getByTestId('join-name').fill(name)
  if (room !== undefined) {
    if (await page.getByTestId('invite-edit').count()) await page.getByTestId('invite-edit').click()
    await page.getByTestId('join-room').fill(room)
  }
  if (password !== undefined) await page.getByTestId('join-password').fill(password)
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('room')).toBeVisible()
}

export async function expectPeers(page, n, timeout = 30_000) {
  await expect(page.getByTestId('room-status')).toHaveText(
    n === 0 ? /Waiting/ : `${n} ${n === 1 ? 'peer' : 'peers'}`,
    { timeout }
  )
}

/**
 * A phone-sized touch context. Firefox has no mobile emulation in Playwright (isMobile throws),
 * so there it is a touch-enabled context of the same viewport: the layout is what is tested.
 */
export function phoneContext(browser, options) {
  const firefox = browser.browserType().name() === 'firefox'
  return browser.newContext(firefox ? options : { ...options, isMobile: true })
}

/**
 * A browser context whose pages can copy and read back the clipboard. Chromium reads the real
 * clipboard (permissions granted); WebKit only reads it inside a user gesture, so there the
 * page records what it wrote (the real write still happens) and readClipboard returns that.
 */
export async function clipboardContext(browser, options = {}) {
  const chromium = browser.browserType().name() === 'chromium'
  const ctx = await browser.newContext(
    chromium ? { ...options, permissions: ['clipboard-read', 'clipboard-write'] } : options
  )
  if (!chromium) {
    await ctx.addInitScript(() => {
      const clip = navigator.clipboard
      if (!clip) return
      const write = clip.writeText.bind(clip)
      clip.writeText = (text) => {
        window.__copied = text
        return write(text)
      }
    })
  }
  return ctx
}

/** The clipboard text, or (outside Chromium) the last text the page copied. */
export function readClipboard(page) {
  return page.context().browser().browserType().name() === 'chromium'
    ? page.evaluate(() => navigator.clipboard.readText())
    : page.evaluate(() => window.__copied ?? '')
}

/** The room's invite link, read from the details popover (needs clipboard permissions). */
export async function inviteOf(page) {
  await page.getByTestId('room-info-toggle').click()
  await page.getByTestId('room-copy-invite').click()
  await expect(page.getByTestId('room-copy-invite')).toContainText('Copied!')
  // page.evaluate has no timeout of its own: a clipboard read that never settles must fail fast.
  const link = await Promise.race([
    readClipboard(page),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('clipboard read did not settle in 10 s')), 10_000)
    )
  ])
  await page.keyboard.press('Escape')
  return link
}

async function openChat(page) {
  if ((await page.getByTestId('chat-toggle').getAttribute('aria-pressed')) !== 'true') {
    await page.getByTestId('chat-toggle').click()
  }
}

/** The chat feed (the sheet is only rendered while open). */
export async function chatFeed(page) {
  await openChat(page)
  return page.getByTestId('chat-messages')
}

export async function sendChat(page, text) {
  // Typing goes to the active window: Firefox drops input to a background page of another
  // context without an error.
  await page.bringToFront()
  await openChat(page)
  await page.getByTestId('chat-input').fill(text)
  await page.getByTestId('chat-input').press('Enter')
}

/** Leave, confirming when the dock asks once more. */
export async function leaveRoom(page) {
  await page.getByTestId('leave').click()
  const confirm = page.getByTestId('leave-label').filter({ hasText: 'Tap to leave' })
  if (await confirm.isVisible().catch(() => false)) {
    await page
      .getByTestId('leave')
      .click({ timeout: 2000 })
      .catch(() => {}) // may already be gone
  }
  await expect(page.getByTestId('join-form')).toBeVisible()
}
