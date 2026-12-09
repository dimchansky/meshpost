import { describe, expect, it } from 'vitest'
import { colorForKey } from '../src/lib/colors'

describe('peer colours', () => {
  it('is stable per key and theme-aware', () => {
    expect(colorForKey('abc', 'light')).toBe(colorForKey('abc', 'light'))
    expect(colorForKey('abc', 'light')).toMatch(/^#[0-9a-f]{6}$/)
    expect(colorForKey('abc', 'dark')).not.toBe(colorForKey('abc', 'light'))
  })
})
