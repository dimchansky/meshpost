import { describe, expect, it } from 'vitest'
import { drawCodec, type DrawOp } from '../src/lib/canvas/codec'
import { createCanvasEngine, type CanvasEngine } from '../src/lib/canvas/engine'

const pen = { eraser: false, width: 1 as const, hex: '#0a84ff' }

/** A tiny in-memory mesh: every op goes through the real binary codec. */
function mesh(ids: string[], maxPayload = 1024) {
  const engines = new Map<string, CanvasEngine>()
  const queue: Array<{ from: string; bytes: Uint8Array }> = []
  for (const id of ids) {
    engines.set(
      id,
      createCanvasEngine({
        selfId: () => id,
        peerIds: () => ids.filter((p) => p !== id),
        maxDrawPayloadBytes: () => maxPayload,
        sendDraw: (op: DrawOp) => {
          const bytes = drawCodec.encode(op)
          expect(bytes.length).toBeLessThanOrEqual(maxPayload)
          queue.push({ from: id, bytes })
        },
        render: () => {}
      })
    )
  }
  const deliver = () => {
    while (queue.length) {
      const { from, bytes } = queue.shift()!
      for (const [id, e] of engines) if (id !== from) e.receiveDraw(from, drawCodec.decode(bytes))
    }
  }
  const view = (id: string) =>
    engines
      .get(id)!
      .strokes()
      .map((s) => `${s.peerId}:${s.id}:${s.start}:${s.points.join(',')}`)
  return { e: (id: string) => engines.get(id)!, deliver, view, queue }
}

describe('canvas engine', () => {
  it('converges across peers, chunking long strokes by payload size', () => {
    const m = mesh(['a', 'b'], 64) // 64 B → 5 points per chunk
    const a = m.e('a')
    a.begin(pen, 0, 0)
    for (let i = 1; i < 23; i++) a.extend(i * 10, i, 1)
    a.flush()
    a.extend(500, 500, 1)
    a.end()
    expect(m.queue.length).toBeGreaterThan(4)
    m.deliver()
    expect(m.view('b')).toEqual(m.view('a'))
    expect(m.e('b').strokes()[0]?.points.length).toBe(48)
  })

  it('skips points closer than the on-screen step, scaled by zoom', () => {
    const m = mesh(['a'])
    const a = m.e('a')
    a.begin(pen, 0, 0)
    a.extend(1, 0, 1) // 1 px < 1.5 px
    a.extend(1, 0, 4) // 4 px at zoom 4
    a.end()
    expect(a.strokes()[0]?.points).toEqual([0, 0, 1, 0])
  })

  it('sends a tap as a one-point dot', () => {
    const m = mesh(['a', 'b'])
    m.e('a').begin(pen, 7, 8)
    m.e('a').end()
    m.deliver()
    expect(m.e('b').strokes()[0]?.points).toEqual([7, 8])
  })

  it('propagates undo, redo, clear mine and clear all', () => {
    const m = mesh(['a', 'b'])
    const a = m.e('a')
    const b = m.e('b')
    a.begin(pen, 0, 0)
    a.extend(10, 10, 1)
    a.end()
    b.begin(pen, 5, 5)
    b.end()
    m.deliver()
    a.undo()
    m.deliver()
    expect(m.view('b')).toEqual(m.view('a'))
    expect(m.view('a')).toHaveLength(1)
    a.redo()
    m.deliver()
    expect(m.view('b')).toEqual(m.view('a'))
    expect(m.view('a')).toHaveLength(2)
    a.clearMine()
    m.deliver()
    expect(m.view('b')).toEqual(['b:1:0:5,5'])
    b.clearAll()
    m.deliver()
    expect(m.view('a')).toEqual([])
    expect(m.view('b')).toEqual([])
  })

  it('late joiner merges a snapshot with live chunks in any order', () => {
    const m = mesh(['a', 'c'], 64)
    const a = m.e('a')
    const c = m.e('c')
    a.begin(pen, 0, 0)
    for (let i = 1; i < 8; i++) a.extend(i * 10, 0, 1)
    a.flush()
    m.queue.length = 0 // c was not there yet
    const snap = a.snapshot()!
    for (let i = 8; i < 12; i++) a.extend(i * 10, 0, 1)
    a.end()
    m.deliver() // live tail first
    c.receiveSnapshot('a', snap) // snapshot later
    expect(m.view('c')).toEqual(m.view('a'))
    c.receiveSnapshot('a', snap) // duplicate is harmless
    expect(m.view('c')).toEqual(m.view('a'))
  })

  it('remote clear-all cancels an in-progress stroke', () => {
    const m = mesh(['a', 'b'])
    m.e('a').begin(pen, 0, 0)
    m.e('a').flush()
    m.deliver()
    m.e('b').clearAll()
    m.e('b').begin(pen, 1, 1)
    m.e('b').end()
    m.deliver()
    expect(m.e('a').drawing).toBe(false)
  })

  it('ignores garbage snapshots', () => {
    const m = mesh(['a'])
    m.e('a').receiveSnapshot('x', new Uint8Array([4, 0, 1, 9]))
    expect(m.view('a')).toEqual([])
  })
})
