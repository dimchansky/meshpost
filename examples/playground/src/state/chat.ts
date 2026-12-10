// Room-scoped chat store: feed (messages, files, system lines), private-message target,
// transfers with progress, unread badge + tab-title counter, join/leave notices and room errors.
// History: my own room-wide messages are replayed to every newcomer, and theirs to me, placed
// in Lamport order and de-duplicated by id (see lib/chatHistory.ts).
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
import {
  createClock,
  createOutbox,
  createSeen,
  historyIndex,
  historyWindowMs,
  maxOutboxItems,
  newMessageId,
  type Stamp
} from '../lib/chatHistory'
import { formatBytes, sanitizeFileName } from '../lib/format'
import {
  decodeFileEnvelope,
  encodeFileEnvelope,
  maxChatChars,
  maxFileBytes,
  safePreviewTypes,
  servedMimeType,
  decodeHistoryBundle,
  encodeHistoryBundle,
  maxDeletedIds,
  type ChatPayload,
  type DeletePayload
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
const clock = createClock()
const outbox = createOutbox()
/** Messages already in the feed, per author, so replayed history never shows twice. */
const seen = createSeen()
/**
 * Peers whose history I asked for: accepted only in answer to my request (one text bundle,
 * a bounded number of files) and only for a while after they joined, so nobody can slip
 * back-dated messages into the middle of the feed later.
 */
const awaiting = new Map<string, { until: number; bundle: boolean; files: number }>()
/** My history replay to each peer; aborted when they leave or ask again. */
const replays = new Map<string, AbortController>()
/** Ids of my messages I deleted, newest last (told to peers returning after a blip). */
let myDeleted: string[] = []
/** I deleted all my messages up to this Lamport time (0: never). */
let myUpTo = 0
/** Peers that deleted all their messages up to a Lamport time: older copies are dropped. */
const peerUpTo = new Map<string, number>()

function push(item: ChatItem, at?: number): void {
  const next = [...items.peek()]
  next.splice(at ?? next.length, 0, item)
  const { kept, evicted } = retain(next)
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

/** Messages counted in the unread badge and the tab title, so deleting one takes it back off. */
const unreadItems = new Set<number>()
const titleItems = new Set<number>()

function showTitleUnread(): void {
  titleUnread = titleItems.size
  if (typeof document !== 'undefined')
    document.title = titleUnread > 0 ? `(${titleUnread}) ${baseTitle}` : baseTitle
}

function bumpUnread(itemId: number): void {
  if (!chatOpen.peek()) {
    unreadItems.add(itemId)
    unread.value = unreadItems.size
  }
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    titleItems.add(itemId)
    showTitleUnread()
  }
}

function clearTitleUnread(): void {
  titleItems.clear()
  showTitleUnread()
}

export function setChatOpen(open: boolean): void {
  chatOpen.value = open
  if (open) {
    unreadItems.clear()
    unread.value = 0
  }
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

/** Opens the chat addressed privately to one peer (from the stage's controls). */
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
  const payload = { text, id: newMessageId(), lc: clock.tick() }
  const results = target ? mesh.sendDirect(payload, target.id) : mesh.sendChat(payload)
  // Room-wide messages are kept for people who join later; private ones never are.
  if (!target) outbox.add(payload)
  push({
    kind: 'message',
    id: ++nextId,
    from: mesh.id,
    author: displayName(mesh.id),
    mine: true,
    direct: Boolean(target),
    meta: textDeliveryMeta(results, target ? displayName(target.id) : null),
    text,
    stamp: { lc: payload.lc, from: mesh.id, id: payload.id },
    ...(target ? { to: target.id } : {})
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
  const id = newMessageId()
  const lc = clock.tick()
  let data: Uint8Array
  let envelope: Uint8Array
  try {
    data = new Uint8Array(await file.arrayBuffer())
    envelope = encodeFileEnvelope(
      { name, type, direct: Boolean(target), id, lc, history: false },
      data
    )
  } catch {
    addSystem(`Could not read “${name}”. Check file permissions or choose another file.`, true)
    return
  }
  if (session.peek() !== mesh) return
  if (lc <= myUpTo) return // "Delete my messages" ran while the file was being read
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
  // In the outbox from the start: someone joining mid-upload gets it as history.
  if (!target) outbox.add({ id, lc, file: { name, type, data } })
  let delivered = false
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
    delivered = true
    if (session.peek() !== mesh) return
    if (lc <= myUpTo) return // deleted with all my messages mid-upload; peers drop it too
    push({
      kind: 'message',
      id: ++nextId,
      from: mesh.id,
      author: displayName(mesh.id),
      mine: true,
      direct: Boolean(target),
      meta: fileDeliveryMeta(results, target ? displayName(target.id) : null, data.byteLength),
      file: makeFile(name, type, data),
      stamp: { lc, from: mesh.id, id },
      ...(target ? { to: target.id } : {})
    })
  } catch (error) {
    if (session.peek() === mesh) {
      const detail = error instanceof Error && error.message ? ` (${error.message})` : ''
      addSystem(`Could not send “${name}”${detail}. Check your connection and try again.`, true)
    }
  } finally {
    if (!delivered) outbox.remove(id)
    if (session.peek() === mesh) clearTransfer(key)
  }
}

/** Records a received stamp; false when it is implausible or already in the feed. */
function accept(stamp: Stamp): boolean {
  if (!clock.plausible(stamp.lc)) return false
  clock.observe(stamp.lc)
  if ((peerUpTo.get(stamp.from) ?? 0) >= stamp.lc) return false // deleted by its author
  if (seen.has(stamp.from, stamp.id)) return false
  seen.add(stamp.from, stamp.id)
  return true
}

const stampOf = (i: ChatItem) => (i.kind === 'message' ? i.stamp : undefined)

/** A received message: live ones append (arrival order); history goes in Lamport order. */
function pushReceived(item: ChatItem & { kind: 'message'; stamp: Stamp }, history: boolean): void {
  push(item, history ? historyIndex(items.peek(), stampOf, item.stamp) : undefined)
  if (!history) bumpUnread(item.id)
}

/** The open history request to this peer, if any. */
function awaitingFrom(peerId: string) {
  const w = awaiting.get(peerId)
  if (w && Date.now() > w.until) awaiting.delete(peerId)
  return awaiting.get(peerId)
}

/**
 * Answers a history request with my own room-wide messages the peer doesn't have yet: all
 * text in one bundle (with my clock, so the newcomer's next message sorts after it), then the
 * files one by one. Stops when the peer leaves, asks again or the room ends.
 */
async function replay(peerId: string, have: ReadonlySet<string>, signal: AbortSignal) {
  const mesh = session.peek()
  const missing = outbox.entries().filter((e) => !have.has(e.id))
  const deleted = myDeleted.filter((id) => have.has(id))
  const upTo = have.size > 0 ? myUpTo : 0
  if (!mesh || (missing.length === 0 && deleted.length === 0 && upTo === 0)) return
  const items = missing.flatMap((e) => ('text' in e ? [{ text: e.text, id: e.id, lc: e.lc }] : []))
  const bundle = encodeHistoryBundle({ now: clock.now, items, deleted, upTo })
  try {
    await mesh.sendHistoryBundle(bundle, peerId, signal)
    for (const e of missing) {
      if (signal.aborted) return
      if (!('file' in e) || !outbox.has(e.id)) continue // deleted while replaying
      const meta = { ...e.file, direct: false, id: e.id, lc: e.lc, history: true }
      await mesh.sendFile(encodeFileEnvelope(meta, e.file.data), { to: peerId, signal })
    }
  } catch {
    // The link failed: the peer asks again (listing what it got) when it reconnects.
  }
}

function stopReplay(peerId: string): void {
  replays.get(peerId)?.abort()
  replays.delete(peerId)
}

/** Removes feed items `drop` selects, revoking their blob URLs and their unread count. */
function removeItems(drop: (item: ChatItem & { kind: 'message' }) => boolean): number {
  const gone = items.peek().filter((i) => i.kind === 'message' && drop(i))
  if (gone.length === 0) return 0
  for (const i of gone) {
    if (i.kind === 'message' && i.file) URL.revokeObjectURL(i.file.url)
    if (i.id === previewId.peek()) previewId.value = null
    unreadItems.delete(i.id)
    titleItems.delete(i.id)
  }
  unread.value = chatOpen.peek() ? 0 : unreadItems.size
  if (titleUnread !== titleItems.size) showTitleUnread()
  const ids = new Set(gone.map((i) => i.id))
  items.value = items.peek().filter((i) => !ids.has(i.id))
  return gone.length
}

function rememberDeleted(id: string): void {
  myDeleted.push(id)
  if (myDeleted.length > maxDeletedIds) myDeleted = myDeleted.slice(-maxDeletedIds)
}

/** My messages still in the feed (what "Delete my messages" would remove). */
export const myMessageCount = computed(
  () => items.value.filter((i) => i.kind === 'message' && i.mine).length
)

/**
 * Deletes one of my messages for everyone who got it: everybody for a room-wide message, the
 * recipient for a private one. It also leaves my history, so newcomers never receive it.
 */
export function deleteMessage(itemId: number): void {
  const mesh = session.peek()
  const item = items.peek().find((i) => i.id === itemId)
  if (!mesh || item?.kind !== 'message' || !item.mine || !item.stamp) return
  const id = item.stamp.id
  removeItems((i) => i.id === itemId)
  outbox.remove(id)
  rememberDeleted(id)
  if (item.direct) {
    if (item.to) mesh.sendDelete({ ids: [id] }, item.to)
  } else mesh.sendDelete({ ids: [id] })
}

/** Deletes all my messages (room-wide and private) for everyone, like "Clear my drawing". */
export function deleteAllMine(): void {
  const mesh = session.peek()
  if (!mesh) return
  removeItems((i) => i.mine)
  outbox.clear()
  myUpTo = clock.now // every message I sent so far has a Lamport time at or below this
  mesh.sendDelete({ upTo: myUpTo })
}

/** A peer deleted its own messages: drop them here (never anyone else's). */
function applyDelete(from: string, payload: DeletePayload): void {
  if ('upTo' in payload) {
    const upTo = Math.max(peerUpTo.get(from) ?? 0, payload.upTo)
    peerUpTo.set(from, upTo)
    removeItems((i) => !i.mine && i.from === from && (i.stamp?.lc ?? 0) <= upTo)
    return
  }
  const ids = new Set(payload.ids)
  for (const id of ids) seen.add(from, id) // a copy arriving later (history) is dropped too
  removeItems((i) => !i.mine && i.from === from && i.stamp !== undefined && ids.has(i.stamp.id))
}

function postJoin(peerId: string): void {
  joinNotices.set(peerId, addSystem(`${displayName(peerId)} joined`))
}

function receiveText(from: string, payload: ChatPayload, history: boolean): void {
  const stamp = { lc: payload.lc, from, id: payload.id }
  if (!accept(stamp)) return
  pushReceived(
    {
      kind: 'message',
      id: ++nextId,
      from,
      author: displayName(from),
      mine: false,
      direct: false,
      meta: '',
      text: payload.text,
      stamp
    },
    history
  )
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
        // Ask for their history, listing what I already have from them (after a blip: most).
        stopReplay(peerId)
        awaiting.set(peerId, { until: Date.now() + historyWindowMs, bundle: true, files: 0 })
        session.peek()?.requestHistory({ have: seen.newest(peerId) }, peerId)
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
        stopReplay(peerId)
        awaiting.delete(peerId)
        // A peer that comes back after a reload starts its clock over; if it returns after a
        // blip instead, its history bundle carries the deletion again.
        peerUpTo.delete(peerId)
        clearTransfer('in:' + peerId)
        const t = directTarget.peek()
        if (t?.id === peerId) directTarget.value = { ...t, offline: true, label }
        addSystem(`${label} left`)
      },
      onChat(from, payload) {
        receiveText(from, payload, false)
      },
      onDelete(from, payload) {
        if ('upTo' in payload && !clock.plausible(payload.upTo)) return
        applyDelete(from, payload)
      },
      onHistoryRequest(from, request) {
        stopReplay(from)
        const ctrl = new AbortController()
        replays.set(from, ctrl)
        void replay(from, new Set(request.have), ctrl.signal).finally(() => {
          if (replays.get(from) === ctrl) replays.delete(from)
        })
      },
      onHistoryBundle(from, bytes) {
        const w = awaitingFrom(from)
        if (!w?.bundle) return // unasked, or a second bundle
        w.bundle = false
        const bundle = decodeHistoryBundle(bytes)
        if (!bundle) return
        if (clock.plausible(bundle.now)) clock.observe(bundle.now)
        if (bundle.upTo > 0 && clock.plausible(bundle.upTo))
          applyDelete(from, { upTo: bundle.upTo })
        if (bundle.deleted.length) applyDelete(from, { ids: bundle.deleted })
        for (const item of bundle.items) receiveText(from, item, true)
      },
      onDirect(from, payload) {
        const stamp = { lc: payload.lc, from, id: payload.id }
        if (!accept(stamp)) return
        pushReceived(
          {
            kind: 'message',
            id: ++nextId,
            from,
            author: displayName(from),
            mine: false,
            direct: true,
            meta: 'Private',
            text: payload.text,
            stamp
          },
          false
        )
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
        const stamp = { lc: decoded.lc, from, id: decoded.id }
        // History only as an answer to my request; anything else counts as a live message.
        const w = decoded.history ? awaitingFrom(from) : undefined
        const history = Boolean(w && w.files < maxOutboxItems)
        if (!accept(stamp)) return
        if (w && history) w.files++
        pushReceived(
          {
            kind: 'message',
            id: ++nextId,
            from,
            author: displayName(from),
            mine: false,
            // The envelope's `direct` flag is the sender's claim and can't be verified for
            // blobs, so received files are never labelled private.
            direct: false,
            meta: formatBytes(decoded.data.byteLength),
            file: makeFile(decoded.name, decoded.type, decoded.data),
            stamp
          },
          history
        )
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
      outbox.clear()
      seen.clear()
      myDeleted = []
      myUpTo = 0
      peerUpTo.clear()
      unreadItems.clear()
      awaiting.clear()
      for (const c of replays.values()) c.abort()
      replays.clear()
      clock.reset()
      items.value = []
      previewId.value = null
      transfers.value = new Map()
      directTarget.value = null
      unread.value = 0
      chatOpen.value = false
      titleUnread = 0
      titleItems.clear()
      baseTitle = appTitle
      document.title = appTitle
    },
    { once: true }
  )
})
