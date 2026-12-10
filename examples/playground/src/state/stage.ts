// The stage: participants shown large over the canvas. Two layouts: a grid of everyone, or one
// person in focus with the others in a filmstrip. Opened by tapping a tile (focus on that
// person) or from the People menu (grid); closed with Escape, × or the People menu.
import { signal } from '@preact/signals'
import { addRoomHooks, onRoomStart } from './room'

export type StageView =
  | { readonly layout: 'grid' }
  | { readonly layout: 'focus'; readonly peerId: string }

export const stage = signal<StageView | null>(null)

/** What had keyboard focus when the stage opened (focus returns there when it closes). */
let opener: HTMLElement | null = null

/** Read and forget the element to refocus when the stage closes. */
export function takeOpener(): HTMLElement | null {
  const el = opener
  opener = null
  return el
}

/**
 * Remember where to return when the stage closes: `from` (the pressed tile; Safari does not
 * focus a clicked button), else whatever has focus.
 */
function remember(from?: HTMLElement): void {
  if (stage.peek() !== null) return
  const active = from ?? document.activeElement
  opener = active instanceof HTMLElement && active !== document.body ? active : null
}

export function focusOn(peerId: string, from?: HTMLElement): void {
  remember(from)
  stage.value = { layout: 'focus', peerId }
}

export function showGrid(): void {
  remember()
  stage.value = { layout: 'grid' }
}

export function closeStage(): void {
  stage.value = null
}

onRoomStart((signal) => {
  addRoomHooks(
    {
      onPeerLeave(peerId) {
        const view = stage.peek()
        // The person in focus left: everyone else stays on the stage.
        if (view?.layout === 'focus' && view.peerId === peerId) showGrid()
      }
    },
    signal
  )
  signal.addEventListener(
    'abort',
    () => {
      closeStage()
      opener = null
    },
    { once: true }
  )
})
