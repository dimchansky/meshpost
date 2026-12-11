// Peer views in real browsers (docs/adr/0002 §3): a viewer's small or hidden tile lowers only its
// own link. Canvas-backed camera (1280×720) on every engine. Chromium and Firefox assert the real
// encoder effect (outbound frameWidth, bytesSent stalling); WebKit (no video RTP on Linux) asserts
// the message path through the sender's parameters only.
import { test, expect } from '@playwright/test'
import { cameraPeer } from '../helpers/camera-peer.mjs'

/**
 * Per connection of A: its video sender's scale / active and the outbound frame width / bytes,
 * sorted by scale then active (the link to B is the one a view changed).
 */
const links = (page) =>
  page.evaluate(async () => {
    const out = []
    for (const pc of pcs.filter((p) => p.connectionState !== 'closed')) {
      const sender = pc.getSenders().find((s) => s.track?.kind === 'video')
      if (!sender) continue
      const e = sender.getParameters().encodings?.[0] ?? {}
      let width = 0
      let bytes = 0
      for (const r of (await pc.getStats()).values()) {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          width = Math.max(width, r.frameWidth ?? 0)
          bytes += r.bytesSent ?? 0
        }
      }
      out.push({ scale: e.scaleResolutionDownBy ?? 1, active: e.active !== false, width, bytes })
    }
    return out.sort((x, y) => x.scale - y.scale || Number(x.active) - Number(y.active))
  })
const params = async (page) => (await links(page)).map(({ scale, active }) => ({ scale, active }))
const minWidth = async (page) => Math.min(...(await links(page)).map((l) => l.width))
/** room.getMediaStats(peer).video in `page`. */
const videoStats = (page, peerId) =>
  page.evaluate((id) => room.getMediaStats(id).then((s) => s?.video), peerId)

test('a small tile lowers only that link; a hidden tile pauses it; a big one restores it', async ({
  context,
  browserName
}) => {
  test.setTimeout(90_000)
  const roomName = `views-${Date.now()}`
  const a = await cameraPeer(context, roomName)
  const b = await cameraPeer(context, roomName)
  const c = await cameraPeer(context, roomName)
  await expect.poll(() => a.evaluate(() => room.peers.length), { timeout: 20_000 }).toBe(2)
  const aid = await a.evaluate(() => room.id)
  const bid = await b.evaluate(() => room.id)
  const cid = await c.evaluate(() => room.id)
  expect(await a.evaluate(() => camera.startCamera())).toBe('live')
  for (const v of [b, c]) {
    await expect.poll(() => v.evaluate(() => remoteVideo().length), { timeout: 15_000 }).toBe(1)
  }
  const rtp = browserName !== 'webkit'
  if (rtp) await expect.poll(() => minWidth(a), { timeout: 20_000 }).toBeGreaterThan(320)

  // B shows A in a 320×180 tile (device pixel ratio 1 in tests).
  await b.evaluate((id) => {
    window.view = camera.viewPeer(id)
    view.set({ width: 320, height: 180 })
  }, aid)
  await expect
    .poll(() => params(a), { timeout: 15_000 })
    .toEqual([
      { scale: 1, active: true },
      { scale: 4, active: true }
    ])
  if (rtp) {
    // [C's link (scale 1), B's link (scale 4)]
    await expect
      .poll(async () => (await links(a))[1].width, { timeout: 20_000 })
      .toBeLessThanOrEqual(320)
    expect((await links(a))[0].width).toBeGreaterThan(320)
  }
  // The same through room.getMediaStats(): applied encoding per link, frames on both ends.
  const toB = (await videoStats(a, bid)).sent
  expect(toB).toHaveLength(1)
  expect(toB[0]).toMatchObject({
    tag: 'camera',
    encoding: { active: true, scaleResolutionDownBy: 4 }
  })
  expect((await videoStats(a, cid)).sent[0].encoding?.scaleResolutionDownBy ?? 1).toBe(1)
  if (rtp) {
    expect(toB[0].width).toBeLessThanOrEqual(320)
    expect(toB[0].bytesSent).toBeGreaterThan(0)
    await expect
      .poll(async () => (await videoStats(b, aid)).received[0]?.width ?? 0, { timeout: 20_000 })
      .toBeLessThanOrEqual(320)
    await expect
      .poll(async () => (await videoStats(c, aid)).received[0]?.width ?? 0, { timeout: 20_000 })
      .toBeGreaterThan(320)
  }

  // Hidden: the link to B sends nothing; C is unaffected.
  await b.evaluate(() => view.set(null))
  await expect
    .poll(() => params(a), { timeout: 15_000 })
    .toEqual([
      { scale: 1, active: false },
      { scale: 1, active: true }
    ])
  expect((await videoStats(a, bid)).sent[0].encoding).toMatchObject({ active: false })
  if (rtp) {
    // [B's link (inactive), C's link]
    await a.waitForTimeout(1500)
    const [b0, c0] = await links(a)
    await a.waitForTimeout(2000)
    const [b1, c1] = await links(a)
    expect(b1.bytes - b0.bytes).toBeLessThan(2000)
    expect(c1.bytes - c0.bytes).toBeGreaterThan(10_000)
  }

  // Fullscreen: back to the full size.
  await b.evaluate(() => view.set({ width: 1920, height: 1080 }))
  await expect
    .poll(() => params(a), { timeout: 15_000 })
    .toEqual([
      { scale: 1, active: true },
      { scale: 1, active: true }
    ])
  if (rtp) await expect.poll(() => minWidth(a), { timeout: 20_000 }).toBeGreaterThan(320)
  for (const p of [a, b, c]) {
    expect(await p.evaluate(() => errors.filter((e) => e !== 'encoding-failed'))).toEqual([])
  }
})

test('observeVideoView follows the element, object-fit (style or class) and the frame, and stops cleanly', async ({
  context
}) => {
  const page = await cameraPeer(context, `observe-${Date.now()}`)
  await page.evaluate(async () => {
    window.calls = []
    const fakeView = {
      set: (size) => calls.push(size && { w: Math.round(size.width), h: Math.round(size.height) }),
      release() {}
    }
    const canvas = document.createElement('canvas')
    canvas.width = 1280
    canvas.height = 720
    const ctx = canvas.getContext('2d')
    window.paint = setInterval(() => ctx.fillRect(0, 0, 10, 10), 40)
    const video = document.createElement('video')
    video.muted = true
    video.style.cssText = 'width: 320px; height: 320px; object-fit: contain; padding: 0'
    document.body.append(video)
    video.srcObject = canvas.captureStream(25)
    await video.play().catch(() => {})
    window.video = video
    window.stopObserving = Meshpost.observeVideoView(fakeView, video)
  })
  const last = () => page.evaluate(() => calls.at(-1))
  await expect.poll(last, { timeout: 10_000 }).toEqual({ w: 320, h: 180 })
  await page.evaluate(() => {
    video.style.objectFit = 'cover'
    video.style.width = '400px'
    video.style.height = '400px'
  })
  await expect.poll(last, { timeout: 10_000 }).toEqual({ w: 711, h: 400 })
  // A class alone switching object-fit, with no resize, is seen both ways.
  await page.evaluate(() => {
    const rule = document.createElement('style')
    rule.textContent = 'video.whole { object-fit: contain !important }'
    document.head.append(rule)
    video.classList.add('whole')
  })
  await expect.poll(last, { timeout: 10_000 }).toEqual({ w: 400, h: 225 })
  await page.evaluate(() => video.classList.remove('whole'))
  await expect.poll(last, { timeout: 10_000 }).toEqual({ w: 711, h: 400 })
  await page.evaluate(() => (video.style.display = 'none'))
  await expect.poll(last, { timeout: 10_000 }).toBeNull()
  await page.evaluate(() => {
    video.style.display = ''
    stopObserving()
    window.count = calls.length
    video.style.width = '800px'
    video.dispatchEvent(new Event('resize'))
  })
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => calls.length - count)).toBe(0)
})
