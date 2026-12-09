// Stroke rasterization for the shared canvas. Pure over a CanvasRenderingContext2D-like target,
// so the same code paints the live view, the PNG export, and unit-test fakes.
//
// Ink is painted onto a transparent layer: the eraser uses destination-out, so it erases only ink
// (never the paper or the grid underneath), and z-order is the model's Lamport order.

import { brushWidths, eraserWidths, strokeMode } from './codec'
import type { Stroke } from './model'
import { intersects, type Bounds, type View } from './view'

export type InkContext = Pick<
  CanvasRenderingContext2D,
  | 'beginPath'
  | 'moveTo'
  | 'lineTo'
  | 'arc'
  | 'stroke'
  | 'fill'
  | 'save'
  | 'restore'
  | 'setTransform'
  | 'clearRect'
  | 'globalCompositeOperation'
  | 'strokeStyle'
  | 'fillStyle'
  | 'lineWidth'
  | 'lineCap'
  | 'lineJoin'
>

export function worldWidth(s: Pick<Stroke, 'mode' | 'width'>): number {
  return (s.mode === strokeMode.eraser ? eraserWidths : brushWidths)[s.width]
}

/** Rendered line width in world units, never thinner than one device pixel. */
export function effectiveWidth(
  s: Pick<Stroke, 'mode' | 'width'>,
  zoom: number,
  dpr: number
): number {
  return Math.max(worldWidth(s), 1 / (zoom * dpr))
}

export function setViewTransform(ctx: InkContext, view: View, dpr: number): void {
  const k = view.zoom * dpr
  ctx.setTransform(k, 0, 0, k, -view.x * k, -view.y * k)
}

/**
 * Paint `stroke` from point index `from` (array-relative). When from > 0 the segment from the
 * previous point is included so incremental appends join seamlessly.
 */
/** Maps a stroke's stored colour to the colour shown (e.g. lighter ink on dark paper). */
export type ShowColor = (hex: string) => string
const asIs: ShowColor = (hex) => hex

export function paintStroke(
  ctx: InkContext,
  s: Stroke,
  zoom: number,
  dpr: number,
  from = 0,
  show: ShowColor = asIs
): void {
  const n = s.points.length / 2
  if (n === 0 || from >= n) return
  const w = effectiveWidth(s, zoom, dpr)
  ctx.globalCompositeOperation = s.mode === strokeMode.eraser ? 'destination-out' : 'source-over'
  if (n === 1) {
    ctx.fillStyle = show(s.hex)
    ctx.beginPath()
    ctx.arc(s.points[0]!, s.points[1]!, w / 2, 0, Math.PI * 2)
    ctx.fill()
    return
  }
  const begin = Math.max(0, from - 1)
  ctx.strokeStyle = show(s.hex)
  ctx.lineWidth = w
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(s.points[begin * 2]!, s.points[begin * 2 + 1]!)
  if (begin === n - 1) ctx.lineTo(s.points[begin * 2]!, s.points[begin * 2 + 1]!)
  for (let i = begin + 1; i < n; i++) ctx.lineTo(s.points[i * 2]!, s.points[i * 2 + 1]!)
  ctx.stroke()
}

// Raw point bounds per stroke, extended incrementally as points are appended; recomputed only
// when the head was trimmed (start moved) or the stroke shrank.
const boundsCache = new WeakMap<Stroke, { start: number; n: number; b: Bounds }>()

export function cachedPointBounds(s: Stroke): Bounds | null {
  const n = s.points.length / 2
  if (n === 0) return null
  const hit = boundsCache.get(s)
  let b: Bounds
  let from: number
  if (hit && hit.start === s.start && hit.n <= n) {
    if (hit.n === n) return hit.b
    b = { ...hit.b }
    from = hit.n
  } else {
    b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
    from = 0
  }
  for (let i = from; i < n; i++) {
    const x = s.points[i * 2]!
    const y = s.points[i * 2 + 1]!
    if (x < b.minX) b.minX = x
    if (x > b.maxX) b.maxX = x
    if (y < b.minY) b.minY = y
    if (y > b.maxY) b.maxY = y
  }
  boundsCache.set(s, { start: s.start, n, b })
  return b
}

function padded(b: Bounds, pad: number): Bounds {
  return { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad }
}

/** Visible world rectangle of a w×h CSS-pixel stage. */
export function visibleBounds(view: View, w: number, h: number): Bounds {
  return { minX: view.x, minY: view.y, maxX: view.x + w / view.zoom, maxY: view.y + h / view.zoom }
}

/**
 * Full repaint: clear, then paint every stroke whose bounds meet `clip` (null = all).
 * Returns how many strokes were painted.
 */
export function paintAll(
  ctx: InkContext,
  strokes: readonly Stroke[],
  view: View,
  dpr: number,
  clip: Bounds | null,
  clearSize: { w: number; h: number },
  show: ShowColor = asIs
): number {
  ctx.save()
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, clearSize.w, clearSize.h)
  ctx.restore()
  ctx.save()
  setViewTransform(ctx, view, dpr)
  let painted = 0
  for (const s of strokes) {
    if (clip) {
      const raw = cachedPointBounds(s)
      if (!raw || !intersects(padded(raw, effectiveWidth(s, view.zoom, dpr) / 2), clip)) continue
    }
    paintStroke(ctx, s, view.zoom, dpr, 0, show)
    painted++
  }
  ctx.restore()
  return painted
}

/** Bounds of all brush ink (eraser strokes never extend the drawing). */
export function inkBounds(strokes: readonly Stroke[]): Bounds | null {
  let out: Bounds | null = null
  for (const s of strokes) {
    if (s.mode === strokeMode.eraser) continue
    const raw = cachedPointBounds(s)
    if (!raw) continue
    const b = padded(raw, worldWidth(s) / 2)
    out = out
      ? {
          minX: Math.min(out.minX, b.minX),
          minY: Math.min(out.minY, b.minY),
          maxX: Math.max(out.maxX, b.maxX),
          maxY: Math.max(out.maxY, b.maxY)
        }
      : b
  }
  return out
}

/** Max export edge in device pixels; large drawings scale down to fit. */
export const maxExportEdge = 4096

/** Export geometry: the view and pixel size that frame `bounds` with a margin, at most 2x. */
export function exportFrame(bounds: Bounds, margin = 32): { view: View; w: number; h: number } {
  const bw = bounds.maxX - bounds.minX + margin * 2
  const bh = bounds.maxY - bounds.minY + margin * 2
  const zoom = Math.min(2, maxExportEdge / bw, maxExportEdge / bh)
  return {
    view: { x: bounds.minX - margin, y: bounds.minY - margin, zoom },
    w: Math.max(1, Math.ceil(bw * zoom)),
    h: Math.max(1, Math.ceil(bh * zoom))
  }
}
