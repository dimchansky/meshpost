import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  decodeInvite,
  encodeInvite,
  generatePassword,
  loadSavedTurn,
  loadSession,
  normalizeRoomConfig,
  saveSession,
  validateRelayUrl,
  validateRoomName
} from '../src/lib/session'

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k)
  }
}

const encC = (obj: unknown) =>
  new URLSearchParams('c=' + Buffer.from(JSON.stringify(obj)).toString('base64url'))

afterEach(() => vi.unstubAllGlobals())

describe('session: passwords and room names', () => {
  it('generates distinct 128-bit base64url passwords', () => {
    const a = generatePassword()
    const b = generatePassword()
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(a).not.toBe(b)
    expect(Buffer.from(a, 'base64url').byteLength).toBe(16)
  })

  it('validates room names', () => {
    expect(() => validateRoomName('bad room!')).toThrow()
    expect(validateRoomName('alpha_1-ok')).toBe('alpha_1-ok')
  })
})

describe('session: RoomConfig normalization', () => {
  it('rejects out-of-bounds fields', () => {
    expect(normalizeRoomConfig({ room: 'bad space' })).toBeNull()
    expect(normalizeRoomConfig({ room: 'ok', relay: 'x'.repeat(257) })).toBeNull()
    expect(normalizeRoomConfig({ room: 'room-1', pass: null })).toBeNull()
    expect(normalizeRoomConfig({ room: 'room-1', pass: '   ' })).toBeNull()
    expect(normalizeRoomConfig({ room: 'room-1', privateTopic: true })).toBeNull()
    expect(normalizeRoomConfig({ room: 'room-1', pass: '', privateTopic: true })).toBeNull()
    expect(
      normalizeRoomConfig({ room: 'room-1', turnKey: 'k'.repeat(129), turnUrl: 'x' })
    ).toBeNull()
  })

  it('strips network-only fields in manual mode', () => {
    const cfg = normalizeRoomConfig({
      room: 'offline-1',
      pass: 'secret',
      privateTopic: true,
      publicTransport: 'nostr',
      mode: 'manual',
      wsUrl: 'wss://relay.example/ws',
      turnUrl: 'https://turn.example',
      turnKey: 'k'
    })
    expect(cfg).toMatchObject({
      mode: 'manual',
      privateTopic: false,
      publicTransport: 'auto',
      wsUrl: '',
      turnUrl: '',
      turnKey: ''
    })
  })

  it('keeps passwords verbatim (no trimming)', () => {
    expect(normalizeRoomConfig({ room: 'r', pass: ' edge-pass ' })?.pass).toBe(' edge-pass ')
  })
})

describe('session: invites', () => {
  it('round-trips a compact #c= invite', () => {
    const hash = encodeInvite({
      room: 'room-42',
      pass: 'pw123',
      privateTopic: true,
      publicTransport: 'nostr',
      wsUrl: 'wss://ws.example/ws',
      turnUrl: 'https://turn.example/cred',
      turnKey: 'tok'
    })
    expect(hash.startsWith('c=')).toBe(true)
    const decoded = decodeInvite(new URLSearchParams(hash))
    expect(decoded).toMatchObject({
      room: 'room-42',
      pass: 'pw123',
      hasRoom: true,
      hasPass: true,
      privateTopic: true,
      publicTransport: 'nostr',
      wsUrl: 'wss://ws.example/ws',
      hasTurn: true,
      turnKey: 'tok'
    })
  })

  it('fails closed on malformed or contradictory invites', () => {
    expect(decodeInvite(new URLSearchParams('c=!!!bad!!!'))).toBeNull()
    expect(decodeInvite(new URLSearchParams('c=' + 'a'.repeat(2049)))).toBeNull()
    expect(decodeInvite(encC({ r: 'room-1', p: null }))).toBeNull()
    expect(decodeInvite(encC({ r: 'room-1', p: '' }))).toBeNull()
    expect(decodeInvite(encC({ r: 'room-1', p: '   ' }))).toBeNull()
    expect(decodeInvite(encC({ r: 'room-1', pt: 1 }))).toBeNull()
    expect(decodeInvite(encC({ r: 'room-1', pt: 2, p: 'x' }))).toBeNull()
    expect(decodeInvite(encC({ r: 'room-1', p: 'sec', pt: 1, m: 'manual' }))).toBeNull()
    expect(decodeInvite(new URLSearchParams({ room: 'room-1', pass: '' }))).toBeNull()
    expect(decodeInvite(new URLSearchParams({ room: 'room-1', pass: '   ' }))).toBeNull()
  })

  it('parses legacy params and drops oversized relays', () => {
    const legacy = decodeInvite(new URLSearchParams({ room: 'r1', pass: 'p', relay: 'wss://a/' }))
    expect(legacy).toMatchObject({ room: 'r1', pass: 'p', privateTopic: true, relay: 'wss://a/' })
    const long = decodeInvite(
      new URLSearchParams({ room: 'r1', relay: 'wss://a.example/' + 'x'.repeat(300) })
    )
    expect(long?.relay).toBeUndefined()
    expect(decodeInvite(new URLSearchParams('mode=manual'))).toMatchObject({
      mode: 'manual',
      hasRoom: false
    })
  })
})

describe('session: saved state', () => {
  it('corrupted saved sessions clear themselves and never open an unprotected room', () => {
    const ss = memoryStorage()
    vi.stubGlobal('sessionStorage', ss)
    for (const bad of [
      JSON.stringify({ room: 'saved-1', pass: null }),
      JSON.stringify({ room: 'saved-1', pass: '   ' }),
      JSON.stringify({ room: 'saved-1', privateTopic: true }),
      '{not-json'
    ]) {
      ss.setItem('meshpost-session', bad)
      expect(loadSession()).toBeNull()
      expect(ss.getItem('meshpost-session')).toBeNull()
    }
    saveSession({ room: 'ok-room', pass: 'pw', privateTopic: true })
    expect(loadSession()).toMatchObject({ room: 'ok-room', pass: 'pw', privateTopic: true })
  })

  it('validates the remembered TURN settings', () => {
    const ls = memoryStorage()
    vi.stubGlobal('localStorage', ls)
    ls.setItem('meshpost-turn', JSON.stringify({ url: 'https://t', key: 'k' }))
    expect(loadSavedTurn()).toEqual({ url: 'https://t', key: 'k' })
    ls.setItem('meshpost-turn', JSON.stringify({ url: '', key: 'k' }))
    expect(loadSavedTurn()).toBeNull()
    expect(ls.getItem('meshpost-turn')).toBeNull()
  })
})

describe('session: relay URLs', () => {
  it('allows wss:// and ws://localhost only, without credentials or fragments', () => {
    expect(validateRelayUrl('wss://relay.example/ws')).toBe('wss://relay.example/ws')
    expect(validateRelayUrl('ws://localhost:8080/ws')).toBe('ws://localhost:8080/ws')
    expect(() => validateRelayUrl('ws://evil.example/ws')).toThrow()
    expect(() => validateRelayUrl('wss://u:p@relay.example/ws')).toThrow()
    expect(() => validateRelayUrl('wss://relay.example/ws#frag')).toThrow()
  })
})
