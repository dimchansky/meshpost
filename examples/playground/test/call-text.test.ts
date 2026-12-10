import { describe, expect, it } from 'vitest'
import { initials, micLabel, pingOutcome } from '../src/lib/callText'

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

  it('estimates clock offset from the round-trip midpoint', () => {
    expect(pingOutcome(1000, 1100, 1550)).toEqual({ rttMs: 100, clockOffsetMs: 500 })
    expect(pingOutcome(1000, 990, 1000)).toEqual({ rttMs: 0, clockOffsetMs: 0 })
  })
})
