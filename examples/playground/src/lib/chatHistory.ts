// Chat history for late joiners, on the canvas model: everyone keeps what they themselves sent
// to the whole room (never private messages) and replays it to each newcomer. Nobody forwards
// other people's messages, so history from a peer can only ever be that peer's own words (the
// channel authenticates the sender). Order comes from Lamport clocks, not wall clocks: a reply
// always sorts after the message it answers, whatever the devices' clocks say.
// Pure (no DOM, no signals); the chat store wires it to the room.

/** Own room-wide messages kept for newcomers; older ones are dropped first. */
export const maxOutboxItems = 200
/** Bytes of own files kept for newcomers; the oldest files are dropped past this. */
export const maxOutboxFileBytes = 32 * 1024 * 1024
/** How long after a peer joins its history is accepted (files can take a while). */
export const historyWindowMs = 120_000
/**
 * Largest believable jump of a peer's Lamport time past mine. A message beyond it is dropped:
 * one huge stamp would otherwise pin every honest clock at the maximum for the whole room.
 */
export const maxLamportJump = 2 ** 20

const idPattern = /^[A-Za-z0-9_-]{16,32}$/

/** Random message id (128 bits, base64url): unique across reloads, unlike a counter. */
export function newMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value)
}

export function isLamport(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Lamport clock: tick() for each own message, observe() every stamp seen from others. */
export function createClock() {
  let now = 0
  return {
    get now() {
      return now
    },
    tick(): number {
      now = Math.min(now + 1, Number.MAX_SAFE_INTEGER)
      return now
    },
    /** False for a stamp too far ahead to be honest (see maxLamportJump). */
    plausible(lc: number): boolean {
      return lc <= now + maxLamportJump
    },
    observe(lc: number): void {
      if (lc > now) now = Math.min(lc, Number.MAX_SAFE_INTEGER)
    },
    reset(): void {
      now = 0
    }
  }
}

/** Total order of messages: Lamport time, then author, then id. */
export interface Stamp {
  lc: number
  from: string
  id: string
}

export function compareStamps(a: Stamp, b: Stamp): number {
  if (a.lc !== b.lc) return a.lc - b.lc
  if (a.from !== b.from) return a.from < b.from ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Where a history item goes in the feed: before the first stamped item that comes after it,
 * else at the end. Items without a stamp (system lines) never move history.
 */
export function historyIndex<T>(
  items: readonly T[],
  stampOf: (item: T) => Stamp | undefined,
  stamp: Stamp
): number {
  let i = items.findIndex((it) => {
    const s = stampOf(it)
    return s !== undefined && compareStamps(s, stamp) > 0
  })
  if (i < 0) i = items.length
  // History happened before the system lines just above that point ("Ben joined" is written
  // when I arrive, after everything Ben already said), so it goes above them.
  while (i > 0 && stampOf(items[i - 1]!) === undefined) i--
  return i
}

export type OutboxEntry =
  | { id: string; lc: number; text: string }
  | { id: string; lc: number; file: { name: string; type: string; data: Uint8Array } }

/** Own room-wide messages, oldest first, within the count and file-byte limits. */
export function createOutbox(maxItems = maxOutboxItems, maxFileBytes = maxOutboxFileBytes) {
  let entries: OutboxEntry[] = []
  return {
    entries(): readonly OutboxEntry[] {
      return entries
    },
    add(entry: OutboxEntry): void {
      entries.push(entry)
      if (entries.length > maxItems) entries = entries.slice(entries.length - maxItems)
      let bytes = 0
      for (const e of entries) if ('file' in e) bytes += e.file.data.byteLength
      if (bytes > maxFileBytes) {
        entries = entries.filter((e) => {
          if (bytes <= maxFileBytes || !('file' in e)) return true
          bytes -= e.file.data.byteLength
          return false
        })
      }
    },
    has(id: string): boolean {
      return entries.some((e) => e.id === id)
    },
    remove(id: string): void {
      entries = entries.filter((e) => e.id !== id)
    },
    clear(): void {
      entries = []
    }
  }
}

/**
 * Message ids already in the feed, per author, newest kept: enough to de-duplicate replays (a
 * peer replays at most its last maxOutboxItems) with memory bounded per peer.
 */
export function createSeen(perPeer = maxOutboxItems * 2) {
  const byPeer = new Map<string, Set<string>>()
  return {
    has(from: string, id: string): boolean {
      return byPeer.get(from)?.has(id) ?? false
    },
    add(from: string, id: string): void {
      let ids = byPeer.get(from)
      if (!ids) byPeer.set(from, (ids = new Set()))
      ids.add(id)
      if (ids.size > perPeer) ids.delete(ids.values().next().value!)
    },
    /** The newest ids I have from this peer, for a history request. */
    newest(from: string, max = maxOutboxItems): string[] {
      return [...(byPeer.get(from) ?? [])].slice(-max)
    },
    clear(): void {
      byPeer.clear()
    }
  }
}
