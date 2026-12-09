// Binary wire formats for the shared infinite canvas (world coordinates, float32).
//
// World units are CSS pixels at zoom 1. Every coordinate is finite and |v| <= worldLimit;
// decoders reject anything else, so a malicious peer can't inject NaN/Infinity or absurd extents.
//
// cursor2 / ripple2:  [f32 x][f32 y]                                             (8 B)
// draw2 chunk:        [0x01][u32 id][u32 order][u8 mode][u8 width][u8 r,g,b][u32 start][N × (f32 x, f32 y)]
// draw2 clearMine:    [0x02]
// draw2 clearAll:     [0x03]
// draw2 undo:         [0x05][u32 id]
// draw-snap2:         [0x04][u16 strokes] then per stroke [13 B header][u32 start][u16 n][n points]
//
// `start` is the index of the chunk's first point within its stroke. It makes merging live
// chunks with an in-flight snapshot idempotent: the same index always carries the same point.

import type { Codec } from '@dimchansky/meshpost/channel'

export const worldLimit = 100_000

export const strokeMode = { brush: 0, eraser: 1 } as const
export type StrokeMode = (typeof strokeMode)[keyof typeof strokeMode]

/** Width index 0..2 → world units. Ink scales with zoom, so it looks the same on every screen. */
export const brushWidths = [2, 5, 10] as const
export const eraserWidths = [8, 20, 42] as const
export type WidthIndex = 0 | 1 | 2

export const presetColors: ReadonlyArray<readonly [name: string, hex: string]> = [
  ['Ink', '#0b0b0f'],
  ['Graphite', '#636366'],
  ['Red', '#ff3b30'],
  ['Orange', '#ff9500'],
  ['Yellow', '#ffcc00'],
  ['Green', '#34c759'],
  ['Teal', '#00a3a3'],
  ['Blue', '#0a84ff'],
  ['Indigo', '#5856d6'],
  ['Purple', '#af52de'],
  ['Pink', '#ff2d55'],
  ['White', '#ffffff']
]

export const maxStrokesPerPeer = 500
export const maxPointsPerPeer = 10_000
/** Largest valid snapshot: 3 + 500 × 19 + 10 000 × 8 = 89 503 B. The cap blocks decode OOM. */
export const maxSnapshotBytes = 128 * 1024

const opChunk = 0x01
const opClearMine = 0x02
const opClearAll = 0x03
const opSnapshot = 0x04
const opUndo = 0x05
const strokeHeaderBytes = 13
export const chunkHeaderBytes = 1 + strokeHeaderBytes + 4

export interface Point {
  x: number
  y: number
}

export interface StrokeMeta {
  id: number
  order: number
  mode: StrokeMode
  width: WidthIndex
  hex: string
}

/** Flat point list [x0, y0, x1, y1, …] plus the stroke-relative index of its first point. */
export interface StrokePoints {
  start: number
  points: number[]
}

export type DrawOp =
  | ({ kind: 'chunk'; stroke: StrokeMeta } & StrokePoints)
  | { kind: 'undo'; id: number }
  | { kind: 'clearMine' }
  | { kind: 'clearAll' }

export type SnapshotStroke = StrokeMeta & StrokePoints

export function clampWorld(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(-worldLimit, Math.min(worldLimit, v))
}

function readWorld(view: DataView, offset: number): number {
  const v = view.getFloat32(offset)
  if (!Number.isFinite(v) || Math.abs(v) > worldLimit) throw new Error('Coordinate out of range')
  return v
}

export function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [11, 11, 15]
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ]
}

export function rgbToHex(r: number, g: number, b: number): string {
  const byte = (n: number) =>
    Math.max(0, Math.min(255, n | 0))
      .toString(16)
      .padStart(2, '0')
  return '#' + byte(r) + byte(g) + byte(b)
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export const pointCodec: Codec<Point> = {
  encode(value) {
    const packet = new Uint8Array(8)
    const view = viewOf(packet)
    view.setFloat32(0, clampWorld(value.x))
    view.setFloat32(4, clampWorld(value.y))
    return packet
  },
  decode(bytes) {
    if (bytes.length !== 8) throw new Error('Invalid point packet')
    const view = viewOf(bytes)
    return { x: readWorld(view, 0), y: readWorld(view, 4) }
  }
}

function writeHeader(view: DataView, bytes: Uint8Array, offset: number, s: StrokeMeta): void {
  const [r, g, b] = hexToRgb(s.hex)
  view.setUint32(offset, s.id >>> 0)
  view.setUint32(offset + 4, s.order >>> 0)
  bytes[offset + 8] = s.mode === strokeMode.eraser ? strokeMode.eraser : strokeMode.brush
  bytes[offset + 9] = Math.min(2, Math.max(0, s.width | 0))
  bytes[offset + 10] = r
  bytes[offset + 11] = g
  bytes[offset + 12] = b
}

function readHeader(view: DataView, bytes: Uint8Array, offset: number): StrokeMeta {
  const mode = bytes[offset + 8]
  const width = bytes[offset + 9] ?? 0
  if (mode !== strokeMode.brush && mode !== strokeMode.eraser) throw new Error('Invalid mode')
  if (width > 2) throw new Error('Invalid width')
  return {
    id: view.getUint32(offset),
    order: view.getUint32(offset + 4),
    mode,
    width: width as WidthIndex,
    hex: rgbToHex(bytes[offset + 10] ?? 0, bytes[offset + 11] ?? 0, bytes[offset + 12] ?? 0)
  }
}

function writePoints(view: DataView, offset: number, points: readonly number[], n: number): void {
  for (let i = 0; i < n * 2; i++) view.setFloat32(offset + i * 4, clampWorld(points[i] ?? 0))
}

function readPoints(view: DataView, offset: number, n: number): number[] {
  const out = new Array<number>(n * 2)
  for (let i = 0; i < n * 2; i++) out[i] = readWorld(view, offset + i * 4)
  return out
}

/** Points that fit into one draw2 packet of `maxPayloadBytes`. */
export function pointsPerChunk(maxPayloadBytes: number): number {
  return Math.max(1, Math.floor((maxPayloadBytes - chunkHeaderBytes) / 8))
}

export const drawCodec: Codec<DrawOp> = {
  encode(op) {
    switch (op.kind) {
      case 'chunk': {
        const n = op.points.length / 2
        if (n < 1 || !Number.isInteger(n)) throw new TypeError('Empty or odd stroke chunk')
        const packet = new Uint8Array(chunkHeaderBytes + n * 8)
        const view = viewOf(packet)
        packet[0] = opChunk
        writeHeader(view, packet, 1, op.stroke)
        view.setUint32(1 + strokeHeaderBytes, op.start >>> 0)
        writePoints(view, chunkHeaderBytes, op.points, n)
        return packet
      }
      case 'undo': {
        const packet = new Uint8Array(5)
        packet[0] = opUndo
        viewOf(packet).setUint32(1, op.id >>> 0)
        return packet
      }
      case 'clearMine':
        return new Uint8Array([opClearMine])
      case 'clearAll':
        return new Uint8Array([opClearAll])
    }
  },
  decode(bytes) {
    const op = bytes[0]
    if (op === opChunk) {
      const body = bytes.length - chunkHeaderBytes
      if (body < 8 || body % 8 !== 0) throw new Error('Invalid stroke chunk')
      const view = viewOf(bytes)
      return {
        kind: 'chunk',
        stroke: readHeader(view, bytes, 1),
        start: view.getUint32(1 + strokeHeaderBytes),
        points: readPoints(view, chunkHeaderBytes, body / 8)
      }
    }
    if (op === opUndo && bytes.length === 5) return { kind: 'undo', id: viewOf(bytes).getUint32(1) }
    if (op === opClearMine && bytes.length === 1) return { kind: 'clearMine' }
    if (op === opClearAll && bytes.length === 1) return { kind: 'clearAll' }
    throw new Error('Unknown draw op')
  }
}

export function encodeSnapshot(strokes: readonly SnapshotStroke[]): Uint8Array {
  const kept: SnapshotStroke[] = []
  let points = 0
  for (const s of strokes) {
    const n = s.points.length / 2
    if (n < 1 || kept.length >= maxStrokesPerPeer || points + n > maxPointsPerPeer) continue
    if (n > 0xffff) continue
    kept.push(s)
    points += n
  }
  const packet = new Uint8Array(3 + kept.length * (strokeHeaderBytes + 6) + points * 8)
  const view = viewOf(packet)
  packet[0] = opSnapshot
  view.setUint16(1, kept.length)
  let off = 3
  for (const s of kept) {
    const n = s.points.length / 2
    writeHeader(view, packet, off, s)
    view.setUint32(off + strokeHeaderBytes, s.start >>> 0)
    view.setUint16(off + strokeHeaderBytes + 4, n)
    off += strokeHeaderBytes + 6
    writePoints(view, off, s.points, n)
    off += n * 8
  }
  return packet
}

/** Returns null for anything malformed, oversized, duplicated, or out of range. */
export function decodeSnapshot(bytes: Uint8Array): SnapshotStroke[] | null {
  if (bytes.length < 3 || bytes.length > maxSnapshotBytes || bytes[0] !== opSnapshot) return null
  try {
    const view = viewOf(bytes)
    const count = view.getUint16(1)
    if (count > maxStrokesPerPeer) return null
    const strokes: SnapshotStroke[] = []
    const seen = new Set<number>()
    let total = 0
    let off = 3
    for (let i = 0; i < count; i++) {
      if (off + strokeHeaderBytes + 6 > bytes.length) return null
      const header = readHeader(view, bytes, off)
      const start = view.getUint32(off + strokeHeaderBytes)
      const n = view.getUint16(off + strokeHeaderBytes + 4)
      off += strokeHeaderBytes + 6
      if (n < 1 || off + n * 8 > bytes.length) return null
      total += n
      if (total > maxPointsPerPeer || seen.has(header.id)) return null
      seen.add(header.id)
      strokes.push({ ...header, start, points: readPoints(view, off, n) })
      off += n * 8
    }
    return off === bytes.length ? strokes : null
  } catch {
    return null
  }
}
