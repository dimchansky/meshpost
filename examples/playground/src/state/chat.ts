// Room-scoped chat store: feed (messages, files, system lines), private-message target,
// transfers with progress, unread badge + tab-title counter, join/leave notices and room errors.
// Blob URLs are owned here and revoked on eviction and when the room ends.
import { computed, signal } from '@preact/signals'
import {
  fileDeliveryMeta,
  retain,
  roomErrorText,
  sendPercent,
  textDeliveryMeta,
  type ChatFile,
  type ChatItem
} from '../lib/chatModel'
import { formatBytes, sanitizeFileName } from '../lib/format'
import {
  decodeFileEnvelope,
  encodeFileEnvelope,
  maxChatChars,
  maxFileBytes,
  safePreviewTypes,
  servedMimeType
} from '../lib/payloads'
import { showNotice } from './notices'
import { displayName } from './people'
import { activeConfig, addRoomHooks, onRoomStart, peers, session } from './room'

export interface DirectTarget {
  id: string
  /** Set when the recipient left; sending is blocked until the user picks someone else. */
  offline: boolean
  label: string
}

export interface Transfer {
  label: string
  pct: number
}

export const items = signal<readonly ChatItem[]>([])
export const chatOpen = signal(false)
export const unread = signal(0)
export const directTarget = signal<DirectTarget | null>(null)
export const transfers = signal<ReadonlyMap<string, Transfer>>(new Map())
/** Message id shown in the lightbox; closes itself when that message is evicted. */
export const previewId = signal<number | null>(null)
export const hasMessages = computed(() => items.value.some((i) => i.kind === 'message'))

let nextId = 0
let titleUnread = 0
let baseTitle = typeof document === 'undefined' ? '' : document.title
const transferTimers = new Map<string, ReturnType<typeof setTimeout>>()
const joinTimers = new Map<string, ReturnType<typeof setTimeout>>()
const joinNotices = new Map<string, number>() // peerId -> system item id

function push(item: ChatItem): void {
  const { kept, evicted } = retain([...items.peek(), item])
  for (const e of evicted) {
    if (e.kind === 'message' && e.file) URL.revokeObjectURL(e.file.url)
    if (e.id === previewId.peek()) previewId.value = null
  }
  items.value = kept
}

export function addSystem(text: string, error = false): number {
  const id = ++nextId
  push({ kind: 'system', id, text, error })
  // A collapsed chat would hide an error: also raise it as a toast.
  if (error && !chatOpen.peek()) showNotice(text, true)
  return id
}

function bumpUnread(): void {
  if (!chatOpen.peek()) unread.value = unread.peek() + 1
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    titleUnread++
    document.title = `(${titleUnread}) ${baseTitle}`
  }
}

function clearTitleUnread(): void {
  titleUnread = 0
  if (typeof document !== 'undefined') document.title = baseTitle
}

export function setChatOpen(open: boolean): void {
  chatOpen.value = open
  if (open) unread.value = 0
}

function setTransfer(key: string, label: string, pct: number, timeoutMs?: number): void {
  clearTimeout(transferTimers.get(key))
  transferTimers.delete(key)
  if (timeoutMs)
    transferTimers.set(
      key,
      setTimeout(() => clearTransfer(key), timeoutMs)
    )
  const next = new Map(transfers.peek())
  next.delete(key) // re-insert so the most recent is last
  next.set(key, { label, pct: Math.max(0, Math.min(100, pct)) })
  transfers.value = next
}

function clearTransfer(key: string): void {
  clearTimeout(transferTimers.get(key))
  transferTimers.delete(key)
  if (!transfers.peek().has(key)) return
  const next = new Map(transfers.peek())
  next.delete(key)
  transfers.value = next
}

export function chooseTarget(peerId: string | null): void {
  if (peerId === null) directTarget.value = null
  else if (peers.peek().includes(peerId)) {
    directTarget.value = { id: peerId, offline: false, label: displayName(peerId) }
  }
}

/** Opens the chat addressed privately to one peer (from the peer card). */
export function messagePrivately(peerId: string): void {
  chooseTarget(peerId)
  setChatOpen(true)
}

function offlineGuard(): boolean {
  const t = directTarget.peek()
  if (!t?.offline) return false
  addSystem(`Recipient ${t.label} left — switch to another peer or Everyone`, true)
  return true
}

function makeFile(name: string, type: string, data: Uint8Array): ChatFile {
  const served = servedMimeType(type)
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type: served }))
  return { name, type: served, preview: safePreviewTypes.has(type), url, bytes: data.byteLength }
}

/** Sends the composer text; returns false when nothing was sent (so the input is kept). */
export function sendText(raw: string): boolean {
  const mesh = session.peek()
  const text = raw.trim().slice(0, maxChatChars)
  if (!text || !mesh || offlineGuard()) return false
  const target = directTarget.peek()
  const results = target ? mesh.sendDirect(text, target.id) : mesh.sendChat(text)
  push({
    kind: 'message',
    id: ++nextId,
    from: mesh.id,
    author: displayName(mesh.id),
    mine: true,
    direct: Boolean(target),
    meta: textDeliveryMeta(results, target ? displayName(target.id) : null),
    text
  })
  return true
}

let transferSeq = 0
export async function sendFile(file: File): Promise<void> {
  const mesh = session.peek()
  if (!mesh || offlineGuard()) return
  if (file.size > maxFileBytes) {
    addSystem(`File is too large (max ${formatBytes(maxFileBytes)}). Choose a smaller file.`, true)
    return
  }
  const name = sanitizeFileName(file.name)
  const type = file.type || 'application/octet-stream'
  const target = directTarget.peek()
  let data: Uint8Array
  let envelope: Uint8Array
  try {
    data = new Uint8Array(await file.arrayBuffer())
    envelope = encodeFileEnvelope({ name, type, direct: Boolean(target) }, data)
  } catch {
    addSystem(`Could not read “${name}”. Check file permissions or choose another file.`, true)
    return
  }
  if (session.peek() !== mesh) return
  if (target && !mesh.peers.includes(target.id)) {
    // Only mark the captured recipient offline if the user hasn't picked someone else since.
    if (directTarget.peek()?.id === target.id) directTarget.value = { ...target, offline: true }
    addSystem(`Recipient ${target.label} left — switch to another peer or Everyone`, true)
    return
  }
  const key = 'out:' + ++transferSeq
  const recipients = target ? 1 : Math.max(1, mesh.peers.length)
  const sentByPeer = new Map<string, number>()
  setTransfer(key, `Sending ${name}… 0%`, 0)
  try {
    const results = await mesh.sendFile(envelope, {
      ...(target ? { to: target.id } : {}),
      onProgress(peerId, sent, total) {
        if (session.peek() !== mesh) return
        sentByPeer.set(peerId, sent)
        const pct = sendPercent(sentByPeer, total, recipients)
        setTransfer(key, `Sending ${name}… ${pct}%`, pct)
      }
    })
    if (session.peek() !== mesh) return
    push({
      kind: 'message',
      id: ++nextId,
      from: mesh.id,
      author: displayName(mesh.id),
      mine: true,
      direct: Boolean(target),
      meta: fileDeliveryMeta(results, target ? displayName(target.id) : null, data.byteLength),
      file: makeFile(name, type, data)
    })
  } catch (error) {
    if (session.peek() === mesh) {
      const detail = error instanceof Error && error.message ? ` (${error.message})` : ''
      addSystem(`Could not send “${name}”${detail}. Check your connection and try again.`, true)
    }
  } finally {
    if (session.peek() === mesh) clearTransfer(key)
  }
}

function postJoin(peerId: string): void {
  joinNotices.set(peerId, addSystem(`${displayName(peerId)} joined`))
}

onRoomStart((signal) => {
  baseTitle = (typeof document !== 'undefined' && document.title.replace(/^\(\d+\) /, '')) || ''
  const appTitle = baseTitle
  const onVisible = () => {
    if (document.visibilityState === 'visible') clearTitleUnread()
  }
  document.addEventListener('visibilitychange', onVisible)
  // A file dropped anywhere but the chat would make the browser open it and leave the room.
  const guardDrop = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return
    if (e.target instanceof Element && e.target.closest('.chat-sheet')) return
    e.preventDefault()
  }
  window.addEventListener('dragover', guardDrop)
  window.addEventListener('drop', guardDrop)
  queueMicrotask(() => {
    const r = activeConfig.peek()?.room
    if (!signal.aborted && r) {
      baseTitle = `${r} · ${appTitle}`
      document.title = baseTitle
    }
  })
  addRoomHooks(
    {
      onPeerJoin(peerId) {
        // A private recipient who reconnects (same identity-bound id) is reachable again.
        const t = directTarget.peek()
        if (t?.id === peerId && t.offline) {
          directTarget.value = { id: peerId, offline: false, label: displayName(peerId) }
        }
        clearTimeout(joinTimers.get(peerId))
        // Wait briefly for the peer's presence so the notice shows a name, not an id.
        joinTimers.set(
          peerId,
          setTimeout(() => {
            joinTimers.delete(peerId)
            if (session.peek()?.peers.includes(peerId) && !joinNotices.has(peerId)) postJoin(peerId)
          }, 150)
        )
      },
      onPresenceChange(peerId, next) {
        if (!next) return
        // Messages that arrived before the name keep it after the author leaves.
        const name = displayName(peerId)
        const feed = items.peek()
        if (feed.some((i) => i.kind === 'message' && i.from === peerId && i.author !== name)) {
          items.value = feed.map((i) =>
            i.kind === 'message' && i.from === peerId && i.author !== name
              ? { ...i, author: name }
              : i
          )
        }
        if (joinTimers.has(peerId)) {
          clearTimeout(joinTimers.get(peerId))
          joinTimers.delete(peerId)
          postJoin(peerId)
          return
        }
        const noticeId = joinNotices.get(peerId)
        if (noticeId === undefined) return
        const text = `${displayName(peerId)} joined`
        const cur = items.peek()
        if (cur.some((i) => i.id === noticeId && i.kind === 'system' && i.text !== text)) {
          items.value = cur.map((i) =>
            i.id === noticeId && i.kind === 'system' ? { ...i, text } : i
          )
        }
        const t = directTarget.peek()
        if (t?.id === peerId && !t.offline)
          directTarget.value = { ...t, label: displayName(peerId) }
      },
      onPeerLeave(peerId) {
        const label = displayName(peerId)
        clearTimeout(joinTimers.get(peerId))
        joinTimers.delete(peerId)
        joinNotices.delete(peerId)
        clearTransfer('in:' + peerId)
        const t = directTarget.peek()
        if (t?.id === peerId) directTarget.value = { ...t, offline: true, label }
        addSystem(`${label} left`)
      },
      onChat(from, payload) {
        push({
          kind: 'message',
          id: ++nextId,
          from,
          author: displayName(from),
          mine: false,
          direct: false,
          meta: '',
          text: payload.text
        })
        bumpUnread()
      },
      onDirect(from, payload) {
        push({
          kind: 'message',
          id: ++nextId,
          from,
          author: displayName(from),
          mine: false,
          direct: true,
          meta: 'Private',
          text: payload.text
        })
        bumpUnread()
      },
      onFileProgress(from, p) {
        const pct = p.totalBytes > 0 ? Math.round((p.receivedBytes / p.totalBytes) * 100) : 100
        setTransfer(
          'in:' + from,
          `Receiving from ${displayName(from)}… ${Math.min(100, pct)}% (${formatBytes(p.totalBytes)})`,
          pct,
          10_000
        )
      },
      onFile(from, bytes) {
        clearTransfer('in:' + from)
        const decoded = decodeFileEnvelope(bytes)
        if (!decoded) return
        const size = formatBytes(decoded.data.byteLength)
        push({
          kind: 'message',
          id: ++nextId,
          from,
          author: displayName(from),
          mine: false,
          // The envelope's `direct` flag is the sender's claim and can't be verified for blobs,
          // so received files are never labelled private.
          direct: false,
          meta: size,
          file: makeFile(decoded.name, decoded.type, decoded.data)
        })
        bumpUnread()
      },
      onError(err) {
        const who = err.peerId ? displayName(err.peerId) : 'a peer'
        const text = roomErrorText(err, who, Boolean(activeConfig.peek()?.turnUrl))
        if (text) addSystem(text, true)
      }
    },
    signal
  )
  signal.addEventListener(
    'abort',
    () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('dragover', guardDrop)
      window.removeEventListener('drop', guardDrop)
      for (const i of items.peek())
        if (i.kind === 'message' && i.file) URL.revokeObjectURL(i.file.url)
      for (const t of transferTimers.values()) clearTimeout(t)
      for (const t of joinTimers.values()) clearTimeout(t)
      transferTimers.clear()
      joinTimers.clear()
      joinNotices.clear()
      items.value = []
      previewId.value = null
      transfers.value = new Map()
      directTarget.value = null
      unread.value = 0
      chatOpen.value = false
      titleUnread = 0
      baseTitle = appTitle
      document.title = appTitle
    },
    { once: true }
  )
})
