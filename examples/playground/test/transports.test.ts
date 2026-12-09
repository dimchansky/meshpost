import type { PublicTransportEvent } from '@dimchansky/meshpost/public'
import { describe, expect, it } from 'vitest'
import { summarizeTransports } from '../src/lib/transports'

const map = (entries: PublicTransportEvent[]) =>
  new Map(entries.map((e, i) => [String(i), e] as const))

describe('transports: summarizeTransports', () => {
  it('orders online transports and strips query tokens from the tooltip', () => {
    expect(summarizeTransports(new Map())).toBeNull()
    const res = summarizeTransports(
      map([
        { transport: 'tabs', state: 'online' },
        { transport: 'ws', url: 'wss://relay.example/ws?token=super-secret', state: 'online' },
        { transport: 'nostr', state: 'online' }
      ])
    )
    expect(res?.text).toBe('WS · Nostr · Tabs')
    expect(res?.degraded).toBe(false)
    expect(res?.title).toContain('WS (relay.example/ws): online')
    expect(res?.title).not.toContain('super-secret')
  })

  it('reports degraded states', () => {
    expect(
      summarizeTransports(
        map([
          { transport: 'tabs', state: 'online' },
          { transport: 'ws', state: 'connecting' }
        ])
      )
    ).toEqual({ text: 'Tabs · Connecting…', title: 'WS: connecting\nTabs: online', degraded: true })
    expect(
      summarizeTransports(
        map([
          { transport: 'tabs', state: 'online' },
          { transport: 'ws', state: 'offline', reason: 'timeout' }
        ])
      )?.text
    ).toBe('Tabs only')
    expect(summarizeTransports(map([{ transport: 'ws', state: 'offline' }]))?.text).toBe(
      'Signaling offline'
    )
    expect(summarizeTransports(map([{ transport: 'ws', state: 'connecting' }]))?.text).toBe(
      'Signaling…'
    )
  })
})
