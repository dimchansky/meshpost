import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createIdentity,
  createIdentityStore,
  exportIdentity,
  importIdentity,
  isSerializedIdentity
} from '../../dist/identity.js'
import { schnorrPublicKey, schnorrSign, verifySchnorr } from '../../dist/bip340.js'

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  }
}

describe('identity: create, export, import, and self-verification', () => {
  it('round-trips extractable identity and derives deterministic 22-char userId', async () => {
    const id = await createIdentity()
    assert.match(id.userId, /^[A-Za-z0-9_-]{22}$/)
    assert.match(id.publicKey, /^[A-Za-z0-9_-]{87}$/)

    const serialized = await exportIdentity(id)
    assert.equal(isSerializedIdentity(serialized), true)
    assert.equal(serialized.v, 1)
    assert.equal(serialized.crv, 'P-256')

    const restored = await importIdentity(serialized)
    assert.equal(restored.userId, id.userId)
    assert.equal(restored.publicKey, id.publicKey)
  })

  it('rejects exportIdentity on non-extractable identity', async () => {
    const id = await createIdentity({ extractable: false })
    assert.match(id.userId, /^[A-Za-z0-9_-]{22}$/)
    await assert.rejects(() => exportIdentity(id))
  })

  it('rejects tampered public coordinates mismatched against private scalar d', async () => {
    const a = await exportIdentity(await createIdentity())
    const b = await exportIdentity(await createIdentity())
    const tampered = { ...a, x: b.x, y: b.y }
    assert.equal(isSerializedIdentity(tampered), true)
    await assert.rejects(() => importIdentity(tampered))
  })

  it('rejects invalid serialized identity shapes', async () => {
    assert.equal(isSerializedIdentity(null), false)
    assert.equal(isSerializedIdentity({ v: 2, crv: 'P-256', x: 'a', y: 'b', d: 'c' }), false)
    assert.equal(isSerializedIdentity({ v: 1, crv: 'P-384', x: 'a', y: 'b', d: 'c' }), false)
    await assert.rejects(() => importIdentity({ v: 1, crv: 'P-256', x: 'bad', y: 'bad', d: 'bad' }))
  })
})

describe('createIdentityStore: persistence, coalescing, rotation, and resilience', () => {
  it('tracks current synchronously, coalesces concurrent loads, and persists across instances', async () => {
    const storage = createMemoryStorage()
    const storeA = createIdentityStore({ key: 'test:id', storage })
    assert.equal(storeA.current, null)

    const [p1, p2] = await Promise.all([storeA.load(), storeA.load()])
    assert.equal(p1, p2)
    assert.equal(storeA.current, p1)
    assert.equal(storage.map.has('test:id'), true)

    const storeB = createIdentityStore({ key: 'test:id', storage })
    const loaded = await storeB.load()
    assert.equal(loaded.userId, p1.userId)
    assert.equal(storeB.current?.userId, p1.userId)
  })

  it('supersedes in-flight load when rotate() or clear() is called', async () => {
    const storage = createMemoryStorage()
    const store = createIdentityStore({ key: 'test:race', storage })
    const firstLoad = store.load()
    const rotated = await store.rotate()
    await firstLoad
    assert.equal(store.current, rotated)

    store.clear()
    assert.equal(store.current, null)
    assert.equal(storage.map.has('test:race'), false)
  })

  it('self-heals corrupt and oversized storage entries', async () => {
    const storage = createMemoryStorage()
    storage.setItem('test:corrupt', '{not-json')
    const store1 = createIdentityStore({ key: 'test:corrupt', storage })
    const healed1 = await store1.load()
    assert.match(healed1.userId, /^[A-Za-z0-9_-]{22}$/)
    assert.equal(isSerializedIdentity(JSON.parse(storage.getItem('test:corrupt'))), true)

    storage.setItem('test:oversized', 'x'.repeat(2048))
    const store2 = createIdentityStore({ key: 'test:oversized', storage })
    const healed2 = await store2.load()
    assert.match(healed2.userId, /^[A-Za-z0-9_-]{22}$/)
  })

  it('degrades cleanly on throwing storage and supports ephemeral storage: null', async () => {
    const throwingStorage = {
      getItem() {
        throw new Error('SecurityError')
      },
      setItem() {
        throw new Error('SecurityError')
      },
      removeItem() {
        throw new Error('SecurityError')
      }
    }
    const store = createIdentityStore({ key: 'test:sec', storage: throwingStorage })
    const id = await store.load()
    assert.equal(store.current, id)
    store.clear()
    assert.equal(store.current, null)

    const ephemeral = createIdentityStore({ key: 'test:mem', storage: null })
    const memId = await ephemeral.load()
    assert.equal(await ephemeral.load(), memId)
  })
})

describe('bip340: pure-TS secp256k1 Schnorr signatures', () => {
  it('signs and verifies 32-byte messages and rejects tampered signatures or keys', () => {
    const priv = new Uint8Array(32)
    priv[31] = 7
    const pub = schnorrPublicKey(priv)
    assert.equal(pub.byteLength, 32)

    const msg = new Uint8Array(32).fill(0x42)
    const sig = schnorrSign(msg, priv)
    assert.equal(sig.byteLength, 64)
    assert.equal(verifySchnorr(sig, msg, pub), true)

    const badMsg = msg.slice()
    badMsg[0] ^= 1
    assert.equal(verifySchnorr(sig, badMsg, pub), false)

    const badSig = sig.slice()
    badSig[63] ^= 1
    assert.equal(verifySchnorr(badSig, msg, pub), false)

    assert.equal(verifySchnorr(new Uint8Array(63), msg, pub), false)
    assert.equal(verifySchnorr(sig, msg, new Uint8Array(31)), false)
  })
})
