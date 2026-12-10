import { describe, expect, it } from 'vitest'
import { fitGrid } from '../src/lib/stageLayout'

describe('fitGrid', () => {
  it('one tile fills the box by its limiting side', () => {
    expect(fitGrid(1, 1600, 900, 8)).toEqual({ columns: 1, rows: 1, width: 1600, height: 900 })
    expect(fitGrid(1, 1600, 450, 8)).toMatchObject({ columns: 1, width: 800, height: 450 })
  })

  it('a wide box puts two side by side, a tall one stacks them', () => {
    expect(fitGrid(2, 1600, 600, 8)).toMatchObject({ columns: 2, rows: 1 })
    expect(fitGrid(2, 400, 800, 8)).toMatchObject({ columns: 1, rows: 2 })
  })

  it('four on a 16:9 box make a 2×2 grid; seven need three columns', () => {
    expect(fitGrid(4, 1600, 900, 8)).toMatchObject({ columns: 2, rows: 2 })
    expect(fitGrid(7, 1600, 900, 8)).toMatchObject({ columns: 3, rows: 3 })
  })

  it('tiles never overflow the box', () => {
    for (const count of [1, 2, 3, 5, 8, 13]) {
      for (const [w, h] of [
        [360, 500],
        [1280, 600],
        [800, 800]
      ] as const) {
        const fit = fitGrid(count, w, h, 8)
        expect(fit.columns * fit.width + (fit.columns - 1) * 8).toBeLessThanOrEqual(w)
        expect(fit.rows * fit.height + (fit.rows - 1) * 8).toBeLessThanOrEqual(h)
        expect(fit.columns * fit.rows).toBeGreaterThanOrEqual(count)
      }
    }
  })

  it('nothing to lay out, or no room, gives a zero size', () => {
    expect(fitGrid(0, 800, 600, 8).width).toBe(0)
    expect(fitGrid(3, 0, 600, 8).width).toBe(0)
  })
})
