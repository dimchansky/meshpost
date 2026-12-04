// Pure binary codecs and sanitizers for the playground application layer.
// Meshpost transports raw Uint8Array frames; the app defines its own wire formats here.

export const encoder = new TextEncoder()
export const decoder = new TextDecoder()

export const brushColors = Object.freeze([
  '#0f6b64',
  '#1d4ed8',
  '#b91c1c',
  '#d97706',
  '#7c3aed',
  '#1f2937'
])

export const brushWidths = Object.freeze([2, 4, 8])

export const drawOp = Object.freeze({
  strokeChunk: 1,
  clearMine: 2,
  clearAll: 3,
  snapshot: 4,
  undoStroke: 5
})

export const safePreviewTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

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

// Pointer packet: 9 bytes (uint32 seq, uint16 x, uint16 y, uint8 click).
export function encodePointer(seq, x, y, click = false) {
  const packet = new Uint8Array(9)
  const view = new DataView(packet.buffer)
  view.setUint32(0, seq)
  view.setUint16(4, Math.round(x * 65535))
  view.setUint16(6, Math.round(y * 65535))
  packet[8] = click ? 1 : 0
  return packet
}

export function decodePointer(bytes) {
  if (bytes.length !== 9) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    seq: view.getUint32(0),
    x: view.getUint16(4) / 65535,
    y: view.getUint16(6) / 65535,
    click: bytes[8] === 1
  }
}

// Unreliable packets can arrive out of order. Keep only newer uint32 sequence numbers.
export function isStaleSequence(seq, last) {
  if (last === undefined) return false
  return seq === last || (seq - last) >>> 0 >= 0x80000000
}

function writeSegments(view, offset, segments, count = segments.length) {
  for (let i = 0; i < count; i++) {
    const [x1, y1, x2, y2] = segments[i]
    const off = offset + i * 8
    view.setUint16(off, Math.round(x1 * 65535))
    view.setUint16(off + 2, Math.round(y1 * 65535))
    view.setUint16(off + 4, Math.round(x2 * 65535))
    view.setUint16(off + 6, Math.round(y2 * 65535))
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

// Stroke chunk: [op(1), strokeId(u32), colorIdx(u8), widthIdx(u8), ...N * 8-byte u16 segments].
export function encodeStrokeChunk(strokeId, colorIdx, widthIdx, segments) {
  const packet = new Uint8Array(7 + segments.length * 8)
  const view = new DataView(packet.buffer)
  packet[0] = drawOp.strokeChunk
  view.setUint32(1, strokeId >>> 0)
  packet[5] = Math.min(brushColors.length - 1, Math.max(0, colorIdx | 0))
  packet[6] = Math.min(brushWidths.length - 1, Math.max(0, widthIdx | 0))
  writeSegments(view, 7, segments)
  return packet
}

export function decodeStrokeChunk(bytes) {
  if (bytes.length < 15 || bytes[0] !== drawOp.strokeChunk || (bytes.length - 7) % 8 !== 0) {
    return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = (bytes.length - 7) / 8
  return {
    id: view.getUint32(1),
    colorIdx: Math.min(brushColors.length - 1, bytes[5]),
    widthIdx: Math.min(brushWidths.length - 1, bytes[6]),
    segments: readSegments(view, 7, count)
  }
}

// Undo stroke: [op(1), strokeId(u32)].
export function encodeUndoStroke(strokeId) {
  const packet = new Uint8Array(5)
  const view = new DataView(packet.buffer)
  packet[0] = drawOp.undoStroke
  view.setUint32(1, strokeId >>> 0)
  return packet
}

export function decodeUndoStroke(bytes) {
  if (bytes.length !== 5 || bytes[0] !== drawOp.undoStroke) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return view.getUint32(1)
}

// Snapshot: [op(1), strokeCount(u16), ...[strokeId(u32), colorIdx(u8), widthIdx(u8), segCount(u16), ...segments]].
export function encodeStrokeSnapshot(strokes) {
  const nonEmpty = strokes.filter((s) => s.segments.length > 0).slice(0, 0xffff)
  let totalBytes = 3
  for (const s of nonEmpty) {
    totalBytes += 8 + Math.min(s.segments.length, 0xffff) * 8
  }
  const packet = new Uint8Array(totalBytes)
  const view = new DataView(packet.buffer)
  packet[0] = drawOp.snapshot
  view.setUint16(1, nonEmpty.length)
  let off = 3
  for (const s of nonEmpty) {
    const segCount = Math.min(s.segments.length, 0xffff)
    view.setUint32(off, s.id >>> 0)
    packet[off + 4] = Math.min(brushColors.length - 1, Math.max(0, s.colorIdx | 0))
    packet[off + 5] = Math.min(brushWidths.length - 1, Math.max(0, s.widthIdx | 0))
    view.setUint16(off + 6, segCount)
    writeSegments(view, off + 8, s.segments, segCount)
    off += 8 + segCount * 8
  }
  return packet
}

export function decodeStrokeSnapshot(bytes) {
  if (bytes.length < 3 || bytes[0] !== drawOp.snapshot) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const strokeCount = view.getUint16(1)
  const strokes = []
  let off = 3
  for (let i = 0; i < strokeCount; i++) {
    if (off + 8 > bytes.length) return null
    const id = view.getUint32(off)
    const colorIdx = Math.min(brushColors.length - 1, bytes[off + 4])
    const widthIdx = Math.min(brushWidths.length - 1, bytes[off + 5])
    const segCount = view.getUint16(off + 6)
    off += 8
    const segBytes = segCount * 8
    if (off + segBytes > bytes.length) return null
    const segments = readSegments(view, off, segCount)
    off += segBytes
    if (segments.length > 0) strokes.push({ id, colorIdx, widthIdx, segments })
  }
  if (off !== bytes.length) return null
  return strokes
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
