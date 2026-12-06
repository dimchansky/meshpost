import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  binaryCodec,
  createChannel,
  createCodecChannel,
  jsonCodec,
  textCodec
} from '../../dist/channel.js'
import { createPeerState } from '../../dist/state.js'
import { createRpc, RpcError } from '../../dist/rpc.js'
import { createBlobChannel } from '../../dist/blob.js'
import { createListeners } from '../../dist/listeners.js'
import { createMockMesh } from './helpers/mock-room.mjs'

describe('listeners: AbortSignal fan-out and once semantics', () => {
  it('supports 25+ subscriptions on one AbortSignal and cleanly removes all on abort', () => {
    const ac = new AbortController()
    const listeners = createListeners()
    let calls = 0
    for (let i = 0; i < 30; i++) {
      listeners.add(() => calls++, { signal: ac.signal })
    }
    assert.equal(listeners.size, 30)
    listeners.fire()
    assert.equal(calls, 30)
    ac.abort()
    assert.equal(listeners.size, 0)
    listeners.fire()
    assert.equal(calls, 30)
  })
})

describe('channel & codecs: multiplexing, validation, and once-preservation', () => {
  it('isolates logical channels and preserves { once: true } on malformed frames', () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('11111111-0000-4000-8000-000000000001')
    const b = mesh.makePeer('11111111-0000-4000-8000-000000000002')
    mesh.connect(a.room.id, b.room.id)

    const isMsg = (v) => typeof v === 'object' && v !== null && typeof v.n === 'number'
    const chA = createCodecChannel(a.room, 'nums', jsonCodec(isMsg), { delivery: 'reliable' })
    const rawA = createChannel(a.room, 'nums', { delivery: 'reliable' })
    const chB = createCodecChannel(b.room, 'nums', jsonCodec(isMsg), { delivery: 'reliable' })
    const otherB = createCodecChannel(b.room, 'other', textCodec, { delivery: 'reliable' })

    const got = []
    const otherGot = []
    chB.onMessage((from, val) => got.push([from, val]), { once: true })
    otherB.onMessage((from, val) => otherGot.push([from, val]))

    // Malformed JSON and schema-violating frames must not consume { once: true }
    rawA.send(new TextEncoder().encode('{bad json'))
    rawA.send(new TextEncoder().encode(JSON.stringify({ n: 'wrong-type' })))
    assert.equal(got.length, 0)

    // Valid frame delivers once and unsubscribes
    chA.send({ n: 42 })
    chA.send({ n: 99 })
    assert.deepEqual(got, [[a.room.id, { n: 42 }]])
    assert.deepEqual(otherGot, [])

    // Strict textCodec rejects invalid UTF-8
    assert.throws(() => textCodec.decode(new Uint8Array([0xff, 0xfe])))
    // binaryCodec is identity
    const raw = new Uint8Array([1, 2, 3])
    assert.equal(binaryCodec.encode(raw), raw)
    assert.equal(binaryCodec.decode(raw), raw)
  })

  it('exposes exact maxPayloadBytes accounting for ASCII and multi-byte UTF-8 channel names', () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('11111111-0000-4000-8000-000000000011')

    const ascii = createChannel(a.room, 'chat')
    assert.equal(ascii.maxPayloadBytes, 16 * 1024 - 1 - 4)

    // 'привет' is 12 UTF-8 bytes (6 Cyrillic chars * 2 bytes each)
    const utf8 = createCodecChannel(a.room, 'привет', textCodec)
    assert.equal(utf8.maxPayloadBytes, 16 * 1024 - 1 - 12)

    // 64-byte max channel name leaves 16384 - 65 = 16319 usable bytes
    const maxName = 'a'.repeat(64)
    const maxCh = createChannel(a.room, maxName)
    assert.equal(maxCh.maxPayloadBytes, 16 * 1024 - 65)
  })
})

describe('createPeerState: hydration, u32 ordering, coalesce, and reason', () => {
  it('hydrates late joiners, coalesces busy updates on drain, and distinguishes clear vs leave', () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('22222222-0000-4000-8000-000000000001')
    const b = mesh.makePeer('22222222-0000-4000-8000-000000000002')

    const stateA = createPeerState(a.room, 'presence', { initial: { name: 'Alice' } })
    const stateB = createPeerState(b.room, 'presence')
    const events = []
    stateB.onChange((peerId, next, prev, reason) => events.push({ peerId, next, prev, reason }))

    // Late join triggers automatic reliable hydration of initial state
    mesh.connect(a.room.id, b.room.id)
    assert.deepEqual(stateB.get(a.room.id), { name: 'Alice' })
    assert.equal(events.at(-1).reason, 'set')

    // Backpressure coalescing: only the latest state flushes on drain
    a.setBusy(b.room.id, 'reliable', true)
    assert.equal(stateA.set({ name: 'Alice-2' }).get(b.room.id), 'busy')
    assert.equal(stateA.set({ name: 'Alice-3' }).get(b.room.id), 'busy')
    assert.deepEqual(stateB.get(a.room.id), { name: 'Alice' })

    a.setBusy(b.room.id, 'reliable', false)
    assert.deepEqual(stateB.get(a.room.id), { name: 'Alice-3' })

    // Explicit clear emits reason 'clear'
    stateA.clear()
    assert.equal(stateB.get(a.room.id), undefined)
    assert.equal(events.at(-1).reason, 'clear')
    assert.deepEqual(events.at(-1).prev, { name: 'Alice-3' })

    // Set again then disconnect emits reason 'leave'
    stateA.set({ name: 'Alice-4' })
    mesh.disconnect(a.room.id, b.room.id)
    assert.equal(stateB.get(a.room.id), undefined)
    assert.equal(events.at(-1).reason, 'leave')
    assert.deepEqual(events.at(-1).prev, { name: 'Alice-4' })
  })
})

describe('createRpc: typed calls, error matrix, anti-spoofing, and limits', () => {
  it('handles calls, rejects unhandled/remote-error/aborted/disconnected/closed, and blocks spoofing', async () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('33333333-0000-4000-8000-000000000001')
    const b = mesh.makePeer('33333333-0000-4000-8000-000000000002')
    const c = mesh.makePeer('33333333-0000-4000-8000-000000000003')
    mesh.connect(a.room.id, b.room.id)
    mesh.connect(a.room.id, c.room.id)

    const rpcA = createRpc(a.room, 'math', { timeoutMs: 2_000 })
    const rpcB = createRpc(b.room, 'math')

    // Unhandled peer
    await assert.rejects(
      () => rpcA.call(b.room.id, { op: 'add', x: 1, y: 2 }),
      (err) => err instanceof RpcError && err.code === 'unhandled'
    )

    // Handler registered (and duplicate handler throws)
    let resolveSlow
    rpcB.handle(async (_from, req) => {
      if (req.op === 'fail') throw new Error('boom')
      if (req.op === 'slow') return await new Promise((r) => (resolveSlow = r))
      return { sum: req.x + req.y }
    })
    assert.throws(() => rpcB.handle(() => ({ sum: 0 })))

    // Happy path
    assert.deepEqual(await rpcA.call(b.room.id, { op: 'add', x: 20, y: 22 }), { sum: 42 })

    // Remote error
    await assert.rejects(
      () => rpcA.call(b.room.id, { op: 'fail' }),
      (err) =>
        err instanceof RpcError && err.code === 'remote-error' && err.message.includes('boom')
    )

    // Anti-spoofing: peer C tries to forge RES_OK for peer A's pending call to peer B
    const slowPromise = rpcA.call(b.room.id, { op: 'slow' })
    const rawC = createChannel(c.room, 'math', { delivery: 'reliable' })
    const fakeBody = new TextEncoder().encode(JSON.stringify({ sum: 9999 }))
    const spoof = new Uint8Array(5 + fakeBody.length)
    spoof[0] = 0x02 // RES_OK
    new DataView(spoof.buffer).setUint32(1, 4, false) // reqId 4
    spoof.set(fakeBody, 5)
    rawC.send(spoof, { to: a.room.id })

    // Real peer B still resolves the genuine response
    resolveSlow({ sum: 7 })
    assert.deepEqual(await slowPromise, { sum: 7 })

    // Aborted call
    const ac = new AbortController()
    const abortedPromise = rpcA.call(b.room.id, { op: 'slow' }, { signal: ac.signal })
    ac.abort()
    await assert.rejects(
      () => abortedPromise,
      (err) => err instanceof RpcError && err.code === 'aborted'
    )

    // Disconnected peer rejects pending call
    const discPromise = rpcA.call(b.room.id, { op: 'slow' })
    mesh.disconnect(a.room.id, b.room.id)
    await assert.rejects(
      () => discPromise,
      (err) => err instanceof RpcError && err.code === 'disconnected'
    )

    // Unavailable peer
    await assert.rejects(
      () => rpcA.call(b.room.id, { op: 'add', x: 1, y: 1 }),
      (err) => err instanceof RpcError && err.code === 'unavailable'
    )

    // Closing endpoint rejects future calls
    rpcA.close()
    await assert.rejects(
      () => rpcA.call(c.room.id, { op: 'add', x: 1, y: 1 }),
      (err) => err instanceof RpcError && err.code === 'closed'
    )
  })
})

describe('createBlobChannel: chunking, drain pacing, abort, and bounds', () => {
  it('transfers 0-byte and multi-chunk blobs with per-peer drain pacing and progress', async () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('44444444-0000-4000-8000-000000000001')
    const b = mesh.makePeer('44444444-0000-4000-8000-000000000002')
    mesh.connect(a.room.id, b.room.id)

    const blobA = createBlobChannel(a.room, 'files', { chunkSize: 1024 })
    const blobB = createBlobChannel(b.room, 'files', { maxReceiveBytes: 64 * 1024 })

    const received = []
    const rxProgress = []
    blobB.onBlob((from, bytes) => received.push([from, bytes]))
    blobB.onProgress((_from, p) => rxProgress.push(p.receivedBytes))

    // 0-byte blob
    const emptyRes = await blobA.send(new Uint8Array(0))
    assert.equal(emptyRes.get(b.room.id), 'sent')
    assert.equal(received.length, 1)
    assert.equal(received[0][1].byteLength, 0)

    // 8 KiB blob paused mid-transfer with 'busy', then drained
    const payload = new Uint8Array(8192)
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff
    a.setBusy(b.room.id, 'reliable', true)
    const txProgress = []
    const sendPromise = blobA.send(payload, {
      onProgress: (_id, sent) => txProgress.push(sent)
    })
    await Promise.resolve()
    a.setBusy(b.room.id, 'reliable', false)
    const res = await sendPromise
    assert.equal(res.get(b.room.id), 'sent')
    assert.equal(received.length, 2)
    assert.deepEqual(received[1][1], payload)
    assert.equal(txProgress.at(-1), 8192)
    assert.equal(rxProgress.at(-1), 8192)
  })

  it('rejects oversized blobs without OOM and supports AbortSignal cancellation', async () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('44444444-0000-4000-8000-000000000003')
    const b = mesh.makePeer('44444444-0000-4000-8000-000000000004')
    mesh.connect(a.room.id, b.room.id)

    const blobA = createBlobChannel(a.room, 'files', { chunkSize: 512 })
    const blobB = createBlobChannel(b.room, 'files', { maxReceiveBytes: 1024 })
    const received = []
    blobB.onBlob((_from, bytes) => received.push(bytes))

    // Exceeds receiver's maxReceiveBytes -> receiver drops cleanly
    await blobA.send(new Uint8Array(2048))
    assert.equal(received.length, 0)

    // Abort mid-transfer when paused on backpressure
    a.setBusy(b.room.id, 'reliable', true)
    const ac = new AbortController()
    const aborted = blobA.send(new Uint8Array(1000), { signal: ac.signal })
    ac.abort()
    const status = await aborted
    assert.equal(status.get(b.room.id), 'aborted')
    assert.equal(received.length, 0)
  })

  it('validates room capabilities upfront and respects channel.maxPayloadBytes for chunkSize', () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('44444444-0000-4000-8000-000000000005')

    assert.throws(() => createBlobChannel(null, 'files'), TypeError)
    assert.throws(
      () => createBlobChannel({ send: () => new Map(), onPacket: () => () => {} }, 'files'),
      TypeError
    )

    const ch = createChannel(a.room, 'привет', { delivery: 'reliable' })
    const maxAllowedChunk = ch.maxPayloadBytes - 9 // startHeaderBytes
    assert.doesNotThrow(() => createBlobChannel(a.room, 'привет', { chunkSize: maxAllowedChunk }))
    assert.throws(
      () => createBlobChannel(a.room, 'привет', { chunkSize: maxAllowedChunk + 1 }),
      RangeError
    )
  })
})

describe('bindRoomLifecycle: automatic close on room.leave() and already-closed rooms', () => {
  it('closes PeerState, RpcEndpoint, and BlobChannel when a mock room leaves (and handles already-closed rooms)', async () => {
    const mesh = createMockMesh()
    const a = mesh.makePeer('55555555-0000-4000-8000-000000000001')
    const b = mesh.makePeer('55555555-0000-4000-8000-000000000002')
    mesh.connect(a.room.id, b.room.id)

    const stateA = createPeerState(a.room, 'pos', { initial: { x: 1 } })
    const rpcA = createRpc(a.room, 'ping', { timeoutMs: 5_000 })
    const rpcB = createRpc(b.room, 'ping')
    rpcB.handle(() => new Promise(() => {})) // never resolves
    const blobA = createBlobChannel(a.room, 'bin', { chunkSize: 512 })

    const pendingRpc = rpcA.call(b.room.id, { hello: true })
    a.setBusy(b.room.id, 'reliable', true)
    const pendingBlob = blobA.send(new Uint8Array(1024))
    await Promise.resolve()

    // Leaving room triggers bindRoomLifecycle teardown across all three protocols
    a.room.leave()

    await assert.rejects(
      () => pendingRpc,
      (err) => err instanceof RpcError && err.code === 'closed'
    )
    const blobRes = await pendingBlob
    assert.equal(blobRes.get(b.room.id), 'aborted')

    assert.throws(() => stateA.set({ x: 2 }), /closed/)
    assert.throws(() => stateA.clear(), /closed/)
    await assert.rejects(
      () => rpcA.call(b.room.id, { hello: true }),
      (err) => err instanceof RpcError && err.code === 'closed'
    )
    await assert.rejects(() => blobA.send(new Uint8Array(4)), /closed/)

    // Idempotent close() after room.leave()
    assert.doesNotThrow(() => {
      stateA.close()
      rpcA.close()
      blobA.close()
    })

    // Constructing helpers on an already-closed room starts closed immediately
    const lateState = createPeerState(a.room, 'late', { initial: { x: 9 } })
    assert.deepEqual(lateState.getSelf(), { x: 9 })
    assert.throws(() => lateState.set({ x: 10 }), /closed/)

    const lateRpc = createRpc(a.room, 'late-rpc')
    await assert.rejects(
      () => lateRpc.call(b.room.id, {}),
      (err) => err instanceof RpcError && err.code === 'closed'
    )

    const lateBlob = createBlobChannel(a.room, 'late-blob')
    await assert.rejects(() => lateBlob.send(new Uint8Array(1)), /closed/)
  })
})
