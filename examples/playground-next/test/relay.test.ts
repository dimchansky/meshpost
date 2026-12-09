import { afterEach, describe, expect, it, vi } from 'vitest'
import { pickSignaling, type RuntimeEnv } from '../src/lib/relay'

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
