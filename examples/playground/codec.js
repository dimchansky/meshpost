// Pure binary codecs and sanitizers for the playground application layer.
// Meshpost transports raw Uint8Array frames; the app defines its own wire formats here.

export const encoder = new TextEncoder()
export const decoder = new TextDecoder()

export const presetColors = Object.freeze([
  Object.freeze(['Teal', '#0f6b64']),
  Object.freeze(['Charcoal', '#1f2937']),
  Object.freeze(['Red', '#dc2626']),
  Object.freeze(['Orange', '#ea580c']),
  Object.freeze(['Yellow', '#eab308']),
  Object.freeze(['Green', '#16a34a']),
  Object.freeze(['Sky', '#0284c7']),
  Object.freeze(['Blue', '#2563eb']),
  Object.freeze(['Violet', '#7c3aed']),
  Object.freeze(['Pink', '#db2777']),
  Object.freeze(['Brown', '#854d0e']),
  Object.freeze(['White', '#ffffff'])
])

export const brushWidths = Object.freeze([2, 5, 10])
export const eraserWidths = Object.freeze([8, 20, 42])

export const strokeMode = Object.freeze({
  brush: 0,
  eraser: 1
})

export const drawOp = Object.freeze({
  strokeChunk: 1,
  clearMine: 2,
  clearAll: 3,
  snapshot: 4,
  undoStroke: 5
})

export const safePreviewTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function hexToRgb(hex) {
  if (typeof hex !== 'string') return [15, 107, 100]
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [15, 107, 100]
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ]
}

export function rgbToHex(r, g, b) {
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

// Compact 4-byte cursor state codec for createPeerState ({ x, y } in [0, 1] -> 2x uint16 BE).
export const cursorCodec = Object.freeze({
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
})

// Ephemeral 4-byte click ripple packet: [uint16 x, uint16 y].
export function encodeRipple(x, y) {
  const packet = new Uint8Array(4)
  const view = new DataView(packet.buffer)
  view.setUint16(0, Math.round(clampUnit(x) * 65535))
  view.setUint16(2, Math.round(clampUnit(y) * 65535))
  return packet
}

export function decodeRipple(bytes) {
  if (bytes.length !== 4) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    x: view.getUint16(0) / 65535,
    y: view.getUint16(2) / 65535
  }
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

// Stroke chunk (14-byte header):
// [op(1), strokeId(u32), order(u32), mode(u8), widthIdx(u8), r(u8), g(u8), b(u8), ...N * 8-byte u16 segments].
export function encodeStrokeChunk(strokeId, order, mode, widthIdx, hex, segments) {
  const packet = new Uint8Array(14 + segments.length * 8)
  const view = new DataView(packet.buffer)
  const [r, g, b] = hexToRgb(hex)
  packet[0] = drawOp.strokeChunk
  view.setUint32(1, strokeId >>> 0)
  view.setUint32(5, order >>> 0)
  packet[9] = mode === strokeMode.eraser ? strokeMode.eraser : strokeMode.brush
  packet[10] = Math.min(brushWidths.length - 1, Math.max(0, widthIdx | 0))
  packet[11] = r
  packet[12] = g
  packet[13] = b
  writeSegments(view, 14, segments)
  return packet
}

export function decodeStrokeChunk(bytes) {
  if (bytes.length < 22 || bytes[0] !== drawOp.strokeChunk || (bytes.length - 14) % 8 !== 0) {
    return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = (bytes.length - 14) / 8
  return {
    id: view.getUint32(1),
    order: view.getUint32(5),
    mode: bytes[9] === strokeMode.eraser ? strokeMode.eraser : strokeMode.brush,
    widthIdx: Math.min(brushWidths.length - 1, bytes[10]),
    hex: rgbToHex(bytes[11], bytes[12], bytes[13]),
    segments: readSegments(view, 14, count)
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

// Snapshot: [op(1), strokeCount(u16), ...[strokeId(u32), order(u32), mode(u8), widthIdx(u8), r(u8), g(u8), b(u8), segCount(u16), ...segments]].
export function encodeStrokeSnapshot(strokes) {
  const nonEmpty = strokes.filter((s) => s.segments.length > 0).slice(0, 0xffff)
  let totalBytes = 3
  for (const s of nonEmpty) {
    totalBytes += 15 + Math.min(s.segments.length, 0xffff) * 8
  }
  const packet = new Uint8Array(totalBytes)
  const view = new DataView(packet.buffer)
  packet[0] = drawOp.snapshot
  view.setUint16(1, nonEmpty.length)
  let off = 3
  for (const s of nonEmpty) {
    const segCount = Math.min(s.segments.length, 0xffff)
    const [r, g, b] = hexToRgb(s.hex)
    view.setUint32(off, s.id >>> 0)
    view.setUint32(off + 4, s.order >>> 0)
    packet[off + 8] = s.mode === strokeMode.eraser ? strokeMode.eraser : strokeMode.brush
    packet[off + 9] = Math.min(brushWidths.length - 1, Math.max(0, s.widthIdx | 0))
    packet[off + 10] = r
    packet[off + 11] = g
    packet[off + 12] = b
    view.setUint16(off + 13, segCount)
    writeSegments(view, off + 15, s.segments, segCount)
    off += 15 + segCount * 8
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
    if (off + 15 > bytes.length) return null
    const id = view.getUint32(off)
    const order = view.getUint32(off + 4)
    const mode = bytes[off + 8] === strokeMode.eraser ? strokeMode.eraser : strokeMode.brush
    const widthIdx = Math.min(brushWidths.length - 1, bytes[off + 9])
    const hex = rgbToHex(bytes[off + 10], bytes[off + 11], bytes[off + 12])
    const segCount = view.getUint16(off + 13)
    off += 15
    const segBytes = segCount * 8
    if (off + segBytes > bytes.length) return null
    const segments = readSegments(view, off, segCount)
    off += segBytes
    if (segments.length > 0) strokes.push({ id, order, mode, widthIdx, hex, segments })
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
