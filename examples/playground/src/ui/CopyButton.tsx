// Button that copies text (resolved lazily) and briefly confirms. The label keeps its width so
// the layout doesn't jump; the confirmation is also announced to screen readers.
import { useSignal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { copyText } from '../lib/clipboard'

export function CopyButton(props: {
  text: () => string | Promise<string>
  children: ComponentChildren
  class?: string
  testid?: string
  disabled?: boolean
  title?: string
  /** Shown when copying is refused (e.g. permissions); default asks for Ctrl+C. */
  failText?: string
  onFail?: () => void
}) {
  const feedback = useSignal<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <>
      <button
        type="button"
        class={(props.class ?? 'btn-secondary') + (feedback.value ? ' is-copied' : '')}
        data-testid={props.testid}
        disabled={props.disabled}
        title={props.title}
        onClick={async () => {
          let ok = false
          try {
            const text = await props.text()
            ok = Boolean(text) && (await copyText(text))
          } catch {
            ok = false
          }
          if (!ok) props.onFail?.()
          feedback.value = ok ? 'Copied!' : (props.failText ?? 'Press Ctrl+C to copy')
          clearTimeout(timer.current)
          timer.current = setTimeout(() => (feedback.value = null), 2000)
        }}
      >
        <span class="copy-label" aria-hidden={feedback.value ? true : undefined}>
          {props.children}
        </span>
        {feedback.value && (
          <span class="copy-feedback" aria-hidden="true">
            {feedback.value}
          </span>
        )}
      </button>
      {/* outside the button (its children are presentational) and always mounted, so screen
        readers announce the text change */}
      <span class="sr-only" role="status">
        {feedback.value ?? ''}
      </span>
    </>
  )
}
