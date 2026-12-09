// DOM-free collaboration engine for the shared canvas: local stroke capture and chunking,
// undo/redo/clear, remote ops and snapshots. The UI layer feeds it world-space points and
// paints the render plans it returns; the network layer delivers the ops it emits.

import {
  decodeSnapshot,
  encodeSnapshot,
  eraserWidths,
  maxPointsPerPeer,
  pointsPerChunk,
  strokeMode,
  type DrawOp,
  type StrokeMeta,
  type WidthIndex
} from './codec'
import { strokeTouchesPath } from './hit'
import { createCanvasDocument, type LocalChange, type RenderPlan, type Stroke } from './model'

/** Minimum distance between captured points, in screen pixels (converted by zoom). */
export const minStepPx = 1.5

export interface Tool {
  eraser: boolean
  /** With the eraser: remove my whole strokes it touches instead of erasing ink under it. */
  wholeStrokes?: boolean
  width: WidthIndex
  hex: string
}

export interface EngineHooks {
  selfId(): string | null
  peerIds(): Iterable<string>
  maxDrawPayloadBytes(): number
  sendDraw(op: DrawOp): void
  render(plan: RenderPlan): void
}

export function createCanvasEngine(hooks: EngineHooks) {
  const doc = createCanvasDocument()

  let active: StrokeMeta | null = null
  let activeCount = 0 // points captured in the active stroke
  let pending: number[] = []
  let pendingStart = 0
  let lastX = 0
  let lastY = 0
  /** Stroke-eraser gesture in progress: its radius and the strokes removed so far. */
  let erasing: { radius: number; removed: Stroke[] } | null = null

  /** Removes my brush strokes the eraser touches on its way from (ax, ay) to (bx, by). */
  function eraseAlong(selfId: string, ax: number, ay: number, bx: number, by: number): void {
    if (!erasing) return
    const r = erasing.radius
    const removed = doc.eraseLocal(
      selfId,
      (s) => s.mode === strokeMode.brush && strokeTouchesPath(s, ax, ay, bx, by, r)
    )
    if (removed.length === 0) return
    erasing.removed.push(...removed)
    hooks.render({ kind: 'redraw' })
    for (const s of removed) hooks.sendDraw({ kind: 'undo', id: s.id })
  }

  /** Render and broadcast a local undo/redo. */
  function publish(change: LocalChange | null): void {
    if (!change) return
    hooks.render(change.plan)
    for (const id of change.removed) hooks.sendDraw({ kind: 'undo', id })
    for (const s of change.restored) sendChunks(s, s.start, s.points)
  }

  function sendChunks(meta: StrokeMeta, start: number, points: readonly number[]): void {
    const per = pointsPerChunk(hooks.maxDrawPayloadBytes()) * 2
    for (let i = 0; i < points.length; i += per) {
      hooks.sendDraw({
        kind: 'chunk',
        stroke: meta,
        start: start + i / 2,
        points: points.slice(i, i + per)
      })
    }
  }

  function applyLocal(selfId: string, x: number, y: number): void {
    if (!active) return
    if (activeCount >= maxPointsPerPeer) return
    const start = activeCount
    activeCount++
    lastX = x
    lastY = y
    if (pending.length === 0) pendingStart = start
    pending.push(x, y)
    hooks.render(doc.applyLocalPoints(selfId, active, start, [x, y]))
  }

  const engine = {
    doc,

    get drawing(): boolean {
      return active !== null || erasing !== null
    },

    /** Begin a stroke at a world point; the first point alone renders as a dot. */
    begin(tool: Tool, x: number, y: number): boolean {
      const selfId = hooks.selfId()
      if (!selfId) return false
      engine.end()
      if (tool.eraser && tool.wholeStrokes) {
        erasing = { radius: eraserWidths[tool.width] / 2, removed: [] }
        lastX = x
        lastY = y
        eraseAlong(selfId, x, y, x, y)
        return true
      }
      active = doc.beginStroke({
        mode: tool.eraser ? strokeMode.eraser : strokeMode.brush,
        width: tool.width,
        hex: tool.hex
      })
      activeCount = 0
      pending = []
      applyLocal(selfId, x, y)
      return true
    },

    /** Extend the active stroke; points closer than minStepPx on screen are skipped. */
    extend(x: number, y: number, zoom: number): void {
      const selfId = hooks.selfId()
      if (erasing && selfId) {
        eraseAlong(selfId, lastX, lastY, x, y)
        lastX = x
        lastY = y
        return
      }
      if (!active || !selfId) return
      const step = minStepPx / zoom
      if (Math.hypot(x - lastX, y - lastY) < step) return
      applyLocal(selfId, x, y)
    },

    /** Send captured points (call once per animation frame while drawing). */
    flush(): void {
      if (!active || pending.length === 0) return
      const points = pending
      pending = []
      sendChunks(active, pendingStart, points)
    },

    end(): void {
      if (erasing) {
        doc.recordErase(erasing.removed) // one gesture = one undo step
        erasing = null
        hooks.render({ kind: 'noop' }) // undo/redo availability changed
      }
      if (!active) return
      engine.flush()
      active = null
    },

    /** Drop the active stroke locally without sending more (used on remote clear-all). */
    cancel(): void {
      active = null
      erasing = null
      pending = []
    },

    undo(): void {
      const selfId = hooks.selfId()
      if (!selfId) return
      engine.end()
      publish(doc.undoLocal(selfId))
    },

    redo(): void {
      const selfId = hooks.selfId()
      if (!selfId) return
      engine.end()
      publish(doc.redoLocal(selfId))
    },

    clearMine(): void {
      const selfId = hooks.selfId()
      if (!selfId) return
      engine.end()
      const plan = doc.clearMineLocal(selfId)
      if (!plan) return
      hooks.render(plan)
      hooks.sendDraw({ kind: 'clearMine' })
    },

    clearAll(): void {
      engine.end()
      const plan = doc.clearAllLocal(hooks.peerIds())
      if (!plan) return
      hooks.render(plan)
      hooks.sendDraw({ kind: 'clearAll' })
    },

    receiveDraw(peerId: string, op: DrawOp): void {
      if (op.kind === 'clearAll') engine.cancel()
      hooks.render(doc.applyRemoteOp(peerId, op, hooks.peerIds()))
    },

    receiveSnapshot(peerId: string, bytes: Uint8Array): void {
      const strokes = decodeSnapshot(bytes)
      if (!strokes) return
      hooks.render(doc.applyRemoteSnapshot(peerId, strokes))
    },

    /** Encoded snapshot of own strokes for a late joiner, or null when there is none. */
    snapshot(): Uint8Array | null {
      const selfId = hooks.selfId()
      if (!selfId) return null
      const mine = doc.exportSnapshot(selfId)
      return mine.length ? encodeSnapshot(mine) : null
    },

    peerJoined(peerId: string): void {
      doc.markPeerActive(peerId)
    },

    peerLeft(peerId: string): void {
      doc.markPeerInactive(peerId)
    },

    strokes(): Stroke[] {
      return doc.orderedStrokes()
    },

    counts() {
      return doc.counts(hooks.selfId())
    },

    reset(): void {
      engine.cancel()
      doc.reset()
      hooks.render({ kind: 'redraw' })
    }
  }
  return engine
}

export type CanvasEngine = ReturnType<typeof createCanvasEngine>
