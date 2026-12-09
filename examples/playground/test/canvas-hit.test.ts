import { describe, expect, it } from 'vitest'
import { brushWidths } from '../src/lib/canvas/codec'
import { strokeTouches, strokeTouchesPath } from '../src/lib/canvas/hit'
import type { Stroke } from '../src/lib/canvas/model'

const stroke = (points: number[], width: 0 | 1 | 2 = 1): Stroke => ({
  id: 1,
  order: 1,
  mode: 0,
  width,
  hex: '#000000',
  peerId: 'me',
  start: 0,
  points
})

describe('stroke eraser hit test', () => {
  it('touches a segment within radius plus half the ink width', () => {
    const s = stroke([0, 0, 100, 0])
    const reach = 4 + brushWidths[1] / 2
    expect(strokeTouches(s, 50, reach - 0.01, 4)).toBe(true)
    expect(strokeTouches(s, 50, reach + 0.01, 4)).toBe(false)
    expect(strokeTouches(s, -reach + 0.01, 0, 4)).toBe(true) // past the end cap
    expect(strokeTouches(s, 150, 0, 4)).toBe(false)
  })

  it('handles a single dot and an empty stroke', () => {
    expect(strokeTouches(stroke([10, 10]), 12, 10, 1)).toBe(true)
    expect(strokeTouches(stroke([10, 10]), 30, 10, 1)).toBe(false)
    expect(strokeTouches(stroke([]), 0, 0, 100)).toBe(false)
  })

  it('a fast swipe hits a thin stroke it crosses, however far the pointer jumped', () => {
    const line = stroke([55, -50, 55, 50], 0)
    expect(strokeTouchesPath(line, 0, 0, 10_000, 0, 1)).toBe(true)
    expect(strokeTouchesPath(line, 0, 60, 10_000, 60, 1)).toBe(false) // passes above its end
    // parallel and near: within reach of an end point only
    const reach = 1 + brushWidths[0] / 2
    expect(strokeTouchesPath(line, 55 + reach - 0.01, 60, 55 + reach - 0.01, 49, 1)).toBe(true)
    expect(strokeTouchesPath(line, 55 + reach + 0.01, -60, 55 + reach + 0.01, 60, 1)).toBe(false)
  })

  it('keeps its bounding box current as a stroke grows', () => {
    const s = stroke([0, 0, 10, 0])
    expect(strokeTouches(s, 200, 0, 2)).toBe(false)
    s.points.push(200, 0)
    expect(strokeTouches(s, 200, 0, 2)).toBe(true)
  })

  it('stays fast on a long stroke list and long swipes', () => {
    const many = Array.from({ length: 500 }, (_, k) =>
      stroke(
        Array.from({ length: 40 }, (_, i) => (i % 2 ? k * 20 : i * 5)),
        1
      )
    )
    const t = performance.now()
    for (let m = 0; m < 200; m++) for (const s of many) strokeTouchesPath(s, -5e4, -9, 5e4, -9, 2)
    expect(performance.now() - t).toBeLessThan(1000)
  })
})
