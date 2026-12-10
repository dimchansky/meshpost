// createCamera on Chromium's fake capture device (docs/adr/0002 §2): the real getUserMedia path,
// constraints, quality reopen on the same device (stop-first), single-camera flip, stop.
// Chromium only: the launch flags below are Chromium's (this spec is not in the Firefox/WebKit
// CI lists, which run canvas-backed camera.spec.mjs).
import { test, expect } from '@playwright/test'
import { cameraPeer } from '../helpers/camera-peer.mjs'

test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    ...(process.env.MESHPOST_CHROME_CHANNEL ? { channel: process.env.MESHPOST_CHROME_CHANNEL } : {})
  }
})

test('real capture: preset sizes, quality reopen, single-camera flip, stop', async ({
  context,
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'Chromium fake capture device')
  test.setTimeout(60_000)
  const room = `camera-real-${Date.now()}`
  const a = await cameraPeer(context, room, { realCamera: true })
  const b = await cameraPeer(context, room)
  await expect.poll(() => a.evaluate(() => room.peers.length), { timeout: 20_000 }).toBe(1)

  const settings = () =>
    a.evaluate(() => {
      const s = camera.getSnapshot()
      return { status: s.status, error: s.error, w: s.settings?.width, h: s.settings?.height }
    })
  expect(await a.evaluate(() => camera.startCamera())).toBe('live')
  expect(await settings()).toEqual({ status: 'live', error: null, w: 1280, h: 720 })
  await expect.poll(() => b.evaluate(() => remoteVideo().length), { timeout: 15_000 }).toBe(1)
  await expect.poll(() => b.evaluate(() => videoBytesIn()), { timeout: 15_000 }).toBeGreaterThan(0)

  // Down and back up on the same device: stop-first reopen gets the larger size again.
  expect(await a.evaluate(() => camera.setQuality('360p'))).toBe('live')
  expect(await settings()).toEqual({ status: 'live', error: null, w: 640, h: 360 })
  expect(await a.evaluate(() => camera.setQuality('1080p'))).toBe('live')
  expect(await settings()).toEqual({ status: 'live', error: null, w: 1920, h: 1080 })

  // One fake camera: flip changes nothing and reports nothing.
  const inputs = await a.evaluate(async () => (await Meshpost.listVideoInputs()).length)
  if (inputs < 2) {
    const before = await a.evaluate(() => camera.getSnapshot().localStream.id)
    expect(await a.evaluate(() => camera.flip())).toBe('live')
    expect(await a.evaluate(() => camera.getSnapshot().localStream.id)).toBe(before)
    expect((await settings()).error).toBeNull()
  }

  const track = await a.evaluateHandle(() => camera.getSnapshot().localStream.getVideoTracks()[0])
  await a.evaluate(() => camera.stopCamera())
  expect(await track.evaluate((t) => t.readyState)).toBe('ended')
  await expect.poll(() => b.evaluate(() => remoteVideo().length), { timeout: 15_000 }).toBe(0)
  expect(await a.evaluate(() => errors)).toEqual([])
})
