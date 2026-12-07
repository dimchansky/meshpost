// Reproducible headless Node.js integration & strict RFC 8122 security test against a pinned `werift` version.
//
// Why this is a standalone script:
//   `@dimchansky/meshpost` has zero runtime dependencies and does not bundle a userland WebRTC stack.
//   This script packs the real npm tarball, installs it alongside a pinned `werift` version into an
//   isolated temp directory, and verifies:
//     1. Protected `werift <-> werift` room (mutual PeerLink auth, Verified ID, chat, RPC)
//     2. Negative security cases: wrong password (`auth-failed`, zero data) & open-vs-protected downgrade
//     3. Positive open `werift <-> werift` room
//     4. Strict RFC 8122 DTLS certificate fingerprint verification in BOTH DTLS roles (client & server)
//        and BOTH directions (tampered offer & tampered answer), with positive control, explicit ICE
//        connection check, explicit DTLS failure observation, and three-state verdict:
//          PASS | FAIL | INCONCLUSIVE (both FAIL and INCONCLUSIVE exit non-zero under --require-rfc8122)
//     5. Optional `Browser <-> werift` interop over `wsSignaling` (`--with-browser` flag)
//
// Usage:
//   node scripts/test-werift.mjs --require-rfc8122
//   WERIFT_VERSION=0.29.3 node scripts/test-werift.mjs --with-browser --require-rfc8122
//   WERIFT_VERSION=0.22.2 node scripts/test-werift.mjs --require-rfc8122   # demonstrates FAIL on vulnerable werift
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const weriftVersion = process.env.WERIFT_VERSION || '0.29.3'
const withBrowser = process.argv.includes('--with-browser')
const requireRfc8122 = process.argv.includes('--require-rfc8122')

const workDir = mkdtempSync(join(tmpdir(), 'meshpost-werift-test-'))

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts })

const waitForOutput = (proc, pattern, timeoutMs = 15_000) =>
  new Promise((resolvePromise, rejectPromise) => {
    let buf = ''
    const timer = setTimeout(() => {
      rejectPromise(new Error(`Timed out waiting for ${pattern}\nOutput:\n${buf}`))
    }, timeoutMs)
    const onData = (chunk) => {
      buf += chunk.toString('utf8')
      if (pattern.test(buf)) {
        clearTimeout(timer)
        resolvePromise(buf)
      }
    }
    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.once('exit', (code) => {
      clearTimeout(timer)
      rejectPromise(new Error(`Process exited early (${code})\nOutput:\n${buf}`))
    })
  })

try {
  console.log(`Node ${process.version} · testing @dimchansky/meshpost with werift@${weriftVersion}`)

  // 1. Pack the real npm tarball (clean + build via prepack)
  const packOut = execFileSync('npm', ['pack', '--pack-destination', workDir, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8'
  })
  const tarball = join(workDir, JSON.parse(packOut)[0].filename)

  // 2. Install packed tarball + pinned werift into isolated temp directory
  writeFileSync(
    join(workDir, 'package.json'),
    JSON.stringify({ name: 'meshpost-werift-verify', private: true, type: 'module' }, null, 2)
  )
  run('npm', ['install', '--no-audit', '--no-fund', tarball, `werift@${weriftVersion}`], {
    cwd: workDir
  })

  // 3. Write and run the werift <-> werift security & strict RFC 8122 DTLS verification suite
  const suiteScript = `
import assert from 'node:assert/strict'
import { RTCPeerConnection } from 'werift'
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createIdentity } from '@dimchansky/meshpost/identity'

const waitFor = async (fn, ms = 15000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

function createMemorySignaling() {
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
        const target = members.get(to)
        if (!target) return false
        queueMicrotask(() => {
          if (members.has(to)) target.receive(d.self, sig)
        })
        return true
      },
      close() {
        if (members.delete(d.self)) broadcast()
      }
    }
  }
}

// Test 1: Protected room (mutual PeerLink auth + Verified ID + chat + RPC)
{
  const secret = generateRoomSecret()
  const sig = createMemorySignaling()
  const [idA, idB] = await Promise.all([
    createIdentity({ extractable: false }),
    createIdentity({ extractable: false })
  ])
  const rA = joinRoom('werift-protected', {
    password: secret,
    identity: idA,
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  const rB = joinRoom('werift-protected', {
    password: secret,
    identity: idB,
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  try {
    const chatA = createCodecChannel(rA, 'chat', textCodec, { delivery: 'reliable' })
    const chatB = createCodecChannel(rB, 'chat', textCodec, { delivery: 'reliable' })
    const rpcA = createRpc(rA, 'ping')
    const rpcB = createRpc(rB, 'ping')
    const rxA = []
    const rxB = []
    chatA.onMessage((from, text) => rxA.push([from, text]))
    chatB.onMessage((from, text) => rxB.push([from, text]))
    rpcB.handle((_from, req) => ({ echoed: req, ok: true }))

    await waitFor(() => rA.peers.includes(rB.id) && rB.peers.includes(rA.id))
    assert.equal(rA.peerUserId(rB.id), idB.userId)
    assert.equal(rB.peerUserId(rA.id), idA.userId)

    chatA.send('hello-werift')
    chatB.send('reply-werift')
    await waitFor(() => rxA.length === 1 && rxB.length === 1)
    assert.deepEqual(rxB[0], [rA.id, 'hello-werift'])
    assert.deepEqual(rxA[0], [rB.id, 'reply-werift'])

    const rpcRes = await rpcA.call(rB.id, { n: 42 })
    assert.deepEqual(rpcRes, { echoed: { n: 42 }, ok: true })
    console.log('PASS 1: werift <-> werift protected room (auth + Verified ID + chat + RPC)')
  } finally {
    rA.leave()
    rB.leave()
  }
}

// Test 2: Wrong password over plaintext signaling -> auth-failed & zero data leakage
{
  const sig = createMemorySignaling()
  const rA = joinRoom('werift-wrong-pass', {
    password: generateRoomSecret(),
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  const rB = joinRoom('werift-wrong-pass', {
    password: generateRoomSecret(),
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  try {
    const errorsA = []
    const errorsB = []
    const rxB = []
    rA.onError((e) => errorsA.push(e.code))
    rB.onError((e) => errorsB.push(e.code))
    rB.onPacket((_f, b) => rxB.push(b))
    await waitFor(() => errorsA.includes('auth-failed') || errorsB.includes('auth-failed'))
    assert.deepEqual(rA.peers, [])
    assert.deepEqual(rB.peers, [])
    assert.deepEqual(rxB, [])
    console.log('PASS 2: werift <-> werift wrong password rejected with auth-failed, zero data')
  } finally {
    rA.leave()
    rB.leave()
  }
}

// Test 3: Open vs protected downgrade -> auth-failed & zero data leakage
{
  const sig = createMemorySignaling()
  const rProtected = joinRoom('werift-downgrade', {
    password: generateRoomSecret(),
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  const rOpen = joinRoom('werift-downgrade', {
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  try {
    const errors = []
    const rxOpen = []
    rProtected.onError((e) => errors.push(e.code))
    rOpen.onPacket((_f, b) => rxOpen.push(b))
    await waitFor(() => errors.includes('auth-failed'))
    assert.deepEqual(rProtected.peers, [])
    assert.deepEqual(rOpen.peers, [])
    assert.deepEqual(rxOpen, [])
    console.log('PASS 3: werift <-> werift open-vs-protected downgrade rejected with auth-failed')
  } finally {
    rProtected.leave()
    rOpen.leave()
  }
}

// Test 4: Open room works cleanly
{
  const sig = createMemorySignaling()
  const rA = joinRoom('werift-open', {
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  const rB = joinRoom('werift-open', {
    RTCPeerConnection,
    rtcConfig: { iceServers: [] },
    signaling: sig()
  })
  try {
    await waitFor(() => rA.peers.includes(rB.id) && rB.peers.includes(rA.id))
    console.log('PASS 4: werift <-> werift open room connected')
  } finally {
    rA.leave()
    rB.leave()
  }
}

// Test 5: Strict RFC 8122 DTLS certificate fingerprint verification probe (PASS / FAIL / INCONCLUSIVE)
// - Positive control MUST connect ICE, DTLS, DataChannel, and deliver a message.
// - Four negative cases cover BOTH DTLS roles (answerer=active client & answerer=passive server)
//   and BOTH tampered offer & tampered answer fingerprints.
// - Simple timeout NEVER counts as PASS; requires confirmed ICE connectivity AND observed DTLS failure.
{
  const mutateFp = (sdp) => {
    const out = sdp.replace(
      /(a=fingerprint:sha-256 )([0-9A-Fa-f]{2})/,
      (_, prefix, firstByte) => prefix + (firstByte.toUpperCase() === 'AA' ? 'BB' : 'AA')
    )
    assert.notEqual(out, sdp, 'must locate and mutate sha-256 SDP fingerprint')
    return out
  }

  async function probeCase(name, { tamperOffer = false, tamperAnswer = false, forceAnswerRole = null } = {}) {
    const pc1 = new RTCPeerConnection({ iceServers: [] })
    const pc2 = new RTCPeerConnection({ iceServers: [] })
    const ice1 = []
    const ice2 = []
    const dtls1 = []
    const dtls2 = []
    const conn1 = []
    const conn2 = []
    const dtlsErrors = []
    let dc1Open = false
    let dc2Open = false
    let msgOk = false
    try {
      const dc1 = pc1.createDataChannel('rfc8122', { negotiated: true, id: 1 })
      const dc2 = pc2.createDataChannel('rfc8122', { negotiated: true, id: 1 })
      dc1.onopen = () => {
        dc1Open = true
        try { dc1.send('rfc8122-ping') } catch {}
      }
      dc2.onopen = () => { dc2Open = true }
      dc2.onmessage = ({ data }) => {
        const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
        if (text === 'rfc8122-ping') msgOk = true
      }

      pc1.onicecandidate = ({ candidate }) => { if (candidate) pc2.addIceCandidate(candidate).catch(() => {}) }
      pc2.onicecandidate = ({ candidate }) => { if (candidate) pc1.addIceCandidate(candidate).catch(() => {}) }
      pc1.oniceconnectionstatechange = () => ice1.push(pc1.iceConnectionState)
      pc2.oniceconnectionstatechange = () => ice2.push(pc2.iceConnectionState)
      pc1.onconnectionstatechange = () => conn1.push(pc1.connectionState)
      pc2.onconnectionstatechange = () => conn2.push(pc2.connectionState)

      const offer = await pc1.createOffer()
      await pc1.setLocalDescription(offer)
      await pc2.setRemoteDescription({
        type: 'offer',
        sdp: tamperOffer ? mutateFp(offer.sdp) : offer.sdp
      })

      let answer = await pc2.createAnswer()
      if (forceAnswerRole) {
        answer = {
          type: 'answer',
          sdp: answer.sdp.replace(/a=setup:\\S+/g, 'a=setup:' + forceAnswerRole)
        }
      }
      await pc2.setLocalDescription(answer)
      await pc1.setRemoteDescription({
        type: 'answer',
        sdp: tamperAnswer ? mutateFp(answer.sdp) : answer.sdp
      })

      for (const [label, pc, bucket] of [['pc1', pc1, dtls1], ['pc2', pc2, dtls2]]) {
        const dtls = pc.sctp?.transport
        if (dtls) {
          bucket.push(dtls.state)
          dtls.onstatechange = () => bucket.push(dtls.state)
          dtls.onerror = (ev) => {
            const err = ev?.error ?? ev
            dtlsErrors.push(label + ':' + (err?.errorDetail ?? err?.message ?? String(err)))
          }
        }
      }

      const deadline = Date.now() + 4000
      const isNegative = tamperOffer || tamperAnswer
      while (Date.now() < deadline) {
        if (!isNegative && msgOk && dc1Open && dc2Open) break
        if (isNegative && (dc1Open || dc2Open)) break
        if (isNegative && (dtls1.includes('failed') || dtls2.includes('failed') || conn1.includes('failed') || conn2.includes('failed'))) {
          await new Promise((r) => setTimeout(r, 150))
          break
        }
        await new Promise((r) => setTimeout(r, 30))
      }

      const iceConnected =
        ice1.some((s) => s === 'connected' || s === 'completed') &&
        ice2.some((s) => s === 'connected' || s === 'completed')
      const dtlsFailed =
        dtls1.includes('failed') ||
        dtls2.includes('failed') ||
        conn1.includes('failed') ||
        conn2.includes('failed')

      if (!isNegative) {
        const ok = iceConnected && dc1Open && dc2Open && msgOk
        return { name, verdict: ok ? 'PASS' : 'INCONCLUSIVE', iceConnected, dc1Open, dc2Open, msgOk, dtlsErrors }
      }
      if (dc1Open || dc2Open) {
        return { name, verdict: 'FAIL', reason: 'DataChannel opened despite tampered SDP fingerprint', iceConnected, dtls1, dtls2, dtlsErrors }
      }
      if (iceConnected && dtlsFailed) {
        return { name, verdict: 'PASS', iceConnected, dtls1, dtls2, conn1, conn2, dtlsErrors }
      }
      return {
        name,
        verdict: 'INCONCLUSIVE',
        reason: !iceConnected ? 'ICE did not connect' : 'No explicit DTLS failure observed before timeout',
        iceConnected,
        dtls1,
        dtls2,
        conn1,
        conn2,
        dtlsErrors
      }
    } finally {
      await pc1.close().catch(() => {})
      await pc2.close().catch(() => {})
    }
  }

  const results = [
    await probeCase('control (valid fingerprints)', {}),
    await probeCase('tamper-offer (answer=active client verifies server cert)', { tamperOffer: true, forceAnswerRole: 'active' }),
    await probeCase('tamper-answer (offer=passive server verifies client cert)', { tamperAnswer: true, forceAnswerRole: 'active' }),
    await probeCase('tamper-offer (answer=passive server verifies client cert)', { tamperOffer: true, forceAnswerRole: 'passive' }),
    await probeCase('tamper-answer (offer=active client verifies server cert)', { tamperAnswer: true, forceAnswerRole: 'passive' })
  ]

  for (const r of results) {
    console.log('RFC 8122 [' + r.verdict + '] ' + r.name + (r.reason ? ' — ' + r.reason : '') + (r.dtlsErrors?.length ? ' (' + r.dtlsErrors.join(', ') + ')' : ''))
  }

  const overall = results.some((r) => r.verdict === 'FAIL')
    ? 'FAIL'
    : results.every((r) => r.verdict === 'PASS')
      ? 'PASS'
      : 'INCONCLUSIVE'
  console.log('RFC 8122 OVERALL VERDICT (werift@' + ${JSON.stringify(weriftVersion)} + '): ' + overall)

  if (${JSON.stringify(requireRfc8122)} && overall !== 'PASS') {
    throw new Error('RFC 8122 verification did not PASS (overall=' + overall + ')')
  }
}
`
  writeFileSync(join(workDir, 'verify-werift.mjs'), suiteScript, 'utf8')
  run(process.execPath, [join(workDir, 'verify-werift.mjs')], { cwd: workDir })

  // 4. Optional Browser <-> werift interop over examples/serve.mjs
  if (withBrowser) {
    run('npm', ['run', 'demo'], { cwd: repoRoot })
    const port = String(4300 + Math.floor(Math.random() * 500))
    const server = spawn(process.execPath, [join(repoRoot, 'examples/serve.mjs')], {
      cwd: repoRoot,
      env: { ...process.env, PORT: port },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    try {
      await waitForOutput(server, /http:\/\/127\.0\.0\.1/)
      const interopScript = `
import assert from 'node:assert/strict'
import { chromium } from ${JSON.stringify(join(repoRoot, 'node_modules/@playwright/test/index.mjs'))}
import { RTCPeerConnection } from 'werift'
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createIdentity } from '@dimchansky/meshpost/identity'

const secret = generateRoomSecret()
const roomName = 'browser-werift-' + Date.now()
const wsUrl = 'ws://127.0.0.1:${port}/ws'
const botId = await createIdentity({ extractable: false })
const botRoom = joinRoom(roomName, {
  password: secret,
  identity: botId,
  RTCPeerConnection,
  rtcConfig: { iceServers: [] },
  signaling: wsSignaling(wsUrl)
})
const botChat = createCodecChannel(botRoom, 'chat', textCodec, { delivery: 'reliable' })
const botRx = []
botChat.onMessage((from, text) => {
  botRx.push([from, text])
  botChat.send('bot-echo:' + text, { to: from })
})

const browser = await chromium.launch(
  process.env.MESHPOST_CHROME_CHANNEL ? { channel: process.env.MESHPOST_CHROME_CHANNEL } : {}
)
try {
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:${port}/')
  const result = await page.evaluate(async ({ roomName, secret, wsUrl, expectedBotUserId }) => {
    const { joinRoom } = await import('/dist/room.js')
    const { wsSignaling } = await import('/dist/ws.js')
    const { createCodecChannel, textCodec } = await import('/dist/channel.js')
    const { createIdentity } = await import('/dist/identity.js')
    const browserIdentity = await createIdentity({ extractable: false })
    const room = joinRoom(roomName, {
      password: secret,
      identity: browserIdentity,
      rtcConfig: { iceServers: [] },
      signaling: wsSignaling(wsUrl)
    })
    const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
    const rx = []
    chat.onMessage((from, text) => rx.push([from, text]))
    const deadline = Date.now() + 15000
    while (room.peers.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    const peerId = room.peers[0]
    const verifiedBotUserId = peerId ? room.peerUserId(peerId) : null
    if (peerId) chat.send('hello-from-browser', { to: peerId })
    while (rx.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    const out = {
      connected: Boolean(peerId),
      verifiedBotUserId,
      matchesExpected: verifiedBotUserId === expectedBotUserId,
      reply: rx[0]?.[1] ?? null,
      browserUserId: browserIdentity.userId
    }
    room.leave()
    return out
  }, { roomName, secret, wsUrl, expectedBotUserId: botId.userId })

  assert.equal(result.connected, true, 'Browser must connect to werift')
  assert.equal(result.matchesExpected, true, 'Browser must verify werift ECDSA userId')
  assert.equal(result.reply, 'bot-echo:hello-from-browser')
  assert.equal(botRx[0]?.[1], 'hello-from-browser')
  console.log('PASS 6: Browser <-> werift protected room (mutual auth + Verified ID + chat)')
} finally {
  await browser.close()
  botRoom.leave()
}
`
      writeFileSync(join(workDir, 'verify-browser-werift.mjs'), interopScript, 'utf8')
      run(process.execPath, [join(workDir, 'verify-browser-werift.mjs')], { cwd: workDir })
    } finally {
      server.kill('SIGTERM')
    }
  }

  console.log(`ALL WERIFT CHECKS PASSED (werift@${weriftVersion}, Node ${process.version})`)
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
