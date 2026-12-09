// Light/dark appearance for the whole app, the drawing paper included (on dark paper Ink and
// Graphite are shown lighter; strokes keep the colours everyone picked). Saved per device;
// follows the system until the user chooses.
import { signal } from '@preact/signals'
import { safeLocal, storageKeys } from '../lib/storage'

export type Theme = 'light' | 'dark'
/** What the person chose: a fixed theme, or follow the system ('auto'). */
export type ThemeChoice = Theme | 'auto'

function initial(): Theme {
  const saved = safeLocal.get(storageKeys.theme)
  if (saved === 'light' || saved === 'dark') return saved
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

export const theme = signal<Theme>('light')
export const themeChoice = signal<ThemeChoice>('auto')

const systemTheme = (): Theme =>
  typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'

function apply(next: Theme): void {
  theme.value = next
  document.documentElement.dataset['theme'] = next
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', next === 'dark' ? '#1c1c21' : '#f7f7f8')
}

export function initTheme(): void {
  const saved = safeLocal.get(storageKeys.theme)
  themeChoice.value = saved === 'light' || saved === 'dark' ? saved : 'auto'
  apply(initial())
  // Follow system changes until the user picks a theme here.
  if (typeof matchMedia !== 'function') return
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', (e) => {
    const saved = safeLocal.get(storageKeys.theme)
    if (saved !== 'light' && saved !== 'dark') apply(e.matches ? 'dark' : 'light')
  })
}

export function toggleTheme(): void {
  setTheme(theme.peek() === 'dark' ? 'light' : 'dark')
}

export function setTheme(choice: ThemeChoice): void {
  themeChoice.value = choice
  if (choice === 'auto') {
    safeLocal.remove(storageKeys.theme)
    apply(systemTheme())
  } else {
    safeLocal.set(storageKeys.theme, choice)
    apply(choice)
  }
}
