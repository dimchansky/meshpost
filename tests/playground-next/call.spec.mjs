// Playground-next call dock and participants: phone-style mic (start / mute / device menu /
// turn off), KeyM, sound off, per-peer volume and mute, connection card with RPC ping, rename,
// and the phone layout.
import { expect, test } from '@playwright/test'
import { origin } from '../helpers/env.mjs'

const next = `${origin}/next`

async function join(page, room, name) {
  await page.goto(next)
  await page.getByTestId('join-name').fill(name)
  await page.getByTestId('join-room').fill(room)
  await page.getByTestId('join-password').fill('call-pass')
  await page.getByTestId('join-submit').click()
  await expect(page.getByTestId('room')).toBeVisible()
}

/** Fake microphones: a live oscillator stream per device, with a stable deviceId per track. */
function fakeMics() {
  const devices = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default - Built-in Mic', groupId: 'g0' },
    { kind: 'audioinput', deviceId: 'builtin-mic', label: 'Built-in Mic', groupId: 'g0' },
    { kind: 'audioinput', deviceId: 'usb-mic', label: 'USB Podcast Mic', groupId: 'g1' }
  ]
  window.__micRequests = []
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      enumerateDevices: async () => devices,
      async getUserMedia(c) {
        const id = c?.audio?.deviceId?.exact ?? 'builtin-mic'
        window.__micRequests.push(id)
        const ctx = new AudioContext()
        const osc = ctx.createOscillator()
        const dest = ctx.createMediaStreamDestination()
        osc.connect(dest)
        osc.start()
        const track = dest.stream.getAudioTracks()[0]
        track.getSettings = () => ({ deviceId: id })
        return dest.stream
      }
    }
  })
}

test('next call: mic states, device menu, KeyM, sound, per-peer volume/mute, ping, rename, leave', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(fakeMics)
  const errors = []
  ctx.on('weberror', (e) => errors.push(String(e.error())))
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'next-call-' + Date.now().toString(36)
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob Builder')
    await expect(a.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await expect(b.getByTestId('tile').getByText('Alice')).toBeVisible()
    await expect(a.getByTestId('tile-self')).toContainText('Alice')
    await expect(a.getByTestId('people-toggle')).toHaveAccessibleName('People (2)')

    // Mic starts off. Tap → live; M → muted; M → live.
    const mic = a.getByTestId('mic')
    await expect(mic).toHaveAttribute('data-state', 'off')
    await mic.click()
    await expect(mic).toHaveAttribute('data-state', 'live')
    await expect(a.getByTestId('call-notice')).toHaveText('Microphone on')
    await a.keyboard.press('m')
    await expect(mic).toHaveAttribute('data-state', 'muted')
    await expect(mic).toHaveAccessibleName('Unmute microphone (M)')
    await a.keyboard.press('m')
    await expect(mic).toHaveAttribute('data-state', 'live')

    // B hears A: A's tile on B turns live.
    const aOnB = b.getByTestId('tile')
    await expect(aOnB).toHaveAttribute('data-audio', 'live', { timeout: 30_000 })

    // Device menu: System default + the two real devices (the `default` alias is hidden).
    await a.getByTestId('mic-chevron').click()
    const menu = a.getByTestId('mic-menu')
    await expect(menu.getByRole('menuitemradio')).toHaveCount(3)
    await expect(menu.getByRole('menuitemradio', { name: 'System default' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    await expect(menu.getByRole('menuitemradio', { name: 'Built-in Mic' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    await menu.getByRole('menuitemradio', { name: 'USB Podcast Mic' }).click()
    await expect(menu).toHaveCount(0)
    await expect
      .poll(() => a.evaluate(() => localStorage.getItem('meshpost-mic-device')))
      .toBe('usb-mic')
    await a.getByTestId('mic-chevron').click()
    await expect(menu.getByRole('menuitemradio', { name: 'USB Podcast Mic' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    // Keyboard: focus lands on the checked item, arrows move, Escape returns to the chevron.
    await expect(menu.getByRole('menuitemradio', { name: 'USB Podcast Mic' })).toBeFocused()
    await a.keyboard.press('ArrowDown')
    await expect(a.getByTestId('mic-off')).toBeFocused()
    await a.keyboard.press('Home')
    await expect(menu.getByRole('menuitemradio', { name: 'System default' })).toBeFocused()
    await a.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(a.getByTestId('mic-chevron')).toBeFocused()
    await expect(mic).toHaveAttribute('data-state', 'live')
    await a.getByTestId('mic-chevron').click()
    await a.getByTestId('mic-off').click()
    await expect(mic).toHaveAttribute('data-state', 'off')
    await expect(a.getByTestId('call-notice')).toHaveText('Microphone off')
    // Restarting uses the remembered device.
    await mic.click()
    await expect(mic).toHaveAttribute('data-state', 'live')
    expect(await a.evaluate(() => window.__micRequests.at(-1))).toBe('usb-mic')

    // B: per-peer card with volume, mute, connection facts and RPC ping.
    await aOnB.click()
    const card = b.getByTestId('peer-card')
    await expect(card).toContainText('Alice')
    await expect(b.getByTestId('peer-facts')).toContainText(/Direct P2P|Connected/, {
      timeout: 15_000
    })
    await b.getByTestId('peer-volume').fill('40')
    await expect(b.getByTestId('peer-volume-value')).toHaveText('40%')
    await b.getByTestId('peer-mute').click()
    await expect(b.getByTestId('peer-mute')).toHaveAttribute('aria-pressed', 'true')
    await expect(aOnB).toHaveAttribute('data-audio', 'muted')
    await b.getByTestId('peer-mute').click()
    await expect(aOnB).toHaveAttribute('data-audio', 'live')
    await expect(b.getByTestId('peer-volume-value')).toHaveText('40%')
    await b.getByTestId('peer-ping').click()
    await expect(b.getByTestId('peer-facts')).toContainText(
      /RPC ping \d+ ms \(clock Δ [+-]?\d+ ms\)/
    )
    await b.getByTestId('peer-card-close').click()
    await expect(card).toHaveCount(0)

    // Sound off on B (deafen) and back.
    await b.getByTestId('speaker').click()
    await expect(b.getByTestId('speaker')).toHaveAttribute('aria-pressed', 'true')
    await b.getByTestId('speaker').click()
    await expect(b.getByTestId('speaker')).toHaveAttribute('aria-pressed', 'false')

    // Rename A; B sees the new name. Escape cancels an edit.
    await a.getByTestId('tile-self').click()
    await a.getByTestId('rename-input').fill('Alice Cooper')
    await a.keyboard.press('Escape')
    await expect(a.getByTestId('tile-self')).toContainText('Alice')
    await a.getByTestId('tile-self').click()
    await a.getByTestId('rename-input').fill('Alice Cooper')
    await a.getByTestId('rename-save').click()
    await expect(a.getByTestId('tile-self')).toContainText('Alice Cooper')
    await expect(b.getByTestId('tile')).toContainText('Alice Cooper')

    // People toggle hides and shows the strip.
    await b.getByTestId('people-toggle').click()
    await expect(b.getByTestId('people')).toHaveCount(0)
    await b.getByTestId('people-toggle').click()
    await expect(b.getByTestId('people')).toBeVisible()

    // Leave is two-step while someone is here.
    await a.getByTestId('leave').click()
    await expect(a.getByTestId('room')).toBeVisible()
    await a.getByTestId('leave').click()
    await expect(a.getByTestId('join-form')).toBeVisible()
    await expect(b.getByTestId('tile')).toHaveCount(0, { timeout: 15_000 })
    // Rejoining starts clean: no stale toast, mic off, remembered device used on start.
    await join(a, room, 'Alice Cooper')
    await expect(a.getByTestId('call-notice')).toHaveText('')
    await expect(a.getByTestId('mic')).toHaveAttribute('data-state', 'off')
    await a.getByTestId('mic').click()
    await expect(a.getByTestId('call-notice')).toHaveText('Microphone on')
    expect(await a.evaluate(() => window.__micRequests.at(-1))).toBe('usb-mic')
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await a.getByTestId('leave').click()
    await a.getByTestId('leave').click()
    await expect(b.getByTestId('tile')).toHaveCount(0, { timeout: 15_000 })
    // Alone with an empty canvas: one tap leaves.
    await b.getByTestId('leave').click()
    await expect(b.getByTestId('join-form')).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    await ctx.close()
  }
})

test('next call: saved microphone that is gone falls back to default with a notice', async ({
  browser
}) => {
  const ctx = await browser.newContext()
  await ctx.addInitScript(fakeMics)
  await ctx.addInitScript(() => {
    const gUM = navigator.mediaDevices.getUserMedia
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (c?.audio?.deviceId?.exact === 'gone-mic') {
        window.__micRequests.push('gone-mic')
        throw new DOMException('Gone', 'OverconstrainedError')
      }
      return gUM(c)
    }
    localStorage.setItem('meshpost-mic-device', 'gone-mic')
  })
  const page = await ctx.newPage()
  try {
    await join(page, 'next-call-gone-' + Date.now().toString(36), 'Solo')
    await page.getByTestId('mic').click()
    await expect(page.getByTestId('mic')).toHaveAttribute('data-state', 'live')
    await expect(page.getByTestId('call-notice')).toHaveText(
      'Saved microphone unavailable; using default'
    )
    expect(await page.evaluate(() => localStorage.getItem('meshpost-mic-device'))).toBeNull()
    expect(await page.evaluate(() => window.__micRequests)).toEqual(['gone-mic', 'builtin-mic'])
  } finally {
    await ctx.close()
  }
})

test('next call: a saved microphone that exists is used on join', async ({ browser }) => {
  const ctx = await browser.newContext()
  await ctx.addInitScript(fakeMics)
  await ctx.addInitScript(() => localStorage.setItem('meshpost-mic-device', 'usb-mic'))
  const page = await ctx.newPage()
  try {
    await join(page, 'next-call-saved-' + Date.now().toString(36), 'Solo')
    await page.getByTestId('mic').click()
    await expect(page.getByTestId('call-notice')).toHaveText('Microphone on')
    expect(await page.evaluate(() => window.__micRequests)).toEqual(['usb-mic'])
    expect(await page.evaluate(() => localStorage.getItem('meshpost-mic-device'))).toBe('usb-mic')
  } finally {
    await ctx.close()
  }
})

test('next call: phone layout keeps chrome from overlapping', async ({ browser }) => {
  const ctx = await browser.newContext({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true
  })
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'next-call-phone-' + Date.now().toString(36)
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await expect(a.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    const box = async (id) => a.getByTestId(id).boundingBox()
    const [chip, toolbar, people, dock, zoom] = await Promise.all(
      ['room-chip', 'toolbar', 'people', 'call-dock', 'zoom'].map(box)
    )
    const overlaps = (p, q) =>
      p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height
    const all = { chip, toolbar, people, dock, zoom }
    for (const [n1, b1] of Object.entries(all)) {
      expect(b1, n1).not.toBeNull()
      expect(b1.x, n1).toBeGreaterThanOrEqual(0)
      expect(b1.x + b1.width, n1).toBeLessThanOrEqual(375)
      expect(b1.y + b1.height, n1).toBeLessThanOrEqual(812)
      for (const [n2, b2] of Object.entries(all)) {
        if (n1 < n2) expect(overlaps(b1, b2), `${n1} overlaps ${n2}`).toBe(false)
      }
    }
    // Tiles keep the avatar clear of the name bar.
    const tile = a.getByTestId('tile')
    const avatar = await tile.locator('.tile-avatar').boundingBox()
    const bar = await tile.locator('.tile-bar').boundingBox()
    expect(avatar.y + avatar.height).toBeLessThanOrEqual(bar.y + 1)
    // Toolbar popovers draw above the participant strip.
    await a.getByTestId('color-more').click()
    const palette = a.getByTestId('palette')
    await expect(palette).toBeVisible()
    const pb = await palette.boundingBox()
    const peopleBox = await a.getByTestId('people').boundingBox()
    const y = Math.max(pb.y, peopleBox.y) + 4
    const hit = await a.evaluate(
      ([x, yy]) => Boolean(document.elementFromPoint(x, yy)?.closest('[data-testid="palette"]')),
      [pb.x + pb.width / 2, y]
    )
    expect(hit).toBe(true)
  } finally {
    await ctx.close()
  }
})
