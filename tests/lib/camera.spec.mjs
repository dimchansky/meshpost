// createCamera in real browsers (docs/adr/0002 §2).
// - Every engine: getUserMedia is replaced in the page by a canvas-backed stream, so the lifecycle
//   and the fail-closed rule run on Chromium, Firefox and WebKit alike.
// The real capture path on Chromium's fake camera is in camera-device.spec.mjs.
import { test, expect } from '@playwright/test'
import { cameraPeer } from '../helpers/camera-peer.mjs'

test('camera lifecycle across engines: authorized peers see it, a wrong password gets nothing', async ({
  context,
  browserName
}) => {
  test.setTimeout(90_000)
  const room = `camera-${Date.now()}`
  const a = await cameraPeer(context, room)
  const b = await cameraPeer(context, room)
  const outsider = await cameraPeer(context, room, { roomPassword: 'not-the-room-secret' })
  // The outsider keeps a fresh probe of every connection it ever had.
  await outsider.evaluate(() => {
    window.maxVideoIn = 0
    setInterval(async () => {
      maxVideoIn = Math.max(maxVideoIn, await videoBytesIn())
    }, 200)
  })
  await expect.poll(() => a.evaluate(() => room.peers.length), { timeout: 20_000 }).toBe(1)
  const aid = await a.evaluate(() => room.id)

  // Start: the authorized peer gets one remote camera stream with video.
  expect(await a.evaluate(() => camera.startCamera())).toBe('live')
  expect(await a.evaluate(() => camera.getSnapshot().localStream.getVideoTracks().length)).toBe(1)
  await expect
    .poll(() => b.evaluate(() => remoteVideo()), { timeout: 15_000 })
    .toEqual([expect.objectContaining({ peerId: aid, video: 1 })])
  const streamId = (await b.evaluate(() => remoteVideo()))[0].id
  if (browserName !== 'webkit') {
    // Positive control (Linux WebKit sends no video RTP).
    await expect
      .poll(() => b.evaluate(() => videoBytesIn()), { timeout: 15_000 })
      .toBeGreaterThan(0)
  }

  // A quality change reopens the camera and swaps the track: same stream for the peer.
  expect(await a.evaluate(() => camera.setQuality('360p'))).toBe('live')
  const snap = await a.evaluate(() => {
    const s = camera.getSnapshot()
    return { quality: s.quality, error: s.error, settings: s.settings, captured: captured.length }
  })
  expect(snap).toMatchObject({ quality: '360p', error: null, captured: 2 })
  expect(await a.evaluate(() => captured[0].readyState)).toBe('ended')
  await a.waitForTimeout(500)
  expect((await b.evaluate(() => remoteVideo())).map((r) => r.id)).toEqual([streamId])

  // Stop: the device is released and the peer's remote camera ends.
  await a.evaluate(() => camera.stopCamera())
  expect(await a.evaluate(() => captured.every((t) => t.readyState === 'ended'))).toBe(true)
  await expect.poll(() => b.evaluate(() => remoteVideo()), { timeout: 15_000 }).toEqual([])

  // Fail-closed: the wrong-password peer never joined and never received a video byte.
  expect(await outsider.evaluate(() => room.peers)).toEqual([])
  expect(await outsider.evaluate(() => remoteVideo())).toEqual([])
  expect(await outsider.evaluate(() => maxVideoIn)).toBe(0)
  expect(await a.evaluate(() => errors.filter((e) => e !== 'auth-failed'))).toEqual([])
  expect(await b.evaluate(() => errors.filter((e) => e !== 'auth-failed'))).toEqual([])
})
