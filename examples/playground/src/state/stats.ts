// Connection stats panel (Room details → Diagnostics): per peer, the link (route, ping, data),
// audio and video each way, and how large I show them. Polls room.getStats() and
// room.getMediaStats() only while the panel is shown.
// Views: tiles call trackView() to wrap their camera.viewPeer() handle, so the panel can show the
// size this device reports (public API only: observeVideoView() calls view.set()).
import { signal } from '@preact/signals'
import type { PeerView, ViewSize } from '@dimchansky/meshpost/camera'
import { bitrate, lossRate, type PacketSample, type Sample } from '../lib/stats'
import { loadStatsShown, saveStatsShown } from '../lib/session'
import type {
  AudioReceiveStats,
  AudioSendStats,
  PeerStats,
  VideoReceiveStats,
  VideoSendStats
} from '@dimchansky/meshpost/room'
import { addRoomHooks, onRoomStart, session } from './room'

export const statsPollMs = 2000

interface Rated<T> {
  readonly stats: T
  readonly bps: number | null
}

export interface PeerStatsRow {
  /** The link (route, round trip, data-channel bytes), or null if it could not be read. */
  readonly link: PeerStats | null
  readonly audio: {
    readonly sent: ReadonlyArray<Rated<AudioSendStats>>
    readonly received: ReadonlyArray<Rated<AudioReceiveStats> & { readonly loss: number | null }>
  }
  readonly video: {
    readonly sent: ReadonlyArray<Rated<VideoSendStats>>
    readonly received: ReadonlyArray<Rated<VideoReceiveStats>>
  }
}

export const statsShown = signal(false)
export const statsRows = signal<ReadonlyMap<string, PeerStatsRow>>(new Map())
/**
 * What this device asks of each peer, as the library aggregates it, in device pixels: the
 * largest shown size; null when every tile is hidden; absent when there is no tile or one is
 * not sized yet with none shown (no hint: the sender's preset).
 */
export const viewSizes = signal<ReadonlyMap<string, ViewSize | null>>(new Map())

/** Previous counters, by `peer/kind/direction/stream`. */
const samples = new Map<string, Sample>()
const packets = new Map<string, PacketSample>()
/** Each live handle's last reported size (undefined until it reports). */
const handles = new Map<object, { peerId: string; size: ViewSize | null | undefined }>()

function recomputeView(peerId: string): void {
  let best: ViewSize | null = null
  let any = false
  let unsized = false
  for (const h of handles.values()) {
    if (h.peerId !== peerId) continue
    any = true
    if (h.size === undefined) unsized = true
    else if (h.size && (!best || h.size.width * h.size.height > best.width * best.height)) {
      best = h.size
    }
  }
  // Same rule as the library: an unsized tile never hides the link.
  const view: ViewSize | null | undefined = best ?? (!any || unsized ? undefined : null)
  const next = new Map(viewSizes.peek())
  if (view === undefined) next.delete(peerId)
  else next.set(peerId, view)
  viewSizes.value = next
}

/** Wrap a peer view so the panel sees what it reports. Use the returned handle instead. */
export function trackView(peerId: string, view: PeerView): PeerView {
  const key = {}
  handles.set(key, { peerId, size: undefined })
  return {
    set(size) {
      view.set(size)
      const h = handles.get(key)
      if (!h) return
      // The library sizes the link in device pixels (CSS pixels × devicePixelRatio).
      const dpr = globalThis.devicePixelRatio > 0 ? globalThis.devicePixelRatio : 1
      h.size = size ? { width: size.width * dpr, height: size.height * dpr } : null
      recomputeView(peerId)
    },
    release() {
      view.release()
      if (handles.delete(key)) recomputeView(peerId)
    }
  }
}

/** Forget the previous counters: a rate across a long pause would read as the current one. */
function forgetSamples(): void {
  samples.clear()
  packets.clear()
}

export function setStatsShown(shown: boolean): void {
  statsShown.value = shown
  saveStatsShown(shown)
  if (shown) void refreshStats()
  else forgetSamples()
}

/** The session whose poll is running (one poll at a time per room). */
let polling: object | null = null
export async function refreshStats(): Promise<void> {
  const mesh = session.peek()
  if (!mesh || polling === mesh || !statsShown.peek()) return
  if (document.visibilityState !== 'visible') return
  polling = mesh
  try {
    const ids = [...mesh.peers]
    const all = await Promise.all(
      ids.map(async (id) => {
        const [link, media] = await Promise.all([
          mesh.getStats(id).catch(() => null),
          mesh.getMediaStats(id).catch(() => null)
        ])
        return [id, link, media] as const
      })
    )
    if (session.peek() !== mesh) return
    const live = new Set(mesh.peers)
    const next = new Map<string, PeerStatsRow>()
    // Keep only the counters of streams seen now (a restarted camera is a new stream).
    const seen = new Set<string>()
    const rate = (key: string, bytes: number, timestamp: number): number | null => {
      seen.add(key)
      const sample = { bytes, timestamp }
      const bps = bitrate(samples.get(key), sample)
      samples.set(key, sample)
      return bps
    }
    for (const [id, link, media] of all) {
      if (!live.has(id)) continue
      // A failed read keeps this peer's counters for the next one.
      if (!media) for (const key of samples.keys()) if (key.startsWith(id + '/')) seen.add(key)
      next.set(id, {
        link,
        audio: {
          sent: (media?.audio.sent ?? []).map((s) => ({
            stats: s,
            bps: rate(`${id}/audio/sent/${s.streamId}`, s.bytesSent, s.timestamp)
          })),
          received: (media?.audio.received ?? []).map((s) => {
            const key = `${id}/audio/received/${s.streamId}`
            const bps = rate(key, s.bytesReceived, s.timestamp)
            const counts = { received: s.packetsReceived, lost: s.packetsLost }
            const loss = lossRate(packets.get(key), counts)
            packets.set(key, counts)
            return { stats: s, bps, loss }
          })
        },
        video: {
          sent: (media?.video.sent ?? []).map((s) => ({
            stats: s,
            bps: rate(`${id}/video/sent/${s.streamId}`, s.bytesSent, s.timestamp)
          })),
          received: (media?.video.received ?? []).map((s) => ({
            stats: s,
            bps: rate(`${id}/video/received/${s.streamId}`, s.bytesReceived, s.timestamp)
          }))
        }
      })
    }
    for (const key of [...samples.keys()]) if (!seen.has(key)) samples.delete(key)
    for (const key of [...packets.keys()]) if (!seen.has(key)) packets.delete(key)
    statsRows.value = next
  } finally {
    if (polling === mesh) polling = null
  }
}

function forgetPeer(peerId: string): void {
  for (const map of [samples, packets]) {
    for (const key of [...map.keys()]) if (key.startsWith(peerId + '/')) map.delete(key)
  }
  if (statsRows.peek().has(peerId)) {
    const next = new Map(statsRows.peek())
    next.delete(peerId)
    statsRows.value = next
  }
}

onRoomStart((signal) => {
  statsShown.value = loadStatsShown()
  const timer = setInterval(() => void refreshStats(), statsPollMs)
  const onVisible = () => {
    if (document.visibilityState === 'visible') void refreshStats()
    else forgetSamples()
  }
  document.addEventListener('visibilitychange', onVisible)
  addRoomHooks({ onPeerLeave: forgetPeer }, signal)
  signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      forgetSamples()
      statsRows.value = new Map()
      polling = null
    },
    { once: true }
  )
})
