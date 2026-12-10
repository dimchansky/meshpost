// Manual spike (docs/adr/0002 §0, Stage 2): reopening the SAME camera at a larger size while it
// is open. Run: PORT=4190 node examples/serve.mjs, then node tests/spike/same-device.mjs
// (Chrome via channel 'chrome' with fake capture; Playwright Firefox with fake media).
// Goal: does a second getUserMedia on the SAME camera at a higher ideal size get the higher size
// while the first track is open (open-first setQuality), and after the first is stopped?
import { chromium, firefox } from '@playwright/test'
const probe = async (page) =>
  page.evaluate(async () => {
    const s = (t) => {
      const x = t.getSettings()
      return `${x.width}x${x.height}`
    }
    const a = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 360 } }
    })
    const ta = a.getVideoTracks()[0]
    const id = ta.getSettings().deviceId
    const b = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: id }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    })
    const tb = b.getVideoTracks()[0]
    const out = { first: s(ta), secondWhileFirstOpen: s(tb), firstAfterSecond: s(ta) }
    ta.stop()
    await new Promise((r) => setTimeout(r, 800))
    out.secondAfterFirstStopped = s(tb)
    tb.stop()
    const c = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: id }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    })
    out.freshAlone = s(c.getVideoTracks()[0])
    c.getVideoTracks()[0].stop()
    return out
  })
for (const [name, type, opts] of [
  [
    'chrome',
    chromium,
    {
      channel: 'chrome',
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
    }
  ],
  [
    'firefox',
    firefox,
    {
      firefoxUserPrefs: {
        'media.navigator.streams.fake': true,
        'media.navigator.permission.disabled': true
      }
    }
  ]
]) {
  const browser = await type.launch(opts)
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:4190/harness.html').catch(() => page.setContent('<p>x</p>'))
  try {
    console.log(name, JSON.stringify(await probe(page)))
  } catch (e) {
    console.log(name, 'ERR', e.message.split('\n')[0])
  }
  await browser.close()
}
