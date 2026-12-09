// People in the room: focused tile, connection stats polling, ping RPC results, join timing,
// and renaming myself. Everything resets on leave.
import { computed, signal } from '@preact/signals'
import type { PeerStats } from '@dimchansky/meshpost/room'
import { pingOutcome, type PingResult } from '../lib/callText'
import { sanitizeName } from '../lib/format'
import { loadSavedName, saveName } from '../lib/session'
import { activeConfig, onRoomStart, addRoomHooks, presenceByPeer, session } from './room'

export const statsPollMs = 2000

export const focusedPeer = signal<string | null>(null)
export const peerStats = signal<ReadonlyMap<string, PeerStats>>(new Map())
export const connectMs = signal<ReadonlyMap<string, number>>(new Map())
export const pingResults = signal<ReadonlyMap<string, PingResult>>(new Map())
export const pinging = signal<ReadonlySet<string>>(new Set())
export const myName = signal('')
/** Participants strip visibility (the dock's People button). */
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

let polling = false
export async function refreshStats(): Promise<void> {
  const mesh = session.peek()
  if (!mesh || polling || document.visibilityState !== 'visible' || mesh.peers.length === 0) return
  polling = true
  try {
    const ids = [...mesh.peers]
    const snaps = await Promise.all(
      ids.map(async (id) => [id, await mesh.getStats(id).catch(() => null)] as const)
    )
    if (session.peek() !== mesh) return
    const live = new Set(mesh.peers)
    const next = new Map<string, PeerStats>()
    for (const [id, s] of snaps) if (s && live.has(id)) next.set(id, s)
    peerStats.value = next
  } finally {
    polling = false
  }
}

onRoomStart((signal) => {
  const joinedAt = performance.now()
  myName.value = loadSavedName()
  const timer = setInterval(() => void refreshStats(), statsPollMs)
  let initial: ReturnType<typeof setTimeout> | undefined
  const onVisible = () => void refreshStats()
  document.addEventListener('visibilitychange', onVisible)
  addRoomHooks(
    {
      onPeerJoin(peerId) {
        const elapsed = Math.max(0, Math.round(performance.now() - joinedAt))
        if (activeConfig.peek()?.mode !== 'manual' && elapsed < 30_000) {
          connectMs.value = withEntry(connectMs.peek(), peerId, elapsed)
        }
        initial ??= setTimeout(() => {
          initial = undefined
          void refreshStats()
        }, 500)
      },
      onPeerLeave(peerId) {
        peerStats.value = withEntry(peerStats.peek(), peerId, undefined)
        connectMs.value = withEntry(connectMs.peek(), peerId, undefined)
        pingResults.value = withEntry(pingResults.peek(), peerId, undefined)
        if (focusedPeer.peek() === peerId) focusedPeer.value = null
      }
    },
    signal
  )
  signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer)
      clearTimeout(initial)
      document.removeEventListener('visibilitychange', onVisible)
      focusedPeer.value = null
      peerStats.value = new Map()
      connectMs.value = new Map()
      pingResults.value = new Map()
      pinging.value = new Set()
      polling = false
    },
    { once: true }
  )
})
