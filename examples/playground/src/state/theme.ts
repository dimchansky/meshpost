// Light/dark appearance for the app chrome (join screen, surfaces). The drawing paper stays light
// in both themes so ink keeps the colours everyone picked. Saved per device; follows the system
// until the user chooses.
import { signal } from '@preact/signals'
import { safeLocal, storageKeys } from '../lib/storage'

export type Theme = 'light' | 'dark'

function initial(): Theme {
  const saved = safeLocal.get(storageKeys.theme)
  if (saved === 'light' || saved === 'dark') return saved
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

export const theme = signal<Theme>('light')

function apply(next: Theme): void {
  theme.value = next
  document.documentElement.dataset['theme'] = next
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', next === 'dark' ? '#1c1c21' : '#f7f7f8')
}

export function initTheme(): void {
  apply(initial())
  // Follow system changes until the user picks a theme here.
  if (typeof matchMedia !== 'function') return
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', (e) => {
    const saved = safeLocal.get(storageKeys.theme)
    if (saved !== 'light' && saved !== 'dark') apply(e.matches ? 'dark' : 'light')
  })
}

export function toggleTheme(): void {
  const next: Theme = theme.peek() === 'dark' ? 'light' : 'dark'
  apply(next)
  safeLocal.set(storageKeys.theme, next)
}
