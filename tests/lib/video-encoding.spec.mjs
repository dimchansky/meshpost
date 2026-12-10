// Video send parameters (docs/adr/0002 §1) in real browsers: the effect is measured on the wire
// (outbound-rtp bytes and frame size), never read back from getParameters(). Runs on Chromium and
// Firefox (CI's Linux WebKit sends no video RTP; WebKit is covered by the manual spike in
// tests/spike/ and a Safari check).
import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { harness } from '../helpers/env.mjs'

// The public library plus the internal encoding entry point (not part of index.js).
const bundle = (
  await build({
    stdin: {
      contents:
        "export { joinRoom, tabSignaling } from './index.js'\n" +
        "export { setRoomStreamEncoding } from './room.js'\n",
      resolveDir: fileURLToPath(new URL('../../dist/', import.meta.url)),
      loader: 'js'
    },
    bundle: true,
    globalName: 'MeshpostVideo',
    format: 'iife',
    write: false
  })
).outputFiles[0].text

async function videoPeer(context, room, { password = 'video-encoding-e2e-secret' } = {}) {
  const page = await context.newPage()
  await page.goto(harness)
  await page.addScriptTag({ content: bundle })
  await page.evaluate(
    ([roomName, password]) => {
      window.pcs = []
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Native {
        constructor(config) {
          super(config)
          pcs.push(this)
        }
      }
      window.errors = []
      window.room = MeshpostVideo.joinRoom(roomName, {
        appId: 'meshpost-video-e2e',
        ...(password ? { password } : {}),
        signaling: MeshpostVideo.tabSignaling(),
        rtcConfig: { iceServers: [] }
      })
      room.onError((e) => errors.push(e.code))
      // A moving 640x360 source: it wants more than the 400k cap under test, yet is light
      // enough that an encoder on a CI runner sends it at full size once the cap is lifted
      // (a busier 720p source is shrunk by CPU / quality adaptation alone, ADR §0).
      window.makeCamera = () => {
        const canvas = document.createElement('canvas')
        canvas.width = 640
        canvas.height = 360
        const ctx = canvas.getContext('2d')
        let f = 0
        setInterval(() => {
          f++
          for (let i = 0; i < 60; i++) {
            ctx.fillStyle = `hsl(${(i * 37 + f * 11) % 360},90%,${30 + ((i * f) % 50)}%)`
            ctx.fillRect((i * 131 + f * 29) % 640, (i * 71 + f * 17) % 360, 20 + (i % 30), 15)
          }
        }, 33)
        return canvas.captureStream(30)
      }
      const outbound = async () => {
        const pc = pcs.find((p) => p.connectionState === 'connected')
        if (!pc) return null
        for (const r of (await pc.getStats()).values()) {
          if (r.type === 'outbound-rtp' && r.kind === 'video' && r.bytesSent !== undefined) {
            return { bytes: r.bytesSent, t: r.timestamp, w: r.frameWidth }
          }
        }
        return null
      }
      /** Average send rate (kbps) and last frame width over `ms`. */
      window.measure = async (ms) => {
        const a = await outbound()
        await new Promise((r) => setTimeout(r, ms))
        const b = await outbound()
        if (!a || !b) return null
        return { kbps: ((b.bytes - a.bytes) * 8) / (b.t - a.t), w: b.w }
      }
      /** Video bytes sent so far on the connected link (0 before the first RTP packet). */
      window.videoBytes = async () => (await outbound())?.bytes ?? 0
      /** Whether the connected link negotiated a sending video m-section. */
      window.videoNegotiated = () =>
        pcs.some(
          (p) =>
            p.connectionState === 'connected' &&
            p
              .getTransceivers()
              .some(
                (t) =>
                  t.sender.track?.kind === 'video' &&
                  (t.currentDirection === 'sendrecv' || t.currentDirection === 'sendonly')
              )
        )
    },
    [room, password]
  )
  return page
}

/** A measurement that must exist (a null means no connected video link: a test failure). */
async function measure(page, ms) {
  const m = await page.evaluate((ms) => measure(ms), ms)
  expect(m, 'a connected link sending video').not.toBeNull()
  return m
}

test('caps, downscales, pauses and resumes a link on the wire; a reused sender sends again', async ({
  context,
  browserName
}) => {
  test.skip(browserName === 'webkit', 'Linux WebKit sends no video RTP')
  test.setTimeout(120_000)
  const room = `video-${Date.now()}`
  const a = await videoPeer(context, room)
  const b = await videoPeer(context, room)
  await expect.poll(() => a.evaluate(() => room.peers.length), { timeout: 20_000 }).toBe(1)
  const bid = await b.evaluate(() => room.id)

  await test.step('a default maxBitrate caps the sustained rate', async () => {
    await a.evaluate(() => {
      window.cam = makeCamera()
      room.addStream(cam, { tag: 'camera' })
      MeshpostVideo.setRoomStreamEncoding(room, cam, { maxBitrate: 400_000 })
    })
    // Past the bandwidth estimator's ramp-up.
    await a.waitForTimeout(8000)
    const { kbps } = await measure(a, 3000)
    expect(kbps).toBeGreaterThan(100)
    expect(kbps).toBeLessThan(400 * 1.15)
  })

  await test.step('a per-link override downscales that link', async () => {
    // A baseline that is clearly larger first: under a low cap the encoder already shrinks the
    // frame, which would make a "small enough" check pass without any downscale.
    await a.evaluate(() =>
      MeshpostVideo.setRoomStreamEncoding(room, cam, { maxBitrate: 2_500_000 })
    )
    let baseline = 0
    await expect
      .poll(
        async () => {
          baseline = (await measure(a, 500)).w
          return baseline
        },
        { timeout: 30_000, message: 'frameWidth reported and ramped up' }
      )
      // Chrome reaches the full 640; Firefox holds a 320 baseline. Either is above 640 / 4.
      .toBeGreaterThanOrEqual(320)
    await a.evaluate(
      (bid) =>
        MeshpostVideo.setRoomStreamEncoding(room, cam, { scaleResolutionDownBy: 4 }, { to: bid }),
      bid
    )
    // Adaptation only ever makes frames smaller than source / scale (ADR §0), and 160 is below
    // either baseline, so this fails if the downscale is not applied.
    await expect
      .poll(async () => (await measure(a, 500)).w, { timeout: 10_000 })
      .toBeLessThanOrEqual(640 / 4)
  })

  await test.step('active: false stops sending; active: true resumes', async () => {
    await a.evaluate(
      (bid) => MeshpostVideo.setRoomStreamEncoding(room, cam, { active: false }, { to: bid }),
      bid
    )
    await a.waitForTimeout(1000)
    expect((await measure(a, 2000)).kbps).toBe(0)
    await a.evaluate(
      (bid) => MeshpostVideo.setRoomStreamEncoding(room, cam, null, { to: bid }),
      bid
    )
    await expect
      .poll(async () => (await a.evaluate(() => measure(1000)))?.kbps ?? 0, { timeout: 10_000 })
      .toBeGreaterThan(50)
  })

  await test.step('a sender left paused and reused for another stream sends again', async () => {
    await a.evaluate(
      (bid) => MeshpostVideo.setRoomStreamEncoding(room, cam, { active: false }, { to: bid }),
      bid
    )
    await a.waitForTimeout(500)
    await a.evaluate(() => room.removeStream(cam))
    // Let the removal be negotiated, so the m-section can be reused.
    await a.waitForTimeout(1500)
    const sendersBefore = await a.evaluate(
      () => pcs.find((p) => p.connectionState === 'connected').getTransceivers().length
    )
    await a.evaluate(() => {
      window.screen2 = makeCamera()
      room.addStream(screen2, { tag: 'screen' })
    })
    await expect
      .poll(async () => (await a.evaluate(() => measure(1000)))?.kbps ?? 0, { timeout: 15_000 })
      .toBeGreaterThan(50)
    const sendersAfter = await a.evaluate(
      () => pcs.find((p) => p.connectionState === 'connected').getTransceivers().length
    )
    expect(sendersAfter, 'the video m-section was reused').toBe(sendersBefore)
  })

  expect(await a.evaluate(() => errors)).toEqual([])
})

test('open room: video published before the link exists sends nothing until allowed (0-RTT)', async ({
  context,
  browserName
}) => {
  test.skip(browserName === 'webkit', 'Linux WebKit sends no video RTP')
  test.setTimeout(90_000)
  const room = `video-0rtt-${Date.now()}`
  const a = await videoPeer(context, room, { password: null })
  // Published and paused before anyone else is there, so the first offer may carry it (0-RTT);
  // either way no frame may leave before the parameters are in force.
  await a.evaluate(() => {
    window.cam = makeCamera()
    room.addStream(cam, { tag: 'camera' })
    MeshpostVideo.setRoomStreamEncoding(room, cam, { active: false })
  })
  const b = await videoPeer(context, room, { password: null })
  await expect.poll(() => a.evaluate(() => room.peers.length), { timeout: 20_000 }).toBe(1)
  await expect.poll(() => a.evaluate(() => videoNegotiated()), { timeout: 15_000 }).toBe(true)
  await a.waitForTimeout(2000)
  expect(await a.evaluate(() => videoBytes()), 'not one video byte while paused').toBe(0)
  await a.evaluate(() => MeshpostVideo.setRoomStreamEncoding(room, cam, null))
  await expect.poll(() => a.evaluate(() => videoBytes()), { timeout: 10_000 }).toBeGreaterThan(0)
  expect(await a.evaluate(() => errors)).toEqual([])
  expect(await b.evaluate(() => errors)).toEqual([])
})
