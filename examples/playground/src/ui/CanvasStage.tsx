import type { ComponentChildren } from 'preact'
// Mounts the imperative canvas stage for the current room and wires it to the mesh.
import { effect } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { createStage, isTyping, type Stage } from '../canvas/stage'
import { colorForKey } from '../lib/colors'
import { sanitizeName } from '../lib/format'
import { color, eraserMode, setEraserMode, tool, view, width } from '../state/canvas'
import { bindStage, canvasEngine } from '../state/canvasRoom'
import { activeConfig, presenceByPeer, session } from '../state/room'
import { theme } from '../state/theme'
import { spotlightPeer } from '../state/camera'
import { CanvasToolbar } from './CanvasToolbar'
import { ZoomPill } from './ZoomPill'

/** Live stage for tests and the room screen (one room at a time). */
export let activeStage: Stage | null = null

/**
 * A peer's colour; `on` picks the palette for what it is drawn on: the paper (follows the
 * theme), dark glass (light tones), or an avatar fill under white text (deep tones).
 */
export function peerColor(peerId: string, on: 'canvas' | 'glass' | 'avatar' = 'canvas'): string {
  const mesh = session.peek()
  const key = (mesh && (peerId === mesh.id ? mesh.userId : mesh.peerUserId(peerId))) || peerId
  if (on === 'avatar') return colorForKey(key, 'light')
  return colorForKey(key, on === 'glass' || theme.peek() === 'dark' ? 'dark' : 'light')
}

export function peerLabel(peerId: string): string {
  const name = sanitizeName(presenceByPeer.peek().get(peerId)?.name ?? '')
  return name || peerId.slice(0, 8)
}

export function CanvasStage({ topLeft }: { topLeft: ComponentChildren }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<Stage | null>(null)
  const engine = canvasEngine.value

  useEffect(() => {
    const host = hostRef.current
    if (!host || !engine) return
    const stage = createStage(host, {
      engine,
      getTool: () => ({
        kind: tool.peek(),
        hex: color.peek(),
        width: width.peek(),
        wholeStrokes: eraserMode.peek() === 'strokes'
      }),
      onView: (v) => (view.value = v),
      sendCursor: (p) => {
        try {
          session.peek()?.cursors.set(p)
        } catch {
          // room closed mid-gesture
        }
      },
      sendRipple: (p) => session.peek()?.sendRipple(p),
      peerLabel,
      peerColor
    })
    stageRef.current = stage
    activeStage = stage
    const unbind = bindStage(stage)
    const unwatchTheme = effect(() => stage.setDarkPaper(theme.value === 'dark'))
    for (const [peerId, p] of session.peek()?.cursors.getAll() ?? []) stage.remoteCursor(peerId, p)

    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.defaultPrevented || document.querySelector('dialog[open]')) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.code === 'KeyZ') {
        e.preventDefault()
        if (e.shiftKey) engine.redo()
        else engine.undo()
      } else if (mod && e.code === 'KeyY') {
        e.preventDefault()
        engine.redo()
      } else if (mod || e.altKey) {
        return
      } else if (spotlightPeer.peek() !== null)
        return // the canvas is behind the spotlight
      else if (e.code === 'KeyB') tool.value = 'pen'
      else if (e.code === 'KeyE') {
        // E picks the eraser; E again switches its mode (part of the ink ↔ whole strokes).
        if (tool.peek() === 'eraser')
          setEraserMode(eraserMode.peek() === 'strokes' ? 'area' : 'strokes')
        else tool.value = 'eraser'
      } else if (e.code === 'KeyH') tool.value = 'hand'
      else if (e.key === '+' || e.key === '=') stage.zoomIn()
      else if (e.key === '-' || e.key === '_') stage.zoomOut()
      else if (e.key === '0') stage.resetZoom()
      else if (e.key === '!' && e.shiftKey) stage.fit()
    }
    window.addEventListener('keydown', onKey)

    return () => {
      window.removeEventListener('keydown', onKey)
      unwatchTheme()
      unbind()
      stage.dispose()
      stageRef.current = null
      if (activeStage === stage) activeStage = null
    }
  }, [engine])

  const withStage = (fn: (s: Stage) => void) => () => {
    if (stageRef.current) fn(stageRef.current)
  }
  const engineAction = (name: 'undo' | 'redo' | 'clearMine' | 'clearAll') =>
    withStage((s) => s.engine[name]())

  return (
    <>
      <div
        class={'stage tool-' + tool.value}
        ref={hostRef}
        data-testid="stage"
        aria-label="Shared canvas"
        role="application"
      />
      <div class="topbar">
        {topLeft}
        <CanvasToolbar
          actions={{
            undo: engineAction('undo'),
            redo: engineAction('redo'),
            clearMine: engineAction('clearMine'),
            clearAll: engineAction('clearAll'),
            savePng: withStage((s) => void savePng(s))
          }}
        />
      </div>
      <ZoomPill
        actions={{
          zoomIn: withStage((s) => s.zoomIn()),
          zoomOut: withStage((s) => s.zoomOut()),
          resetZoom: withStage((s) => s.resetZoom()),
          fit: withStage((s) => s.fit())
        }}
      />
    </>
  )
}

async function savePng(stage: Stage): Promise<void> {
  const blob = await stage.exportPng()
  if (!blob) return
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const room = activeConfig.peek()?.room ?? 'canvas'
  a.download = `${room}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
