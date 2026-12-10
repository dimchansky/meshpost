// Peer views (docs/adr/0002 §3): a viewer tells the sender how large it renders the sender's
// video, and the sender lowers that one link to match. Source-independent: a stream is addressed
// by its tag and id, so a future screen share uses the same channel and rules.
//
// Viewer: tiles hold handles; per peer the handles aggregate (the largest shown size; else no hint
// if any tile is unsized or none exists; all sized tiles hidden → hidden), the size is quantised to coarse buckets with hysteresis, and the
// result is sent (leading, then at most every 250 ms) on a reliable channel, re-sent when the
// channel drains after 'busy' and on every new stream of that peer.
// Sender: accepts a view only from a joined peer, for its own current stream, and turns it into a
// per-link encoding override (floor to a scale level against the current capture size; the
// bitrate scales by the pixel ratio). A view can only lower its own link: Room merges overrides
// with the stream default most-restrictively.

import { createCodecChannel, type Codec, type CodecChannel } from './channel.js'
import type { Room, SendResult } from './room.js'
import { isRoomClosed, setRoomStreamEncoding } from './room.js'

/** @internal Channel name of view messages. */
export const viewChannelName = 'meshpost/video-view'
/** @internal Short-edge and long-edge buckets in device pixels; `fullView` = no limit. */
export const shortEdgeBuckets = Object.freeze([180, 360, 540, 720, 1080])
/** @internal */
export const longEdgeBuckets = Object.freeze([320, 640, 960, 1280, 1920])
/** @internal */
export const fullView = 8192
/** @internal A shrink to a smaller bucket needs the size below this share of that bucket. */
export const shrinkHysteresis = 0.85
/** @internal Scale levels the sender uses (floor: received ≥ rendered). */
export const scaleLevels = Object.freeze([1, 1.5, 2, 3, 4, 6, 8])
/** @internal Lowest bitrate a scaled link gets. */
export const minViewBitrate = 150_000
/** @internal At most one view applied (sender) or sent (viewer) per peer per interval. */
export const viewIntervalMs = 250
const maxFrameBytes = 256
const maxIdLength = 128

/** A quantised view: `[long, short]` device pixels, `'hidden'`, or `'unset'` (no hint). */
export type QuantisedView = readonly [number, number] | 'hidden' | 'unset'

/** @internal */
export interface ViewMessage {
  readonly tag: string
  readonly id: string
  readonly view: QuantisedView
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const longSet = new Set<number>([...longEdgeBuckets, fullView])
const shortSet = new Set<number>([...shortEdgeBuckets, fullView])

/** @internal Strict JSON codec: exact keys, bucket members only, bounded size. */
export const viewCodec: Codec<ViewMessage> = {
  encode(message) {
    return encoder.encode(
      JSON.stringify({ v: 1, tag: message.tag, id: message.id, view: message.view })
    )
  },
  decode(bytes) {
    if (bytes.byteLength > maxFrameBytes) throw new RangeError('View frame too large')
    const value: unknown = JSON.parse(decoder.decode(bytes))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TypeError('Bad view')
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length !== 4 || !['v', 'tag', 'id', 'view'].every((k) => keys.includes(k))) {
      throw new TypeError('Bad view keys')
    }
    const { v, tag, id, view } = record
    if (v !== 1) throw new TypeError('Bad view version')
    if (typeof tag !== 'string' || tag.length === 0 || tag.length > maxIdLength) {
      throw new TypeError('Bad view tag')
    }
    if (typeof id !== 'string' || id.length === 0 || id.length > maxIdLength) {
      throw new TypeError('Bad view id')
    }
    if (view === 'hidden' || view === 'unset') return { tag, id, view }
    if (
      !Array.isArray(view) ||
      view.length !== 2 ||
      !longSet.has(view[0] as number) ||
      !shortSet.has(view[1] as number)
    ) {
      throw new TypeError('Bad view size')
    }
    return { tag, id, view: Object.freeze([view[0] as number, view[1] as number] as const) }
  }
}

/** @internal Round an edge up to its bucket; shrink only past the hysteresis margin. */
export function quantiseEdge(
  value: number,
  buckets: readonly number[],
  previous: number | undefined
): number {
  const up = buckets.find((b) => b >= value) ?? fullView
  if (previous === undefined || up >= previous) return up // growing: at once
  // Shrinking: the smallest bucket the size is clearly below (no flapping at an edge).
  const clear = buckets.find((b) => value <= b * shrinkHysteresis) ?? fullView
  return Math.min(previous, clear)
}

/** @internal Quantise a rendered size (device pixels) with hysteresis against the last one. */
export function quantiseView(
  width: number,
  height: number,
  previous: QuantisedView | undefined
): readonly [number, number] {
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  const prev = Array.isArray(previous) ? (previous as readonly [number, number]) : undefined
  return Object.freeze([
    quantiseEdge(long, longEdgeBuckets, prev?.[0]),
    quantiseEdge(short, shortEdgeBuckets, prev?.[1])
  ] as const)
}

/** @internal The scale level for a source size and a view: floor, so received ≥ rendered. */
export function viewScale(
  settings: { readonly width?: number; readonly height?: number },
  view: readonly [number, number]
): number {
  const w = settings.width
  const h = settings.height
  if (!w || !h || w <= 0 || h <= 0) return 1 // unknown source: never under-send
  const raw = Math.min(Math.max(w, h) / view[0], Math.min(w, h) / view[1])
  let level = 1
  for (const l of scaleLevels) if (l <= raw) level = l
  return level
}

/** @internal The per-link override for a view; null = none (the link runs on the default). */
export function viewEncoding(
  view: QuantisedView,
  settings: { readonly width?: number; readonly height?: number },
  ceiling: number
): { maxBitrate?: number; scaleResolutionDownBy?: number; active?: boolean } | null {
  if (view === 'unset') return null
  if (view === 'hidden') return { active: false }
  const scale = viewScale(settings, view)
  if (scale === 1) return null
  return {
    scaleResolutionDownBy: scale,
    maxBitrate: Math.max(Math.min(minViewBitrate, ceiling), Math.round(ceiling / (scale * scale)))
  }
}

const sameView = (a: QuantisedView | undefined, b: QuantisedView | undefined) =>
  a === b || (Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1])

// ---------------------------------------------------------------------------------------------
// Sender
// ---------------------------------------------------------------------------------------------

/** @internal */
export interface ViewSender {
  /** The published stream and its live track (null while off, suspended or between tracks). */
  setTrack(
    stream: MediaStream | null,
    track: MediaStreamTrack | null,
    ceiling: (settings: MediaTrackSettings) => number
  ): void
  close(): void
}

interface SenderEntry {
  view: QuantisedView
  lastApplied: number
  timer: ReturnType<typeof setTimeout> | null
}

/** @internal */
export function createViewSender(config: {
  readonly room: Room
  readonly channel: CodecChannel<ViewMessage>
  readonly tag: string
  readonly targetPeer: string | undefined
}): ViewSender {
  const { room, channel, tag, targetPeer } = config
  let closed = false
  let stream: MediaStream | null = null
  let track: MediaStreamTrack | null = null
  let ceiling: (settings: MediaTrackSettings) => number = () => 0
  const entries = new Map<string, SenderEntry>()

  const forget = (peerId: string) => {
    const entry = entries.get(peerId)
    if (entry?.timer) clearTimeout(entry.timer)
    entries.delete(peerId)
  }
  const reset = () => {
    for (const peerId of [...entries.keys()]) forget(peerId)
  }

  const apply = (peerId: string) => {
    const entry = entries.get(peerId)
    if (closed || !entry || !stream || isRoomClosed(room)) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = null
    // Between tracks (suspended): keep the view; the next track applies it.
    if (!track) return
    entry.lastApplied = Date.now()
    const settings = track.getSettings?.() ?? {}
    const encoding = viewEncoding(entry.view, settings, ceiling(settings))
    setRoomStreamEncoding(room, stream, encoding, { to: peerId })
  }
  const applyAll = () => {
    for (const peerId of entries.keys()) apply(peerId)
  }

  const offMessage = channel.onMessage((from, message) => {
    if (closed || !stream || message.tag !== tag || message.id !== stream.id) return
    if (targetPeer !== undefined && from !== targetPeer) return
    if (!room.peers.includes(from)) return
    let entry = entries.get(from)
    if (entry && sameView(entry.view, message.view)) return
    if (!entry) {
      entry = { view: message.view, lastApplied: 0, timer: null }
      entries.set(from, entry)
    }
    entry.view = message.view
    const wait = entry.lastApplied + viewIntervalMs - Date.now()
    if (wait <= 0) apply(from)
    else entry.timer ??= setTimeout(() => apply(from), wait)
  })
  const offLeave = room.onPeerLeave(forget)

  return {
    setTrack(nextStream, nextTrack, nextCeiling) {
      if (closed) return
      // Views belong to one stream: a new stream starts every link at the default.
      if (nextStream?.id !== stream?.id) reset()
      stream = nextStream
      track = nextTrack
      ceiling = nextCeiling
      if (track) applyAll()
    },
    close() {
      if (closed) return
      closed = true
      reset()
      offMessage()
      offLeave()
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------------------------

/** A rendered size in device pixels, `null` (not displayed), or `undefined` (not yet sized). */
type HandleSize = { readonly width: number; readonly height: number } | null | undefined

/** @internal One tile's view of one peer's stream. */
export interface ViewHandle {
  /** The size the whole frame is rendered at, in device pixels; `null`: not displayed. */
  setDevicePixels(size: { width: number; height: number } | null): void
  release(): void
}

/** @internal */
export interface ViewReceiver {
  handle(peerId: string): ViewHandle
  /** A stream of `peerId` with our tag appeared (or the list of them changed). */
  streamsChanged(peerId: string): void
  close(): void
}

interface PeerViews {
  readonly handles: Set<{ size: HandleSize }>
  quantised: QuantisedView | undefined
  /** Per stream id: what was last sent successfully. */
  readonly sent: Map<string, QuantisedView>
  lastSent: number
  timer: ReturnType<typeof setTimeout> | null
  busy: boolean
}

/** @internal */
export function createViewReceiver(config: {
  readonly room: Room
  readonly channel: CodecChannel<ViewMessage>
  readonly tag: string
  /** Current stream ids of `peerId` with our tag. */
  readonly streamIds: (peerId: string) => readonly string[]
}): ViewReceiver {
  const { room, channel, tag, streamIds } = config
  let closed = false
  const peers = new Map<string, PeerViews>()

  const aggregate = (views: PeerViews): QuantisedView => {
    let width = 0
    let height = 0
    let shown = false
    let sized = false
    let unsized = false
    for (const h of views.handles) {
      // A tile not yet sized does not pick the size, but it may be showing the video: it keeps
      // the link from being hidden (fail open).
      if (h.size === undefined) {
        unsized = true
        continue
      }
      sized = true
      if (h.size === null) continue
      shown = true
      // Largest by area wins (one tile's frame is never cropped smaller than another's).
      if (h.size.width * h.size.height > width * height) {
        width = h.size.width
        height = h.size.height
      }
    }
    if (!sized) return 'unset'
    if (!shown) return unsized ? 'unset' : 'hidden'
    return quantiseView(width, height, views.quantised)
  }

  const send = (peerId: string, views: PeerViews) => {
    if (views.timer) clearTimeout(views.timer)
    views.timer = null
    views.busy = false
    if (closed || isRoomClosed(room) || !room.peers.includes(peerId)) return
    const view = views.quantised ?? 'unset'
    let sentAny = false
    for (const id of streamIds(peerId)) {
      if (sameView(views.sent.get(id) ?? 'unset', view)) continue
      let results: ReadonlyMap<string, SendResult>
      try {
        results = channel.send({ tag, id, view }, { to: peerId })
      } catch {
        continue
      }
      const status = results.get(peerId)
      if (status === 'accepted') {
        views.sent.set(id, view)
        sentAny = true
      } else if (status === 'busy') {
        views.busy = true // resent on drain
      }
    }
    if (sentAny) views.lastSent = Date.now()
  }

  const schedule = (peerId: string, views: PeerViews) => {
    const wait = views.lastSent + viewIntervalMs - Date.now()
    if (wait <= 0) send(peerId, views)
    else views.timer ??= setTimeout(() => send(peerId, views), wait)
  }

  const update = (peerId: string, views: PeerViews) => {
    const next = aggregate(views)
    if (sameView(next, views.quantised)) return
    views.quantised = next
    schedule(peerId, views)
  }

  /** After close: withdrawals that met a 'busy' channel, per peer (stream ids). */
  const withdrawals = new Map<string, Set<string>>()
  const withdraw = (peerId: string, ids: Iterable<string>) => {
    const left = new Set<string>()
    for (const id of ids) {
      let status: SendResult | undefined
      try {
        status = channel.send({ tag, id, view: 'unset' }, { to: peerId }).get(peerId)
      } catch {
        status = undefined
      }
      if (status === 'busy') left.add(id)
    }
    if (left.size > 0) withdrawals.set(peerId, left)
    else withdrawals.delete(peerId)
  }
  const stopListening = () => {
    offDrain()
    offLeave()
  }

  const offDrain = room.onDrain((peerId, delivery) => {
    if (delivery !== 'reliable') return
    if (closed) {
      const ids = withdrawals.get(peerId)
      if (ids && !isRoomClosed(room)) withdraw(peerId, ids)
      if (withdrawals.size === 0) stopListening()
      return
    }
    const views = peers.get(peerId)
    if (views?.busy) send(peerId, views)
  })
  const offLeave = room.onPeerLeave((peerId) => {
    if (closed) {
      // Room dropped that link's overrides with it.
      withdrawals.delete(peerId)
      if (withdrawals.size === 0) stopListening()
      return
    }
    const views = peers.get(peerId)
    if (!views) return
    // The app keeps its handles across a rebuilt link; what was sent is gone with the link.
    views.sent.clear()
    views.busy = false
    if (views.timer) clearTimeout(views.timer)
    views.timer = null
    if (views.handles.size === 0) peers.delete(peerId)
  })

  const viewsOf = (peerId: string): PeerViews => {
    let views = peers.get(peerId)
    if (!views) {
      views = {
        handles: new Set(),
        quantised: undefined,
        sent: new Map(),
        lastSent: 0,
        timer: null,
        busy: false
      }
      peers.set(peerId, views)
    }
    return views
  }

  return {
    handle(peerId) {
      if (typeof peerId !== 'string' || peerId.length === 0) {
        throw new TypeError('Expected a peer ID')
      }
      if (closed) return { setDevicePixels() {}, release() {} }
      const views = viewsOf(peerId)
      const own: { size: HandleSize } = { size: undefined }
      views.handles.add(own)
      let released = false
      return {
        setDevicePixels(size) {
          if (size !== null) {
            if (
              typeof size !== 'object' ||
              !Number.isFinite(size.width) ||
              !Number.isFinite(size.height) ||
              size.width < 0 ||
              size.height < 0
            ) {
              throw new TypeError('Expected { width, height } as non-negative numbers, or null')
            }
          }
          if (released || closed) return
          // A zero-sized element is not displayed.
          own.size =
            size === null || size.width === 0 || size.height === 0
              ? null
              : { width: Math.min(size.width, 1e5), height: Math.min(size.height, 1e5) }
          update(peerId, views)
        },
        release() {
          if (released || closed) return
          released = true
          views.handles.delete(own)
          update(peerId, views)
          if (views.handles.size === 0 && views.sent.size === 0 && !views.timer) {
            peers.delete(peerId)
          }
        }
      }
    },
    streamsChanged(peerId) {
      const views = peers.get(peerId)
      if (closed || !views) return
      // Forget streams that are gone; a new stream id has nothing sent yet: send now.
      const ids = new Set(streamIds(peerId))
      for (const id of views.sent.keys()) if (!ids.has(id)) views.sent.delete(id)
      send(peerId, views)
    },
    close() {
      if (closed) return
      // Whatever this viewer asked for (hidden, small) must not outlive it: withdraw it, and
      // keep listening only until a withdrawal that met a busy channel has drained (or the peer
      // left, which drops the override anyway).
      closed = true
      for (const views of peers.values()) if (views.timer) clearTimeout(views.timer)
      if (!isRoomClosed(room)) {
        for (const [peerId, views] of peers) {
          if (!room.peers.includes(peerId)) continue
          const ids = [...views.sent].filter(([, view]) => view !== 'unset').map(([id]) => id)
          if (ids.length > 0) withdraw(peerId, ids)
        }
      }
      peers.clear()
      if (withdrawals.size === 0) stopListening()
    }
  }
}

/** @internal One view channel per camera instance (the channel router fans out to all). */
export function createViewChannel(room: Room): CodecChannel<ViewMessage> {
  return createCodecChannel(room, viewChannelName, viewCodec, { delivery: 'reliable' })
}
