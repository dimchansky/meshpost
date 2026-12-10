// Protocol helpers (channel / codec channel / RPC / PeerState / blob / ListenOptions) exercised over
// REAL password-protected Rooms (dist/room.js joinRoom) on the spec-faithful fake WebRTC hub, plus
// hardening checks for fetchTurnCredentials, the identity store, BIP-340 and package exports.
// Node counterparts of the browser checks in tests/lib/room.spec.mjs (chat, ListenOptions, blob, RPC,
// PeerState, TURN, identity store, BIP-340, subpath exports).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { joinRoom } from '../../dist/room.js'
import {
  createChannel,
  createCodecChannel,
  jsonCodec,
  textCodec,
  binaryCodec
} from '../../dist/channel.js'
import { createRpc, RpcError } from '../../dist/rpc.js'
import { createPeerState } from '../../dist/state.js'
import { createBlobChannel } from '../../dist/blob.js'
import { fetchTurnCredentials } from '../../dist/turn.js'
import { createIdentityStore, exportIdentity, createIdentity } from '../../dist/identity.js'
import { schnorrPublicKey, schnorrSign, verifySchnorr } from '../../dist/bip340.js'
import { createFakeWebRtcHub, createMemoryBus, waitFor } from './helpers/fake-webrtc.mjs'

const PASSWORD = 'correct horse battery staple'
const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let roomSeq = 0

/**
 * Join `n` password-protected rooms on one fake hub + memory bus and wait for the full mesh.
 * `setup(room, index)` runs synchronously right after joinRoom (before any link is ready), so
 * protocol helpers created there observe hydration on join.
 */
async function createMesh({ n = 2, hubOpts = {}, setup, password = PASSWORD } = {}) {
  const hub = createFakeWebRtcHub(hubOpts)
  const bus = createMemoryBus()
  const roomName = `protocols-room-${++roomSeq}`
  const rooms = []
  const discoveries = new Map()
  const channelsByRoom = new Map()
  const extras = []

  const join = (index = rooms.length) => {
    const dcs = []
    class TrackedPc extends hub.FakeRTCPeerConnection {
      createDataChannel(...args) {
        const dc = super.createDataChannel(...args)
        dcs.push(dc)
        return dc
      }
    }
    let discovery
    const room = joinRoom(roomName, {
      password,
      RTCPeerConnection: TrackedPc,
      signaling: (d) => {
        discovery = d
        return bus.signaling()(d)
      }
    })
    discoveries.set(room, discovery)
    channelsByRoom.set(room, dcs)
    extras.push(setup?.(room, index))
    return room
  }

  for (let i = 0; i < n; i++) rooms.push(join(i))
  const close = () => {
    for (const r of rooms) r.leave()
  }
  try {
    await waitFor(() => rooms.every((r) => r.peers.length === n - 1), 5000)
  } catch (error) {
    close()
    throw error
  }
  return { hub, bus, rooms, discoveries, channelsByRoom, extras, join, close }
}

/** Temporarily capture reportAsyncError() output (Node has no global reportError). */
async function withReportedErrors(fn) {
  const prev = globalThis.reportError
  const reported = []
  globalThis.reportError = (e) => reported.push(e)
  try {
    return await fn(reported)
  } finally {
    if (prev === undefined) delete globalThis.reportError
    else globalThis.reportError = prev
  }
}

const u32be = (n) => {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n >>> 0)
  return b
}
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
const pattern = (size, seed = 7) => {
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed) & 0xff
  return out
}
const blobStart = (id, total, payload = new Uint8Array(0)) =>
  concat(new Uint8Array([0x01]), u32be(id), u32be(total), payload)
const blobData = (id, payload) => concat(new Uint8Array([0x02]), u32be(id), payload)
const stateSet = (seq, value) => concat(new Uint8Array([0x01]), u32be(seq), enc.encode(value))
const stateClear = (seq) => concat(new Uint8Array([0x02]), u32be(seq))

// ---------------------------------------------------------------------------------------------
// 1. Protocols over a real password Room
// ---------------------------------------------------------------------------------------------
describe('protocols over a real password Room', () => {
  it('chat: createChannel + createCodecChannel deliver both ways in both delivery modes', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    try {
      const rxA = []
      const rxB = []
      const rawA = createChannel(a, 'chat', { delivery: 'reliable' })
      const rawB = createChannel(b, 'chat', { delivery: 'reliable' })
      rawA.onPacket((from, bytes) => rxA.push([from, dec.decode(bytes)]))
      rawB.onPacket((from, bytes) => rxB.push([from, dec.decode(bytes)]))

      const textA = createCodecChannel(a, 'chat-u', textCodec)
      const textB = createCodecChannel(b, 'chat-u', textCodec)
      assert.equal(textA.delivery, 'unreliable')
      const uA = []
      const uB = []
      textA.onMessage((from, v) => uA.push([from, v]))
      textB.onMessage((from, v) => uB.push([from, v]))

      assert.deepEqual([...rawA.send(enc.encode('hi b'))], [[b.id, 'accepted']])
      assert.deepEqual([...rawB.send(enc.encode('hi a'), { to: a.id })], [[a.id, 'accepted']])
      assert.deepEqual([...textA.send('fast to b')], [[b.id, 'accepted']])
      assert.deepEqual([...textB.send('fast to a')], [[a.id, 'accepted']])
      // Unicode survives the length-prefixed framing.
      rawA.send(enc.encode('Привет 👋'))

      await waitFor(
        () => rxB.length === 2 && rxA.length === 1 && uA.length === 1 && uB.length === 1
      )
      assert.deepEqual(rxB, [
        [a.id, 'hi b'],
        [a.id, 'Привет 👋']
      ])
      assert.deepEqual(rxA, [[b.id, 'hi a']])
      assert.deepEqual(uB, [[a.id, 'fast to b']])
      assert.deepEqual(uA, [[b.id, 'fast to a']])

      // jsonCodec(validate): malformed / schema-failing frames are dropped and do not consume once.
      const isItem = (v) => Boolean(v) && typeof v === 'object' && typeof v.n === 'number'
      const typedB = createCodecChannel(b, 'items', jsonCodec(isItem), { delivery: 'reliable' })
      const once = []
      typedB.onMessage((_f, v) => once.push(v.n), { once: true })
      const rawItems = createChannel(a, 'items', { delivery: 'reliable' })
      rawItems.send(new Uint8Array([0x7b, 0x7b]))
      rawItems.send(enc.encode(JSON.stringify({ n: 'wrong' })))
      rawItems.send(new Uint8Array([0xff, 0xfe]))
      const typedA = createCodecChannel(a, 'items', jsonCodec(isItem), { delivery: 'reliable' })
      assert.throws(() => typedA.send(undefined), TypeError)
      typedA.send({ n: 101 })
      typedA.send({ n: 202 })
      await waitFor(() => once.length === 1)
      await sleep(30)
      assert.deepEqual(once, [101])
    } finally {
      mesh.close()
    }
  })

  it('PeerState: initial hydration on join, live updates, clear, and leave reasons', async () => {
    const mesh = await createMesh({
      setup: (room, i) =>
        createPeerState(room, 'presence', i === 0 ? { initial: { name: 'alice' } } : {})
    })
    const [a, b] = mesh.rooms
    const [sA, sB] = mesh.extras
    try {
      await waitFor(() => sB.get(a.id)?.name === 'alice')
      assert.equal(sA.get(b.id), undefined)
      const eventsA = []
      const eventsB = []
      sA.onChange((id, next, prev, reason) => eventsA.push([id, next, prev, reason]))
      sB.onChange((id, next, prev, reason) => eventsB.push([id, next, prev, reason]))

      assert.deepEqual([...sB.set({ name: 'bob' })], [[a.id, 'accepted']])
      assert.deepEqual([...sA.set({ name: 'alice2' })], [[b.id, 'accepted']])
      await waitFor(() => eventsA.length === 1 && eventsB.length === 1)
      assert.deepEqual(eventsA, [[b.id, { name: 'bob' }, undefined, 'set']])
      assert.deepEqual(eventsB, [[a.id, { name: 'alice2' }, { name: 'alice' }, 'set']])
      assert.deepEqual([...sB.getAll()], [[a.id, { name: 'alice2' }]])
      assert.deepEqual(sA.getSelf(), { name: 'alice2' })

      sA.clear()
      await waitFor(() => eventsB.length === 2)
      assert.deepEqual(eventsB[1], [a.id, undefined, { name: 'alice2' }, 'clear'])
      assert.equal(sB.get(a.id), undefined)

      b.leave()
      await waitFor(() => eventsA.length === 2)
      assert.deepEqual(eventsA[1], [b.id, undefined, { name: 'bob' }, 'leave'])
      assert.throws(() => sB.set({ name: 'x' }), /closed/)
    } finally {
      mesh.close()
    }
  })

  it('RPC: request/response with peer binding, unhandled, and remote-error', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    try {
      const rpcA = createRpc(a, 'math')
      const rpcB = createRpc(b, 'math')
      assert.equal(rpcA.name, 'math')
      await assert.rejects(
        rpcA.call(b.id, { a: 1 }),
        (e) => e instanceof RpcError && e.code === 'unhandled'
      )
      rpcB.handle(async (from, req) => {
        if (req.fail) throw new Error('bad\ninput')
        return { sum: req.a + req.b, from }
      })
      assert.throws(() => rpcB.handle(() => 0), /already registered/)
      assert.deepEqual(await rpcA.call(b.id, { a: 2, b: 3 }), { sum: 5, from: a.id })
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => rpcA.call(b.id, { a: i, b: i }))
      )
      assert.deepEqual(
        results.map((r) => r.sum),
        Array.from({ length: 10 }, (_, i) => 2 * i)
      )
      await assert.rejects(
        rpcA.call(b.id, { fail: true }),
        (e) =>
          e instanceof RpcError &&
          e.code === 'remote-error' &&
          e.message === 'bad input' &&
          e.peerId === b.id
      )
      await assert.rejects(
        rpcA.call('00000000-0000-4000-8000-000000000000', {}),
        (e) => e instanceof RpcError && e.code === 'unavailable'
      )
      rpcA.close()
      await assert.rejects(rpcA.call(b.id, {}), (e) => e.code === 'closed')
    } finally {
      mesh.close()
    }
  })

  it('blob: 0-byte and 512 KiB transfers paced by onDrain under real bufferedAmount backpressure', async () => {
    const mesh = await createMesh({ hubOpts: { drainDelayMs: 4 } })
    const [a, b] = mesh.rooms
    try {
      const blobA = createBlobChannel(a, 'files')
      const blobB = createBlobChannel(b, 'files', { maxReceiveBytes: 1024 * 1024 })
      const got = []
      const progressRx = []
      blobB.onBlob((from, bytes) => got.push([from, bytes]))
      blobB.onProgress((_from, p) => progressRx.push(p.receivedBytes))
      const drains = []
      a.onDrain((id, mode) => drains.push([id, mode]))

      // Track the maximum bufferedAmount ever reached on any of A's data channels.
      let maxBuffered = 0
      for (const dc of mesh.channelsByRoom.get(a)) {
        const send = dc.send.bind(dc)
        dc.send = (data) => {
          send(data)
          maxBuffered = Math.max(maxBuffered, dc.bufferedAmount)
        }
      }

      assert.deepEqual([...(await blobA.send(new Uint8Array(0)))], [[b.id, 'sent']])
      await waitFor(() => got.length === 1)
      assert.equal(got[0][1].byteLength, 0)

      const payload = pattern(512 * 1024)
      const progressTx = []
      const res = await blobA.send(payload, {
        to: b.id,
        onProgress: (id, sent, total) => progressTx.push([id, sent, total])
      })
      assert.deepEqual([...res], [[b.id, 'sent']])
      await waitFor(() => got.length === 2, 5000)
      assert.equal(got[1][0], a.id)
      assert.ok(Buffer.from(got[1][1]).equals(Buffer.from(payload)), 'blob bytes must match')

      // onDrain pacing actually happened and the reliable buffer limit (256 KiB) held.
      assert.ok(
        drains.some(([id, mode]) => id === b.id && mode === 'reliable'),
        'expected a reliable drain'
      )
      assert.ok(maxBuffered > 128 * 1024, `buffer should fill up (max ${maxBuffered})`)
      assert.ok(maxBuffered <= 256 * 1024, `bufferedAmount exceeded the limit: ${maxBuffered}`)
      // Progress is monotonic on both sides and ends at the total.
      for (let i = 1; i < progressTx.length; i++) assert.ok(progressTx[i][1] > progressTx[i - 1][1])
      assert.deepEqual(progressTx.at(-1), [b.id, payload.length, payload.length])
      for (let i = 1; i < progressRx.length; i++) assert.ok(progressRx[i] > progressRx[i - 1])
      assert.equal(progressRx.at(-1), payload.length)
    } finally {
      mesh.close()
    }
  })

  it('blob: mixed maxReceiveBytes per receiver (one accepts, one silently drops, both stay usable)', async () => {
    const mesh = await createMesh({
      n: 3,
      hubOpts: { drainDelayMs: 2 },
      setup: (room, i) =>
        createBlobChannel(
          room,
          'files',
          i === 1
            ? { maxReceiveBytes: 1024 * 1024 }
            : i === 2
              ? { maxReceiveBytes: 256 * 1024 }
              : {}
        )
    })
    const [a, b, c] = mesh.rooms
    const [blobA, blobB, blobC] = mesh.extras
    try {
      const gotB = []
      const gotC = []
      blobB.onBlob((_f, bytes) => gotB.push(bytes))
      blobC.onBlob((_f, bytes) => gotC.push(bytes))
      const payload = pattern(512 * 1024, 3)
      const res = await blobA.send(payload)
      assert.deepEqual(
        new Map(res),
        new Map([
          [b.id, 'sent'],
          [c.id, 'sent']
        ])
      )
      await waitFor(() => gotB.length === 1, 5000)
      await sleep(100)
      assert.equal(gotC.length, 0, 'receiver with a 256 KiB cap must drop a 512 KiB blob')
      assert.ok(Buffer.from(gotB[0]).equals(Buffer.from(payload)))

      const small = pattern(100 * 1024, 9)
      await blobA.send(small, { to: c.id })
      await waitFor(() => gotC.length === 1)
      assert.ok(Buffer.from(gotC[0]).equals(Buffer.from(small)))
    } finally {
      mesh.close()
    }
  })

  it('blob: abort mid-transfer (while waiting for drain) frees the receiver slot', async () => {
    const mesh = await createMesh({
      hubOpts: { drainDelayMs: 150 },
      setup: (room, i) =>
        createBlobChannel(room, 'files', i === 1 ? { maxConcurrentPerPeer: 1 } : {})
    })
    const [, b] = mesh.rooms
    const [blobA, blobB] = mesh.extras
    try {
      const got = []
      blobB.onBlob((_f, bytes) => got.push(bytes))
      const ctrl = new AbortController()
      let sent = 0
      const pending = blobA.send(pattern(512 * 1024), {
        signal: ctrl.signal,
        onProgress: (_id, s) => {
          sent = s
        }
      })
      // The first ~17 chunks fill the 256 KiB buffer; the sender then waits for a drain.
      await waitFor(() => sent > 200 * 1024)
      ctrl.abort()
      assert.deepEqual([...(await pending)], [[b.id, 'aborted']])
      assert.ok(sent < 512 * 1024)

      // The receiver only has one transfer slot: a new multi-chunk blob arrives only if the
      // abort frame reached it (the default 30 s receive timeout would otherwise hold the slot).
      const second = pattern(40 * 1024, 5)
      assert.deepEqual([...(await blobA.send(second))], [[b.id, 'sent']])
      await waitFor(() => got.length === 1, 5000)
      assert.ok(Buffer.from(got[0]).equals(Buffer.from(second)))

      // A pre-aborted signal sends nothing.
      const pre = new AbortController()
      pre.abort()
      assert.deepEqual(
        [...(await blobA.send(pattern(1000), { signal: pre.signal }))],
        [[b.id, 'aborted']]
      )
    } finally {
      mesh.close()
    }
  })

  it('blob: receiveTimeoutMs drops a stalled transfer; late data never completes it', async () => {
    const mesh = await createMesh({
      setup: (room, i) =>
        i === 1
          ? createBlobChannel(room, 'files', { receiveTimeoutMs: 80, maxConcurrentPerPeer: 1 })
          : undefined
    })
    const [a, b] = mesh.rooms
    const blobB = mesh.extras[1]
    try {
      const got = []
      const progress = []
      blobB.onBlob((_f, bytes) => got.push(bytes))
      blobB.onProgress((_f, p) => progress.push(p))
      const raw = createChannel(a, 'files', { delivery: 'reliable' })
      raw.send(blobStart(77, 100, pattern(10)), { to: b.id })
      await waitFor(() => progress.length === 1)
      assert.deepEqual(progress[0], { transferId: 77, receivedBytes: 10, totalBytes: 100 })
      await sleep(250)
      raw.send(blobData(77, pattern(90)), { to: b.id })
      await sleep(50)
      assert.equal(got.length, 0, 'timed-out transfer must not complete')
      assert.equal(progress.length, 1)

      // The slot was released by the timeout: a fresh multi-chunk transfer is accepted.
      const blobA = createBlobChannel(a, 'files')
      const fresh = pattern(20 * 1024)
      await blobA.send(fresh, { to: b.id })
      await waitFor(() => got.length === 1)
      assert.ok(Buffer.from(got[0]).equals(Buffer.from(fresh)))
    } finally {
      mesh.close()
    }
  })

  it('blob: a 1-byte-frame flood is bounded by maxFrames and dropped', async () => {
    const mesh = await createMesh({
      setup: (room, i) =>
        i === 1 ? createBlobChannel(room, 'files', { maxConcurrentPerPeer: 1 }) : undefined
    })
    const [a, b] = mesh.rooms
    const blobB = mesh.extras[1]
    try {
      const got = []
      const progress = []
      blobB.onBlob((_f, bytes) => got.push(bytes))
      blobB.onProgress((_f, p) => progress.push(p))
      const raw = createChannel(a, 'files', { delivery: 'reliable' })
      const total = 10_000
      const maxFrames = Math.ceil(total / 256) + 64 // 104 frames, START included
      raw.send(blobStart(5, total), { to: b.id })
      for (let i = 0; i < 300; i++) {
        assert.equal(
          raw.send(blobData(5, new Uint8Array([i & 0xff])), { to: b.id }).get(b.id),
          'accepted'
        )
      }
      // Then try to finish it with a large tail: must be ignored (transfer already dropped).
      raw.send(blobData(5, pattern(total - 300)), { to: b.id })
      await sleep(150)
      assert.equal(got.length, 0)
      assert.equal(progress.length, maxFrames - 1, 'progress must stop at the frame budget')
      assert.ok(progress.every((p) => p.transferId === 5 && p.receivedBytes <= maxFrames))

      // The dropped transfer freed the only slot.
      const blobA = createBlobChannel(a, 'files')
      await blobA.send(pattern(30 * 1024), { to: b.id })
      await waitFor(() => got.length === 1)
      assert.equal(got[0].byteLength, 30 * 1024)
    } finally {
      mesh.close()
    }
  })

  it('blob.send still delivers after the signaling adapter reports closed while links stay up', async () => {
    const mesh = await createMesh({ setup: (room) => createBlobChannel(room, 'files') })
    const [a, b] = mesh.rooms
    const [blobA, blobB] = mesh.extras
    try {
      const got = []
      blobB.onBlob((_f, bytes) => got.push(bytes))
      const states = []
      a.onSignalingChange((s) => states.push(s))
      mesh.discoveries.get(a).status('closed')
      assert.equal(a.signalingState, 'closed')
      assert.deepEqual(states, ['closed'])
      assert.deepEqual(a.peers, [b.id], 'links survive a signaling outage')

      const payload = pattern(64 * 1024, 11)
      const res = await blobA.send(payload)
      assert.deepEqual([...res], [[b.id, 'sent']])
      await waitFor(() => got.length === 1)
      assert.ok(Buffer.from(got[0]).equals(Buffer.from(payload)))

      // The other helpers keep working too (the Room itself is not closed).
      const ps = createPeerState(a, 'st')
      assert.deepEqual([...ps.set({ ok: 1 })], [[b.id, 'accepted']])
      const rpcB = createRpc(b, 'echo')
      rpcB.handle((_f, x) => x)
      assert.equal(await createRpc(a, 'echo').call(b.id, 'ping'), 'ping')

      // After a real leave the blob channel refuses to send.
      a.leave()
      await assert.rejects(blobA.send(payload), /closed/)
    } finally {
      mesh.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// 2. createChannel validation matrix
// ---------------------------------------------------------------------------------------------
describe('createChannel validation matrix (real Room)', () => {
  it('rejects invalid rooms, names and delivery modes; accepts 64-byte UTF-8 names', async () => {
    const mesh = await createMesh()
    const [a] = mesh.rooms
    try {
      for (const bad of [null, undefined, {}, { send() {} }, 'room']) {
        assert.throws(() => createChannel(bad, 'x'), TypeError)
      }
      for (const name of ['', 42, null, undefined, {}, Symbol('x')]) {
        assert.throws(() => createChannel(a, name), TypeError, `name ${String(name)}`)
      }
      assert.throws(() => createChannel(a, 'x'.repeat(65)), RangeError)
      assert.throws(() => createChannel(a, 'é'.repeat(33)), RangeError) // 66 UTF-8 bytes
      assert.throws(() => createChannel(a, '👋'.repeat(17)), RangeError) // 68 UTF-8 bytes
      const max = createChannel(a, 'é'.repeat(32)) // exactly 64 bytes
      assert.equal(max.maxPayloadBytes, 16384 - 1 - 64)
      assert.equal(createChannel(a, 'x').maxPayloadBytes, 16384 - 2)
      for (const delivery of ['fast', 'RELIABLE', 1, false]) {
        assert.throws(() => createChannel(a, 'x', { delivery }), TypeError)
      }
      assert.throws(() => createCodecChannel(a, 'x', {}), TypeError)
      assert.throws(() => createCodecChannel(a, 'x', { encode() {} }), TypeError)
      const ch = createChannel(a, 'x')
      assert.throws(() => ch.send('str'), TypeError)
      assert.throws(() => ch.send([1, 2]), TypeError)
      assert.throws(() => ch.onPacket(null), TypeError)
      assert.throws(() => createCodecChannel(a, 'x', binaryCodec).send('nope'), TypeError)
      const badCodec = { encode: () => 'not-bytes', decode: (b) => b }
      assert.throws(() => createCodecChannel(a, 'x', badCodec).send(1), TypeError)
    } finally {
      mesh.close()
    }
  })

  it('isolates prefixes, delivery modes, empty payloads, the exact size boundary, and throwing siblings', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    try {
      await withReportedErrors(async (reported) => {
        const hits = []
        const listen = (name, delivery) =>
          createChannel(b, name, { delivery }).onPacket((_f, bytes) =>
            hits.push([name, delivery, [...bytes].slice(0, 4), bytes.byteLength])
          )
        listen('chat', 'reliable')
        listen('chat2', 'reliable')
        listen('cha', 'reliable')
        listen('mode', 'reliable')
        listen('mode', 'unreliable')

        createChannel(a, 'chat2', { delivery: 'reliable' }).send(new Uint8Array([2]))
        createChannel(a, 'chat', { delivery: 'reliable' }).send(new Uint8Array([1]))
        createChannel(a, 'mode', { delivery: 'unreliable' }).send(new Uint8Array([9]))
        createChannel(a, 'mode', { delivery: 'reliable' }).send(new Uint8Array([8]))
        // Raw frame whose name bytes are invalid UTF-8 must not reach the U+FFFD channel.
        createChannel(b, '�', { delivery: 'reliable' }).onPacket(() => hits.push(['fffd']))
        a.send(new Uint8Array([1, 0xff, 99]), { delivery: 'reliable' })
        // A truncated header (len larger than the frame) is ignored.
        a.send(new Uint8Array([4, 0x63, 0x68]), { delivery: 'reliable' })
        await waitFor(() => hits.length === 4)
        await sleep(30)
        assert.deepEqual(
          hits.map((h) => h.slice(0, 3)),
          [
            ['chat2', 'reliable', [2]],
            ['chat', 'reliable', [1]],
            ['mode', 'unreliable', [9]],
            ['mode', 'reliable', [8]]
          ]
        )

        // Empty payload.
        const empty = []
        createChannel(b, 'empty').onPacket((from, bytes) => empty.push([from, bytes.byteLength]))
        assert.equal(createChannel(a, 'empty').send(new Uint8Array(0)).get(b.id), 'accepted')
        await waitFor(() => empty.length === 1)
        assert.deepEqual(empty, [[a.id, 0]])

        // Exact maxPayloadBytes boundary, with a throwing sibling listener in front.
        const big = []
        const sib = []
        const bigB = createChannel(b, 'boundary', { delivery: 'reliable' })
        bigB.onPacket(() => {
          throw new Error('boom in sibling')
        })
        bigB.onPacket((_f, bytes) => big.push(bytes.byteLength))
        bigB.onPacket(() => sib.push(1))
        const bigA = createChannel(a, 'boundary', { delivery: 'reliable' })
        assert.equal(bigA.send(new Uint8Array(bigA.maxPayloadBytes)).get(b.id), 'accepted')
        assert.equal(bigA.send(new Uint8Array(bigA.maxPayloadBytes + 1)).get(b.id), 'too-large')
        const longName = createChannel(a, 'n'.repeat(64), { delivery: 'reliable' })
        assert.equal(longName.send(new Uint8Array(longName.maxPayloadBytes)).get(b.id), 'accepted')
        assert.equal(
          longName.send(new Uint8Array(longName.maxPayloadBytes + 1)).get(b.id),
          'too-large'
        )
        await waitFor(() => big.length === 1 && sib.length === 1)
        assert.deepEqual(big, [bigA.maxPayloadBytes])
        assert.equal(reported.length, 1)
        assert.match(String(reported[0]?.message), /boom in sibling/)
      })
    } finally {
      mesh.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// 3. RPC edges
// ---------------------------------------------------------------------------------------------
describe('RPC edges over a real password Room', () => {
  it('reports too-large responses and truncates/sanitizes remote error text on UTF-8 boundaries', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    try {
      const rpcA = createRpc(a, 'edge')
      createRpc(b, 'edge').handle((_f, req) => {
        if (req === 'big') return 'x'.repeat(20_000)
        if (req === 'long') throw new Error('é'.repeat(200))
        if (req === 'ctrl') throw new Error('\u0000\u0007')
        if (req === 'undef') return undefined
        return req
      })
      await assert.rejects(
        rpcA.call(b.id, 'big'),
        (e) => e.code === 'too-large' && e.peerId === b.id
      )
      await assert.rejects(rpcA.call(b.id, 'long'), (e) => {
        assert.equal(e.code, 'remote-error')
        assert.equal(e.message, 'é'.repeat(128)) // 256 bytes, never splitting a code point
        return true
      })
      await assert.rejects(
        rpcA.call(b.id, 'ctrl'),
        (e) => e.code === 'remote-error' && e.message === 'Remote RPC error'
      )
      await assert.rejects(rpcA.call(b.id, 'undef'), (e) => e.code === 'remote-error')
      // Too-large request is refused locally.
      await assert.rejects(rpcA.call(b.id, 'y'.repeat(20_000)), (e) => e.code === 'too-large')
      // Bad call options.
      await assert.rejects(rpcA.call('', 1), TypeError)
      await assert.rejects(rpcA.call(b.id, 1, { timeoutMs: 0 }), RangeError)
      await assert.rejects(rpcA.call(b.id, 1, { timeoutMs: 2 ** 31 }), RangeError)
      assert.throws(() => createRpc(a, 'bad', { maxPendingCalls: 0 }), RangeError)
      assert.throws(() => createRpc(a, 'bad', { maxConcurrentPerPeer: 257 }), RangeError)
      assert.throws(() => createRpc(a, 'bad', { timeoutMs: 1.5 }), RangeError)
      assert.equal(await rpcA.call(b.id, 'ok'), 'ok')
    } finally {
      mesh.close()
    }
  })

  it('enforces the per-peer concurrency cap (busy) and the local pending cap', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    try {
      let release
      const gate = new Promise((r) => (release = r))
      let started = 0
      createRpc(b, 'slow', { maxConcurrentPerPeer: 2 }).handle(async (_f, n) => {
        started++
        await gate
        return n
      })
      const rpcA = createRpc(a, 'slow')
      const p1 = rpcA.call(b.id, 1)
      const p2 = rpcA.call(b.id, 2)
      const p3 = rpcA.call(b.id, 3)
      await assert.rejects(p3, (e) => e.code === 'busy' && e.peerId === b.id)
      assert.equal(started, 2)
      release()
      assert.deepEqual(await Promise.all([p1, p2]), [1, 2])
      // Slots are released after completion.
      assert.equal(await rpcA.call(b.id, 4), 4)

      const limited = createRpc(a, 'slow', { maxPendingCalls: 1 })
      const q1 = limited.call(b.id, 5)
      await assert.rejects(limited.call(b.id, 6), (e) => e.code === 'busy')
      assert.equal(await q1, 5)
    } finally {
      mesh.close()
    }
  })

  it('times out, honours AbortSignal (pre-aborted and mid-flight), and rejects disconnected on leave', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    try {
      createRpc(b, 'hang').handle(() => new Promise(() => {}))
      const rpcA = createRpc(a, 'hang', { timeoutMs: 60 })
      const t0 = Date.now()
      await assert.rejects(
        rpcA.call(b.id, 1),
        (e) => e.code === 'timeout' && /60ms/.test(e.message)
      )
      assert.ok(Date.now() - t0 >= 55)
      await assert.rejects(rpcA.call(b.id, 1, { timeoutMs: 20 }), (e) => e.code === 'timeout')

      const pre = new AbortController()
      pre.abort()
      await assert.rejects(rpcA.call(b.id, 1, { signal: pre.signal }), (e) => e.code === 'aborted')
      const mid = new AbortController()
      const p = rpcA.call(b.id, 1, { signal: mid.signal, timeoutMs: 5000 })
      setTimeout(() => mid.abort(), 20)
      await assert.rejects(p, (e) => e.code === 'aborted')

      const pending = rpcA.call(b.id, 1, { timeoutMs: 10_000 })
      await sleep(20)
      b.leave()
      await assert.rejects(pending, (e) => e.code === 'disconnected' && e.peerId === b.id)
    } finally {
      mesh.close()
    }
  })

  it('binds responses to the target peer: forged responses from another peer are ignored', async () => {
    const mesh = await createMesh({ n: 3 })
    const [a, b, c] = mesh.rooms
    try {
      const seenReqIds = []
      createChannel(b, 'bound', { delivery: 'reliable' }).onPacket((_f, bytes) => {
        if (bytes[0] === 0x01)
          seenReqIds.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(1))
      })
      let release
      const gate = new Promise((r) => (release = r))
      createRpc(b, 'bound').handle(async () => {
        await gate
        return 'genuine'
      })
      const rpcA = createRpc(a, 'bound')
      const p = rpcA.call(b.id, 'q')
      await waitFor(() => seenReqIds.length === 1)
      const reqId = seenReqIds[0]

      // C forges an OK response and an error response carrying A's request id.
      const forged = createChannel(c, 'bound', { delivery: 'reliable' })
      forged.send(concat(new Uint8Array([0x02]), u32be(reqId), enc.encode('"forged"')), {
        to: a.id
      })
      forged.send(
        concat(new Uint8Array([0x03]), u32be(reqId), new Uint8Array([2]), enc.encode('forged')),
        { to: a.id }
      )
      await sleep(50)
      let settled = false
      p.then(
        () => (settled = true),
        () => (settled = true)
      )
      await sleep(10)
      assert.equal(settled, false, 'forged responses must not settle the call')
      release()
      assert.equal(await p, 'genuine')
    } finally {
      mesh.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// 4. PeerState edges
// ---------------------------------------------------------------------------------------------
describe('PeerState edges', () => {
  it('handles u32 sequence wrap-around and ignores stale frames', async () => {
    const mesh = await createMesh({
      setup: (room, i) => (i === 1 ? createPeerState(room, 'pos') : undefined)
    })
    const [a, b] = mesh.rooms
    const sB = mesh.extras[1]
    try {
      const seen = []
      sB.onChange((_id, next, _prev, reason) => seen.push([reason, next?.v]))
      const raw = createChannel(a, 'pos', { delivery: 'reliable' })
      for (const [seq, v] of [
        [0xfffffffe, 1],
        [0xffffffff, 2],
        [0, 3],
        [1, 4],
        [0xffffffff, 'stale'],
        [0x80000001, 'too-far']
      ]) {
        raw.send(stateSet(seq, JSON.stringify({ v })))
      }
      raw.send(stateClear(0)) // stale clear
      await waitFor(() => seen.length >= 4)
      await sleep(40)
      assert.deepEqual(seen, [
        ['set', 1],
        ['set', 2],
        ['set', 3],
        ['set', 4]
      ])
      assert.deepEqual(sB.get(a.id), { v: 4 })
      raw.send(stateClear(2))
      await waitFor(() => seen.length === 5)
      assert.deepEqual(seen[4], ['clear', undefined])
    } finally {
      mesh.close()
    }
  })

  it('ignores poison / malformed frames without advancing the sequence', async () => {
    const isPos = (v) => Boolean(v) && typeof v === 'object' && typeof v.x === 'number'
    const mesh = await createMesh({
      setup: (room, i) =>
        i === 1 ? createPeerState(room, 'pos', { codec: jsonCodec(isPos) }) : undefined
    })
    const [a, b] = mesh.rooms
    const sB = mesh.extras[1]
    try {
      const seen = []
      sB.onChange((_id, next, _prev, reason) => seen.push([reason, next]))
      const raw = createChannel(a, 'pos', { delivery: 'reliable' })
      raw.send(new Uint8Array([0x01, 0, 0])) // too short
      raw.send(stateSet(100, '{not json')) // malformed JSON with a high seq
      raw.send(stateSet(101, JSON.stringify({ x: 'nope' }))) // schema failure
      raw.send(concat(new Uint8Array([0x01]), u32be(102), new Uint8Array([0xff, 0xfe]))) // bad UTF-8
      raw.send(concat(new Uint8Array([0x09]), u32be(103))) // unknown opcode
      raw.send(concat(stateClear(104), new Uint8Array([1]))) // clear with trailing bytes
      raw.send(stateSet(0, JSON.stringify({ x: 1 }))) // reqId/seq 0 is still a valid seq
      raw.send(stateSet(50, JSON.stringify({ x: 2 }))) // lower than the poisoned seqs: still accepted
      await waitFor(() => seen.length === 2)
      await sleep(30)
      assert.deepEqual(seen, [
        ['set', { x: 1 }],
        ['set', { x: 2 }]
      ])
      assert.deepEqual(sB.get(a.id), { x: 2 })
      assert.throws(() => createPeerState(a, 'bad', { delivery: 'x' }), TypeError)
      assert.throws(() => createPeerState(a, 'bad', { coalesce: 'yes' }), TypeError)
      assert.throws(() => createPeerState(a, 'bad', { initial: 'x'.repeat(20_000) }), RangeError)
      const sA = createPeerState(a, 'ok')
      assert.throws(() => sA.set(undefined), TypeError)
      assert.throws(() => sA.set('x'.repeat(20_000)), RangeError)
    } finally {
      mesh.close()
    }
  })

  it('re-hydrates the latest state reliably after a link reconnect and after a rejoin', async () => {
    const mesh = await createMesh({
      setup: (room, i) =>
        createPeerState(room, 'presence', {
          delivery: 'unreliable',
          ...(i === 0 ? { initial: { v: 'a0' } } : {})
        })
    })
    const [a, b] = mesh.rooms
    const [sA, sB] = mesh.extras
    try {
      const events = []
      sB.onChange((id, next, _prev, reason) => events.push([id, reason, next?.v]))
      await waitFor(() => sB.get(a.id)?.v === 'a0')
      sA.set({ v: 'a1' })
      sA.set({ v: 'a2' })
      await waitFor(() => sB.get(a.id)?.v === 'a2')

      // Kill B's side of the connection: both sides drop the link, B redials with the same id.
      const bPc = mesh.channelsByRoom.get(b).at(-1)?._pc
      assert.ok(bPc, 'expected a tracked pc for B')
      const leaves = []
      const joins = []
      a.onPeerLeave((id) => leaves.push(id))
      a.onPeerJoin((id) => joins.push(id))
      mesh.hub.kill(bPc)
      await waitFor(() => joins.includes(b.id) && sB.get(a.id)?.v === 'a2', 10_000)
      const tail = events.slice(-2)
      assert.deepEqual(tail, [
        [a.id, 'leave', undefined],
        [a.id, 'set', 'a2']
      ])
      assert.deepEqual(leaves, [b.id])

      // A completely new instance (page reload) also gets the latest state, not `initial`.
      b.leave()
      const b2 = mesh.join()
      mesh.rooms.push(b2)
      const sB2 = mesh.extras.at(-1)
      await waitFor(() => sB2.get(a.id)?.v === 'a2')
    } finally {
      mesh.close()
    }
  })

  it('cleans up on a duck-typed Room (no internals) when signalingState becomes closed', () => {
    const subs = new Set()
    const sigSubs = new Set()
    const subscribe = (kind) => (fn, opts) => {
      const entry = { kind, fn }
      if (opts?.signal?.aborted) return () => {}
      subs.add(entry)
      const off = () => subs.delete(entry)
      opts?.signal?.addEventListener('abort', off, { once: true })
      return off
    }
    let signalingState = 'online'
    const sent = []
    const duck = {
      id: 'duck-self',
      peers: ['peer-b'],
      get signalingState() {
        return signalingState
      },
      send(bytes, opts) {
        sent.push([bytes, opts])
        return new Map([['peer-b', 'accepted']])
      },
      onPacket: subscribe('packet'),
      onPeerJoin: subscribe('join'),
      onPeerLeave: subscribe('leave'),
      onDrain: subscribe('drain'),
      onSignalingChange(fn) {
        sigSubs.add(fn)
        return () => sigSubs.delete(fn)
      }
    }
    const ps = createPeerState(duck, 'duck', { initial: { v: 1 } })
    const rpc = createRpc(duck, 'duck-rpc')
    const blob = createBlobChannel(duck, 'duck-blob')
    const changes = []
    ps.onChange((...args) => changes.push(args))
    assert.equal(sent.length, 1, 'initial state is broadcast')
    assert.ok(subs.size > 0)
    assert.ok(sigSubs.size > 0)
    const pendingCall = rpc.call('peer-b', 'q', { timeoutMs: 10_000 })

    signalingState = 'closed'
    for (const fn of [...sigSubs]) fn('closed')

    assert.deepEqual(
      [...subs].map((s) => s.kind),
      [],
      'all room subscriptions removed'
    )
    assert.equal(sigSubs.size, 0, 'signaling-change subscriptions removed')
    assert.throws(() => ps.set({ v: 2 }), /closed/)
    assert.equal(ps.get('peer-b'), undefined)
    const off = ps.onChange(() => {})
    assert.equal(typeof off, 'function')
    assert.equal(subs.size, 0)
    return Promise.all([
      assert.rejects(pendingCall, (e) => e.code === 'closed'),
      assert.rejects(rpc.call('peer-b', 'again'), (e) => e.code === 'closed'),
      assert.rejects(blob.send(new Uint8Array(1)), /closed/)
    ])
  })

  it('a duck-typed Room without close notification: the first public call after it closed shuts helpers down', async () => {
    const subs = new Set()
    const subscribe = (kind) => (fn, opts) => {
      const entry = { kind, fn }
      if (opts?.signal?.aborted) return () => {}
      subs.add(entry)
      const off = () => subs.delete(entry)
      opts?.signal?.addEventListener('abort', off, { once: true })
      return off
    }
    let signalingState = 'online'
    const duck = {
      id: 'duck-quiet',
      peers: ['peer-b'],
      get signalingState() {
        return signalingState
      },
      send() {
        if (signalingState === 'closed') throw new Error('Room is closed')
        return new Map([['peer-b', 'accepted']])
      },
      onPacket: subscribe('packet'),
      onPeerJoin: subscribe('join'),
      onPeerLeave: subscribe('leave'),
      onDrain: subscribe('drain')
      // no onSignalingChange: nobody tells the helpers
    }
    const ps = createPeerState(duck, 'quiet', { initial: { v: 1 } })
    const rpc = createRpc(duck, 'quiet-rpc')
    const blob = createBlobChannel(duck, 'quiet-blob')
    const ch = createChannel(duck, 'quiet-ch')
    ch.onPacket(() => {})
    assert.ok(subs.size > 0)
    signalingState = 'closed'
    assert.throws(() => ps.set({ v: 2 }), /closed/)
    await assert.rejects(rpc.call('peer-b', 'q'), (e) => e.code === 'closed')
    await assert.rejects(blob.send(new Uint8Array(1)), /closed/)
    let fired = 0
    ch.onPacket(() => fired++)
    assert.deepEqual(
      [...subs].map((s) => s.kind),
      [],
      'every helper unsubscribed from the room'
    )
    assert.equal(fired, 0)
  })
})

describe('a duck-typed Room that closes silently but still delivers packets', () => {
  it('no helper calls a user callback for packets after the room closed, and each shuts down', () => {
    const packetSubs = new Set()
    const subscribe = (set) => (fn, opts) => {
      if (opts?.signal?.aborted) return () => {}
      set.add(fn)
      const off = () => set.delete(fn)
      opts?.signal?.addEventListener('abort', off, { once: true })
      return off
    }
    const none = () => () => {}
    let signalingState = 'online'
    const duck = {
      id: 'duck-leaky',
      peers: ['peer-b'],
      get signalingState() {
        return signalingState
      },
      send: () => new Map([['peer-b', 'accepted']]),
      onPacket: subscribe(packetSubs),
      onPeerJoin: none,
      onPeerLeave: none,
      onDrain: none
    }
    const fired = []
    const ch = createChannel(duck, 'leaky-ch', { delivery: 'reliable' })
    ch.onPacket(() => fired.push('channel'))
    const ps = createPeerState(duck, 'leaky-state')
    ps.onChange(() => fired.push('state'))
    const rpc = createRpc(duck, 'leaky-rpc')
    rpc.handle(() => fired.push('rpc'))
    const blob = createBlobChannel(duck, 'leaky-blob')
    blob.onBlob(() => fired.push('blob'))
    const listeners = [...packetSubs]
    assert.ok(listeners.length > 0)
    const probe = new Uint8Array([8, ...new TextEncoder().encode('leaky-ch'), 9])
    for (const fn of listeners) fn('peer-b', probe, 'reliable')
    assert.deepEqual(fired, ['channel'], 'sanity: an open room delivers')
    fired.length = 0
    signalingState = 'closed'
    // Frames that would reach a listener on an open room: a channel frame of each helper name.
    const frame = (name, payload) => {
      const n = new TextEncoder().encode(name)
      return new Uint8Array([n.length, ...n, ...payload])
    }
    const frames = [
      frame('leaky-ch', [1, 2, 3]),
      frame('leaky-state', [1, 0, 0, 0, 1, 0x7b, 0x7d]),
      frame('leaky-rpc', [1, 0, 0, 0, 1, 0x22, 0x22]),
      frame('leaky-blob', [1, 0, 0, 0, 1, 0, 0, 0, 1, 0])
    ]
    for (const fn of listeners) for (const f of frames) fn('peer-b', f, 'reliable')
    assert.deepEqual(fired, [])
    assert.equal(packetSubs.size, 0, 'every packet listener detached')
    assert.throws(() => ps.set({}), /closed/)
  })
})

describe('room helpers and the room lifecycle (real password Room)', () => {
  const helpersOf = (room, name) => ({
    state: createPeerState(room, `${name}-state`, { initial: { n: 0 } }),
    rpc: createRpc(room, `${name}-rpc`),
    blob: createBlobChannel(room, `${name}-blob`),
    channel: createChannel(room, `${name}-ch`),
    codec: createCodecChannel(room, `${name}-codec`, jsonCodec())
  })

  it('helpers created on a left room start closed', async () => {
    const mesh = await createMesh()
    const [a] = mesh.rooms
    mesh.close()
    const h = helpersOf(a, 'late')
    assert.throws(() => h.state.set({ n: 1 }), /closed/)
    await assert.rejects(h.rpc.call(crypto.randomUUID(), 'x'), (e) => e.code === 'closed')
    assert.equal(typeof h.rpc.handle(() => 1), 'function')
    await assert.rejects(h.blob.send(new Uint8Array(1)), /closed/)
    assert.equal(typeof h.channel.onPacket(() => {}), 'function')
    assert.equal(typeof h.codec.onMessage(() => {}), 'function')
  })

  it('room.leave() closes every helper; in-flight work settles once', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    const ha = helpersOf(a, 'live')
    const hb = helpersOf(b, 'live')
    hb.rpc.handle(() => new Promise(() => {}))
    const received = []
    ha.channel.onPacket((from, bytes) => received.push(bytes))
    let rejections = 0
    const call = ha.rpc.call(b.id, 'slow', { timeoutMs: 60_000 }).catch((e) => {
      rejections++
      return e
    })
    await sleep(20)
    a.leave()
    const err = await call
    assert.equal(err.code, 'closed')
    await sleep(20)
    assert.equal(rejections, 1)
    assert.throws(() => ha.state.set({ n: 2 }), /closed/)
    await assert.rejects(ha.blob.send(new Uint8Array(1)), /closed/)
    assert.equal(received.length, 0)
    mesh.close()
  })

  it('helper.close() then room.leave() is safe and tears down once', async () => {
    const mesh = await createMesh()
    const [a] = mesh.rooms
    const h = helpersOf(a, 'twice')
    const statuses = []
    a.onSignalingChange((s) => statuses.push(s))
    h.state.close()
    h.rpc.close()
    h.blob.close()
    assert.throws(() => h.state.set({ n: 1 }), /closed/)
    a.leave()
    assert.deepEqual(statuses, ['closed'])
    assert.equal(typeof h.channel.onPacket(() => {}), 'function')
    mesh.close()
  })
})

// ---------------------------------------------------------------------------------------------
// 5. ListenOptions
// ---------------------------------------------------------------------------------------------
describe('ListenOptions over a real password Room', () => {
  /** Count native 'abort' listener add/remove calls on one AbortSignal. */
  function spyAbortListeners(signal) {
    const proto = EventTarget.prototype
    const origAdd = proto.addEventListener
    const origRemove = proto.removeEventListener
    const counts = { add: 0, remove: 0 }
    proto.addEventListener = function (type, fn, opts) {
      if (this === signal && type === 'abort') counts.add++
      return origAdd.call(this, type, fn, opts)
    }
    proto.removeEventListener = function (type, fn, opts) {
      if (this === signal && type === 'abort') counts.remove++
      return origRemove.call(this, type, fn, opts)
    }
    counts.restore = () => {
      proto.addEventListener = origAdd
      proto.removeEventListener = origRemove
    }
    return counts
  }

  it('a pre-aborted signal attaches nothing and never fires', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    const ctrl = new AbortController()
    ctrl.abort()
    const spy = spyAbortListeners(ctrl.signal)
    try {
      let calls = 0
      const opts = { signal: ctrl.signal }
      const offs = [
        b.onPacket(() => calls++, opts),
        b.onPeerLeave(() => calls++, opts),
        createChannel(b, 'pre', { delivery: 'reliable' }).onPacket(() => calls++, opts),
        createCodecChannel(b, 'pre', textCodec, { delivery: 'reliable' }).onMessage(
          () => calls++,
          opts
        ),
        createRpc(b, 'pre-rpc').handle(() => calls++, opts),
        createPeerState(b, 'pre-state').onChange(() => calls++, opts),
        createBlobChannel(b, 'pre-blob').onBlob(() => calls++, opts)
      ]
      for (const off of offs) assert.equal(typeof off, 'function')
      createChannel(a, 'pre', { delivery: 'reliable' }).send(enc.encode('x'))
      a.send(new Uint8Array([1, 2, 3]))
      await assert.rejects(createRpc(a, 'pre-rpc').call(b.id, 1), (e) => e.code === 'unhandled')
      await sleep(30)
      assert.equal(calls, 0)
      assert.equal(spy.add, 0)
    } finally {
      spy.restore()
      mesh.close()
    }
  })

  it('abort mid-dispatch stops later listeners of the same packet', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    try {
      const ctrl = new AbortController()
      const order = []
      const chB = createChannel(b, 'mid', { delivery: 'reliable' })
      chB.onPacket(() => {
        order.push('first-aborts')
        ctrl.abort()
      })
      chB.onPacket(() => order.push('second-signal'), { signal: ctrl.signal })
      createCodecChannel(b, 'mid', textCodec, { delivery: 'reliable' }).onMessage(
        () => order.push('codec-signal'),
        {
          signal: ctrl.signal
        }
      )
      chB.onPacket(() => order.push('third-plain'))
      createChannel(a, 'mid', { delivery: 'reliable' }).send(enc.encode('1'))
      createChannel(a, 'mid', { delivery: 'reliable' }).send(enc.encode('2'))
      await waitFor(() => order.length === 4)
      await sleep(20)
      assert.deepEqual(order, ['first-aborts', 'third-plain', 'first-aborts', 'third-plain'])
    } finally {
      mesh.close()
    }
  })

  it('attaches exactly one native abort listener per signal across many subscriptions', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    const ctrl = new AbortController()
    const spy = spyAbortListeners(ctrl.signal)
    try {
      const opts = { signal: ctrl.signal }
      let hits = 0
      const offs = []
      for (let i = 0; i < 25; i++) {
        offs.push(
          createChannel(b, `fan-${i}`, { delivery: 'reliable' }).onPacket(() => hits++, opts)
        )
      }
      offs.push(b.onPacket(() => {}, opts))
      offs.push(b.onPeerJoin(() => {}, opts))
      offs.push(b.onDrain(() => {}, opts))
      offs.push(createCodecChannel(b, 'fan-codec', textCodec).onMessage(() => hits++, opts))
      offs.push(createRpc(b, 'fan-rpc').handle(() => 1, opts))
      offs.push(createPeerState(b, 'fan-state').onChange(() => {}, opts))
      offs.push(createBlobChannel(b, 'fan-blob').onBlob(() => {}, opts))
      assert.equal(spy.add, 1, 'one native listener for 31 subscriptions')
      assert.equal(spy.remove, 0)

      createChannel(a, 'fan-3', { delivery: 'reliable' }).send(new Uint8Array([1]))
      await waitFor(() => hits === 1)

      // Unsubscribing everything removes the single native listener exactly once.
      for (const off of offs) {
        off()
        off()
      }
      assert.equal(spy.remove, 1)
      createChannel(a, 'fan-3', { delivery: 'reliable' }).send(new Uint8Array([1]))
      await sleep(30)
      assert.equal(hits, 1)

      // Re-subscribing reattaches one listener; abort detaches all subscribers at once.
      for (let i = 0; i < 10; i++) {
        createChannel(b, `fan-${i}`, { delivery: 'reliable' }).onPacket(() => hits++, opts)
      }
      assert.equal(spy.add, 2)
      ctrl.abort()
      for (let i = 0; i < 10; i++)
        createChannel(a, `fan-${i}`, { delivery: 'reliable' }).send(new Uint8Array([1]))
      await sleep(30)
      assert.equal(hits, 1)
    } finally {
      spy.restore()
      mesh.close()
    }
  })

  it('room.leave() removes every listener, including the native abort listener', async () => {
    const mesh = await createMesh()
    const [a, b] = mesh.rooms
    const ctrl = new AbortController()
    const spy = spyAbortListeners(ctrl.signal)
    try {
      const opts = { signal: ctrl.signal }
      const calls = []
      createChannel(a, 'gone', { delivery: 'reliable' }).onPacket(() => calls.push('channel'), opts)
      createCodecChannel(a, 'gone2', textCodec).onMessage(() => calls.push('codec'), opts)
      a.onPacket(() => calls.push('packet'), opts)
      a.onPeerLeave((id) => calls.push(['leave', id, a.signalingState]), opts)
      createPeerState(a, 'gone-state').onChange(() => calls.push('state'), opts)
      createBlobChannel(a, 'gone-blob').onBlob(() => calls.push('blob'), opts)
      createRpc(a, 'gone-rpc').handle(() => calls.push('rpc'), opts)
      // A plain listener without a signal on the same room.
      let plain = 0
      a.onSignalingChange(() => plain++)
      assert.equal(spy.add, 1)

      a.leave()
      assert.equal(plain, 1, "signaling 'closed' fires exactly once")
      assert.deepEqual(calls, [['leave', b.id, 'closed']])
      assert.equal(spy.remove, 1, 'the native abort listener is detached on leave')
      ctrl.abort()
      createChannel(b, 'gone', { delivery: 'reliable' }).send(new Uint8Array([1]))
      await sleep(30)
      // docs/behavior.md: leave() reports its peers as left (after signalingState became
      // 'closed'); nothing else fires and nothing fires after leave.
      assert.deepEqual(calls, [['leave', b.id, 'closed']])
      // Subscribing after leave is a no-op.
      assert.equal(spy.add, 1)
      createChannel(a, 'late').onPacket(() => calls.push('late'), {
        signal: new AbortController().signal
      })
      assert.equal(a.onPacket(() => calls.push('late'))(), undefined)
    } finally {
      spy.restore()
      mesh.close()
    }
  })
})

// ---------------------------------------------------------------------------------------------
// 6. fetchTurnCredentials hardening
// ---------------------------------------------------------------------------------------------
describe('fetchTurnCredentials hardening (fake fetch)', () => {
  const okBody = JSON.stringify({
    iceServers: [
      {
        urls: ['turn:turn.example.com:3478', 'javascript:alert(1)'],
        username: 'u',
        credential: 'c'
      }
    ]
  })

  async function withFakeFetch(impl, fn) {
    const prev = globalThis.fetch
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      return impl(url, init)
    }
    try {
      return await fn(calls)
    } finally {
      globalThis.fetch = prev
    }
  }

  it('passes hardened fetch options and a trimmed bearer token', async () => {
    await withFakeFetch(
      () => new Response(okBody, { status: 200 }),
      async (calls) => {
        const servers = await fetchTurnCredentials('https://broker.example.com/turn', {
          accessKey: '  tok  '
        })
        assert.deepEqual(servers, [
          { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'c' }
        ])
        assert.equal(calls.length, 1)
        const { url, init } = calls[0]
        assert.equal(url, 'https://broker.example.com/turn')
        assert.equal(init.method, 'POST')
        assert.equal(init.redirect, 'error')
        assert.equal(init.credentials, 'omit')
        assert.equal(init.cache, 'no-store')
        assert.deepEqual(init.headers, { Authorization: 'Bearer tok' })
        assert.ok(init.signal instanceof AbortSignal)
        await fetchTurnCredentials('https://broker.example.com/turn', { accessKey: '   ' })
        assert.deepEqual(calls[1].init.headers, {})
      }
    )
  })

  it('rejects CRLF / NUL in the access key, bad timeouts, and a pre-aborted signal before fetching', async () => {
    await withFakeFetch(
      () => new Response(okBody),
      async (calls) => {
        for (const accessKey of ['a\r\nX-Evil: 1', 'a\nb', 'a\rb', 'a\0b', 'k'.repeat(1025), 42]) {
          await assert.rejects(
            fetchTurnCredentials('https://b.example.com', { accessKey }),
            TypeError
          )
        }
        for (const timeoutMs of [-1, 1.5, 2 ** 31, Number.NaN, Infinity, '100']) {
          await assert.rejects(
            fetchTurnCredentials('https://b.example.com', { timeoutMs }),
            RangeError
          )
        }
        const ctrl = new AbortController()
        const reason = new Error('user cancelled')
        ctrl.abort(reason)
        await assert.rejects(
          fetchTurnCredentials('https://b.example.com', { signal: ctrl.signal }),
          (e) => e === reason
        )
        assert.equal(calls.length, 0)
        // timeoutMs: 0 disables the timeout and is accepted.
        await fetchTurnCredentials('https://b.example.com', { timeoutMs: 0 })
        assert.equal(calls.length, 1)
      }
    )
  })

  it('allows http only for localhost / 127.0.0.1 / [::1]', async () => {
    await withFakeFetch(
      () => new Response(okBody),
      async (calls) => {
        for (const url of [
          'http://localhost:8787/turn',
          'http://127.0.0.1/x',
          'http://[::1]:9000/'
        ]) {
          assert.equal((await fetchTurnCredentials(url)).length, 1, url)
        }
        for (const url of [
          'http://example.com/turn',
          'http://localhost.evil.com/',
          'http://127.0.0.2/',
          'http://0.0.0.0/',
          'ftp://localhost/',
          'ws://localhost/',
          'https://user:pass@broker.example.com/',
          'not a url',
          '',
          '   ',
          42
        ]) {
          await assert.rejects(fetchTurnCredentials(url), TypeError, String(url))
        }
        assert.equal(calls.length, 3)
      }
    )
  })

  it('caps the response body at 64 KiB (declared and streamed)', async () => {
    const padded = (size) => {
      const body = okBody + ' '.repeat(size - Buffer.byteLength(okBody))
      assert.equal(Buffer.byteLength(body), size)
      return body
    }
    const streamOf = (text, chunk = 4096) => {
      const bytes = enc.encode(text)
      let o = 0
      return new ReadableStream({
        pull(c) {
          if (o >= bytes.length) return c.close()
          c.enqueue(bytes.subarray(o, o + chunk))
          o += chunk
        }
      })
    }
    await withFakeFetch(
      () => new Response('{}', { headers: { 'content-length': String(64 * 1024 + 1) } }),
      async () => {
        await assert.rejects(fetchTurnCredentials('https://b.example.com'), /64 KiB/)
      }
    )
    await withFakeFetch(
      () => new Response(streamOf(padded(64 * 1024 + 1))),
      async () => {
        await assert.rejects(fetchTurnCredentials('https://b.example.com'), /64 KiB/)
      }
    )
    await withFakeFetch(
      () => new Response(streamOf(padded(64 * 1024))),
      async () => {
        assert.equal((await fetchTurnCredentials('https://b.example.com')).length, 1)
      }
    )
  })

  it('maps HTTP errors, invalid JSON, empty server lists, timeouts and in-flight aborts', async () => {
    for (const [status, re] of [
      [401, /401/],
      [403, /403/],
      [500, /HTTP 500/]
    ]) {
      await withFakeFetch(
        () => new Response('nope', { status }),
        () => assert.rejects(fetchTurnCredentials('https://b.example.com'), re)
      )
    }
    await withFakeFetch(
      () => new Response('{oops'),
      () => assert.rejects(fetchTurnCredentials('https://b.example.com'), /invalid JSON/)
    )
    await withFakeFetch(
      () => new Response(JSON.stringify({ iceServers: [{ urls: 'http://x' }, null, 'turn:x'] })),
      () => assert.rejects(fetchTurnCredentials('https://b.example.com'), /no valid ICE servers/)
    )
    const hang = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    await withFakeFetch(hang, async () => {
      await assert.rejects(
        fetchTurnCredentials('https://b.example.com', { timeoutMs: 20 }),
        (e) => e.name === 'TimeoutError'
      )
      const ctrl = new AbortController()
      const p = fetchTurnCredentials('https://b.example.com', {
        signal: ctrl.signal,
        timeoutMs: 5000
      })
      setTimeout(() => ctrl.abort(), 10)
      await assert.rejects(p, (e) => e.name === 'AbortError')
    })
  })
})

// ---------------------------------------------------------------------------------------------
// 7. Identity store edges and BIP-340
// ---------------------------------------------------------------------------------------------
describe('identity store edges and BIP-340 vectors', () => {
  const memoryStorage = () => {
    const map = new Map()
    const s = {
      map,
      sets: 0,
      removes: 0,
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => {
        s.sets++
        map.set(k, String(v))
      },
      removeItem: (k) => {
        s.removes++
        map.delete(k)
      }
    }
    return s
  }

  it('validates createIdentityStore options', () => {
    for (const bad of [null, undefined, 'k', [], 42]) {
      assert.throws(() => createIdentityStore(bad), TypeError)
    }
    for (const key of ['', 'k'.repeat(257), 7, null]) {
      assert.throws(() => createIdentityStore({ key }), TypeError)
    }
    assert.throws(
      () => createIdentityStore({ key: 'id', storage: { getItem: () => null } }),
      TypeError
    )
    assert.throws(() => createIdentityStore({ key: 'id', storage: 'localStorage' }), TypeError)
    assert.ok(createIdentityStore({ key: 'k'.repeat(256), storage: null }))
    assert.ok(createIdentityStore({ key: 'id', storage: memoryStorage() }))
  })

  it('keeps the stored identity untouched when crypto.subtle is missing, then loads it', async () => {
    const storage = memoryStorage()
    const original = await createIdentity()
    storage.setItem('app-id', JSON.stringify(await exportIdentity(original)))
    storage.sets = 0
    const stored = storage.getItem('app-id')

    const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    const realCrypto = globalThis.crypto
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      enumerable: true,
      get: () => ({ getRandomValues: (a) => realCrypto.getRandomValues(a) })
    })
    let store
    try {
      store = createIdentityStore({ key: 'app-id', storage })
      await assert.rejects(store.load(), /crypto\.subtle/)
      await assert.rejects(store.rotate(), /crypto\.subtle/)
    } finally {
      Object.defineProperty(globalThis, 'crypto', desc)
    }
    assert.equal(storage.getItem('app-id'), stored, 'stored identity must not be deleted')
    assert.equal(storage.removes, 0)
    assert.equal(storage.sets, 0)
    assert.equal(store.current, null)

    const loaded = await store.load()
    assert.equal(loaded.userId, original.userId)
    assert.equal(loaded.publicKey, original.publicKey)
    assert.equal(storage.sets, 0)
  })

  it('self-heals corrupt / forged entries and rotate supersedes load', async () => {
    const storage = memoryStorage()
    storage.setItem('k', '{not-json')
    const s1 = createIdentityStore({ key: 'k', storage })
    const healed = await s1.load()
    const ser = JSON.parse(storage.getItem('k'))
    assert.equal(ser.v, 1)
    // Forged: valid shape but d from another key.
    const other = await exportIdentity(await createIdentity())
    storage.setItem('k', JSON.stringify({ ...ser, d: other.d }))
    const s2 = createIdentityStore({ key: 'k', storage })
    const healed2 = await s2.load()
    assert.notEqual(healed2.userId, healed.userId)
    // Oversized entries are not parsed.
    storage.setItem('k', 'x'.repeat(1025))
    assert.ok(await createIdentityStore({ key: 'k', storage }).load())

    const s3 = createIdentityStore({ key: 'k', storage })
    const loading = s3.load()
    const rotated = await s3.rotate()
    assert.equal(await loading, rotated)
    assert.equal(s3.current, rotated)
    s3.clear()
    assert.equal(s3.current, null)
    assert.equal(storage.getItem('k'), null)
  })

  it('BIP-340: official vectors 0 and 1, an odd-Y key, and tamper rejection', () => {
    const fromHex = (h) => Uint8Array.from(Buffer.from(h, 'hex'))
    const toHex = (b) => Buffer.from(b).toString('hex')

    const sk0 = fromHex('0000000000000000000000000000000000000000000000000000000000000003')
    const pk0 = schnorrPublicKey(sk0)
    assert.equal(toHex(pk0), 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9')
    const msg0 = new Uint8Array(32)
    const sig0 = schnorrSign(msg0, sk0, new Uint8Array(32))
    assert.equal(
      toHex(sig0),
      'e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0'
    )
    assert.equal(verifySchnorr(sig0, msg0, pk0), true)

    const sk1 = fromHex('b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef')
    const pk1 = schnorrPublicKey(sk1)
    assert.equal(toHex(pk1), 'dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659')
    const msg1 = fromHex('243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89')
    const aux1 = fromHex('0000000000000000000000000000000000000000000000000000000000000001')
    const sig1 = schnorrSign(msg1, sk1, aux1)
    assert.equal(
      toHex(sig1),
      '6896bd60eeae296db48a229ff71dfe071bde413e6d43f917dc8dcf8c78de33418906d11ac976abccb20b091292bff4ea897efcb639ea871cfa95f6de339e4b0a'
    )
    assert.equal(verifySchnorr(sig1, msg1, pk1), true)

    // sk = 2: 2·G has an odd Y, so signing must negate d.
    const skOdd = fromHex('0000000000000000000000000000000000000000000000000000000000000002')
    const pkOdd = schnorrPublicKey(skOdd)
    const sigOdd = schnorrSign(msg1, skOdd)
    assert.equal(verifySchnorr(sigOdd, msg1, pkOdd), true)
    const tampered = sigOdd.slice()
    tampered[10] ^= 0xff
    assert.equal(verifySchnorr(tampered, msg1, pkOdd), false)
    const otherMsg = msg1.slice()
    otherMsg[0] ^= 1
    assert.equal(verifySchnorr(sigOdd, otherMsg, pkOdd), false)
    assert.equal(verifySchnorr(sigOdd, msg1, pk0), false)
    // Out-of-range / wrong-length inputs.
    assert.equal(verifySchnorr(sigOdd.subarray(0, 63), msg1, pkOdd), false)
    assert.equal(verifySchnorr(new Uint8Array(64).fill(0xff), msg1, pkOdd), false)
    assert.throws(() => schnorrPublicKey(new Uint8Array(32)), RangeError)
    assert.throws(
      () =>
        schnorrPublicKey(
          fromHex('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')
        ),
      RangeError
    )
    assert.throws(() => schnorrSign(new Uint8Array(31), sk0), RangeError)
  })
})

// ---------------------------------------------------------------------------------------------
// 8. Package exports
// ---------------------------------------------------------------------------------------------
describe('package exports', () => {
  const pkgUrl = new URL('../../package.json', import.meta.url)
  const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8'))
  const root = new URL('../../', import.meta.url)

  const documented = {
    '.': [
      'joinRoom',
      'generateRoomSecret',
      'defaultIceServers',
      'createIdentity',
      'createIdentityStore',
      'exportIdentity',
      'importIdentity',
      'isSerializedIdentity',
      'createChannel',
      'createCodecChannel',
      'binaryCodec',
      'jsonCodec',
      'textCodec',
      'createRpc',
      'RpcError',
      'createPeerState',
      'createBlobChannel',
      'createVoice',
      'listAudioInputs',
      'onAudioInputsChange',
      'createCamera',
      'listVideoInputs',
      'onVideoInputsChange',
      'attachVideo',
      'observeVideoView',
      'fetchTurnCredentials',
      'tabSignaling',
      'manualSignaling',
      'mqttSignaling',
      'defaultMqttRelays',
      'nostrSignaling',
      'defaultNostrRelays',
      'wsSignaling',
      'optionalWsSignaling',
      'publicSignaling',
      'combineSignaling',
      'withLocalTabs',
      'isSignal',
      'isUuid',
      'observeSignaling',
      'withLoopbackFallback'
    ],
    './room': ['joinRoom', 'generateRoomSecret', 'defaultIceServers'],
    './channel': ['createChannel', 'createCodecChannel', 'binaryCodec', 'jsonCodec', 'textCodec'],
    './rpc': ['createRpc', 'RpcError'],
    './state': ['createPeerState'],
    './blob': ['createBlobChannel'],
    './voice': ['createVoice', 'listAudioInputs', 'onAudioInputsChange'],
    './camera': [
      'createCamera',
      'listVideoInputs',
      'onVideoInputsChange',
      'attachVideo',
      'observeVideoView'
    ],
    './turn': ['fetchTurnCredentials'],
    './identity': [
      'createIdentity',
      'createIdentityStore',
      'exportIdentity',
      'importIdentity',
      'isSerializedIdentity'
    ],
    './mqtt': ['mqttSignaling', 'defaultMqttRelays'],
    './nostr': ['nostrSignaling', 'defaultNostrRelays'],
    './ws': ['wsSignaling', 'optionalWsSignaling'],
    './tabs': ['tabSignaling'],
    './manual': ['manualSignaling'],
    './combine': ['combineSignaling', 'withLocalTabs'],
    './public': ['publicSignaling'],
    './signaling': ['isSignal', 'isUuid', 'observeSignaling', 'withLoopbackFallback']
  }

  it('every export subpath resolves to existing dist files with the documented named exports', async () => {
    assert.deepEqual(Object.keys(pkg.exports).sort(), Object.keys(documented).sort())
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      assert.deepEqual(
        Object.keys(target),
        ['types', 'import'],
        `${subpath}: types must come first`
      )
      for (const file of [target.types, target.import]) {
        assert.match(file, /^\.\/dist\/[a-z-]+\.(js|d\.ts)$/)
        assert.ok(existsSync(fileURLToPath(new URL(file, root))), `${subpath} -> ${file} missing`)
      }
      const specifier = subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`
      const viaPackage = await import(specifier)
      const viaFile = await import(new URL(target.import, root).href)
      assert.equal(viaPackage, viaFile, `${specifier} must resolve to ${target.import}`)
      for (const name of documented[subpath]) {
        assert.ok(viaPackage[name] !== undefined, `${specifier} must export ${name}`)
      }
      const dts = readFileSync(new URL(target.types, root), 'utf8')
      for (const name of documented[subpath]) {
        assert.ok(new RegExp(`\\b${name}\\b`).test(dts), `${target.types} must declare ${name}`)
      }
    }
    assert.equal(pkg.main, './dist/index.js')
    assert.equal(pkg.types, './dist/index.d.ts')
  })

  it('internal modules are not reachable through exports, and the root barrel hides internals', async () => {
    const internals = [
      'listeners',
      'room-admission',
      'link-handshake',
      'local-senders',
      'remote-streams',
      'signal-cipher',
      'limits',
      'crypto',
      'peer-link',
      'bip340',
      'camera-controller',
      'video-capture',
      'video-views',
      'media-inputs'
    ]
    const targets = Object.values(pkg.exports).map((t) => t.import)
    for (const name of internals) {
      assert.ok(!targets.includes(`./dist/${name}.js`), `${name} must not be an export target`)
      for (const spec of [
        `${pkg.name}/${name}`,
        `${pkg.name}/dist/${name}.js`,
        `${pkg.name}/src/${name}.ts`
      ]) {
        await assert.rejects(import(spec), (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED', spec)
      }
    }
    await assert.rejects(
      import(`${pkg.name}/package.json`),
      (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    )
    const barrel = await import(pkg.name)
    for (const hidden of [
      'bindAbort',
      'createListeners',
      'bindRoomLifecycle',
      'isRoomClosed',
      'onRoomClose',
      'isValidCodec',
      'getRoomRemoteStreams',
      'maxPacketBytes',
      'createCameraWith',
      'cameraMaxBitrate',
      'classifyCameraError',
      'renderedFrameSize',
      'defaultCameraMediaAdapter'
    ]) {
      assert.equal(barrel[hidden], undefined, `root barrel must not expose ${hidden}`)
    }
  })
})

describe('camera subpath', () => {
  it('exposes only the public camera API', async () => {
    const camera = await import('@dimchansky/meshpost/camera')
    assert.deepEqual(Object.keys(camera).sort(), [
      'attachVideo',
      'createCamera',
      'listVideoInputs',
      'observeVideoView',
      'onVideoInputsChange'
    ])
  })
})
