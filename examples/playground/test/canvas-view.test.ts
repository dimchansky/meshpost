import { describe, expect, it } from 'vitest'
import {
  fitBounds,
  maxZoom,
  minZoom,
  panBy,
  screenToWorld,
  worldToScreen,
  zoomAt
} from '../src/lib/canvas/view'

describe('canvas view math', () => {
  it('maps world and screen both ways', () => {
    const v = { x: 100, y: -50, zoom: 2 }
    const [sx, sy] = worldToScreen(v, 110, -40)
    expect([sx, sy]).toEqual([20, 20])
    expect(screenToWorld(v, sx, sy)).toEqual([110, -40])
  })

  it('zooms around the pointer and clamps', () => {
    const v = { x: 0, y: 0, zoom: 1 }
    const z = zoomAt(v, 200, 100, 2)
    expect(z.zoom).toBe(2)
    expect(screenToWorld(z, 200, 100)).toEqual(screenToWorld(v, 200, 100))
    expect(zoomAt(v, 0, 0, 1000).zoom).toBe(maxZoom)
    expect(zoomAt(v, 0, 0, 1e-6).zoom).toBe(minZoom)
  })

  it('pans in screen pixels independent of zoom', () => {
    expect(panBy({ x: 0, y: 0, zoom: 4 }, 40, -8)).toEqual({ x: -10, y: 2, zoom: 4 })
  })

  it('fits bounds into the stage without exceeding 2x', () => {
    const v = fitBounds({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, 800, 600)
    expect(v.zoom).toBe(2)
    const [cx, cy] = worldToScreen(v, 5, 5)
    expect(cx).toBeCloseTo(400)
    expect(cy).toBeCloseTo(300)
  })
})
