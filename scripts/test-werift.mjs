// Reproducible headless Node.js integration & strict security test against a pinned `werift` version.
//
// Why this is a standalone script:
//   `@dimchansky/meshpost` has zero runtime dependencies and does not bundle a userland WebRTC stack.
//   This script packs the real npm tarball, installs it alongside a pinned `werift` version into an
//   isolated temp directory, and verifies:
//     1. Protected `werift <-> werift` room (mutual PeerLink auth, Verified ID, chat, RPC)
//     2. Negative security cases: wrong password (`auth-failed`, zero data) & open-vs-protected downgrade
//     3. Positive open `werift <-> werift` room
//     4. Strict RFC 8122 DTLS certificate fingerprint verification:
//          - Two separate positive controls (answer=active client & answer=passive server)
//          - Actual negotiated DTLS roles verified on `pc.sctp.transport.role`
//          - Four negative cases (tampered offer & answer across both DTLS roles)
//          - Requires explicit `fingerprint-failure` on the exact verifying peer (generic `failed`
//            without certificate-verification evidence is classified as `INCONCLUSIVE`, never `PASS`)
//          - Three-state verdict: PASS | FAIL | INCONCLUSIVE (FAIL & INCONCLUSIVE exit non-zero under --require-rfc8122)
//     5. Reproducible active MITM regression test (separate Worker thread for distinct MitM DTLS cert):
//          - Mode A (spoofed SDP fingerprints): blocked by RFC 8122 on werift@0.29.3
//          - Mode B (honest MitM fingerprints -> two real open DTLS legs): MitM forwards auth-init &
//            auth-proof across legs; PeerLink DTLS-fingerprint binding rejects (`auth-failed`, 0 leaked secrets)
//     6. Official `examples/headless-bot.mjs` E2E test over `examples/serve.mjs` (`--password-stdin`,
//        werift version-check, chat echo, RPC `ping`, clean SIGTERM shutdown; also tested with Chromium
//        when `--with-browser` is passed)
//
// Usage:
//   node scripts/test-werift.mjs --require-rfc8122
//   WERIFT_VERSION=0.29.3 node scripts/test-werift.mjs --with-browser --require-rfc8122
//   WERIFT_VERSION=0.22.2 node scripts/test-werift.mjs --require-rfc8122   # demonstrates FAIL on vulnerable werift
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Pure strict classifier for one RFC 8122 DTLS certificate fingerprint verification probe case.
 *
 * In strict negative mode, ONLY a structured `detail === 'fingerprint-failure'` event observed on
 * the exact `expectedVerifier` side counts as verification evidence. Generic errors (even if their
 * free-form message mentions "fingerprint"), errors on the opposite peer, or missing error events
 * are classified as `INCONCLUSIVE` — never `PASS`.
 */
export function classifyRfc8122ProbeOutcome({
  name,
  isNegative,
  iceConnected,
  actualRoles,
  expectedRoles,
  expectedVerifier,
  dc1Open,
  dc2Open,
  msgOk,
  dtlsFailed,
  dtlsErrors
}) {
  const roles = [actualRoles?.[0] ?? null, actualRoles?.[1] ?? null]
  const rolesMatched = roles[0] === expectedRoles[0] && roles[1] === expectedRoles[1]
  const errSummary = dtlsErrors.map((e) => e.side + ':' + (e.detail ?? e.message)).join(', ')

  if (!isNegative) {
    const ok = Boolean(iceConnected && rolesMatched && dc1Open && dc2Open && msgOk)
    return {
      name,
      verdict: ok ? 'PASS' : 'INCONCLUSIVE',
      reason: ok
        ? null
        : 'control failed (ice=' +
          iceConnected +
          ', roles=' +
          roles[0] +
          '/' +
          roles[1] +
          ', msg=' +
          msgOk +
          ')',
      roles,
      errSummary
    }
  }

  if (dc1Open || dc2Open) {
    return {
      name,
      verdict: 'FAIL',
      reason: 'DataChannel opened despite tampered SDP fingerprint',
      roles,
      errSummary
    }
  }

  const verifierSawExactFingerprintFailure = dtlsErrors.some(
    (e) => e.side === expectedVerifier && e.detail === 'fingerprint-failure'
  )

  if (iceConnected && rolesMatched && dtlsFailed && verifierSawExactFingerprintFailure) {
    return { name, verdict: 'PASS', reason: null, roles, errSummary }
  }

  let reason
  if (!iceConnected) {
    reason = 'ICE did not connect'
  } else if (!rolesMatched) {
    reason =
      'unexpected DTLS roles (' +
      roles[0] +
      '/' +
      roles[1] +
      ', expected ' +
      expectedRoles.join('/') +
      ')'
  } else if (!dtlsFailed) {
    reason = 'no DTLS failure observed before timeout'
  } else if (dtlsErrors.length === 0) {
    reason = 'missing DTLS error event on verifier ' + expectedVerifier
  } else if (
    dtlsErrors.some((e) => e.side !== expectedVerifier && e.detail === 'fingerprint-failure')
  ) {
    reason = 'fingerprint-failure observed on unexpected peer instead of ' + expectedVerifier
  } else {
    reason = 'no structured errorDetail === "fingerprint-failure" on verifier ' + expectedVerifier
  }

  return {
    name,
    verdict: 'INCONCLUSIVE',
    reason,
    roles,
    errSummary
  }
}

async function main() {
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
    console.log(
      `Node ${process.version} · testing @dimchansky/meshpost with werift@${weriftVersion}`
    )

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

    // Copy official headless-bot.mjs into workDir so it resolves the installed tarball + werift
    copyFileSync(join(repoRoot, 'examples/headless-bot.mjs'), join(workDir, 'headless-bot.mjs'))

    // 3. Write and run Tests 1..6 (functional, negative, strict RFC 8122, and active MITM splicing)
    const mitmWorkerScript = `
import { parentPort, workerData } from 'node:worker_threads'
import { RTCPeerConnection } from 'werift'

// Separate Worker thread guarantees a distinct module-level DTLS certificate for the MitM legs.
const fpOf = (sdp) => sdp.match(/a=fingerprint:sha-256 [0-9A-Fa-f:]+/)?.[0]
const replaceFp = (sdp, fp) => sdp.replace(/a=fingerprint:sha-256 [0-9A-Fa-f:]+/, fp)

const { mode } = workerData // 'spoof-both' | 'honest-fp'
const mitmToOfferer = new RTCPeerConnection({ iceServers: [] })
const mitmToAnswerer = new RTCPeerConnection({ iceServers: [] })
const chO = {
  0: mitmToOfferer.createDataChannel('meshpost/1/unreliable', { negotiated: true, id: 0 }),
  1: mitmToOfferer.createDataChannel('meshpost/1/reliable', { negotiated: true, id: 1 })
}
const chA = {
  0: mitmToAnswerer.createDataChannel('meshpost/1/unreliable', { negotiated: true, id: 0 }),
  1: mitmToAnswerer.createDataChannel('meshpost/1/reliable', { negotiated: true, id: 1 })
}

let legOffererOpened = false
let legAnswererOpened = false
let legOffererIceConnected = false
let legAnswererIceConnected = false
let legOffererDtlsFailed = false
let legAnswererDtlsFailed = false
let forwardedAuthInit = 0
let forwardedAuthProof = 0
const interceptedSecrets = []
const pendingToOfferer = []
const pendingToAnswerer = []

const trackIce = (pc, markConnected) => {
  const check = () => {
    if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      markConnected()
    }
  }
  pc.oniceconnectionstatechange = check
  check()
}
trackIce(mitmToOfferer, () => { legOffererIceConnected = true })
trackIce(mitmToAnswerer, () => { legAnswererIceConnected = true })

const trackDtlsFail = (pc, markFailed) => {
  const onState = () => {
    if (pc.connectionState === 'failed' || pc.sctp?.transport?.state === 'failed') {
      markFailed()
    }
  }
  pc.onconnectionstatechange = onState
  const attachTransport = () => {
    const t = pc.sctp?.transport
    if (t) t.onstatechange = onState
  }
  attachTransport()
  return attachTransport
}
const attachDtlsO = trackDtlsFail(mitmToOfferer, () => { legOffererDtlsFailed = true })
const attachDtlsA = trackDtlsFail(mitmToAnswerer, () => { legAnswererDtlsFailed = true })

const flush = (ch, queue) => {
  while (ch.readyState === 'open' && queue.length > 0) {
    try { ch.send(queue.shift()) } catch { break }
  }
}

chO[1].onopen = () => { legOffererOpened = true; flush(chO[1], pendingToOfferer) }
chA[1].onopen = () => { legAnswererOpened = true; flush(chA[1], pendingToAnswerer) }

const wire = (src, dst, dstQueue) => {
  src.onmessage = ({ data }) => {
    if (typeof data === 'string') {
      if (data.startsWith('meshpost/2/auth-init:')) forwardedAuthInit++
      if (data.startsWith('meshpost/2/auth-proof:')) forwardedAuthProof++
    } else {
      const bytes = ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data)
      const text = bytes.toString('utf8')
      if (text.includes('TOP-SECRET')) interceptedSecrets.push(text)
    }
    if (dst.readyState === 'open') {
      try { dst.send(data) } catch {}
    } else {
      dstQueue.push(data)
    }
  }
}
wire(chO[0], chA[0], [])
wire(chA[0], chO[0], [])
wire(chO[1], chA[1], pendingToAnswerer)
wire(chA[1], chO[1], pendingToOfferer)

parentPort.on('message', async (msg) => {
  try {
    if (msg.type === 'offer') {
      const offererRealFp = fpOf(msg.sdp)
      await mitmToOfferer.setRemoteDescription({ type: 'offer', sdp: msg.sdp })
      const ansToOfferer = await mitmToOfferer.createAnswer()
      await mitmToOfferer.setLocalDescription(ansToOfferer)
      attachDtlsO()
      await new Promise((r) => setTimeout(r, 180))

      const offerToAnswerer = await mitmToAnswerer.createOffer()
      await mitmToAnswerer.setLocalDescription(offerToAnswerer)
      attachDtlsA()
      await new Promise((r) => setTimeout(r, 180))

      const rawOffer = mitmToAnswerer.localDescription.sdp
      const mitmFp = fpOf(rawOffer)
      const sdpToAnswerer = mode === 'spoof-both' ? replaceFp(rawOffer, offererRealFp) : rawOffer
      parentPort.postMessage({
        type: 'spliced-offer',
        sdp: sdpToAnswerer,
        offererRealFp,
        mitmFp
      })
    } else if (msg.type === 'answer') {
      const answererRealFp = fpOf(msg.sdp)
      await mitmToAnswerer.setRemoteDescription({ type: 'answer', sdp: msg.sdp })
      const rawAns = mitmToOfferer.localDescription.sdp
      const sdpToOfferer = mode === 'spoof-both' ? replaceFp(rawAns, answererRealFp) : rawAns
      parentPort.postMessage({
        type: 'spliced-answer',
        sdp: sdpToOfferer,
        answererRealFp
      })
    } else if (msg.type === 'summary') {
      parentPort.postMessage({
        type: 'summary-res',
        legOffererOpened,
        legAnswererOpened,
        legOffererIceConnected,
        legAnswererIceConnected,
        legOffererDtlsFailed,
        legAnswererDtlsFailed,
        forwardedAuthInit,
        forwardedAuthProof,
        interceptedSecrets
      })
    } else if (msg.type === 'close') {
      await mitmToOfferer.close().catch(() => {})
      await mitmToAnswerer.close().catch(() => {})
      process.exit(0)
    }
  } catch (err) {
    parentPort.postMessage({ type: 'error', message: String(err) })
  }
})
`
    writeFileSync(join(workDir, 'mitm-worker.mjs'), mitmWorkerScript, 'utf8')

    const suiteScript = `
import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { RTCPeerConnection } from 'werift'
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createIdentity } from '@dimchansky/meshpost/identity'

const classifyRfc8122ProbeOutcome = ${classifyRfc8122ProbeOutcome.toString().replace(/^export\s+/, '')}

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

// Test 4b: SCTP max-message-size. werift advertises (and enforces) the RFC 8841 default, smaller
// than libwebrtc's 256 KiB. PeerLink sizes in-band rtc: frames and packets by
// pc.sctp.maxMessageSize, so werift must expose it once the data channel is open.
{
  const pc1 = new RTCPeerConnection({ iceServers: [] })
  const pc2 = new RTCPeerConnection({ iceServers: [] })
  try {
    pc1.onicecandidate = (e) => e.candidate && pc2.addIceCandidate(e.candidate)
    pc2.onicecandidate = (e) => e.candidate && pc1.addIceCandidate(e.candidate)
    const dc1 = pc1.createDataChannel('mms', { negotiated: true, id: 1 })
    const dc2 = pc2.createDataChannel('mms', { negotiated: true, id: 1 })
    await pc1.setLocalDescription(await pc1.createOffer())
    await pc2.setRemoteDescription(pc1.localDescription)
    await pc2.setLocalDescription(await pc2.createAnswer())
    await pc1.setRemoteDescription(pc2.localDescription)
    await waitFor(() => dc1.readyState === 'open' && dc2.readyState === 'open')
    const advertised = Number((pc1.localDescription.sdp.match(/a=max-message-size:(\\d+)/) || [])[1])
    const max = pc1.sctp?.maxMessageSize
    console.log('werift SCTP max-message-size: advertised ' + advertised + ', pc.sctp.maxMessageSize ' + max)
    assert.ok(Number.isSafeInteger(max) && max > 0, 'werift exposes pc.sctp.maxMessageSize')
    assert.ok(max >= 16 * 1024, 'meshpost 16 KiB data packets fit')
    assert.throws(() => dc1.send('a'.repeat(max + 1)), 'werift rejects frames above its limit')
    console.log('PASS 4b: werift exposes and enforces SCTP maxMessageSize (' + max + ' bytes)')
  } finally {
    await pc1.close()
    await pc2.close()
  }
}

// Test 5: Strict RFC 8122 DTLS certificate fingerprint verification probe (PASS / FAIL / INCONCLUSIVE)
// - Two separate positive controls (answer=active AND answer=passive) verify actual DTLS roles & message flow.
// - Four negative cases check BOTH DTLS roles & BOTH directions (tampered offer & tampered answer).
// - Requires BOTH confirmed ICE connectivity AND explicit certificate verification error
//   (\`fingerprint-failure\`) on the EXACT verifying side; generic \`failed\` without certificate
//   evidence is classified as \`INCONCLUSIVE\` (never false \`PASS\`).
{
  const mutateFp = (sdp) => {
    const out = sdp.replace(
      /(a=fingerprint:sha-256 )([0-9A-Fa-f]{2})/,
      (_, prefix, firstByte) => prefix + (firstByte.toUpperCase() === 'AA' ? 'BB' : 'AA')
    )
    assert.notEqual(out, sdp, 'must locate and mutate sha-256 SDP fingerprint')
    return out
  }

  async function probeCase(name, {
    tamperOffer = false,
    tamperAnswer = false,
    forceAnswerRole,
    expectedRoles,
    expectedVerifier = null
  }) {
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
    let actualRole1 = null
    let actualRole2 = null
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

      const rawAnswer = await pc2.createAnswer()
      const answer = {
        type: 'answer',
        sdp: rawAnswer.sdp.replace(/a=setup:\\S+/g, 'a=setup:' + forceAnswerRole)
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
            dtlsErrors.push({
              side: label,
              detail: err?.errorDetail ?? null,
              message: err?.message ?? String(err)
            })
          }
        }
      }

      const deadline = Date.now() + 4000
      const isNegative = tamperOffer || tamperAnswer
      while (Date.now() < deadline) {
        actualRole1 = pc1.sctp?.transport?.role ?? actualRole1
        actualRole2 = pc2.sctp?.transport?.role ?? actualRole2
        if (!isNegative && msgOk && dc1Open && dc2Open) break
        if (isNegative && (dc1Open || dc2Open)) break
        if (isNegative && (dtls1.includes('failed') || dtls2.includes('failed') || conn1.includes('failed') || conn2.includes('failed'))) {
          await new Promise((r) => setTimeout(r, 150))
          break
        }
        await new Promise((r) => setTimeout(r, 30))
      }
      actualRole1 = pc1.sctp?.transport?.role ?? actualRole1
      actualRole2 = pc2.sctp?.transport?.role ?? actualRole2

      const iceConnected =
        ice1.some((s) => s === 'connected' || s === 'completed') &&
        ice2.some((s) => s === 'connected' || s === 'completed')
      const dtlsFailed =
        dtls1.includes('failed') ||
        dtls2.includes('failed') ||
        conn1.includes('failed') ||
        conn2.includes('failed')

      return classifyRfc8122ProbeOutcome({
        name,
        isNegative,
        iceConnected,
        actualRoles: [actualRole1, actualRole2],
        expectedRoles,
        expectedVerifier,
        dc1Open,
        dc2Open,
        msgOk,
        dtlsFailed,
        dtlsErrors
      })
    } finally {
      await pc1.close().catch(() => {})
      await pc2.close().catch(() => {})
    }
  }

  const results = [
    await probeCase('control (answer=active: pc1=server, pc2=client)', {
      forceAnswerRole: 'active',
      expectedRoles: ['server', 'client']
    }),
    await probeCase('control (answer=passive: pc1=client, pc2=server)', {
      forceAnswerRole: 'passive',
      expectedRoles: ['client', 'server']
    }),
    await probeCase('tamper-offer (answer=active: pc2 client verifies pc1 server cert)', {
      tamperOffer: true,
      forceAnswerRole: 'active',
      expectedRoles: ['server', 'client'],
      expectedVerifier: 'pc2'
    }),
    await probeCase('tamper-answer (answer=active: pc1 server verifies pc2 client cert)', {
      tamperAnswer: true,
      forceAnswerRole: 'active',
      expectedRoles: ['server', 'client'],
      expectedVerifier: 'pc1'
    }),
    await probeCase('tamper-offer (answer=passive: pc2 server verifies pc1 client cert)', {
      tamperOffer: true,
      forceAnswerRole: 'passive',
      expectedRoles: ['client', 'server'],
      expectedVerifier: 'pc2'
    }),
    await probeCase('tamper-answer (answer=passive: pc1 client verifies pc2 server cert)', {
      tamperAnswer: true,
      forceAnswerRole: 'passive',
      expectedRoles: ['client', 'server'],
      expectedVerifier: 'pc1'
    })
  ]

  for (const r of results) {
    console.log(
      'RFC 8122 [' + r.verdict + '] ' + r.name +
        ' [roles=' + r.roles.join('/') + ']' +
        (r.reason ? ' — ' + r.reason : '') +
        (r.errSummary ? ' (' + r.errSummary + ')' : '')
    )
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

// Test 6: Reproducible Active MITM Splicing Regression Test (independent Worker cert for MitM)
//   - Mode A (spoof-both): MitM tries to preserve honest SDP fingerprints while substituting DTLS cert -> blocked by RFC 8122.
//   - Mode B (honest-fp): MitM uses its own real cert fingerprints so BOTH DTLS legs genuinely open,
//     then forwards auth-init & auth-proof across legs -> PeerLink DTLS-fingerprint binding rejects with auth-failed & 0 leaked secrets.
async function runActiveMitm(mode) {
  const worker = new Worker(new URL('./mitm-worker.mjs', import.meta.url), {
    workerData: { mode }
  })
  const secret = generateRoomSecret()
  const members = new Map()
  const setupErrors = []
  let offererId, answererId, offerAttempt
  let offerStarted = false
  let splicedOfferDelivered = false
  let splicedAnswerDelivered = false
  let distinctCertsVerified = false

  let workerExited = false
  let workerExitCode = null
  worker.on('error', (err) => setupErrors.push('worker: ' + String(err)))
  worker.once('exit', (code) => {
    workerExited = true
    workerExitCode = code
  })

  const honestDtlsEvents = []
  const honestPcs = []
  class ObservedPeerConnection extends RTCPeerConnection {
    constructor(cfg) {
      super(cfg)
      const record = {
        pc: this,
        iceConnected: false,
        dtlsFailed: false,
        fingerprintFailure: false,
        attachedTransport: null
      }
      honestPcs.push(record)
      const hookTransport = () => {
        const dtls = this.sctp?.transport
        if (!dtls || record.attachedTransport === dtls) return
        record.attachedTransport = dtls
        const prevState = dtls.onstatechange
        dtls.onstatechange = (...a) => {
          if (dtls.state === 'failed') record.dtlsFailed = true
          if (typeof prevState === 'function') prevState.apply(dtls, a)
        }
        const prevErr = dtls.onerror
        dtls.onerror = (ev) => {
          const err = ev?.error ?? ev
          const detail = err?.errorDetail ?? null
          honestDtlsEvents.push({ detail, message: err?.message ?? String(err) })
          if (detail === 'fingerprint-failure') record.fingerprintFailure = true
          if (typeof prevErr === 'function') prevErr.call(dtls, ev)
        }
      }
      const origSetRemote = this.setRemoteDescription.bind(this)
      this.setRemoteDescription = async (...args) => {
        const res = await origSetRemote(...args)
        hookTransport()
        return res
      }
      const origSetLocal = this.setLocalDescription.bind(this)
      this.setLocalDescription = async (...args) => {
        const res = await origSetLocal(...args)
        hookTransport()
        return res
      }
      this.addEventListener?.('iceconnectionstatechange', () => {
        if (this.iceConnectionState === 'connected' || this.iceConnectionState === 'completed') {
          record.iceConnected = true
        }
      })
      this.addEventListener?.('connectionstatechange', () => {
        if (this.connectionState === 'failed') record.dtlsFailed = true
      })
    }
  }

  const workerRpc = (payload, expectType, timeoutMs = 4000) =>
    new Promise((resolvePromise, rejectPromise) => {
      if (workerExited) {
        rejectPromise(new Error('MitM worker already exited (' + workerExitCode + ')'))
        return
      }
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        worker.off('message', onMsg)
        worker.off('error', onErr)
        worker.off('exit', onExit)
      }
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
      }
      const onMsg = (m) => {
        if (m.type === 'error') {
          finish(rejectPromise, new Error(m.message))
        } else if (m.type === expectType) {
          finish(resolvePromise, m)
        }
      }
      const onErr = (err) => {
        finish(rejectPromise, err instanceof Error ? err : new Error(String(err)))
      }
      const onExit = (code) => {
        finish(rejectPromise, new Error('MitM worker exited (' + code + ') while waiting for ' + expectType))
      }
      const timer = setTimeout(() => {
        finish(
          rejectPromise,
          new Error('Timed out after ' + timeoutMs + 'ms waiting for worker response ' + expectType)
        )
      }, Math.max(1, timeoutMs))
      worker.on('message', onMsg)
      worker.on('error', onErr)
      worker.on('exit', onExit)
      try {
        worker.postMessage(payload)
      } catch (err) {
        finish(rejectPromise, err instanceof Error ? err : new Error(String(err)))
      }
    })

  const broadcast = () => {
    const ids = [...members.keys()]
    for (const [self, d] of members) d.roster(ids.filter((id) => id !== self))
  }

  const mitmSig = () => (d) => {
    members.set(d.self, d)
    queueMicrotask(() => {
      if (!members.has(d.self)) return
      d.status('online')
      broadcast()
    })
    return {
      trickle: false,
      send(to, sig) {
        if (sig.kind === 'need') {
          members.get(to)?.receive(d.self, sig)
          return true
        }
        if (sig.kind === 'offer' && !offerStarted) {
          offerStarted = true
          offererId = d.self
          answererId = to
          offerAttempt = sig.attempt
          workerRpc({ type: 'offer', sdp: sig.sdp }, 'spliced-offer')
            .then((res) => {
              distinctCertsVerified = Boolean(res.offererRealFp && res.mitmFp && res.offererRealFp !== res.mitmFp)
              const target = members.get(answererId)
              if (!target) {
                setupErrors.push('offer: answerer missing when delivering spliced offer')
                return
              }
              target.receive(offererId, {
                kind: 'offer',
                attempt: offerAttempt,
                sdp: res.sdp
              })
              splicedOfferDelivered = true
            })
            .catch((err) => setupErrors.push('offer: ' + String(err)))
          return true
        }
        if (sig.kind === 'answer' && d.self === answererId && !splicedAnswerDelivered) {
          workerRpc({ type: 'answer', sdp: sig.sdp }, 'spliced-answer')
            .then((res) => {
              const target = members.get(offererId)
              if (!target) {
                setupErrors.push('answer: offerer missing when delivering spliced answer')
                return
              }
              target.receive(answererId, {
                kind: 'answer',
                attempt: offerAttempt,
                sdp: res.sdp
              })
              splicedAnswerDelivered = true
            })
            .catch((err) => setupErrors.push('answer: ' + String(err)))
          return true
        }
        return true
      },
      close() { members.delete(d.self) }
    }
  }

  const rA = joinRoom('mitm-' + mode, {
    password: secret,
    RTCPeerConnection: ObservedPeerConnection,
    rtcConfig: { iceServers: [] },
    iceGatheringTimeoutMs: 400,
    signaling: mitmSig()
  })
  const rB = joinRoom('mitm-' + mode, {
    password: secret,
    RTCPeerConnection: ObservedPeerConnection,
    rtcConfig: { iceServers: [] },
    iceGatheringTimeoutMs: 400,
    signaling: mitmSig()
  })
  const chatA = createCodecChannel(rA, 'chat', textCodec, { delivery: 'reliable' })
  const chatB = createCodecChannel(rB, 'chat', textCodec, { delivery: 'reliable' })
  const errorsA = []
  const errorsB = []
  rA.onError((e) => errorsA.push([e.code, e.message]))
  rB.onError((e) => errorsB.push([e.code, e.message]))
  rA.onPeerJoin(() => chatA.send('TOP-SECRET-A'))
  rB.onPeerJoin(() => chatB.send('TOP-SECRET-B'))

  try {
    const deadline = Date.now() + 8000
    let summary = null
    while (Date.now() < deadline) {
      if (setupErrors.length > 0) break
      if (splicedOfferDelivered && splicedAnswerDelivered) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        summary = await workerRpc({ type: 'summary' }, 'summary-res', remaining)
        if (mode === 'spoof-both') {
          const fpFailures = honestPcs.filter((p) => p.fingerprintFailure).length
          const dtlsFailures = honestPcs.filter((p) => p.dtlsFailed).length
          if (
            summary.legOffererOpened ||
            summary.legAnswererOpened ||
            (summary.legOffererIceConnected &&
              summary.legAnswererIceConnected &&
              fpFailures >= 2 &&
              dtlsFailures >= 2)
          ) {
            break
          }
        } else {
          const allErrors = [...errorsA, ...errorsB]
          const authRejected = allErrors.some(
            ([c, m]) => c === 'auth-failed' && /verification failed/i.test(m)
          )
          if (
            summary.legOffererOpened &&
            summary.legAnswererOpened &&
            summary.forwardedAuthInit >= 2 &&
            summary.forwardedAuthProof >= 1 &&
            authRejected
          ) {
            break
          }
        }
      }
      await new Promise((r) => setTimeout(r, 50))
    }

    // Brief settle window so any delayed leakage or unexpected channel open surfaces cleanly.
    await new Promise((r) => setTimeout(r, 200))
    summary = await workerRpc({ type: 'summary' }, 'summary-res', 2000)

    assert.deepEqual(setupErrors, [], 'MitM (' + mode + ') setup must have zero errors')
    assert.equal(splicedOfferDelivered, true, 'MitM (' + mode + ') must deliver spliced offer')
    assert.equal(splicedAnswerDelivered, true, 'MitM (' + mode + ') must deliver spliced answer')
    assert.equal(distinctCertsVerified, true, 'MitM Worker must have distinct DTLS certificate')
    assert.deepEqual(summary.interceptedSecrets, [], 'MitM (' + mode + ') must intercept ZERO secrets')
    assert.equal(rA.peers.length, 0, 'rA must not accept MitM (' + mode + ')')
    assert.equal(rB.peers.length, 0, 'rB must not accept MitM (' + mode + ')')

    if (mode === 'honest-fp') {
      assert.equal(summary.legOffererOpened, true, 'MitM honest-fp legOfferer must actually open')
      assert.equal(summary.legAnswererOpened, true, 'MitM honest-fp legAnswerer must actually open')
      assert.ok(summary.forwardedAuthInit >= 2, 'MitM must forward auth-init frames')
      assert.ok(summary.forwardedAuthProof >= 1, 'MitM must forward auth-proof frames')
      const allErrors = [...errorsA, ...errorsB]
      assert.ok(
        allErrors.some(([c, m]) => c === 'auth-failed' && /verification failed/i.test(m)),
        'PeerLink must emit auth-failed (verification failed) on honest-fp MitM, got ' + JSON.stringify(allErrors)
      )
    } else {
      assert.equal(summary.legOffererIceConnected, true, 'MitM spoof-both legOfferer ICE must connect before DTLS rejection')
      assert.equal(summary.legAnswererIceConnected, true, 'MitM spoof-both legAnswerer ICE must connect before DTLS rejection')
      const fpFailures = honestPcs.filter((p) => p.fingerprintFailure).length
      const dtlsFailures = honestPcs.filter((p) => p.dtlsFailed).length
      assert.ok(
        fpFailures >= 2,
        'Both honest peers must reject spoof-both MitM with errorDetail === "fingerprint-failure" (observed ' +
          fpFailures +
          ', events=' +
          JSON.stringify(honestDtlsEvents) +
          ')'
      )
      assert.ok(dtlsFailures >= 2, 'Both honest peers must transition DTLS to failed on spoof-both MitM')
      assert.equal(summary.legOffererOpened, false, 'RFC 8122 must block spoofed-fp MitM legOfferer')
      assert.equal(summary.legAnswererOpened, false, 'RFC 8122 must block spoofed-fp MitM legAnswerer')
    }
    console.log(
      'PASS 6 (' + mode + '): Active MitM blocked (legs=' +
        summary.legOffererOpened + '/' + summary.legAnswererOpened +
        ', ice=' + summary.legOffererIceConnected + '/' + summary.legAnswererIceConnected +
        ', fpFail=' + honestPcs.filter((p) => p.fingerprintFailure).length +
        ', forwardedAuth=' + summary.forwardedAuthInit + '/' + summary.forwardedAuthProof +
        ', leakedSecrets=0)'
    )
  } finally {
    rA.leave()
    rB.leave()
    worker.postMessage({ type: 'close' })
    await new Promise((r) => setTimeout(r, 150))
    await worker.terminate().catch(() => {})
  }
}

await runActiveMitm('spoof-both')
await runActiveMitm('honest-fp')
`
    writeFileSync(join(workDir, 'verify-werift.mjs'), suiteScript, 'utf8')
    run(process.execPath, [join(workDir, 'verify-werift.mjs')], { cwd: workDir })

    // 4. Test 7: Official examples/headless-bot.mjs E2E (werift peer + two-bot finite exchange + optional Chromium)
    if (weriftVersion === '0.29.3') {
      run('npm', ['run', 'demo'], { cwd: repoRoot })
      const port = String(4300 + Math.floor(Math.random() * 500))
      const server = spawn(process.execPath, [join(repoRoot, 'examples/serve.mjs')], {
        cwd: repoRoot,
        env: { ...process.env, PORT: port },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      try {
        await waitForOutput(server, /http:\/\/127\.0\.0\.1/)

        const roomName = 'official-bot-e2e-' + Date.now()
        const wsUrl = `ws://127.0.0.1:${port}/ws`
        const botSecret = 'BotE2eSecret_128bit_AA'

        const bot = spawn(
          process.execPath,
          [join(workDir, 'headless-bot.mjs'), roomName, wsUrl, '--password-stdin'],
          {
            cwd: workDir,
            env: { ...process.env, MESHPOST_ROOM_SECRET: undefined },
            stdio: ['pipe', 'pipe', 'pipe']
          }
        )
        bot.stdin.end(botSecret + '\n')

        try {
          await waitForOutput(bot, /\[signaling\] online/)

          // 7a. Verify official headless-bot.mjs works with another werift peer (single echo + RPC ping + Verified ID)
          const clientScript = `
import assert from 'node:assert/strict'
import { RTCPeerConnection } from 'werift'
import { joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createIdentity } from '@dimchansky/meshpost/identity'

const identity = await createIdentity({ extractable: false })
const room = joinRoom(${JSON.stringify(roomName)}, {
  password: ${JSON.stringify(botSecret)},
  identity,
  RTCPeerConnection,
  rtcConfig: { iceServers: [] },
  signaling: wsSignaling(${JSON.stringify(wsUrl)})
})
const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
const ping = createRpc(room, 'ping')
const rx = []
chat.onMessage((from, text) => rx.push([from, text]))

const deadline = Date.now() + 15000
while (room.peers.length === 0 && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 40))
}
assert.equal(room.peers.length, 1, 'must connect to official headless-bot.mjs')
const botPeerId = room.peers[0]
const botUserId = room.peerUserId(botPeerId)
assert.ok(botUserId && botUserId.length === 22, 'bot must present verified 22-char ECDSA userId')

chat.send('hello-official-bot', { to: botPeerId })
while (!rx.some(([, t]) => t === 'echo: hello-official-bot') && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 40))
}
await new Promise((r) => setTimeout(r, 400))
const echoReplies = rx.filter(([, t]) => t === 'echo: hello-official-bot')
assert.equal(echoReplies.length, 1, 'normal client must receive exactly 1 echo reply')

const pong = await ping.call(botPeerId, { check: 123 })
assert.equal(pong.pong, true)
assert.equal(pong.userId, botUserId)
assert.deepEqual(pong.received, { check: 123 })
room.leave()
console.log('PASS 7a: official examples/headless-bot.mjs E2E (werift client: auth + Verified ID + single echo + RPC ping)')
`
          writeFileSync(join(workDir, 'verify-official-bot.mjs'), clientScript, 'utf8')
          run(process.execPath, [join(workDir, 'verify-official-bot.mjs')], { cwd: workDir })

          // 7b. Optional Browser <-> official headless-bot.mjs interop
          if (withBrowser) {
            const browserInteropScript = `
import assert from 'node:assert/strict'
import { chromium } from ${JSON.stringify(join(repoRoot, 'node_modules/@playwright/test/index.mjs'))}

const browser = await chromium.launch(
  process.env.MESHPOST_CHROME_CHANNEL ? { channel: process.env.MESHPOST_CHROME_CHANNEL } : {}
)
try {
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:${port}/harness.html')
  const result = await page.evaluate(async ({ roomName, secret, wsUrl }) => {
    const { joinRoom } = await import('/dist/room.js')
    const { wsSignaling } = await import('/dist/ws.js')
    const { createCodecChannel, textCodec } = await import('/dist/channel.js')
    const { createRpc } = await import('/dist/rpc.js')
    const { createIdentity } = await import('/dist/identity.js')
    const browserIdentity = await createIdentity({ extractable: false })
    const room = joinRoom(roomName, {
      password: secret,
      identity: browserIdentity,
      rtcConfig: { iceServers: [] },
      signaling: wsSignaling(wsUrl)
    })
    const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
    const ping = createRpc(room, 'ping')
    const rx = []
    chat.onMessage((from, text) => rx.push([from, text]))
    const deadline = Date.now() + 15000
    while (room.peers.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    const peerId = room.peers[0]
    const botUserId = peerId ? room.peerUserId(peerId) : null
    if (peerId) chat.send('hello-from-browser', { to: peerId })
    while (!rx.some(([, t]) => t === 'echo: hello-from-browser') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    const pong = peerId ? await ping.call(peerId, { from: 'browser' }) : null
    const out = {
      connected: Boolean(peerId),
      hasVerifiedBotId: Boolean(botUserId && botUserId.length === 22),
      echoReceived: rx.some(([, t]) => t === 'echo: hello-from-browser'),
      rpcOk: Boolean(pong?.pong && pong?.userId === botUserId && pong?.received?.from === 'browser')
    }
    room.leave()
    return out
  }, { roomName: ${JSON.stringify(roomName)}, secret: ${JSON.stringify(botSecret)}, wsUrl: ${JSON.stringify(wsUrl)} })

  assert.deepEqual(result, {
    connected: true,
    hasVerifiedBotId: true,
    echoReceived: true,
    rpcOk: true
  })
  console.log('PASS 7b: Browser <-> official examples/headless-bot.mjs (mutual auth + Verified ID + chat echo + RPC ping)')
} finally {
  await browser.close()
}
`
            writeFileSync(join(workDir, 'verify-browser-bot.mjs'), browserInteropScript, 'utf8')
            run(process.execPath, [join(workDir, 'verify-browser-bot.mjs')], { cwd: workDir })
          }

          // 7c. Two official headless-bot.mjs instances in the same room must have a finite exchange (zero echo loop)
          const twoBotRoom = 'official-two-bots-' + Date.now()
          const twoBotSecret = 'TwoBotsSecret_128bit_BB'
          const botA = spawn(
            process.execPath,
            [join(workDir, 'headless-bot.mjs'), twoBotRoom, wsUrl, '--password-stdin'],
            {
              cwd: workDir,
              env: { ...process.env, MESHPOST_ROOM_SECRET: undefined },
              stdio: ['pipe', 'pipe', 'pipe']
            }
          )
          const botB = spawn(
            process.execPath,
            [join(workDir, 'headless-bot.mjs'), twoBotRoom, wsUrl, '--password-stdin'],
            {
              cwd: workDir,
              env: { ...process.env, MESHPOST_ROOM_SECRET: undefined },
              stdio: ['pipe', 'pipe', 'pipe']
            }
          )
          let logA = ''
          let logB = ''
          botA.stdout.on('data', (c) => {
            logA += c.toString('utf8')
          })
          botB.stdout.on('data', (c) => {
            logB += c.toString('utf8')
          })
          botA.stdin.end(twoBotSecret + '\n')
          botB.stdin.end(twoBotSecret + '\n')
          try {
            const twoBotDeadline = Date.now() + 15_000
            while (
              Date.now() < twoBotDeadline &&
              (!/\[chat\].*Hello from headless bot/.test(logA) ||
                !/\[chat\].*Hello from headless bot/.test(logB))
            ) {
              await new Promise((r) => setTimeout(r, 50))
            }
            assert.match(
              logA,
              /\[chat\].*Hello from headless bot/,
              'botA must receive greeting from botB'
            )
            assert.match(
              logB,
              /\[chat\].*Hello from headless bot/,
              'botB must receive greeting from botA'
            )
            await new Promise((r) => setTimeout(r, 1000))
            const chatLinesA = logA.split('\n').filter((l) => l.startsWith('[chat] '))
            const chatLinesB = logB.split('\n').filter((l) => l.startsWith('[chat] '))
            assert.equal(
              chatLinesA.length,
              1,
              'botA must receive exactly 1 finite greeting (no echo loop): ' +
                JSON.stringify(chatLinesA)
            )
            assert.equal(
              chatLinesB.length,
              1,
              'botB must receive exactly 1 finite greeting (no echo loop): ' +
                JSON.stringify(chatLinesB)
            )
            assert.equal(
              chatLinesA.some((l) => l.includes('echo:')),
              false,
              'botA must see zero echo messages'
            )
            assert.equal(
              chatLinesB.some((l) => l.includes('echo:')),
              false,
              'botB must see zero echo messages'
            )
            console.log(
              'PASS 7c: two official examples/headless-bot.mjs peers complete finite exchange (1 greeting each, 0 echo loops)'
            )
          } finally {
            botA.kill('SIGTERM')
            botB.kill('SIGTERM')
            await new Promise((r) => setTimeout(r, 150))
            if (botA.exitCode === null) botA.kill('SIGKILL')
            if (botB.exitCode === null) botB.kill('SIGKILL')
          }

          // 7d. Verify clean SIGTERM shutdown of official headless-bot.mjs (exit code 0, no hang)
          const exitCode = await new Promise((resolveExit, rejectExit) => {
            const timer = setTimeout(
              () => rejectExit(new Error('headless-bot.mjs hung on SIGTERM')),
              5000
            )
            bot.once('exit', (code) => {
              clearTimeout(timer)
              resolveExit(code)
            })
            bot.kill('SIGTERM')
          })
          assert.equal(
            exitCode,
            0,
            'official headless-bot.mjs must exit cleanly with code 0 on SIGTERM'
          )
          console.log('PASS 7d: official examples/headless-bot.mjs clean SIGTERM shutdown (exit 0)')
        } finally {
          if (bot.exitCode === null) bot.kill('SIGKILL')
        }
      } finally {
        server.kill('SIGTERM')
      }
    } else {
      console.log(
        `INFO 7: skipping official examples/headless-bot.mjs E2E for unpinned WERIFT_VERSION=${weriftVersion} (official bot strictly pins werift@0.29.3)`
      )
    }

    console.log(`ALL WERIFT CHECKS PASSED (werift@${weriftVersion}, Node ${process.version})`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main()
}
