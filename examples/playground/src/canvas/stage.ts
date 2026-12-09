// Imperative controller for the infinite canvas stage: DPR-aware raster, pointer and wheel
// gestures, render scheduling, remote cursors and ripples. Preact mounts it once per room.

import type { Point } from '../lib/canvas/codec'
import type { CanvasEngine } from '../lib/canvas/engine'
import type { RenderPlan } from '../lib/canvas/model'
import {
  effectiveWidth,
  exportFrame,
  inkBounds,
  paintAll,
  paintStroke,
  setViewTransform,
  visibleBounds
} from '../lib/canvas/render'
import {
  clampZoom,
  defaultView,
  fitBounds,
  panBy,
  screenToWorld,
  worldToScreen,
  zoomAt,
  type View
} from '../lib/canvas/view'
import { brushWidths, eraserWidths } from '../lib/canvas/codec'
import type { ToolKind } from '../state/canvas'
import { inkOnPaper } from '../lib/colors'

const gridStep = 24
const cursorMinIntervalMs = 20
const rippleMinIntervalMs = 100
const maxRipples = 24
const zoomStep = 1.25
/** A touch must travel this far (CSS px) before it commits to drawing. */
const touchSlopPx = 4

export interface StageHooks {
  engine: CanvasEngine
  getTool(): { kind: ToolKind; hex: string; width: 0 | 1 | 2; wholeStrokes: boolean }
  onView(view: View): void
  sendCursor(point: Point): void
  sendRipple(point: Point): void
  peerLabel(peerId: string): string
  peerColor(peerId: string): string
}

interface Gesture {
  /** 'pending': a touch that may still become a pinch; ink starts once it moves or lifts. */
  kind: 'pending' | 'draw' | 'pan' | 'pinch'
  pointerId: number
  lastX: number
  lastY: number
}

export function createStage(root: HTMLElement, hooks: StageHooks) {
  /** Dark paper shows hard-to-see ink lighter; strokes keep their stored colour. */
  let darkPaper = false
  const show = (hex: string) => inkOnPaper(hex, darkPaper)
  const canvas = document.createElement('canvas')
  canvas.className = 'ink'
  canvas.setAttribute('aria-hidden', 'true')
  const overlay = document.createElement('div')
  overlay.className = 'stage-overlay'
  const ring = document.createElement('span')
  ring.className = 'brush-ring'
  ring.dataset['testid'] = 'brush-ring'
  ring.hidden = true
  overlay.append(ring)
  root.append(canvas, overlay)
  const ctx = canvas.getContext('2d')

  let view: View = defaultView
  let cssW = 0
  let cssH = 0
  let dpr = 1
  let frame = 0
  let fullRepaint = true
  const appends: Array<{ plan: Extract<RenderPlan, { kind: 'append' }> }> = []
  const pointers = new Map<number, { x: number; y: number; touch: boolean }>()
  let gesture: Gesture | null = null
  let pinchStart: { dist: number; midX: number; midY: number; view: View } | null = null
  let spaceHeld = false

  const cursors = new Map<string, { el: HTMLElement; x: number; y: number }>()
  const lastRipple = new Map<string, number>()
  let activeRipples = 0
  const rippleTimers = new Set<ReturnType<typeof setTimeout>>()
  let pendingCursor: Point | null = null
  let cursorTimer: ReturnType<typeof setTimeout> | undefined
  let lastCursorAt = 0

  function local(e: { clientX: number; clientY: number }): [number, number] {
    const r = root.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top]
  }

  function schedule(): void {
    if (frame) return
    frame = requestAnimationFrame(paint)
  }

  function paint(): void {
    frame = 0
    if (gesture?.kind === 'draw') hooks.engine.flush()
    if (!ctx || !cssW || !cssH) return
    if (fullRepaint) {
      fullRepaint = false
      appends.length = 0
      paintAll(
        ctx,
        hooks.engine.strokes(),
        view,
        dpr,
        visibleBounds(view, cssW, cssH),
        {
          w: canvas.width,
          h: canvas.height
        },
        show
      )
    } else if (appends.length) {
      ctx.save()
      setViewTransform(ctx, view, dpr)
      for (const { plan } of appends) paintStroke(ctx, plan.stroke, view.zoom, dpr, plan.from, show)
      ctx.restore()
      appends.length = 0
    }
  }

  function render(plan: RenderPlan): void {
    if (plan.kind === 'noop') return
    if (plan.kind === 'append' && !fullRepaint) appends.push({ plan })
    else fullRepaint = true
    schedule()
  }

  function applyViewStyles(): void {
    const step = gridStep * view.zoom
    root.dataset['view'] = `${view.x},${view.y},${view.zoom}`
    root.style.setProperty('--grid-size', `${step}px`)
    root.style.setProperty('--grid-x', `${-view.x * view.zoom}px`)
    root.style.setProperty('--grid-y', `${-view.y * view.zoom}px`)
  }

  function setView(next: View): void {
    const zoom = clampZoom(next.zoom)
    if (next.x === view.x && next.y === view.y && zoom === view.zoom) return
    view = { x: next.x, y: next.y, zoom }
    applyViewStyles()
    for (const [id, c] of cursors) placeCursor(id, c)
    ring.hidden = true
    fullRepaint = true
    schedule()
    hooks.onView(view)
  }

  function resize(): void {
    const r = root.getBoundingClientRect()
    dpr = Math.min(window.devicePixelRatio || 1, 3)
    cssW = r.width
    cssH = r.height
    canvas.width = Math.max(1, Math.round(cssW * dpr))
    canvas.height = Math.max(1, Math.round(cssH * dpr))
    // Use the exact raster/CSS ratio so the view transform matches the rounded bitmap.
    if (cssW > 0) dpr = canvas.width / cssW
    watchDpr()
    canvas.style.width = `${cssW}px`
    canvas.style.height = `${cssH}px`
    fullRepaint = true
    schedule()
  }

  // A devicePixelRatio change without a resize (window moved to another monitor).
  let dprQuery: MediaQueryList | null = null
  function onDprChange(): void {
    resize()
  }
  function watchDpr(): void {
    dprQuery?.removeEventListener('change', onDprChange)
    dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`) ?? null
    dprQuery?.addEventListener('change', onDprChange)
  }

  // ---- cursors, ring, ripples ------------------------------------------------

  function placeCursor(_id: string, c: { el: HTMLElement; x: number; y: number }): void {
    const [sx, sy] = worldToScreen(view, c.x, c.y)
    const off = sx < -8 || sy < -8 || sx > cssW + 8 || sy > cssH + 8
    c.el.classList.toggle('offscreen', off)
    const cx = Math.max(12, Math.min(cssW - 12, sx))
    const cy = Math.max(12, Math.min(cssH - 12, sy))
    c.el.style.transform = `translate(${off ? cx : sx}px, ${off ? cy : sy}px)`
  }

  function updateRing(e: { clientX: number; clientY: number }): void {
    const t = hooks.getTool()
    if (t.kind === 'hand') {
      ring.hidden = true
      return
    }
    const [sx, sy] = local(e)
    const w = (t.kind === 'eraser' ? eraserWidths : brushWidths)[t.width] * view.zoom
    const d = Math.max(4, w)
    ring.hidden = false
    ring.classList.toggle('eraser', t.kind === 'eraser')
    ring.classList.toggle('whole', t.kind === 'eraser' && t.wholeStrokes)
    ring.style.width = ring.style.height = `${d}px`
    ring.style.transform = `translate(${sx - d / 2}px, ${sy - d / 2}px)`
    ring.style.setProperty('--ring-color', t.kind === 'eraser' ? 'var(--ink-3)' : show(t.hex))
  }

  function ripple(wx: number, wy: number, colorValue: string): void {
    if (activeRipples >= maxRipples) return
    const [sx, sy] = worldToScreen(view, wx, wy)
    if (sx < 0 || sy < 0 || sx > cssW || sy > cssH) return
    const el = document.createElement('span')
    el.className = 'ripple'
    el.style.setProperty('--ripple-color', colorValue)
    // The `translate` property, not `transform`: the animation's `scale` would scale the offset too.
    el.style.translate = `${sx}px ${sy}px`
    overlay.append(el)
    activeRipples++
    const timer = setTimeout(() => {
      rippleTimers.delete(timer)
      el.remove()
      activeRipples--
    }, 650)
    rippleTimers.add(timer)
  }

  function flushCursor(): void {
    cursorTimer = undefined
    if (!pendingCursor) return
    const now = performance.now()
    const wait = cursorMinIntervalMs - (now - lastCursorAt)
    if (wait > 0) {
      cursorTimer = setTimeout(flushCursor, Math.ceil(wait))
      return
    }
    lastCursorAt = now
    hooks.sendCursor(pendingCursor)
    pendingCursor = null
  }

  function queueCursor(wx: number, wy: number, immediate = false): void {
    pendingCursor = { x: wx, y: wy }
    if (immediate) {
      clearTimeout(cursorTimer)
      cursorTimer = undefined
      lastCursorAt = 0
      flushCursor()
    } else cursorTimer ??= setTimeout(flushCursor, 0)
  }

  // ---- gestures ----------------------------------------------------------------

  function twoPointers(): [{ x: number; y: number }, { x: number; y: number }] {
    const [p, q] = [...pointers.values()]
    return [p ?? { x: 0, y: 0 }, q ?? { x: 0, y: 0 }]
  }

  function wantsPan(e: PointerEvent): boolean {
    return hooks.getTool().kind === 'hand' || spaceHeld || e.button === 1
  }

  function endDraw(): void {
    if (gesture?.kind === 'draw') {
      hooks.engine.end()
      root.classList.remove('is-drawing')
    }
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return
    // Interacting with the canvas moves focus off any toolbar control, so Space pans
    // instead of re-activating the last clicked button.
    const focused = document.activeElement
    if (focused instanceof HTMLElement && focused !== document.body && !root.contains(focused)) {
      focused.blur()
    }
    const [sx, sy] = local(e)
    pointers.set(e.pointerId, { x: sx, y: sy, touch: e.pointerType === 'touch' })
    try {
      root.setPointerCapture(e.pointerId)
    } catch {
      // synthetic events may not support capture
    }
    // Pinch needs exactly two fingers; a palm touching down while drawing with a pen is ignored.
    if (pointers.size > 2) return
    if (pointers.size === 2 && [...pointers.values()].every((p) => p.touch)) {
      // Second finger: a pending touch becomes a pinch without ink; a real stroke just ends.
      if (gesture?.kind === 'draw') hooks.engine.end()
      root.classList.remove('is-drawing', 'is-panning')
      const [p, q] = twoPointers()
      pinchStart = {
        dist: Math.hypot(p.x - q.x, p.y - q.y) || 1,
        midX: (p.x + q.x) / 2,
        midY: (p.y + q.y) / 2,
        view
      }
      gesture = { kind: 'pinch', pointerId: e.pointerId, lastX: sx, lastY: sy }
      return
    }
    if (gesture) return
    e.preventDefault()
    if (wantsPan(e)) {
      gesture = { kind: 'pan', pointerId: e.pointerId, lastX: sx, lastY: sy }
      root.classList.add('is-panning')
      return
    }
    if (e.pointerType === 'touch') {
      gesture = { kind: 'pending', pointerId: e.pointerId, lastX: sx, lastY: sy }
      return
    }
    startDraw(e.pointerId, sx, sy)
  }

  function startDraw(pointerId: number, sx: number, sy: number): boolean {
    const t = hooks.getTool()
    const [wx, wy] = screenToWorld(view, sx, sy)
    const tool = {
      eraser: t.kind === 'eraser',
      wholeStrokes: t.wholeStrokes,
      width: t.width,
      hex: t.hex
    }
    if (!hooks.engine.begin(tool, wx, wy)) {
      gesture = null
      return false
    }
    gesture = { kind: 'draw', pointerId, lastX: sx, lastY: sy }
    root.classList.add('is-drawing')
    ripple(wx, wy, t.kind === 'eraser' ? 'var(--ink-3)' : show(t.hex))
    hooks.sendRipple({ x: wx, y: wy })
    queueCursor(wx, wy, true)
    return true
  }

  function onPointerMove(e: PointerEvent): void {
    const [sx, sy] = local(e)
    const known = pointers.get(e.pointerId)
    if (known) {
      known.x = sx
      known.y = sy
    }
    if (e.pointerType !== 'touch') updateRing(e)
    const [wx, wy] = screenToWorld(view, sx, sy)
    if (e.isPrimary) queueCursor(wx, wy)
    if (!gesture) return
    if (gesture.kind === 'pinch' && pinchStart && pointers.size === 2) {
      const [p, q] = twoPointers()
      const dist = Math.hypot(p.x - q.x, p.y - q.y) || 1
      const midX = (p.x + q.x) / 2
      const midY = (p.y + q.y) / 2
      const zoomed = zoomAt(
        pinchStart.view,
        pinchStart.midX,
        pinchStart.midY,
        dist / pinchStart.dist
      )
      setView(panBy(zoomed, midX - pinchStart.midX, midY - pinchStart.midY))
      return
    }
    if (e.pointerId !== gesture.pointerId) return
    if (gesture.kind === 'pending') {
      if (Math.hypot(sx - gesture.lastX, sy - gesture.lastY) < touchSlopPx) return
      if (!startDraw(e.pointerId, gesture.lastX, gesture.lastY)) return
    }
    if (gesture.kind === 'pan') {
      setView(panBy(view, sx - gesture.lastX, sy - gesture.lastY))
    } else if (gesture.kind === 'draw') {
      if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
        finish(e)
        return
      }
      for (const ev of e.getCoalescedEvents?.() ?? [e]) {
        const [cx, cy] = local(ev)
        const [px, py] = screenToWorld(view, cx, cy)
        hooks.engine.extend(px, py, view.zoom)
      }
    }
    gesture.lastX = sx
    gesture.lastY = sy
  }

  function finish(e: PointerEvent): void {
    pointers.delete(e.pointerId)
    if (!gesture) return
    if (gesture.kind === 'pinch') {
      if (pointers.size < 2) {
        gesture = null
        pinchStart = null
      }
      return
    }
    if (e.pointerId !== gesture.pointerId) return
    // A touch that never moved is a tap: leave a dot.
    if (gesture.kind === 'pending' && e.type === 'pointerup')
      startDraw(e.pointerId, gesture.lastX, gesture.lastY)
    endDraw()
    root.classList.remove('is-panning')
    gesture = null
  }

  function onWheel(e: WheelEvent): void {
    e.preventDefault()
    const [sx, sy] = local(e)
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cssH : 1
    if (e.ctrlKey || e.metaKey) {
      setView(zoomAt(view, sx, sy, Math.exp((-e.deltaY * unit) / 300)))
    } else {
      const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX
      const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY
      setView(panBy(view, -dx * unit, -dy * unit))
    }
  }

  function onLeave(): void {
    if (!gesture) ring.hidden = true
  }

  function onKey(e: KeyboardEvent): void {
    if (e.code !== 'Space') return
    if (e.type === 'keyup') {
      spaceHeld = false
      root.classList.remove('space-pan')
      return
    }
    // Space activates focused buttons/links: arm panning only when focus is on the page itself.
    const t = e.target
    const onCanvas =
      t === document.body ||
      t === document.documentElement ||
      (t instanceof Node && root.contains(t))
    if (!onCanvas || isTyping(e) || document.querySelector('dialog[open]')) return
    spaceHeld = true
    root.classList.add('space-pan')
    e.preventDefault()
  }

  function onBlur(): void {
    endDraw()
    gesture = null
    pointers.clear()
    spaceHeld = false
    root.classList.remove('space-pan', 'is-panning')
  }

  const resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(root)
  root.addEventListener('pointerdown', onPointerDown)
  root.addEventListener('pointermove', onPointerMove)
  root.addEventListener('pointerup', finish)
  root.addEventListener('pointercancel', finish)
  root.addEventListener('lostpointercapture', finish)
  root.addEventListener('pointerleave', onLeave)
  root.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('keydown', onKey)
  window.addEventListener('keyup', onKey)
  window.addEventListener('blur', onBlur)
  resize()
  applyViewStyles()
  hooks.onView(view)

  return {
    engine: hooks.engine,
    render,

    get view(): View {
      return view
    },

    zoomBy(factor: number): void {
      setView(zoomAt(view, cssW / 2, cssH / 2, factor))
    },
    zoomIn(): void {
      this.zoomBy(zoomStep)
    },
    zoomOut(): void {
      this.zoomBy(1 / zoomStep)
    },
    resetZoom(): void {
      const [cx, cy] = screenToWorld(view, cssW / 2, cssH / 2)
      setView({ x: cx - cssW / 2, y: cy - cssH / 2, zoom: 1 })
    },
    fit(): void {
      const b = inkBounds(hooks.engine.strokes())
      setView(b ? fitBounds(b, cssW, cssH) : defaultView)
    },
    setView,

    remoteCursor(peerId: string, p: Point | null): void {
      let c = cursors.get(peerId)
      if (!p) {
        c?.el.remove()
        cursors.delete(peerId)
        return
      }
      if (!c) {
        const el = document.createElement('span')
        el.className = 'remote-cursor'
        el.dataset['testid'] = 'remote-cursor'
        el.dataset['peer'] = peerId
        const label = document.createElement('span')
        label.className = 'remote-cursor-label'
        el.append(label)
        overlay.append(el)
        c = { el, x: p.x, y: p.y }
        cursors.set(peerId, c)
      }
      c.x = p.x
      c.y = p.y
      c.el.style.setProperty('--peer-color', hooks.peerColor(peerId))
      const label = c.el.firstElementChild as HTMLElement
      label.textContent = hooks.peerLabel(peerId)
      placeCursor(peerId, c)
    },

    remoteRipple(peerId: string, p: Point): void {
      const now = performance.now()
      if (now - (lastRipple.get(peerId) ?? -Infinity) < rippleMinIntervalMs) return
      lastRipple.set(peerId, now)
      ripple(p.x, p.y, hooks.peerColor(peerId))
    },

    removePeer(peerId: string): void {
      cursors.get(peerId)?.el.remove()
      cursors.delete(peerId)
      lastRipple.delete(peerId)
    },

    refreshPeerStyles(): void {
      for (const [id, c] of cursors) {
        c.el.style.setProperty('--peer-color', hooks.peerColor(id))
        ;(c.el.firstElementChild as HTMLElement).textContent = hooks.peerLabel(id)
      }
    },

    /** Paper colour follows the app theme; repaint with the matching ink colours. */
    setDarkPaper(dark: boolean): void {
      if (dark === darkPaper) return
      darkPaper = dark
      for (const [id, c] of cursors) c.el.style.setProperty('--peer-color', hooks.peerColor(id))
      ring.hidden = true // recoloured on the next pointer move
      fullRepaint = true
      schedule()
    },

    /** PNG of all ink on white (stored colours), scaled to fit; null when the canvas is empty. */
    async exportPng(): Promise<Blob | null> {
      const strokes = hooks.engine.strokes()
      const b = inkBounds(strokes)
      if (!b) return null
      const f = exportFrame(b)
      const ink = document.createElement('canvas')
      ink.width = f.w
      ink.height = f.h
      const ictx = ink.getContext('2d')
      if (!ictx) return null
      ictx.save()
      setViewTransform(ictx, f.view, 1)
      for (const s of strokes) paintStroke(ictx, s, f.view.zoom, 1)
      ictx.restore()
      const out = document.createElement('canvas')
      out.width = f.w
      out.height = f.h
      const octx = out.getContext('2d')
      if (!octx) return null
      octx.fillStyle = '#ffffff'
      octx.fillRect(0, 0, f.w, f.h)
      octx.drawImage(ink, 0, 0)
      return new Promise((resolve) => out.toBlob(resolve, 'image/png'))
    },

    /** Test hook: device-pixel rendered width for a stroke at the current zoom. */
    renderedWidth(s: { mode: 0 | 1; width: 0 | 1 | 2 }): number {
      return effectiveWidth(s, view.zoom, dpr) * view.zoom * dpr
    },

    dispose(): void {
      cancelAnimationFrame(frame)
      clearTimeout(cursorTimer)
      for (const t of rippleTimers) clearTimeout(t)
      rippleTimers.clear()
      dprQuery?.removeEventListener('change', onDprChange)
      resizeObserver.disconnect()
      root.removeEventListener('pointerdown', onPointerDown)
      root.removeEventListener('pointermove', onPointerMove)
      root.removeEventListener('pointerup', finish)
      root.removeEventListener('pointercancel', finish)
      root.removeEventListener('lostpointercapture', finish)
      root.removeEventListener('pointerleave', onLeave)
      root.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKey)
      window.removeEventListener('blur', onBlur)
      canvas.remove()
      overlay.remove()
    }
  }
}

export function isTyping(e: Event): boolean {
  const t = e.target
  return (
    t instanceof HTMLElement &&
    (t.isContentEditable ||
      t.tagName === 'INPUT' ||
      t.tagName === 'TEXTAREA' ||
      t.tagName === 'SELECT')
  )
}

export type Stage = ReturnType<typeof createStage>
