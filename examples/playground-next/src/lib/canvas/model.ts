// Zero-DOM distributed stroke document for the shared canvas.
// Owns Lamport z-order, per-peer and global caps, local undo/redo, snapshot merging (idempotent
// by point index, so a late joiner's snapshot and live chunks can arrive in any interleaving),
// and incremental render plans.

import {
  maxPointsPerPeer,
  maxStrokesPerPeer,
  type DrawOp,
  type SnapshotStroke,
  type StrokeMeta
} from './codec'

const maxRedo = 100
const maxTrackedPeers = 64
const maxTombstonesPerPeer = 512
const maxLamportSafe = 0xffff_fffe
/** Largest forward jump one message may push our clock (a hostile peer can't pin it at max). */
const maxLamportStep = 1 << 20

export interface Stroke extends StrokeMeta {
  peerId: string
  /** Stroke-relative index of points[0] (non-zero after the head was trimmed by caps). */
  start: number
  /** Flat [x0, y0, x1, y1, …] world coordinates. */
  points: number[]
}

export type RenderPlan =
  | { kind: 'noop' }
  /** Draw `stroke` from point `from` on (connecting to point from-1 when it exists). */
  | { kind: 'append'; stroke: Stroke; from: number }
  | { kind: 'redraw' }

type RedoEntry = { kind: 'stroke'; stroke: Stroke } | { kind: 'batch'; strokes: Stroke[] }

export function compareStrokeOrder(
  a: Pick<Stroke, 'order' | 'peerId' | 'id'>,
  b: Pick<Stroke, 'order' | 'peerId' | 'id'>
): number {
  if (a.order !== b.order) return a.order - b.order
  if (a.peerId !== b.peerId) return a.peerId < b.peerId ? -1 : 1
  return a.id - b.id
}

const pointCount = (s: { points: readonly number[] }) => s.points.length / 2
const endIndex = (s: { start: number; points: readonly number[] }) => s.start + pointCount(s)

/** Union of two copies of the same stroke by point index; `b` wins where both have data. */
function mergeRanges(a: Stroke, b: Stroke): Stroke {
  const lo = Math.min(a.start, b.start)
  const hi = Math.max(endIndex(a), endIndex(b))
  const touching = a.start <= endIndex(b) && b.start <= endIndex(a)
  if (!touching) {
    // Disjoint ranges cannot be indexed consistently; keep the newer range only.
    return a.start > b.start ? a : b
  }
  const points = new Array<number>((hi - lo) * 2)
  for (const src of [a, b]) {
    for (let i = 0; i < src.points.length; i++) points[(src.start - lo) * 2 + i] = src.points[i]!
  }
  return { ...b, start: lo, points }
}

export interface CanvasDocumentOptions {
  strokesPerPeer?: number
  pointsPerPeer?: number
  trackedPeers?: number
}

export function createCanvasDocument(options: CanvasDocumentOptions = {}) {
  const strokesPerPeer = options.strokesPerPeer ?? maxStrokesPerPeer
  const pointsPerPeer = options.pointsPerPeer ?? maxPointsPerPeer
  const trackedPeers = options.trackedPeers ?? maxTrackedPeers

  const peerStrokes = new Map<string, Stroke[]>()
  const redo: RedoEntry[] = []
  const activePeers = new Set<string>()
  const tombstones = new Map<string, Set<number>>()
  const snapshotSuperseded = new Set<string>()

  let nextStrokeId = 1
  let lamport = 0
  let lastRendered: Pick<Stroke, 'order' | 'peerId' | 'id'> | null = null
  let localPeerId: string | null = null
  let version = 0

  function advanceLamport(incoming: number): void {
    if (incoming > lamport) lamport = Math.min(maxLamportSafe, incoming, lamport + maxLamportStep)
  }

  function nextLocalOrder(): number {
    if (lamport < maxLamportSafe) return ++lamport
    return 0xffff_ffff
  }

  function enforcePeerCaps(strokes: Stroke[]): boolean {
    let evicted = false
    if (strokes.length > strokesPerPeer) {
      strokes.splice(0, strokes.length - strokesPerPeer)
      evicted = true
    }
    let total = 0
    for (const s of strokes) total += pointCount(s)
    while (total > pointsPerPeer && strokes.length > 0) {
      const oldest = strokes[0]!
      const excess = total - pointsPerPeer
      const n = pointCount(oldest)
      if (n <= excess) {
        total -= n
        strokes.shift()
      } else {
        oldest.points.splice(0, excess * 2)
        oldest.start += excess
        total -= excess
      }
      evicted = true
    }
    return evicted
  }

  function enforceGlobalPeerCap(protectedPeer: string | null): boolean {
    let evicted = false
    while (peerStrokes.size > trackedPeers) {
      let victim: string | null = null
      for (const id of peerStrokes.keys()) {
        if (id !== protectedPeer && !activePeers.has(id)) {
          victim = id
          break
        }
      }
      if (victim === null) {
        for (const id of peerStrokes.keys()) {
          if (id !== protectedPeer) {
            victim = id
            break
          }
        }
      }
      if (victim === null) break
      peerStrokes.delete(victim)
      tombstones.delete(victim)
      snapshotSuperseded.delete(victim)
      evicted = true
    }
    return evicted
  }

  function recordTombstone(peerId: string, strokeId: number): void {
    let set = tombstones.get(peerId)
    if (!set) tombstones.set(peerId, (set = new Set()))
    set.add(strokeId)
    if (set.size > maxTombstonesPerPeer) set.delete(set.values().next().value as number)
  }

  // Sorted view of all strokes, rebuilt lazily only after the set or order of strokes changed
  // (appending points to an existing stroke keeps it valid).
  let sorted: Stroke[] = []
  let sortedDirty = true

  function orderedStrokes(): Stroke[] {
    if (sortedDirty) {
      sorted = []
      for (const strokes of peerStrokes.values()) sorted.push(...strokes)
      sorted.sort(compareStrokeOrder)
      const last = sorted[sorted.length - 1]
      lastRendered = last ? { order: last.order, peerId: last.peerId, id: last.id } : null
      sortedDirty = false
    }
    return sorted
  }

  function redrawPlan(): RenderPlan {
    version++
    sortedDirty = true
    return { kind: 'redraw' }
  }

  function appendPoints(
    peerId: string,
    meta: StrokeMeta,
    start: number,
    points: readonly number[],
    isLocal: boolean
  ): RenderPlan {
    const n = points.length / 2
    if (n < 1) return { kind: 'noop' }
    advanceLamport(meta.order)
    let strokes = peerStrokes.get(peerId)
    if (!strokes) peerStrokes.set(peerId, (strokes = []))
    let target: Stroke | undefined
    for (let i = strokes.length - 1; i >= 0; i--) {
      if (strokes[i]!.id === meta.id) {
        target = strokes[i]
        break
      }
    }
    let from: number
    if (!target) {
      target = { ...meta, peerId, start, points: points.slice() }
      strokes.push(target)
      tombstones.get(peerId)?.delete(meta.id)
      from = 0
    } else {
      const end = endIndex(target)
      if (start + n <= end) return { kind: 'noop' }
      // A gap (a lost chunk) would shift every later point; drop it instead of mis-indexing.
      if (start > end) return { kind: 'noop' }
      const skip = Math.max(0, end - start)
      from = pointCount(target)
      for (let i = skip * 2; i < points.length; i++) target.points.push(points[i]!)
    }
    const evicted = enforcePeerCaps(strokes)
    if (isLocal) localPeerId = peerId
    const evictedGlobal = enforceGlobalPeerCap(localPeerId)
    if (!strokes.includes(target)) return redrawPlan()
    if (from === 0) sortedDirty = true
    if (sortedDirty) orderedStrokes()
    if (
      !evicted &&
      !evictedGlobal &&
      (!lastRendered || compareStrokeOrder(target, lastRendered) >= 0)
    ) {
      lastRendered = { order: target.order, peerId: target.peerId, id: target.id }
      version++
      return { kind: 'append', stroke: target, from }
    }
    return redrawPlan()
  }

  function clearAllInternal(knownPeers: Iterable<string>): void {
    peerStrokes.clear()
    redo.length = 0
    tombstones.clear()
    for (const id of activePeers) snapshotSuperseded.add(id)
    for (const id of knownPeers) snapshotSuperseded.add(id)
    lastRendered = null
    sortedDirty = true
  }

  function pushRedo(entry: RedoEntry): void {
    redo.push(entry)
    if (redo.length > maxRedo) redo.shift()
  }

  return {
    /** Monotonic counter bumped on every visible change (cheap dirty check for the UI). */
    get version() {
      return version
    },

    beginStroke(meta: Omit<StrokeMeta, 'id' | 'order'>): StrokeMeta {
      return { ...meta, id: nextStrokeId++ >>> 0, order: nextLocalOrder() }
    },

    applyLocalPoints(selfId: string, meta: StrokeMeta, start: number, points: readonly number[]) {
      redo.length = 0
      return appendPoints(selfId, meta, start, points, true)
    },

    /** Undo own last stroke; returns its id to broadcast, or null. */
    undoLocal(selfId: string): { strokeId: number; plan: RenderPlan } | null {
      const strokes = peerStrokes.get(selfId)
      const popped = strokes?.pop()
      if (!strokes || !popped) return null
      if (strokes.length === 0) peerStrokes.delete(selfId)
      pushRedo({ kind: 'stroke', stroke: popped })
      return { strokeId: popped.id, plan: redrawPlan() }
    },

    /** Redo; returns the strokes to re-send in full. */
    redoLocal(selfId: string): { strokes: Stroke[]; plan: RenderPlan } | null {
      const entry = redo.pop()
      if (!entry) return null
      const strokes = entry.kind === 'batch' ? entry.strokes : [entry.stroke]
      for (const s of strokes) appendPoints(selfId, s, s.start, s.points, true)
      return { strokes, plan: redrawPlan() }
    },

    clearMineLocal(selfId: string): RenderPlan | null {
      const cleared = peerStrokes.get(selfId)
      if (!cleared || cleared.length === 0) return null
      peerStrokes.delete(selfId)
      pushRedo({ kind: 'batch', strokes: cleared.slice() })
      return redrawPlan()
    },

    clearAllLocal(knownPeers: Iterable<string>): RenderPlan | null {
      if (peerStrokes.size === 0) return null
      clearAllInternal(knownPeers)
      return redrawPlan()
    },

    applyRemoteOp(peerId: string, op: DrawOp, knownPeers: Iterable<string>): RenderPlan {
      switch (op.kind) {
        case 'chunk':
          return appendPoints(peerId, op.stroke, op.start, op.points, false)
        case 'undo': {
          recordTombstone(peerId, op.id)
          const strokes = peerStrokes.get(peerId)
          const idx = strokes?.findIndex((s) => s.id === op.id) ?? -1
          if (!strokes || idx === -1) return { kind: 'noop' }
          strokes.splice(idx, 1)
          if (strokes.length === 0) peerStrokes.delete(peerId)
          return redrawPlan()
        }
        case 'clearMine':
          snapshotSuperseded.add(peerId)
          tombstones.delete(peerId)
          return peerStrokes.delete(peerId) ? redrawPlan() : { kind: 'noop' }
        case 'clearAll':
          clearAllInternal(knownPeers)
          return redrawPlan()
      }
    },

    applyRemoteSnapshot(peerId: string, incoming: readonly SnapshotStroke[] | null): RenderPlan {
      if (!incoming || snapshotSuperseded.has(peerId)) return { kind: 'noop' }
      const dead = tombstones.get(peerId)
      const byId = new Map<number, Stroke>()
      for (const s of incoming) {
        if (dead?.has(s.id) || s.points.length === 0) continue
        advanceLamport(s.order)
        byId.set(s.id, { ...s, peerId, points: s.points.slice() })
      }
      for (const live of peerStrokes.get(peerId) ?? []) {
        const snap = byId.get(live.id)
        byId.set(live.id, snap ? mergeRanges(snap, live) : live)
      }
      const merged = [...byId.values()].sort((a, b) => a.order - b.order || a.id - b.id)
      if (merged.length === 0) peerStrokes.delete(peerId)
      else {
        enforcePeerCaps(merged)
        peerStrokes.set(peerId, merged)
        enforceGlobalPeerCap(localPeerId)
      }
      return redrawPlan()
    },

    exportSnapshot(selfId: string): Stroke[] {
      return peerStrokes.get(selfId)?.slice() ?? []
    },

    orderedStrokes,

    counts(selfId: string | null) {
      let hasAny = false
      for (const strokes of peerStrokes.values()) if (strokes.length > 0) hasAny = true
      const mine = selfId ? peerStrokes.get(selfId) : undefined
      return { hasMine: Boolean(mine?.length), hasAny, hasRedo: redo.length > 0 }
    },

    markPeerActive(peerId: string): void {
      activePeers.add(peerId)
      snapshotSuperseded.delete(peerId)
    },

    markPeerInactive(peerId: string): void {
      activePeers.delete(peerId)
      tombstones.delete(peerId)
      snapshotSuperseded.delete(peerId)
    },

    reset(): void {
      nextStrokeId = 1
      lamport = 0
      lastRendered = null
      localPeerId = null
      redo.length = 0
      peerStrokes.clear()
      activePeers.clear()
      tombstones.clear()
      snapshotSuperseded.clear()
      sortedDirty = true
      version++
    }
  }
}

export type CanvasDocument = ReturnType<typeof createCanvasDocument>
