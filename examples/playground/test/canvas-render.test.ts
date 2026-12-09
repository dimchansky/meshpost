import { describe, expect, it } from 'vitest'
import type { Stroke } from '../src/lib/canvas/model'
import {
  effectiveWidth,
  exportFrame,
  inkBounds,
  maxExportEdge,
  paintAll,
  paintStroke,
  type InkContext
} from '../src/lib/canvas/render'

function fakeCtx() {
  const calls: string[] = []
  const ctx = {
    globalCompositeOperation: 'source-over',
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    beginPath: () => calls.push('begin'),
    moveTo: (x: number, y: number) => calls.push(`M${x},${y}`),
    lineTo: (x: number, y: number) => calls.push(`L${x},${y}`),
    arc: (x: number, y: number) => calls.push(`A${x},${y}`),
    stroke: () => calls.push('stroke'),
    fill: () => calls.push('fill'),
    save: () => calls.push('save'),
    restore: () => calls.push('restore'),
    setTransform: (...a: number[]) => calls.push(`T${a.join(',')}`),
    clearRect: () => calls.push('clear')
  }
  return { ctx: ctx as unknown as InkContext & typeof ctx, calls }
}

const s = (over: Partial<Stroke> = {}): Stroke => ({
  id: 1,
  order: 1,
  peerId: 'p',
  mode: 0,
  width: 1,
  hex: '#000000',
  start: 0,
  points: [0, 0, 10, 0, 20, 0],
  ...over
})

describe('canvas render', () => {
  it('paints dots as filled circles and erasers with destination-out', () => {
    const { ctx, calls } = fakeCtx()
    paintStroke(ctx, s({ points: [5, 6] }), 1, 1)
    expect(calls).toContain('A5,6')
    expect(calls).toContain('fill')
    paintStroke(ctx, s({ mode: 1 }), 1, 1)
    expect(ctx.globalCompositeOperation).toBe('destination-out')
  })

  it('joins incremental appends to the previous point', () => {
    const { ctx, calls } = fakeCtx()
    paintStroke(ctx, s(), 1, 1, 2)
    expect(calls.filter((c) => /^[ML]/.test(c))).toEqual(['M10,0', 'L20,0'])
  })

  it('keeps hairlines at least one device pixel wide', () => {
    expect(effectiveWidth({ mode: 0, width: 0 }, 1, 2)).toBe(2)
    expect(effectiveWidth({ mode: 0, width: 0 }, 0.1, 1)).toBe(10)
  })

  it('culls strokes outside the clip', () => {
    const { ctx } = fakeCtx()
    const far = s({ id: 2, points: [5000, 5000, 5001, 5001] })
    const n = paintAll(
      ctx,
      [s(), far],
      { x: 0, y: 0, zoom: 1 },
      1,
      { minX: -10, minY: -10, maxX: 100, maxY: 100 },
      { w: 1, h: 1 }
    )
    expect(n).toBe(1)
  })

  it('frames exports and scales big drawings down', () => {
    expect(inkBounds([s({ mode: 1, points: [1e4, 1e4] })])).toBeNull()
    const b = inkBounds([s()])!
    const small = exportFrame(b)
    expect(small.view.zoom).toBe(2)
    const big = exportFrame({ minX: 0, minY: 0, maxX: 50_000, maxY: 10 })
    expect(Math.max(big.w, big.h)).toBeLessThanOrEqual(maxExportEdge)
  })
})
