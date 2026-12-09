// Hit testing for the stroke eraser: does the eraser, swept from one pointer position to the
// next, touch a drawn stroke? Pure, apart from a per-stroke bounding-box cache.
import { brushWidths } from './codec'
import type { Stroke } from './model'

/** Squared distance from (px, py) to the segment (ax, ay)–(bx, by). */
function pointSegSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax
  const dy = by - ay
  const len = dx * dx + dy * dy
  const t = len > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0
  const cx = ax + t * dx - px
  const cy = ay + t * dy - py
  return cx * cx + cy * cy
}

const cross = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
  (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)

/** Squared distance between segments p1–p2 and q1–q2 (0 when they cross). */
function segSegSq(
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  q1x: number,
  q1y: number,
  q2x: number,
  q2y: number
): number {
  const d1 = cross(q1x, q1y, q2x, q2y, p1x, p1y)
  const d2 = cross(q1x, q1y, q2x, q2y, p2x, p2y)
  const d3 = cross(p1x, p1y, p2x, p2y, q1x, q1y)
  const d4 = cross(p1x, p1y, p2x, p2y, q2x, q2y)
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)))
    return 0
  return Math.min(
    pointSegSq(p1x, p1y, q1x, q1y, q2x, q2y),
    pointSegSq(p2x, p2y, q1x, q1y, q2x, q2y),
    pointSegSq(q1x, q1y, p1x, p1y, p2x, p2y),
    pointSegSq(q2x, q2y, p1x, p1y, p2x, p2y)
  )
}

/** Bounding box of a stroke's points, recomputed only when points were added. */
const boxes = new WeakMap<Stroke, { n: number; x0: number; y0: number; x1: number; y1: number }>()
function boxOf(stroke: Stroke) {
  const p = stroke.points
  let b = boxes.get(stroke)
  if (b && b.n === p.length) return b
  let i = b ? b.n : 0
  b = b ?? { n: 0, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
  for (; i + 1 < p.length; i += 2) {
    const x = p[i]!
    const y = p[i + 1]!
    if (x < b.x0) b.x0 = x
    if (x > b.x1) b.x1 = x
    if (y < b.y0) b.y0 = y
    if (y > b.y1) b.y1 = y
  }
  b.n = p.length
  boxes.set(stroke, b)
  return b
}

/**
 * True when a disc of `radius` swept from (ax, ay) to (bx, by) touches the visible ink of
 * `stroke` (its half width counts). One test per move, however far the pointer jumped.
 * World coordinates.
 */
export function strokeTouchesPath(
  stroke: Stroke,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  radius: number
): boolean {
  const p = stroke.points
  if (p.length < 2) return false
  const reach = radius + (brushWidths[stroke.width] ?? brushWidths[0]) / 2
  const reachSq = reach * reach
  const box = boxOf(stroke)
  const mx0 = Math.min(ax, bx) - reach
  const mx1 = Math.max(ax, bx) + reach
  const my0 = Math.min(ay, by) - reach
  const my1 = Math.max(ay, by) + reach
  if (box.x1 < mx0 || box.x0 > mx1 || box.y1 < my0 || box.y0 > my1) return false
  if (p.length === 2) return pointSegSq(p[0]!, p[1]!, ax, ay, bx, by) <= reachSq
  for (let i = 0; i + 3 < p.length; i += 2) {
    const sx = p[i]!
    const sy = p[i + 1]!
    const ex = p[i + 2]!
    const ey = p[i + 3]!
    if (Math.max(sx, ex) < mx0 || Math.min(sx, ex) > mx1) continue
    if (Math.max(sy, ey) < my0 || Math.min(sy, ey) > my1) continue
    if (segSegSq(sx, sy, ex, ey, ax, ay, bx, by) <= reachSq) return true
  }
  return false
}

/** True when a disc of `radius` at (x, y) touches the visible ink of `stroke`. */
export const strokeTouches = (stroke: Stroke, x: number, y: number, radius: number): boolean =>
  strokeTouchesPath(stroke, x, y, x, y, radius)
