// Video stats panel: per peer, what I send (frame, scale, bitrate, paused), what I receive, and
// how large I show them. Polls room.getMediaStats() only while the panel is shown.
// Views: tiles call trackView() to wrap their camera.viewPeer() handle, so the panel can show the
// size this device reports (public API only: observeVideoView() calls view.set()).
import { signal } from '@preact/signals'
import type { PeerView, ViewSize } from '@dimchansky/meshpost/camera'
import { bitrate, type Sample } from '../lib/videoStats'
import { loadVideoStatsShown, saveVideoStatsShown } from '../lib/session'
import type { VideoReceiveStats, VideoSendStats } from '@dimchansky/meshpost/room'
import { addRoomHooks, onRoomStart, session } from './room'

export const videoStatsPollMs = 2000

export interface PeerVideoRow {
  readonly sent: ReadonlyArray<{ readonly stats: VideoSendStats; readonly bps: number | null }>
  readonly received: ReadonlyArray<{
    readonly stats: VideoReceiveStats
    readonly bps: number | null
  }>
}

export const videoStatsShown = signal(false)
export const videoRows = signal<ReadonlyMap<string, PeerVideoRow>>(new Map())
/**
 * What this device asks of each peer, as the library aggregates it, in device pixels: the
 * largest shown size; null when every tile is hidden; absent when there is no tile or one is
 * not sized yet with none shown (no hint: the sender's preset).
 */
export const viewSizes = signal<ReadonlyMap<string, ViewSize | null>>(new Map())

/** Previous byte counters, by `peer/direction/stream`. */
const samples = new Map<string, Sample>()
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

export function setVideoStatsShown(shown: boolean): void {
  videoStatsShown.value = shown
  saveVideoStatsShown(shown)
  if (shown) void refreshVideoStats()
}

/** The session whose poll is running (one poll at a time per room). */
let polling: object | null = null
export async function refreshVideoStats(): Promise<void> {
  const mesh = session.peek()
  if (!mesh || polling === mesh || !videoStatsShown.peek()) return
  if (document.visibilityState !== 'visible') return
  polling = mesh
  try {
    const ids = [...mesh.peers]
    const all = await Promise.all(
      ids.map(
        async (id) => [id, (await mesh.getMediaStats(id).catch(() => null))?.video ?? null] as const
      )
    )
    if (session.peek() !== mesh) return
    const live = new Set(mesh.peers)
    const next = new Map<string, PeerVideoRow>()
    // Keep only the counters of streams seen now (a restarted camera is a new stream).
    const seen = new Set<string>()
    for (const [id, stats] of all) {
      if (!stats || !live.has(id)) continue
      next.set(id, {
        sent: stats.sent.map((s) => {
          const key = `${id}/sent/${s.streamId}`
          seen.add(key)
          const sample = { bytes: s.bytesSent, timestamp: s.timestamp }
          const bps = bitrate(samples.get(key), sample)
          samples.set(key, sample)
          return { stats: s, bps }
        }),
        received: stats.received.map((s) => {
          const key = `${id}/received/${s.streamId}`
          seen.add(key)
          const sample = { bytes: s.bytesReceived, timestamp: s.timestamp }
          const bps = bitrate(samples.get(key), sample)
          samples.set(key, sample)
          return { stats: s, bps }
        })
      })
    }
    for (const key of [...samples.keys()]) if (!seen.has(key)) samples.delete(key)
    videoRows.value = next
  } finally {
    if (polling === mesh) polling = null
  }
}

function forgetPeer(peerId: string): void {
  for (const key of [...samples.keys()]) if (key.startsWith(peerId + '/')) samples.delete(key)
  if (videoRows.peek().has(peerId)) {
    const next = new Map(videoRows.peek())
    next.delete(peerId)
    videoRows.value = next
  }
}

onRoomStart((signal) => {
  videoStatsShown.value = loadVideoStatsShown()
  const timer = setInterval(() => void refreshVideoStats(), videoStatsPollMs)
  addRoomHooks({ onPeerLeave: forgetPeer }, signal)
  signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer)
      samples.clear()
      videoRows.value = new Map()
    },
    { once: true }
  )
})
