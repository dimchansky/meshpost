// Canvas tool and view state shared by the toolbar, zoom pill and stage.
import { computed, signal } from '@preact/signals'
import { presetColors, type WidthIndex } from '../lib/canvas/codec'
import { defaultView, type View } from '../lib/canvas/view'
import { safeLocal, storageKeys } from '../lib/storage'

export type ToolKind = 'pen' | 'eraser' | 'hand'

export const tool = signal<ToolKind>('pen')
export const color = signal<string>(presetColors[0]![1])
export const width = signal<WidthIndex>(1)
export const view = signal<View>(defaultView)
export const inkCounts = signal({ hasMine: false, hasAny: false, hasUndo: false, hasRedo: false })

/** Eraser mode: 'area' erases the ink under it; 'strokes' removes my whole strokes it touches. */
export type EraserMode = 'area' | 'strokes'
export const eraserMode = signal<EraserMode>(
  safeLocal.get(storageKeys.eraser) === 'strokes' ? 'strokes' : 'area'
)

export function setEraserMode(mode: EraserMode): void {
  eraserMode.value = mode
  tool.value = 'eraser'
  if (mode === 'strokes') safeLocal.set(storageKeys.eraser, mode)
  else safeLocal.remove(storageKeys.eraser)
}

export const zoomPercent = computed(() => Math.round(view.value.zoom * 100))

/** Presence-facing tool name (hand counts as brush: it never changes ink). */
export const presenceTool = computed(() => (tool.value === 'eraser' ? 'eraser' : 'brush'))
