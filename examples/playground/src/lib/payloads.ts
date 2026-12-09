// Application payload validators and the file envelope. meshpost moves bytes; the playground
// defines what those bytes mean and validates everything it receives from peers.

import { decoder, encoder, sanitizeFileName } from './format'

export interface ChatPayload {
  text: string
}
export interface PresencePayload {
  name: string
  tool: 'brush' | 'eraser'
  color: string
}
export interface PingRequest {
  sentAt: number
}
export interface PingResponse {
  serverNow: number
}

export const maxChatChars = 4000
export const maxFileBytes = 8 * 1024 * 1024
export const safePreviewTypes: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isChatPayload(value: unknown): value is ChatPayload {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    value.text.length > 0 &&
    value.text.length <= maxChatChars
  )
}

export function isPresencePayload(value: unknown): value is PresencePayload {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    value.name.length <= 64 &&
    (value.tool === 'brush' || value.tool === 'eraser') &&
    typeof value.color === 'string' &&
    /^#[0-9a-fA-F]{6}$/.test(value.color)
  )
}

export function isPingRequest(value: unknown): value is PingRequest {
  return isRecord(value) && typeof value.sentAt === 'number' && Number.isFinite(value.sentAt)
}

export function isPingResponse(value: unknown): value is PingResponse {
  return isRecord(value) && typeof value.serverNow === 'number' && Number.isFinite(value.serverNow)
}

export interface FileMeta {
  name: string
  type: string
  direct: boolean
}
export interface DecodedFile extends FileMeta {
  data: Uint8Array
}

/** File envelope: [metaLen u16 BE][utf8 JSON {name, type, direct}][file bytes]. */
export function encodeFileEnvelope(meta: FileMeta, fileBytes: Uint8Array): Uint8Array {
  const metaBytes = encoder.encode(JSON.stringify(meta))
  if (metaBytes.byteLength > 0xffff) throw new Error('File metadata too large')
  const out = new Uint8Array(2 + metaBytes.byteLength + fileBytes.byteLength)
  out[0] = (metaBytes.byteLength >>> 8) & 0xff
  out[1] = metaBytes.byteLength & 0xff
  out.set(metaBytes, 2)
  out.set(fileBytes, 2 + metaBytes.byteLength)
  return out
}

export function decodeFileEnvelope(bytes: Uint8Array): DecodedFile | null {
  if (bytes.length < 2) return null
  const metaLen = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0)
  if (bytes.length < 2 + metaLen) return null
  try {
    const meta: unknown = JSON.parse(decoder.decode(bytes.subarray(2, 2 + metaLen)))
    if (!isRecord(meta)) return null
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

/** MIME used to serve a received file: images we can preview safely, everything else opaque. */
export function servedMimeType(type: string): string {
  return safePreviewTypes.has(type) ? type : 'application/octet-stream'
}
