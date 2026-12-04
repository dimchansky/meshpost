// Pure binary codecs and sanitizers for the playground application layer.
// Meshpost transports raw Uint8Array frames; the app defines its own wire formats here.

export const encoder = new TextEncoder()
export const decoder = new TextDecoder()

export const drawOp = Object.freeze({
  segments: 1,
  clearMine: 2,
  clearAll: 3,
  snapshot: 4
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

// Canvas segments: 1 byte op + N * 8 bytes (uint16 x1, y1, x2, y2).
export function encodeSegments(op, segments) {
  const packet = new Uint8Array(1 + segments.length * 8)
  packet[0] = op
  const view = new DataView(packet.buffer)
  for (let i = 0; i < segments.length; i++) {
    const [x1, y1, x2, y2] = segments[i]
    const off = 1 + i * 8
    view.setUint16(off, Math.round(x1 * 65535))
    view.setUint16(off + 2, Math.round(y1 * 65535))
    view.setUint16(off + 4, Math.round(x2 * 65535))
    view.setUint16(off + 6, Math.round(y2 * 65535))
  }
  return packet
}

export function decodeSegments(bytes) {
  const count = Math.floor((bytes.length - 1) / 8)
  const out = new Array(count)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < count; i++) {
    const off = 1 + i * 8
    out[i] = [
      view.getUint16(off) / 65535,
      view.getUint16(off + 2) / 65535,
      view.getUint16(off + 4) / 65535,
      view.getUint16(off + 6) / 65535
    ]
  }
  return out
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
  if (bytes.byteLength < 2) return null
  const metaLen = (bytes[0] << 8) | bytes[1]
  if (bytes.byteLength < 2 + metaLen) return null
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
