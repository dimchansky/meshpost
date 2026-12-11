// Playground call dock and participants: phone-style mic (start / mute / device menu /
// turn off), KeyM, sound off, the stage (focus with per-peer volume and mute, grid, People
// menu), Connection stats with RPC ping, rename, and the phone layout.
import { expect, test } from '@playwright/test'
import { phoneContext } from '../helpers/playground.mjs'
import { origin } from '../helpers/env.mjs'

const app = `${origin}/`

async function join(page, room, name) {
  await page.goto(app)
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

test('playground call: mic states, device menu, KeyM, sound, stage, per-peer volume/mute, stats, rename, leave', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(fakeMics)
  const errors = []
  ctx.on('weberror', (e) => errors.push(String(e.error())))
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'pg-call-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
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
    await expect(a.getByTestId('call-notice')).toHaveText('Muted') // the toast follows the mic
    await a.keyboard.press('m')
    await expect(mic).toHaveAttribute('data-state', 'live')
    await expect(a.getByTestId('call-notice')).toHaveText('Unmuted')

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

    // B: tapping Alice's tile opens the stage with her in focus; her controls sit underneath.
    await aOnB.click()
    const stageB = b.getByTestId('people-stage')
    await expect(stageB).toHaveAttribute('data-layout', 'focus')
    await expect(b.getByTestId('stage-main')).toHaveAttribute('aria-label', /^Alice/)
    await expect(b.getByTestId('stage-close')).toBeFocused()
    await expect(b.getByTestId('people')).toBeHidden()
    await expect(b.getByTestId('toolbar')).toBeHidden()
    await b.getByTestId('peer-volume').fill('40')
    await expect(b.getByTestId('peer-volume-value')).toHaveText('40%')
    await b.getByTestId('peer-mute').click()
    await expect(b.getByTestId('peer-mute')).toHaveAttribute('aria-pressed', 'true')
    await expect(aOnB).toHaveAttribute('data-audio', 'muted')
    await b.getByTestId('peer-mute').click()
    await expect(aOnB).toHaveAttribute('data-audio', 'live')
    await expect(b.getByTestId('peer-volume-value')).toHaveText('40%')
    // "Message privately" opens the chat over the stage; Escape there closes only the chat.
    await b.getByTestId('peer-message').click()
    await expect(b.getByTestId('chat-input')).toHaveAccessibleName('Private message to Alice')
    await b.getByTestId('chat-input').focus()
    await b.keyboard.press('Escape')
    await expect(b.getByTestId('chat-panel')).toHaveCount(0)
    await expect(stageB).toBeVisible()
    // The next Escape closes the stage and, as everywhere, disarms an armed Leave.
    await b.getByTestId('leave').click()
    await expect(b.getByTestId('leave')).toHaveAccessibleName('Confirm leave')
    await b.keyboard.press('Escape')
    await expect(stageB).toHaveCount(0)
    await expect(b.getByTestId('leave')).toHaveAccessibleName('Leave room')
    await aOnB.click()
    await expect(stageB).toHaveAttribute('data-layout', 'focus')
    // G shows everyone; tapping a tile there focuses that person; Escape goes back to the canvas.
    await b.keyboard.press('g')
    await expect(stageB).toHaveAttribute('data-layout', 'grid')
    await expect(b.getByTestId('stage-tile')).toHaveCount(2)
    await b.getByTestId('stage-tile').filter({ hasText: 'Alice' }).click()
    await expect(stageB).toHaveAttribute('data-layout', 'focus')
    await b.keyboard.press('Escape')
    await expect(stageB).toHaveCount(0)
    await expect(aOnB).toBeFocused()
    await expect(b.getByTestId('people')).toBeVisible()

    // Connection stats (Room details → Diagnostics): the link, data, and an RPC ping.
    await b.getByTestId('room-info-toggle').click()
    await b.getByTestId('stats-toggle').click()
    await b.keyboard.press('Escape')
    const statsAlice = b.getByTestId('stats-peer')
    await expect(statsAlice.getByTestId('stats-link')).toContainText(/Direct P2P|Connected/, {
      timeout: 15_000
    })
    await expect(statsAlice.getByTestId('stats-audio-received')).toContainText(/Audio ↓ \d+ kbps/, {
      timeout: 15_000
    })
    await statsAlice.getByTestId('stats-ping').click()
    await expect(statsAlice.getByTestId('stats-ping-result')).toHaveText(
      /RPC ping \d+ ms · clock Δ [+-]?\d+ ms/
    )
    await b.getByTestId('stats-close').click()
    await expect(b.getByTestId('stats')).toHaveCount(0)

    // Sound off on B (deafen) and back.
    await b.getByTestId('speaker').click()
    await expect(b.getByTestId('speaker')).toHaveAttribute('aria-pressed', 'true')
    await b.getByTestId('speaker').click()
    await expect(b.getByTestId('speaker')).toHaveAttribute('aria-pressed', 'false')

    // Rename A from her own tile, on the stage; B sees the new name. Escape cancels an edit.
    await a.getByTestId('tile-self').click()
    await expect(a.getByTestId('stage-main')).toHaveAttribute('aria-label', /\(you\)/)
    await a.getByTestId('rename').click()
    await a.getByTestId('rename-input').fill('Alice Cooper')
    await a.keyboard.press('Escape')
    await expect(a.getByTestId('rename-input')).toHaveCount(0)
    await expect(a.getByTestId('people-stage')).toBeVisible()
    await expect(a.getByTestId('rename')).toBeFocused()
    await a.getByTestId('rename').click()
    await a.getByTestId('rename-input').fill('Alice Cooper')
    // Save and Cancel are text pills whose labels fit (not squeezed into round icon buttons).
    for (const id of ['rename-save', 'rename-cancel']) {
      const fits = await a
        .getByTestId(id)
        .evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientWidth > el.clientHeight)
      expect(fits, id).toBe(true)
    }
    await a.getByTestId('rename-save').click()
    await expect(a.getByTestId('stage-controls')).toContainText('Alice Cooper (you)')
    await a.getByTestId('stage-close').click()
    await expect(a.getByTestId('tile-self')).toContainText('Alice Cooper')
    await expect(b.getByTestId('tile')).toContainText('Alice Cooper')

    // The People menu: beside the canvas, full screen, or hidden.
    const view = async (page, which) => {
      await page.getByTestId('people-toggle').click()
      await page.getByTestId('people-view-' + which).click()
    }
    await view(b, 'hidden')
    await expect(b.getByTestId('people')).toBeHidden()
    await view(b, 'grid')
    await expect(b.getByTestId('people-stage')).toHaveAttribute('data-layout', 'grid')
    await view(b, 'sidebar')
    await expect(b.getByTestId('people-stage')).toHaveCount(0)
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

test('playground call: saved microphone that is gone falls back to default with a notice', async ({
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
    await join(
      page,
      'pg-call-gone-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      'Solo'
    )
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

test('playground call: a saved microphone that exists is used on join', async ({ browser }) => {
  const ctx = await browser.newContext()
  await ctx.addInitScript(fakeMics)
  await ctx.addInitScript(() => localStorage.setItem('meshpost-mic-device', 'usb-mic'))
  const page = await ctx.newPage()
  try {
    await join(
      page,
      'pg-call-saved-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      'Solo'
    )
    await page.getByTestId('mic').click()
    await expect(page.getByTestId('call-notice')).toHaveText('Microphone on')
    expect(await page.evaluate(() => window.__micRequests)).toEqual(['usb-mic'])
    expect(await page.evaluate(() => localStorage.getItem('meshpost-mic-device'))).toBe('usb-mic')
  } finally {
    await ctx.close()
  }
})

test('playground call: phone layout keeps chrome from overlapping', async ({ browser }) => {
  const ctx = await phoneContext(browser, {
    viewport: { width: 375, height: 812 },
    hasTouch: true
  })
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'pg-call-phone-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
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

test('playground call: audio elements follow controls, autoplay unlock, typing, verified ID', async ({
  browser
}) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(fakeMics)
  await ctx.addInitScript(() => {
    // Autoplay is blocked until the page "allows" it (stands in for a user gesture policy).
    window.__allowPlay = false
    Object.defineProperty(HTMLMediaElement.prototype, 'autoplay', { get: () => false, set() {} })
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      if (!window.__allowPlay) {
        // A refused element stays paused, even one the engine started by itself.
        this.pause()
        return Promise.reject(new DOMException('blocked', 'NotAllowedError'))
      }
      return play.call(this)
    }
    // WebKitGTK starts a MediaStream <audio> by itself, bypassing play(): hold it paused and
    // hide its play/playing events, undoing a start that a blocking browser would refuse.
    for (const type of ['play', 'playing']) {
      window.addEventListener(
        type,
        (e) => {
          if (window.__allowPlay) return
          e.stopImmediatePropagation()
          e.target.pause()
        },
        { capture: true }
      )
    }
  })
  const a = await ctx.newPage()
  const b = await ctx.newPage()
  const room = 'pg-call2-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  try {
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })

    // The device menu works before the mic was ever on, and picking a device does not start it.
    await a.getByTestId('mic-chevron').click()
    await a.getByTestId('mic-menu').getByRole('menuitemradio', { name: 'USB Podcast Mic' }).click()
    await expect(a.getByTestId('mic')).toHaveAttribute('data-state', 'off')
    expect(await a.evaluate(() => window.__micRequests.length)).toBe(0)

    // M is ignored while typing in chat.
    await a.getByTestId('chat-toggle').click()
    await a.getByTestId('chat-input').fill('')
    await a.getByTestId('chat-input').press('m')
    await expect(a.getByTestId('chat-input')).toHaveValue('m')
    await expect(a.getByTestId('mic')).toHaveAttribute('data-state', 'off')
    await a.getByTestId('chat-input').fill('')
    await a.getByTestId('chat-toggle').click()

    await a.getByTestId('mic').click()
    await expect(a.getByTestId('mic')).toHaveAttribute('data-state', 'live')

    // B's browser blocks autoplay: a "Tap to enable sound" button appears and unlocks it.
    const unlock = b.getByTestId('audio-unlock')
    await expect(unlock).toBeVisible({ timeout: 30_000 })
    // Playback is allowed only from the tap itself.
    await b.evaluate(() =>
      document.addEventListener('pointerdown', () => (window.__allowPlay = true), {
        capture: true,
        once: true
      })
    )
    await unlock.click()
    await expect(unlock).toHaveCount(0)
    await expect(b.getByTestId('tile')).toHaveAttribute('data-audio', 'live')

    // The <audio> element follows the per-peer volume, mute and sound-off controls.
    const audio = () =>
      b.evaluate(() => {
        const el = [...document.querySelectorAll('audio')].find((x) => x.srcObject)
        return el && { volume: Math.round(el.volume * 100), muted: el.muted, paused: el.paused }
      })
    await expect.poll(audio).toMatchObject({ volume: 100, muted: false, paused: false })
    await b.getByTestId('tile').click()
    await b.getByTestId('peer-volume').fill('30')
    await expect.poll(audio).toMatchObject({ volume: 30 })
    await b.getByTestId('peer-mute').click()
    await expect.poll(audio).toMatchObject({ muted: true })
    await b.getByTestId('peer-mute').click()
    await expect.poll(audio).toMatchObject({ muted: false, volume: 30 })
    await b.getByTestId('speaker').click()
    await expect.poll(audio).toMatchObject({ muted: true })
    await b.getByTestId('speaker').click()
    await expect.poll(audio).toMatchObject({ muted: false })

    // A verified identity under her name on the stage; data traffic in Connection stats.
    const verified = b.getByTestId('stage-controls').getByText(/Verified [\w-]{8}/)
    await expect(verified).toBeVisible({ timeout: 15_000 })
    const id = (await verified.textContent()).replace('Verified', '').trim()
    await b.getByTestId('stage-close').click()
    await b.getByTestId('room-info-toggle').click()
    await b.getByTestId('stats-toggle').click()
    await b.keyboard.press('Escape')
    await expect(b.getByTestId('stats-data')).toContainText(/Data ↑ \d.* ↓ \d/, {
      timeout: 15_000
    })
    await expect(b.getByTestId('stats-peer').locator('.stats-id')).toContainText(id)
    await b.getByTestId('stats-close').click()

    // Turning the mic off ends the capture track (the OS indicator goes away).
    await a.evaluate(() => {
      const gum = navigator.mediaDevices.getUserMedia
      window.__tracks = []
      navigator.mediaDevices.getUserMedia = async (c) => {
        const s = await gum(c)
        window.__tracks.push(...s.getTracks())
        return s
      }
    })
    await a.getByTestId('mic').click() // live -> muted
    await a.getByTestId('mic-chevron').click()
    await a.getByTestId('mic-off').click()
    await a.getByTestId('mic').click()
    await expect(a.getByTestId('mic')).toHaveAttribute('data-state', 'live')
    await a.getByTestId('mic-chevron').click()
    await a.getByTestId('mic-off').click()
    await expect
      .poll(() => a.evaluate(() => window.__tracks.map((t) => t.readyState)))
      .toEqual(['ended'])

    // A reloads: same verified ID on B, and no ghost tile for the old session.
    await a.reload()
    await expect(a.getByTestId('room')).toBeVisible()
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await expect(b.getByTestId('room-status')).toHaveText('1 peer', { timeout: 30_000 })
    await b.getByTestId('tile').click()
    await expect(b.getByTestId('stage-controls')).toContainText(id, { timeout: 15_000 })
    await b.waitForTimeout(1500)
    await expect(b.getByTestId('tile')).toHaveCount(1)
  } finally {
    await ctx.close()
  }
})

/**
 * iOS Safari audio rules: the AudioContext starts "interrupted" and resume() outside a real
 * activation (touchend/click) stays pending forever; play() rejects until then. pointerdown is
 * not an activation.
 */
function iosAudioGate() {
  const origPlay = HTMLMediaElement.prototype.play
  const origResume = AudioContext.prototype.resume
  const origStateDesc = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'state')

  window.__iosArmGate = false
  window.__inIosGesture = false
  window.__ctxUnlocked = false
  window.__mediaUnlocked = false
  window.__playAttempts = 0
  window.__resumeCalls = 0
  const pendingResumes = []
  const trackedContexts = new Set()

  const enterIosGesture = () => {
    if (!window.__iosArmGate) return
    window.__inIosGesture = true
    queueMicrotask(() => {
      window.__inIosGesture = false
    })
  }

  // Register BEFORE app scripts so touchend/click open a synchronous gesture window,
  // while pointerdown deliberately does NOT open a gesture window on iOS Safari.
  window.addEventListener('touchend', enterIosGesture, { capture: true })
  window.addEventListener('click', enterIosGesture, { capture: true })

  Object.defineProperty(BaseAudioContext.prototype, 'state', {
    configurable: true,
    get() {
      trackedContexts.add(this)
      if (!window.__ctxUnlocked) return 'interrupted'
      return origStateDesc ? origStateDesc.get.call(this) : 'running'
    }
  })

  AudioContext.prototype.resume = function (...args) {
    trackedContexts.add(this)
    window.__resumeCalls++
    if (!window.__ctxUnlocked && !window.__inIosGesture) {
      return new Promise((resolve) => {
        pendingResumes.push(() => {
          void origResume.apply(this, args).then(resolve, resolve)
        })
      })
    }
    if (!window.__ctxUnlocked) {
      window.__ctxUnlocked = true
      queueMicrotask(() => {
        for (const ctx of trackedContexts) {
          try {
            ctx.dispatchEvent(new Event('statechange'))
          } catch {
            // ignore
          }
        }
        while (pendingResumes.length > 0) pendingResumes.shift()()
      })
    }
    return origResume.apply(this, args)
  }

  HTMLMediaElement.prototype.play = function (...args) {
    window.__playAttempts++
    if (!window.__mediaUnlocked && !window.__inIosGesture) {
      this.pause()
      return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'))
    }
    window.__mediaUnlocked = true
    return origPlay.apply(this, args)
  }

  // WebKitGTK starts a MediaStream <audio> by itself, bypassing play(): hold it paused and
  // hide its play/playing events until media is unlocked, undoing a start iOS would refuse.
  for (const type of ['play', 'playing']) {
    window.addEventListener(
      type,
      (e) => {
        if (window.__mediaUnlocked) return
        e.stopImmediatePropagation()
        e.target.pause()
      },
      { capture: true }
    )
  }
}

test('playground call: iOS audio gate unlocks on touchend without a pending-resume deadlock', async ({
  browser
}) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  await ctxA.addInitScript(fakeMics)
  await ctxB.addInitScript(iosAudioGate)
  const room = 'pg-ios-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  try {
    const [a, b] = [await ctxA.newPage(), await ctxB.newPage()]
    await join(a, room, 'Alice')
    await join(b, room, 'Bob')
    await expect(b.getByTestId('tile')).toHaveCount(1, { timeout: 30_000 })
    await a.getByTestId('mic').click()
    await expect(a.getByTestId('mic')).toHaveAttribute('data-state', 'live')

    const unlock = b.getByTestId('audio-unlock')
    await expect(unlock).toBeVisible({ timeout: 30_000 })

    // pointerdown first: resume() hangs and play() is refused; the button stays.
    await b.evaluate(() => {
      window.__iosArmGate = true
      document
        .querySelector('[data-testid="audio-unlock"]')
        .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })
    await expect(unlock).toBeVisible()
    const attempts = await b.evaluate(() => window.__playAttempts)

    // touchend is a real activation: audio and the context unlock, with nothing stuck.
    await b.evaluate(() =>
      document
        .querySelector('[data-testid="audio-unlock"]')
        .dispatchEvent(new Event('touchend', { bubbles: true }))
    )
    await expect(unlock).toHaveCount(0, { timeout: 10_000 })
    const stats = await b.evaluate(() => ({
      playAttempts: window.__playAttempts,
      anyPaused: [...document.querySelectorAll('audio')]
        .filter((el) => el.srcObject)
        .some((el) => el.paused)
    }))
    expect(stats.playAttempts).toBeGreaterThan(attempts)
    expect(stats.anyPaused).toBe(false)
    await expect(b.getByTestId('tile')).toHaveAttribute('data-audio', 'live')
  } finally {
    await ctxA.close()
    await ctxB.close()
  }
})
