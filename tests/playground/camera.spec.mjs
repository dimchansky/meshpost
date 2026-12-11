// Playground camera: dock button and menu (device, quality, flip), peer tiles with video,
// mirrored self view, hidden People pausing what peers send here, the stage (focus raises what
// a peer sends, the grid), the Connection stats panel, and the phone dock with six controls.
import { expect, test } from '@playwright/test'
import { phoneContext } from '../helpers/playground.mjs'
import { origin } from '../helpers/env.mjs'

const app = `${origin}/`

async function join(page, room, name) {
  await page.goto(app)
  await page.getByTestId('join-name').fill(name)
  await page.getByTestId('join-room').fill(room)
  await page.getByTestId('join-password').fill('cam-pass')
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('room')).toBeVisible()
}

/**
 * Two fake cameras (front/back): animated canvas streams whose settings report the device.
 * window.__rotateCameras(portrait) turns the live ones, as a phone held upright would.
 */
function fakeCameras() {
  const live = new Set()
  window.__rotateCameras = (portrait) => {
    for (const canvas of live) {
      const long = Math.max(canvas.width, canvas.height)
      const short = Math.min(canvas.width, canvas.height)
      canvas.width = portrait ? short : long
      canvas.height = portrait ? long : short
    }
  }
  const cams = [
    { deviceId: 'cam-front', label: 'Front Camera', facing: 'user', hue: 200 },
    { deviceId: 'cam-back', label: 'Back Camera', facing: 'environment', hue: 30 }
  ]
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      enumerateDevices: async () =>
        cams.map((c) => ({
          kind: 'videoinput',
          deviceId: c.deviceId,
          groupId: c.deviceId,
          label: c.label
        })),
      async getUserMedia(constraints) {
        const v = constraints?.video
        if (!v) throw new DOMException('no audio here', 'NotFoundError')
        const exactId = v.deviceId?.exact
        const exactFacing = v.facingMode?.exact
        if (exactId && !cams.some((c) => c.deviceId === exactId)) {
          throw new DOMException('gone', 'NotFoundError')
        }
        if (exactFacing && !cams.some((c) => c.facing === exactFacing)) {
          throw new DOMException('no such facing', 'OverconstrainedError')
        }
        const want = exactId ?? v.deviceId?.ideal
        const facing = exactFacing ?? v.facingMode?.ideal
        const cam =
          cams.find((c) => c.deviceId === want) ??
          (facing && cams.find((c) => c.facing === facing)) ??
          cams[0]
        const w = Math.min(v.width?.ideal ?? 1280, 1280)
        const h = Math.min(v.height?.ideal ?? 720, 720)
        const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h })
        live.add(canvas)
        const ctx = canvas.getContext('2d')
        let t = 0
        const timer = setInterval(() => {
          t++
          const { width: cw, height: ch } = canvas
          ctx.fillStyle = `hsl(${cam.hue} 60% 35%)`
          ctx.fillRect(0, 0, cw, ch)
          ctx.fillStyle = '#fff'
          ctx.fillRect((t * 7) % cw | 0, ch / 3, ch / 4, ch / 4)
        }, 40)
        const stream = canvas.captureStream(25)
        const track = stream.getVideoTracks()[0]
        const settings = track.getSettings.bind(track)
        track.getSettings = () => ({
          ...settings(),
          deviceId: cam.deviceId,
          facingMode: cam.facing,
          width: canvas.width,
          height: canvas.height,
          frameRate: 25
        })
        const stop = track.stop.bind(track)
        track.stop = () => {
          clearInterval(timer)
          live.delete(canvas)
          stop()
        }
        return stream
      }
    }
  })
}

/** The peer tile's video has decoded frames. */
async function tileHasVideo(page) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const v = document.querySelector('[data-testid="tile"] video')
          return v ? v.videoWidth : 0
        }),
      { timeout: 30_000 }
    )
    .toBeGreaterThan(0)
}

test('playground camera: on/off, menu, flip, peer video, panel pause, stage, stats', async ({
  browser,
  browserName
}) => {
  // Every step after "camera on" needs frames from the peer; WebKit on Linux sends no video RTP
  // (ADR-0002), and tests/lib/camera.spec.mjs covers its fail-closed path there.
  test.skip(
    browserName === 'webkit' && process.platform === 'linux',
    'WebKitGTK sends no video RTP'
  )
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(fakeCameras)
  const errors = []
  ctx.on('weberror', (e) => errors.push(String(e.error())))
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'pg-cam-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await expect(a.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })

    // Bob turns the camera on (V): green button, mirrored front preview, video on Alice's tile.
    const camBtn = b.getByTestId('camera')
    await expect(camBtn).toHaveAttribute('aria-pressed', 'false')
    await b.keyboard.press('v')
    await expect(camBtn).toHaveAttribute('aria-pressed', 'true')
    await expect(b.getByTestId('tile-self').locator('video')).toHaveClass(/mirrored/)
    await tileHasVideo(a)
    await expect(a.getByTestId('tile')).toHaveClass(/has-video/)

    // The menu lists both cameras and the qualities; flip shows the back camera unmirrored.
    await b.getByTestId('camera-chevron').click()
    const menu = b.getByRole('menu')
    await expect(menu.getByRole('menuitemradio', { name: 'Front Camera' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    await expect(menu.getByRole('menuitemradio', { name: '720p' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    await menu.getByRole('menuitem', { name: 'Flip camera' }).click()
    await expect(b.getByTestId('tile-self').locator('video')).not.toHaveClass(/mirrored/)
    expect(await b.evaluate(() => localStorage.getItem('meshpost-camera-device'))).toBeNull()

    // Quality is saved.
    await b.getByTestId('camera-chevron').click()
    await b.getByRole('menu').getByRole('menuitemradio', { name: '360p' }).click()
    expect(await b.evaluate(() => localStorage.getItem('meshpost-camera-quality'))).toBe('360p')

    // Bob's Connection stats: what he sends Alice, and her view of him from his side.
    await b.getByTestId('room-info-toggle').click()
    await b.getByTestId('stats-toggle').click()
    await b.keyboard.press('Escape')
    const sentLine = b.getByTestId('stats-video-sent')
    await expect(sentLine).toHaveText(/^Video ↑ \d+×\d+/, { timeout: 15_000 })

    // Alice hides People: her tile reports hidden, so Bob pauses the video sent to her.
    const peopleView = async (which) => {
      await a.getByTestId('people-toggle').click()
      await a.getByTestId('people-view-' + which).click()
    }
    await peopleView('hidden')
    await expect(a.getByTestId('people')).toBeHidden()
    await expect(sentLine).toHaveText('Video ↑ paused: they are not showing you', {
      timeout: 15_000
    })
    await peopleView('sidebar')
    await expect(sentLine).toHaveText(/^Video ↑ \d+×\d+/, { timeout: 15_000 })

    // Tapping Bob's tile puts him in focus on the stage: the larger view raises what Bob sends
    // Alice (360p capture: a 228px tile gets half of 640, the stage all of it), and it drops
    // back once the stage closes.
    const sentWidth = async () =>
      Number((await sentLine.textContent()).match(/^Video ↑ (\d+)×/)?.[1] ?? 0)
    await expect.poll(sentWidth, { timeout: 15_000 }).toBeLessThanOrEqual(320)
    await a.getByTestId('tile').click()
    const stage = a.getByTestId('people-stage')
    await expect(stage).toHaveAttribute('data-layout', 'focus')
    const main = a.getByTestId('stage-main')
    await expect
      .poll(() => main.locator('video').evaluate((v) => v.videoWidth), { timeout: 15_000 })
      .toBeGreaterThan(0)
    await expect.poll(sentWidth, { timeout: 15_000 }).toBeGreaterThan(320)
    // The grid shows everyone: Bob's video, and Alice herself (camera off: her avatar).
    await a.keyboard.press('g')
    await expect(stage).toHaveAttribute('data-layout', 'grid')
    await expect(a.getByTestId('stage-tile')).toHaveCount(2)
    await expect(a.getByTestId('stage-tile').locator('video')).toHaveCount(1)
    await a.keyboard.press('g')
    await expect(stage).toHaveCount(0)
    // The dock stays usable over the stage, and a menu takes Escape before the stage.
    await a.getByTestId('tile').click()
    await a.getByTestId('camera-chevron').click()
    await expect(a.getByRole('menu')).toBeVisible()
    await a.keyboard.press('Escape')
    await expect(a.getByRole('menu')).toHaveCount(0)
    await expect(stage).toBeVisible()
    await a.getByTestId('stage-close').click()
    await expect(stage).toHaveCount(0)
    await expect.poll(sentWidth, { timeout: 15_000 }).toBeLessThanOrEqual(320)
    // Focus goes back to the tile that opened it.
    await a.getByTestId('tile').click()
    await expect(a.getByTestId('stage-close')).toBeFocused()
    await a.keyboard.press('Escape')
    await expect(stage).toHaveCount(0)
    await expect(a.getByTestId('tile')).toBeFocused()

    // Bob turns the camera off: Alice's tile falls back to the avatar.
    await camBtn.click()
    await expect(camBtn).toHaveAttribute('aria-pressed', 'false')
    await expect(a.getByTestId('tile')).not.toHaveClass(/has-video/, { timeout: 15_000 })
    await expect(a.getByTestId('tile').locator('video')).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    await ctx.close()
  }
})

test('playground camera: six dock controls fit a 360px phone without overlapping', async ({
  browser
}) => {
  const ctx = await phoneContext(browser, {
    viewport: { width: 360, height: 740 },
    hasTouch: true
  })
  await ctx.addInitScript(fakeCameras)
  const a = await ctx.newPage()
  try {
    await join(a, 'pg-cam-phone-' + Date.now().toString(36), 'Alice')
    const dock = await a.getByTestId('call-dock').boundingBox()
    expect(dock.x).toBeGreaterThanOrEqual(0)
    expect(dock.x + dock.width).toBeLessThanOrEqual(360)
    // Buttons in order, and each chevron's hit area (its ::before) up to the next button.
    const { buttons, chevrons } = await a.evaluate(() => {
      const rect = (el, name) => {
        const r = el.getBoundingClientRect()
        return { name, x: r.x, w: r.width }
      }
      return {
        buttons: [...document.querySelectorAll('.call-dock .call-btn')].map((el) =>
          rect(el, el.getAttribute('aria-label'))
        ),
        chevrons: [...document.querySelectorAll('.call-dock .mic-chevron')].map((el) => {
          const r = el.getBoundingClientRect()
          const s = getComputedStyle(el, '::before')
          const name = el.getAttribute('aria-label')
          return {
            name,
            left: r.left + parseFloat(s.left),
            right: r.right - parseFloat(s.right)
          }
        })
      }
    })
    expect(buttons).toHaveLength(6)
    expect(chevrons).toHaveLength(2)
    for (const b of buttons) {
      expect(b.w, b.name).toBeGreaterThanOrEqual(44)
      expect(b.x, b.name).toBeGreaterThanOrEqual(0)
      expect(b.x + b.w, b.name).toBeLessThanOrEqual(360)
    }
    for (let i = 1; i < buttons.length; i++) {
      expect(buttons[i].x, buttons[i].name).toBeGreaterThanOrEqual(
        buttons[i - 1].x + buttons[i - 1].w
      )
    }
    for (const c of chevrons) {
      const next = buttons.find((b) => b.x > c.left + 12)
      expect(next, c.name).toBeTruthy()
      expect(c.right, c.name).toBeLessThanOrEqual(next.x)
    }
  } finally {
    await ctx.close()
  }
})

test('playground camera: a landscape frame fills its tile, a portrait one shows whole', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(fakeCameras)
  const room = 'pg-camfit-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  try {
    const page = await ctx.newPage()
    await join(page, room, 'Alice')
    await page.getByTestId('camera').click()
    const video = page.getByTestId('tile-self').locator('video')
    const fit = () => video.evaluate((v) => getComputedStyle(v).objectFit)

    // A laptop camera: the frame fills the 16:9 tile.
    await expect(video).toHaveAttribute('data-frame', 'landscape')
    await expect.poll(() => video.evaluate((v) => v.videoWidth)).toBeGreaterThan(0)
    expect(await fit()).toBe('cover')

    // Held upright, the frame is shown whole instead of a strip of it, and back again.
    await page.evaluate(() => window.__rotateCameras(true))
    await expect(video).toHaveAttribute('data-frame', 'portrait')
    expect(await fit()).toBe('contain')
    await page.evaluate(() => window.__rotateCameras(false))
    await expect(video).toHaveAttribute('data-frame', 'landscape')
    expect(await fit()).toBe('cover')
  } finally {
    await ctx.close()
  }
})
