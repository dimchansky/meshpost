// Phones: no horizontal overflow on join or in a room (long names included), inputs large
// enough that iOS does not zoom on focus, a tap draws, a tile tap opens the peer card,
// and no page errors.
import { expect, test } from '@playwright/test'
import { app, expectPeers, joinRoom, uid } from '../helpers/playground.mjs'

const longName = 'Maximilian-Alexandrovich' // 24 characters, the name limit

async function noOverflow(page) {
  const { scroll, width } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    width: window.innerWidth
  }))
  expect(scroll).toBeLessThanOrEqual(width)
}

async function smallInputs(page) {
  return page.evaluate(() =>
    [
      ...document.querySelectorAll(
        'input:not([type=checkbox]):not([type=range]):not([type=color]), textarea, select'
      )
    ]
      .filter((el) => el.getClientRects().length)
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map((el) => el.dataset.testid || el.name || el.tagName)
  )
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 320, height: 568 }
]) {
  test(`phone ${viewport.width}×${viewport.height}: layout, tap to draw, peer card`, async ({
    browser
  }) => {
    const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: true })
    const errors = []
    ctx.on('weberror', (e) => errors.push(String(e.error())))
    try {
      const [a, b] = [await ctx.newPage(), await ctx.newPage()]
      await a.goto(app)
      await noOverflow(a)
      await a.getByTestId('join-advanced').locator('summary').click()
      expect(await smallInputs(a)).toEqual([])
      await noOverflow(a)

      const room = 'pg-phone-' + uid()
      await joinRoom(a, { name: longName, room, password: 'phone-pass' })
      await joinRoom(b, { name: 'Bo', room, password: 'phone-pass' })
      await expectPeers(a, 1)
      await noOverflow(a)
      await expect(a.getByTestId('tile-self')).toContainText(longName.slice(0, 8))

      // A tap on open canvas leaves a dot that the other side sees as ink.
      const box = await a.getByTestId('stage').boundingBox()
      await a.touchscreen.tap(box.x + box.width / 2, box.y + box.height * 0.55)
      await expect(a.getByTestId('undo')).toBeEnabled()
      await expect
        .poll(() =>
          b.evaluate(() => {
            const c = document.querySelector('.ink')
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
            for (let i = 3; i < d.length; i += 4) if (d[i]) return true
            return false
          })
        )
        .toBe(true)

      // Chat sheet opens without overflow and with large inputs.
      await a.getByTestId('chat-toggle').tap()
      await expect(a.getByTestId('chat-input')).toBeVisible()
      expect(await smallInputs(a)).toEqual([])
      await noOverflow(a)
      await a.getByTestId('chat-toggle').tap()

      // Tapping a participant opens their card.
      await a.getByTestId('tile').tap()
      await expect(a.getByTestId('peer-card')).toBeVisible()
      await expect(a.getByTestId('peer-card')).toContainText('Bo')
      await noOverflow(a)
      expect(errors).toEqual([])
    } finally {
      await ctx.close()
    }
  })
}
