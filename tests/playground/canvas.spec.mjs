// Infinite canvas: world coordinates are identical on every screen size and zoom,
// ops converge across peers, late joiners hydrate from snapshots, and the eraser only erases ink.
import { expect, test } from '@playwright/test'
import { phoneContext } from '../helpers/playground.mjs'
import { origin } from '../helpers/env.mjs'

const app = `${origin}/`

async function join(page, room, name) {
  await page.goto(app)
  await page.getByTestId('join-name').fill(name)
  await page.getByTestId('join-room').fill(room)
  await page.getByTestId('join-password').fill('canvas-pass')
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('stage')).toHaveAttribute('data-view', /.+/)
}

async function viewOf(page) {
  const [x, y, zoom] = (await page.getByTestId('stage').getAttribute('data-view'))
    .split(',')
    .map(Number)
  return { x, y, zoom }
}

/** Screen position (CSS px, stage == viewport) of a world point on this page. */
async function toScreen(page, wx, wy) {
  const v = await viewOf(page)
  return [(wx - v.x) * v.zoom, (wy - v.y) * v.zoom]
}

/** Ink alpha (0..255) at a world point, read from the device-pixel raster. */
async function inkAt(page, wx, wy) {
  const [sx, sy] = await toScreen(page, wx, wy)
  return page.evaluate(
    ([x, y]) => {
      const c = document.querySelector('.ink')
      const k = c.width / c.clientWidth
      return c.getContext('2d').getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data[3]
    },
    [sx, sy]
  )
}

/** Ink colour [r, g, b, a] at a world point. */
async function rgbaAt(page, wx, wy) {
  const [sx, sy] = await toScreen(page, wx, wy)
  return page.evaluate(
    ([x, y]) => {
      const c = document.querySelector('.ink')
      const k = c.width / c.clientWidth
      return [...c.getContext('2d').getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data]
    },
    [sx, sy]
  )
}

async function stroke(page, from, to, steps = 12) {
  const [ax, ay] = await toScreen(page, ...from)
  const [bx, by] = await toScreen(page, ...to)
  await page.mouse.move(ax, ay)
  await page.mouse.down()
  await page.mouse.move(bx, by, { steps })
  await page.mouse.up()
}

const expectInk = (page, wx, wy) => expect.poll(() => inkAt(page, wx, wy), { timeout: 10_000 })

test.describe('playground canvas', () => {
  test('converges across screen sizes and zoom levels, with late-joiner snapshots', async ({
    browser
  }) => {
    const room = 'pg-canvas-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const ctxB = await browser.newContext({ viewport: { width: 420, height: 860 } })
    const ctxC = await browser.newContext({
      viewport: { width: 900, height: 600 },
      deviceScaleFactor: 2
    })
    try {
      const a = await ctxA.newPage()
      const b = await ctxB.newPage()
      await join(a, room, 'Ann')
      await join(b, room, 'Ben')
      await expect(a.getByTestId('room-status')).toHaveText('1 peer', {
        timeout: 30_000
      })
      await expect(b.getByTestId('room-status')).toHaveText('1 peer', {
        timeout: 30_000
      })

      // A draws a horizontal line through world (150..350, 300).
      await stroke(a, [150, 300], [350, 300])
      await expectInk(a, 250, 300).toBeGreaterThan(0)
      await expectInk(b, 250, 300).toBeGreaterThan(0)
      expect(await inkAt(b, 250, 330)).toBe(0)

      // B zooms in: the same world point still carries ink; nearby paper stays empty.
      await b.getByTestId('zoom-in').click()
      await b.getByTestId('zoom-in').click()
      expect((await viewOf(b)).zoom).toBeCloseTo(1.5625)
      await expect(b.getByTestId('zoom-reset')).toHaveText('156%')
      await expectInk(b, 200, 300).toBeGreaterThan(0)
      expect(await inkAt(b, 200, 312)).toBe(0)

      // B is panned and zoomed *before* A's next stroke arrives: the stroke lands at the same
      // world position with the same world width (medium brush = 5 world units).
      await b.getByTestId('tool-hand').click()
      await b.mouse.move(300, 500)
      await b.mouse.down()
      await b.mouse.move(260, 470, { steps: 4 })
      await b.mouse.up()
      await b.getByTestId('tool-pen').click()
      const bView = await viewOf(b)
      expect(bView.x).not.toBe(0)
      await stroke(a, [150, 360], [350, 360])
      await expectInk(b, 250, 360).toBeGreaterThan(0)
      expect(await inkAt(b, 250, 361.8)).toBeGreaterThan(0)
      expect(await inkAt(b, 250, 364.5)).toBe(0)
      expect(await inkAt(a, 250, 361.8)).toBeGreaterThan(0)
      expect(await inkAt(a, 250, 364.5)).toBe(0)

      // Late joiner on a retina screen hydrates A's stroke from the snapshot.
      const c = await ctxC.newPage()
      await join(c, room, 'Cy')
      await expect(c.getByTestId('room-status')).toHaveText('2 peers', {
        timeout: 30_000
      })
      await expectInk(c, 250, 300).toBeGreaterThan(0)

      // B erases the middle of A's line; everyone sees the gap, the ends survive.
      await b.getByTestId('zoom-reset').click()
      await b.getByTestId('tool-eraser').click()
      // On a phone-width screen the width picker lives in the style popover.
      await b.getByTestId('color-more').click()
      await b.getByTestId('palette-width-l').click()
      await b.keyboard.press('Escape')
      await expect(b.getByTestId('palette')).toBeHidden()
      await stroke(b, [250, 270], [250, 330])
      for (const p of [a, b, c]) {
        await expectInk(p, 250, 300).toBe(0)
        expect(await inkAt(p, 170, 300)).toBeGreaterThan(0)
      }

      // B undoes the erase: the line is whole again everywhere.
      await b.getByTestId('undo').click()
      for (const p of [a, b, c]) await expectInk(p, 250, 300).toBeGreaterThan(0)

      // A clears everything (two-step); all canvases empty.
      await expect.poll(() => inkAt(a, 250, 360)).toBeGreaterThan(0)
      await a.getByTestId('canvas-more').click()
      await a.getByTestId('clear-all').click()
      await expect(a.getByTestId('clear-all')).toContainText('Tap again')
      await a.getByTestId('clear-all').click()
      for (const p of [a, b, c]) {
        await expectInk(p, 170, 300).toBe(0)
        await expectInk(p, 250, 360).toBe(0)
      }
    } finally {
      await Promise.all([ctxA.close(), ctxB.close(), ctxC.close()])
    }
  })

  test('hand tool and wheel pan without drawing; dots, undo/redo, and PNG export', async ({
    page
  }) => {
    await join(
      page,
      'pg-solo-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      'Solo'
    )
    await expect(page.getByTestId('undo')).toBeDisabled()

    // A tap leaves a dot.
    const [dx, dy] = await toScreen(page, 400, 400)
    await page.mouse.click(dx, dy)
    await expectInk(page, 400, 400).toBeGreaterThan(0)
    await expect(page.getByTestId('undo')).toBeEnabled()

    // Hand tool pans the view and leaves no ink.
    await page.getByTestId('tool-hand').click()
    await page.mouse.move(600, 500)
    await page.mouse.down()
    await page.mouse.move(500, 450, { steps: 5 })
    await page.mouse.up()
    expect(await viewOf(page)).toEqual({ x: 100, y: 50, zoom: 1 })
    await expectInk(page, 400, 400).toBeGreaterThan(0)
    expect(await inkAt(page, 550, 475)).toBe(0)

    // Wheel pans, ctrl+wheel zooms around the pointer.
    await page.mouse.move(640, 400)
    await page.mouse.wheel(0, 100)
    expect((await viewOf(page)).y).toBe(150)
    const before = await viewOf(page)
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -200)
    await page.keyboard.up('Control')
    const after = await viewOf(page)
    expect(after.zoom).toBeGreaterThan(before.zoom)
    const wx = before.x + 640 / before.zoom
    expect(after.x + 640 / after.zoom).toBeCloseTo(wx, 5)

    // Space on a focused toolbar button activates it (Space-to-pan only arms on the canvas).
    await page.getByTestId('tool-eraser').focus()
    await page.keyboard.press('Space')
    await expect(page.getByTestId('tool-eraser')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('tool-pen').click()

    // After clicking a toolbar button and then the canvas, Space pans instead of re-clicking.
    await page.getByTestId('tool-hand').click()
    await page.mouse.click(700, 600)
    await page.getByTestId('tool-pen').click()
    const [hx, hy] = await toScreen(page, 900, 500)
    await page.mouse.click(hx, hy) // a dot; also takes focus off the toolbar
    const panFrom = await viewOf(page)
    await page.keyboard.down('Space')
    await page.mouse.move(hx, hy)
    await page.mouse.down()
    await page.mouse.move(hx - 40, hy, { steps: 4 })
    await page.mouse.up()
    await page.keyboard.up('Space')
    expect((await viewOf(page)).x).toBeCloseTo(panFrom.x + 40 / panFrom.zoom, 5)
    await expect(page.getByTestId('tool-pen')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('ControlOrMeta+z') // remove the helper dot

    // Fit brings the dot into view; undo/redo via keyboard.
    await page.getByTestId('zoom-fit').click()
    await expectInk(page, 400, 400).toBeGreaterThan(0)
    await page.keyboard.press('ControlOrMeta+z')
    await expectInk(page, 400, 400).toBe(0)
    await expect(page.getByTestId('redo')).toBeEnabled()
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expectInk(page, 400, 400).toBeGreaterThan(0)

    // Save as PNG downloads a real image.
    await page.getByTestId('canvas-more').click()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('save-png').click()
    ])
    expect(download.suggestedFilename()).toMatch(/^pg-solo-.+\.png$/)
    const bytes = await (await download.createReadStream()).toArray()
    const buf = Buffer.concat(bytes)
    expect(buf.subarray(1, 4).toString()).toBe('PNG')
  })

  test('touch: one finger draws, two-finger pinch zooms without leaving ink', async ({
    browser,
    browserName
  }) => {
    // Multi-touch is dispatched through the Chrome DevTools Protocol.
    test.skip(browserName !== 'chromium', 'two-finger touch needs CDP (Chromium only)')
    const ctx = await phoneContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true
    })
    try {
      const page = await ctx.newPage()
      await join(
        page,
        'pg-touch-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        'Thumb'
      )
      const cdp = await ctx.newCDPSession(page)
      const touch = (type, points) =>
        cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: points.map(([x, y], id) => ({ x, y, id }))
        })

      // One finger: a stroke.
      await touch('touchStart', [[100, 400]])
      for (let i = 1; i <= 8; i++) await touch('touchMove', [[100 + i * 20, 400]])
      await touch('touchEnd', [])
      await expectInk(page, 180, 400).toBeGreaterThan(0)

      // A tap without movement leaves a dot.
      await touch('touchStart', [[300, 250]])
      await touch('touchEnd', [])
      await expectInk(page, 300, 250).toBeGreaterThan(0)

      // Two fingers spreading apart around (195, 600): zoom in, no new ink there.
      await touch('touchStart', [[175, 600]])
      await touch('touchStart', [
        [175, 600],
        [215, 600]
      ])
      for (let i = 1; i <= 8; i++) {
        await touch('touchMove', [
          [175 - i * 10, 600],
          [215 + i * 10, 600]
        ])
      }
      await touch('touchEnd', [])
      const v = await viewOf(page)
      expect(v.zoom).toBeGreaterThan(2)
      expect(await inkAt(page, v.x + 195 / v.zoom, v.y + 600 / v.zoom)).toBe(0)
      // The earlier stroke is still where it was in world space, and it is the only ink:
      // fitting the drawing frames exactly that stroke.
      await page.getByTestId('zoom-fit').click()
      await expectInk(page, 180, 400).toBeGreaterThan(0)
      const fit = await viewOf(page)
      expect(fit.y + 844 / 2 / fit.zoom).toBeCloseTo((250 + 400) / 2, 0)
    } finally {
      await ctx.close()
    }
  })
  test('colours, keys, synced undo, clear mine/everyone, cursors, shortcuts', async ({
    browser
  }) => {
    const room = 'pg-tools-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    const [ctxA, ctxB] = [await browser.newContext(), await browser.newContext()]
    try {
      const [a, b] = [await ctxA.newPage(), await ctxB.newPage()]
      await join(a, room, 'Ann')
      await join(b, room, 'Ben')
      await expect(a.getByTestId('room-status')).toHaveText('1 peer', {
        timeout: 30_000
      })

      // Empty canvas: nothing to clear.
      await a.getByTestId('canvas-more').click()
      await expect(a.getByTestId('clear-mine')).toBeDisabled()
      await expect(a.getByTestId('clear-all')).toBeDisabled()
      await a.keyboard.press('Escape')

      // Quick colour, then a palette colour (focus returns to the More button), then custom.
      await a.getByTestId('color-ff3b30').click()
      await stroke(a, [300, 300], [380, 300])
      await expect.poll(() => rgbaAt(b, 340, 300)).toEqual([255, 59, 48, 255])
      await a.getByTestId('color-more').click()
      await a.getByTestId('palette').getByRole('button', { name: 'Blue', exact: true }).click()
      await expect(a.getByTestId('palette')).toBeHidden()
      await expect(a.getByTestId('color-more')).toBeFocused()
      await a.getByTestId('color-more').click()
      await a.getByTestId('color-custom').fill('#123456')
      await a.keyboard.press('Escape')
      await stroke(a, [300, 360], [380, 360])
      await expect.poll(() => rgbaAt(b, 340, 360)).toEqual([0x12, 0x34, 0x56, 255])
      // My tile is dark in both themes: it shows the colour as ink on dark paper (lightened
      // enough to read), not the raw dark navy that would vanish on it.
      await expect(a.getByTestId('self-tool')).toHaveAttribute(
        'style',
        /color: rgb\(169, 203, 237\)/
      )

      // Brush ring follows the pointer; the other side sees a named cursor.
      const [mx, my] = await toScreen(a, 500, 500)
      await a.mouse.move(mx, my)
      await a.mouse.move(mx + 10, my + 5, { steps: 3 })
      await expect(a.getByTestId('brush-ring')).toBeVisible()
      await expect(b.getByTestId('remote-cursor')).toHaveCount(1)
      await expect(b.getByTestId('remote-cursor')).toContainText('Ann')

      // KeyE / KeyB switch tools; the eraser removes ink everywhere.
      await a.keyboard.press('e')
      await expect(a.getByTestId('tool-eraser')).toHaveAttribute('aria-pressed', 'true')
      await stroke(a, [340, 280], [340, 320], 8)
      await expectInk(b, 340, 300).toBe(0)
      await a.keyboard.press('b')
      await expect(a.getByTestId('tool-pen')).toHaveAttribute('aria-pressed', 'true')

      // Ctrl+Z undoes the erase on both peers.
      await a.keyboard.press('ControlOrMeta+z')
      await expectInk(b, 340, 300).toBeGreaterThan(0)

      // Ben draws; Ann's "Clear mine" only removes Ann's ink, on both sides; Redo restores it.
      await stroke(b, [600, 300], [680, 300])
      await expectInk(a, 640, 300).toBeGreaterThan(0)
      await a.getByTestId('canvas-more').click()
      await a.getByTestId('clear-mine').click()
      await expectInk(b, 340, 360).toBe(0)
      await expectInk(b, 640, 300).toBeGreaterThan(0)
      await a.getByTestId('redo').click()
      await expectInk(b, 340, 360).toBeGreaterThan(0)

      // Clear for everyone asks once more, then wipes both sides.
      await a.getByTestId('canvas-more').click()
      await a.getByTestId('clear-all').click()
      await expect(a.getByTestId('clear-all')).toContainText('Tap again')
      await expectInk(b, 640, 300).toBeGreaterThan(0)
      await a.getByTestId('clear-all').click()
      await expectInk(b, 640, 300).toBe(0)
      await expectInk(b, 340, 360).toBe(0)

      // Keyboard shortcuts: from the menu and with "?".
      await a.getByTestId('canvas-more').click()
      await a.getByTestId('shortcuts-open').click()
      await expect(a.getByTestId('shortcuts')).toBeVisible()
      await a.getByTestId('shortcuts-close').click()
      await expect(a.getByTestId('shortcuts')).toBeHidden()
      await a.locator('body').focus()
      await a.keyboard.press('Shift+Slash')
      await expect(a.getByTestId('shortcuts')).toBeVisible()
      await a.keyboard.press('Escape')
      await expect(a.getByTestId('shortcuts')).toBeHidden()
    } finally {
      await ctxA.close()
      await ctxB.close()
    }
  })

  test('ripple stays at the pointer; dark theme darkens the paper and lightens Ink', async ({
    browser
  }) => {
    // Wide screen: the palette hides the toolbar's colours only above 760px.
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await ctx.newPage()
    await join(
      page,
      'pg-dark-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      'Dee'
    )
    // Palette: the six toolbar colours are not repeated on wide screens.
    await page.getByTestId('color-more').click()
    await expect(
      page.getByTestId('palette').getByRole('button', { name: 'Red', exact: true })
    ).toBeHidden()
    await expect(
      page.getByTestId('palette').getByRole('button', { name: 'Blue', exact: true })
    ).toBeVisible()
    await page.keyboard.press('Escape')

    // The ripple ring is centred on the tap for its whole animation.
    const [sx, sy] = await toScreen(page, 400, 300)
    await page.evaluate(() => {
      window.__centres = new Promise((resolve) => {
        const out = []
        new MutationObserver((records, obs) => {
          for (const r of records) {
            for (const n of r.addedNodes) {
              if (!n.classList?.contains('ripple')) continue
              obs.disconnect()
              const t0 = performance.now()
              const tick = () => {
                const b = n.getBoundingClientRect()
                out.push([b.x + b.width / 2, b.y + b.height / 2])
                if (performance.now() - t0 < 300) requestAnimationFrame(tick)
                else resolve(out)
              }
              tick()
            }
          }
        }).observe(document.querySelector('.stage-overlay'), { childList: true })
      })
    })
    await page.mouse.click(sx, sy)
    for (const [cx, cy] of await page.evaluate(() => window.__centres)) {
      expect(Math.abs(cx - sx)).toBeLessThan(2)
      expect(Math.abs(cy - sy)).toBeLessThan(2)
    }

    // Light theme: black Ink on light paper.
    await page.getByTestId('room-info-toggle').click()
    await page.getByTestId('theme-light').click()
    await page.keyboard.press('Escape')
    await expect.poll(() => rgbaAt(page, 400, 300)).toEqual([11, 11, 15, 255])
    const paper = () =>
      page.getByTestId('stage').evaluate((el) => getComputedStyle(el).backgroundColor)
    expect(await paper()).toBe('rgb(247, 247, 248)')
    // Native controls (checkboxes, selects, scrollbars) follow the app theme, not the OS.
    const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)
    expect(await scheme()).toBe('light')
    // The chrome is frosted glass: the blur survives minification (prefixed and unprefixed).
    const blur = await page
      .locator('.toolbar')
      .evaluate((el) => getComputedStyle(el).backdropFilter)
    expect(blur).toContain('blur(')
    // The participant tiles' shadow is not clipped by their scrolling column.
    const strip = await page
      .locator('.people-strip')
      .evaluate((el) => [getComputedStyle(el).paddingBottom, getComputedStyle(el).overflowY])
    expect(strip).toEqual(['36px', 'auto'])

    // Dark theme from the room details: dark paper, Ink shown light; stored colour unchanged.
    await page.getByTestId('room-info-toggle').click()
    await page.getByTestId('theme-dark').click()
    await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    expect(await paper()).toBe('rgb(28, 28, 33)')
    expect(await scheme()).toBe('dark')
    await expect.poll(() => rgbaAt(page, 400, 300)).toEqual([217, 217, 221, 255])
    expect(await page.evaluate(() => localStorage.getItem('meshpost-theme'))).toBe('dark')

    // Auto follows the system and forgets the saved choice.
    await page.getByTestId('room-info-toggle').click()
    await page.getByTestId('theme-auto').click()
    await expect(page.getByTestId('theme-auto')).toHaveAttribute('aria-pressed', 'true')
    expect(await page.evaluate(() => localStorage.getItem('meshpost-theme'))).toBeNull()
    await ctx.close()
  })

  test('whole-stroke eraser removes only my touched strokes, for everyone, and undoes as one', async ({
    browser
  }) => {
    const room = 'pg-erase-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    try {
      const [a, b] = [await ctx.newPage(), await ctx.newPage()]
      await join(a, room, 'Ann')
      await join(b, room, 'Ben')
      await expect(a.getByTestId('room-status')).toHaveText('1 peer', {
        timeout: 30_000
      })
      await stroke(a, [150, 300], [350, 300])
      await stroke(a, [150, 400], [350, 400])
      await stroke(b, [150, 350], [350, 350])
      for (const p of [a, b]) {
        await expectInk(p, 170, 300).toBeGreaterThan(0)
        await expectInk(p, 170, 400).toBeGreaterThan(0)
        await expectInk(p, 170, 350).toBeGreaterThan(0)
      }

      // The eraser's second click opens its modes; whole strokes is remembered.
      await a.getByTestId('tool-eraser').click()
      await a.getByTestId('tool-eraser').click()
      await expect(a.getByTestId('eraser-menu')).toBeVisible()
      await a.getByTestId('eraser-strokes').click()
      await expect(a.getByTestId('eraser-menu')).toHaveCount(0)
      await expect(a.getByTestId('tool-eraser')).toHaveAttribute('data-mode', 'strokes')
      await expect(a.getByTestId('tool-eraser')).toBeFocused()

      // One swipe across all three lines: my two go entirely, Ben's stays.
      await stroke(a, [250, 280], [250, 420])
      for (const p of [a, b]) {
        await expectInk(p, 170, 300).toBe(0)
        await expectInk(p, 330, 400).toBe(0)
        expect(await inkAt(p, 250, 350)).toBeGreaterThan(0)
      }
      await expect(a.getByTestId('brush-ring')).toHaveClass(/whole/)

      // Undo puts both back for everyone in one step; redo removes them again.
      await a.getByTestId('undo').click()
      for (const p of [a, b]) {
        await expectInk(p, 170, 300).toBeGreaterThan(0)
        await expectInk(p, 330, 400).toBeGreaterThan(0)
      }
      await a.getByTestId('redo').click()
      for (const p of [a, b]) {
        await expectInk(p, 170, 300).toBe(0)
        await expectInk(p, 330, 400).toBe(0)
      }
      // Undo stays available even with none of my strokes on the board.
      await expect(a.getByTestId('undo')).toBeEnabled()

      // E toggles the mode while the eraser is active; the choice survives a reload.
      await a.keyboard.press('e')
      await expect(a.getByTestId('tool-eraser')).toHaveAttribute('data-mode', 'area')
      await a.keyboard.press('e')
      await a.reload()
      await expect(a.getByTestId('stage')).toHaveAttribute('data-view', /.+/)
      await expect(a.getByTestId('tool-eraser')).toHaveAttribute('data-mode', 'strokes')
    } finally {
      await ctx.close()
    }
  })
})
