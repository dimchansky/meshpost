// People in the room: join timing, ping RPC results (shown in Connection stats), the
// participants column, and renaming myself. Everything resets on leave.
import { computed, signal } from '@preact/signals'
import { pingOutcome, type PingResult } from '../lib/callText'
import { sanitizeName } from '../lib/format'
import { loadSavedName, saveName } from '../lib/session'
import { activeConfig, onRoomStart, addRoomHooks, presenceByPeer, session } from './room'

export const connectMs = signal<ReadonlyMap<string, number>>(new Map())
export const pingResults = signal<ReadonlyMap<string, PingResult>>(new Map())
export const pinging = signal<ReadonlySet<string>>(new Set())
export const myName = signal('')
/** Participants column visibility (the People menu: Sidebar / Hidden). */
export const peopleOpen = signal(true)

export const selfId = computed(() => session.value?.id ?? null)

function withEntry<K, V>(m: ReadonlyMap<K, V>, k: K, v: V | undefined): Map<K, V> {
  const next = new Map(m)
  if (v === undefined) next.delete(k)
  else next.set(k, v)
  return next
}

export function displayName(peerId: string): string {
  if (peerId === session.peek()?.id) return myName.value || 'You'
  return sanitizeName(presenceByPeer.value.get(peerId)?.name ?? '') || peerId.slice(0, 8)
}

export function rename(raw: string): void {
  const name = sanitizeName(raw)
  const mesh = session.peek()
  myName.value = name
  saveName(name)
  const mine = mesh?.presence.getSelf()
  if (mesh && mine && mine.name !== name) {
    try {
      mesh.presence.set({ ...mine, name })
    } catch {
      // room closed
    }
  }
}

export async function pingPeer(peerId: string): Promise<void> {
  const mesh = session.peek()
  if (!mesh || pinging.peek().has(peerId)) return
  pinging.value = new Set([...pinging.peek(), peerId])
  const sentAt = Date.now()
  try {
    const res = await mesh.pingPeer(peerId)
    const outcome = pingOutcome(sentAt, Date.now(), res.serverNow)
    if (session.peek() === mesh) pingResults.value = withEntry(pingResults.peek(), peerId, outcome)
  } catch {
    if (session.peek() === mesh)
      pingResults.value = withEntry(pingResults.peek(), peerId, { error: true })
  } finally {
    if (session.peek() === mesh) {
      const next = new Set(pinging.peek())
      next.delete(peerId)
      pinging.value = next
    }
  }
}

onRoomStart((signal) => {
  const joinedAt = performance.now()
  myName.value = loadSavedName()
  addRoomHooks(
    {
      onPeerJoin(peerId) {
        const elapsed = Math.max(0, Math.round(performance.now() - joinedAt))
        if (activeConfig.peek()?.mode !== 'manual' && elapsed < 30_000) {
          connectMs.value = withEntry(connectMs.peek(), peerId, elapsed)
        }
      },
      onPeerLeave(peerId) {
        connectMs.value = withEntry(connectMs.peek(), peerId, undefined)
        pingResults.value = withEntry(pingResults.peek(), peerId, undefined)
      }
    },
    signal
  )
  signal.addEventListener(
    'abort',
    () => {
      connectMs.value = new Map()
      pingResults.value = new Map()
      pinging.value = new Set()
    },
    { once: true }
  )
})
