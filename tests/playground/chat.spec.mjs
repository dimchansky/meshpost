// Playground chat: collapsible sheet with a Telegram-style unread badge, private
// messages (from the selector and the stage), offline recipients, files with preview and
// lightbox, system notices, and the phone sheet layout.
import { expect, test } from '@playwright/test'
import { origin } from '../helpers/env.mjs'
import { leaveRoom, phoneContext } from '../helpers/playground.mjs'

const app = `${origin}/`
// 1x1 transparent PNG
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

async function join(page, room, name) {
  await page.goto(app)
  await page.getByTestId('join-name').fill(name)
  await page.getByTestId('join-room').fill(room)
  await page.getByTestId('join-password').fill('chat-pass')
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('room')).toBeVisible()
}

test('playground chat: unread badge, everyone and private messages, files, offline recipient', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const errors = []
  ctx.on('weberror', (e) => errors.push(String(e.error())))
  const [a, b, c] = [await ctx.newPage(), await ctx.newPage(), await ctx.newPage()]
  const room = 'pg-chat-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await join(c, room, 'Carol')
    for (const p of [a, b, c])
      await expect(p.getByTestId('tile')).toHaveCount(2, { timeout: 30_000 })

    // Chat starts collapsed; A writes to everyone.
    await expect(b.getByTestId('chat-panel')).toHaveCount(0)
    await a.getByTestId('chat-toggle').click()
    // The composer takes focus only with a mouse (no on-screen keyboard popping up on touch);
    // headless Firefox on Linux reports no fine pointer.
    if (await a.evaluate(() => matchMedia('(pointer: fine)').matches)) {
      await expect(a.getByTestId('chat-input')).toBeFocused()
    } else {
      await expect(a.getByTestId('chat-input')).not.toBeFocused()
    }
    await expect(a.getByTestId('chat-messages')).toContainText('Bob joined')
    await a.getByTestId('chat-input').fill('hello all')
    await a.keyboard.press('Enter')
    await expect(a.getByTestId('msg').last()).toContainText('hello all')
    await expect(a.getByTestId('msg').last()).toContainText('Delivered')
    await expect(a.getByTestId('chat-input')).toHaveValue('')

    // B: collapsed chat shows an unread badge that counts up and clears on open.
    await expect(b.getByTestId('chat-badge')).toHaveText('1')
    await a.getByTestId('chat-input').fill('second\nline two')
    await a.getByTestId('chat-send').click()
    await expect(b.getByTestId('chat-badge')).toHaveText('2')
    await expect(b.getByTestId('chat-toggle')).toHaveAccessibleName('Chat, 2 unread')
    await b.getByTestId('chat-toggle').click()
    await expect(b.getByTestId('chat-badge')).toHaveCount(0)
    await expect(b.getByTestId('msg')).toHaveCount(2)
    await expect(b.getByTestId('msg').first()).toContainText('Alice')
    await expect(b.getByTestId('msg').last()).toContainText('line two')
    // Open chat: new messages do not raise the badge.
    await a.getByTestId('chat-input').fill('third')
    await a.keyboard.press('Enter')
    await expect(b.getByTestId('msg')).toHaveCount(3)
    await expect(b.getByTestId('chat-badge')).toHaveCount(0)
    // Escape hides the sheet and returns focus to the dock button.
    await b.getByTestId('chat-input').focus()
    await b.keyboard.press('Escape')
    await expect(b.getByTestId('chat-panel')).toHaveCount(0)
    await expect(b.getByTestId('chat-toggle')).toBeFocused()

    // Private message from the stage (tap Bob's tile): only the recipient gets it.
    await a.getByTestId('tile').filter({ hasText: 'Bob' }).click()
    await a.getByTestId('peer-message').click()
    await expect(a.getByTestId('chat-panel')).toBeVisible()
    await expect(a.getByTestId('chat-input')).toHaveAccessibleName('Private message to Bob')
    await a.getByTestId('chat-input').fill('just for bob')
    await a.keyboard.press('Enter')
    await expect(a.getByTestId('msg').last()).toContainText('Private to Bob')
    await expect(b.getByTestId('chat-badge')).toHaveText('1')
    await b.getByTestId('chat-toggle').click()
    await expect(b.getByTestId('msg').last()).toContainText('just for bob')
    await expect(b.getByTestId('msg').last()).toHaveAttribute('data-direct', 'true')
    await c.getByTestId('chat-toggle').click()
    await expect(c.getByTestId('msg')).toHaveCount(3)
    await expect(c.getByTestId('chat-messages')).not.toContainText('just for bob')

    // Image to everyone: preview, lightbox, download link; badge counts files too.
    await c.getByTestId('chat-close').click()
    await a.getByTestId('chat-target').selectOption('')
    await a.getByTestId('chat-file-input').setInputFiles({
      name: 'dot.png',
      mimeType: 'image/png',
      buffer: png
    })
    await expect(a.getByTestId('msg').last()).toContainText('Sent')
    await expect(c.getByTestId('chat-badge')).toHaveText('1')
    await expect(b.getByTestId('msg-file').last()).toContainText('dot.png')
    await b.getByRole('button', { name: 'View dot.png full size' }).click()
    await expect(b.getByTestId('lightbox')).toBeVisible()
    await b.keyboard.press('Escape')
    await expect(b.getByTestId('lightbox')).toHaveCount(0)
    await expect(b.getByTestId('chat-panel')).toBeVisible()
    const dl = b.waitForEvent('download')
    await b.getByTestId('msg-file').last().click()
    expect((await dl).suggestedFilename()).toBe('dot.png')

    // A non-image file is offered for download only, never previewed.
    await a.getByTestId('chat-file-input').setInputFiles({
      name: 'evil.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    })
    await expect(b.getByTestId('msg-file').last()).toContainText('evil.svg')
    await expect(b.getByRole('button', { name: 'View evil.svg full size' })).toHaveCount(0)

    // A private recipient who leaves blocks sending until the user picks someone else.
    await a.getByTestId('chat-target').selectOption({ label: 'Carol' })
    await leaveRoom(c) // explicit: WebKit's page.close() fires no pagehide (see below)
    await c.close()
    await expect(a.getByTestId('chat-offline')).toContainText('Carol left', { timeout: 15_000 })
    await expect(a.getByTestId('chat-messages')).toContainText('Carol left')
    await a.getByTestId('chat-input').fill('anyone?')
    await a.keyboard.press('Enter')
    await expect(a.getByTestId('msg-system').last()).toContainText(
      'Recipient Carol left — switch to another peer or Everyone'
    )
    await expect(a.getByTestId('chat-input')).toHaveValue('anyone?')
    await a.getByTestId('chat-offline').getByRole('button', { name: 'Send to everyone' }).click()
    await expect(a.getByTestId('chat-input')).toBeFocused()
    await a.keyboard.press('Enter')
    await expect(b.getByTestId('msg').last()).toContainText('anyone?')

    // Messages make Leave ask once more even when alone.
    await b.getByTestId('leave').click()
    await b.getByTestId('leave').click()
    await expect(b.getByTestId('join-form')).toBeVisible()
    await expect(a.getByTestId('tile')).toHaveCount(0, { timeout: 15_000 })
    await a.getByTestId('leave').click()
    await expect(a.getByTestId('leave-label')).toHaveText('Tap to leave')
    await a.getByTestId('leave').click()
    await expect(a.getByTestId('join-form')).toBeVisible()
    // Rejoining starts with an empty feed.
    await join(a, room + '-2', 'Alice')
    await a.getByTestId('chat-toggle').click()
    await expect(a.getByTestId('msg')).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await ctx.close()
  }
})

test('playground chat: phone bottom sheet stays clear of the dock and the strip', async ({
  browser
}) => {
  const ctx = await phoneContext(browser, {
    viewport: { width: 375, height: 812 },
    hasTouch: true
  })
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'pg-chat-phone-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await expect(a.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await a.getByTestId('chat-toggle').click()
    await a
      .getByTestId('chat-panel')
      .evaluate((el) => Promise.all(el.getAnimations().map((x) => x.finished)))
    const [sheet, dock, people] = await Promise.all(
      ['chat-panel', 'call-dock', 'people'].map((id) => a.getByTestId(id).boundingBox())
    )
    expect(sheet.y + sheet.height).toBeLessThanOrEqual(dock.y)
    expect(sheet.y).toBeGreaterThanOrEqual(people.y + people.height)
    expect(sheet.x).toBeGreaterThanOrEqual(0)
    expect(sheet.x + sheet.width).toBeLessThanOrEqual(375)
    await a.getByTestId('chat-input').fill('from a phone')
    await a.getByTestId('chat-send').click()
    await expect(b.getByTestId('chat-badge')).toHaveText('1')
  } finally {
    await ctx.close()
  }
})

test('playground chat: links open safely in a new tab; other schemes stay text; width', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const [a, b] = [await ctx.newPage(), await ctx.newPage()]
  const room = 'pg-links-with-a-longer-room-name-' + Date.now().toString(36)
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })

    // The chat sheet is at least as wide as the room bar above it.
    await b.getByTestId('chat-toggle').click()
    await expect
      .poll(async () => {
        const chip = await b.getByTestId('room-chip').boundingBox()
        const sheet = await b.getByTestId('chat-panel').boundingBox()
        return sheet.width - Math.floor(chip.width)
      })
      .toBeGreaterThanOrEqual(0)

    const target = `${origin}/minimal-chat.html`
    await a.getByTestId('chat-toggle').click()
    await a
      .getByTestId('chat-input')
      .fill(`docs: ${target}. Not these: javascript:alert(1) https://u:p@example.com/`)
    await a.getByTestId('chat-input').press('Enter')

    const link = b.getByTestId('msg-link')
    await expect(link).toHaveCount(1)
    await expect(link).toHaveText(target)
    await expect(link).toHaveAttribute('href', target)
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow')
    await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer')
    await expect(link).toHaveAttribute('dir', 'ltr')
    await expect(b.getByTestId('msg').last()).toContainText('javascript:alert(1)')

    // Opens in a new tab with no opener and no referrer.
    const [popup] = await Promise.all([ctx.waitForEvent('page'), link.click()])
    await expect(popup).toHaveURL(target)
    expect(await popup.evaluate(() => [window.opener, document.referrer])).toEqual([null, ''])
    await expect(b.getByTestId('room')).toBeVisible() // the call stays put
  } finally {
    await ctx.close()
  }
})

test('playground chat: a newcomer gets everyone’s own room-wide history, in order', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const [a, b] = [await ctx.newPage(), await ctx.newPage()]
  const room = 'pg-history-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const say = async (page, text) => {
    await page.getByTestId('chat-input').fill(text)
    await page.getByTestId('chat-input').press('Enter')
  }
  try {
    await join(a, room, 'Alice')
    await a.getByTestId('chat-toggle').click()
    await say(a, 'before anyone came') // sent alone: still history for later joiners
    await join(b, room, 'Bob')
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await b.getByTestId('chat-toggle').click()
    // Bob got Alice's earlier message as history.
    await expect(b.getByTestId('msg')).toHaveCount(1)
    await expect(b.getByTestId('msg')).toContainText('before anyone came')

    await say(b, 'hi from bob')
    await expect(a.getByTestId('msg').last()).toContainText('hi from bob')
    await say(a, 'reply from alice')
    await a.getByTestId('chat-file-input').setInputFiles({
      name: 'dot.png',
      mimeType: 'image/png',
      buffer: png
    })
    await expect(a.getByTestId('msg').last()).toContainText('Sent')
    await a.getByTestId('chat-target').selectOption({ label: 'Bob' })
    await say(a, 'secret for bob')
    await expect(b.getByTestId('msg').last()).toContainText('secret for bob')

    // Carol joins late: Alice's and Bob's own room-wide messages, in causal order, no secret.
    const c = await ctx.newPage()
    await join(c, room, 'Carol')
    await expect(c.getByTestId('tile')).toHaveCount(2, { timeout: 30_000 })
    // History is not "unread": the badge stays empty while it arrives (chat still closed).
    await c.waitForTimeout(1500)
    await expect(c.getByTestId('chat-badge')).toHaveCount(0)
    await c.getByTestId('chat-toggle').click()
    const feed = c.getByTestId('msg')
    await expect(feed).toHaveCount(4, { timeout: 15_000 })
    await expect(feed.nth(0)).toContainText('before anyone came')
    await expect(feed.nth(1)).toContainText('hi from bob')
    await expect(feed.nth(2)).toContainText('reply from alice')
    await expect(feed.nth(3)).toContainText('dot.png')
    await expect(c.getByTestId('chat-messages')).not.toContainText('secret for bob')

    // Bob leaves; Dan joins after: only people still in the room share their history.
    // Leave explicitly: closing a tab sends the departure on pagehide, which Playwright's WebKit
    // does not fire on page.close().
    await leaveRoom(b)
    await b.close()
    await expect(a.getByTestId('tile')).toHaveCount(1, { timeout: 15_000 })
    const d = await ctx.newPage()
    await join(d, room, 'Dan')
    await expect(d.getByTestId('tile')).toHaveCount(2, { timeout: 30_000 })
    await d.getByTestId('chat-toggle').click()
    await expect(d.getByTestId('msg')).toHaveCount(3, { timeout: 15_000 })
    await expect(d.getByTestId('chat-messages')).not.toContainText('hi from bob')
    await expect(d.getByTestId('msg').nth(2)).toContainText('dot.png')
  } finally {
    await ctx.close()
  }
})

test('playground chat: delete a message or all of mine, for everyone and for newcomers', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const [a, b] = [await ctx.newPage(), await ctx.newPage()]
  const room = 'pg-delete-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const say = async (page, text) => {
    await page.getByTestId('chat-input').fill(text)
    await page.getByTestId('chat-input').press('Enter')
  }
  const remove = async (page, text) => {
    const msg = page.getByTestId('msg').filter({ hasText: text })
    await msg.hover()
    await msg.getByTestId('msg-more').click()
    await page.getByTestId('msg-delete').click()
    await expect(page.getByTestId('msg-delete')).toHaveText('Tap again to delete')
    await page.getByTestId('msg-delete').click()
  }
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    for (const p of [a, b]) await p.getByTestId('chat-toggle').click()
    await say(a, 'keep this')
    await say(a, 'oops, wrong room')
    await a.getByTestId('chat-target').selectOption({ label: 'Bob' })
    await say(a, 'private oops')
    await a.getByTestId('chat-target').selectOption('')
    await say(b, 'bob was here')
    await expect(b.getByTestId('msg')).toHaveCount(4)

    // Only my own messages have actions.
    await expect(
      a.getByTestId('msg').filter({ hasText: 'bob was here' }).getByTestId('msg-more')
    ).toHaveCount(0)

    // Delete one room-wide and one private message: gone for Bob too.
    await remove(a, 'oops, wrong room')
    await remove(a, 'private oops')
    await expect(b.getByTestId('chat-messages')).not.toContainText('oops')
    await expect(b.getByTestId('msg')).toHaveCount(2)
    await expect(a.getByTestId('chat-input')).toBeFocused()

    // A newcomer never gets the deleted message in the history.
    const c = await ctx.newPage()
    await join(c, room, 'Carol')
    await expect(c.getByTestId('tile')).toHaveCount(2, { timeout: 30_000 })
    await c.getByTestId('chat-toggle').click()
    await expect(c.getByTestId('msg')).toHaveCount(2, { timeout: 15_000 })
    await expect(c.getByTestId('chat-messages')).not.toContainText('oops')

    // Delete all mine (two-step, like clearing the canvas): Bob's message stays everywhere.
    await a.getByTestId('chat-more').click()
    await a.getByTestId('chat-delete-mine').click()
    await expect(a.getByTestId('chat-delete-mine')).toContainText('Tap again to delete 1 message')
    await a.getByTestId('chat-delete-mine').click()
    for (const p of [a, b, c]) {
      await expect(p.getByTestId('msg')).toHaveCount(1)
      await expect(p.getByTestId('msg')).toContainText('bob was here')
    }
    await a.getByTestId('chat-more').click()
    await expect(a.getByTestId('chat-delete-mine')).toBeDisabled()
  } finally {
    await ctx.close()
  }
})
