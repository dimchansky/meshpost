// ADR-0002 Stage 0, second pass: each behaviour on a fresh pair of loopback peer connections,
// measured after the bandwidth estimator's ramp-up, with controls. Asserts nothing: it logs a JSON
// report per engine. Run (see docs/adr/0002-camera-video.md §0):
//   MESHPOST_CHROME_CHANNEL=chrome npx playwright test -c tests/spike/playwright.config.mjs --browser=chromium
//   npx playwright test -c tests/spike/playwright.config.mjs --browser=firefox
//   npx playwright test -c tests/spike/playwright.config.mjs --browser=webkit
import { test } from '@playwright/test'

test('setParameters behaviour, isolated', async ({ page, browserName }) => {
  test.setTimeout(400_000)
  await page.goto('/harness.html')
  const report = await page.evaluate(async () => {
    const R = { userAgent: navigator.userAgent }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    // High-motion 1280x720 source, so the encoder wants far more than any cap tested.
    const canvas = document.createElement('canvas')
    canvas.width = 1280
    canvas.height = 720
    const ctx = canvas.getContext('2d')
    let f = 0
    setInterval(() => {
      f++
      for (let i = 0; i < 300; i++) {
        ctx.fillStyle = `hsl(${(i * 37 + f * 11) % 360},90%,${30 + ((i * f) % 50)}%)`
        ctx.fillRect(
          (i * 131 + f * 29) % 1280,
          (i * 71 + f * 17) % 720,
          40 + (i % 60),
          30 + (i % 40)
        )
      }
    }, 33)
    const newTrack = () => canvas.captureStream(30).getVideoTracks()[0]
    const pairs = []
    const pair = () => {
      const a = new RTCPeerConnection()
      const b = new RTCPeerConnection()
      pairs.push(a, b)
      a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {})
      b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {})
      const sink = (e) => {
        const v = document.createElement('video')
        v.muted = true
        v.srcObject = new MediaStream([e.track])
        v.play().catch(() => {})
        document.body.append(v)
      }
      a.ontrack = sink
      b.ontrack = sink
      return [a, b]
    }
    const closeAll = () => {
      for (const pc of pairs.splice(0)) pc.close()
      for (const v of document.querySelectorAll('video')) v.remove()
    }
    const negotiate = async (from, to) => {
      const o = await from.createOffer()
      await from.setLocalDescription(o)
      await to.setRemoteDescription(o)
      const ans = await to.createAnswer()
      await to.setLocalDescription(ans)
      await from.setRemoteDescription(ans)
    }
    const connected = async (pc) => {
      for (let i = 0; i < 100 && pc.connectionState !== 'connected'; i++) await sleep(100)
      return pc.connectionState
    }
    const enc = (s) => {
      const e = s.getParameters().encodings
      return e.map((x) => ({
        maxBitrate: x.maxBitrate,
        scale: x.scaleResolutionDownBy,
        active: x.active
      }))
    }
    const outbound = async (pc, sender) => {
      const st = await (sender ?? pc).getStats()
      for (const r of st.values())
        if (r.type === 'outbound-rtp' && r.kind === 'video')
          return {
            w: r.frameWidth,
            h: r.frameHeight,
            bytes: r.bytesSent,
            t: r.timestamp,
            q: r.qualityLimitationReason
          }
      return null
    }
    // Average send rate (kbps) over windowMs.
    const rate = async (pc, sender, windowMs = 4000) => {
      const s0 = await outbound(pc, sender)
      await sleep(windowMs)
      const s1 = await outbound(pc, sender)
      if (!s0 || !s1) return null
      return {
        kbps: Math.round(((s1.bytes - s0.bytes) * 8) / (s1.t - s0.t)),
        w: s1.w,
        h: s1.h,
        q: s1.q
      }
    }
    const setEnc = async (s, mut) => {
      const p = s.getParameters()
      if (!p.encodings.length) throw new Error('encodings is empty')
      mut(p.encodings[0], p)
      await s.setParameters(p)
    }
    const step = async (name, fn) => {
      try {
        R[name] = await fn()
      } catch (e) {
        R[name] = 'THROW ' + e.name + ': ' + e.message
      }
      closeAll()
    }
    // A sending pair: a sends video to b.
    const sending = async (configure) => {
      const [a, b] = pair()
      const t = newTrack()
      const sender = a.addTrack(t, new MediaStream([t]))
      if (configure) await configure(sender)
      await negotiate(a, b)
      await connected(a)
      return { a, b, sender }
    }
    const ramp = 12_000

    // A. Does maxBitrate cap the sustained rate? Control: no cap, same source.
    await step('A1 control, no maxBitrate, after ramp', async () => {
      const { a, sender } = await sending()
      await sleep(ramp)
      return rate(a, sender)
    })
    await step('A2 maxBitrate 300k, after ramp', async () => {
      const { a, sender } = await sending((s) => setEnc(s, (e) => (e.maxBitrate = 300_000)))
      await sleep(ramp)
      return rate(a, sender)
    })
    await step('A3 maxBitrate 1.5M, after ramp', async () => {
      const { a, sender } = await sending((s) => setEnc(s, (e) => (e.maxBitrate = 1_500_000)))
      await sleep(ramp)
      return rate(a, sender)
    })
    // B. Is an explicit 20 Mbps the same as no cap?
    await step('B1 maxBitrate 20M, after ramp', async () => {
      const { a, sender } = await sending((s) => setEnc(s, (e) => (e.maxBitrate = 20_000_000)))
      await sleep(ramp)
      return rate(a, sender)
    })
    await step('B2 cap 300k set then deleted (Chrome/Firefox clear), after ramp', async () => {
      const { a, sender } = await sending((s) => setEnc(s, (e) => (e.maxBitrate = 300_000)))
      await sleep(2000)
      await setEnc(sender, (e) => delete e.maxBitrate)
      const after = enc(sender)
      await sleep(ramp)
      return { params: after, ...(await rate(a, sender)) }
    })
    // C. Scale with the default degradation preference, after ramp; then active false -> true.
    await step('C1 scale 2 after ramp (expect <= 640 wide)', async () => {
      const { a, sender } = await sending()
      await sleep(ramp)
      await setEnc(sender, (e) => (e.scaleResolutionDownBy = 2))
      await sleep(3000)
      return rate(a, sender, 2000)
    })
    await step('C2 active false then true (default preference)', async () => {
      const { a, sender } = await sending()
      await sleep(ramp)
      const before = await rate(a, sender, 2000)
      await setEnc(sender, (e) => (e.active = false))
      await sleep(1000)
      const off = await rate(a, sender, 2000)
      await setEnc(sender, (e) => (e.active = true))
      const on1 = await rate(a, sender, 2000)
      await sleep(3000)
      const on2 = await rate(a, sender, 2000)
      return { before, off, on_0to2s: on1, on_5to7s: on2 }
    })
    // D. Answerer side: a sender that addTrack() attaches to a transceiver the remote offer created.
    await step('D1 answerer addTrack onto offered transceiver', async () => {
      const [a, b] = pair()
      a.addTransceiver('video', { direction: 'recvonly' })
      const o = await a.createOffer()
      await a.setLocalDescription(o)
      await b.setRemoteDescription(o)
      const t = newTrack()
      const sender = b.addTrack(t, new MediaStream([t]))
      const beforeAnswer = enc(sender)
      let setBefore
      try {
        await setEnc(sender, (e) => (e.scaleResolutionDownBy = 4))
        setBefore = enc(sender)
      } catch (e) {
        setBefore = 'THROW ' + e.name + ': ' + e.message
      }
      const ans = await b.createAnswer()
      await b.setLocalDescription(ans)
      await a.setRemoteDescription(ans)
      await connected(b)
      const afterAnswer = enc(sender)
      await sleep(4000)
      return { beforeAnswer, setBefore, afterAnswer, stats: await rate(b, sender, 2000) }
    })
    // E. setParameters while an offer is in flight, then rollback.
    await step('E1 have-local-offer: set, then rollback', async () => {
      const { a, b, sender } = await sending()
      a.createDataChannel('x')
      await a.setLocalDescription(await a.createOffer())
      const state = a.signalingState
      await setEnc(sender, (e) => (e.scaleResolutionDownBy = 4))
      const during = enc(sender)
      await a.setLocalDescription({ type: 'rollback' })
      const afterRollback = enc(sender)
      await sleep(3000)
      void b
      return { state, during, afterRollback, stats: await rate(a, sender, 2000) }
    })
    await step('E2 have-remote-offer: set, then rollback', async () => {
      const { a, b, sender } = await sending()
      b.createDataChannel('y')
      const o = await b.createOffer()
      await b.setLocalDescription(o)
      await a.setRemoteDescription(o)
      const state = a.signalingState
      await setEnc(sender, (e) => (e.scaleResolutionDownBy = 4))
      const during = enc(sender)
      await a.setRemoteDescription({ type: 'rollback' })
      const afterRollback = enc(sender)
      await sleep(3000)
      return { state, during, afterRollback, stats: await rate(a, sender, 2000) }
    })
    // F. Reuse mirrored from reuseSender(): a sender left at active:false + scale 4 is reused.
    await step('F1 reuse (exact reuseSender steps) keeps stale params?', async () => {
      const { a, b, sender } = await sending()
      await setEnc(sender, (e) => {
        e.active = false
        e.scaleResolutionDownBy = 4
      })
      a.removeTrack(sender)
      await negotiate(a, b)
      const t = newTrack()
      const s2 = new MediaStream([t])
      if (typeof sender.setStreams === 'function') sender.setStreams(s2)
      await sender.replaceTrack(t)
      const tr = a.getTransceivers().find((x) => x.sender === sender)
      tr.direction =
        tr.direction === 'recvonly' || tr.direction === 'sendrecv' ? 'sendrecv' : 'sendonly'
      await negotiate(a, b)
      await sleep(3000)
      return { params: enc(sender), stats: await rate(a, sender, 2000) }
    })
    await step(
      'F2 addTrack takes over a never-sent transceiver whose sender had params set',
      async () => {
        const [a, b] = pair()
        const tr = a.addTransceiver('video', { direction: 'recvonly' })
        await negotiate(a, b)
        await connected(a)
        let preset
        try {
          await setEnc(tr.sender, (e) => {
            e.active = false
            e.scaleResolutionDownBy = 4
          })
          preset = enc(tr.sender)
        } catch (e) {
          preset = 'THROW ' + e.name + ': ' + e.message
        }
        const t = newTrack()
        const sender = a.addTrack(t, new MediaStream([t]))
        const tookOver = sender === tr.sender
        await negotiate(a, b)
        await sleep(3000)
        return { preset, tookOver, params: enc(sender), stats: await rate(a, sender, 2000) }
      }
    )
    return R
  })
  console.log(`\n===== ${browserName} =====\n` + JSON.stringify(report, null, 1))
})
