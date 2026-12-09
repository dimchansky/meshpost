// Room-scoped canvas session: the engine exists from join to leave, independent of whether the
// stage is mounted, so draw ops and snapshots that arrive early are never dropped.
import { effect, signal } from '@preact/signals'
import type { Point } from '../lib/canvas/codec'
import { createCanvasEngine, type CanvasEngine } from '../lib/canvas/engine'
import type { RenderPlan } from '../lib/canvas/model'
import { color, inkCounts, tool } from './canvas'
import { addRoomHooks, onRoomStart, session } from './room'

export interface StageTarget {
  render(plan: RenderPlan): void
  remoteCursor(peerId: string, point: Point | null): void
  remoteRipple(peerId: string, point: Point): void
  removePeer(peerId: string): void
  refreshPeerStyles(): void
}

export const canvasEngine = signal<CanvasEngine | null>(null)
let target: StageTarget | null = null

/** The mounted stage receives render plans and remote pointer events; returns an unbind. */
export function bindStage(t: StageTarget): () => void {
  target = t
  return () => {
    if (target === t) target = null
  }
}

const ignore = () => {}

onRoomStart((signalAbort) => {
  const engine = createCanvasEngine({
    selfId: () => session.peek()?.id ?? null,
    peerIds: () => session.peek()?.peers ?? [],
    maxDrawPayloadBytes: () => session.peek()?.maxDrawPayloadBytes ?? 1024,
    sendDraw: (op) => session.peek()?.sendDraw(op),
    render(plan) {
      // Only publish when a flag flips, so the toolbar doesn't re-render on every point.
      const next = engine.counts()
      const prev = inkCounts.peek()
      if (
        next.hasAny !== prev.hasAny ||
        next.hasMine !== prev.hasMine ||
        next.hasUndo !== prev.hasUndo ||
        next.hasRedo !== prev.hasRedo
      ) {
        inkCounts.value = next
      }
      target?.render(plan)
    }
  })
  canvasEngine.value = engine
  inkCounts.value = engine.counts()

  addRoomHooks(
    {
      onPeerJoin(peerId) {
        engine.peerJoined(peerId)
        const snap = engine.snapshot()
        if (snap) void session.peek()?.sendSnapshot(snap, peerId).catch(ignore)
      },
      onPeerLeave(peerId) {
        engine.peerLeft(peerId)
        target?.removePeer(peerId)
      },
      onDraw: (from, op) => engine.receiveDraw(from, op),
      onSnapshot: (from, bytes) => engine.receiveSnapshot(from, bytes),
      onCursorChange: (from, point) => target?.remoteCursor(from, point ?? null),
      onRipple: (from, point) => target?.remoteRipple(from, point),
      onPresenceChange: () => target?.refreshPeerStyles()
    },
    signalAbort
  )

  // Mirror my tool and colour into presence for other people's tiles and cursors.
  const stop = effect(() => {
    const t = tool.value === 'eraser' ? 'eraser' : 'brush'
    const c = color.value
    const mesh = session.value
    const mine = mesh?.presence.getSelf()
    if (mesh && mine && (mine.tool !== t || mine.color !== c)) {
      try {
        mesh.presence.set({ ...mine, tool: t, color: c })
      } catch {
        // room already closed
      }
    }
  })

  signalAbort.addEventListener(
    'abort',
    () => {
      stop()
      engine.cancel()
      if (canvasEngine.peek() === engine) canvasEngine.value = null
      inkCounts.value = { hasMine: false, hasAny: false, hasUndo: false, hasRedo: false }
    },
    { once: true }
  )
})
