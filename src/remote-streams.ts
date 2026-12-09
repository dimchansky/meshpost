// Incoming media streams of one PeerLink (see GLOSSARY.md, RemoteStreams): which remote streams
// exist, which tag each carries, when a stream is superseded (new MediaStream object, new tag or a
// replaced track), and when listeners hear about it. Streams that arrive before the link is ready
// (0-RTT media in open rooms) are buffered and announced right after the link's onReady().

import type { PeerStreamMeta } from './room.js'
import { maxStreamsPerPeer } from './limits.js'

/**
 * Max remote stream tags remembered per link (tags may arrive before their streams). Larger than
 * the stream cap, so a full tag map always holds a tag of a stream we do not have (to evict).
 * @internal
 */
export const maxRemoteStreamTags = 2 * maxStreamsPerPeer
const emptyStreamMeta: PeerStreamMeta = Object.freeze({})

function buildStreamMeta(tag: string | undefined): PeerStreamMeta {
  return tag !== undefined ? Object.freeze({ tag }) : emptyStreamMeta
}

/** @internal */
export interface RemoteStreams {
  /** An authenticated `ontrack` event. */
  trackArrived(track: MediaStreamTrack, stream: MediaStream): void
  /** Tags announced by the peer's hello (added to the known tags). */
  mergeTags(entries: ReadonlyArray<readonly [string, string]>): void
  /** Tags announced with an in-band offer/answer (replace the known tags). */
  replaceTags(entries: ReadonlyArray<readonly [string, string]> | null): void
  /** The peer's offer listed this stream id as ended (only acted on once ready). */
  streamEnded(id: string): void
  /** The link became ready: apply final tags to buffered streams (call before onReady). */
  markReady(): void
  /** Announce streams buffered before ready (call after onReady). */
  flushEarly(): void
  /** Current streams (empty until ready). */
  list(): Array<[MediaStream, PeerStreamMeta]>
  /** Forget everything; returns the streams that listeners had been told about. */
  clear(): Array<[MediaStream, PeerStreamMeta]>
}

interface StreamRecord {
  readonly stream: MediaStream
  meta: PeerStreamMeta
  readonly tracks: Set<MediaStreamTrack>
  /** The stream reported `removetrack`: an unknown track arriving now replaces an old one. */
  hadRemovedTrack: boolean
  detach?: () => void
}

/** @internal */
export function createRemoteStreams(config: {
  readonly onStream: (stream: MediaStream, meta: PeerStreamMeta) => void
  readonly onStreamEnd: (stream: MediaStream, meta: PeerStreamMeta) => void
  /** The link closed (possibly from inside a listener): stop announcing. */
  readonly isClosed: () => boolean
}): RemoteStreams {
  const { onStream, onStreamEnd, isClosed } = config
  const records = new Map<string, StreamRecord>()
  const tags = new Map<string, string>()
  const early: MediaStream[] = []
  let ready = false

  const metaFor = (id: string) => buildStreamMeta(tags.get(id))

  const makeRecord = (
    stream: MediaStream,
    meta: PeerStreamMeta,
    firstTrack: MediaStreamTrack
  ): StreamRecord => {
    const record: StreamRecord = {
      stream,
      meta,
      tracks: new Set([firstTrack]),
      hadRemovedTrack: false
    }
    // Engines passed in as RTCPeerConnection (werift, node-webrtc) may hand out MediaStreams
    // that are not EventTargets.
    if (
      typeof stream.addEventListener === 'function' &&
      typeof stream.removeEventListener === 'function'
    ) {
      const onRemove = () => {
        record.hadRemovedTrack = true
      }
      stream.addEventListener('removetrack', onRemove)
      record.detach = () => stream.removeEventListener('removetrack', onRemove)
    }
    return record
  }

  const mergeTags = (entries: ReadonlyArray<readonly [string, string]>) => {
    for (const [id, tag] of entries) {
      if (tags.has(id)) {
        tags.delete(id)
        tags.set(id, tag)
        continue
      }
      if (tags.size >= maxRemoteStreamTags) {
        // Evict the oldest tag of a stream we do not have; tags of live streams are kept. One
        // exists: at most maxStreamsPerPeer streams are live, fewer than maxRemoteStreamTags.
        for (const existingId of tags.keys()) {
          if (!records.has(existingId)) {
            tags.delete(existingId)
            break
          }
        }
      }
      tags.set(id, tag)
    }
  }

  return {
    trackArrived(track, stream) {
      const prev = records.get(stream.id)
      if (prev) {
        const nextMeta = metaFor(stream.id)
        const replacedExistingTrack =
          !prev.tracks.has(track) &&
          (prev.hadRemovedTrack || [...prev.tracks].some((t) => t.readyState === 'ended'))
        const superseded =
          prev.stream !== stream || prev.meta.tag !== nextMeta.tag || replacedExistingTrack
        if (!superseded) {
          prev.tracks.add(track)
          return
        }
        prev.detach?.()
        const next = makeRecord(stream, nextMeta, track)
        records.set(stream.id, next)
        if (ready) {
          onStreamEnd(prev.stream, prev.meta)
          if (!isClosed() && records.get(stream.id) === next) onStream(stream, nextMeta)
        } else {
          const idx = early.indexOf(prev.stream)
          if (idx >= 0) early[idx] = stream
          else early.push(stream)
        }
        return
      }
      if (records.size >= maxStreamsPerPeer) return
      const meta = metaFor(stream.id)
      records.set(stream.id, makeRecord(stream, meta, track))
      if (ready) onStream(stream, meta)
      else early.push(stream)
    },

    mergeTags,

    replaceTags(entries) {
      tags.clear()
      if (entries) mergeTags(entries)
    },

    streamEnded(id) {
      if (!ready) return
      const record = records.get(id)
      tags.delete(id)
      if (!record) return
      record.detach?.()
      records.delete(id)
      onStreamEnd(record.stream, record.meta)
    },

    markReady() {
      ready = true
      // Final hello tags for early 0-RTT streams, before onReady(), so callers inspecting the
      // streams from onPeerJoin already see the exact meta.tag.
      for (const record of records.values()) record.meta = metaFor(record.stream.id)
    },

    flushEarly() {
      for (const stream of early) {
        if (isClosed()) break
        const record = records.get(stream.id)
        if (!record || record.stream !== stream) continue
        onStream(stream, record.meta)
      }
      early.length = 0
    },

    list() {
      if (!ready) return []
      return [...records.values()].map((r) => [r.stream, r.meta])
    },

    clear() {
      const ended: Array<[MediaStream, PeerStreamMeta]> = ready
        ? [...records.values()].map((r) => [r.stream, r.meta])
        : []
      for (const r of records.values()) r.detach?.()
      records.clear()
      tags.clear()
      early.length = 0
      return ended
    }
  }
}
