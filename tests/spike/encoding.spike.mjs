// ADR-0002 Stage 0, first pass: many setParameters() behaviours on ONE sender, so later steps
// inherit earlier state (see encoding2.spike.mjs for isolated, ramped-up measurements). Asserts
// nothing: it logs a JSON report. Manual tool, not run in CI; commands in docs/adr/0002 §0.
import { test } from '@playwright/test'

test('setParameters capabilities', async ({ page, browserName }) => {
  await page.goto('/harness.html')
  const report = await page.evaluate(async () => {
    const R = {}
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const canvas = document.createElement('canvas')
    canvas.width = 1280
    canvas.height = 720
    const ctx = canvas.getContext('2d')
    let f = 0
    setInterval(() => {
      f++
      ctx.fillStyle = `hsl(${(f * 5) % 360},80%,50%)`
      ctx.fillRect(0, 0, 1280, 720)
      ctx.fillStyle = '#000'
      for (let i = 0; i < 40; i++)
        ctx.fillRect((f * 13 + i * 97) % 1280, (f * 7 + i * 53) % 720, 60, 60)
    }, 33)
    const newTrack = () => canvas.captureStream(30).getVideoTracks()[0]
    const pair = () => {
      const a = new RTCPeerConnection()
      const b = new RTCPeerConnection()
      a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {})
      b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {})
      b.ontrack = (e) => {
        const v = document.createElement('video')
        v.muted = true
        v.srcObject = e.streams[0] ?? new MediaStream([e.track])
        v.play().catch(() => {})
        document.body.append(v)
      }
      return [a, b]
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
      const p = s.getParameters()
      return JSON.stringify({ e: p.encodings, d: p.degradationPreference })
    }
    const out = async (pc) => {
      const st = await pc.getStats()
      for (const r of st.values())
        if (r.type === 'outbound-rtp' && r.kind === 'video')
          return {
            w: r.frameWidth,
            h: r.frameHeight,
            bytes: r.bytesSent,
            fps: r.framesPerSecond,
            q: r.qualityLimitationReason
          }
      return null
    }
    const step = async (name, fn) => {
      try {
        R[name] = await fn()
      } catch (e) {
        R[name] = 'THROW ' + e.name + ': ' + e.message
      }
    }
    const set = async (s, mut) => {
      const p = s.getParameters()
      mut(p)
      await s.setParameters(p)
      return enc(s)
    }

    const [a, b] = pair()
    const t1 = newTrack()
    const s1 = new MediaStream([t1])
    const sender = a.addTrack(t1, s1)
    await step('01 before negotiation: getParameters', async () => enc(sender))
    await step('02 before negotiation: set maxBitrate', async () =>
      set(sender, (p) => {
        if (!p.encodings.length) throw new Error('encodings empty')
        p.encodings[0].maxBitrate = 300_000
      })
    )
    await step('02b before negotiation: set with encodings=[{maxBitrate}]', async () =>
      set(sender, (p) => {
        p.encodings = [{ maxBitrate: 300_000 }]
      })
    )
    await negotiate(a, b)
    await step('03 connected', () => connected(a))
    await step('04 after negotiation: params (did pre-negotiation value survive?)', async () =>
      enc(sender)
    )
    await sleep(2500)
    await step('05 baseline stats', () => out(a))
    await step('06 set maxBitrate 500k + scale 2', async () =>
      set(sender, (p) => {
        p.encodings[0].maxBitrate = 500_000
        p.encodings[0].scaleResolutionDownBy = 2
      })
    )
    await sleep(3000)
    await step('07 stats after scale 2', () => out(a))
    await step('08 scale 1.5 read-back', async () =>
      set(sender, (p) => {
        p.encodings[0].scaleResolutionDownBy = 1.5
      })
    )
    await step('09 delete maxBitrate (does it clear?)', async () =>
      set(sender, (p) => {
        delete p.encodings[0].maxBitrate
      })
    )
    await step('10 await between get and set', async () => {
      const p = sender.getParameters()
      await sleep(0)
      p.encodings[0].maxBitrate = 400_000
      await sender.setParameters(p)
      return enc(sender)
    })
    await step('11 two overlapping setParameters', async () => {
      const p1 = sender.getParameters()
      p1.encodings[0].maxBitrate = 410_000
      const x = sender.setParameters(p1)
      const p2 = sender.getParameters()
      p2.encodings[0].maxBitrate = 420_000
      const y = sender.setParameters(p2)
      const r = await Promise.allSettled([x, y])
      return (
        r.map((z) => z.status + (z.reason ? ':' + z.reason.name : '')).join(', ') +
        ' -> ' +
        enc(sender)
      )
    })
    await step('12 degradationPreference (sender level)', async () =>
      set(sender, (p) => {
        p.degradationPreference = 'maintain-resolution'
      })
    )
    await step('13 maxFramerate 10', async () =>
      set(sender, (p) => {
        p.encodings[0].maxFramerate = 10
      })
    )
    await sleep(2500)
    await step('14 stats after maxFramerate 10', () => out(a))
    await step('15 unknown encoding field', async () =>
      set(sender, (p) => {
        p.encodings[0].fooBar = 1
      })
    )
    await step('16 scale 0.5 (invalid)', async () =>
      set(sender, (p) => {
        p.encodings[0].scaleResolutionDownBy = 0.5
      })
    )
    await step('17 encodings length 2', async () =>
      set(sender, (p) => {
        p.encodings.push({ maxBitrate: 100_000 })
      })
    )
    await step('18 reset: scale 1, no fps cap, maxBitrate 800k, active true', async () =>
      set(sender, (p) => {
        p.encodings[0].scaleResolutionDownBy = 1
        delete p.encodings[0].maxFramerate
        p.encodings[0].maxBitrate = 800_000
        p.encodings[0].active = true
      })
    )
    await sleep(1500)
    const before = await out(a)
    await step('19 active false', async () =>
      set(sender, (p) => {
        p.encodings[0].active = false
      })
    )
    await sleep(500)
    const mid = await out(a)
    await sleep(2000)
    const after = await out(a)
    R['20 bytes while active=false (t+0.5s, t+2.5s)'] = {
      before: before?.bytes,
      mid: mid?.bytes,
      after: after?.bytes
    }
    await step('21 active true again', async () =>
      set(sender, (p) => {
        p.encodings[0].active = true
      })
    )
    await sleep(2000)
    await step('22 stats after active true', () => out(a))

    await step('23 set scale 4 then replaceTrack', async () => {
      await set(sender, (p) => {
        p.encodings[0].scaleResolutionDownBy = 4
      })
      await sender.replaceTrack(newTrack())
      return enc(sender)
    })
    await sleep(2500)
    await step('24 stats after replaceTrack (expect 320 wide)', () => out(a))
    await step('25 outbound renegotiation (a offers)', async () => {
      a.createDataChannel('x')
      await negotiate(a, b)
      return enc(sender)
    })
    await step('26 inbound renegotiation (b offers)', async () => {
      b.addTransceiver('audio')
      await negotiate(b, a)
      return enc(sender)
    })
    await sleep(2000)
    await step('27 stats after renegotiations', () => out(a))
    await step('28 removeTrack + negotiate', async () => {
      a.removeTrack(sender)
      await negotiate(a, b)
      return enc(sender)
    })
    await step('29 reuse: setStreams + replaceTrack + sendrecv + negotiate', async () => {
      const t = a.getTransceivers().find((x) => x.sender === sender)
      const s2 = new MediaStream()
      if (sender.setStreams) sender.setStreams(s2)
      await sender.replaceTrack(newTrack())
      t.direction = 'sendrecv'
      await negotiate(a, b)
      return enc(sender)
    })
    await sleep(2500)
    await step('30 stats after reuse', () => out(a))

    const [c, d] = pair()
    await step('31 addTransceiver sendEncodings', async () => {
      const tr = c.addTransceiver(newTrack(), {
        direction: 'sendonly',
        sendEncodings: [{ maxBitrate: 250_000, scaleResolutionDownBy: 4 }]
      })
      const pre = enc(tr.sender)
      await negotiate(c, d)
      await connected(c)
      return { pre, post: enc(tr.sender) }
    })
    await sleep(3000)
    await step('32 stats addTransceiver (expect 320 wide)', () => out(c))
    return R
  })
  console.log(`\n===== ${browserName} =====\n` + JSON.stringify(report, null, 1))
})
