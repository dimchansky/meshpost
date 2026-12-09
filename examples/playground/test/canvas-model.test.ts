import { describe, expect, it } from 'vitest'
import type { StrokeMeta } from '../src/lib/canvas/codec'
import { createCanvasDocument } from '../src/lib/canvas/model'

const meta = (id: number, order: number, hex = '#0a84ff'): StrokeMeta => ({
  id,
  order,
  mode: 0,
  width: 1,
  hex
})
const chunk = (id: number, order: number, start: number, points: number[]) =>
  ({ kind: 'chunk', stroke: meta(id, order), start, points }) as const

describe('canvas model: ordering, append plans, undo/redo', () => {
  it('appends in order and redraws when a stroke lands behind', () => {
    const doc = createCanvasDocument()
    const s1 = doc.beginStroke({ mode: 0, width: 1, hex: '#ff3b30' })
    const p1 = doc.applyLocalPoints('peer-b', s1, 0, [0, 0, 5, 5])
    expect(p1).toMatchObject({ kind: 'append', from: 0 })
    const p2 = doc.applyLocalPoints('peer-b', s1, 2, [9, 9])
    expect(p2).toMatchObject({ kind: 'append', from: 2 })

    const remote = doc.applyRemoteOp('peer-a', chunk(1, s1.order, 0, [1, 1, 2, 2]), [])
    expect(remote.kind).toBe('redraw')
    expect(doc.orderedStrokes().map((s) => s.peerId)).toEqual(['peer-a', 'peer-b'])
  })

  it('ignores duplicate and overlapping chunks by point index', () => {
    const doc = createCanvasDocument()
    doc.applyRemoteOp('a', chunk(1, 1, 0, [0, 0, 1, 1]), [])
    expect(doc.applyRemoteOp('a', chunk(1, 1, 0, [0, 0, 1, 1]), []).kind).toBe('noop')
    doc.applyRemoteOp('a', chunk(1, 1, 1, [1, 1, 2, 2]), [])
    expect(doc.orderedStrokes()[0]?.points).toEqual([0, 0, 1, 1, 2, 2])
  })

  it('undo, redo, and clear-mine with batch redo', () => {
    const doc = createCanvasDocument()
    const s1 = doc.beginStroke({ mode: 0, width: 1, hex: '#000000' })
    doc.applyLocalPoints('me', s1, 0, [0, 0])
    const undone = doc.undoLocal('me')
    expect(undone?.removed).toEqual([s1.id])
    expect(doc.counts('me')).toEqual({
      hasMine: false,
      hasAny: false,
      hasUndo: false,
      hasRedo: true
    })
    expect(doc.redoLocal('me')?.restored.map((s) => s.id)).toEqual([s1.id])
    expect(doc.counts('me').hasMine).toBe(true)

    const s2 = doc.beginStroke({ mode: 0, width: 2, hex: '#000000' })
    doc.applyLocalPoints('me', s2, 0, [3, 3])
    expect(doc.clearMineLocal('me')).not.toBeNull()
    expect(doc.counts('me').hasMine).toBe(false)
    expect(doc.redoLocal('me')?.restored.map((s) => s.id)).toEqual([s1.id, s2.id])
    expect(doc.counts('me').hasMine).toBe(true)
    // New ink clears redo.
    doc.undoLocal('me')
    doc.applyLocalPoints('me', doc.beginStroke({ mode: 0, width: 0, hex: '#000000' }), 0, [1, 1])
    expect(doc.counts('me').hasRedo).toBe(false)
  })

  it('erasing whole strokes is one undoable action between drawing actions', () => {
    const doc = createCanvasDocument()
    const draw = (x: number) => {
      const s = doc.beginStroke({ mode: 0, width: 1, hex: '#000000' })
      doc.applyLocalPoints('me', s, 0, [x, 0, x, 10])
      return s.id
    }
    const ids = () => doc.orderedStrokes().map((s) => s.id)
    const [a, b, c] = [draw(0), draw(20), draw(40)]
    doc.applyRemoteOp('peer', chunk(9, 1, 0, [20, 5]), []) // someone else's ink: never erased
    const erased = doc.eraseLocal('me', (s) => s.points[0]! <= 20)
    expect(erased.map((s) => s.id)).toEqual([a, b])
    doc.recordErase(erased)
    expect(ids()).toEqual([9, c])

    // Undo brings both back in one step (to be re-sent), keeping their z-order.
    const undone = doc.undoLocal('me')
    expect(undone?.restored.map((s) => s.id)).toEqual([a, b])
    expect(ids()).toEqual([a, 9, b, c]) // Lamport order, as before the erase
    // Redo erases them again; the next undo restores them again.
    expect(doc.redoLocal('me')?.removed).toEqual([a, b])
    expect(new Set(ids())).toEqual(new Set([9, c]))
    expect(doc.undoLocal('me')?.restored.map((s) => s.id)).toEqual([a, b])
    // Then undo walks back the drawing: c, b, a.
    expect(doc.undoLocal('me')?.removed).toEqual([c])
    expect(doc.undoLocal('me')?.removed).toEqual([b])
    expect(doc.undoLocal('me')?.removed).toEqual([a])
    expect(doc.undoLocal('me')).toBeNull()
  })

  it('a stroke restored by undo goes back to its place, so caps evict the same one everywhere', () => {
    const doc = createCanvasDocument({ strokesPerPeer: 3 })
    const draw = (x: number) => {
      const s = doc.beginStroke({ mode: 0, width: 1, hex: '#000000' })
      doc.applyLocalPoints('me', s, 0, [x, 0])
      return s.id
    }
    const [a, b, c] = [draw(0), draw(20), draw(40)]
    doc.recordErase(doc.eraseLocal('me', (s) => s.id === a))
    doc.undoLocal('me')
    // A late joiner rebuilds my strokes from a snapshot, in drawing order.
    const joiner = createCanvasDocument({ strokesPerPeer: 3 })
    joiner.applyRemoteSnapshot('me', doc.exportSnapshot('me'))
    const d = draw(60)
    const last = doc.orderedStrokes().at(-1)!
    joiner.applyRemoteOp('me', chunk(d, last.order, 0, [60, 0]), [])
    const mine = (x: typeof doc) => x.orderedStrokes().map((s) => s.id)
    expect(mine(doc)).toEqual([b, c, d]) // the oldest stroke goes, not the restored one's neighbour
    expect(mine(joiner)).toEqual(mine(doc))
  })

  it('a new erase clears redo; undo skips strokes that are already gone', () => {
    const doc = createCanvasDocument()
    const s = doc.beginStroke({ mode: 0, width: 1, hex: '#000000' })
    doc.applyLocalPoints('me', s, 0, [0, 0])
    const t = doc.beginStroke({ mode: 0, width: 1, hex: '#000000' })
    doc.applyLocalPoints('me', t, 0, [9, 9])
    doc.undoLocal('me') // t
    doc.recordErase(doc.eraseLocal('me', () => true)) // s
    expect(doc.counts('me')).toMatchObject({ hasMine: false, hasUndo: true, hasRedo: false })
    expect(doc.undoLocal('me')?.restored.map((x) => x.id)).toEqual([s.id])
  })

  it('bumps version on every visible change', () => {
    const doc = createCanvasDocument()
    const v0 = doc.version
    doc.applyRemoteOp('a', chunk(1, 1, 0, [0, 0]), [])
    expect(doc.version).toBeGreaterThan(v0)
  })
})

describe('canvas model: snapshot merge', () => {
  it('merges head + live tail idempotently and never resurrects undone or cleared ink', () => {
    const doc = createCanvasDocument()
    doc.markPeerActive('a')
    // Live tail of stroke 1 (points 2..3), undo of stroke 2, and stroke 3 arrive first.
    doc.applyRemoteOp('a', chunk(1, 1, 2, [2, 2, 3, 3]), [])
    doc.applyRemoteOp('a', { kind: 'undo', id: 2 }, [])
    doc.applyRemoteOp('a', chunk(3, 3, 0, [5, 5]), [])
    // Older snapshot: stroke 1 points 0..2, stroke 2.
    const plan = doc.applyRemoteSnapshot('a', [
      { ...meta(1, 1), start: 0, points: [0, 0, 1, 1, 2, 2] },
      { ...meta(2, 2), start: 0, points: [9, 9] }
    ])
    expect(plan.kind).toBe('redraw')
    const strokes = doc.orderedStrokes()
    expect(strokes.map((s) => s.id)).toEqual([1, 3])
    expect(strokes[0]).toMatchObject({ start: 0, points: [0, 0, 1, 1, 2, 2, 3, 3] })

    // Same snapshot again changes nothing.
    doc.applyRemoteSnapshot('a', [{ ...meta(1, 1), start: 0, points: [0, 0, 1, 1, 2, 2] }])
    expect(doc.orderedStrokes()[0]?.points).toEqual([0, 0, 1, 1, 2, 2, 3, 3])

    doc.markPeerActive('c')
    doc.applyRemoteOp('a', { kind: 'clearAll' }, ['a', 'c'])
    expect(doc.applyRemoteSnapshot('c', [{ ...meta(10, 1), start: 0, points: [0, 0] }]).kind).toBe(
      'noop'
    )
    expect(doc.counts(null).hasAny).toBe(false)
  })

  it('keeps live strokes when a snapshot omits them', () => {
    const doc = createCanvasDocument()
    doc.applyRemoteOp('a', chunk(4, 4, 0, [1, 1]), [])
    doc.applyRemoteSnapshot('a', [{ ...meta(1, 1), start: 0, points: [0, 0] }])
    expect(doc.orderedStrokes().map((s) => s.id)).toEqual([1, 4])
  })
})

describe('canvas model: caps', () => {
  it('trims oldest points and advances start', () => {
    const doc = createCanvasDocument({ pointsPerPeer: 3 })
    doc.applyRemoteOp('a', chunk(1, 1, 0, [0, 0, 1, 1]), [])
    doc.applyRemoteOp('a', chunk(2, 2, 0, [2, 2, 3, 3]), [])
    const [first, second] = doc.orderedStrokes()
    expect(first).toMatchObject({ id: 1, start: 1, points: [1, 1] })
    expect(second?.points).toEqual([2, 2, 3, 3])
  })

  it('evicts oldest departed peers first beyond trackedPeers', () => {
    const doc = createCanvasDocument({ trackedPeers: 2 })
    doc.markPeerActive('active')
    doc.applyRemoteOp('departed', chunk(1, 1, 0, [0, 0]), [])
    doc.applyRemoteOp('active', chunk(1, 2, 0, [1, 1]), [])
    doc.applyRemoteOp('new', chunk(1, 3, 0, [2, 2]), [])
    expect(doc.orderedStrokes().map((s) => s.peerId)).toEqual(['active', 'new'])
  })
})

describe('canvas model: hostile or lossy input', () => {
  it('drops chunks that skip ahead instead of mis-indexing later points', () => {
    const doc = createCanvasDocument()
    doc.applyRemoteOp('a', chunk(1, 1, 0, [0, 0, 1, 1]), [])
    expect(doc.applyRemoteOp('a', chunk(1, 1, 5, [9, 9]), []).kind).toBe('noop')
    doc.applyRemoteOp('a', chunk(1, 1, 2, [2, 2]), [])
    expect(doc.orderedStrokes()[0]).toMatchObject({ start: 0, points: [0, 0, 1, 1, 2, 2] })
  })

  it('a huge remote order cannot pin the local Lamport clock', () => {
    const doc = createCanvasDocument()
    doc.applyRemoteOp('evil', chunk(1, 0xffff_ffff, 0, [0, 0]), [])
    const a = doc.beginStroke({ mode: 0, width: 1, hex: '#000000' })
    const b = doc.beginStroke({ mode: 0, width: 1, hex: '#000000' })
    expect(a.order).toBeLessThan(0xffff_fffe)
    expect(b.order).toBe(a.order + 1)
  })
})
