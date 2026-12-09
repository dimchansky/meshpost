import { theme, toggleTheme } from '../state/theme'
import { Icon } from './icons'

export function ThemeToggle({ class: cls = 'icon-btn' }: { class?: string }) {
  const dark = theme.value === 'dark'
  const label = dark ? 'Switch to light theme' : 'Switch to dark theme'
  return (
    <button
      type="button"
      class={cls}
      data-testid="theme-toggle"
      aria-label={label}
      title={label}
      onClick={toggleTheme}
    >
      <Icon name={dark ? 'sun' : 'moon'} size={18} />
    </button>
  )
}
