// The room crypto context (one PBKDF2 pass per joinRoom()) must be shared with adapters even when
// a wrapper copies the Discovery object, and any separately derived context must be disposed.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { acquireRoomCrypto, attachRoomCrypto, createRoomCrypto } from '../../dist/crypto.js'

const discovery = (extra = {}) => ({
  appId: 'app',
  room: 'room',
  self: '11111111-0000-4000-8000-000000000001',
  password: 'correct horse battery staple',
  roster() {},
  receive() {},
  status() {},
  ...extra
})

describe('Room crypto sharing through Discovery', () => {
  it('survives object spread in adapter wrappers and is never disposed by a lease', () => {
    const root = discovery()
    const shared = createRoomCrypto(root.password, root.appId, root.room)
    attachRoomCrypto(root, shared)
    const wrapped = { ...root, receive() {} }
    const lease = acquireRoomCrypto(wrapped)
    // A facade over the shared context (no new PBKDF2 pass): it mirrors its lifecycle.
    assert.ok(lease.roomCrypto && lease.roomCrypto !== shared)
    assert.equal(acquireRoomCrypto({ ...wrapped }).roomCrypto, lease.roomCrypto)
    lease.release()
    assert.equal(shared.isDisposed(), false)
    shared.dispose()
    assert.equal(lease.roomCrypto.isDisposed(), true)
  })

  it('derives and disposes a private context for an appId override or a bare discovery', () => {
    const root = discovery()
    const shared = createRoomCrypto(root.password, root.appId, root.room)
    attachRoomCrypto(root, shared)
    const facade = acquireRoomCrypto(root).roomCrypto
    for (const lease of [acquireRoomCrypto(root, 'other-app'), acquireRoomCrypto(discovery())]) {
      assert.ok(lease.roomCrypto && lease.roomCrypto !== shared && lease.roomCrypto !== facade)
      lease.release()
      assert.equal(lease.roomCrypto.isDisposed(), true)
    }
    assert.equal(shared.isDisposed(), false)
    shared.dispose()
  })

  it('never hands the shared context to a wrapper that overrides the password, and cannot be disposed through it', () => {
    const root = discovery()
    const shared = createRoomCrypto(root.password, root.appId, root.room)
    attachRoomCrypto(root, shared)
    const other = acquireRoomCrypto({ ...root, password: 'a different room password' })
    assert.ok(other.roomCrypto)
    other.release()
    assert.equal(other.roomCrypto.isDisposed(), true)
    const lease = acquireRoomCrypto({ ...root })
    lease.roomCrypto.dispose()
    assert.equal(shared.isDisposed(), false)
    shared.dispose()
    assert.equal(lease.roomCrypto.isDisposed(), true)
  })

  it('returns no context without a password', () => {
    const { password, ...open } = discovery()
    void password
    assert.equal(acquireRoomCrypto(open).roomCrypto, undefined)
  })
})
