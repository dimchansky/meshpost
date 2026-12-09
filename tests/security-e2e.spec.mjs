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

test('real browser WebRTC: untrusted RTCPeerConnection stalling auth & sending canonical forged MAC receives ZERO media/data/reclaim (with positive reclaim control)', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const result = await page.evaluate(async () => {
    const { createRoomCrypto, toBase64Url } = await import('/dist/crypto.js')
    const { buildProtectedReclaimStorageKey } = await import('/dist/room-reclaim.js')
    const { decodeCanonicalBase64Url } = await import('/dist/identity.js')

    // Synthesize a live browser audio + video MediaStream (WebAudio oscillator + animated canvas)
    const audioCtx = new AudioContext()
    const osc = audioCtx.createOscillator()
    const dest = audioCtx.createMediaStreamDestination()
    osc.connect(dest)
    osc.start()

    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 64
    const ctx2d = canvas.getContext('2d')
    let tick = 0
    const drawTimer = setInterval(() => {
      ctx2d.fillStyle = tick++ % 2 === 0 ? '#ff0000' : '#00ff00'
      ctx2d.fillRect(0, 0, 64, 64)
    }, 50)
    ctx2d.fillStyle = '#ff0000'
    ctx2d.fillRect(0, 0, 64, 64)
    const canvasStream = canvas.captureStream(15)
    const liveStream = new MediaStream([
      ...dest.stream.getAudioTracks(),
      ...canvasStream.getVideoTracks()
    ])

    // Seed a CANONICAL 16-byte F5 reclaim secret under the room's HKDF-derived protected storage key!
    const roomPassword = 'strong-128-bit-room-secret'
    const reclaimSecret = toBase64Url(new TextEncoder().encode('ReclaimSecret16B'))
    if (!decodeCanonicalBase64Url(reclaimSecret, 22, 16)) {
      throw new Error('Test bug: reclaimSecret is not canonical 16-byte base64url')
    }
    const preRc = createRoomCrypto(roomPassword, 'e2e-sec-app', 'media-leak-room')
    const reclaimKey = buildProtectedReclaimStorageKey(await preRc.deriveReclaimScope())
    preRc.dispose()
    sessionStorage.setItem(
      reclaimKey,
      JSON.stringify({
        id: '99999999-0000-4000-8000-000000000009',
        secret: reclaimSecret,
        ts: Date.now()
      })
    )

    // Intentionally insecure plaintext signaling wiring honest room to a RAW rogue RTCPeerConnection
    // and later to an authorized peer (positive control for reclaim delivery).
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
    let dAuth
    let authRoomId = ''
    let rogueSawAuthInit = false

    const canonicalWrongMac = toBase64Url(new Uint8Array(32).fill(0x55))
    if (!decodeCanonicalBase64Url(canonicalWrongMac, 43, 32)) {
      throw new Error('Test bug: canonicalWrongMac is not canonical 32-byte base64url')
    }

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
      // Deliberately send auth-init and STALL without sending auth-proof yet!
      if (
        typeof data === 'string' &&
        data.startsWith('meshpost/2/auth-init:') &&
        !rogueSawAuthInit
      ) {
        rogueSawAuthInit = true
        const rogueNonce = toBase64Url(new Uint8Array(16).fill(0x22))
        rogueRel.send('meshpost/2/auth-init:' + JSON.stringify({ v: 2, n: rogueNonce }))
      }
    }

    const honestErrors = []
    const honestJoins = []
    const identity = await Meshpost.createIdentity()
    const room = Meshpost.joinRoom('media-leak-room', {
      appId: 'e2e-sec-app',
      password: roomPassword,
      identity,
      rtcConfig: { iceServers: [] },
      signaling(discovery) {
        dHonest = discovery
        discovery.status('online')
        return {
          trickle: true,
          send(to, signal) {
            if (to === rogueId) {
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
            }
            if (to === authRoomId && dAuth) {
              dAuth.receive(discovery.self, Meshpost.withLoopbackFallback(signal))
              return true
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

    // Wait until honest room consumed the canonical reclaim secret from sessionStorage
    const consumeDeadline = Date.now() + 5_000
    while (Date.now() < consumeDeadline && sessionStorage.getItem(reclaimKey) !== null) {
      await new Promise((r) => setTimeout(r, 10))
    }
    const reclaimWasConsumed = sessionStorage.getItem(reclaimKey) === null

    dHonest.roster([rogueId])

    // Wait for DTLS + SCTP open and honest auth-init arrival
    const initDeadline = Date.now() + 10_000
    while (Date.now() < initDeadline && !rogueSawAuthInit) {
      await new Promise((r) => setTimeout(r, 20))
    }

    // PHASE A: Rogue deliberately holds DTLS open & stalls auth for 450ms — sample inbound-rtp stats WHILE OPEN!
    const readRtpStats = async (pc) => {
      const stats = await pc.getStats()
      let bytes = 0
      let packets = 0
      for (const report of stats.values()) {
        if (report.type === 'inbound-rtp') {
          bytes += report.bytesReceived ?? 0
          packets += report.packetsReceived ?? 0
        }
      }
      return { bytes, packets, connState: pc.connectionState }
    }

    const stalledSamples = []
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 150))
      stalledSamples.push(await readRtpStats(roguePc))
    }

    // PHASE B: Now rogue sends a CANONICALLY VALID 32-byte, cryptographically WRONG MAC!
    rogueRel.send('meshpost/2/auth-proof:' + JSON.stringify({ v: 2, mac: canonicalWrongMac }))

    const authFailDeadline = Date.now() + 10_000
    while (Date.now() < authFailDeadline && !honestErrors.some((e) => e.code === 'auth-failed')) {
      await new Promise((r) => setTimeout(r, 20))
    }
    await new Promise((r) => setTimeout(r, 150))
    const finalRogueStats = await readRtpStats(roguePc)
    roguePc.close()

    // PHASE C (POSITIVE CONTROL): An authorized peer connects to the SAME honest room and MUST receive
    // the exact canonical reclaimSecret inside meshpost/1/hello: (strictly after auth)!
    const authWireFrames = []
    const OrigPC = window.RTCPeerConnection
    class SniffPC extends OrigPC {
      createDataChannel(label, init) {
        const dc = super.createDataChannel(label, init)
        if (init?.id === 1) {
          dc.addEventListener('message', ({ data }) => {
            if (typeof data === 'string') authWireFrames.push(data)
          })
        }
        return dc
      }
    }
    const authRoom = Meshpost.joinRoom('media-leak-room', {
      appId: 'e2e-sec-app',
      password: roomPassword,
      rtcConfig: { iceServers: [] },
      RTCPeerConnection: SniffPC,
      signaling(discovery) {
        dAuth = discovery
        authRoomId = discovery.self
        discovery.status('online')
        return {
          trickle: true,
          send(_to, signal) {
            dHonest.receive(discovery.self, Meshpost.withLoopbackFallback(signal))
            return true
          },
          close() {}
        }
      }
    })
    dHonest.roster([authRoom.id])
    dAuth.roster([room.id])

    const authDeadline = Date.now() + 10_000
    while (Date.now() < authDeadline && !authRoom.peers.includes(room.id)) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const authorizedPeerConnected = authRoom.peers.includes(room.id)
    const authProofIdx = authWireFrames.findIndex((f) => f.startsWith('meshpost/2/auth-proof:'))
    const authHelloWithReclaimIdx = authWireFrames.findIndex(
      (f) => f.startsWith('meshpost/1/hello:') && f.includes(reclaimSecret)
    )

    authRoom.leave()
    room.leave()
    clearInterval(drawTimer)
    for (const t of liveStream.getTracks()) t.stop()
    await audioCtx.close()

    return {
      reclaimWasConsumed,
      rogueSawAuthInit,
      honestErrors,
      honestJoins,
      rogueTracksReceived,
      stalledSamples,
      finalRogueStats,
      observedOfferSdp,
      rogueObservedFrames,
      leakedReclaim: rogueObservedFrames.some((f) => String(f.data).includes(reclaimSecret)),
      leakedIdentity: rogueObservedFrames.some((f) => String(f.data).includes(identity.publicKey)),
      leakedState: rogueObservedFrames.some((f) => String(f.data).includes('TOP_SECRET_STATE')),
      authorizedPeerConnected,
      positiveControlGotReclaimAfterAuth:
        authProofIdx >= 0 && authHelloWithReclaimIdx > authProofIdx
    }
  })

  expect(result.reclaimWasConsumed).toBe(true)
  expect(result.rogueSawAuthInit).toBe(true)
  expect(
    result.honestErrors.some(
      (e) => e.code === 'auth-failed' && /verification failed/i.test(e.message)
    )
  ).toBe(true)
  expect(result.honestJoins).not.toContain('ffffffff-ffff-4fff-bfff-ffffffffffff')
  expect(result.observedOfferSdp).not.toMatch(/m=audio|m=video|a=msid:/)
  expect(result.rogueTracksReceived).toBe(0)
  for (const sample of result.stalledSamples) {
    expect(sample.bytes).toBe(0)
    expect(sample.packets).toBe(0)
  }
  expect(result.finalRogueStats.bytes).toBe(0)
  expect(result.finalRogueStats.packets).toBe(0)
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
  // Positive control: the exact same reclaimSecret WAS transmitted to an authorized peer strictly after auth!
  expect(result.authorizedPeerConnected).toBe(true)
  expect(result.positiveControlGotReclaimAfterAuth).toBe(true)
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
    // 1. Corrupted & contradictory #c= invites show explicit error (never silently join open room)
    const p1 = await ctx.newPage()
    for (const badHash of [
      '#c=!!!corrupted-invite!!!',
      '#c=' + Buffer.from(JSON.stringify({ r: 'bad-null', p: null })).toString('base64url'),
      '#c=' + Buffer.from(JSON.stringify({ r: 'bad-pt', pt: 1 })).toString('base64url'),
      '#c=' + Buffer.from(JSON.stringify({ r: 'bad-ws', p: '   ' })).toString('base64url')
    ]) {
      await p1.goto('about:blank')
      await p1.goto(origin + '/' + badHash)
      await expect(p1.locator('#error')).toContainText('Invalid or corrupted invite link')
      await expect(p1.locator('#password')).not.toHaveValue('')
    }

    // 1b. Whitespace-only password typed manually in form is rejected fail-closed (not trimmed to open room)
    await p1.goto(origin + '/')
    await p1.locator('#password').fill('   ')
    await p1.locator('#joinBtn').click()
    await expect(p1.locator('#error')).toContainText('only of whitespace')
    await expect(p1.locator('#setupCard')).toBeVisible()
    await expect(p1.locator('#session')).toBeHidden()

    // 1c. privateTopic preference lifecycle:
    //     temporary password clear & manual toggle restore checked default; explicit uncheck is preserved!
    await p1.goto('about:blank')
    await p1.goto(origin + '/')
    await p1.locator('#advancedSummary').click()
    await expect(p1.locator('#privateTopic')).toBeChecked()
    // Clear password -> temporarily disabled & unchecked; regenerate -> restored to checked!
    await p1.locator('#password').fill('')
    await expect(p1.locator('#privateTopic')).toBeDisabled()
    await expect(p1.locator('#privateTopic')).not.toBeChecked()
    await p1.locator('#regenPassword').click()
    await expect(p1.locator('#privateTopic')).toBeEnabled()
    await expect(p1.locator('#privateTopic')).toBeChecked()
    // Toggle automatic -> manual -> automatic -> still checked!
    await p1.locator('#modeToggle').click()
    await p1.locator('#modeToggle').click()
    await expect(p1.locator('#privateTopic')).toBeChecked()
    // Explicit user opt-out (uncheck) is preserved across password clear & re-entry!
    await p1.locator('#privateTopic').uncheck()
    await p1.locator('#password').fill('')
    await p1.locator('#password').fill('reentered-secret')
    await expect(p1.locator('#privateTopic')).not.toBeChecked()

    // 1d. Exact whitespace-padded password in #c= is preserved verbatim (matches joinRoom semantics)
    const paddedHash =
      'c=' +
      Buffer.from(JSON.stringify({ r: 'padded-room', p: ' edge-pass ', pt: 1 })).toString(
        'base64url'
      )
    await p1.goto('about:blank')
    await p1.goto(origin + '/#' + paddedHash)
    await expect(p1.locator('#password')).toHaveValue(' edge-pass ')

    // 1e. Manual mode Refresh button generates a fresh encrypted contact card without leaving the room
    await p1.goto('about:blank')
    await p1.goto(origin + '/#mode=manual')
    await p1.locator('#password').fill('manual-refresh-secret')
    await p1.locator('#joinBtn').click()
    await expect(p1.locator('#contact')).not.toHaveValue('')
    const firstCard = await p1.locator('#contact').inputValue()
    expect(JSON.parse(firstCard).v).toBe(2)
    await p1.locator('#refreshContact').click()
    await expect(p1.locator('#manualHint')).toContainText('Fresh contact code generated')
    const secondCard = await p1.locator('#contact').inputValue()
    expect(secondCard).not.toBe(firstCard)
    expect(JSON.parse(secondCard).v).toBe(2)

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

test('real browser WebRTC: authorized password-room peers receive real RTP audio/video, chat, state, RPC, blobs post-auth, support isolated F5 reclaim, and survive fake-roster flood', async ({
  context
}) => {
  const [pA, pB] = await Promise.all([context.newPage(), context.newPage()])
  await Promise.all([pA.goto(origin + '/'), pB.goto(origin + '/')])

  const roomName = `sec-postauth-${Date.now()}`
  const pass = 'authorized-pass-128bit'

  const joinScript = async ({ name, password, attachMedia, injectFakeRoster }) => {
    const { joinRoom } = await import('/dist/room.js')
    const { tabSignaling } = await import('/dist/tabs.js')
    const { createChannel } = await import('/dist/channel.js')
    const { createPeerState } = await import('/dist/state.js')
    const { createRpc } = await import('/dist/rpc.js')
    const { createBlobChannel } = await import('/dist/blob.js')

    window.__trackedPcs = []
    const OrigPC = window.RTCPeerConnection
    class TrackedPC extends OrigPC {
      constructor(cfg) {
        super(cfg)
        window.__trackedPcs.push(this)
      }
    }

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
      RTCPeerConnection: TrackedPC,
      signaling
    })
    window.__events = []
    window.__streams = []
    window.__chatRx = []
    window.__blobRx = []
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
    const chat = createChannel(room, 'chat', { delivery: 'reliable' })
    chat.onPacket((from, bytes) => window.__chatRx.push([from, new TextDecoder().decode(bytes)]))
    const state = createPeerState(room, 'profile', {
      initial: { role: attachMedia ? 'sender' : 'receiver' }
    })
    const rpc = createRpc(room, 'echo')
    rpc.handle((_from, req) => ({ echoed: req.msg }))
    const blobs = createBlobChannel(room, 'files')
    blobs.onBlob((from, bytes) =>
      window.__blobRx.push({
        from,
        len: bytes.byteLength,
        first: bytes[0],
        last: bytes[bytes.byteLength - 1]
      })
    )

    window.__room = room
    window.__chat = chat
    window.__state = state
    window.__rpc = rpc
    window.__blobs = blobs

    if (attachMedia) {
      const audioCtx = new AudioContext()
      const osc = audioCtx.createOscillator()
      const dest = audioCtx.createMediaStreamDestination()
      osc.connect(dest)
      osc.start()
      const canvas = document.createElement('canvas')
      canvas.width = 64
      canvas.height = 64
      const ctx2d = canvas.getContext('2d')
      let frameTick = 0
      const drawTimer = setInterval(() => {
        ctx2d.fillStyle = frameTick++ % 2 === 0 ? '#11aa55' : '#2244cc'
        ctx2d.fillRect(0, 0, 64, 64)
      }, 60)
      ctx2d.fillStyle = '#11aa55'
      ctx2d.fillRect(0, 0, 64, 64)
      const videoTrack = canvas.captureStream(15).getVideoTracks()[0]
      const audioTrack = dest.stream.getAudioTracks()[0]
      const stream = new MediaStream([audioTrack, videoTrack])
      room.addStream(stream, { tag: 'av-post-auth' })
      window.__cleanupMedia = async () => {
        clearInterval(drawTimer)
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

  // Verify REAL inbound-rtp packets and bytes > 0 arrive at authorized peer B!
  await expect
    .poll(
      async () =>
        pB.evaluate(async () => {
          let packets = 0
          let bytes = 0
          for (const pc of window.__trackedPcs) {
            if (pc.connectionState !== 'connected') continue
            const stats = await pc.getStats()
            for (const report of stats.values()) {
              if (report.type === 'inbound-rtp') {
                packets += report.packetsReceived ?? 0
                bytes += report.bytesReceived ?? 0
              }
            }
          }
          return { packets, bytes }
        }),
      { timeout: 10_000 }
    )
    .toEqual(expect.objectContaining({ packets: expect.any(Number), bytes: expect.any(Number) }))
  const rtpTotals = await pB.evaluate(async () => {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      let packets = 0
      let bytes = 0
      for (const pc of window.__trackedPcs) {
        if (pc.connectionState !== 'connected') continue
        const stats = await pc.getStats()
        for (const report of stats.values()) {
          if (report.type === 'inbound-rtp') {
            packets += report.packetsReceived ?? 0
            bytes += report.bytesReceived ?? 0
          }
        }
      }
      if (packets > 0 && bytes > 0) return { packets, bytes }
      await new Promise((r) => setTimeout(r, 100))
    }
    return { packets: 0, bytes: 0 }
  })
  expect(rtpTotals.packets).toBeGreaterThan(0)
  expect(rtpTotals.bytes).toBeGreaterThan(0)

  // Verify real post-auth chat message, replicated PeerState, RPC call, and >16 KiB blob transfer!
  await pA.evaluate(() => window.__chat.send(new TextEncoder().encode('post-auth-msg')))
  await expect.poll(() => pB.evaluate(() => window.__chatRx)).toContainEqual([idA, 'post-auth-msg'])
  await expect
    .poll(() => pB.evaluate((a) => window.__state.get(a), idA))
    .toEqual({ role: 'sender' })
  const rpcRes = await pB.evaluate((a) => window.__rpc.call(a, { msg: 'ping-auth' }), idA)
  expect(rpcRes).toEqual({ echoed: 'ping-auth' })
  await pA.evaluate(async () => {
    const payload = new Uint8Array(32 * 1024)
    payload[0] = 0xab
    payload[payload.length - 1] = 0xcd
    await window.__blobs.send(payload)
  })
  await expect
    .poll(() => pB.evaluate(() => window.__blobRx))
    .toContainEqual({ from: idA, len: 32 * 1024, first: 0xab, last: 0xcd })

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

test('real browser WebRTC MITM: active splicing across two established DTLS connections is rejected by DTLS fingerprint binding with ZERO live or post-reject media/data leakage', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const result = await page.evaluate(async () => {
    const { createRoomCrypto, verifyPeerAuthMac } = await import('/dist/crypto.js')
    const { decodeCanonicalBase64Url, extractUniqueDtlsFingerprint } = await import(
      '/dist/identity.js'
    )

    // Synthesize live audio + video stream on Alice
    const audioCtx = new AudioContext()
    const osc = audioCtx.createOscillator()
    const dest = audioCtx.createMediaStreamDestination()
    osc.connect(dest)
    osc.start()
    const canvas = document.createElement('canvas')
    canvas.width = 48
    canvas.height = 48
    canvas.getContext('2d').fillRect(0, 0, 48, 48)
    const liveStream = new MediaStream([
      ...dest.stream.getAudioTracks(),
      ...canvas.captureStream(10).getVideoTracks()
    ])

    // Malloy sits in the middle with TWO independent real browser RTCPeerConnections
    // (mitmToA <-> Alice, mitmToB <-> Bob) and does NOT know the room password.
    const mitmToA = new RTCPeerConnection({ iceServers: [] })
    const mitmToB = new RTCPeerConnection({ iceServers: [] })
    const makePair = (pc) => ({
      u: pc.createDataChannel('meshpost/1/unreliable', {
        negotiated: true,
        id: 0,
        ordered: false,
        maxRetransmits: 0,
        protocol: 'mitm-app'
      }),
      r: pc.createDataChannel('meshpost/1/reliable', {
        negotiated: true,
        id: 1,
        ordered: true,
        protocol: 'mitm-app'
      })
    })
    const chA = makePair(mitmToA)
    const chB = makePair(mitmToB)

    let legAOpened = false
    let legBOpened = false
    let mitmTracks = 0
    let forwardedInits = 0
    let forwardedProofs = 0
    let liveMitmRtpBytes = 0
    let sampledLiveStats = false
    const mitmObservedA = []
    const mitmObservedB = []
    const qToB = []
    const qToA = []

    const sampleMitmRtp = async () => {
      let total = 0
      for (const pc of [mitmToA, mitmToB]) {
        const stats = await pc.getStats()
        for (const report of stats.values()) {
          if (report.type === 'inbound-rtp') total += report.bytesReceived ?? 0
        }
      }
      return total
    }

    const flush = (dc, q) => {
      while (dc.readyState === 'open' && q.length > 0) {
        const frame = q.shift()
        if (typeof frame === 'string' && frame.startsWith('meshpost/2/auth-init:')) {
          forwardedInits++
        } else if (typeof frame === 'string' && frame.startsWith('meshpost/2/auth-proof:')) {
          forwardedProofs++
        }
        dc.send(frame)
      }
    }
    chA.r.onopen = () => {
      legAOpened = true
      flush(chA.r, qToA)
    }
    chB.r.onopen = () => {
      legBOpened = true
      flush(chB.r, qToB)
    }
    mitmToA.ontrack = () => mitmTracks++
    mitmToB.ontrack = () => mitmTracks++

    chA.r.onmessage = ({ data }) => {
      mitmObservedA.push(typeof data === 'string' ? data : 'BIN')
      if (!sampledLiveStats && legAOpened && legBOpened) {
        sampledLiveStats = true
        void sampleMitmRtp().then((b) => {
          liveMitmRtpBytes += b
        })
      }
      qToB.push(data)
      flush(chB.r, qToB)
    }
    chB.r.onmessage = ({ data }) => {
      mitmObservedB.push(typeof data === 'string' ? data : 'BIN')
      qToA.push(data)
      flush(chA.r, qToA)
    }

    let dA
    let dB
    let idA = ''
    let idB = ''
    let attemptA = 0
    let attemptB = 0
    const errorsA = []
    const errorsB = []

    const makeSplicedAdapter = (side) => (discovery) => {
      if (side === 'A') {
        dA = discovery
        idA = discovery.self
      } else {
        dB = discovery
        idB = discovery.self
      }
      discovery.status('online')
      const myMitmPc = side === 'A' ? mitmToA : mitmToB
      const otherPeerId = () => (side === 'A' ? idB : idA)
      const setAttempt = (a) => {
        if (side === 'A') attemptA = a
        else attemptB = a
      }
      const getAttempt = () => (side === 'A' ? attemptA : attemptB)

      myMitmPc.onicecandidate = (e) => {
        if (e.candidate && getAttempt() > 0) {
          discovery.receive(
            otherPeerId(),
            Meshpost.withLoopbackFallback({
              kind: 'ice',
              attempt: getAttempt(),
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

      return {
        trickle: true,
        send(_to, signal) {
          if (signal.kind === 'offer') {
            setAttempt(signal.attempt)
            void (async () => {
              await myMitmPc.setRemoteDescription({ type: 'offer', sdp: signal.sdp })
              const ans = await myMitmPc.createAnswer()
              await myMitmPc.setLocalDescription(ans)
              discovery.receive(
                otherPeerId(),
                Meshpost.withLoopbackFallback({
                  kind: 'answer',
                  attempt: signal.attempt,
                  sdp: ans.sdp
                })
              )
            })()
          } else if (signal.kind === 'answer') {
            void myMitmPc.setRemoteDescription({ type: 'answer', sdp: signal.sdp }).catch(() => {})
          } else if (signal.kind === 'ice') {
            const fb = Meshpost.withLoopbackFallback(signal)
            for (const c of fb.candidates) {
              void myMitmPc.addIceCandidate(c).catch(() => {})
            }
          }
          return true
        },
        close() {}
      }
    }

    const roomSecret = 'shared-mitm-room-secret'
    const roomA = Meshpost.joinRoom('mitm-room', {
      appId: 'mitm-app',
      password: roomSecret,
      rtcConfig: { iceServers: [] },
      signaling: makeSplicedAdapter('A')
    })
    const roomB = Meshpost.joinRoom('mitm-room', {
      appId: 'mitm-app',
      password: roomSecret,
      rtcConfig: { iceServers: [] },
      signaling: makeSplicedAdapter('B')
    })
    roomA.addStream(liveStream, { tag: 'voice' })
    Meshpost.createPeerState(roomA, 'secret', { initial: { data: 'MITM_MUST_NOT_SEE' } })
    roomA.onError((e) => errorsA.push(e))
    roomB.onError((e) => errorsB.push(e))

    const answererIsB = idA < idB
    dA.roster([idB])
    dB.roster([idA])

    // Malloy initiates an independent DTLS offer toward the answerer peer
    const answererDiscovery = answererIsB ? dB : dA
    const answererMitmPc = answererIsB ? mitmToB : mitmToA
    const offererId = answererIsB ? idA : idB
    if (answererIsB) attemptB = 1
    else attemptA = 1
    const mitmOffer = await answererMitmPc.createOffer()
    await answererMitmPc.setLocalDescription(mitmOffer)
    answererDiscovery.receive(
      offererId,
      Meshpost.withLoopbackFallback({ kind: 'offer', attempt: 1, sdp: mitmOffer.sdp })
    )

    const deadline = Date.now() + 10_000
    while (
      Date.now() < deadline &&
      !(
        errorsA.some((e) => e.code === 'auth-failed') ||
        errorsB.some((e) => e.code === 'auth-failed')
      )
    ) {
      await new Promise((r) => setTimeout(r, 25))
    }
    await new Promise((r) => setTimeout(r, 250))

    // Capture the 4 independent DTLS fingerprints & cryptographically prove the spliced auth-proof
    // WAS valid for (Alice, mitmToA) yet INVALID for (Alice, Bob)!
    const fpAlice = extractUniqueDtlsFingerprint(mitmToA.remoteDescription?.sdp)
    const fpMitmA = extractUniqueDtlsFingerprint(mitmToA.localDescription?.sdp)
    const fpBob = extractUniqueDtlsFingerprint(mitmToB.remoteDescription?.sdp)
    const fpMitmB = extractUniqueDtlsFingerprint(mitmToB.localDescription?.sdp)
    const distinctFps = new Set([fpAlice, fpMitmA, fpBob, fpMitmB].filter(Boolean)).size

    const initA = mitmObservedA.find((f) => f.startsWith('meshpost/2/auth-init:'))
    const initB = mitmObservedB.find((f) => f.startsWith('meshpost/2/auth-init:'))
    const proofA = mitmObservedA.find((f) => f.startsWith('meshpost/2/auth-proof:'))
    const proofB = mitmObservedB.find((f) => f.startsWith('meshpost/2/auth-proof:'))
    let proofValidForAliceMitmLeg = false
    let proofValidForDirectAliceBob = false
    if (initA && initB && (proofA || proofB)) {
      const rc = createRoomCrypto(roomSecret, 'mitm-app', 'mitm-room')
      const key = await rc.derivePeerAuthKey()
      const nonceA = decodeCanonicalBase64Url(
        JSON.parse(initA.slice('meshpost/2/auth-init:'.length)).n,
        22,
        16
      )
      const nonceB = decodeCanonicalBase64Url(
        JSON.parse(initB.slice('meshpost/2/auth-init:'.length)).n,
        22,
        16
      )
      if (proofA) {
        const macA = decodeCanonicalBase64Url(
          JSON.parse(proofA.slice('meshpost/2/auth-proof:'.length)).mac,
          43,
          32
        )
        proofValidForAliceMitmLeg = await verifyPeerAuthMac(key, macA, {
          appId: 'mitm-app',
          room: 'mitm-room',
          proverId: idA,
          verifierId: idB,
          proverFp: fpAlice,
          verifierFp: fpMitmA,
          proverNonce: nonceA,
          verifierNonce: nonceB
        })
        proofValidForDirectAliceBob = await verifyPeerAuthMac(key, macA, {
          appId: 'mitm-app',
          room: 'mitm-room',
          proverId: idA,
          verifierId: idB,
          proverFp: fpAlice,
          verifierFp: fpBob,
          proverNonce: nonceA,
          verifierNonce: nonceB
        })
      } else if (proofB) {
        const macB = decodeCanonicalBase64Url(
          JSON.parse(proofB.slice('meshpost/2/auth-proof:'.length)).mac,
          43,
          32
        )
        proofValidForAliceMitmLeg = await verifyPeerAuthMac(key, macB, {
          appId: 'mitm-app',
          room: 'mitm-room',
          proverId: idB,
          verifierId: idA,
          proverFp: fpBob,
          verifierFp: fpMitmB,
          proverNonce: nonceB,
          verifierNonce: nonceA
        })
        proofValidForDirectAliceBob = await verifyPeerAuthMac(key, macB, {
          appId: 'mitm-app',
          room: 'mitm-room',
          proverId: idB,
          verifierId: idA,
          proverFp: fpBob,
          verifierFp: fpAlice,
          proverNonce: nonceB,
          verifierNonce: nonceA
        })
      }
      rc.dispose()
    }

    const finalMitmRtpBytes = await sampleMitmRtp()
    const peersA = [...roomA.peers]
    const peersB = [...roomB.peers]
    roomA.leave()
    roomB.leave()
    mitmToA.close()
    mitmToB.close()
    for (const t of liveStream.getTracks()) t.stop()
    await audioCtx.close()

    return {
      legAOpened,
      legBOpened,
      distinctFps,
      forwardedInits,
      forwardedProofs,
      proofValidForAliceMitmLeg,
      proofValidForDirectAliceBob,
      errorsA,
      errorsB,
      peersA,
      peersB,
      mitmTracks,
      liveMitmRtpBytes,
      finalMitmRtpBytes,
      mitmObservedA,
      mitmObservedB,
      leakedSecret: [...mitmObservedA, ...mitmObservedB].some((f) =>
        String(f).includes('MITM_MUST_NOT_SEE')
      )
    }
  })

  // 1. Both independent DTLS legs genuinely established with 4 distinct DTLS certificates
  expect(result.legAOpened).toBe(true)
  expect(result.legBOpened).toBe(true)
  expect(result.distinctFps).toBe(4)
  // 2. Malloy genuinely relayed BOTH nonces and a real cryptographic auth-proof between legs
  expect(result.forwardedInits).toBeGreaterThanOrEqual(2)
  expect(result.forwardedProofs).toBeGreaterThanOrEqual(1)
  // 3. Mathematical proof that rejection was caused by DTLS fingerprint binding (regression guard!)
  expect(result.proofValidForAliceMitmLeg).toBe(true)
  expect(result.proofValidForDirectAliceBob).toBe(false)
  // 4. Rejection reason is cryptographic verification failure (not message-order/format glitch)
  const allErrors = [...result.errorsA, ...result.errorsB]
  expect(
    allErrors.some((e) => e.code === 'auth-failed' && /verification failed/i.test(e.message))
  ).toBe(true)
  // 5. Neither peer promoted to ready; Malloy got ZERO live & final RTP bytes, ZERO tracks, ZERO app data
  expect(result.peersA).toEqual([])
  expect(result.peersB).toEqual([])
  expect(result.mitmTracks).toBe(0)
  expect(result.liveMitmRtpBytes).toBe(0)
  expect(result.finalMitmRtpBytes).toBe(0)
  expect(result.leakedSecret).toBe(false)
  for (const f of [...result.mitmObservedA, ...result.mitmObservedB]) {
    expect(f.startsWith('meshpost/2/auth-init:') || f.startsWith('meshpost/2/auth-proof:')).toBe(
      true
    )
  }
})

test('real browser WebRTC: addStream() rejecting a track owned by another publication leaks no audio across single peer and multi-peer broadcast (with positive audio RTP control)', async ({
  context,
  browserName
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const requireVideoRtp = !(browserName === 'webkit' && process.platform === 'linux')
  const result = await page.evaluate(
    async ({ requireVideoRtp }) => {
      const waitFor = async (fn, ms = 15_000, label = 'condition') => {
        const deadline = Date.now() + ms
        while (Date.now() < deadline) {
          if (await fn()) return
          await new Promise((r) => setTimeout(r, 40))
        }
        throw new Error('Timed out waiting for ' + label)
      }

      const createMemorySignaling = () => {
        const members = new Map()
        const broadcast = () => {
          const ids = [...members.keys()]
          for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
        }
        return () => (d) => {
          members.set(d.self, d)
          queueMicrotask(() => {
            if (!members.has(d.self)) return
            d.status('online')
            broadcast()
          })
          return {
            trickle: true,
            send(to, sig) {
              members.get(to)?.receive(d.self, sig)
              return true
            },
            close() {
              members.delete(d.self)
              broadcast()
            }
          }
        }
      }

      const makeCanvasVideoTrack = (colorA, colorB) => {
        const canvas = document.createElement('canvas')
        canvas.width = 64
        canvas.height = 64
        document.body.appendChild(canvas)
        const ctx2d = canvas.getContext('2d')
        let tick = 0
        const paint = () => {
          ctx2d.fillStyle = tick++ % 2 === 0 ? colorA : colorB
          ctx2d.fillRect(0, 0, 64, 64)
        }
        paint()
        const timer = setInterval(paint, 50)
        const stream = canvas.captureStream(15)
        const track = stream.getVideoTracks()[0]
        return {
          track,
          stop: () => {
            clearInterval(timer)
            track.stop()
            canvas.remove()
          }
        }
      }

      const makeAudioTrack = (freq) => {
        const audioCtx = new AudioContext()
        void audioCtx.resume().catch(() => {})
        const osc = audioCtx.createOscillator()
        osc.frequency.value = freq
        const dest = audioCtx.createMediaStreamDestination()
        osc.connect(dest)
        osc.start()
        const track = dest.stream.getAudioTracks()[0]
        return {
          track,
          stop: async () => {
            track.stop()
            try {
              osc.stop()
            } catch {}
            await audioCtx.close().catch(() => {})
          }
        }
      }

      const sumInboundRtpBytes = async (pcs, kind) => {
        let total = 0
        for (const pc of pcs) {
          if (pc.connectionState === 'closed') continue
          const report = await pc.getStats()
          for (const stat of report.values()) {
            if (stat.type === 'inbound-rtp' && (stat.kind === kind || stat.mediaType === kind)) {
              total += stat.bytesReceived ?? 0
            }
          }
        }
        return total
      }

      const makeTracker = () => {
        const pcs = []
        class TrackedRTCPeerConnection extends RTCPeerConnection {
          constructor(cfg) {
            super(cfg)
            pcs.push(this)
          }
        }
        return { pcs, RTCPeerConnection: TrackedRTCPeerConnection }
      }

      // --- Scenario A: Single-peer addStream() with a track owned by another publication ---
      const sigA = createMemorySignaling()
      const secretA = Meshpost.generateRoomSecret()
      const senderTracker = makeTracker()
      const receiverTracker = makeTracker()

      const sender = Meshpost.joinRoom('partial-addstream-a', {
        appId: 'media-rollback-a',
        password: secretA,
        signaling: sigA(),
        RTCPeerConnection: senderTracker.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const receiver = Meshpost.joinRoom('partial-addstream-a', {
        appId: 'media-rollback-a',
        password: secretA,
        signaling: sigA(),
        RTCPeerConnection: receiverTracker.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })

      const receivedStreams = []
      receiver.onPeerStream((_peerId, stream) => receivedStreams.push(stream))

      const vid1 = makeCanvasVideoTrack('#ff0000', '#00ff00')
      const vid2 = makeCanvasVideoTrack('#0000ff', '#ffff00')
      const forbiddenAudio = makeAudioTrack(440)
      const allowedAudio = makeAudioTrack(660)

      const videoStream1 = new MediaStream([vid1.track])
      const videoStream2 = new MediaStream([vid2.track])
      const compositeStream = new MediaStream([forbiddenAudio.track, vid1.track])
      const allowedAudioStream = new MediaStream([allowedAudio.track])

      try {
        await waitFor(
          () => sender.peers.includes(receiver.id) && receiver.peers.includes(sender.id),
          15_000,
          'Scenario A connect'
        )

        // 1. Add initial video stream and wait for renegotiation + real inbound video RTP
        sender.addStream(videoStream1)
        await waitFor(
          async () =>
            receivedStreams.some((s) => s.id === videoStream1.id) &&
            (!requireVideoRtp || (await sumInboundRtpBytes(receiverTracker.pcs, 'video')) > 0),
          15_000,
          'initial videoStream1 delivery'
        )
        const videoBytesBefore = await sumInboundRtpBytes(receiverTracker.pcs, 'video')

        // 2. Attempt to add composite stream [new forbidden audio, already-attached vid1]
        let addErrorName = null
        let addErrorMessage = null
        try {
          sender.addStream(compositeStream)
        } catch (err) {
          addErrorName = err?.name ?? String(err)
          addErrorMessage = err?.message ?? null
        }

        const activeTracksAfterFailedAdd = senderTracker.pcs.flatMap((pc) =>
          pc
            .getSenders()
            .map((s) => s.track?.id)
            .filter(Boolean)
        )
        const forbiddenAudioInSendersAfterFailedAdd = activeTracksAfterFailedAdd.includes(
          forbiddenAudio.track.id
        )
        const vid1InSendersAfterFailedAdd = activeTracksAfterFailedAdd.includes(vid1.track.id)

        // 3. Call public removeStream(compositeStream) as an app would on cleanup
        sender.removeStream(compositeStream)
        const activeTracksAfterRemove = senderTracker.pcs.flatMap((pc) =>
          pc
            .getSenders()
            .map((s) => s.track?.id)
            .filter(Boolean)
        )
        const forbiddenAudioInSendersAfterRemove = activeTracksAfterRemove.includes(
          forbiddenAudio.track.id
        )

        // 4. Add another allowed video stream to trigger normal renegotiation
        sender.addStream(videoStream2)
        await waitFor(
          () => receivedStreams.some((s) => s.id === videoStream2.id),
          15_000,
          'videoStream2 after renegotiation'
        )

        // Wait ~800ms to observe live RTP after renegotiation
        await new Promise((r) => setTimeout(r, 800))
        const activeTracksAfterRenegotiation = senderTracker.pcs.flatMap((pc) =>
          pc
            .getSenders()
            .map((s) => s.track?.id)
            .filter(Boolean)
        )
        const vid1StillActiveAfterRenegotiation = activeTracksAfterRenegotiation.includes(
          vid1.track.id
        )
        const vid2ActiveAfterRenegotiation = activeTracksAfterRenegotiation.includes(vid2.track.id)
        const forbiddenAudioInSendersAfterRenegotiation = activeTracksAfterRenegotiation.includes(
          forbiddenAudio.track.id
        )
        const videoBytesAfterRenegotiation = await sumInboundRtpBytes(receiverTracker.pcs, 'video')
        const inboundAudioBytesAfterRenegotiation = await sumInboundRtpBytes(
          receiverTracker.pcs,
          'audio'
        )
        const receiverAudioTracksAfterRenegotiation = receivedStreams.flatMap((s) =>
          s.getAudioTracks()
        ).length

        // 5. Positive control: intentionally add allowedAudioStream and verify audio RTP flows
        sender.addStream(allowedAudioStream)
        await waitFor(
          async () =>
            receivedStreams.some((s) => s.id === allowedAudioStream.id) &&
            (await sumInboundRtpBytes(receiverTracker.pcs, 'audio')) > 0,
          15_000,
          'positive control allowedAudioStream RTP'
        )
        const positiveControlAudioBytes = await sumInboundRtpBytes(receiverTracker.pcs, 'audio')

        sender.leave()
        receiver.leave()

        // --- Scenario B: Multi-peer broadcast with a track owned by another publication ---
        const sigB = createMemorySignaling()
        const secretB = Meshpost.generateRoomSecret()
        const bSenderTracker = makeTracker()
        const bPeer1Tracker = makeTracker()
        const bPeer2Tracker = makeTracker()

        const bSender = Meshpost.joinRoom('partial-addstream-b', {
          appId: 'media-rollback-b',
          password: secretB,
          signaling: sigB(),
          RTCPeerConnection: bSenderTracker.RTCPeerConnection,
          rtcConfig: { iceServers: [] }
        })
        const bPeer1 = Meshpost.joinRoom('partial-addstream-b', {
          appId: 'media-rollback-b',
          password: secretB,
          signaling: sigB(),
          RTCPeerConnection: bPeer1Tracker.RTCPeerConnection,
          rtcConfig: { iceServers: [] }
        })
        const bPeer2 = Meshpost.joinRoom('partial-addstream-b', {
          appId: 'media-rollback-b',
          password: secretB,
          signaling: sigB(),
          RTCPeerConnection: bPeer2Tracker.RTCPeerConnection,
          rtcConfig: { iceServers: [] }
        })

        const peer1Streams = []
        const peer2Streams = []
        bPeer1.onPeerStream((_p, s) => peer1Streams.push(s))
        bPeer2.onPeerStream((_p, s) => peer2Streams.push(s))

        const bVid1 = makeCanvasVideoTrack('#ff00ff', '#00ffff')
        const bVid2 = makeCanvasVideoTrack('#ffa500', '#008000')
        const bForbiddenAudio = makeAudioTrack(520)
        const bVideoStream1 = new MediaStream([bVid1.track])
        const bVideoStream2 = new MediaStream([bVid2.track])
        const bComposite = new MediaStream([bForbiddenAudio.track, bVid1.track])

        try {
          await waitFor(
            () =>
              bSender.peers.includes(bPeer1.id) &&
              bSender.peers.includes(bPeer2.id) &&
              bPeer1.peers.includes(bSender.id) &&
              bPeer2.peers.includes(bSender.id),
            15_000,
            'Scenario B 3-peer connect'
          )

          // Attach bVideoStream1 ONLY to bPeer2; broadcasting bComposite (which reuses bVid1) must be rejected
          bSender.addStream(bVideoStream1, { to: bPeer2.id })
          await waitFor(
            () => peer2Streams.some((s) => s.id === bVideoStream1.id),
            15_000,
            'bPeer2 initial video'
          )

          let broadcastErrorName = null
          let broadcastErrorMessage = null
          try {
            bSender.addStream(bComposite)
          } catch (err) {
            broadcastErrorName = err?.name ?? String(err)
            broadcastErrorMessage = err?.message ?? null
          }

          const bSenderActiveTrackIds = bSenderTracker.pcs.flatMap((pc) =>
            pc
              .getSenders()
              .map((s) => s.track?.id)
              .filter(Boolean)
          )
          const bForbiddenAudioInAnySender = bSenderActiveTrackIds.includes(
            bForbiddenAudio.track.id
          )
          const bVid1SenderCount = bSenderActiveTrackIds.filter(
            (id) => id === bVid1.track.id
          ).length

          // Trigger renegotiation on bPeer1 with allowed bVideoStream2
          bSender.addStream(bVideoStream2, { to: bPeer1.id })
          await waitFor(
            () => peer1Streams.some((s) => s.id === bVideoStream2.id),
            15_000,
            'bPeer1 allowed video'
          )
          await new Promise((r) => setTimeout(r, 800))
          const peer1InboundAudioBytes = await sumInboundRtpBytes(bPeer1Tracker.pcs, 'audio')
          const peer2InboundAudioBytes = await sumInboundRtpBytes(bPeer2Tracker.pcs, 'audio')

          // Late joiner bPeer3 must NOT receive bComposite either (it was never published)
          const bPeer3 = Meshpost.joinRoom('partial-addstream-b', {
            appId: 'media-rollback-b',
            password: secretB,
            signaling: sigB(),
            rtcConfig: { iceServers: [] }
          })
          const peer3Streams = []
          bPeer3.onPeerStream((_p, s) => peer3Streams.push(s))
          await waitFor(() => bPeer3.peers.includes(bSender.id), 15_000, 'bPeer3 connect')
          await new Promise((r) => setTimeout(r, 500))
          const peer3ReceivedStreamCount = peer3Streams.length

          bPeer3.leave()
          bSender.leave()
          bPeer1.leave()
          bPeer2.leave()

          return {
            scenarioA: {
              addErrorName,
              addErrorMessage,
              videoBytesBefore,
              videoBytesAfterRenegotiation,
              forbiddenAudioInSendersAfterFailedAdd,
              vid1InSendersAfterFailedAdd,
              vid1StillActiveAfterRenegotiation,
              vid2ActiveAfterRenegotiation,
              forbiddenAudioInSendersAfterRemove,
              forbiddenAudioInSendersAfterRenegotiation,
              inboundAudioBytesAfterRenegotiation,
              receiverAudioTracksAfterRenegotiation,
              positiveControlAudioBytes
            },
            scenarioB: {
              broadcastErrorName,
              broadcastErrorMessage,
              bForbiddenAudioInAnySender,
              bVid1SenderCount,
              peer1InboundAudioBytes,
              peer2InboundAudioBytes,
              peer3ReceivedStreamCount
            }
          }
        } finally {
          bVid1.stop()
          bVid2.stop()
          await bForbiddenAudio.stop()
        }
      } finally {
        vid1.stop()
        vid2.stop()
        await forbiddenAudio.stop()
        await allowedAudio.stop()
      }
    },
    { requireVideoRtp }
  )

  // Scenario A assertions
  // A track owned by another publication is rejected synchronously; nothing is published.
  expect(result.scenarioA.addErrorName).toBe('Error')
  expect(result.scenarioA.addErrorMessage).toBe('Track is already published in another stream')
  expect(result.scenarioA.forbiddenAudioInSendersAfterFailedAdd).toBe(false)
  expect(result.scenarioA.vid1InSendersAfterFailedAdd).toBe(true)
  expect(result.scenarioA.vid1StillActiveAfterRenegotiation).toBe(true)
  expect(result.scenarioA.vid2ActiveAfterRenegotiation).toBe(true)
  expect(result.scenarioA.forbiddenAudioInSendersAfterRemove).toBe(false)
  expect(result.scenarioA.forbiddenAudioInSendersAfterRenegotiation).toBe(false)
  if (requireVideoRtp) {
    expect(result.scenarioA.videoBytesAfterRenegotiation).toBeGreaterThan(
      result.scenarioA.videoBytesBefore
    )
  }
  expect(result.scenarioA.inboundAudioBytesAfterRenegotiation).toBe(0)
  expect(result.scenarioA.receiverAudioTracksAfterRenegotiation).toBe(0)
  expect(result.scenarioA.positiveControlAudioBytes).toBeGreaterThan(0)

  // Scenario B assertions
  expect(result.scenarioB.broadcastErrorName).toBe('Error')
  expect(result.scenarioB.broadcastErrorMessage).toBe(
    'Track is already published in another stream'
  )
  expect(result.scenarioB.bForbiddenAudioInAnySender).toBe(false)
  expect(result.scenarioB.bVid1SenderCount).toBe(1) // only bPeer2's original videoStream1
  expect(result.scenarioB.peer1InboundAudioBytes).toBe(0)
  expect(result.scenarioB.peer2InboundAudioBytes).toBe(0)
  expect(result.scenarioB.peer3ReceivedStreamCount).toBe(0)
})

test('real browser WebRTC: replaceStreamTrack() updates pre-ready open-room senders, succeeds on ready links, and drops only the failing link (media-error) on partial multi-peer failure without mutating the caller stream', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const result = await page.evaluate(async () => {
    const waitFor = async (fn, ms = 15_000, label = 'condition') => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        if (await fn()) return
        await new Promise((r) => setTimeout(r, 40))
      }
      throw new Error('Timed out waiting for ' + label)
    }

    const createMemorySignaling = ({ holdAnswers = false } = {}) => {
      const members = new Map()
      const heldAnswers = []
      let answerGateOpen = !holdAnswers
      const broadcast = () => {
        const ids = [...members.keys()]
        for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
      }
      return {
        releaseAnswers() {
          answerGateOpen = true
          while (heldAnswers.length > 0) {
            const [to, from, sig] = heldAnswers.shift()
            members.get(to)?.receive(from, sig)
          }
        },
        signaling: () => (d) => {
          members.set(d.self, d)
          queueMicrotask(() => {
            if (!members.has(d.self)) return
            d.status('online')
            broadcast()
          })
          return {
            trickle: true,
            send(to, sig) {
              if (!answerGateOpen && sig.kind === 'answer') {
                heldAnswers.push([to, d.self, sig])
                return true
              }
              members.get(to)?.receive(d.self, sig)
              return true
            },
            close() {
              members.delete(d.self)
              broadcast()
            }
          }
        }
      }
    }

    const makeAudioTrack = (freq) => {
      const audioCtx = new AudioContext()
      void audioCtx.resume().catch(() => {})
      const osc = audioCtx.createOscillator()
      osc.frequency.value = freq
      const dest = audioCtx.createMediaStreamDestination()
      osc.connect(dest)
      osc.start()
      const track = dest.stream.getAudioTracks()[0]
      return {
        track,
        stop: async () => {
          track.stop()
          try {
            osc.stop()
          } catch {}
          await audioCtx.close().catch(() => {})
        }
      }
    }

    const sumInboundAudioBytes = async (pcs) => {
      let total = 0
      for (const pc of pcs) {
        if (pc.connectionState === 'closed') continue
        const report = await pc.getStats()
        for (const stat of report.values()) {
          if (
            stat.type === 'inbound-rtp' &&
            (stat.kind === 'audio' || stat.mediaType === 'audio')
          ) {
            total += stat.bytesReceived ?? 0
          }
        }
      }
      return total
    }

    const makeTracker = () => {
      const pcs = []
      class TrackedPC extends RTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          pcs.push(this)
        }
      }
      return { pcs, RTCPeerConnection: TrackedPC }
    }

    // --- Case 1: Open room, replaceStreamTrack() BEFORE ready on initial offerer ---
    const openBus = createMemorySignaling({ holdAnswers: true })
    const openT1 = makeTracker()
    const openT2 = makeTracker()
    const openA = Meshpost.joinRoom('replace-open-preready', {
      appId: 'replace-open',
      signaling: openBus.signaling(),
      RTCPeerConnection: openT1.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })
    const openB = Meshpost.joinRoom('replace-open-preready', {
      appId: 'replace-open',
      signaling: openBus.signaling(),
      RTCPeerConnection: openT2.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })
    // Initial offerer is whichever room has the smaller UUID (self < peerId)
    const offerer = openA.id < openB.id ? openA : openB
    const answerer = openA.id < openB.id ? openB : openA
    const offererTracker = openA.id < openB.id ? openT1 : openT2
    const answererTracker = openA.id < openB.id ? openT2 : openT1

    const openOld = makeAudioTrack(330)
    const openNew = makeAudioTrack(550)
    const openStream = new MediaStream([openOld.track])
    const openRemoteStreams = []
    answerer.onPeerStream((_p, s) => openRemoteStreams.push(s))

    let case1
    try {
      // Attach stream on initial offerer before link finishes connecting
      offerer.addStream(openStream)
      await waitFor(
        () =>
          offererTracker.pcs.some((pc) =>
            pc.getSenders().some((s) => s.track?.id === openOld.track.id)
          ),
        10_000,
        'open-room initial offerer pre-ready addTrack(oldTrack)'
      )
      const readyBeforeReplace = offerer.peers.length > 0

      let replacePromiseResolved = false
      await offerer.replaceStreamTrack(openStream, openOld.track, openNew.track)
      replacePromiseResolved = true

      const senderTracksBeforeReady = offererTracker.pcs.flatMap((pc) =>
        pc.getSenders().map((s) => s.track?.id ?? null)
      )

      openBus.releaseAnswers()
      await waitFor(
        () => offerer.peers.includes(answerer.id) && answerer.peers.includes(offerer.id),
        15_000,
        'open-room ready after pre-ready replaceStreamTrack'
      )
      await waitFor(
        async () =>
          openRemoteStreams.length > 0 && (await sumInboundAudioBytes(answererTracker.pcs)) > 0,
        15_000,
        'open-room receiver inbound audio RTP'
      )

      const senderTracksAfterReady = offererTracker.pcs.flatMap((pc) =>
        pc.getSenders().map((s) => s.track?.id ?? null)
      )
      const openInboundAudioBytes = await sumInboundAudioBytes(answererTracker.pcs)
      case1 = {
        readyBeforeReplace,
        replacePromiseResolved,
        oldTrackId: openOld.track.id,
        newTrackId: openNew.track.id,
        oldTrackReadyState: openOld.track.readyState,
        localStreamTrackIds: openStream.getTracks().map((t) => t.id),
        senderTracksBeforeReady,
        senderTracksAfterReady,
        openRemoteAudioTracks: openRemoteStreams.flatMap((s) => s.getAudioTracks()).length,
        openInboundAudioBytes
      }
    } finally {
      openA.leave()
      openB.leave()
      await openOld.stop()
      await openNew.stop()
    }

    // --- Case 2 & 3: Protected room with 2 peers (successful replace + partial failure drops one link) ---
    const protBus = createMemorySignaling()
    const secret = Meshpost.generateRoomSecret()
    const senderTracker = makeTracker()
    const peer1Tracker = makeTracker()
    const peer2Tracker = makeTracker()

    const sender = Meshpost.joinRoom('replace-protected', {
      appId: 'replace-prot',
      password: secret,
      signaling: protBus.signaling(),
      RTCPeerConnection: senderTracker.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })
    const peer1 = Meshpost.joinRoom('replace-protected', {
      appId: 'replace-prot',
      password: secret,
      signaling: protBus.signaling(),
      RTCPeerConnection: peer1Tracker.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })
    const peer2 = Meshpost.joinRoom('replace-protected', {
      appId: 'replace-prot',
      password: secret,
      signaling: protBus.signaling(),
      RTCPeerConnection: peer2Tracker.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })

    const peer1Streams = []
    const peer2Streams = []
    const senderErrors = []
    const senderLeaves = []
    peer1.onPeerStream((_p, s) => peer1Streams.push(s))
    peer2.onPeerStream((_p, s) => peer2Streams.push(s))
    sender.onError((e) => senderErrors.push(e.code))
    sender.onPeerLeave((id) => senderLeaves.push(id))

    const t1 = makeAudioTrack(440)
    const t2 = makeAudioTrack(660)
    const t3 = makeAudioTrack(880)
    const sharedStream = new MediaStream([t1.track])

    try {
      await waitFor(
        () =>
          sender.peers.includes(peer1.id) &&
          sender.peers.includes(peer2.id) &&
          peer1.peers.includes(sender.id) &&
          peer2.peers.includes(sender.id),
        15_000,
        'protected 3-peer connect'
      )

      sender.addStream(sharedStream)
      await waitFor(
        async () =>
          peer1Streams.length > 0 &&
          peer2Streams.length > 0 &&
          (await sumInboundAudioBytes(peer1Tracker.pcs)) > 0 &&
          (await sumInboundAudioBytes(peer2Tracker.pcs)) > 0,
        15_000,
        'protected initial audio RTP on both peers'
      )

      // Case 2: Successful replaceStreamTrack(t1 -> t2) across both ready peers
      const p1BytesBeforeSuccess = await sumInboundAudioBytes(peer1Tracker.pcs)
      const p2BytesBeforeSuccess = await sumInboundAudioBytes(peer2Tracker.pcs)
      let successPromiseResolved = false
      await sender.replaceStreamTrack(sharedStream, t1.track, t2.track)
      successPromiseResolved = true

      const senderTracksAfterSuccess = senderTracker.pcs
        .filter((pc) => pc.connectionState !== 'closed')
        .flatMap((pc) => pc.getSenders().map((s) => s.track?.id ?? null))

      await waitFor(
        async () =>
          (await sumInboundAudioBytes(peer1Tracker.pcs)) > p1BytesBeforeSuccess &&
          (await sumInboundAudioBytes(peer2Tracker.pcs)) > p2BytesBeforeSuccess,
        10_000,
        'audio RTP continuing after successful replaceStreamTrack'
      )
      const p1BytesAfterSuccess = await sumInboundAudioBytes(peer1Tracker.pcs)
      const p2BytesAfterSuccess = await sumInboundAudioBytes(peer2Tracker.pcs)

      const case2 = {
        successPromiseResolved,
        oldTrackId: t1.track.id,
        newTrackId: t2.track.id,
        oldTrackReadyState: t1.track.readyState,
        localStreamTrackIds: sharedStream.getTracks().map((t) => t.id),
        senderTracksAfterSuccess,
        p1BytesBeforeSuccess,
        p1BytesAfterSuccess,
        p2BytesBeforeSuccess,
        p2BytesAfterSuccess
      }

      // Case 3: Partial failure with 2 peers — 1st link converges, 2nd link's replaceTrack() rejects.
      // New contract: the call still resolves; the failing link is dropped with media-error and
      // retried; the healthy link carries t3; no open link keeps sending t2.
      const activePcs = senderTracker.pcs.filter(
        (pc) =>
          pc.connectionState !== 'closed' &&
          pc.getSenders().some((s) => s.track?.id === t2.track.id)
      )
      const activeSenders = activePcs.flatMap((pc) =>
        pc.getSenders().filter((s) => s.track?.id === t2.track.id)
      )
      if (activeSenders.length !== 2 || activePcs.length !== 2) {
        throw new Error('Expected exactly 2 active audio senders, got ' + activeSenders.length)
      }
      const failingSender = activeSenders[1]
      const failingPc = activePcs.find((pc) => pc.getSenders().includes(failingSender))
      const healthySender = activeSenders[0]
      const peer1PcCountBeforeFailure = peer1Tracker.pcs.length
      const peer2PcCountBeforeFailure = peer2Tracker.pcs.length
      const origReplaceTrack = failingSender.replaceTrack.bind(failingSender)
      let failOnce = true
      failingSender.replaceTrack = async (nextTrack) => {
        if (failOnce && nextTrack === t3.track) {
          failOnce = false
          throw new DOMException(
            'Simulated sender replaceTrack failure',
            'InvalidModificationError'
          )
        }
        return origReplaceTrack(nextTrack)
      }

      let partialErrorName = null
      let partialResolved = false
      try {
        await sender.replaceStreamTrack(sharedStream, t2.track, t3.track)
        partialResolved = true
      } catch (err) {
        partialErrorName = err?.name ?? String(err)
      }

      // Synchronously after the promise settles (I4): the failing link sends nothing (its senders
      // were stopped at once; the link then resets its reliable channel and closes shortly
      // after) and no open sender carries anything other than the new snapshot track.
      const failingPcStoppedOnSettle =
        failingPc.signalingState === 'closed' ||
        failingPc.getSenders().every((s) => s.track === null)
      await waitFor(
        () => failingPc.connectionState === 'closed' || failingPc.signalingState === 'closed',
        2_000,
        'failing link closed'
      )
      const healthySenderTrackOnSettle = healthySender.track?.id ?? null
      const openSenderTracksOnSettle = senderTracker.pcs
        .filter((pc) => pc.connectionState !== 'closed' && pc.signalingState !== 'closed')
        .flatMap((pc) => pc.getSenders().map((s) => s.track?.id ?? null))
        .filter(Boolean)
      const mediaErrorEmitted = senderErrors.includes('media-error')
      const droppedPeerId = senderLeaves[0] ?? null
      const healthyPeerTracker = droppedPeerId === peer1.id ? peer2Tracker : peer1Tracker
      const droppedPeerTracker = droppedPeerId === peer1.id ? peer1Tracker : peer2Tracker
      const droppedPcCountBefore =
        droppedPeerId === peer1.id ? peer1PcCountBeforeFailure : peer2PcCountBeforeFailure
      const healthyPcCountBefore =
        droppedPeerId === peer1.id ? peer2PcCountBeforeFailure : peer1PcCountBeforeFailure

      // Healthy peer keeps receiving audio on its existing link.
      const healthyBytesBeforeCheck = await sumInboundAudioBytes(healthyPeerTracker.pcs)
      await waitFor(
        async () => (await sumInboundAudioBytes(healthyPeerTracker.pcs)) > healthyBytesBeforeCheck,
        10_000,
        'healthy peer audio RTP continuing after partial failure'
      )
      const healthyBytesAfterCheck = await sumInboundAudioBytes(healthyPeerTracker.pcs)

      // The dropped peer is retried and receives audio again on a fresh link carrying t3.
      await waitFor(
        async () =>
          sender.peers.includes(peer1.id) &&
          sender.peers.includes(peer2.id) &&
          (await sumInboundAudioBytes(droppedPeerTracker.pcs.slice(droppedPcCountBefore))) > 0,
        25_000,
        'dropped peer reconnects and receives audio RTP'
      )
      const openSenderTracksAfterRetry = senderTracker.pcs
        .filter((pc) => pc.connectionState !== 'closed' && pc.signalingState !== 'closed')
        .flatMap((pc) => pc.getSenders().map((s) => s.track?.id ?? null))
        .filter(Boolean)

      const case3 = {
        partialErrorName,
        partialResolved,
        mediaErrorEmitted,
        droppedPeerId,
        failingPcStoppedOnSettle,
        healthySenderTrackOnSettle,
        openSenderTracksOnSettle,
        openSenderTracksAfterRetry,
        healthyPeerCreatedNewPc: healthyPeerTracker.pcs.length > healthyPcCountBefore,
        originalTrackId: t1.track.id,
        previousTrackId: t2.track.id,
        newTrackId: t3.track.id,
        oldTrackReadyState: t2.track.readyState,
        newTrackReadyState: t3.track.readyState,
        localStreamTrackIds: sharedStream.getTracks().map((t) => t.id),
        healthyBytesBeforeCheck,
        healthyBytesAfterCheck
      }

      return { case1, case2, case3 }
    } finally {
      sender.leave()
      peer1.leave()
      peer2.leave()
      await t1.stop()
      await t2.stop()
      await t3.stop()
    }
  })

  // Case 1: open room pre-ready replaceStreamTrack
  expect(result.case1.readyBeforeReplace).toBe(false)
  expect(result.case1.replacePromiseResolved).toBe(true)
  expect(result.case1.oldTrackReadyState).toBe('live')
  // Room snapshots tracks and never mutates the caller's MediaStream.
  expect(result.case1.localStreamTrackIds).toEqual([result.case1.oldTrackId])
  expect(result.case1.senderTracksBeforeReady).toContain(result.case1.newTrackId)
  expect(result.case1.senderTracksBeforeReady).not.toContain(result.case1.oldTrackId)
  expect(result.case1.senderTracksAfterReady).toContain(result.case1.newTrackId)
  expect(result.case1.senderTracksAfterReady).not.toContain(result.case1.oldTrackId)
  expect(result.case1.openRemoteAudioTracks).toBeGreaterThanOrEqual(1)
  expect(result.case1.openInboundAudioBytes).toBeGreaterThan(0)

  // Case 2: protected room successful replaceStreamTrack
  expect(result.case2.successPromiseResolved).toBe(true)
  expect(result.case2.oldTrackReadyState).toBe('live')
  expect(result.case2.localStreamTrackIds).toEqual([result.case2.oldTrackId])
  expect(result.case2.senderTracksAfterSuccess).toEqual([
    result.case2.newTrackId,
    result.case2.newTrackId
  ])
  expect(result.case2.p1BytesAfterSuccess).toBeGreaterThan(result.case2.p1BytesBeforeSuccess)
  expect(result.case2.p2BytesAfterSuccess).toBeGreaterThan(result.case2.p2BytesBeforeSuccess)

  // Case 3: partial failure resolves; only the failing link is dropped (media-error) and retried
  expect(result.case3.partialErrorName).toBe(null)
  expect(result.case3.partialResolved).toBe(true)
  expect(result.case3.mediaErrorEmitted).toBe(true)
  expect(result.case3.droppedPeerId).not.toBe(null)
  expect(result.case3.failingPcStoppedOnSettle).toBe(true)
  expect(result.case3.healthySenderTrackOnSettle).toBe(result.case3.newTrackId)
  expect(result.case3.openSenderTracksOnSettle.length).toBeGreaterThan(0)
  for (const id of result.case3.openSenderTracksOnSettle) expect(id).toBe(result.case3.newTrackId)
  expect(result.case3.openSenderTracksAfterRetry.length).toBeGreaterThanOrEqual(2)
  for (const id of result.case3.openSenderTracksAfterRetry) {
    expect(id).toBe(result.case3.newTrackId)
  }
  expect(result.case3.healthyPeerCreatedNewPc).toBe(false)
  expect(result.case3.oldTrackReadyState).toBe('live')
  expect(result.case3.newTrackReadyState).toBe('live')
  expect(result.case3.localStreamTrackIds).toEqual([result.case3.originalTrackId])
  expect(result.case3.healthyBytesAfterCheck).toBeGreaterThan(result.case3.healthyBytesBeforeCheck)
})

test('real browser WebRTC: addStream() ignores empty MediaStreams for both broadcast and targeted peers (with positive explicit addStream control)', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const result = await page.evaluate(async () => {
    const waitFor = async (fn, ms = 15_000, label = 'condition') => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        if (await fn()) return
        await new Promise((r) => setTimeout(r, 40))
      }
      throw new Error('Timed out waiting for ' + label)
    }

    const members = new Map()
    let discoveryOpen = false
    const broadcast = () => {
      if (!discoveryOpen) return
      const ids = [...members.keys()]
      for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
    }
    const sig = () => (d) => {
      members.set(d.self, d)
      queueMicrotask(() => {
        if (!members.has(d.self)) return
        d.status('online')
        broadcast()
      })
      return {
        trickle: true,
        send(to, s) {
          members.get(to)?.receive(d.self, s)
          return true
        },
        close() {
          members.delete(d.self)
          broadcast()
        }
      }
    }

    const makeAudioTrack = (freq) => {
      const audioCtx = new AudioContext()
      void audioCtx.resume().catch(() => {})
      const osc = audioCtx.createOscillator()
      osc.frequency.value = freq
      const dest = audioCtx.createMediaStreamDestination()
      osc.connect(dest)
      osc.start()
      const track = dest.stream.getAudioTracks()[0]
      return {
        track,
        stop: async () => {
          track.stop()
          try {
            osc.stop()
          } catch {}
          await audioCtx.close().catch(() => {})
        }
      }
    }

    const sumInboundAudioBytes = async (pcs) => {
      let total = 0
      for (const pc of pcs) {
        if (pc.connectionState === 'closed') continue
        const report = await pc.getStats()
        for (const stat of report.values()) {
          if (
            stat.type === 'inbound-rtp' &&
            (stat.kind === 'audio' || stat.mediaType === 'audio')
          ) {
            total += stat.bytesReceived ?? 0
          }
        }
      }
      return total
    }

    const makeTracker = () => {
      const pcs = []
      class TrackedPC extends RTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          pcs.push(this)
        }
      }
      return { pcs, RTCPeerConnection: TrackedPC }
    }

    const secret = Meshpost.generateRoomSecret()
    const senderTracker = makeTracker()
    const lateTracker = makeTracker()
    const sender = Meshpost.joinRoom('empty-stream-room', {
      appId: 'empty-stream-app',
      password: secret,
      signaling: sig(),
      RTCPeerConnection: senderTracker.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })
    const latePeer = Meshpost.joinRoom('empty-stream-room', {
      appId: 'empty-stream-app',
      password: secret,
      signaling: sig(),
      RTCPeerConnection: lateTracker.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })

    const lateStreams = []
    latePeer.onPeerStream((_p, s) => lateStreams.push(s))

    const aBroadcast = makeAudioTrack(440)
    const aTargeted = makeAudioTrack(660)
    const emptyBroadcast = new MediaStream()
    const emptyTargeted = new MediaStream()

    try {
      // 1. Register both empty streams (broadcast & targeted to latePeer.id) BEFORE tracks exist
      sender.addStream(emptyBroadcast, { tag: 'empty-b' })
      sender.addStream(emptyTargeted, { to: latePeer.id, tag: 'empty-t' })

      // 2. Later mutate both streams via native MediaStream.addTrack() WITHOUT calling room.addStream() again
      emptyBroadcast.addTrack(aBroadcast.track)
      emptyTargeted.addTrack(aTargeted.track)

      // 3. Now let latePeer discover and connect to sender
      discoveryOpen = true
      broadcast()
      await waitFor(
        () => sender.peers.includes(latePeer.id) && latePeer.peers.includes(sender.id),
        15_000,
        'latePeer connect'
      )

      await new Promise((r) => setTimeout(r, 800))
      const senderTracksAfterLateJoin = senderTracker.pcs.flatMap((pc) =>
        pc
          .getSenders()
          .map((s) => s.track?.id)
          .filter(Boolean)
      )
      const lateStreamsBeforeExplicitAdd = lateStreams.length
      const lateAudioBytesBeforeExplicitAdd = await sumInboundAudioBytes(lateTracker.pcs)

      // 4. Positive control: explicit room.addStream() AFTER track is present MUST transmit audio
      sender.addStream(emptyBroadcast, { tag: 'explicit-b' })
      await waitFor(
        async () =>
          lateStreams.some((s) => s.id === emptyBroadcast.id) &&
          (await sumInboundAudioBytes(lateTracker.pcs)) > 0,
        15_000,
        'positive control explicit addStream audio RTP'
      )
      const senderTracksAfterExplicitAdd = senderTracker.pcs.flatMap((pc) =>
        pc
          .getSenders()
          .map((s) => s.track?.id)
          .filter(Boolean)
      )
      const lateAudioBytesAfterExplicitAdd = await sumInboundAudioBytes(lateTracker.pcs)

      return {
        broadcastTrackId: aBroadcast.track.id,
        targetedTrackId: aTargeted.track.id,
        senderTracksAfterLateJoin,
        lateStreamsBeforeExplicitAdd,
        lateAudioBytesBeforeExplicitAdd,
        senderTracksAfterExplicitAdd,
        lateAudioBytesAfterExplicitAdd
      }
    } finally {
      sender.leave()
      latePeer.leave()
      await aBroadcast.stop()
      await aTargeted.stop()
    }
  })

  expect(result.senderTracksAfterLateJoin).toEqual([])
  expect(result.lateStreamsBeforeExplicitAdd).toBe(0)
  expect(result.lateAudioBytesBeforeExplicitAdd).toBe(0)
  expect(result.senderTracksAfterExplicitAdd).toEqual([result.broadcastTrackId])
  expect(result.lateAudioBytesAfterExplicitAdd).toBeGreaterThan(0)
})

test('real browser WebRTC: voice.setMuted(true/false) during in-flight switchDevice() mutes/unmutes the new source immediately (verified on decoded remote audio)', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })
  // Satisfy browser Autoplay Policy (Firefox/WebKit) so receiver AudioContext can resume cleanly.
  await page.click('body')

  const result = await page.evaluate(async () => {
    const waitFor = async (fn, ms = 15_000, label = 'condition') => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        if (await fn()) return
        await new Promise((r) => setTimeout(r, 40))
      }
      throw new Error('Timed out waiting for ' + label)
    }

    const members = new Map()
    const broadcast = () => {
      const ids = [...members.keys()]
      for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
    }
    const sig = () => (d) => {
      members.set(d.self, d)
      queueMicrotask(() => {
        if (!members.has(d.self)) return
        d.status('online')
        broadcast()
      })
      return {
        trickle: true,
        send(to, s) {
          members.get(to)?.receive(d.self, s)
          return true
        },
        close() {
          members.delete(d.self)
          broadcast()
        }
      }
    }

    const makeToneStream = (freq) => {
      const ctx = new AudioContext()
      void ctx.resume().catch(() => {})
      const osc = ctx.createOscillator()
      osc.frequency.value = freq
      const gain = ctx.createGain()
      gain.gain.value = 0.4
      const dest = ctx.createMediaStreamDestination()
      osc.connect(gain)
      gain.connect(dest)
      osc.start()
      const track = dest.stream.getAudioTracks()[0]
      return {
        stream: dest.stream,
        track,
        stop: async () => {
          track.stop()
          try {
            osc.stop()
          } catch {}
          await ctx.close().catch(() => {})
        }
      }
    }

    const senderPcs = []
    const receiverPcs = []
    class TrackedSenderPC extends RTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        senderPcs.push(this)
      }
    }
    class TrackedReceiverPC extends RTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        receiverPcs.push(this)
      }
    }

    const secret = Meshpost.generateRoomSecret()
    const senderRoom = Meshpost.joinRoom('voice-mute-race', {
      appId: 'voice-mute-race-app',
      password: secret,
      signaling: sig(),
      RTCPeerConnection: TrackedSenderPC,
      rtcConfig: { iceServers: [] }
    })
    const receiverRoom = Meshpost.joinRoom('voice-mute-race', {
      appId: 'voice-mute-race-app',
      password: secret,
      signaling: sig(),
      RTCPeerConnection: TrackedReceiverPC,
      rtcConfig: { iceServers: [] }
    })

    // Decode incoming WebRTC audio on receiver via AudioContext + AnalyserNode (+ muted <audio> sink for Chromium
    // and zero-gain destination sink so Firefox's audio graph pulls AnalyserNode).
    const rxAudioCtx = new AudioContext()
    void rxAudioCtx.resume().catch(() => {})
    const analyser = rxAudioCtx.createAnalyser()
    analyser.fftSize = 4096
    analyser.smoothingTimeConstant = 0
    const zeroGain = rxAudioCtx.createGain()
    zeroGain.gain.value = 0
    analyser.connect(zeroGain)
    zeroGain.connect(rxAudioCtx.destination)
    const rxAudioEl = document.createElement('audio')
    rxAudioEl.muted = true
    rxAudioEl.autoplay = true
    rxAudioEl.hidden = true
    document.body.appendChild(rxAudioEl)

    let rxConnected = false
    receiverRoom.onPeerStream((_peerId, stream) => {
      if (rxConnected || stream.getAudioTracks().length === 0) return
      rxConnected = true
      rxAudioEl.srcObject = stream
      void rxAudioEl.play().catch(() => {})
      const src = rxAudioCtx.createMediaStreamSource(stream)
      src.connect(analyser)
    })

    const readStatsAudioLevel = async () => {
      let maxLevel = 0
      for (const pc of receiverPcs) {
        if (pc.connectionState === 'closed') continue
        for (const stat of (await pc.getStats()).values()) {
          if (
            stat.type === 'inbound-rtp' &&
            (stat.kind === 'audio' || stat.mediaType === 'audio') &&
            typeof stat.audioLevel === 'number'
          ) {
            if (stat.audioLevel > maxLevel) maxLevel = stat.audioLevel
          }
        }
      }
      return maxLevel
    }

    const measureDecodedAudio = async (durationMs = 300) => {
      const timeBuf = new Float32Array(analyser.fftSize)
      const freqBuf = new Float32Array(analyser.frequencyBinCount)
      let maxRms = 0
      let maxStatsLevel = 0
      let bestPeakHz = 0
      let bestPeakDb = -Infinity
      const end = Date.now() + durationMs
      while (Date.now() < end) {
        analyser.getFloatTimeDomainData(timeBuf)
        let sumSq = 0
        for (let i = 0; i < timeBuf.length; i++) sumSq += timeBuf[i] * timeBuf[i]
        const rms = Math.sqrt(sumSq / timeBuf.length)
        if (rms > maxRms) {
          maxRms = rms
          analyser.getFloatFrequencyData(freqBuf)
          let maxBin = 0
          let maxDb = -Infinity
          for (let b = 1; b < freqBuf.length; b++) {
            if (freqBuf[b] > maxDb) {
              maxDb = freqBuf[b]
              maxBin = b
            }
          }
          if (maxDb > bestPeakDb) {
            bestPeakDb = maxDb
            bestPeakHz = Math.round((maxBin * rxAudioCtx.sampleRate) / analyser.fftSize)
          }
        }
        const level = await readStatsAudioLevel()
        if (level > maxStatsLevel) maxStatsLevel = level
        await new Promise((r) => setTimeout(r, 30))
      }
      // Prefer WebAudio PCM RMS whenever AudioContext clock is advancing; fall back to WebRTC
      // decoder `inbound-rtp.audioLevel` only on headless Linux runners without an audio sink.
      const signal = rxAudioCtx.currentTime > 0 ? maxRms : maxStatsLevel
      return {
        signal: Number(signal.toFixed(4)),
        maxRms: Number(maxRms.toFixed(4)),
        maxStatsLevel: Number(maxStatsLevel.toFixed(4)),
        peakHz: bestPeakHz
      }
    }

    const tones = {
      'mic-440': makeToneStream(440),
      'mic-660': makeToneStream(660),
      'mic-880': makeToneStream(880)
    }

    const origMediaDevices = navigator.mediaDevices
    const origGetUserMedia = origMediaDevices?.getUserMedia?.bind(origMediaDevices)
    const fakeGetUserMedia = async (constraints) => {
      const devId =
        constraints?.audio?.deviceId?.exact ?? constraints?.audio?.deviceId?.ideal ?? 'mic-440'
      const entry = tones[devId] ?? tones['mic-440']
      return entry.stream
    }
    if (origMediaDevices) {
      Object.defineProperty(origMediaDevices, 'getUserMedia', {
        configurable: true,
        writable: true,
        value: fakeGetUserMedia
      })
    } else {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: fakeGetUserMedia }
      })
    }

    const voice = Meshpost.createVoice(senderRoom, {
      deviceId: 'mic-440',
      speakingDetection: false,
      autoUnlock: false
    })

    try {
      await waitFor(
        () =>
          senderRoom.peers.includes(receiverRoom.id) && receiverRoom.peers.includes(senderRoom.id),
        15_000,
        'voice-mute-race connect'
      )

      await voice.startMic()
      await waitFor(() => rxConnected, 15_000, 'receiver audio stream')

      // Wait until initial 440 Hz tone is decoded on receiver
      let initialAudio = { signal: 0, maxRms: 0, maxStatsLevel: 0, peakHz: 0 }
      await waitFor(
        async () => {
          initialAudio = await measureDecodedAudio(120)
          return initialAudio.signal > 0.02
        },
        10_000,
        'initial 440 Hz decoded audio'
      )

      // Gate active audio sender's replaceTrack to hit the switchDevice() race window deterministically
      const audioSender = senderPcs
        .filter((pc) => pc.connectionState !== 'closed')
        .flatMap((pc) => pc.getSenders())
        .find((s) => s.track === tones['mic-440'].track)
      if (!audioSender) throw new Error('Active audio sender not found')
      const origReplaceTrack = audioSender.replaceTrack.bind(audioSender)
      let gateActive = false
      let notifyGateHit = null
      let releaseGate = null
      audioSender.replaceTrack = async (nextTrack) => {
        if (gateActive) {
          gateActive = false
          notifyGateHit?.()
          await new Promise((r) => (releaseGate = r))
        }
        return origReplaceTrack(nextTrack)
      }

      // --- Race 1: setMuted(true) DURING in-flight switchDevice('mic-660') ---
      gateActive = true
      let gateHitP = new Promise((r) => (notifyGateHit = r))
      const muteSwapP = voice.switchDevice('mic-660')
      await gateHitP
      voice.setMuted(true)
      const track660EnabledDuringSwap = tones['mic-660'].track.enabled
      releaseGate()
      const statusAfterMuteSwap = await muteSwapP
      const snapshotAfterMuteSwap = voice.getSnapshot()
      const senderTrackAfterMuteSwap = audioSender.track === tones['mic-660'].track
      const senderEnabledAfterMuteSwap = audioSender.track?.enabled ?? null

      // Drain audio pipeline, then verify receiver decodes SILENCE (zero 660 Hz leakage)
      await new Promise((r) => setTimeout(r, 450))
      const mutedDecoded = await measureDecodedAudio(350)

      // --- Positive control: unmuting the EXACT same 660 Hz track produces audible 660 Hz tone ---
      voice.setMuted(false)
      let unmutedControlDecoded = { signal: 0, maxRms: 0, maxStatsLevel: 0, peakHz: 0 }
      await waitFor(
        async () => {
          unmutedControlDecoded = await measureDecodedAudio(150)
          return unmutedControlDecoded.signal > 0.02
        },
        10_000,
        'positive control 660 Hz decoded audio'
      )

      // --- Race 2 (reverse): start muted, call setMuted(false) DURING in-flight switchDevice('mic-880') ---
      voice.setMuted(true)
      await new Promise((r) => setTimeout(r, 350))
      gateActive = true
      gateHitP = new Promise((r) => (notifyGateHit = r))
      const unmuteSwapP = voice.switchDevice('mic-880')
      await gateHitP
      voice.setMuted(false)
      const track880EnabledDuringSwap = tones['mic-880'].track.enabled
      releaseGate()
      const statusAfterUnmuteSwap = await unmuteSwapP
      const snapshotAfterUnmuteSwap = voice.getSnapshot()
      const senderTrackAfterUnmuteSwap = audioSender.track === tones['mic-880'].track
      const senderEnabledAfterUnmuteSwap = audioSender.track?.enabled ?? null

      let reverseUnmuteDecoded = { signal: 0, maxRms: 0, maxStatsLevel: 0, peakHz: 0 }
      await waitFor(
        async () => {
          reverseUnmuteDecoded = await measureDecodedAudio(150)
          return reverseUnmuteDecoded.signal > 0.02
        },
        10_000,
        'reverse unmute 880 Hz decoded audio'
      )

      return {
        initialAudio,
        muteRace: {
          track660EnabledDuringSwap,
          statusAfterMuteSwap,
          snapshotMicStatus: snapshotAfterMuteSwap.micStatus,
          senderTrackAfterMuteSwap,
          senderEnabledAfterMuteSwap,
          mutedDecoded
        },
        positiveControl660: unmutedControlDecoded,
        unmuteRace: {
          track880EnabledDuringSwap,
          statusAfterUnmuteSwap,
          snapshotMicStatus: snapshotAfterUnmuteSwap.micStatus,
          senderTrackAfterUnmuteSwap,
          senderEnabledAfterUnmuteSwap,
          reverseUnmuteDecoded
        }
      }
    } finally {
      voice.close()
      senderRoom.leave()
      receiverRoom.leave()
      rxAudioEl.remove()
      await rxAudioCtx.close().catch(() => {})
      for (const t of Object.values(tones)) await t.stop()
      if (origMediaDevices && origGetUserMedia) {
        Object.defineProperty(origMediaDevices, 'getUserMedia', {
          configurable: true,
          writable: true,
          value: origGetUserMedia
        })
      }
    }
  })

  // Initial audible 440 Hz check
  expect(result.initialAudio.signal).toBeGreaterThan(0.02)
  // Race 1: mute during switchDevice -> new track immediately muted, receiver hears silence
  expect(result.muteRace.track660EnabledDuringSwap).toBe(false)
  expect(result.muteRace.statusAfterMuteSwap).toBe('muted')
  expect(result.muteRace.snapshotMicStatus).toBe('muted')
  expect(result.muteRace.senderTrackAfterMuteSwap).toBe(true)
  expect(result.muteRace.senderEnabledAfterMuteSwap).toBe(false)
  expect(result.muteRace.mutedDecoded.signal).toBeLessThan(0.01)
  // Positive control: unmuting that exact 660 Hz track produces audible tone on receiver
  expect(result.positiveControl660.signal).toBeGreaterThan(0.02)
  // Race 2: unmute during muted switchDevice -> new track immediately enabled, receiver hears 880 Hz
  expect(result.unmuteRace.track880EnabledDuringSwap).toBe(true)
  expect(result.unmuteRace.statusAfterUnmuteSwap).toBe('live')
  expect(result.unmuteRace.snapshotMicStatus).toBe('live')
  expect(result.unmuteRace.senderTrackAfterUnmuteSwap).toBe(true)
  expect(result.unmuteRace.senderEnabledAfterUnmuteSwap).toBe(true)
  expect(result.unmuteRace.reverseUnmuteDecoded.signal).toBeGreaterThan(0.02)
})

test('real browser WebRTC: concurrent/stale replaceStreamTrack() never publishes two sources, and a per-link replace failure drops only that link (media-error, no rollback) while the healthy link carries the new track', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })

  const result = await page.evaluate(async () => {
    const waitFor = async (fn, ms = 15_000, label = 'condition') => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        if (await fn()) return
        await new Promise((r) => setTimeout(r, 40))
      }
      throw new Error('Timed out waiting for ' + label)
    }

    const members = new Map()
    const broadcast = () => {
      const ids = [...members.keys()]
      for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
    }
    const sig = () => (d) => {
      members.set(d.self, d)
      queueMicrotask(() => {
        if (!members.has(d.self)) return
        d.status('online')
        broadcast()
      })
      return {
        trickle: true,
        send(to, s) {
          members.get(to)?.receive(d.self, s)
          return true
        },
        close() {
          members.delete(d.self)
          broadcast()
        }
      }
    }

    const makeAudioTrack = (freq) => {
      const ctx = new AudioContext()
      void ctx.resume().catch(() => {})
      const osc = ctx.createOscillator()
      osc.frequency.value = freq
      const dest = ctx.createMediaStreamDestination()
      osc.connect(dest)
      osc.start()
      const track = dest.stream.getAudioTracks()[0]
      return {
        track,
        stop: async () => {
          track.stop()
          try {
            osc.stop()
          } catch {}
          await ctx.close().catch(() => {})
        }
      }
    }

    const sumInboundAudioBytes = async (pcs) => {
      let total = 0
      for (const pc of pcs) {
        if (pc.connectionState === 'closed') continue
        for (const stat of (await pc.getStats()).values()) {
          if (
            stat.type === 'inbound-rtp' &&
            (stat.kind === 'audio' || stat.mediaType === 'audio')
          ) {
            total += stat.bytesReceived ?? 0
          }
        }
      }
      return total
    }

    const makeTracker = () => {
      const pcs = []
      class TrackedPC extends RTCPeerConnection {
        constructor(cfg) {
          super(cfg)
          pcs.push(this)
        }
      }
      return { pcs, RTCPeerConnection: TrackedPC }
    }

    // --- Part 1: Concurrent A -> B + A -> C and sequential stale A -> C ---
    const secret1 = Meshpost.generateRoomSecret()
    const sTracker = makeTracker()
    const p1Tracker = makeTracker()
    const sender = Meshpost.joinRoom('replace-concurrent-room', {
      appId: 'replace-conc',
      password: secret1,
      signaling: sig(),
      RTCPeerConnection: sTracker.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })
    const existingPeer = Meshpost.joinRoom('replace-concurrent-room', {
      appId: 'replace-conc',
      password: secret1,
      signaling: sig(),
      RTCPeerConnection: p1Tracker.RTCPeerConnection,
      rtcConfig: { iceServers: [] }
    })

    const existingStreams = []
    const senderErrors = []
    const senderLeaves = []
    existingPeer.onPeerStream((_p, s) => existingStreams.push(s))
    sender.onError((e) => senderErrors.push(e.code))
    sender.onPeerLeave((id) => senderLeaves.push(id))

    const tA = makeAudioTrack(330)
    const tB = makeAudioTrack(440)
    const tC = makeAudioTrack(550)
    const tD = makeAudioTrack(660)
    const stream = new MediaStream([tA.track])
    const labelOf = (id) =>
      id === tA.track.id
        ? 'A'
        : id === tB.track.id
          ? 'B'
          : id === tC.track.id
            ? 'C'
            : id === tD.track.id
              ? 'D'
              : id

    let latePeer = null
    try {
      await waitFor(
        () => sender.peers.includes(existingPeer.id) && existingPeer.peers.includes(sender.id),
        15_000,
        'concurrent test connect'
      )
      sender.addStream(stream)
      await waitFor(
        async () => existingStreams.length > 0 && (await sumInboundAudioBytes(p1Tracker.pcs)) > 0,
        15_000,
        'existingPeer initial A RTP'
      )

      // Launch concurrent A -> B and A -> C
      const [concAB, concAC] = await Promise.allSettled([
        sender.replaceStreamTrack(stream, tA.track, tB.track),
        sender.replaceStreamTrack(stream, tA.track, tC.track)
      ])

      // Also attempt sequential stale A -> C
      let seqStaleError = null
      try {
        await sender.replaceStreamTrack(stream, tA.track, tC.track)
      } catch (err) {
        seqStaleError = err?.message ?? String(err)
      }

      const existingPc = sTracker.pcs.find((pc) => pc.connectionState !== 'closed')
      const existingSendersAfter = existingPc
        .getSenders()
        .map((s) => labelOf(s.track?.id ?? null))
        .filter(Boolean)

      // Join latePeer and verify it gets the EXACT same single source [B] (never [B, C])
      const lateTracker = makeTracker()
      latePeer = Meshpost.joinRoom('replace-concurrent-room', {
        appId: 'replace-conc',
        password: secret1,
        signaling: sig(),
        RTCPeerConnection: lateTracker.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const lateStreams = []
      latePeer.onPeerStream((_p, s) => lateStreams.push(s))
      await waitFor(
        async () =>
          sender.peers.includes(latePeer.id) &&
          latePeer.peers.includes(sender.id) &&
          lateStreams.length > 0 &&
          (await sumInboundAudioBytes(lateTracker.pcs)) > 0,
        15_000,
        'latePeer connect and audio RTP'
      )

      const latePcOnSender = sTracker.pcs.find(
        (pc) => pc !== existingPc && pc.connectionState !== 'closed'
      )
      const lateSendersOnSender = latePcOnSender
        .getSenders()
        .map((s) => labelOf(s.track?.id ?? null))
        .filter(Boolean)

      const concurrencyRes = {
        promiseAB: concAB.status,
        promiseAC:
          concAC.status === 'rejected' ? `rejected: ${concAC.reason?.message}` : 'fulfilled',
        sequentialStaleAC: seqStaleError,
        localStreamTracks: stream.getTracks().map((t) => labelOf(t.id)),
        existingPeerSenders: existingSendersAfter,
        latePeerSendersOnSender: lateSendersOnSender,
        latePeerReceivedAudioTracks: lateStreams.flatMap((s) => s.getAudioTracks()).length
      }

      // --- Part 2: B -> D where existingPc's sender swaps fine and latePc's sender rejects.
      // New contract: no rollback (sender1 is never asked to go back to B), the call resolves, the
      // failing late link is dropped with media-error, and no open link sends anything but D.
      const sender1 = existingPc.getSenders().find((s) => s.track === tB.track)
      const sender2 = latePcOnSender.getSenders().find((s) => s.track === tB.track)
      if (!sender1 || !sender2) throw new Error('Expected active B senders on both peers')

      const orig1 = sender1.replaceTrack.bind(sender1)
      const orig2 = sender2.replaceTrack.bind(sender2)
      let rollbackAttempted = false
      sender1.replaceTrack = async (next) => {
        if (next === tB.track) {
          rollbackAttempted = true
          throw new DOMException('Unexpected rollback on peer1', 'InvalidStateError')
        }
        return orig1(next)
      }
      sender2.replaceTrack = async (next) => {
        if (next === tD.track) {
          throw new DOMException('Simulated replace failure on peer2', 'InvalidModificationError')
        }
        return orig2(next)
      }
      const lateTrackerPcCountBefore = lateTracker.pcs.length
      const existingTrackerPcCountBefore = p1Tracker.pcs.length

      let failError = null
      let failResolved = false
      try {
        await sender.replaceStreamTrack(stream, tB.track, tD.track)
        failResolved = true
      } catch (err) {
        failError = err?.name ?? String(err)
      }

      const sender1TrackOnSettle = labelOf(sender1.track?.id ?? null)
      // The failed link sends nothing at once and closes shortly after (reliable channel reset).
      const latePcStoppedOnSettle =
        latePcOnSender.signalingState === 'closed' ||
        latePcOnSender.getSenders().every((s) => s.track === null)
      await waitFor(
        () =>
          latePcOnSender.connectionState === 'closed' || latePcOnSender.signalingState === 'closed',
        2_000,
        'failed late link closed'
      )
      const openSendersOnSettle = sTracker.pcs
        .filter((pc) => pc.connectionState !== 'closed' && pc.signalingState !== 'closed')
        .flatMap((pc) => pc.getSenders().map((s) => labelOf(s.track?.id ?? null)))
        .filter(Boolean)
      const mediaErrorEmitted = senderErrors.includes('media-error')
      const droppedPeers = [...senderLeaves]

      const peer1BytesBefore = await sumInboundAudioBytes(p1Tracker.pcs)
      await waitFor(
        async () => (await sumInboundAudioBytes(p1Tracker.pcs)) > peer1BytesBefore,
        10_000,
        'existing peer continuing on new track D'
      )
      const peer1BytesAfter = await sumInboundAudioBytes(p1Tracker.pcs)

      // The dropped late link is retried and the fresh link carries only D.
      await waitFor(
        async () =>
          sender.peers.includes(latePeer.id) &&
          latePeer.peers.includes(sender.id) &&
          (await sumInboundAudioBytes(lateTracker.pcs.slice(lateTrackerPcCountBefore))) > 0,
        25_000,
        'late peer reconnects and receives audio RTP'
      )
      const openSendersAfterRetry = sTracker.pcs
        .filter((pc) => pc.connectionState !== 'closed' && pc.signalingState !== 'closed')
        .flatMap((pc) => pc.getSenders().map((s) => labelOf(s.track?.id ?? null)))
        .filter(Boolean)

      const failRes = {
        failError,
        failResolved,
        rollbackAttempted,
        mediaErrorEmitted,
        droppedPeers,
        latePeerId: latePeer.id,
        latePcStoppedOnSettle,
        localStreamTracks: stream.getTracks().map((t) => labelOf(t.id)),
        sender1TrackOnSettle,
        openSendersOnSettle,
        openSendersAfterRetry,
        existingPeerCreatedNewPc: p1Tracker.pcs.length > existingTrackerPcCountBefore,
        previousTrackReadyState: tB.track.readyState,
        newTrackReadyState: tD.track.readyState,
        peer1BytesBefore,
        peer1BytesAfter
      }

      return { concurrencyRes, failRes }
    } finally {
      latePeer?.leave()
      sender.leave()
      existingPeer.leave()
      await tA.stop()
      await tB.stop()
      await tC.stop()
      await tD.stop()
    }
  })

  // Part 1: Concurrent/stale replaceStreamTrack
  expect(result.concurrencyRes.promiseAB).toBe('fulfilled')
  // The first call swaps the snapshot synchronously, so the concurrent A -> C is already stale.
  expect(result.concurrencyRes.promiseAC).toMatch(
    /rejected:.*oldTrack is not published in this stream/
  )
  expect(result.concurrencyRes.sequentialStaleAC).toMatch(
    /oldTrack is not published in this stream/
  )
  // Room never mutates the caller's MediaStream.
  expect(result.concurrencyRes.localStreamTracks).toEqual(['A'])
  expect(result.concurrencyRes.existingPeerSenders).toEqual(['B'])
  expect(result.concurrencyRes.latePeerSendersOnSender).toEqual(['B'])
  expect(result.concurrencyRes.latePeerReceivedAudioTracks).toBe(1)

  // Part 2: per-link failure -> resolve, drop failing link with media-error, no rollback
  expect(result.failRes.failError).toBe(null)
  expect(result.failRes.failResolved).toBe(true)
  expect(result.failRes.rollbackAttempted).toBe(false)
  expect(result.failRes.mediaErrorEmitted).toBe(true)
  expect(result.failRes.droppedPeers).toEqual([result.failRes.latePeerId])
  expect(result.failRes.latePcStoppedOnSettle).toBe(true)
  expect(result.failRes.localStreamTracks).toEqual(['A'])
  expect(result.failRes.sender1TrackOnSettle).toBe('D')
  expect(result.failRes.openSendersOnSettle).toEqual(['D'])
  expect(result.failRes.openSendersAfterRetry).toEqual(['D', 'D'])
  expect(result.failRes.existingPeerCreatedNewPc).toBe(false)
  expect(result.failRes.previousTrackReadyState).toBe('live')
  expect(result.failRes.newTrackReadyState).toBe('live')
  expect(result.failRes.peer1BytesAfter).toBeGreaterThan(result.failRes.peer1BytesBefore)
})

test('real browser WebRTC: removeStream() before ready detaches pre-ready senders (broadcast & targeted), and replaceStreamTrack() converges across mid-flight remove/re-add and 3-peer late attach with a failing link', async ({
  context,
  browserName
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })
  await page.click('body')

  // Headless Linux Playwright WebKit (WPE/WebKitGTK without a paced audio sink) exhibits
  // GStreamer MediaStreamAudioSourceNode resampling/aliasing artifacts in AnalyserNode FFT
  // while Chromium, Firefox (with virtual PulseAudio), and macOS WebKit decode exact tone pitch.
  const requireAudioPitch = !(browserName === 'webkit' && process.platform === 'linux')

  const result = await page.evaluate(
    async ({ requireAudioPitch }) => {
      const waitFor = async (fn, ms = 15_000, label = 'condition') => {
        const deadline = Date.now() + ms
        while (Date.now() < deadline) {
          if (await fn()) return
          await new Promise((r) => setTimeout(r, 40))
        }
        const desc = typeof label === 'function' ? label() : label
        throw new Error('Timed out waiting for ' + desc)
      }

      const txCtx = new AudioContext()
      void txCtx.resume().catch(() => {})
      const makeToneTrack = (freq) => {
        const osc = txCtx.createOscillator()
        osc.frequency.value = freq
        const gain = txCtx.createGain()
        gain.gain.value = 0.4
        const dest = txCtx.createMediaStreamDestination()
        osc.connect(gain)
        gain.connect(dest)
        osc.start()
        const track = dest.stream.getAudioTracks()[0]
        return {
          track,
          stop: async () => {
            track.stop()
            try {
              osc.stop()
            } catch {}
            try {
              osc.disconnect()
              gain.disconnect()
            } catch {}
          }
        }
      }

      const createAudioProbe = (pcs) => {
        const ctx = new AudioContext()
        void ctx.resume().catch(() => {})
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 4096
        analyser.smoothingTimeConstant = 0
        const zeroGain = ctx.createGain()
        zeroGain.gain.value = 0
        analyser.connect(zeroGain)
        zeroGain.connect(ctx.destination)
        const els = []
        const attachedTrackIds = new Set()
        const attachTrack = (track) => {
          if (!track || track.kind !== 'audio' || attachedTrackIds.has(track.id)) return
          attachedTrackIds.add(track.id)
          const single = new MediaStream([track])
          const el = document.createElement('audio')
          el.muted = true
          el.autoplay = true
          el.hidden = true
          el.srcObject = single
          document.body.appendChild(el)
          void el.play().catch(() => {})
          els.push(el)
          ctx.createMediaStreamSource(single).connect(analyser)
        }
        const attach = (stream) => {
          if (!stream) return
          for (const track of stream.getAudioTracks()) attachTrack(track)
          stream.addEventListener?.('addtrack', (ev) => attachTrack(ev.track))
        }
        const readStatsLevel = async () => {
          let maxLevel = 0
          for (const pc of pcs) {
            if (pc.connectionState === 'closed') continue
            for (const stat of (await pc.getStats()).values()) {
              if (
                stat.type === 'inbound-rtp' &&
                (stat.kind === 'audio' || stat.mediaType === 'audio') &&
                typeof stat.audioLevel === 'number' &&
                stat.audioLevel > maxLevel
              ) {
                maxLevel = stat.audioLevel
              }
            }
          }
          return maxLevel
        }
        const measure = async (durationMs = 300) => {
          const tb = new Float32Array(analyser.fftSize)
          const fb = new Float32Array(analyser.frequencyBinCount)
          let maxRms = 0
          let maxStats = 0
          let peakHz = 0
          let bestDb = -Infinity
          const end = Date.now() + durationMs
          while (Date.now() < end) {
            analyser.getFloatTimeDomainData(tb)
            let sq = 0
            for (let i = 0; i < tb.length; i++) sq += tb[i] * tb[i]
            const rms = Math.sqrt(sq / tb.length)
            if (rms > maxRms) {
              maxRms = rms
              analyser.getFloatFrequencyData(fb)
              let mb = 0
              let md = -Infinity
              for (let b = 1; b < fb.length; b++) {
                if (fb[b] > md) {
                  md = fb[b]
                  mb = b
                }
              }
              if (md > bestDb) {
                bestDb = md
                peakHz = Math.round((mb * ctx.sampleRate) / analyser.fftSize)
              }
            }
            const lvl = await readStatsLevel()
            if (lvl > maxStats) maxStats = lvl
            await new Promise((r) => setTimeout(r, 30))
          }
          const signal = ctx.currentTime > 0 ? maxRms : maxStats
          return {
            signal: Number(signal.toFixed(4)),
            maxRms: Number(maxRms.toFixed(4)),
            peakHz
          }
        }
        const close = async () => {
          for (const el of els) el.remove()
          await ctx.close().catch(() => {})
        }
        return { attach, attachTrack, measure, close }
      }

      const makeTracker = (onTrackCb) => {
        const pcs = []
        class TrackedPC extends RTCPeerConnection {
          constructor(cfg) {
            super(cfg)
            pcs.push(this)
            if (onTrackCb) {
              this.addEventListener('track', (ev) => {
                onTrackCb(ev.streams[0] ?? new MediaStream([ev.track]))
              })
            }
          }
        }
        return { pcs, RTCPeerConnection: TrackedPC }
      }

      const makeBus = ({ holdAnswers = false } = {}) => {
        const members = new Map()
        const held = []
        let answersOpen = !holdAnswers
        const broadcast = () => {
          const ids = [...members.keys()]
          for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
        }
        return {
          releaseAnswers() {
            answersOpen = true
            while (held.length) {
              const [to, from, sig] = held.shift()
              members.get(to)?.receive(from, sig)
            }
          },
          signaling: () => (d) => {
            members.set(d.self, d)
            queueMicrotask(() => {
              if (!members.has(d.self)) return
              d.status('online')
              broadcast()
            })
            return {
              trickle: true,
              send(to, sig) {
                if (!answersOpen && sig.kind === 'answer') {
                  held.push([to, d.self, sig])
                  return true
                }
                members.get(to)?.receive(d.self, sig)
                return true
              },
              close() {
                members.delete(d.self)
                broadcast()
              }
            }
          }
        }
      }

      // =========================================================================
      // Scenario 1: removeStream() before ready in open room with delayed identity
      //             (both broadcast and targeted forms + positive audio control)
      // =========================================================================
      const runPreReadyRemoveCase = async (targeted) => {
        const origSign = crypto.subtle.sign.bind(crypto.subtle)
        let signGateOpen = false
        const signWaiters = []
        crypto.subtle.sign = async (...args) => {
          if (!signGateOpen) {
            await new Promise((r) => signWaiters.push(r))
          }
          return origSign(...args)
        }

        const bus = makeBus({ holdAnswers: true })
        const probePcs = []
        const probe = createAudioProbe(probePcs)
        const t1 = makeTracker((st) => probe.attach(st))
        const t2 = makeTracker((st) => probe.attach(st))
        const id1 = await Meshpost.createIdentity({ extractable: false })
        const id2 = await Meshpost.createIdentity({ extractable: false })
        const r1 = Meshpost.joinRoom('pre-ready-rem-' + (targeted ? 't' : 'b'), {
          appId: 'pre-ready-rem',
          identity: id1,
          signaling: bus.signaling(),
          RTCPeerConnection: t1.RTCPeerConnection,
          rtcConfig: { iceServers: [] }
        })
        const r2 = Meshpost.joinRoom('pre-ready-rem-' + (targeted ? 't' : 'b'), {
          appId: 'pre-ready-rem',
          identity: id2,
          signaling: bus.signaling(),
          RTCPeerConnection: t2.RTCPeerConnection,
          rtcConfig: { iceServers: [] }
        })

        const offerer = r1.id < r2.id ? r1 : r2
        const answerer = r1.id < r2.id ? r2 : r1
        const offererT = r1.id < r2.id ? t1 : t2
        const answererT = r1.id < r2.id ? t2 : t1
        probePcs.push(...answererT.pcs)

        const toneRemoved = makeToneTrack(440)
        const toneAllowed = makeToneTrack(660)
        const removedStream = new MediaStream([toneRemoved.track])
        const allowedStream = new MediaStream([toneAllowed.track])

        try {
          let registered
          if (targeted) {
            // Targets exist only for joined peers: nothing is registered or attached before ready.
            registered = offerer.addStream(removedStream, { to: answerer.id })
            await new Promise((r) => setTimeout(r, 300))
          } else {
            registered = offerer.addStream(removedStream)
            await waitFor(
              () =>
                offererT.pcs.some((pc) =>
                  pc.getSenders().some((s) => s.track?.id === toneRemoved.track.id)
                ),
              10_000,
              'pre-ready attach before removeStream'
            )
          }
          const peersBeforeRemove = offerer.peers.length

          // Call removeStream() BEFORE ready
          if (targeted) {
            offerer.removeStream(removedStream, { to: answerer.id })
          } else {
            offerer.removeStream(removedStream)
          }
          // removeStream() takes effect asynchronously on the link's queue: poll until the
          // pre-ready sender no longer carries the removed track, still before ready.
          await waitFor(
            () =>
              !offererT.pcs.some((pc) =>
                pc.getSenders().some((s) => s.track?.id === toneRemoved.track.id)
              ),
            10_000,
            'pre-ready sender detached after removeStream'
          )
          const senderTracksAfterRemoveConverged = offererT.pcs.flatMap((pc) =>
            pc.getSenders().map((s) => s.track?.id ?? null)
          )
          const peersWhenRemoveConverged = offerer.peers.length

          // Deliver SDP answer while identity signing still delays transition to ready
          bus.releaseAnswers()
          await waitFor(
            () => answererT.pcs.some((pc) => pc.connectionState === 'connected'),
            10_000,
            'DTLS connected while identity sign delayed'
          )
          probePcs.length = 0
          probePcs.push(...answererT.pcs)
          const peersWhileHandshakeDelayed = offerer.peers.length
          await new Promise((r) => setTimeout(r, 450))
          const decodedWhilePreReady = await probe.measure(350)

          // Release identity signing -> rooms become ready
          signGateOpen = true
          while (signWaiters.length) signWaiters.shift()()
          await waitFor(
            () => offerer.peers.includes(answerer.id) && answerer.peers.includes(offerer.id),
            15_000,
            'ready after releasing identity sign'
          )

          // Positive control: explicitly add allowedStream (660 Hz) and verify receiver decodes it
          let positiveDecoded = { signal: 0, maxRms: 0, peakHz: 0 }
          if (!targeted) {
            offerer.addStream(allowedStream)
            await waitFor(
              async () => {
                positiveDecoded = await probe.measure(150)
                return positiveDecoded.signal > 0.02
              },
              10_000,
              'positive control 660 Hz decoded audio'
            )
          }

          return {
            registered,
            peersBeforeRemove,
            peersWhileHandshakeDelayed,
            removedTrackId: toneRemoved.track.id,
            senderTracksAfterRemoveConverged,
            peersWhenRemoveConverged,
            decodedWhilePreReady,
            positiveDecoded
          }
        } finally {
          signGateOpen = true
          while (signWaiters.length) signWaiters.shift()()
          crypto.subtle.sign = origSign
          r1.leave()
          r2.leave()
          await probe.close()
          await toneRemoved.stop()
          await toneAllowed.stop()
        }
      }

      const scenario1Broadcast = await runPreReadyRemoveCase(false)
      const scenario1Targeted = await runPreReadyRemoveCase(true)

      // Strict public-API receiver player matching docs/voice-and-media.md:
      // subscribes ONLY to room.onPeerStream / room.onPeerStreamEnd (no native pc.ontrack)
      // and plays/measures exclusively the MediaStream objects delivered to the application.
      const createPublicAppAudioProbe = (room, pcs) => {
        const ctx = new AudioContext()
        void ctx.resume().catch(() => {})
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 4096
        analyser.smoothingTimeConstant = 0
        const zeroGain = ctx.createGain()
        zeroGain.gain.value = 0
        analyser.connect(zeroGain)
        zeroGain.connect(ctx.destination)
        const active = new Map()
        const events = []

        const unsubStart = room.onPeerStream((_peerId, stream, meta) => {
          events.push({
            type: 'start',
            streamId: stream.id,
            tag: meta?.tag ?? null,
            tracks: stream.getTracks().length
          })
          const el = document.createElement('audio')
          el.muted = true
          el.autoplay = true
          el.hidden = true
          el.srcObject = stream
          document.body.appendChild(el)
          void el.play().catch(() => {})
          const source = ctx.createMediaStreamSource(stream)
          source.connect(analyser)
          active.set(stream, { el, source, meta })
        })

        const unsubEnd = room.onPeerStreamEnd((_peerId, stream, meta) => {
          events.push({
            type: 'end',
            streamId: stream.id,
            tag: meta?.tag ?? null,
            tracks: stream.getTracks().length
          })
          const entry = active.get(stream)
          if (entry) {
            try {
              entry.source.disconnect()
            } catch {}
            entry.el.srcObject = null
            entry.el.remove()
            active.delete(stream)
          }
        })

        const readStatsLevel = async () => {
          let maxLevel = 0
          for (const pc of pcs) {
            if (pc.connectionState === 'closed') continue
            for (const stat of (await pc.getStats()).values()) {
              if (
                stat.type === 'inbound-rtp' &&
                (stat.kind === 'audio' || stat.mediaType === 'audio') &&
                typeof stat.audioLevel === 'number' &&
                stat.audioLevel > maxLevel
              ) {
                maxLevel = stat.audioLevel
              }
            }
          }
          return maxLevel
        }

        const measure = async (durationMs = 300) => {
          const tb = new Float32Array(analyser.fftSize)
          const fb = new Float32Array(analyser.frequencyBinCount)
          let maxRms = 0
          let maxStats = 0
          let peakHz = 0
          let bestDb = -Infinity
          const end = Date.now() + durationMs
          while (Date.now() < end) {
            analyser.getFloatTimeDomainData(tb)
            let sq = 0
            for (let i = 0; i < tb.length; i++) sq += tb[i] * tb[i]
            const rms = Math.sqrt(sq / tb.length)
            if (rms > maxRms) {
              maxRms = rms
              analyser.getFloatFrequencyData(fb)
              let mb = 0
              let md = -Infinity
              for (let b = 1; b < fb.length; b++) {
                if (fb[b] > md) {
                  md = fb[b]
                  mb = b
                }
              }
              if (md > bestDb) {
                bestDb = md
                peakHz = Math.round((mb * ctx.sampleRate) / analyser.fftSize)
              }
            }
            const lvl = await readStatsLevel()
            if (lvl > maxStats) maxStats = lvl
            await new Promise((r) => setTimeout(r, 30))
          }
          const hasLiveAppAudio = [...active.keys()].some((s) => s.getAudioTracks().length > 0)
          const signal = !hasLiveAppAudio ? 0 : ctx.currentTime > 0 ? maxRms : maxStats
          return {
            signal: Number(signal.toFixed(4)),
            maxRms: Number(maxRms.toFixed(4)),
            maxStats: Number(maxStats.toFixed(4)),
            ctxTime: Number(ctx.currentTime.toFixed(3)),
            peakHz
          }
        }

        const close = async () => {
          unsubStart()
          unsubEnd()
          for (const entry of active.values()) {
            try {
              entry.source.disconnect()
            } catch {}
            entry.el.srcObject = null
            entry.el.remove()
          }
          active.clear()
          await ctx.close().catch(() => {})
        }

        return {
          events,
          activeCount: () => active.size,
          activeTrackCount: () =>
            [...active.keys()].reduce((sum, s) => sum + s.getAudioTracks().length, 0),
          measure,
          close
        }
      }

      // =========================================================================
      // Scenario 2: Public-API receiver playback after removeStream() then addStream()
      //             AND after removeStream()+addStream() during replaceStreamTrack(A -> B),
      //             measuring strictly from onPeerStream/onPeerStreamEnd + srcObject with meta.tag
      // =========================================================================
      const bus2 = makeBus()
      const sec2 = Meshpost.generateRoomSecret()
      const s2T = makeTracker()
      const r2T = makeTracker()
      const s2 = Meshpost.joinRoom('readd-during-replace', {
        appId: 'readd-rep',
        password: sec2,
        signaling: bus2.signaling(),
        RTCPeerConnection: s2T.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const rx2 = Meshpost.joinRoom('readd-during-replace', {
        appId: 'readd-rep',
        password: sec2,
        signaling: bus2.signaling(),
        RTCPeerConnection: r2T.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const appProbe2 = createPublicAppAudioProbe(rx2, r2T.pcs)

      const s2A = makeToneTrack(440)
      const s2B = makeToneTrack(660)
      const s2Stream = new MediaStream([s2A.track])
      let scenario2
      try {
        await waitFor(
          () => s2.peers.includes(rx2.id) && rx2.peers.includes(s2.id),
          15_000,
          'Scenario 2 connect'
        )
        s2.addStream(s2Stream, { tag: 'voice' })
        let initialDecoded = { signal: 0, maxRms: 0, peakHz: 0 }
        await waitFor(
          async () => {
            if (appProbe2.activeTrackCount() < 1) return false
            initialDecoded = await appProbe2.measure(150)
            if (initialDecoded.signal <= 0.02) return false
            return (
              !requireAudioPitch || (initialDecoded.peakHz >= 380 && initialDecoded.peakHz <= 500)
            )
          },
          15_000,
          () => `Scenario 2 initial 440 Hz public audio, last=${JSON.stringify(initialDecoded)}`
        )

        // Part 2a: removeStream(s2Stream), wait for the public end event, then
        // addStream(s2Stream, { tag: 'voice' }) again. Media changes are applied asynchronously
        // on the link's queue, so poll for each public event instead of expecting them inline.
        const eventsBeforePlainReadd = appProbe2.events.length
        s2.removeStream(s2Stream)
        await waitFor(
          () =>
            appProbe2.events.length >= eventsBeforePlainReadd + 1 && appProbe2.activeCount() === 0,
          15_000,
          () =>
            `Scenario 2a public onPeerStreamEnd after removeStream, events=${JSON.stringify(appProbe2.events)}`
        )
        s2.addStream(s2Stream, { tag: 'voice' })
        await waitFor(
          () =>
            appProbe2.events.length >= eventsBeforePlainReadd + 2 &&
            appProbe2.activeCount() === 1 &&
            appProbe2.activeTrackCount() === 1,
          15_000,
          () =>
            `Scenario 2a public onPeerStreamEnd+onPeerStream after remove+add, events=${JSON.stringify(appProbe2.events)}`
        )
        let decodedAfterPlainReadd = { signal: 0, maxRms: 0, peakHz: 0 }
        await waitFor(
          async () => {
            decodedAfterPlainReadd = await appProbe2.measure(200)
            if (decodedAfterPlainReadd.signal <= 0.02) return false
            return (
              !requireAudioPitch ||
              (decodedAfterPlainReadd.peakHz >= 380 && decodedAfterPlainReadd.peakHz <= 500)
            )
          },
          15_000,
          () =>
            `Scenario 2a receiver public audio decoding 440 Hz after remove+add, last=${JSON.stringify(decodedAfterPlainReadd)}`
        )
        const plainReaddEvents = appProbe2.events.slice(eventsBeforePlainReadd)

        // Part 2b: removeStream(s2Stream) + addStream(s2Stream, { tag: 'voice' }) DURING
        // replaceStreamTrack(A -> B). The re-add re-snapshots the caller's (never mutated)
        // MediaStream, which still holds A, so the link must converge back to exactly one source: A.
        const senderPc = s2T.pcs.find((pc) => pc.connectionState !== 'closed')
        const origSender = senderPc.getSenders().find((s) => s.track === s2A.track)
        if (!origSender)
          throw new Error('Scenario 2b: active sender for A not found after plain re-add')
        const origReplace = origSender.replaceTrack.bind(origSender)
        const eventsBeforeReplaceReadd = appProbe2.events.length
        let readdDone = false
        origSender.replaceTrack = async (next) => {
          await origReplace(next)
          if (readdDone) return
          readdDone = true
          // Native replaceTrack succeeded; before returning to Room, remove and re-add stream on same PeerLink!
          s2.removeStream(s2Stream)
          s2.addStream(s2Stream, { tag: 'voice' })
        }

        let replaceStatus = 'fulfilled'
        try {
          await s2.replaceStreamTrack(s2Stream, s2A.track, s2B.track)
        } catch (err) {
          replaceStatus = `rejected: ${err?.message ?? err}`
        }

        const labelS2 = (id) => (id === s2B.track.id ? 'B' : id === s2A.track.id ? 'A' : null)
        await waitFor(
          () =>
            senderPc
              .getSenders()
              .map((s) => labelS2(s.track?.id))
              .filter(Boolean)
              .join() === 'A',
          10_000,
          () =>
            `Scenario 2b sender converged to A, got ${JSON.stringify(senderPc.getSenders().map((s) => labelS2(s.track?.id)))}`
        )
        const activeSenderTrackLabels = senderPc
          .getSenders()
          .map((s) => labelS2(s.track?.id))
          .filter(Boolean)
        const senderPcOpen = senderPc.connectionState !== 'closed'

        await new Promise((r) => setTimeout(r, 450))
        let decodedAfter = { signal: 0, maxRms: 0, peakHz: 0 }
        await waitFor(
          async () => {
            decodedAfter = await appProbe2.measure(200)
            if (decodedAfter.signal <= 0.02) return false
            return !requireAudioPitch || (decodedAfter.peakHz >= 380 && decodedAfter.peakHz <= 500)
          },
          15_000,
          () =>
            `Scenario 2b receiver public audio decoding 440 Hz (A, the re-added snapshot), last=${JSON.stringify(decodedAfter)}`
        )
        const replaceReaddEvents = appProbe2.events.slice(eventsBeforeReplaceReadd)

        scenario2 = {
          initialDecoded,
          plainReaddEvents,
          decodedAfterPlainReadd,
          replaceStatus,
          replaceReaddEvents,
          localStreamTracks: s2Stream
            .getTracks()
            .map((t) => (t.id === s2B.track.id ? 'B' : t.id === s2A.track.id ? 'A' : t.id)),
          activeSenderTrackLabels,
          senderPcOpen,
          activeAppStreams: appProbe2.activeCount(),
          activeAppTracks: appProbe2.activeTrackCount(),
          decodedAfter
        }
      } finally {
        s2.leave()
        rx2.leave()
        await appProbe2.close()
        await s2A.stop()
        await s2B.stop()
      }

      // =========================================================================
      // Scenario 3: 3 peers — stream published only to peer1; while peer1's sender swaps A -> B,
      //             the stream is attached to peer2 (whose addTrack() fails) and peer3.
      //             Late attaches must carry only the snapshot track B, the failing peer2 link
      //             is dropped with media-error and retried, and no open link ever sends A again.
      // =========================================================================
      const bus3 = makeBus()
      const sec3 = Meshpost.generateRoomSecret()
      const s3T = makeTracker()
      const p1T = makeTracker()
      const p2T = makeTracker()
      const p3T = makeTracker()
      const s3 = Meshpost.joinRoom('late-attach-3p', {
        appId: 'late-attach-3p',
        password: sec3,
        signaling: bus3.signaling(),
        RTCPeerConnection: s3T.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const p1 = Meshpost.joinRoom('late-attach-3p', {
        appId: 'late-attach-3p',
        password: sec3,
        signaling: bus3.signaling(),
        RTCPeerConnection: p1T.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const p2 = Meshpost.joinRoom('late-attach-3p', {
        appId: 'late-attach-3p',
        password: sec3,
        signaling: bus3.signaling(),
        RTCPeerConnection: p2T.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const p3 = Meshpost.joinRoom('late-attach-3p', {
        appId: 'late-attach-3p',
        password: sec3,
        signaling: bus3.signaling(),
        RTCPeerConnection: p3T.RTCPeerConnection,
        rtcConfig: { iceServers: [] }
      })
      const probe3 = createPublicAppAudioProbe(p3, p3T.pcs)
      const s3Errors = []
      const s3Leaves = []
      s3.onError((e) => s3Errors.push(e.code))
      s3.onPeerLeave((id) => s3Leaves.push(id))

      const ufragOf = (sdp) => /a=ice-ufrag:(\S+)/.exec(sdp ?? '')?.[1] ?? null
      // Map a remote peer's open RTCPeerConnections to the sender-side one via ICE ufrags
      // (unique per connection, unlike Chrome's shared DTLS certificate).
      const senderPcFor = (peerTracker) => {
        const ufrags = new Set(
          peerTracker.pcs
            .filter((pc) => pc.connectionState !== 'closed')
            .map((pc) => ufragOf(pc.localDescription?.sdp))
            .filter(Boolean)
        )
        return (
          s3T.pcs.find(
            (pc) =>
              pc.connectionState !== 'closed' && ufrags.has(ufragOf(pc.remoteDescription?.sdp))
          ) ?? null
        )
      }
      const labelS3 = (id) => (id === s3A.track.id ? 'A' : id === s3B.track.id ? 'B' : null)
      const openSenderLabels = () =>
        s3T.pcs
          .filter((pc) => pc.connectionState !== 'closed' && pc.signalingState !== 'closed')
          .flatMap((pc) =>
            pc
              .getSenders()
              .map((s) => labelS3(s.track?.id))
              .filter(Boolean)
          )

      const s3A = makeToneTrack(440)
      const s3B = makeToneTrack(660)
      const s3Stream = new MediaStream([s3A.track])
      let scenario3
      try {
        await waitFor(
          () =>
            s3.peers.includes(p1.id) &&
            s3.peers.includes(p2.id) &&
            s3.peers.includes(p3.id) &&
            p1.peers.includes(s3.id) &&
            p2.peers.includes(s3.id) &&
            p3.peers.includes(s3.id),
          15_000,
          'Scenario 3 4-peer connect'
        )
        const p1Pc = senderPcFor(p1T)
        const p2Pc = senderPcFor(p2T)
        const p3Pc = senderPcFor(p3T)
        if (!p1Pc || !p2Pc || !p3Pc || new Set([p1Pc, p2Pc, p3Pc]).size !== 3) {
          throw new Error('Scenario 3: could not map sender pcs to peers')
        }

        // Start with stream published ONLY to peer1
        s3.addStream(s3Stream, { to: p1.id })
        await waitFor(
          () => p1Pc.getSenders().some((s) => s.track === s3A.track),
          10_000,
          'Scenario 3 p1 sender attached'
        )
        const p1Sender = p1Pc.getSenders().find((s) => s.track === s3A.track)

        // peer2's link fails to attach any track
        let p2AddAttempts = 0
        p2Pc.addTrack = () => {
          p2AddAttempts++
          throw new DOMException('Simulated peer2 failure', 'InvalidModificationError')
        }

        const origP1Replace = p1Sender.replaceTrack.bind(p1Sender)
        let p1Hooked = true
        p1Sender.replaceTrack = async (next) => {
          const res = await origP1Replace(next)
          if (p1Hooked && next === s3B.track) {
            p1Hooked = false
            // While peer1's swap is in flight, attach the stream to peer2 (fails) and peer3.
            s3.addStream(s3Stream, { to: p2.id })
            s3.addStream(s3Stream, { to: p3.id })
          }
          return res
        }

        let replaceErrorName = null
        try {
          await s3.replaceStreamTrack(s3Stream, s3A.track, s3B.track)
        } catch (err) {
          replaceErrorName = err?.name ?? String(err)
        }
        const labelsOnSettle = openSenderLabels()

        // Late attaches run asynchronously on each link's queue: poll until peer2 was dropped
        // with media-error and peer3 carries the new track.
        await waitFor(
          () =>
            s3Errors.includes('media-error') &&
            (p2Pc.connectionState === 'closed' || p2Pc.signalingState === 'closed') &&
            p3Pc.getSenders().some((s) => s.track === s3B.track),
          15_000,
          () =>
            `Scenario 3 peer2 dropped and peer3 attached, errors=${JSON.stringify(s3Errors)} p2=${p2Pc.connectionState}`
        )
        const labelsAfterLateAttach = openSenderLabels()
        const p1SenderTrack = labelS3(p1Sender.track?.id)
        const p3SenderTracks = p3Pc
          .getSenders()
          .map((s) => labelS3(s.track?.id))
          .filter(Boolean)

        // Verify peer3 decodes 660 Hz (B), never 440 Hz (A)
        await new Promise((r) => setTimeout(r, 450))
        let peer3Decoded = { signal: 0, maxRms: 0, peakHz: 0 }
        await waitFor(
          async () => {
            peer3Decoded = await probe3.measure(200)
            if (peer3Decoded.signal <= 0.02) return false
            return !requireAudioPitch || (peer3Decoded.peakHz >= 590 && peer3Decoded.peakHz <= 730)
          },
          15_000,
          () => `Scenario 3 peer3 decoding 660 Hz (B), last=${JSON.stringify(peer3Decoded)}`
        )

        // peer2 is retried and its fresh link carries only B
        await waitFor(
          () => {
            const fresh = senderPcFor(p2T)
            return (
              s3.peers.includes(p2.id) &&
              fresh !== null &&
              fresh !== p2Pc &&
              fresh.getSenders().some((s) => s.track === s3B.track)
            )
          },
          25_000,
          'Scenario 3 peer2 reconnects with B'
        )
        const labelsAfterRetry = openSenderLabels()

        scenario3 = {
          replaceErrorName,
          localStreamTracks: s3Stream.getTracks().map((t) => labelS3(t.id) ?? t.id),
          labelsOnSettle,
          labelsAfterLateAttach,
          labelsAfterRetry,
          p1SenderTrack,
          p3SenderTracks,
          p2AddAttempts,
          p2Dropped: s3Leaves.includes(p2.id),
          p1OrP3Dropped: s3Leaves.includes(p1.id) || s3Leaves.includes(p3.id),
          peer3Decoded
        }
      } finally {
        s3.leave()
        p1.leave()
        p2.leave()
        p3.leave()
        await probe3.close()
        await s3A.stop()
        await s3B.stop()
      }

      // =========================================================================
      // Scenario 4: Invalid replacement track object ({ kind: 'audio' }) in solo room
      //             rejects with TypeError and leaves original track intact in MediaStream
      // =========================================================================
      const bus4 = makeBus()
      const solo = Meshpost.joinRoom('solo-invalid-arg', {
        appId: 'solo-inv',
        signaling: bus4.signaling(),
        rtcConfig: { iceServers: [] }
      })
      const soloTone = makeToneTrack(440)
      const soloStream = new MediaStream([soloTone.track])
      let scenario4
      try {
        solo.addStream(soloStream)
        let invalidArgErrorName = null
        try {
          await solo.replaceStreamTrack(soloStream, soloTone.track, { kind: 'audio' })
        } catch (err) {
          invalidArgErrorName = err?.name ?? String(err)
        }
        scenario4 = {
          invalidArgErrorName,
          remainingTrackIds: soloStream.getTracks().map((t) => t.id),
          expectedTrackId: soloTone.track.id
        }
      } finally {
        solo.leave()
        await soloTone.stop()
      }

      await txCtx.close().catch(() => {})
      return { scenario1Broadcast, scenario1Targeted, scenario2, scenario3, scenario4 }
    },
    { requireAudioPitch }
  )

  // Scenario 1 assertions (broadcast & targeted pre-ready removeStream)
  for (const s1 of [result.scenario1Broadcast, result.scenario1Targeted]) {
    expect(s1.peersBeforeRemove).toBe(0)
    expect(s1.peersWhileHandshakeDelayed).toBe(0)
    expect(s1.peersWhenRemoveConverged).toBe(0)
    expect(s1.senderTracksAfterRemoveConverged).not.toContain(s1.removedTrackId)
    expect(s1.decodedWhilePreReady.signal).toBeLessThan(0.01)
  }
  expect(result.scenario1Broadcast.positiveDecoded.signal).toBeGreaterThan(0.02)
  expect(result.scenario1Broadcast.registered).toBe(true)
  expect(result.scenario1Targeted.registered).toBe(false)

  // Scenario 2 assertions (public onPeerStream/onPeerStreamEnd + srcObject playback after plain remove+add AND during replaceStreamTrack)
  expect(result.scenario2.plainReaddEvents.map((e) => [e.type, e.tag])).toEqual([
    ['end', 'voice'],
    ['start', 'voice']
  ])
  expect(result.scenario2.decodedAfterPlainReadd.signal).toBeGreaterThan(0.02)
  if (requireAudioPitch) {
    expect(result.scenario2.decodedAfterPlainReadd.maxRms).toBeGreaterThan(0.02)
    expect(result.scenario2.decodedAfterPlainReadd.peakHz).toBeGreaterThanOrEqual(380)
    expect(result.scenario2.decodedAfterPlainReadd.peakHz).toBeLessThanOrEqual(500)
  }
  expect(result.scenario2.replaceStatus).toBe('fulfilled')
  // A same-tick remove+re-add is coalesced by convergence; any public events that do fire must be
  // well-formed end/start pairs with the stream's tag.
  const readdEvents = result.scenario2.replaceReaddEvents.map((e) => [e.type, e.tag])
  expect(readdEvents.length % 2).toBe(0)
  for (let i = 0; i < readdEvents.length; i += 2) {
    expect(readdEvents.slice(i, i + 2)).toEqual([
      ['end', 'voice'],
      ['start', 'voice']
    ])
  }
  // Caller's MediaStream is never mutated; the re-added snapshot (A) wins; one source only.
  expect(result.scenario2.localStreamTracks).toEqual(['A'])
  expect(result.scenario2.activeSenderTrackLabels).toEqual(['A'])
  expect(result.scenario2.senderPcOpen).toBe(true)
  expect(result.scenario2.activeAppStreams).toBe(1)
  expect(result.scenario2.activeAppTracks).toBe(1)
  expect(result.scenario2.decodedAfter.signal).toBeGreaterThan(0.02)
  if (requireAudioPitch) {
    expect(result.scenario2.decodedAfter.maxRms).toBeGreaterThan(0.02)
    expect(result.scenario2.decodedAfter.peakHz).toBeGreaterThanOrEqual(380)
    expect(result.scenario2.decodedAfter.peakHz).toBeLessThanOrEqual(500)
  }

  // Scenario 3 assertions (3-peer late attach during replace: only B is ever sent after settle,
  // failing peer2 link dropped with media-error and retried; healthy links untouched)
  expect(result.scenario3.replaceErrorName).toBe(null)
  expect(result.scenario3.localStreamTracks).toEqual(['A'])
  expect(result.scenario3.labelsOnSettle).not.toContain('A')
  expect(result.scenario3.labelsAfterLateAttach).toEqual(['B', 'B'])
  expect(result.scenario3.labelsAfterRetry).toEqual(['B', 'B', 'B'])
  expect(result.scenario3.p1SenderTrack).toBe('B')
  expect(result.scenario3.p3SenderTracks).toEqual(['B'])
  expect(result.scenario3.p2AddAttempts).toBeGreaterThan(0)
  expect(result.scenario3.p2Dropped).toBe(true)
  expect(result.scenario3.p1OrP3Dropped).toBe(false)
  expect(result.scenario3.peer3Decoded.signal).toBeGreaterThan(0.02)
  if (requireAudioPitch) {
    expect(result.scenario3.peer3Decoded.maxRms).toBeGreaterThan(0.02)
    expect(result.scenario3.peer3Decoded.peakHz).toBeGreaterThanOrEqual(590)
    expect(result.scenario3.peer3Decoded.peakHz).toBeLessThanOrEqual(730)
  }

  // Scenario 4 assertions (invalid track argument leaves local MediaStream intact)
  expect(result.scenario4.invalidArgErrorName).toBe('TypeError')
  expect(result.scenario4.remainingTrackIds).toEqual([result.scenario4.expectedTrackId])
})

test('real browser WebRTC: createVoice() in onPeerJoin respects 0-RTT stream tags, active stream tags stay consistent across recipients, and replaceStreamTrack() accepts cross-realm iframe tracks while rejecting plain objects', async ({
  context
}) => {
  const page = await context.newPage()
  await page.goto(origin)
  await page.addScriptTag({ content: library })
  await page.click('body')

  const result = await page.evaluate(async () => {
    const waitFor = async (fn, ms = 15_000, label = 'condition') => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        if (await fn()) return
        await new Promise((r) => setTimeout(r, 40))
      }
      throw new Error('Timed out waiting for ' + (typeof label === 'function' ? label() : label))
    }

    const txCtx = new AudioContext()
    void txCtx.resume().catch(() => {})
    const makeToneTrack = (freq) => {
      const osc = txCtx.createOscillator()
      osc.frequency.value = freq
      const gain = txCtx.createGain()
      gain.gain.value = 0.3
      const dest = txCtx.createMediaStreamDestination()
      osc.connect(gain)
      gain.connect(dest)
      osc.start()
      const track = dest.stream.getAudioTracks()[0]
      return {
        track,
        stop: async () => {
          track.stop()
          try {
            osc.stop()
          } catch {}
        }
      }
    }

    const makeBus = () => {
      const members = new Map()
      const broadcast = () => {
        const ids = [...members.keys()]
        for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
      }
      return () => (d) => {
        members.set(d.self, d)
        queueMicrotask(() => {
          if (!members.has(d.self)) return
          d.status('online')
          broadcast()
        })
        return {
          trickle: true,
          send(to, sig) {
            members.get(to)?.receive(d.self, sig)
            return true
          },
          close() {
            members.delete(d.self)
            broadcast()
          }
        }
      }
    }

    // =========================================================================
    // Part 1: Open room with 0-RTT pre-attached audio + createVoice() inside onPeerJoin
    //         (tag='screen' must NOT enter voice.remotePeers; tag='voice' MUST enter)
    // =========================================================================
    const runOpenRoomVoiceJoinCase = async (tag) => {
      const bus = makeBus()
      const r1 = Meshpost.joinRoom(`open-voice-join-${tag}`, {
        appId: 'open-vj',
        signaling: bus(),
        rtcConfig: { iceServers: [] }
      })
      const r2 = Meshpost.joinRoom(`open-voice-join-${tag}`, {
        appId: 'open-vj',
        signaling: bus(),
        rtcConfig: { iceServers: [] }
      })
      const offerer = r1.id < r2.id ? r1 : r2
      const answerer = r1.id < r2.id ? r2 : r1
      const tone = makeToneTrack(tag === 'screen' ? 520 : 440)
      const stream = new MediaStream([tone.track])

      let voice = null
      const order = []
      const seenTags = []
      let remotePeersImmediatelyInJoin = null

      answerer.onPeerJoin((peerId) => {
        order.push(`join:${peerId === offerer.id}`)
        voice = Meshpost.createVoice(answerer, {
          speakingDetection: false,
          autoUnlock: false
        })
        remotePeersImmediatelyInJoin = [...voice.remotePeers]
      })
      answerer.onPeerStream((peerId, _s, meta) => {
        order.push(`stream:${peerId === offerer.id}:${meta.tag ?? 'none'}`)
        seenTags.push(meta.tag ?? null)
      })

      // Attach BEFORE peers connect so offerer sends 0-RTT media with hello.st tag
      offerer.addStream(stream, { tag })

      try {
        await waitFor(
          () =>
            offerer.peers.includes(answerer.id) &&
            answerer.peers.includes(offerer.id) &&
            seenTags.length >= 1,
          15_000,
          `open room voice join case (${tag})`
        )
        await new Promise((r) => setTimeout(r, 150))
        return {
          order,
          seenTags,
          remotePeersImmediatelyInJoin,
          remotePeersAfterStream: voice ? [...voice.remotePeers] : null,
          offererId: offerer.id
        }
      } finally {
        voice?.close()
        r1.leave()
        r2.leave()
        await tone.stop()
      }
    }

    const openScreenCase = await runOpenRoomVoiceJoinCase('screen')
    const openVoiceCase = await runOpenRoomVoiceJoinCase('voice')

    // =========================================================================
    // Part 2: Consistent active stream tag across broadcast + targeted + late joiner
    // =========================================================================
    const bus2 = makeBus()
    const sec2 = Meshpost.generateRoomSecret()
    const s2 = Meshpost.joinRoom('consistent-tag-room', {
      appId: 'tag-cons',
      password: sec2,
      signaling: bus2(),
      rtcConfig: { iceServers: [] }
    })
    const p1 = Meshpost.joinRoom('consistent-tag-room', {
      appId: 'tag-cons',
      password: sec2,
      signaling: bus2(),
      rtcConfig: { iceServers: [] }
    })
    const p1Events = []
    p1.onPeerStream((_p, st, m) => p1Events.push(['start', st.id, m.tag ?? null]))
    p1.onPeerStreamEnd((_p, st, m) => p1Events.push(['end', st.id, m.tag ?? null]))

    const tagTone = makeToneTrack(440)
    const tagStream = new MediaStream([tagTone.track])
    let p2 = null
    let p3 = null
    let part2
    try {
      await waitFor(() => s2.peers.includes(p1.id) && p1.peers.includes(s2.id), 15_000, 'Part 2 p1')

      // Publish broadcast with tag='voice', pin targeted registration for p1, then remove broadcast
      s2.addStream(tagStream, { tag: 'voice' })
      s2.addStream(tagStream, { to: p1.id, tag: 'voice' })
      await waitFor(() => p1Events.length === 1, 15_000, 'Part 2 p1 initial stream')
      s2.removeStream(tagStream)

      // Conflicting tag while targeted registration is still active MUST throw before changing state
      let conflictError = null
      try {
        s2.addStream(tagStream, { tag: 'screen' })
      } catch (err) {
        conflictError = err?.message ?? String(err)
      }

      // Join late peer p2 -> must NOT receive stream yet (failed broadcast addStream changed nothing)
      p2 = Meshpost.joinRoom('consistent-tag-room', {
        appId: 'tag-cons',
        password: sec2,
        signaling: bus2(),
        rtcConfig: { iceServers: [] }
      })
      const p2Events = []
      p2.onPeerStream((_p, st, m) => p2Events.push(['start', st.id, m.tag ?? null]))
      p2.onPeerStreamEnd((_p, st, m) => p2Events.push(['end', st.id, m.tag ?? null]))
      await waitFor(() => s2.peers.includes(p2.id) && p2.peers.includes(s2.id), 15_000, 'Part 2 p2')
      await new Promise((r) => setTimeout(r, 250))
      const p2EventsWhileBroadcastAbsent = [...p2Events]

      // Re-add broadcast omitting tag -> inherits active 'voice', so p1 AND p2 both see 'voice'
      s2.addStream(tagStream)
      await waitFor(() => p2Events.length === 1, 15_000, 'Part 2 p2 inherited voice')
      const p1TagWhileVoice = p1Events[p1Events.length - 1]?.[2] ?? null
      const p2TagWhileVoice = p2Events[p2Events.length - 1]?.[2] ?? null

      // Now remove ALL active registrations (broadcast + targeted p1) and re-publish with tag='screen'
      s2.removeStream(tagStream)
      s2.removeStream(tagStream, { to: p1.id })
      s2.addStream(tagStream, { tag: 'screen' })
      let screenPropagated = true
      try {
        await waitFor(
          () =>
            p1Events.some(([t, , tag]) => t === 'start' && tag === 'screen') &&
            p2Events.some(([t, , tag]) => t === 'start' && tag === 'screen'),
          15_000,
          'Part 2 both peers receive screen after full remove+readd'
        )
      } catch {
        screenPropagated = false
      }

      // A late joiner after the re-publish must see the same active tag as existing recipients.
      p3 = Meshpost.joinRoom('consistent-tag-room', {
        appId: 'tag-cons',
        password: sec2,
        signaling: bus2(),
        rtcConfig: { iceServers: [] }
      })
      const p3Events = []
      p3.onPeerStream((_p, st, m) => p3Events.push(['start', st.id, m.tag ?? null]))
      await waitFor(
        () => s2.peers.includes(p3.id) && p3.peers.includes(s2.id) && p3Events.length >= 1,
        15_000,
        'Part 2 late joiner p3 receives stream'
      )

      part2 = {
        conflictError,
        p2EventsWhileBroadcastAbsent,
        p1TagWhileVoice,
        p2TagWhileVoice,
        screenPropagated,
        p1Events: [...p1Events],
        p2Events: [...p2Events],
        p1LastEvent: p1Events[p1Events.length - 1],
        p2LastEvent: p2Events[p2Events.length - 1],
        p3LastEvent: p3Events[p3Events.length - 1]
      }
    } finally {
      p3?.leave()
      p2?.leave()
      s2.leave()
      p1.leave()
      await tagTone.stop()
    }

    // =========================================================================
    // Part 3: Cross-realm same-origin iframe MediaStreamTrack succeeds in
    //         replaceStreamTrack(), while plain object { kind: 'audio' } rejects
    //         with TypeError and preserves the current track
    // =========================================================================
    const iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    const iWin = iframe.contentWindow
    const iCtx = new iWin.AudioContext()
    void iCtx.resume().catch(() => {})
    const iOsc = iCtx.createOscillator()
    iOsc.frequency.value = 660
    const iDest = iCtx.createMediaStreamDestination()
    iOsc.connect(iDest)
    iOsc.start()
    const iframeTrack = iDest.stream.getAudioTracks()[0]

    const bus3 = makeBus()
    const sec3 = Meshpost.generateRoomSecret()
    const s3Tpcs = []
    class TrackedPC3 extends RTCPeerConnection {
      constructor(c) {
        super(c)
        s3Tpcs.push(this)
      }
    }
    const rA = Meshpost.joinRoom('iframe-track-room', {
      appId: 'iframe-tr',
      password: sec3,
      signaling: bus3(),
      RTCPeerConnection: TrackedPC3,
      rtcConfig: { iceServers: [] }
    })
    const rB = Meshpost.joinRoom('iframe-track-room', {
      appId: 'iframe-tr',
      password: sec3,
      signaling: bus3(),
      rtcConfig: { iceServers: [] }
    })
    const parentTone = makeToneTrack(440)
    const crossStream = new MediaStream([parentTone.track])
    let part3
    try {
      await waitFor(() => rA.peers.includes(rB.id) && rB.peers.includes(rA.id), 15_000, 'Part 3')
      rA.addStream(crossStream)
      await waitFor(
        () => s3Tpcs.some((pc) => pc.getSenders().some((s) => s.track === parentTone.track)),
        10_000,
        'Part 3 initial sender'
      )

      const isCrossRealm =
        !(iframeTrack instanceof window.MediaStreamTrack) &&
        iframeTrack instanceof iWin.MediaStreamTrack

      // 3a: Valid cross-realm track from same-origin iframe MUST succeed
      await rA.replaceStreamTrack(crossStream, parentTone.track, iframeTrack)
      const streamAfterIframe = crossStream.getTracks().map((t) => t.id)
      const openSenderTrackIdsAfterIframe = s3Tpcs
        .filter((pc) => pc.connectionState !== 'closed')
        .flatMap((pc) => pc.getSenders().map((s) => s.track?.id ?? null))
        .filter(Boolean)
      const senderHasIframeTrack = s3Tpcs.some((pc) =>
        pc.getSenders().some((s) => s.track === iframeTrack)
      )

      // 3b: Plain object { kind: 'audio' } MUST reject with TypeError and keep iframeTrack intact
      let plainObjErrName = null
      try {
        await rA.replaceStreamTrack(crossStream, iframeTrack, { kind: 'audio' })
      } catch (err) {
        plainObjErrName = err?.name ?? String(err)
      }
      const streamAfterInvalid = crossStream.getTracks().map((t) => t.id)
      const senderStillHasIframeTrack = s3Tpcs.some((pc) =>
        pc.getSenders().some((s) => s.track === iframeTrack)
      )

      part3 = {
        isCrossRealm,
        parentTrackId: parentTone.track.id,
        iframeTrackId: iframeTrack.id,
        streamAfterIframe,
        openSenderTrackIdsAfterIframe,
        senderHasIframeTrack,
        plainObjErrName,
        streamAfterInvalid,
        senderStillHasIframeTrack
      }
    } finally {
      rA.leave()
      rB.leave()
      await parentTone.stop()
      iframeTrack.stop()
      try {
        iOsc.stop()
      } catch {}
      await iCtx.close().catch(() => {})
      iframe.remove()
    }

    await txCtx.close().catch(() => {})
    return { openScreenCase, openVoiceCase, part2, part3 }
  })

  // Part 1 assertions: createVoice() inside onPeerJoin honors 0-RTT stream tags
  expect(result.openScreenCase.order).toEqual(['join:true', 'stream:true:screen'])
  expect(result.openScreenCase.remotePeersImmediatelyInJoin).toEqual([])
  expect(result.openScreenCase.remotePeersAfterStream).toEqual([])

  expect(result.openVoiceCase.order).toEqual(['join:true', 'stream:true:voice'])
  expect(result.openVoiceCase.remotePeersImmediatelyInJoin).toEqual([
    result.openVoiceCase.offererId
  ])
  expect(result.openVoiceCase.remotePeersAfterStream).toEqual([result.openVoiceCase.offererId])

  // Part 2 assertions: fixed active tag across existing & late recipients
  expect(result.part2.conflictError).toMatch(/already published with a different tag/i)
  expect(result.part2.p2EventsWhileBroadcastAbsent).toEqual([])
  expect(result.part2.p1TagWhileVoice).toBe('voice')
  expect(result.part2.p2TagWhileVoice).toBe('voice')
  // Soft so Part 3 is still checked if tag propagation regresses.
  expect.soft(result.part2.screenPropagated, JSON.stringify(result.part2)).toBe(true)
  expect.soft(result.part2.p1LastEvent[0]).toBe('start')
  expect.soft(result.part2.p1LastEvent[2]).toBe('screen')
  expect.soft(result.part2.p2LastEvent[0]).toBe('start')
  expect.soft(result.part2.p2LastEvent[2]).toBe('screen')
  expect.soft(result.part2.p3LastEvent[2]).toBe('screen')

  // Part 3 assertions: cross-realm iframe MediaStreamTrack accepted; plain object rejected without changing the published track
  expect(result.part3.isCrossRealm).toBe(true)
  // Room never mutates the caller's MediaStream; once the call settles the sender carries only the
  // cross-realm track.
  expect(result.part3.streamAfterIframe).toEqual([result.part3.parentTrackId])
  expect(result.part3.senderHasIframeTrack).toBe(true)
  expect(result.part3.openSenderTrackIdsAfterIframe).toEqual([result.part3.iframeTrackId])
  expect(result.part3.plainObjErrName).toBe('TypeError')
  expect(result.part3.streamAfterInvalid).toEqual([result.part3.parentTrackId])
  expect(result.part3.senderStillHasIframeTrack).toBe(true)
})
