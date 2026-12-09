import { describe, expect, it } from 'vitest'
import { colorForKey, inkOnPaper } from '../src/lib/colors'

describe('peer colours', () => {
  it('is stable per key and theme-aware', () => {
    expect(colorForKey('abc', 'light')).toBe(colorForKey('abc', 'light'))
    expect(colorForKey('abc', 'light')).toMatch(/^#[0-9a-f]{6}$/)
    expect(colorForKey('abc', 'dark')).not.toBe(colorForKey('abc', 'light'))
  })
})

describe('inkOnPaper', () => {
  it('leaves every colour alone on light paper', () => {
    for (const hex of ['#0b0b0f', '#636366', '#ff3b30', '#123456']) {
      expect(inkOnPaper(hex, false)).toBe(hex)
    }
  })

  it('lightens hard-to-see colours on dark paper, keeping hue', () => {
    expect(inkOnPaper('#0b0b0f', true)).toBe('#d9d9dd') // Ink, capped below White
    expect(inkOnPaper('#636366', true)).toBe('#99999c') // Graphite
    const navy = inkOnPaper('#123456', true)
    expect(navy).toBe('#a9cbed')
  })

  it('keeps colours that already read on dark paper', () => {
    for (const hex of ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#0a84ff', '#ffffff']) {
      expect(inkOnPaper(hex, true)).toBe(hex)
    }
  })

  it('passes through anything that is not #rrggbb', () => {
    expect(inkOnPaper('var(--ink-3)', true)).toBe('var(--ink-3)')
  })
})
