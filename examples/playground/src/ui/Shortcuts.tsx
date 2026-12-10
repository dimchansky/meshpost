// Keyboard shortcuts reference: a modal dialog opened from the canvas menu or with "?".
import { signal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { isTyping } from '../canvas/stage'
import { Icon } from './icons'

export const shortcutsOpen = signal(false)

/** Where focus goes back to on close (the opener may have unmounted, e.g. a menu item). */
let returnTo: HTMLElement | null = null

export function openShortcuts(from?: HTMLElement | null): void {
  returnTo = from ?? (document.activeElement as HTMLElement | null)
  shortcutsOpen.value = true
}

const mod =
  typeof navigator !== 'undefined' && /Mac|iP(hone|ad)/.test(navigator.platform) ? '⌘' : 'Ctrl'
const groups: [string, [string[], string][]][] = [
  [
    'Drawing',
    [
      [['B'], 'Brush'],
      [['E'], 'Eraser (again: erase part of the ink ↔ whole strokes)'],
      [['H'], 'Hand (pan)'],
      [['Space'], 'Hold to pan'],
      [[mod, 'Z'], 'Undo'],
      [[mod, 'Shift', 'Z'], 'Redo'],
      [[mod, 'Y'], 'Redo']
    ]
  ],
  [
    'View',
    [
      [['+'], 'Zoom in'],
      [['−'], 'Zoom out'],
      [['0'], 'Reset zoom to 100%'],
      [['Shift', '1'], 'Fit drawing'],
      [[mod, 'Scroll'], 'Zoom at pointer']
    ]
  ],
  [
    'Call',
    [
      [['M'], 'Microphone on / mute / unmute'],
      [['V'], 'Camera on / off'],
      [['G'], 'Everyone full screen / back to the canvas'],
      [['Esc'], 'Close menus and the full-screen view, cancel Leave'],
      [['?'], 'This list']
    ]
  ]
]

export function ShortcutsDialog() {
  const ref = useRef<HTMLDialogElement>(null)
  const open = shortcutsOpen.value
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal()
    else if (!open && d.open) d.close()
  }, [open])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey || isTyping(e)) return
      if (document.querySelector('dialog[open]')) return
      e.preventDefault()
      openShortcuts()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <dialog
      ref={ref}
      class="shortcuts glass"
      aria-labelledby="shortcuts-title"
      data-testid="shortcuts"
      onClose={() => {
        shortcutsOpen.value = false
        const el = returnTo
        returnTo = null
        if (el?.isConnected) el.focus()
      }}
      onClick={(e) => {
        // The dialog box has no padding of its own, so only the backdrop hits the dialog itself.
        if (e.target === e.currentTarget) shortcutsOpen.value = false
      }}
    >
      <div class="shortcuts-body">
        <div class="shortcuts-head">
          <h2 id="shortcuts-title">Keyboard shortcuts</h2>
          <button
            type="button"
            class="round-btn"
            aria-label="Close"
            data-testid="shortcuts-close"
            onClick={() => (shortcutsOpen.value = false)}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
        {groups.map(([title, rows]) => (
          <section key={title}>
            <h3>{title}</h3>
            <dl>
              {rows.map(([keys, what]) => (
                <div key={what} class="shortcut-row">
                  <dt>
                    {keys.map((k) => (
                      <kbd key={k}>{k}</kbd>
                    ))}
                  </dt>
                  <dd>{what}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </dialog>
  )
}
