import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseRoute, pickSignaling, type RuntimeEnv } from '../src/lib/relay'

const env = (over: Partial<RuntimeEnv> = {}): RuntimeEnv => ({
  origin: 'https://app.example',
  protocol: 'https:',
  hostname: 'app.example',
  canEncrypt: true,
  ...over
})

afterEach(() => vi.unstubAllGlobals())

describe('relay: pickSignaling', () => {
  it('fails closed when a password is set without crypto.subtle', () => {
    const insecure = env({
      origin: 'http://192.168.1.5:4173',
      protocol: 'http:',
      hostname: '192.168.1.5',
      canEncrypt: false
    })
    expect(() =>
      pickSignaling({ useManual: false, password: 'pw', publicTransport: 'auto', env: insecure })
    ).toThrow(/secure context/i)
    expect(() =>
      pickSignaling({ useManual: true, password: 'pw', publicTransport: 'auto', env: insecure })
    ).toThrow(/secure context/i)
  })

  it('routes manual mode without a private topic', () => {
    const res = pickSignaling({ useManual: true, publicTransport: 'auto', env: env() })
    expect(res.manual).toBeDefined()
    expect(res.effectivePrivateTopic).toBe(false)
  })

  it('validates custom WebSocket URLs and keeps privateTopic with a password', () => {
    expect(() =>
      pickSignaling({
        useManual: false,
        wsUrl: 'ws://remote.example/ws',
        publicTransport: 'auto',
        env: env()
      })
    ).toThrow()
    const res = pickSignaling({
      useManual: false,
      wsUrl: 'wss://relay.example/ws',
      password: 'pw',
      privateTopic: true,
      publicTransport: 'auto',
      onTransportChange() {},
      env: env()
    })
    expect(res.effectivePrivateTopic).toBe(true)
    expect(typeof res.signaling).toBe('function')
  })

  it('defaults privateTopic to true with a password and false without', () => {
    const withPw = pickSignaling({
      useManual: false,
      password: 'pw',
      publicTransport: 'auto',
      env: env()
    })
    expect(withPw.effectivePrivateTopic).toBe(true)
    const open = pickSignaling({ useManual: false, publicTransport: 'auto', env: env() })
    expect(open.effectivePrivateTopic).toBe(false)
    const optOut = pickSignaling({
      useManual: false,
      password: 'pw',
      privateTopic: false,
      publicTransport: 'auto',
      env: env()
    })
    expect(optOut.effectivePrivateTopic).toBe(false)
  })

  it('degrades safely on localhost when BroadcastChannel throws', () => {
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor() {
          throw new Error('SecurityError')
        }
      }
    )
    const res = pickSignaling({
      useManual: false,
      publicTransport: 'auto',
      env: env({ origin: 'http://localhost:8080', protocol: 'http:', hostname: 'localhost' })
    })
    expect(typeof res.signaling).toBe('function')
  })
})

describe('relay: chooseRoute', () => {
  const opts = { useManual: false, publicTransport: 'auto' as const }
  const hosted = env({
    origin: 'https://dimchansky.github.io',
    hostname: 'dimchansky.github.io'
  })
  const file = env({ origin: 'null', protocol: 'file:', hostname: '' })
  const local = env({ origin: 'http://127.0.0.1:4173', protocol: 'http:', hostname: '127.0.0.1' })

  it('uses the hosted WebSocket fast path only on the official origin with Auto relays', () => {
    expect(chooseRoute(opts, hosted)).toEqual({
      kind: 'public',
      wsUrls: ['wss://meshpost-ws-relay.dimchansky.workers.dev/ws'],
      localTabs: true,
      mqtt: true,
      nostr: true
    })
    expect(chooseRoute({ ...opts, publicTransport: 'nostr' }, hosted)).toMatchObject({
      wsUrls: [],
      mqtt: false,
      nostr: true
    })
    expect(chooseRoute(opts, env())).toMatchObject({ kind: 'public', wsUrls: [] })
  })

  it('uses public relays without same-browser tabs from file://', () => {
    expect(chooseRoute(opts, file)).toEqual({
      kind: 'public',
      wsUrls: [],
      localTabs: false,
      mqtt: true,
      nostr: true
    })
  })

  it('uses the dev server on localhost unless a public transport is forced', () => {
    expect(chooseRoute(opts, local)).toEqual({ kind: 'local' })
    expect(chooseRoute({ ...opts, publicTransport: 'mqtt' }, local)).toMatchObject({
      kind: 'public',
      mqtt: true,
      nostr: false
    })
  })

  it('prefers manual, then a custom WebSocket, then a relay override', () => {
    const all = { ...opts, wsUrl: 'wss://ws.example/ws', relayUrl: 'wss://mq.example/mqtt' }
    expect(chooseRoute({ ...all, useManual: true }, hosted)).toEqual({ kind: 'manual' })
    expect(chooseRoute(all, hosted)).toEqual({ kind: 'ws', url: 'wss://ws.example/ws' })
    expect(chooseRoute({ ...opts, relayUrl: 'wss://mq.example/mqtt' }, file)).toEqual({
      kind: 'relay',
      url: 'wss://mq.example/mqtt',
      via: 'mqtt'
    })
    expect(
      chooseRoute({ ...opts, relayUrl: 'wss://nostr.example', publicTransport: 'nostr' }, file)
    ).toMatchObject({ kind: 'relay', via: 'nostr' })
  })

  it('rejects relay URLs with credentials, fragments or plain ws to remote hosts', () => {
    expect(() => chooseRoute({ ...opts, relayUrl: 'wss://u:p@x.example' }, hosted)).toThrow()
    expect(() => chooseRoute({ ...opts, wsUrl: 'wss://x.example/#f' }, hosted)).toThrow()
    expect(() => chooseRoute({ ...opts, wsUrl: 'ws://x.example/ws' }, hosted)).toThrow()
  })
})
