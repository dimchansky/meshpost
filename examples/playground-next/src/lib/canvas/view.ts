// Viewport math for the infinite canvas: screen = (world - origin) * zoom.
// Each peer has its own view; only world coordinates travel on the wire.

export interface View {
  /** World coordinate shown at the stage's top-left corner. */
  x: number
  y: number
  zoom: number
}

export const minZoom = 0.1
export const maxZoom = 8
export const defaultView: View = { x: 0, y: 0, zoom: 1 }

export function clampZoom(z: number): number {
  return Math.min(maxZoom, Math.max(minZoom, Number.isFinite(z) ? z : 1))
}

export function worldToScreen(v: View, wx: number, wy: number): [number, number] {
  return [(wx - v.x) * v.zoom, (wy - v.y) * v.zoom]
}

export function screenToWorld(v: View, sx: number, sy: number): [number, number] {
  return [v.x + sx / v.zoom, v.y + sy / v.zoom]
}

/** Zoom by `factor` keeping the world point under screen (sx, sy) fixed. */
export function zoomAt(v: View, sx: number, sy: number, factor: number): View {
  const zoom = clampZoom(v.zoom * factor)
  const [wx, wy] = screenToWorld(v, sx, sy)
  return { x: wx - sx / zoom, y: wy - sy / zoom, zoom }
}

export function panBy(v: View, dxScreen: number, dyScreen: number): View {
  return { x: v.x - dxScreen / v.zoom, y: v.y - dyScreen / v.zoom, zoom: v.zoom }
}

export interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

/** View that fits `b` (plus `margin` screen px) into a w×h stage, never zooming past 2×. */
export function fitBounds(b: Bounds, w: number, h: number, margin = 48): View {
  const bw = Math.max(1, b.maxX - b.minX)
  const bh = Math.max(1, b.maxY - b.minY)
  const zoom = clampZoom(Math.min((w - margin * 2) / bw, (h - margin * 2) / bh, 2))
  const cx = (b.minX + b.maxX) / 2
  const cy = (b.minY + b.maxY) / 2
  return { x: cx - w / 2 / zoom, y: cy - h / 2 / zoom, zoom }
}

export function strokeBounds(points: readonly number[], halfWidth: number): Bounds | null {
  if (points.length < 2) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < points.length; i += 2) {
    const x = points[i]!
    const y = points[i + 1]!
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  return {
    minX: minX - halfWidth,
    minY: minY - halfWidth,
    maxX: maxX + halfWidth,
    maxY: maxY + halfWidth
  }
}

export function unionBounds(a: Bounds | null, b: Bounds | null): Bounds | null {
  if (!a) return b
  if (!b) return a
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY)
  }
}

export function intersects(a: Bounds, b: Bounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
}
