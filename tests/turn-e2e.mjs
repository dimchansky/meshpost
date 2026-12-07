// Real TURN relay E2E security test (requires a running coturn server via MESHPOST_TURN_URL & MESHPOST_TURN_SECRET).
// Verifies with real browser WebRTC stacks under `iceTransportPolicy: 'relay'`:
//   1. Two authorized peers connect strictly through TURN (`stats.route === 'relay'`)
//   2. Application data and real WebRTC audio RTP flow after mutual PeerLink auth (`inbound-rtp > 0`)
//   3. An unauthenticated peer with a wrong password over plaintext signaling connects via TURN DTLS,
//      is rejected with `'auth-failed'`, and receives ZERO application data and ZERO audio RTP packets.
import { createHmac } from 'node:crypto'
import { test, expect } from '@playwright/test'

const turnUrl = process.env.MESHPOST_TURN_URL
const turnSecret = process.env.MESHPOST_TURN_SECRET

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

test('real coturn TURN relay E2E: relay-only ICE, post-auth data & audio RTP, zero leaks to wrong-password peer', async ({
  browser
}) => {
  test.skip(
    !turnUrl || !turnSecret,
    'Set MESHPOST_TURN_URL and MESHPOST_TURN_SECRET to run live TURN E2E'
  )

  const iceServers = [mintCoturnIceServer(turnUrl, turnSecret)]
  const roomName = `turn-e2e-${Date.now()}`
  const goodSecret = 'TurnE2eSecret_128bit_AA'
  const badSecret = 'TurnE2eWrong__128bit_BB'

  const ctx = await browser.newContext()
  const [pA, pB, pWrong] = await Promise.all([ctx.newPage(), ctx.newPage(), ctx.newPage()])
  const baseUrl = `http://127.0.0.1:${process.env.MESHPOST_TEST_PORT ?? '4174'}/`

  try {
    await Promise.all([pA.goto(baseUrl), pB.goto(baseUrl), pWrong.goto(baseUrl)])

    // 1. Authorized peers A & B connect with iceTransportPolicy: 'relay', exchange app data + real audio RTP
    const setupAuthorized = async (page, label) =>
      page.evaluate(
        async ({ roomName, password, iceServers, label }) => {
          const { joinRoom } = await import('/dist/room.js')
          const { wsSignaling } = await import('/dist/ws.js')
          const { createCodecChannel, textCodec } = await import('/dist/channel.js')

          // Capture the underlying RTCPeerConnections so we can inspect inbound-rtp stats directly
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
        { roomName, password: goodSecret, iceServers, label }
      )

    const [idA, idB] = await Promise.all([setupAuthorized(pA, 'A'), setupAuthorized(pB, 'B')])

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

    // 2. Wrong-password peer over plaintext signaling + TURN relay must receive ZERO data & ZERO RTP!
    //    Use privateTopic: false so the wrong-password peer still discovers & connects over TURN DTLS
    //    (or an unencrypted custom signaling bridge) and hits mandatory PeerLink auth directly.
    const attackResult = await pWrong.evaluate(
      async ({ roomName, goodSecret, badSecret, iceServers }) => {
        const { joinRoom } = await import('/dist/room.js')
        const { createCodecChannel, textCodec } = await import('/dist/channel.js')

        const pcsVictim = []
        const pcsAttacker = []
        const NativePC = window.RTCPeerConnection
        const makeTracked = (bucket) =>
          class extends NativePC {
            constructor(cfg) {
              super(cfg)
              bucket.push(this)
            }
          }

        // Plaintext in-page signaling so both peers establish real TURN DTLS connections despite wrong password
        const members = new Map()
        const broadcast = () => {
          const ids = [...members.keys()]
          for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
        }
        const plainSig = () => (d) => {
          members.set(d.self, d)
          queueMicrotask(() => {
            d.status('online')
            broadcast()
          })
          return {
            trickle: true,
            send(to, sig) {
              const target = members.get(to)
              if (!target) return false
              queueMicrotask(() => target.receive(d.self, sig))
              return true
            },
            close() {
              if (members.delete(d.self)) broadcast()
            }
          }
        }

        const stream = await navigator.mediaDevices.getUserMedia({ audio: true })

        const victim = joinRoom(roomName + '-atk', {
          password: goodSecret,
          RTCPeerConnection: makeTracked(pcsVictim),
          rtcConfig: { iceServers, iceTransportPolicy: 'relay' },
          signaling: plainSig()
        })
        victim.addStream(stream, { tag: 'voice' })

        const attacker = joinRoom(roomName + '-atk', {
          password: badSecret,
          RTCPeerConnection: makeTracked(pcsAttacker),
          rtcConfig: { iceServers, iceTransportPolicy: 'relay' },
          signaling: plainSig()
        })

        const victimErrors = []
        const attackerRx = []
        const attackerStreams = []
        victim.onError((e) => victimErrors.push(e.code))
        attacker.onPacket((_f, b) => attackerRx.push(b.byteLength))
        attacker.onPeerStream((_p, s) => attackerStreams.push(s.id))
        const victimChat = createCodecChannel(victim, 'chat', textCodec, { delivery: 'reliable' })

        const deadline = Date.now() + 15_000
        while (!victimErrors.includes('auth-failed') && Date.now() < deadline) {
          victimChat.send('TOP-SECRET-DATA')
          await new Promise((r) => setTimeout(r, 50))
        }

        let attackerInboundRtpBytes = 0
        for (const pc of pcsAttacker) {
          const report = await pc.getStats()
          for (const s of report.values()) {
            if (s.type === 'inbound-rtp') {
              attackerInboundRtpBytes += s.bytesReceived ?? 0
            }
          }
        }

        const summary = {
          authFailed: victimErrors.includes('auth-failed'),
          victimPeers: victim.peers.length,
          attackerPeers: attacker.peers.length,
          attackerRxCount: attackerRx.length,
          attackerStreamsCount: attackerStreams.length,
          attackerInboundRtpBytes
        }
        victim.leave()
        attacker.leave()
        for (const t of stream.getTracks()) t.stop()
        return summary
      },
      { roomName, goodSecret, badSecret, iceServers }
    )

    expect(attackResult).toEqual({
      authFailed: true,
      victimPeers: 0,
      attackerPeers: 0,
      attackerRxCount: 0,
      attackerStreamsCount: 0,
      attackerInboundRtpBytes: 0
    })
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
