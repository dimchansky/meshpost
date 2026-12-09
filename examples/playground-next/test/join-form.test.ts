import { describe, expect, it } from 'vitest'
import {
  advancedConfigured,
  buildJoinRequest,
  fillForm,
  insecureBlockedMessage,
  inviteUrl,
  privateTopicAllowed,
  securityBadge,
  type FillOptions,
  type JoinFormState
} from '../src/lib/joinForm'
import { manualAcceptError } from '../src/lib/manualText'
import { decodeInvite, encodeInvite, type RoomConfig } from '../src/lib/session'

const opts = (o: Partial<FillOptions> = {}): FillOptions => ({
  name: 'Ann',
  secure: true,
  generatePassword: () => 'GENERATED-secret-0001',
  randomRoom: () => 'room-rand',
  savedTurn: null,
  ...o
})
const config = (c: Partial<RoomConfig> = {}): RoomConfig => ({
  room: 'r1',
  pass: '',
  privateTopic: false,
  publicTransport: 'auto',
  wsUrl: '',
  turnUrl: '',
  turnKey: '',
  ...c
})
const invite = (c: Partial<RoomConfig>, flags: { hasPass?: boolean } = {}) => ({
  ...config(c),
  hasRoom: true,
  hasPass: flags.hasPass ?? Boolean(c.pass),
  hasTurn: Boolean(c.turnUrl)
})
const form = (f: Partial<JoinFormState> = {}): JoinFormState => ({
  ...fillForm(null, opts()).form,
  ...f
})

describe('fillForm', () => {
  it('starts a new room with a random name, a strong password and private topic', () => {
    const { form: f, blocked } = fillForm(null, opts())
    expect(blocked).toBeNull()
    expect(f).toMatchObject({
      name: 'Ann',
      room: 'room-rand',
      pass: 'GENERATED-secret-0001',
      privateTopic: true,
      manual: false,
      relay: null
    })
  })

  it('does not invent a password without Web Crypto', () => {
    expect(fillForm(null, opts({ secure: false })).form.pass).toBe('')
  })

  it('keeps an open invite open and a protected invite protected', () => {
    expect(fillForm(invite({}), opts({ generatePassword: null })).form.pass).toBe('')
    const p = fillForm(invite({ pass: 'pw', privateTopic: false }), opts()).form
    expect(p).toMatchObject({ pass: 'pw', privateTopic: false })
  })

  it('fails closed for a protected room on an insecure origin', () => {
    const r = fillForm(invite({ pass: 'pw' }), opts({ secure: false }))
    expect(r.blocked).toBe(insecureBlockedMessage)
    expect(r.form.pass).toBe('pw')
  })

  it('never mixes an invite TURN url with a remembered key', () => {
    const savedTurn = { url: 'https://saved.example', key: 'saved-key' }
    const r = fillForm(invite({ turnUrl: 'https://inv.example', turnKey: '' }), opts({ savedTurn }))
    expect(r.form).toMatchObject({
      turnUrl: 'https://inv.example',
      turnKey: '',
      rememberTurn: false
    })
  })

  it('uses remembered TURN only for a new room of your own', () => {
    const savedTurn = { url: 'https://saved.example', key: 'k' }
    expect(fillForm(null, opts({ savedTurn })).form).toMatchObject({
      turnUrl: 'https://saved.example',
      turnKey: 'k',
      rememberTurn: true
    })
    expect(fillForm(invite({}), opts({ savedTurn })).form.turnUrl).toBe('')
    expect(fillForm(config(), opts({ savedTurn })).form).toMatchObject({
      turnUrl: '',
      rememberTurn: false
    })
  })

  it('marks remember when the carried TURN matches what is saved', () => {
    const savedTurn = { url: 'https://t.example', key: 'k' }
    const r = fillForm(config({ turnUrl: 'https://t.example', turnKey: 'k' }), opts({ savedTurn }))
    expect(r.form.rememberTurn).toBe(true)
  })

  it('clears relay-only settings in offline mode but keeps the relay override', () => {
    const r = fillForm(
      invite({ mode: 'manual', pass: 'pw', relay: 'wss://relay.example' }),
      opts({ savedTurn: { url: 'https://t', key: '' } })
    )
    expect(r.form).toMatchObject({
      manual: true,
      pass: 'pw',
      turnUrl: '',
      wsUrl: '',
      publicTransport: 'auto',
      relay: 'wss://relay.example'
    })
  })
})

describe('form rules', () => {
  it('allows private topic only with a real password, online, on a secure origin', () => {
    expect(privateTopicAllowed(form({ pass: 'pw' }), true)).toBe(true)
    expect(privateTopicAllowed(form({ pass: '' }), true)).toBe(false)
    expect(privateTopicAllowed(form({ pass: '   ' }), true)).toBe(false)
    expect(privateTopicAllowed(form({ pass: 'pw', manual: true }), true)).toBe(false)
    expect(privateTopicAllowed(form({ pass: 'pw' }), false)).toBe(false)
  })

  it('reports advanced settings that differ from the defaults', () => {
    expect(advancedConfigured(form({ pass: 'pw' }), true)).toBe(false)
    expect(advancedConfigured(form({ pass: 'pw', privateTopic: false }), true)).toBe(true)
    expect(advancedConfigured(form({ pass: '', privateTopic: false }), true)).toBe(false)
    expect(advancedConfigured(form({ publicTransport: 'nostr' }), true)).toBe(true)
    expect(advancedConfigured(form({ wsUrl: ' wss://x ' }), true)).toBe(true)
    expect(advancedConfigured(form({ turnUrl: 'https://t' }), true)).toBe(true)
    expect(advancedConfigured(form({ relay: 'wss://r' }), true)).toBe(true)
  })

  it('labels room security', () => {
    expect(securityBadge(config())).toBe('Open room')
    expect(securityBadge(config({ pass: 'p' }))).toBe('E2E encrypted')
    expect(securityBadge(config({ pass: 'p', privateTopic: true }))).toBe('E2E · Private')
    expect(securityBadge(config({ pass: 'p', mode: 'manual' }))).toBe('Offline mode')
  })
})

describe('buildJoinRequest', () => {
  it('strips control, bidi and zero-width characters from names', () => {
    expect(buildJoinRequest(form({ name: 'a\u200bb\u2066c\nd\u0007' }), true).name).toBe('a b c d')
  })

  it('never cuts an emoji in half when trimming a name to 24 characters', () => {
    const name = buildJoinRequest(form({ name: 'a'.repeat(23) + '😀😀' }), true).name
    expect(Array.from(name)).toHaveLength(24)
    expect(name.endsWith('😀')).toBe(true)
  })

  it('builds the config and sanitises the name', () => {
    const r = buildJoinRequest(form({ name: ' Bob‮ ', room: ' r-2 ', pass: 'pw' }), true)
    expect(r.name).toBe('Bob')
    expect(r.config).toMatchObject({ room: 'r-2', pass: 'pw', privateTopic: true })
  })

  it('keeps the exact password string (no trimming) so both sides derive the same keys', () => {
    expect(buildJoinRequest(form({ pass: ' pw ' }), true).config.pass).toBe(' pw ')
  })

  it('rejects bad input with readable messages', () => {
    expect(() => buildJoinRequest(form({ room: 'bad room' }), true)).toThrow(/Room name/)
    expect(() => buildJoinRequest(form({ pass: '   ' }), true)).toThrow(/only spaces/)
    expect(() => buildJoinRequest(form({ pass: 'pw' }), false)).toThrow(/HTTPS or localhost/)
    expect(() => buildJoinRequest(form({ wsUrl: 'http://x.example/ws' }), true)).toThrow(/wss:/)
    expect(() => buildJoinRequest(form({ wsUrl: 'nope' }), true)).toThrow(/valid wss/)
    expect(() => buildJoinRequest(form({ wsUrl: 'wss://u:p@x.example/ws' }), true)).toThrow(
      /credentials/
    )
    expect(() => buildJoinRequest(form({ relay: 'wss://x.example/#f' }), true)).toThrow(
      /^Relay URL/
    )
    expect(() => buildJoinRequest(form({ turnUrl: 'turn:t.example' }), true)).toThrow(/https/)
    expect(() => buildJoinRequest(form({ turnUrl: 'http://t.example' }), true)).toThrow(/https/)
  })

  it('accepts loopback test endpoints', () => {
    const r = buildJoinRequest(
      form({ wsUrl: 'ws://localhost:8787/ws', turnUrl: 'http://127.0.0.1:9000' }),
      true
    )
    expect(r.config).toMatchObject({
      wsUrl: 'ws://localhost:8787/ws',
      turnUrl: 'http://127.0.0.1:9000'
    })
  })

  it('drops private topic without a password and online-only settings in offline mode', () => {
    expect(buildJoinRequest(form({ pass: '', privateTopic: true }), true).config.privateTopic).toBe(
      false
    )
    const r = buildJoinRequest(
      form({
        manual: true,
        pass: 'pw',
        wsUrl: 'wss://x',
        turnUrl: 'https://t',
        rememberTurn: true
      }),
      true
    )
    expect(r.config).toMatchObject({ mode: 'manual', wsUrl: '', turnUrl: '', privateTopic: false })
    expect(r.rememberTurn).toBe(false)
  })

  it('round-trips through an invite link', () => {
    const f = form({
      room: 'team',
      pass: 'pw',
      privateTopic: false,
      publicTransport: 'mqtt',
      turnUrl: 'https://t.example',
      turnKey: 'key',
      relay: 'wss://relay.example'
    })
    const { config: c } = buildJoinRequest(f, true)
    const url = inviteUrl('https://app.example/next#old', encodeInvite(c), c)
    expect(url).toMatch(/^https:\/\/app\.example\/next#c=/)
    const decoded = decodeInvite(new URLSearchParams(new URL(url!).hash.slice(1)))
    const again = buildJoinRequest(fillForm(decoded, opts()).form, true).config
    expect(again).toEqual(c)
  })

  it('has no invite link in offline mode', () => {
    const c = config({ mode: 'manual' })
    expect(inviteUrl('https://a/', 'c=x', c)).toBeNull()
  })
})

describe('manualAcceptError', () => {
  it('explains each failure with a next step', () => {
    expect(manualAcceptError(new Error('Contact expired'))).toMatch(/15 minutes/)
    expect(manualAcceptError(new Error('Reply already used'))).toMatch(/already used/)
    expect(manualAcceptError(new Error('Wrong room'))).toMatch(/^Wrong room\. Check/)
    expect(manualAcceptError(new SyntaxError('Unexpected token x in JSON'))).toMatch(
      /copy the whole code/
    )
    expect(manualAcceptError(undefined)).toMatch(/copy the whole code/)
    expect(manualAcceptError(new Error('Boom'))).toBe(
      'Boom. Ask your friend to press Refresh and try again.'
    )
  })
})
