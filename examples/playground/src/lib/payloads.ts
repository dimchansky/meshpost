// Application payload validators and the file envelope. meshpost moves bytes; the playground
// defines what those bytes mean and validates everything it receives from peers.

import { isLamport, isMessageId, maxOutboxItems } from './chatHistory'
import { decoder, encoder, sanitizeFileName } from './format'

/** A chat message on the wire: live (chat, direct) and replayed to newcomers (history). */
export interface ChatPayload {
  text: string
  /** Random id: de-duplicates history against what already arrived. */
  id: string
  /** Lamport time: orders history causally (see chatHistory.ts). */
  lc: number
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
    value.text.length <= maxChatChars &&
    isMessageId(value.id) &&
    isLamport(value.lc)
  )
}

/** "Send me your history; I already have these of your messages." */
export interface HistoryRequest {
  have: string[]
}

export function isHistoryRequest(value: unknown): value is HistoryRequest {
  return (
    isRecord(value) &&
    Array.isArray(value.have) &&
    value.have.length <= maxOutboxItems &&
    value.have.every(isMessageId)
  )
}

/** A peer's own room-wide text history: its clock and messages, oldest first. */
export interface HistoryBundle {
  now: number
  items: ChatPayload[]
  /** Ids of my messages I deleted (so a peer returning after a blip drops them too). */
  deleted: string[]
  /** I deleted all my messages up to this Lamport time (0: never). */
  upTo: number
}

/** "Delete these messages of mine" or "delete all my messages up to this Lamport time". */
export type DeletePayload = { ids: string[] } | { upTo: number }

export function isDeletePayload(value: unknown): value is DeletePayload {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 1) return false
  if (keys[0] === 'upTo') return isLamport(value.upTo)
  return (
    keys[0] === 'ids' &&
    Array.isArray(value.ids) &&
    value.ids.length > 0 &&
    value.ids.length <= maxDeletedIds &&
    value.ids.every(isMessageId)
  )
}

/** Deleted ids I remember (and accept from a peer in one bundle). */
export const maxDeletedIds = maxOutboxItems * 2

/** Upper bound for a bundle on the wire (every message at the length limit, UTF-8). */
export const maxHistoryBundleBytes =
  maxOutboxItems * (maxChatChars * 3 + 96) + maxDeletedIds * 40 + 128

export function encodeHistoryBundle(bundle: HistoryBundle): Uint8Array {
  return encoder.encode(JSON.stringify(bundle))
}

export function decodeHistoryBundle(bytes: Uint8Array): HistoryBundle | null {
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes))
    if (!isRecord(value) || !isLamport(value.now) || !Array.isArray(value.items)) return null
    if (value.items.length > maxOutboxItems || !value.items.every(isChatPayload)) return null
    const { deleted, upTo } = value
    if (!Array.isArray(deleted) || deleted.length > maxDeletedIds) return null
    if (!deleted.every(isMessageId) || !isLamport(upTo)) return null
    return { now: value.now, items: value.items, deleted, upTo }
  } catch {
    return null
  }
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
  id: string
  lc: number
  /** Replayed to a newcomer rather than sent live. */
  history: boolean
}
export interface DecodedFile extends FileMeta {
  data: Uint8Array
}

/** File envelope: [metaLen u16 BE][utf8 JSON {name, type, direct, id, lc, history}][bytes]. */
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
    if (!isRecord(meta) || !isMessageId(meta.id) || !isLamport(meta.lc)) return null
    return {
      name: sanitizeFileName(meta.name),
      type: typeof meta.type === 'string' ? meta.type.slice(0, 128) : 'application/octet-stream',
      direct: Boolean(meta.direct),
      id: meta.id,
      lc: meta.lc,
      history: meta.history === true,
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
