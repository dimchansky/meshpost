// Pure chat logic (no DOM, no signals): delivery wording, retention limits, unread badge text
// and room-error wording. Unit-tested; the chat store wires it to the room.
import type { RoomError, SendResult } from '@dimchansky/meshpost/room'
import type { BlobSendStatus } from '@dimchansky/meshpost/blob'
import type { Stamp } from './chatHistory'
import { formatBytes } from './format'

export const maxRetainedItems = 200
export const maxRetainedBlobBytes = 32 * 1024 * 1024

export interface ChatFile {
  name: string
  /** MIME the blob URL is served with (images we can preview, otherwise octet-stream). */
  type: string
  preview: boolean
  url: string
  bytes: number
}

export type ChatItem =
  | { kind: 'system'; id: number; text: string; error: boolean }
  | {
      kind: 'message'
      id: number
      from: string
      /** Author name when the message arrived (kept after the peer leaves). */
      author: string
      mine: boolean
      direct: boolean
      meta: string
      text?: string
      file?: ChatFile
      /** Lamport stamp: places history from newcomers' peers in causal order. */
      stamp?: Stamp
      /** My private message: who it went to (deleting it tells only them). */
      to?: string
    }

/** Meta line for my own text message, from per-peer send results. */
export function textDeliveryMeta(
  results: ReadonlyMap<string, SendResult>,
  directLabel: string | null
): string {
  const accepted = [...results.values()].filter((s) => s === 'accepted').length
  if (directLabel !== null) return `Private to ${directLabel}${accepted ? '' : ' (not delivered)'}`
  if (results.size === 0) return 'No peers yet'
  if (accepted === results.size) return 'Delivered'
  return accepted > 0 ? `Delivered to ${accepted}/${results.size}` : 'Not delivered'
}

/** Meta line for my own file message. */
export function fileDeliveryMeta(
  results: ReadonlyMap<string, BlobSendStatus>,
  directLabel: string | null,
  bytes: number
): string {
  const sent = [...results.values()].filter((s) => s === 'sent').length
  const size = formatBytes(bytes)
  if (directLabel !== null) {
    return `Private to ${directLabel}${sent ? ' · ' + size : ' (not delivered)'}`
  }
  if (results.size === 0) return `No peers yet · ${size}`
  return `${sent === results.size ? 'Sent' : `${sent}/${results.size} sent`} · ${size}`
}

/**
 * Keeps the newest `maxItems` and evicts the oldest file messages while their blobs exceed
 * `maxBytes`. Returns the kept list and the evicted items (whose blob URLs must be revoked).
 */
export function retain(
  items: readonly ChatItem[],
  maxItems = maxRetainedItems,
  maxBytes = maxRetainedBlobBytes
): { kept: ChatItem[]; evicted: ChatItem[] } {
  const evicted: ChatItem[] = []
  let kept = items.slice()
  if (kept.length > maxItems) {
    evicted.push(...kept.slice(0, kept.length - maxItems))
    kept = kept.slice(kept.length - maxItems)
  }
  let bytes = 0
  for (const it of kept) if (it.kind === 'message' && it.file) bytes += it.file.bytes
  if (bytes > maxBytes) {
    const next: ChatItem[] = []
    for (const it of kept) {
      if (bytes > maxBytes && it.kind === 'message' && it.file) {
        bytes -= it.file.bytes
        evicted.push(it)
      } else next.push(it)
    }
    kept = next
  }
  return { kept, evicted }
}

/** Telegram-style badge text. */
export function badgeText(unread: number): string {
  return unread <= 0 ? '' : unread > 99 ? '99+' : String(unread)
}

/** Overall progress of a send to several peers, 0..100. */
export function sendPercent(
  sentByPeer: ReadonlyMap<string, number>,
  totalBytes: number,
  recipients: number
): number {
  let sum = 0
  for (const v of sentByPeer.values()) sum += v
  const denom = totalBytes * Math.max(recipients, sentByPeer.size)
  return denom > 0 ? Math.min(100, Math.round((sum / denom) * 100)) : 100
}

/** User-facing text for room errors worth surfacing, or null to ignore. */
export function roomErrorText(err: RoomError, who: string, hasTurn: boolean): string | null {
  switch (err.code) {
    case 'room-full':
      return 'Room is full (max peers reached). Wait for someone to leave or join a different room.'
    case 'decrypt-failed':
      return 'Could not decrypt signaling messages — check the room password and rejoin.'
    case 'clock-skew':
      return 'Signaling rejected due to clock skew (>60s) — sync system time on both devices and rejoin.'
    case 'ice-failed':
      return hasTurn
        ? `Could not connect to ${who}. Check your network or TURN settings and try again.`
        : `Direct connection to ${who} failed — try configuring TURN in Advanced settings.`
    case 'signaling-error':
    case 'media-error':
    case 'auth-failed':
      return err.message
    default:
      return null
  }
}

/** Name for a pasted clipboard image that has none. */
export function pastedImageName(mime: string): string {
  const ext = (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png'
  return `pasted-image.${ext}`
}
