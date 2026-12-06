// Pure zero-DOM distributed stroke document for the collaborative playground canvas.
// Owns Lamport z-ordering, per-peer & global bounds, local undo/redo, snapshot merge
// (immune to async draw-snap vs live draw races), and incremental render planning.

import { maxSegmentsPerPeer, maxStrokesPerPeer } from './codec.js'

const maxRedoStrokes = 100
const maxTrackedPeers = 64
const maxTombstonesPerPeer = 512
const maxLamportSafe = 0xffff_fffe

export function compareStrokeOrder(a, b) {
  if (a.order !== b.order) return a.order - b.order
  if (a.peerId !== b.peerId) return a.peerId < b.peerId ? -1 : 1
  return a.id - b.id
}

export function createCanvasDocument({
  strokesPerPeer = maxStrokesPerPeer,
  segmentsPerPeer = maxSegmentsPerPeer,
  trackedPeers = maxTrackedPeers
} = {}) {
  const peerStrokes = new Map() // peerId -> Array<Stroke>
  const localRedoStack = []
  const activePeers = new Set()
  const tombstones = new Map() // peerId -> Set<strokeId> (prevents stale snapshot undo resurrection)
  const snapshotSuperseded = new Set() // peers cleared after connect (ignore stale in-flight snapshot)

  let nextStrokeId = 1
  let lamportOrder = 0
  let lastRendered = null // { order, peerId, id } | null
  let localPeerId = null

  function advanceLamport(incomingOrder = 0) {
    if (incomingOrder > lamportOrder) {
      lamportOrder = Math.min(maxLamportSafe, incomingOrder)
    }
  }

  function nextLocalOrder() {
    if (lamportOrder < maxLamportSafe) {
      lamportOrder += 1
      return lamportOrder
    }
    return 0xffff_ffff
  }

  function enforcePeerCaps(strokes) {
    let evicted = false
    if (strokes.length > strokesPerPeer) {
      strokes.splice(0, strokes.length - strokesPerPeer)
      evicted = true
    }
    let totalSegments = 0
    for (const s of strokes) totalSegments += s.segments.length
    while (totalSegments > segmentsPerPeer && strokes.length > 0) {
      const oldest = strokes[0]
      const excess = totalSegments - segmentsPerPeer
      if (oldest.segments.length <= excess) {
        totalSegments -= oldest.segments.length
        strokes.shift()
      } else {
        oldest.segments.splice(0, excess)
        totalSegments -= excess
      }
      evicted = true
    }
    return evicted
  }

  function enforceGlobalPeerCap(protectedPeerId) {
    let evicted = false
    while (peerStrokes.size > trackedPeers) {
      let victim = null
      // Prefer evicting the oldest departed peer first.
      for (const id of peerStrokes.keys()) {
        if (id !== protectedPeerId && !activePeers.has(id)) {
          victim = id
          break
        }
      }
      if (victim === null) {
        for (const id of peerStrokes.keys()) {
          if (id !== protectedPeerId) {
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

  function recordTombstone(peerId, strokeId) {
    let set = tombstones.get(peerId)
    if (!set) {
      set = new Set()
      tombstones.set(peerId, set)
    }
    set.add(strokeId)
    if (set.size > maxTombstonesPerPeer) {
      const oldest = set.values().next().value
      set.delete(oldest)
    }
  }

  function getOrderedStrokes() {
    const all = []
    for (const strokes of peerStrokes.values()) {
      for (const stroke of strokes) all.push(stroke)
    }
    all.sort(compareStrokeOrder)
    const last = all[all.length - 1]
    lastRendered = last ? { order: last.order, peerId: last.peerId, id: last.id } : null
    return all
  }

  function appendChunk(peerId, strokeMeta, segments, { isLocal = false } = {}) {
    if (!segments || segments.length === 0) return { kind: 'noop' }
    advanceLamport(strokeMeta.order)
    let strokes = peerStrokes.get(peerId)
    if (!strokes) {
      strokes = []
      peerStrokes.set(peerId, strokes)
    }
    let target = null
    for (let i = strokes.length - 1; i >= 0; i--) {
      if (strokes[i].id === strokeMeta.id) {
        target = strokes[i]
        break
      }
    }
    if (!target) {
      target = {
        id: strokeMeta.id,
        peerId,
        order: strokeMeta.order,
        mode: strokeMeta.mode,
        widthIdx: strokeMeta.widthIdx,
        hex: strokeMeta.hex,
        segments: []
      }
      strokes.push(target)
      tombstones.get(peerId)?.delete(strokeMeta.id)
    }
    target.segments.push(...segments)
    const evictedPeer = enforcePeerCaps(strokes)
    if (isLocal) localPeerId = peerId
    const evictedGlobal = enforceGlobalPeerCap(isLocal ? peerId : localPeerId)
    if (
      !evictedPeer &&
      !evictedGlobal &&
      (!lastRendered || compareStrokeOrder(target, lastRendered) >= 0)
    ) {
      lastRendered = { order: target.order, peerId: target.peerId, id: target.id }
      return { kind: 'append', stroke: target, segments }
    }
    return { kind: 'redraw', strokes: getOrderedStrokes() }
  }

  function clearAllInternal(knownPeerIds = []) {
    const hadAny = peerStrokes.size > 0 || localRedoStack.length > 0
    peerStrokes.clear()
    localRedoStack.length = 0
    tombstones.clear()
    for (const id of activePeers) snapshotSuperseded.add(id)
    for (const id of knownPeerIds) snapshotSuperseded.add(id)
    lastRendered = null
    return hadAny
  }

  return {
    beginStroke(peerId, { mode, widthIdx, hex }) {
      return {
        id: nextStrokeId++ >>> 0,
        peerId,
        order: nextLocalOrder(),
        mode,
        widthIdx,
        hex
      }
    },
    applyLocalSegments(selfId, strokeMeta, segments) {
      localRedoStack.length = 0
      return appendChunk(selfId, strokeMeta, segments, { isLocal: true })
    },
    undoLocal(selfId) {
      const strokes = peerStrokes.get(selfId)
      if (!strokes || strokes.length === 0) return null
      const popped = strokes.pop()
      if (strokes.length === 0) peerStrokes.delete(selfId)
      localRedoStack.push(popped)
      if (localRedoStack.length > maxRedoStrokes) localRedoStack.shift()
      return { strokeId: popped.id, strokes: getOrderedStrokes() }
    },
    redoLocal(selfId) {
      if (localRedoStack.length === 0) return null
      const restored = localRedoStack.pop()
      if (restored.kind === 'batch') {
        for (const stroke of restored.strokes) {
          appendChunk(selfId, stroke, stroke.segments, { isLocal: true })
        }
        return {
          strokes: restored.strokes,
          plan: { kind: 'redraw', strokes: getOrderedStrokes() }
        }
      }
      const plan = appendChunk(selfId, restored, restored.segments, { isLocal: true })
      return { stroke: restored, strokes: [restored], plan }
    },
    clearMineLocal(selfId) {
      const cleared = peerStrokes.get(selfId)
      if (!cleared || cleared.length === 0) return false
      peerStrokes.delete(selfId)
      localRedoStack.push({ kind: 'batch', strokes: cleared.slice() })
      if (localRedoStack.length > maxRedoStrokes) localRedoStack.shift()
      return true
    },
    clearAllLocal(knownPeerIds) {
      if (peerStrokes.size === 0) return false
      clearAllInternal(knownPeerIds)
      return true
    },
    applyRemoteOp(peerId, op, knownPeerIds) {
      if (op.kind === 'chunk') {
        return appendChunk(peerId, op.stroke, op.segments)
      }
      if (op.kind === 'undo') {
        recordTombstone(peerId, op.id)
        const strokes = peerStrokes.get(peerId)
        if (!strokes) return { kind: 'noop' }
        const idx = strokes.findIndex((s) => s.id === op.id)
        if (idx === -1) return { kind: 'noop' }
        strokes.splice(idx, 1)
        if (strokes.length === 0) peerStrokes.delete(peerId)
        return { kind: 'redraw', strokes: getOrderedStrokes() }
      }
      if (op.kind === 'clearMine') {
        snapshotSuperseded.add(peerId)
        tombstones.delete(peerId)
        if (!peerStrokes.delete(peerId)) return { kind: 'noop' }
        return { kind: 'redraw', strokes: getOrderedStrokes() }
      }
      if (op.kind === 'clearAll') {
        clearAllInternal(knownPeerIds)
        return { kind: 'redraw', strokes: [], clearedAll: true }
      }
      return { kind: 'noop' }
    },
    applyRemoteSnapshot(peerId, incoming) {
      if (!incoming) return { kind: 'noop' }
      if (snapshotSuperseded.has(peerId)) return { kind: 'noop' }
      const deadIds = tombstones.get(peerId)
      const existing = peerStrokes.get(peerId) ?? []
      const byId = new Map()
      for (const s of incoming) {
        if (deadIds?.has(s.id) || s.segments.length === 0) continue
        advanceLamport(s.order)
        byId.set(s.id, { ...s, peerId, segments: s.segments.slice() })
      }
      // Preserve live strokes and mid-stroke tail segments that arrived while the snapshot was in flight.
      for (const live of existing) {
        const snap = byId.get(live.id)
        if (!snap) {
          byId.set(live.id, live)
        } else {
          const a = snap.segments[0]
          const b = live.segments[0]
          const sameStart =
            a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]
          if (sameStart) {
            if (live.segments.length >= snap.segments.length) byId.set(live.id, live)
          } else {
            byId.set(live.id, { ...snap, segments: [...snap.segments, ...live.segments] })
          }
        }
      }
      const merged = [...byId.values()].sort((a, b) => a.order - b.order || a.id - b.id)
      if (merged.length === 0) {
        peerStrokes.delete(peerId)
      } else {
        enforcePeerCaps(merged)
        peerStrokes.set(peerId, merged)
        enforceGlobalPeerCap(localPeerId)
      }
      return { kind: 'redraw', strokes: getOrderedStrokes() }
    },
    exportSnapshot(selfId) {
      const mine = selfId ? peerStrokes.get(selfId) : undefined
      return mine && mine.length > 0 ? mine : null
    },
    getOrderedStrokes,
    getCounts(selfId) {
      const mine = selfId ? peerStrokes.get(selfId) : undefined
      let hasAny = false
      for (const strokes of peerStrokes.values()) {
        if (strokes.length > 0) {
          hasAny = true
          break
        }
      }
      return {
        hasMine: Boolean(mine && mine.length > 0),
        hasAny,
        hasRedo: localRedoStack.length > 0
      }
    },
    markPeerActive(peerId) {
      activePeers.add(peerId)
      snapshotSuperseded.delete(peerId)
    },
    markPeerInactive(peerId) {
      activePeers.delete(peerId)
      tombstones.delete(peerId)
      snapshotSuperseded.delete(peerId)
    },
    reset() {
      nextStrokeId = 1
      lamportOrder = 0
      lastRendered = null
      localPeerId = null
      localRedoStack.length = 0
      peerStrokes.clear()
      activePeers.clear()
      tombstones.clear()
      snapshotSuperseded.clear()
    }
  }
}
