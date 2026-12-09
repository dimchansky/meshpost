// Keyboard model shared by every menu (mic devices, eraser mode, message actions): focus the
// checked item (or the first) on open; arrows, Home and End move; Escape closes back to the
// opener; Tab closes and continues from it.
import { useEffect, useRef } from 'preact/hooks'

/** Close callback: `returnFocus` puts keyboard focus back on the button that opened the menu. */
export type CloseMenu = (returnFocus: boolean) => void

export function useMenuKeys(onClose: CloseMenu) {
  const ref = useRef<HTMLDivElement>(null)
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])]
  useEffect(() => {
    const all = items().filter((el) => !el.hasAttribute('disabled'))
    const first = all.find((el) => el.getAttribute('aria-checked') === 'true') ?? all[0]
    // With every item disabled the menu itself takes focus, so Escape still reaches it.
    ;(first ?? ref.current)?.focus()
  }, [])
  const onKeyDown = (e: KeyboardEvent) => {
    const all = items().filter((el) => !el.hasAttribute('disabled'))
    const at = all.indexOf(document.activeElement as HTMLElement)
    let next = -1
    if (e.key === 'ArrowDown') next = (at + 1) % all.length
    else if (e.key === 'ArrowUp') next = (at - 1 + all.length) % all.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = all.length - 1
    else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose(true)
      return
    } else if (e.key === 'Tab') {
      onClose(true)
      return
    }
    if (all.length === 0) next = -1
    if (next >= 0) {
      e.preventDefault()
      all[next]?.focus()
    }
  }
  return { ref, onKeyDown }
}
