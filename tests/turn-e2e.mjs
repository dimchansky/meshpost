// Real TURN relay E2E security test (requires a running coturn server via MESHPOST_TURN_URL & MESHPOST_TURN_SECRET).
// Verifies with real browser WebRTC stacks under `iceTransportPolicy: 'relay'`:
//   1. Two authorized peers connect strictly through TURN (`stats.route === 'relay'`)
//   2. Application data and real WebRTC audio RTP flow after mutual PeerLink auth (`inbound-rtp > 0`)
//   3. A raw untrusted RTCPeerConnection (NOT Meshpost!) connects to a protected Victim strictly via
//      TURN relay (`relay` candidate pair confirmed), holds DTLS open while Victim has audio/state/chat
//      active, sends a syntactically valid forged MAC, and receives ZERO hello/rtc/binary frames,
//      ZERO ontrack events, and ZERO live or final inbound-rtp audio bytes before Victim emits `auth-failed`.
import { createHmac } from 'node:crypto'
import { test, expect } from '@playwright/test'

const turnUrl = process.env.MESHPOST_TURN_URL
const turnSecret = process.env.MESHPOST_TURN_SECRET
const requireTurn = process.env.CI === 'true' || process.env.MESHPOST_REQUIRE_TURN === '1'

function mintCoturnIceServer(urls, secret) {
  const expiry = Math.floor(Date.now() / 1000) + 600
  const username = `${expiry}:e2e${Math.random().toString(16).slice(2, 8)}`
  const credential = createHmac('sha1', secret).update(username).digest('base64')
  return { urls: urls.split(',').map((s) => s.trim()), username, credential }
}

test.use({
  launchOptions: {
    ...(process.env.MESHPOST_CHROME_CHANNEL
      ? { channel: process.env.MESHPOST_CHROME_CHANNEL }
      : {}),
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream'
    ]
  }
})

test('real coturn TURN relay E2E: relay-only ICE, post-auth data & audio RTP, raw untrusted endpoint gets ZERO live RTP/data', async ({
  browser
}) => {
  if (!turnUrl || !turnSecret) {
    if (requireTurn) {
      throw new Error(
        'MESHPOST_TURN_URL and MESHPOST_TURN_SECRET must be set when CI=true or MESHPOST_REQUIRE_TURN=1 (refusing silent skip)'
      )
    }
    test.skip(true, 'Set MESHPOST_TURN_URL and MESHPOST_TURN_SECRET to run live TURN E2E')
  }

  const iceServers = [mintCoturnIceServer(turnUrl, turnSecret)]
  const roomName = `turn-e2e-${Date.now()}`
  const goodSecret = 'TurnE2eSecret_128bit_AA'

  const ctx = await browser.newContext()
  const [pA, pB, pAtk] = await Promise.all([ctx.newPage(), ctx.newPage(), ctx.newPage()])
  const baseUrl = `http://127.0.0.1:${process.env.MESHPOST_TEST_PORT ?? '4174'}/harness.html`

  try {
    await Promise.all([pA.goto(baseUrl), pB.goto(baseUrl), pAtk.goto(baseUrl)])

    // 1. Authorized peers A & B connect with iceTransportPolicy: 'relay', exchange app data + real audio RTP
    const setupAuthorized = async (page) =>
      page.evaluate(
        async ({ roomName, password, iceServers }) => {
          const { joinRoom } = await import('/dist/room.js')
          const { wsSignaling } = await import('/dist/ws.js')
          const { createCodecChannel, textCodec } = await import('/dist/channel.js')

          const pcs = []
          const NativePC = window.RTCPeerConnection
          class TrackedPC extends NativePC {
            constructor(cfg) {
              super(cfg)
              pcs.push(this)
            }
          }

          const stream = await navigator.mediaDevices.getUserMedia({ audio: true })

          const room = joinRoom(roomName, {
            password,
            RTCPeerConnection: TrackedPC,
            rtcConfig: { iceServers, iceTransportPolicy: 'relay' },
            signaling: wsSignaling(`ws://${location.host}/ws`)
          })
          room.addStream(stream, { tag: 'voice' })

          const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
          const rx = []
          const remoteStreams = []
          chat.onMessage((from, text) => rx.push([from, text]))
          room.onPeerStream((peerId, remoteStream, meta) => {
            remoteStreams.push([
              peerId,
              remoteStream.id,
              meta.tag,
              remoteStream.getAudioTracks().length
            ])
            const audio = document.createElement('audio')
            audio.srcObject = remoteStream
            audio.muted = true
            audio.play().catch(() => {})
          })

          window.__turnTest = { room, chat, rx, remoteStreams, pcs, stream }
          return room.id
        },
        { roomName, password: goodSecret, iceServers }
      )

    const [idA, idB] = await Promise.all([setupAuthorized(pA), setupAuthorized(pB)])

    await expect
      .poll(() => pA.evaluate(() => window.__turnTest.room.peers), { timeout: 15_000 })
      .toEqual([idB])
    await expect
      .poll(() => pB.evaluate(() => window.__turnTest.room.peers), { timeout: 15_000 })
      .toEqual([idA])

    // Confirm WebRTC actually selected a TURN relay candidate pair!
    const [statsA, statsB] = await Promise.all([
      pA.evaluate((id) => window.__turnTest.room.getStats(id), idB),
      pB.evaluate((id) => window.__turnTest.room.getStats(id), idA)
    ])
    expect(statsA?.route).toBe('relay')
    expect(statsB?.route).toBe('relay')

    // Confirm post-auth application data over TURN relay
    await pA.evaluate(() => window.__turnTest.chat.send('secret-over-turn-A'))
    await pB.evaluate(() => window.__turnTest.chat.send('secret-over-turn-B'))
    await expect
      .poll(() => pB.evaluate(() => window.__turnTest.rx[0]?.[1]))
      .toBe('secret-over-turn-A')
    await expect
      .poll(() => pA.evaluate(() => window.__turnTest.rx[0]?.[1]))
      .toBe('secret-over-turn-B')

    // Confirm real WebRTC audio RTP packets arrived over TURN relay
    await expect
      .poll(() => pB.evaluate(() => window.__turnTest.remoteStreams.length))
      .toBeGreaterThanOrEqual(1)
    await expect
      .poll(
        () =>
          pB.evaluate(async () => {
            let maxAudioBytes = 0
            for (const pc of window.__turnTest.pcs) {
              const report = await pc.getStats()
              for (const s of report.values()) {
                if (s.type === 'inbound-rtp' && s.kind === 'audio') {
                  maxAudioBytes = Math.max(maxAudioBytes, s.bytesReceived ?? 0)
                }
              }
            }
            return maxAudioBytes
          }),
        { timeout: 10_000 }
      )
      .toBeGreaterThan(0)

    // 2. Strict negative scenario: RAW untrusted RTCPeerConnection (NOT Meshpost!) connects to
    //    protected Victim strictly via TURN relay, holds DTLS open while inspecting live RTP &
    //    raw DataChannel frames, then sends a syntactically valid forged MAC -> Victim rejects.
    const attackResult = await pAtk.evaluate(
      async ({ roomName, goodSecret, iceServers }) => {
        const { joinRoom } = await import('/dist/room.js')
        const { createCodecChannel, textCodec } = await import('/dist/channel.js')
        const { createPeerState } = await import('/dist/state.js')

        const attackerId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
        const rawPc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' })
        const ch0 = rawPc.createDataChannel('meshpost/1/unreliable', {
          negotiated: true,
          id: 0,
          ordered: false,
          maxRetransmits: 0,
          protocol: 'meshpost'
        })
        const ch1 = rawPc.createDataChannel('meshpost/1/reliable', {
          negotiated: true,
          id: 1,
          ordered: true,
          protocol: 'meshpost'
        })
        ch0.binaryType = 'arraybuffer'
        ch1.binaryType = 'arraybuffer'

        const rawStrings = []
        const rawBinaries = []
        let rawTracks = 0
        let authInitSeen = false
        let openPromiseResolve
        const bothChannelsOpen = new Promise((r) => {
          openPromiseResolve = r
        })
        const checkOpen = () => {
          if (ch0.readyState === 'open' && ch1.readyState === 'open') openPromiseResolve()
        }
        ch0.onopen = checkOpen
        ch1.onopen = checkOpen
        rawPc.ontrack = () => {
          rawTracks++
        }
        const onRawMsg = ({ data }) => {
          if (typeof data === 'string') {
            rawStrings.push(data)
            if (data.startsWith('meshpost/2/auth-init:')) authInitSeen = true
          } else {
            rawBinaries.push(data.byteLength ?? 0)
          }
        }
        ch0.onmessage = onRawMsg
        ch1.onmessage = onRawMsg

        let victimDiscovery
        let offerAttempt = null
        const pendingVictimCandidates = []
        let remoteDescSet = false

        rawPc.onicecandidate = ({ candidate }) => {
          if (candidate && offerAttempt !== null && victimDiscovery) {
            victimDiscovery.receive(attackerId, {
              kind: 'ice',
              attempt: offerAttempt,
              candidates: [
                {
                  candidate: candidate.candidate,
                  sdpMid: candidate.sdpMid,
                  sdpMLineIndex: candidate.sdpMLineIndex
                }
              ]
            })
          }
        }

        const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        const victim = joinRoom(roomName + '-raw-atk', {
          password: goodSecret,
          rtcConfig: { iceServers, iceTransportPolicy: 'relay' },
          signaling: (d) => {
            victimDiscovery = d
            queueMicrotask(() => {
              d.status('online')
              d.roster([attackerId])
            })
            return {
              trickle: true,
              send(_to, sig) {
                if (sig.kind === 'offer') {
                  offerAttempt = sig.attempt
                  ;(async () => {
                    await rawPc.setRemoteDescription({ type: 'offer', sdp: sig.sdp })
                    remoteDescSet = true
                    while (pendingVictimCandidates.length > 0) {
                      await rawPc.addIceCandidate(pendingVictimCandidates.shift()).catch(() => {})
                    }
                    const answer = await rawPc.createAnswer()
                    await rawPc.setLocalDescription(answer)
                    d.receive(attackerId, {
                      kind: 'answer',
                      attempt: sig.attempt,
                      sdp: answer.sdp
                    })
                  })().catch(() => {})
                } else if (sig.kind === 'ice') {
                  for (const c of sig.candidates) {
                    if (remoteDescSet) rawPc.addIceCandidate(c).catch(() => {})
                    else pendingVictimCandidates.push(c)
                  }
                }
                return true
              },
              close() {}
            }
          }
        })

        // Victim attaches real audio, PeerState, and attempts chat sends
        victim.addStream(stream, { tag: 'voice' })
        const victimState = createPeerState(victim, 'presence', {
          initial: { secret: 'STATE-TOP-SECRET' }
        })
        const victimChat = createCodecChannel(victim, 'chat', textCodec, { delivery: 'reliable' })
        const victimErrors = []
        victim.onError((e) => victimErrors.push([e.code, e.message]))

        // Wait for raw untrusted RTCPeerConnection DTLS + DataChannels to open via TURN relay
        await Promise.race([
          bothChannelsOpen,
          new Promise((_, rej) => setTimeout(() => rej(new Error('raw TURN DTLS timeout')), 15_000))
        ])

        // Verify raw untrusted RTCPeerConnection ACTUALLY selected a TURN `relay` candidate pair
        const inspectStats = async () => {
          const report = await rawPc.getStats()
          let selectedPair = null
          for (const s of report.values()) {
            if (s.type === 'transport' && s.selectedCandidatePairId) {
              selectedPair = report.get(s.selectedCandidatePairId) ?? null
              if (selectedPair) break
            }
          }
          if (!selectedPair) {
            for (const s of report.values()) {
              if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
                selectedPair = s
                break
              }
            }
          }
          let relayPairUsed = false
          if (selectedPair) {
            const local = report.get(selectedPair.localCandidateId)
            const remote = report.get(selectedPair.remoteCandidateId)
            relayPairUsed = local?.candidateType === 'relay' || remote?.candidateType === 'relay'
          }
          let inboundRtpBytes = 0
          for (const s of report.values()) {
            if (s.type === 'inbound-rtp') {
              inboundRtpBytes += s.bytesReceived ?? 0
            }
          }
          return { relayPairUsed, inboundRtpBytes }
        }

        // Hold DTLS open while Victim attempts to send chat/state/media — verify channel stays open
        // throughout the entire probe interval and measure LIVE RTP & frames!
        let channelOpenThroughoutProbe = ch1.readyState === 'open'
        for (let i = 0; i < 4; i++) {
          if (ch1.readyState !== 'open') channelOpenThroughoutProbe = false
          victimChat.send('TOP-SECRET-CHAT-' + i)
          victimState.set({ secret: 'STATE-UPDATE-' + i })
          await new Promise((r) => setTimeout(r, 60))
          if (ch1.readyState !== 'open') channelOpenThroughoutProbe = false
        }
        const liveStats = await inspectStats()
        const channelStillOpenDuringProbe = channelOpenThroughoutProbe && ch1.readyState === 'open'

        // Now send canonical 16-byte base64url auth-init + canonical 32-byte forged MAC auth-proof
        // so Victim executes real WebCrypto subtle.verify('HMAC', ...) and emits "verification failed".
        const toB64Url = (bytes) =>
          btoa(String.fromCharCode(...bytes))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '')
        const fakeNonce = toB64Url(new Uint8Array(16).fill(0x11))
        const forgedMac = toB64Url(new Uint8Array(32).fill(0x42))
        ch1.send(`meshpost/2/auth-init:${JSON.stringify({ v: 2, n: fakeNonce })}`)
        ch1.send(`meshpost/2/auth-proof:${JSON.stringify({ v: 2, mac: forgedMac })}`)

        // Wait for Victim to emit `auth-failed` and tear down
        const deadline = Date.now() + 8_000
        while (!victimErrors.some(([c]) => c === 'auth-failed') && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40))
        }
        const finalStats = await inspectStats()

        const leakedNonAuthStrings = rawStrings.filter(
          (s) => !s.startsWith('meshpost/2/auth-init:') && !s.startsWith('meshpost/2/auth-proof:')
        )
        const summary = {
          relayPairUsed: liveStats.relayPairUsed || finalStats.relayPairUsed,
          channelStillOpenDuringProbe,
          authInitSeen,
          victimAuthFailed: victimErrors.some(([c]) => c === 'auth-failed'),
          victimAuthMessage: victimErrors.find(([c]) => c === 'auth-failed')?.[1] ?? null,
          victimPeers: victim.peers.length,
          rawTracks,
          rawBinaryCount: rawBinaries.length,
          leakedNonAuthStrings,
          liveInboundRtpBytes: liveStats.inboundRtpBytes,
          finalInboundRtpBytes: finalStats.inboundRtpBytes
        }

        victim.leave()
        rawPc.close()
        for (const t of stream.getTracks()) t.stop()
        return summary
      },
      { roomName, goodSecret, iceServers }
    )

    expect(attackResult.relayPairUsed).toBe(true)
    expect(attackResult.channelStillOpenDuringProbe).toBe(true)
    expect(attackResult.authInitSeen).toBe(true)
    expect(attackResult.victimAuthFailed).toBe(true)
    expect(attackResult.victimAuthMessage).toMatch(/verification failed/i)
    expect(attackResult.victimPeers).toBe(0)
    expect(attackResult.rawTracks).toBe(0)
    expect(attackResult.rawBinaryCount).toBe(0)
    expect(attackResult.leakedNonAuthStrings).toEqual([])
    expect(attackResult.liveInboundRtpBytes).toBe(0)
    expect(attackResult.finalInboundRtpBytes).toBe(0)
  } finally {
    await Promise.all([
      pA
        .evaluate(() => {
          window.__turnTest?.room?.leave()
          for (const t of window.__turnTest?.stream?.getTracks?.() ?? []) t.stop()
        })
        .catch(() => {}),
      pB
        .evaluate(() => {
          window.__turnTest?.room?.leave()
          for (const t of window.__turnTest?.stream?.getTracks?.() ?? []) t.stop()
        })
        .catch(() => {})
    ])
    await ctx.close()
  }
})
