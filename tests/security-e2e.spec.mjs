import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { resolve } from 'node:path'

const port = process.env.MESHPOST_TEST_PORT ?? '4174'
const origin = `http://127.0.0.1:${port}`

let library
test.beforeAll(async () => {
  const result = await build({
    entryPoints: [resolve('dist/index.js')],
    bundle: true,
    format: 'iife',
    globalName: 'Meshpost',
    write: false
  })
  library = result.outputFiles[0].text
})

test('real browser WebRTC: untrusted RTCPeerConnection receives ZERO audio/video bytes, SDP media, reclaim, or app data before PeerLink auth', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const result = await page.evaluate(async () => {
    // Synthesize a live browser audio + video MediaStream (WebAudio oscillator + canvas captureStream)
    const audioCtx = new AudioContext()
    const osc = audioCtx.createOscillator()
    const dest = audioCtx.createMediaStreamDestination()
    osc.connect(dest)
    osc.start()

    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 64
    const ctx2d = canvas.getContext('2d')
    ctx2d.fillStyle = '#ff0000'
    ctx2d.fillRect(0, 0, 64, 64)
    const canvasStream = canvas.captureStream(15)
    const liveStream = new MediaStream([
      ...dest.stream.getAudioTracks(),
      ...canvasStream.getVideoTracks()
    ])

    // Seed an F5 reclaim secret in sessionStorage to prove it never leaks pre-auth
    const reclaimSecret = 'ReclaimTopSecret123456'
    sessionStorage.setItem(
      'meshpost/1/reclaim:e2e-sec-app:media-leak-room',
      JSON.stringify({
        id: '99999999-0000-4000-8000-000000000009',
        secret: reclaimSecret,
        ts: Date.now()
      })
    )

    // Intentionally insecure plaintext signaling wiring honest room directly to a RAW rogue RTCPeerConnection
    const rogueId = 'ffffffff-ffff-4fff-bfff-ffffffffffff' // > honest room.id so honest peer is offerer!
    const roguePc = new RTCPeerConnection({ iceServers: [] })
    const rogueUnrel = roguePc.createDataChannel('meshpost/1/unreliable', {
      negotiated: true,
      id: 0,
      ordered: false,
      maxRetransmits: 0,
      protocol: 'e2e-sec-app'
    })
    const rogueRel = roguePc.createDataChannel('meshpost/1/reliable', {
      negotiated: true,
      id: 1,
      ordered: true,
      protocol: 'e2e-sec-app'
    })

    let rogueTracksReceived = 0
    const rogueObservedFrames = []
    let observedOfferSdp = ''
    let currentAttempt = 0
    let dHonest

    roguePc.ontrack = () => {
      rogueTracksReceived++
    }
    rogueUnrel.onmessage = ({ data }) => {
      rogueObservedFrames.push({
        ch: 0,
        type: typeof data,
        data: typeof data === 'string' ? data : 'BIN'
      })
    }
    rogueRel.onmessage = ({ data }) => {
      rogueObservedFrames.push({
        ch: 1,
        type: typeof data,
        data: typeof data === 'string' ? data : 'BIN'
      })
      // Once honest peer sends auth-init, reply with a valid-shaped auth-init and a FORGED auth-proof!
      if (typeof data === 'string' && data.startsWith('meshpost/2/auth-init:')) {
        const fakeNonce = 'AAAAAAAAAAAAAAAAAAAAAA'
        rogueRel.send('meshpost/2/auth-init:' + JSON.stringify({ v: 2, n: fakeNonce }))
        const fakeMac = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
        rogueRel.send('meshpost/2/auth-proof:' + JSON.stringify({ v: 2, mac: fakeMac }))
      }
    }

    const honestErrors = []
    const honestJoins = []
    const identity = await Meshpost.createIdentity()
    const room = Meshpost.joinRoom('media-leak-room', {
      appId: 'e2e-sec-app',
      password: 'strong-128-bit-room-secret',
      identity,
      rtcConfig: { iceServers: [] },
      signaling(discovery) {
        dHonest = discovery
        discovery.status('online')
        return {
          trickle: true,
          send(_to, signal) {
            if (signal.kind === 'offer') {
              currentAttempt = signal.attempt
              observedOfferSdp = signal.sdp
              void (async () => {
                await roguePc.setRemoteDescription({ type: 'offer', sdp: signal.sdp })
                const ans = await roguePc.createAnswer()
                await roguePc.setLocalDescription(ans)
                dHonest.receive(
                  rogueId,
                  Meshpost.withLoopbackFallback({
                    kind: 'answer',
                    attempt: signal.attempt,
                    sdp: ans.sdp
                  })
                )
              })()
            } else if (signal.kind === 'ice') {
              const fb = Meshpost.withLoopbackFallback(signal)
              for (const c of fb.candidates) {
                void roguePc.addIceCandidate(c).catch(() => {})
              }
            }
            return true
          },
          close() {}
        }
      }
    })

    roguePc.onicecandidate = (e) => {
      if (e.candidate && dHonest && currentAttempt > 0) {
        dHonest.receive(
          rogueId,
          Meshpost.withLoopbackFallback({
            kind: 'ice',
            attempt: currentAttempt,
            candidates: [
              {
                candidate: e.candidate.candidate,
                sdpMid: e.candidate.sdpMid,
                sdpMLineIndex: e.candidate.sdpMLineIndex
              }
            ]
          })
        )
      }
    }

    // Attach live audio+video stream, state, and channels BEFORE rogue appears!
    room.addStream(liveStream, { tag: 'voice' })
    Meshpost.createPeerState(room, 'profile', { initial: { secret: 'TOP_SECRET_STATE' } })
    room.onError((e) => honestErrors.push(e))
    room.onPeerJoin((id) => honestJoins.push(id))

    dHonest.roster([rogueId])

    // Wait for real WebRTC DTLS+SCTP handshake & auth-failed rejection
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && !honestErrors.some((e) => e.code === 'auth-failed')) {
      await new Promise((r) => setTimeout(r, 25))
    }
    await new Promise((r) => setTimeout(r, 250))

    // Check real browser RTCPeerConnection inbound-rtp stats on the rogue receiver!
    const stats = await roguePc.getStats()
    let inboundRtpBytes = 0
    let inboundRtpPackets = 0
    for (const report of stats.values()) {
      if (report.type === 'inbound-rtp') {
        inboundRtpBytes += report.bytesReceived ?? 0
        inboundRtpPackets += report.packetsReceived ?? 0
      }
    }

    room.leave()
    roguePc.close()
    for (const t of liveStream.getTracks()) t.stop()
    await audioCtx.close()

    return {
      honestErrors,
      honestJoins,
      rogueTracksReceived,
      inboundRtpBytes,
      inboundRtpPackets,
      observedOfferSdp,
      rogueObservedFrames,
      leakedReclaim: rogueObservedFrames.some((f) => String(f.data).includes(reclaimSecret)),
      leakedIdentity: rogueObservedFrames.some((f) => String(f.data).includes(identity.publicKey)),
      leakedState: rogueObservedFrames.some((f) => String(f.data).includes('TOP_SECRET_STATE'))
    }
  })

  expect(result.honestErrors.some((e) => e.code === 'auth-failed')).toBe(true)
  expect(result.honestJoins).toEqual([])
  expect(result.observedOfferSdp).not.toMatch(/m=audio|m=video|a=msid:/)
  expect(result.rogueTracksReceived).toBe(0)
  expect(result.inboundRtpBytes).toBe(0)
  expect(result.inboundRtpPackets).toBe(0)
  expect(result.leakedReclaim).toBe(false)
  expect(result.leakedIdentity).toBe(false)
  expect(result.leakedState).toBe(false)
  expect(result.rogueObservedFrames.length).toBeGreaterThan(0)
  for (const frame of result.rogueObservedFrames) {
    expect(frame.type).toBe('string')
    expect(
      frame.data.startsWith('meshpost/2/auth-init:') ||
        frame.data.startsWith('meshpost/2/auth-proof:')
    ).toBe(true)
  }
})

test('real browser BroadcastChannel encryption + anti-downgrade + manualSignaling v2 E2E WebRTC', async ({
  browser,
  context
}) => {
  // 1. Encrypted BroadcastChannel between same-origin tabs + plaintext downgrade rejection
  const [tA, tB, tWrong] = await Promise.all([
    context.newPage(),
    context.newPage(),
    context.newPage()
  ])
  await Promise.all([tA.goto(origin), tB.goto(origin), tWrong.goto(origin)])
  await Promise.all([
    tA.addScriptTag({ content: library }),
    tB.addScriptTag({ content: library }),
    tWrong.addScriptTag({ content: library })
  ])

  await tA.evaluate(() => {
    window.rx = []
    window.room = Meshpost.joinRoom('bc-sec-e2e', {
      password: 'bc-secret-128-value',
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.room.onPacket((f, b) => window.rx.push(new TextDecoder().decode(b)))
  })
  await tWrong.evaluate(() => {
    window.room = Meshpost.joinRoom('bc-sec-e2e', {
      password: 'wrong-bc-password',
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
  })
  await tB.evaluate(() => {
    window.rx = []
    window.room = Meshpost.joinRoom('bc-sec-e2e', {
      password: 'bc-secret-128-value',
      rtcConfig: { iceServers: [] },
      signaling: Meshpost.tabSignaling()
    })
    window.room.onPacket((f, b) => window.rx.push(new TextDecoder().decode(b)))
  })

  await expect.poll(() => tA.evaluate(() => window.room.peers.length), { timeout: 15_000 }).toBe(1)
  await expect.poll(() => tB.evaluate(() => window.room.peers.length), { timeout: 15_000 }).toBe(1)
  expect(await tWrong.evaluate(() => window.room.peers.length)).toBe(0)

  await tA.evaluate(() =>
    window.room.send(new TextEncoder().encode('hello-bc-sec'), { delivery: 'reliable' })
  )
  await expect.poll(() => tB.evaluate(() => window.rx)).toContain('hello-bc-sec')

  await Promise.all([
    tA.evaluate(() => window.room.leave()),
    tB.evaluate(() => window.room.leave()),
    tWrong.evaluate(() => window.room.leave())
  ])

  // 2. Encrypted manualSignaling v2 full real-browser WebRTC handshake across isolated contexts
  const ctx1 = await browser.newContext()
  const ctx2 = await browser.newContext()
  try {
    const [m1, m2] = await Promise.all([ctx1.newPage(), ctx2.newPage()])
    await Promise.all([m1.goto(origin), m2.goto(origin)])
    await Promise.all([
      m1.addScriptTag({ content: library }),
      m2.addScriptTag({ content: library })
    ])

    const [card1, card2] = await Promise.all([
      m1.evaluate(async () => {
        window.out = []
        window.rx = []
        window.manual = Meshpost.manualSignaling((to, text) => window.out.push({ to, text }))
        window.room = Meshpost.joinRoom('manual-v2-e2e', {
          password: 'manual-e2e-password',
          rtcConfig: { iceServers: [] },
          signaling: window.manual.signaling
        })
        window.room.onPacket((_f, b) => window.rx.push(new TextDecoder().decode(b)))
        return await window.manual.contact()
      }),
      m2.evaluate(async () => {
        window.out = []
        window.rx = []
        window.manual = Meshpost.manualSignaling((to, text) => window.out.push({ to, text }))
        window.room = Meshpost.joinRoom('manual-v2-e2e', {
          password: 'manual-e2e-password',
          rtcConfig: { iceServers: [] },
          signaling: window.manual.signaling
        })
        window.room.onPacket((_f, b) => window.rx.push(new TextDecoder().decode(b)))
        return await window.manual.contact()
      })
    ])

    // Verify encrypted v2 format (zero static authTag, zero plaintext room/id)
    expect(JSON.parse(card1).v).toBe(2)
    expect(card1).not.toContain('manual-v2-e2e')
    expect(card1).not.toContain('auth')

    // Exchange cards and encrypted offer/answer replies
    await m1.evaluate((c) => window.manual.accept(c), card2)
    await m2.evaluate((c) => window.manual.accept(c), card1)

    // Relay encrypted replies until connected (at most 3 rounds: need/offer/answer)
    let seen1 = 0
    let seen2 = 0
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const [p1, p2] = await Promise.all([
        m1.evaluate(() => window.room.peers.length),
        m2.evaluate(() => window.room.peers.length)
      ])
      if (p1 === 1 && p2 === 1) break
      const out1 = await m1.evaluate((n) => window.out.slice(n), seen1)
      seen1 += out1.length
      for (const item of out1) {
        expect(JSON.parse(item.text).v).toBe(2)
        expect(item.text).not.toContain('v=0')
        await m2.evaluate((t) => window.manual.accept(t), item.text)
      }
      const out2 = await m2.evaluate((n) => window.out.slice(n), seen2)
      seen2 += out2.length
      for (const item of out2) {
        expect(JSON.parse(item.text).v).toBe(2)
        expect(item.text).not.toContain('v=0')
        await m1.evaluate((t) => window.manual.accept(t), item.text)
      }
      await new Promise((r) => setTimeout(r, 50))
    }

    expect(await m1.evaluate(() => window.room.peers.length)).toBe(1)
    expect(await m2.evaluate(() => window.room.peers.length)).toBe(1)

    await m1.evaluate(() =>
      window.room.send(new TextEncoder().encode('hello-manual-v2'), { delivery: 'reliable' })
    )
    await expect.poll(() => m2.evaluate(() => window.rx)).toContain('hello-manual-v2')

    await Promise.all([
      m1.evaluate(() => window.room.leave()),
      m2.evaluate(() => window.room.leave())
    ])
  } finally {
    await Promise.all([ctx1.close(), ctx2.close()])
  }
})

test('playground fail-closed UX: rejects corrupted #c= invite and blocks password invite without crypto.subtle', async ({
  browser
}) => {
  const ctx = await browser.newContext()
  try {
    // 1. Corrupted #c= invite shows explicit error (never silently joins open room)
    const p1 = await ctx.newPage()
    await p1.goto(origin + '/#c=!!!corrupted-invite!!!')
    await expect(p1.locator('#error')).toContainText('Invalid or corrupted invite link')
    await expect(p1.locator('#password')).not.toHaveValue('')

    // 2. Password-protected #c= invite on simulated non-secure context (no crypto.subtle) blocks join fail-closed
    const p2 = await ctx.newPage()
    await p2.addInitScript(() => {
      Object.defineProperty(window.crypto, 'subtle', { value: undefined, configurable: true })
    })
    const inviteHash =
      'c=' +
      Buffer.from(JSON.stringify({ r: 'priv-room', p: 'secret-128-bit-val', pt: 1 })).toString(
        'base64url'
      )
    await p2.goto(origin + '/#' + inviteHash)
    await expect(p2.locator('#error')).toContainText('Web Crypto API is unavailable')
    await p2.locator('#joinBtn').click()
    await expect(p2.locator('#setupCard')).toBeVisible()
    await expect(p2.locator('#session')).toBeHidden()
  } finally {
    await ctx.close()
  }
})

test('real browser WebRTC: authorized password-room peers receive audio/video post-auth, support F5 reclaim, and survive fake-roster Sybil flood', async ({
  context
}) => {
  const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin + '/'), pB.goto(origin + '/')])

  const roomName = `sec-postauth-${Date.now()}`
  const pass = 'authorized-pass-128bit'

  // 1. Authorized peers with pre-attached audio+video stream exchange media post-auth
  //    AND survive a fake-roster flood from an adversarial adapter injecting 8 fake UUIDs
  //    when maxPeers is 2.
  const joinScript = async ({ name, password, attachMedia, injectFakeRoster }) => {
    const { joinRoom } = await import('/dist/room.js')
    const { tabSignaling } = await import('/dist/tabs.js')

    const baseAdapter = tabSignaling()
    const signaling = injectFakeRoster
      ? (discovery) => {
          const fakes = [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
            '00000000-0000-4000-8000-000000000003',
            '00000000-0000-4000-8000-000000000004'
          ]
          return baseAdapter({
            ...discovery,
            roster(peers) {
              discovery.roster([...fakes, ...peers])
            }
          })
        }
      : baseAdapter

    const room = joinRoom(name, {
      password,
      maxPeers: 2,
      signaling
    })
    window.__events = []
    window.__streams = []
    room.onPeerJoin((id) => window.__events.push({ type: 'join', id }))
    room.onPeerLeave((id) => window.__events.push({ type: 'leave', id }))
    room.onPeerStream((id, stream, meta) => {
      window.__streams.push({
        id,
        streamId: stream.id,
        tag: meta.tag ?? null,
        tracks: stream.getTracks().map((t) => t.kind)
      })
    })
    window.__room = room

    if (attachMedia) {
      const audioCtx = new AudioContext()
      const osc = audioCtx.createOscillator()
      const dest = audioCtx.createMediaStreamDestination()
      osc.connect(dest)
      osc.start()
      const canvas = document.createElement('canvas')
      canvas.width = 32
      canvas.height = 32
      canvas.getContext('2d').fillRect(0, 0, 32, 32)
      const videoTrack = canvas.captureStream(5).getVideoTracks()[0]
      const audioTrack = dest.stream.getAudioTracks()[0]
      const stream = new MediaStream([audioTrack, videoTrack])
      room.addStream(stream, { tag: 'av-post-auth' })
      window.__cleanupMedia = async () => {
        for (const t of stream.getTracks()) t.stop()
        await audioCtx.close()
      }
    }
    return room.id
  }

  const [idA, idB] = await Promise.all([
    pA.evaluate(joinScript, {
      name: roomName,
      password: pass,
      attachMedia: true,
      injectFakeRoster: true
    }),
    pB.evaluate(joinScript, {
      name: roomName,
      password: pass,
      attachMedia: false,
      injectFakeRoster: false
    })
  ])

  await expect.poll(() => pA.evaluate(() => window.__room.peers)).toContain(idB)
  await expect.poll(() => pB.evaluate(() => window.__room.peers)).toContain(idA)
  await expect
    .poll(() => pB.evaluate(() => window.__streams.length), { timeout: 10_000 })
    .toBeGreaterThan(0)
  const receivedStream = await pB.evaluate(() => window.__streams[0])
  expect(receivedStream.id).toBe(idA)
  expect(receivedStream.tag).toBe('av-post-auth')
  expect(receivedStream.tracks.sort()).toEqual(['audio', 'video'])

  // 2. Reload peer B (F5 reclaim in password-protected room):
  //    Peer A must emit leave(idB) strictly BEFORE join(idB2) without waiting 8s disconnectGrace.
  await pB.reload()
  const idB2 = await pB.evaluate(joinScript, {
    name: roomName,
    password: pass,
    attachMedia: false,
    injectFakeRoster: false
  })
  expect(idB2).not.toBe(idB)

  await expect.poll(() => pA.evaluate(() => window.__room.peers)).toContain(idB2)
  const eventsOnA = await pA.evaluate(() => window.__events)
  const leaveOldIdx = eventsOnA.findIndex((e) => e.type === 'leave' && e.id === idB)
  const joinNewIdx = eventsOnA.findIndex((e) => e.type === 'join' && e.id === idB2)
  expect(leaveOldIdx).toBeGreaterThanOrEqual(0)
  expect(joinNewIdx).toBeGreaterThan(leaveOldIdx)

  await pA.evaluate(async () => {
    window.__room.leave()
    await window.__cleanupMedia?.()
  })
  await pB.evaluate(() => window.__room.leave())
})
