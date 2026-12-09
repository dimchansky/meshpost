import { setTheme, theme, themeChoice, toggleTheme, type ThemeChoice } from '../state/theme'
import { Icon, type IconName } from './icons'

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

const choices: [ThemeChoice, string, IconName][] = [
  ['light', 'Light', 'sun'],
  ['dark', 'Dark', 'moon'],
  ['auto', 'Auto', 'monitor']
]

/** Labelled Light / Dark / Auto switch (Auto follows the system setting). */
export function ThemeSwitch() {
  const current = themeChoice.value
  return (
    <div class="segmented" role="group" aria-label="Appearance" data-testid="theme-switch">
      {choices.map(([value, label, icon]) => (
        <button
          key={value}
          type="button"
          aria-pressed={current === value}
          class={current === value ? 'active' : undefined}
          title={value === 'auto' ? 'Follow the system setting' : `${label} theme`}
          data-testid={`theme-${value}`}
          onClick={() => setTheme(value)}
        >
          <Icon name={icon} size={14} /> {label}
        </button>
      ))}
    </div>
  )
}
