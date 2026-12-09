import { describe, expect, it } from 'vitest'
import { initials, micLabel, peerFacts, pingOutcome, tileMeta } from '../src/lib/callText'

const stats = (o: Partial<Record<string, unknown>> = {}) =>
  ({
    rttMs: 12,
    route: 'direct',
    bytesSent: 2048,
    bytesReceived: 10,
    bufferedUnreliable: 0,
    bufferedReliable: 0,
    ...o
  }) as never

describe('call text', () => {
  it('labels every mic status with a visible verb and an accessible action', () => {
    expect(micLabel('off')).toEqual({ text: 'Mic off', action: 'Turn on microphone (M)' })
    expect(micLabel('error').text).toBe('Mic off')
    expect(micLabel('requesting').text).toBe('Starting…')
    expect(micLabel('live')).toEqual({ text: 'Mute', action: 'Mute microphone (M)' })
    expect(micLabel('muted')).toEqual({ text: 'Unmute', action: 'Unmute microphone (M)' })
  })

  it('makes initials from first and last words, astral-safe', () => {
    expect(initials('bob builder')).toBe('BB')
    expect(initials('  Alice  ')).toBe('A')
    expect(initials('Ann Mary Smith')).toBe('AS')
    expect(initials('😀 x')).toBe('😀X')
    expect(initials('')).toBe('?')
  })

  it('tile meta shows rtt and relay only when known', () => {
    expect(tileMeta(undefined)).toBe('')
    expect(tileMeta(stats())).toBe('12 ms')
    expect(tileMeta(stats({ rttMs: null, route: 'relay' }))).toBe('relay')
    expect(tileMeta(stats({ route: 'relay' }))).toBe('12 ms · relay')
  })

  it('peer facts cover measuring, routes, tools and ping outcomes', () => {
    const none = { stats: undefined, joinMs: undefined, presence: undefined, ping: undefined }
    expect(peerFacts(none)).toEqual(['Measuring connection…'])
    expect(peerFacts({ ...none, joinMs: 40 })).toEqual(['Connected in 40 ms'])
    expect(
      peerFacts({
        stats: stats({ route: 'relay' }),
        joinMs: 40,
        presence: { name: 'x', tool: 'brush', color: '#ff3b30' },
        ping: { rttMs: 8, clockOffsetMs: -3 }
      })
    ).toEqual([
      'Relayed (TURN)',
      '12 ms',
      'Joined in 40 ms',
      'Sent 2.0 KiB',
      'Received 10 B',
      'Tool: Brush #FF3B30',
      'RPC ping 8 ms (clock Δ -3 ms)'
    ])
    const f = peerFacts({
      stats: stats({ route: 'unknown', rttMs: null }),
      joinMs: undefined,
      presence: { name: 'x', tool: 'eraser', color: '#000000' },
      ping: { error: true }
    })
    expect(f[0]).toBe('Connected')
    expect(f).toContain('Tool: Eraser')
    expect(f.at(-1)).toBe('Ping failed — check connection and retry')
    expect(peerFacts({ ...none, ping: { rttMs: 1, clockOffsetMs: 0 } }).at(-1)).toContain('Δ +0 ms')
  })

  it('estimates clock offset from the round-trip midpoint', () => {
    expect(pingOutcome(1000, 1100, 1550)).toEqual({ rttMs: 100, clockOffsetMs: 500 })
    expect(pingOutcome(1000, 990, 1000)).toEqual({ rttMs: 0, clockOffsetMs: 0 })
  })
})
