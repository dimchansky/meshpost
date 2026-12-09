// LinkHandshake through its interface: two handshakes wired back-to-back over an in-memory
// "reliable channel", with real WebCrypto, plus an adversary that injects or reorders frames.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createLinkHandshake } from '../../dist/link-handshake.js'
import { createRoomCrypto } from '../../dist/crypto.js'
import { createIdentity } from '../../dist/identity.js'

const A = '11111111-0000-4000-8000-000000000001'
const B = '22222222-0000-4000-8000-000000000002'
// Same shape as extractUniqueDtlsFingerprint() output: '<algo> <HEX>'.
const sdpWith = (fp) => `v=0\r\na=fingerprint:${fp}\r\n`
/** The handshake pinned `fps`: renegotiation with them passes, with anything else fails. */
const assertPinned = (hs, fps) => {
  assert.equal(hs.checkRenegotiation('local-sdp', sdpWith(fps.localFp)), null)
  assert.equal(hs.checkRenegotiation('remote-sdp', sdpWith(fps.remoteFp)), null)
  assert.notEqual(hs.checkRenegotiation('local-sdp', 'v=0\r\n'), null)
}
/** Nothing was pinned: renegotiation is not guarded at all. */
const assertNotPinned = (hs) => assert.equal(hs.checkRenegotiation('local-sdp', 'v=0\r\n'), null)
const FP_A = 'sha-256 AA:' + '01:'.repeat(30) + '01'
const FP_B = 'sha-256 BB:' + '02:'.repeat(30) + '02'

// PBKDF2 (100k iterations) and ECDSA run on real WebCrypto: give async steps real time.
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms))

// One key derivation per secret for the whole file (derived up front, before any timing).
const keys = new Map()
await Promise.all(['correct horse battery staple', 'one', 'two'].map((p) => authKey(p)))
function authKey(password = 'correct horse battery staple') {
  if (!keys.has(password))
    keys.set(password, createRoomCrypto(password, 'app', 'room').derivePeerAuthKey())
  return keys.get(password)
}

/**
 * One side of a link. `wire` collects frames sent by this side; `deliver` hands them to `peer`.
 * Fingerprints are read from `fps` so tests can simulate a DTLS change.
 */
function makeSide(self, peerId, opts = {}) {
  const side = {
    self,
    sent: [],
    fails: [],
    completed: [],
    tags: [],
    fps: { localFp: self === A ? FP_A : FP_B, remoteFp: self === A ? FP_B : FP_A },
    channelOpen: true
  }
  side.hs = createLinkHandshake({
    appId: 'app',
    roomName: 'room',
    self,
    peerId,
    peerAuthKeyPromise: opts.key,
    identity: opts.identity,
    localReclaimCommitPromise: Promise.resolve(opts.rc ?? null),
    getPendingReclaim: async () => opts.pendingReclaim ?? null,
    getLocalStreamTags: () => opts.tags,
    readFingerprints: () => (side.fps ? { ...side.fps } : null),
    send(frame) {
      if (!side.channelOpen) return false
      side.sent.push(frame)
      if (side.throwOnSend?.(frame)) throw new Error('send failed')
      const peer = side.peer
      if (peer) queueMicrotask(() => peer.hs.receive(frame))
      return true
    },
    onRemoteStreamTags: (entries) => side.tags.push(...entries),
    onComplete: (result) => side.completed.push(result),
    onFail: (message) => side.fails.push(message ?? '(drop)'),
    ...(opts.crypto ? { crypto: opts.crypto } : {})
  })
  return side
}

function pair(optsA = {}, optsB = {}) {
  const a = makeSide(A, B, optsA)
  const b = makeSide(B, A, optsB)
  a.peer = b
  b.peer = a
  return { a, b }
}

const prefixes = (side) => side.sent.map((f) => f.slice(0, f.indexOf(':') + 1))

describe('LinkHandshake: happy paths', () => {
  it('password room: auth-init → auth-proof → hello on both sides, then completes once', async () => {
    const key = authKey()
    const { a, b } = pair({ key, rc: 'A'.repeat(43) }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    for (const side of [a, b]) {
      assert.deepEqual(side.fails, [])
      assert.equal(side.completed.length, 1)
      assert.equal(side.hs.authenticated, true)
      assert.deepEqual(prefixes(side), [
        'meshpost/2/auth-init:',
        'meshpost/2/auth-proof:',
        'meshpost/1/hello:'
      ])
    }
    assert.equal(b.completed[0].reclaimCommit, 'A'.repeat(43))
    assertPinned(a.hs, a.fps)
  })

  it('open room: only hello, no pinning without identity', async () => {
    const { a, b } = pair({ tags: { s1: 'voice' } }, {})
    assert.equal(a.hs.authenticated, true)
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.deepEqual(prefixes(a), ['meshpost/1/hello:'])
    assert.equal(a.completed.length + b.completed.length, 2)
    assert.deepEqual(b.tags, [['s1', 'voice']])
    assertNotPinned(a.hs)
  })

  it('verifies identity proofs bound to the DTLS fingerprints', async () => {
    const identity = await createIdentity()
    const { a, b } = pair({ identity }, {})
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.equal(b.completed[0].userId, identity.userId)
    assert.equal(a.completed[0].userId, null)
  })

  it('reports a matching reclaim proof', async () => {
    const secret = 'AAAAAAAAAAAAAAAAAAAAAA'
    const oldId = '33333333-0000-4000-8000-000000000003'
    const { a, b } = pair({ pendingReclaim: { id: oldId, secret } }, {})
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.equal(b.completed[0].reclaimMatch.id, oldId)
    assert.equal(typeof b.completed[0].reclaimMatch.commit, 'string')
  })
})

describe('LinkHandshake: adversarial', () => {
  it('rejects a peer with a different room secret', async () => {
    const { a, b } = pair({ key: authKey('one') }, { key: authKey('two') })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.ok(a.fails.includes('Peer room-secret verification failed'))
    assert.equal(a.completed.length, 0)
    assert.equal(a.hs.authenticated, false)
    // Nothing beyond the auth exchange ever left the rejecting side.
    assert.ok(!prefixes(a).includes('meshpost/1/hello:'))
  })

  it('rejects hello before auth, out-of-order proof, oversize, malformed and reflected frames', async () => {
    const key = authKey()
    const cases = [
      ['meshpost/1/hello:{"v":1}', 'Peer attempted handshake without room-secret authentication'],
      ['meshpost/2/auth-proof:{"v":2,"mac":"x"}', 'Unexpected or invalid peer auth proof'],
      ['meshpost/2/auth-init:' + 'x'.repeat(300), 'Unexpected or invalid peer auth challenge'],
      ['meshpost/2/auth-init:{"v":2,"n":"short"}', 'Invalid peer auth challenge']
    ]
    for (const [frame, message] of cases) {
      const side = makeSide(A, B, { key })
      side.hs.channelsOpened()
      assert.equal(side.hs.receive(frame), true)
      await settle()
      assert.deepEqual(side.fails, [message], frame.slice(0, 30))
    }
    // Reflection: our own nonce echoed back.
    const side = makeSide(A, B, { key })
    side.hs.channelsOpened()
    side.hs.receive(side.sent[0])
    assert.deepEqual(side.fails, ['Invalid peer auth challenge'])
  })

  it('fails when DTLS fingerprints change after pinning', async () => {
    const key = authKey()
    const { a, b } = pair({ key }, { key })
    a.hs.channelsOpened()
    a.fps = { ...a.fps, remoteFp: 'sha-256 CC:' + '03:'.repeat(30) + '03' }
    b.hs.channelsOpened()
    await settle()
    assert.equal(a.completed.length, 0)
    assert.equal(a.fails.length, 1)
    // A's pin was taken when its channels opened, so B's auth-init no longer matches it.
    assert.deepEqual(a.fails, ['Invalid peer auth challenge'])
  })

  it('a duplicate hello after completion drops the link (plain drop)', async () => {
    const { a, b } = pair({}, {})
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    const hello = b.sent.find((f) => f.startsWith('meshpost/1/hello:'))
    a.hs.receive(hello)
    assert.deepEqual(a.fails, ['(drop)'])
  })

  it('auth frames after completion still fail the link', async () => {
    const key = authKey()
    const { a, b } = pair({ key }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.equal(a.completed.length, 1)
    a.hs.receive(b.sent[0])
    assert.deepEqual(a.fails, ['Unexpected or invalid peer auth challenge'])
  })

  async function gatedVerifyCrypto() {
    let release
    const gate = new Promise((r) => (release = r))
    const cryptoMod = await import('../../dist/crypto.js')
    const identityMod = await import('../../dist/identity.js')
    const reclaimMod = await import('../../dist/room-reclaim.js')
    return {
      release: () => release(),
      crypto: {
        signPeerAuthMac: cryptoMod.signPeerAuthMac,
        verifyPeerAuthMac: async (...args) => {
          await gate
          return cryptoMod.verifyPeerAuthMac(...args)
        },
        signIdentityProof: identityMod.signIdentityProof,
        verifyIdentityProof: identityMod.verifyIdentityProof,
        computeReclaimCommit: reclaimMod.computeReclaimCommit,
        randomNonce: () => crypto.getRandomValues(new Uint8Array(16))
      }
    }
  }

  it('holds a hello that races ahead of its auth-proof verification, then completes', async () => {
    const key = authKey()
    const gated = await gatedVerifyCrypto()
    const { a, b } = pair({ key, crypto: gated.crypto }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    // B finished and sent hello; A is still verifying B's proof: it sent no hello, is not
    // authenticated, and holds B's hello.
    assert.ok(prefixes(b).includes('meshpost/1/hello:'))
    assert.ok(!prefixes(a).includes('meshpost/1/hello:'))
    assert.equal(a.hs.authenticated, false)
    gated.release()
    await settle()
    assert.deepEqual(a.fails, [])
    assert.equal(a.completed.length, 1)
  })

  it('refuses a second hello while one is held', async () => {
    const key = authKey()
    const gated = await gatedVerifyCrypto()
    const { a, b } = pair({ key, crypto: gated.crypto }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    a.hs.receive(b.sent.find((f) => f.startsWith('meshpost/1/hello:')))
    assert.deepEqual(a.fails, ['Peer attempted handshake without room-secret authentication'])
    gated.release()
    await settle()
    assert.equal(a.completed.length, 0)
  })

  it('re-checks the pinned fingerprints right before completing', async () => {
    const key = authKey()
    let release
    const gate = new Promise((r) => (release = r))
    const reclaimMod = await import('../../dist/room-reclaim.js')
    const base = (await gatedVerifyCrypto()).crypto
    // A's verification of B's hello (reclaim commitment) stalls; meanwhile the DTLS binding changes.
    const slowHello = {
      ...base,
      verifyPeerAuthMac: (await import('../../dist/crypto.js')).verifyPeerAuthMac,
      computeReclaimCommit: async (...args) => {
        await gate
        return reclaimMod.computeReclaimCommit(...args)
      }
    }
    const oldId = '33333333-0000-4000-8000-000000000003'
    const { a, b } = pair(
      { key, crypto: slowHello },
      { key, pendingReclaim: { id: oldId, secret: 'AAAAAAAAAAAAAAAAAAAAAA' } }
    )
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.ok(prefixes(a).includes('meshpost/1/hello:'))
    assert.equal(a.completed.length, 0)
    a.fps = { ...a.fps, remoteFp: 'sha-256 CC:' + '03:'.repeat(30) + '03' }
    release()
    await settle()
    assert.deepEqual(a.fails, ['DTLS fingerprint binding changed before ready'])
    assert.equal(a.completed.length, 0)
  })

  it('fails when fingerprints change while the peer proof is being verified', async () => {
    const key = authKey()
    const gated = await gatedVerifyCrypto()
    const { a, b } = pair({ key, crypto: gated.crypto }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    a.fps = { ...a.fps, remoteFp: 'sha-256 CC:' + '03:'.repeat(30) + '03' }
    gated.release()
    await settle()
    assert.deepEqual(a.fails, ['Peer room-secret verification failed'])
    assert.equal(a.hs.authenticated, false)
  })

  it('rejects a duplicate auth-proof and auth frames in open rooms', async () => {
    const key = authKey()
    const gated = await gatedVerifyCrypto()
    const { a, b } = pair({ key, crypto: gated.crypto }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    a.hs.receive(b.sent.find((f) => f.startsWith('meshpost/2/auth-proof:')))
    assert.deepEqual(a.fails, ['Unexpected or invalid peer auth proof'])
    const open = makeSide(A, B, {})
    open.hs.receive('meshpost/2/auth-proof:{"v":2}')
    assert.deepEqual(open.fails, ['Unexpected or invalid peer auth proof'])
  })

  it('reports each malformed hello with its own message', async () => {
    const cases = [
      ['meshpost/1/hello:nope', 'Invalid peer handshake frame'],
      ['meshpost/1/hello:{"v":1,"rc":"short"}', 'Invalid peer handshake commitment'],
      ['meshpost/1/hello:{"v":1,"st":{"s":"bad tag!"}}', 'Invalid peer stream metadata'],
      ['meshpost/1/hello:{"v":1,"id":[]}', 'Invalid peer identity proof'],
      ['meshpost/1/hello:' + 'x'.repeat(5000), 'Peer handshake frame exceeded size limit']
    ]
    for (const [frame, message] of cases) {
      const side = makeSide(A, B, {})
      side.hs.receive(frame)
      assert.deepEqual(side.fails, [message], message)
    }
  })

  it('maps a throwing hello send to auth-failed in password rooms and a plain drop in open rooms', async () => {
    for (const [opts, expected] of [
      [{ key: authKey() }, 'Peer handshake failed'],
      [{}, '(drop)']
    ]) {
      const { a, b } = pair(opts, opts)
      a.throwOnSend = (frame) => frame.startsWith('meshpost/1/hello:')
      a.hs.channelsOpened()
      b.hs.channelsOpened()
      await settle()
      assert.deepEqual(a.fails, [expected])
    }
  })

  it('maps a throwing auth-proof send to auth-failed', async () => {
    const key = authKey()
    const { a, b } = pair({ key }, { key })
    a.throwOnSend = (frame) => frame.startsWith('meshpost/2/auth-proof:')
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.deepEqual(a.fails, ['Peer authentication proof failed'])
  })

  it('fires no callbacks after close() while verification is in flight', async () => {
    const key = authKey()
    const gated = await gatedVerifyCrypto()
    const { a, b } = pair({ key, crypto: gated.crypto }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    const sentBefore = a.sent.length
    a.hs.close()
    gated.release()
    await settle()
    assert.deepEqual(a.fails, [])
    assert.deepEqual(a.completed, [])
    assert.equal(a.sent.length, sentBefore)
  })

  it('treats a closed channel as a plain drop and stops after close()', async () => {
    const key = authKey()
    const side = makeSide(A, B, { key })
    side.channelOpen = false
    side.hs.channelsOpened()
    assert.deepEqual(side.fails, ['(drop)'])
    const other = makeSide(A, B, { key })
    other.hs.close()
    other.hs.channelsOpened()
    assert.deepEqual(other.sent, [])
    assert.deepEqual(other.fails, [])
  })

  it('ignores frames that are not handshake frames', () => {
    const side = makeSide(A, B, {})
    assert.equal(side.hs.receive('meshpost/1/rtc:{}'), false)
    assert.equal(side.hs.receive('meshpost/1/leave'), false)
  })

  it('guards every renegotiation step against a changed DTLS binding', async () => {
    const key = authKey()
    const { a, b } = pair({ key }, { key })
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assert.equal(a.completed.length, 1)
    const other = 'sha-256 CC:' + '03:'.repeat(30) + '03'
    // Unchanged binding passes on every step.
    assert.equal(a.hs.checkRenegotiation('local-sdp', sdpWith(FP_A)), null)
    assert.equal(a.hs.checkRenegotiation('remote-sdp', sdpWith(FP_B)), null)
    assert.equal(a.hs.checkRenegotiation('applied'), null)
    // Each direction fails with its own message.
    assert.equal(
      a.hs.checkRenegotiation('local-sdp', sdpWith(other)),
      'Local DTLS fingerprint changed during renegotiation'
    )
    assert.equal(
      a.hs.checkRenegotiation('remote-sdp', sdpWith(other)),
      'Remote DTLS fingerprint changed during renegotiation'
    )
    assert.equal(
      a.hs.checkRenegotiation('local-sdp', 'v=0\r\n'),
      'Local DTLS fingerprint changed during renegotiation',
      'an SDP without a unique fingerprint never matches'
    )
    const pinnedFps = a.fps
    a.fps = { ...pinnedFps, remoteFp: other }
    assert.equal(
      a.hs.checkRenegotiation('applied'),
      'DTLS fingerprint binding changed after media answer'
    )
    a.fps = { ...pinnedFps, localFp: other }
    assert.equal(
      a.hs.checkRenegotiation('applied'),
      'DTLS fingerprint binding changed after media answer'
    )
  })

  it('does not guard renegotiation when nothing was pinned (open room without identity)', async () => {
    const { a, b } = pair({}, {})
    a.hs.channelsOpened()
    b.hs.channelsOpened()
    await settle()
    assertNotPinned(a.hs)
    assert.equal(a.hs.checkRenegotiation('local-sdp', 'v=0\r\n'), null)
    assert.equal(a.hs.checkRenegotiation('remote-sdp', 'v=0\r\n'), null)
    assert.equal(a.hs.checkRenegotiation('applied'), null)
  })
})
