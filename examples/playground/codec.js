// Pure binary codecs and sanitizers for the playground application layer.
// Meshpost transports raw Uint8Array frames; the app defines its own wire formats here.

export const encoder = new TextEncoder()
export const decoder = new TextDecoder()

export const presetColors = [
  ['Teal', '#0f6b64'],
  ['Charcoal', '#1f2937'],
  ['Red', '#dc2626'],
  ['Orange', '#ea580c'],
  ['Yellow', '#eab308'],
  ['Green', '#16a34a'],
  ['Sky', '#0284c7'],
  ['Blue', '#2563eb'],
  ['Violet', '#7c3aed'],
  ['Pink', '#db2777'],
  ['Brown', '#854d0e'],
  ['White', '#ffffff']
]

export const brushWidths = [2, 5, 10]
export const eraserWidths = [8, 20, 42]

export const strokeMode = {
  brush: 0,
  eraser: 1
}

export const drawOp = {
  strokeChunk: 1,
  clearMine: 2,
  clearAll: 3,
  snapshot: 4,
  undoStroke: 5
}

export const drawChunkHeaderBytes = 14
export const maxStrokesPerPeer = 500
export const maxSegmentsPerPeer = 10_000
// Max valid snapshot: 3 + 500 * 15 + 10_000 * 8 = 87,503 B; cap at 128 KiB to block decode OOM.
export const maxSnapshotBytes = 128 * 1024

export const safePreviewTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function hexToRgb(hex) {
  if (typeof hex !== 'string') return [15, 107, 100]
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [15, 107, 100]
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ]
}

function rgbToHex(r, g, b) {
  const byte = (n) =>
    Math.max(0, Math.min(255, n | 0))
      .toString(16)
      .padStart(2, '0')
  return '#' + byte(r) + byte(g) + byte(b)
}

export function sanitizeName(raw) {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 24) : ''
}

export function sanitizeFileName(raw) {
  if (typeof raw !== 'string') return 'file'
  const clean = raw
    .replace(/[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]/g, '_')
    .trim()
    .slice(0, 128)
  return clean || 'file'
}

export function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
}

function clampUnit(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

// Compact 4-byte position codec shared by cursor PeerState and ripple CodecChannel ([u16 x, u16 y]).
export const cursorCodec = {
  encode(value) {
    if (!value || typeof value !== 'object') throw new TypeError('Invalid cursor state')
    const packet = new Uint8Array(4)
    const view = new DataView(packet.buffer)
    view.setUint16(0, Math.round(clampUnit(value.x) * 65535))
    view.setUint16(2, Math.round(clampUnit(value.y) * 65535))
    return packet
  },
  decode(bytes) {
    if (bytes.length !== 4) throw new Error('Invalid cursor packet')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return {
      x: view.getUint16(0) / 65535,
      y: view.getUint16(2) / 65535
    }
  }
}

function writeStrokeHeader(view, bytes, offset, stroke) {
  const [r, g, b] = hexToRgb(stroke.hex)
  view.setUint32(offset, stroke.id >>> 0)
  view.setUint32(offset + 4, stroke.order >>> 0)
  bytes[offset + 8] = stroke.mode === strokeMode.eraser ? strokeMode.eraser : strokeMode.brush
  bytes[offset + 9] = Math.min(brushWidths.length - 1, Math.max(0, stroke.widthIdx | 0))
  bytes[offset + 10] = r
  bytes[offset + 11] = g
  bytes[offset + 12] = b
}

function readStrokeHeader(view, bytes, offset) {
  return {
    id: view.getUint32(offset),
    order: view.getUint32(offset + 4),
    mode: bytes[offset + 8] === strokeMode.eraser ? strokeMode.eraser : strokeMode.brush,
    widthIdx: Math.min(brushWidths.length - 1, bytes[offset + 9]),
    hex: rgbToHex(bytes[offset + 10], bytes[offset + 11], bytes[offset + 12])
  }
}

function writeSegments(view, offset, segments, count = segments.length) {
  for (let i = 0; i < count; i++) {
    const [x1, y1, x2, y2] = segments[i]
    const off = offset + i * 8
    view.setUint16(off, Math.round(clampUnit(x1) * 65535))
    view.setUint16(off + 2, Math.round(clampUnit(y1) * 65535))
    view.setUint16(off + 4, Math.round(clampUnit(x2) * 65535))
    view.setUint16(off + 6, Math.round(clampUnit(y2) * 65535))
  }
}

function readSegments(view, offset, count) {
  const out = new Array(count)
  for (let i = 0; i < count; i++) {
    const off = offset + i * 8
    out[i] = [
      view.getUint16(off) / 65535,
      view.getUint16(off + 2) / 65535,
      view.getUint16(off + 4) / 65535,
      view.getUint16(off + 6) / 65535
    ]
  }
  return out
}

// Binary Codec<DrawOp> for createCodecChannel(room, 'draw', drawCodec, { delivery: 'reliable' }):
// - chunk:     [0x01, ...13B stroke header, ...N * 8B segments]
// - clearMine: [0x02]
// - clearAll:  [0x03]
// - undo:      [0x05, strokeId(u32)]
export const drawCodec = {
  encode(op) {
    if (!op || typeof op !== 'object') throw new TypeError('Invalid draw op')
    if (op.kind === 'chunk') {
      const segs = op.segments
      if (!Array.isArray(segs) || segs.length === 0) throw new TypeError('Empty stroke chunk')
      const packet = new Uint8Array(drawChunkHeaderBytes + segs.length * 8)
      const view = new DataView(packet.buffer)
      packet[0] = drawOp.strokeChunk
      writeStrokeHeader(view, packet, 1, op.stroke)
      writeSegments(view, drawChunkHeaderBytes, segs)
      return packet
    }
    if (op.kind === 'undo') {
      const packet = new Uint8Array(5)
      packet[0] = drawOp.undoStroke
      new DataView(packet.buffer).setUint32(1, op.id >>> 0)
      return packet
    }
    if (op.kind === 'clearMine') return new Uint8Array([drawOp.clearMine])
    if (op.kind === 'clearAll') return new Uint8Array([drawOp.clearAll])
    throw new TypeError('Unknown draw op')
  },
  decode(bytes) {
    if (bytes.length === 0) throw new Error('Empty draw packet')
    const op = bytes[0]
    if (op === drawOp.strokeChunk) {
      if (
        bytes.length < drawChunkHeaderBytes + 8 ||
        (bytes.length - drawChunkHeaderBytes) % 8 !== 0
      ) {
        throw new Error('Invalid stroke chunk')
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const count = (bytes.length - drawChunkHeaderBytes) / 8
      return {
        kind: 'chunk',
        stroke: readStrokeHeader(view, bytes, 1),
        segments: readSegments(view, drawChunkHeaderBytes, count)
      }
    }
    if (op === drawOp.undoStroke) {
      if (bytes.length !== 5) throw new Error('Invalid undo packet')
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return { kind: 'undo', id: view.getUint32(1) }
    }
    if (op === drawOp.clearMine && bytes.length === 1) return { kind: 'clearMine' }
    if (op === drawOp.clearAll && bytes.length === 1) return { kind: 'clearAll' }
    throw new Error('Unknown draw op')
  }
}

// Snapshot: [op(1), strokeCount(u16), ...[13B header, segCount(u16), ...segments]].
export function encodeStrokeSnapshot(strokes) {
  const nonEmpty = strokes.filter((s) => s.segments.length > 0).slice(0, maxStrokesPerPeer)
  let totalBytes = 3
  for (const s of nonEmpty) {
    totalBytes += 15 + Math.min(s.segments.length, maxSegmentsPerPeer) * 8
  }
  const packet = new Uint8Array(totalBytes)
  const view = new DataView(packet.buffer)
  packet[0] = drawOp.snapshot
  view.setUint16(1, nonEmpty.length)
  let off = 3
  for (const s of nonEmpty) {
    const segCount = Math.min(s.segments.length, maxSegmentsPerPeer)
    writeStrokeHeader(view, packet, off, s)
    view.setUint16(off + 13, segCount)
    writeSegments(view, off + 15, s.segments, segCount)
    off += 15 + segCount * 8
  }
  return packet
}

export function decodeStrokeSnapshot(
  bytes,
  { maxStrokes = maxStrokesPerPeer, maxSegments = maxSegmentsPerPeer } = {}
) {
  if (bytes.length < 3 || bytes.length > maxSnapshotBytes || bytes[0] !== drawOp.snapshot) {
    return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const strokeCount = view.getUint16(1)
  if (strokeCount > maxStrokes) return null
  const strokes = []
  const seenIds = new Set()
  let totalSegments = 0
  let off = 3
  for (let i = 0; i < strokeCount; i++) {
    if (off + 15 > bytes.length) return null
    const header = readStrokeHeader(view, bytes, off)
    const segCount = view.getUint16(off + 13)
    off += 15
    const segBytes = segCount * 8
    if (off + segBytes > bytes.length) return null
    if (totalSegments + segCount > maxSegments) return null
    if (seenIds.has(header.id)) return null
    seenIds.add(header.id)
    const segments = readSegments(view, off, segCount)
    off += segBytes
    totalSegments += segCount
    if (segments.length > 0) strokes.push({ ...header, segments })
  }
  if (off !== bytes.length) return null
  return strokes
}

export function isChatPayload(value) {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof value.text === 'string' &&
    value.text.length > 0 &&
    value.text.length <= 4000
  )
}

export function isPresencePayload(value) {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.name === 'string' &&
    value.name.length <= 64 &&
    (value.tool === 'brush' || value.tool === 'eraser') &&
    typeof value.color === 'string' &&
    /^#[0-9a-fA-F]{6}$/.test(value.color)
  )
}

export function isPingRequest(value) {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof value.sentAt === 'number' &&
    Number.isFinite(value.sentAt)
  )
}

export function isPingResponse(value) {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof value.serverNow === 'number' &&
    Number.isFinite(value.serverNow)
  )
}

// File envelope: [metaLen (u16 BE), ...utf8(JSON({ name, type, direct })), ...fileBytes].
export function encodeFileEnvelope(meta, fileBytes) {
  const metaBytes = encoder.encode(JSON.stringify(meta))
  if (metaBytes.byteLength > 0xffff) throw new Error('File metadata too large')
  const out = new Uint8Array(2 + metaBytes.byteLength + fileBytes.byteLength)
  out[0] = (metaBytes.byteLength >>> 8) & 0xff
  out[1] = metaBytes.byteLength & 0xff
  out.set(metaBytes, 2)
  out.set(fileBytes, 2 + metaBytes.byteLength)
  return out
}

export function decodeFileEnvelope(bytes) {
  if (bytes.length < 2) return null
  const metaLen = (bytes[0] << 8) | bytes[1]
  if (bytes.length < 2 + metaLen) return null
  try {
    const meta = JSON.parse(decoder.decode(bytes.subarray(2, 2 + metaLen)))
    if (!meta || typeof meta !== 'object') return null
    return {
      name: sanitizeFileName(meta.name),
      type: typeof meta.type === 'string' ? meta.type.slice(0, 128) : 'application/octet-stream',
      direct: Boolean(meta.direct),
      data: bytes.subarray(2 + metaLen)
    }
  } catch {
    return null
  }
}
