import { describe, expect, it } from 'vitest'
import {
  chunkHeaderBytes,
  decodeSnapshot,
  drawCodec,
  encodeSnapshot,
  maxSnapshotBytes,
  pointCodec,
  pointsPerChunk,
  strokeMode,
  worldLimit,
  type SnapshotStroke
} from '../src/lib/canvas/codec'

const stroke = (over: Partial<SnapshotStroke> = {}): SnapshotStroke => ({
  id: 1,
  order: 1,
  mode: strokeMode.brush,
  width: 1,
  hex: '#0a84ff',
  start: 0,
  points: [0, 0, 10, 10],
  ...over
})

describe('canvas codec: draw2', () => {
  it('round-trips chunks with start index and float world coordinates', () => {
    const bytes = drawCodec.encode({
      kind: 'chunk',
      stroke: { id: 7, order: 42, mode: strokeMode.eraser, width: 2, hex: '#dc2626' },
      start: 300,
      points: [-1234.5, 99.25, 0.5, -0.125]
    })
    expect(bytes.length).toBe(chunkHeaderBytes + 16)
    const op = drawCodec.decode(bytes)
    expect(op).toEqual({
      kind: 'chunk',
      stroke: { id: 7, order: 42, mode: strokeMode.eraser, width: 2, hex: '#dc2626' },
      start: 300,
      points: [-1234.5, 99.25, 0.5, -0.125]
    })
  })

  it('clamps non-finite and out-of-range coordinates on encode', () => {
    const op = drawCodec.decode(
      drawCodec.encode({
        kind: 'chunk',
        stroke: { id: 1, order: 1, mode: 0, width: 0, hex: '#000000' },
        start: 0,
        points: [NaN, Infinity, -1e9, 5]
      })
    )
    expect(op.kind === 'chunk' && op.points).toEqual([0, 0, -worldLimit, 5])
  })

  it('round-trips control ops', () => {
    for (const op of [
      { kind: 'undo', id: 99 },
      { kind: 'clearMine' },
      { kind: 'clearAll' }
    ] as const) {
      expect(drawCodec.decode(drawCodec.encode(op))).toEqual(op)
    }
  })

  it('rejects malformed and hostile frames', () => {
    expect(() => drawCodec.decode(new Uint8Array([]))).toThrow()
    expect(() => drawCodec.decode(new Uint8Array([0x04, 0, 0]))).toThrow()
    expect(() => drawCodec.decode(new Uint8Array([0x03, 0]))).toThrow()
    expect(() => drawCodec.decode(new Uint8Array([0x01, 1, 2, 3]))).toThrow()
    expect(() => drawCodec.decode(new Uint8Array([0x05, 1, 2]))).toThrow()
    const good = drawCodec.encode({
      kind: 'chunk',
      stroke: { id: 1, order: 1, mode: 0, width: 0, hex: '#000000' },
      start: 0,
      points: [1, 2]
    })
    const bad = (mutate: (v: DataView, b: Uint8Array) => void) => {
      const b = good.slice()
      mutate(new DataView(b.buffer), b)
      return b
    }
    expect(() => drawCodec.decode(bad((v) => v.setFloat32(chunkHeaderBytes, NaN)))).toThrow()
    expect(() => drawCodec.decode(bad((v) => v.setFloat32(chunkHeaderBytes + 4, 1e6)))).toThrow()
    expect(() => drawCodec.decode(bad((_, b) => (b[9] = 7)))).toThrow() // mode
    expect(() => drawCodec.decode(bad((_, b) => (b[10] = 3)))).toThrow() // width
    expect(() => drawCodec.decode(good.slice(0, good.length - 1))).toThrow()
  })

  it('computes points per chunk within the payload budget', () => {
    expect(pointsPerChunk(16 * 1024)).toBe(Math.floor((16 * 1024 - chunkHeaderBytes) / 8))
    expect(pointsPerChunk(1)).toBe(1)
  })
})

describe('canvas codec: cursor2 / ripple2 points', () => {
  it('round-trips and validates world points', () => {
    expect(pointCodec.decode(pointCodec.encode({ x: -50.5, y: 1024 }))).toEqual({
      x: -50.5,
      y: 1024
    })
    expect(() => pointCodec.decode(new Uint8Array(4))).toThrow()
    const b = new Uint8Array(8)
    new DataView(b.buffer).setFloat32(0, Infinity)
    expect(() => pointCodec.decode(b)).toThrow()
  })
})

describe('canvas codec: draw-snap2', () => {
  it('round-trips snapshots including start offsets', () => {
    const strokes = [
      stroke(),
      stroke({ id: 2, order: 5, start: 12, mode: 1, width: 0, points: [1, 2] })
    ]
    expect(decodeSnapshot(encodeSnapshot(strokes))).toEqual(strokes)
  })

  it('drops empty strokes on encode and rejects duplicates, truncation, and oversize', () => {
    expect(decodeSnapshot(encodeSnapshot([stroke({ points: [] })]))).toEqual([])
    expect(decodeSnapshot(encodeSnapshot([stroke(), stroke({ order: 2 })]))).toBeNull()
    const ok = encodeSnapshot([stroke()])
    expect(decodeSnapshot(ok.slice(0, ok.length - 1))).toBeNull()
    const trailing = new Uint8Array(ok.length + 1)
    trailing.set(ok)
    expect(decodeSnapshot(trailing)).toBeNull()
    const huge = new Uint8Array(maxSnapshotBytes + 1)
    huge[0] = 0x04
    expect(decodeSnapshot(huge)).toBeNull()
    const outOfRange = ok.slice()
    new DataView(outOfRange.buffer).setFloat32(3 + 19, 1e7)
    expect(decodeSnapshot(outOfRange)).toBeNull()
  })

  it('stays under the byte cap at the per-peer limits', () => {
    const many: SnapshotStroke[] = []
    for (let i = 0; i < 500; i++)
      many.push(stroke({ id: i + 1, order: i + 1, points: new Array(40).fill(1) }))
    const bytes = encodeSnapshot(many)
    expect(bytes.length).toBeLessThanOrEqual(maxSnapshotBytes)
    expect(decodeSnapshot(bytes)?.length).toBe(500)
  })
})
