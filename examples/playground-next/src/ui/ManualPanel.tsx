// Offline mode: connect without any relay by exchanging text codes. Step 1 share your contact
// code, step 2 paste a friend's code or reply, step 3 send the reply back to that friend.
import { useSignal } from '@preact/signals'
import { useRef } from 'preact/hooks'
import {
  applyCode,
  contact,
  contactForCopy,
  isManual,
  manualError,
  manualHint,
  manualOpen,
  peerOption,
  refreshContact,
  replies,
  replyTarget,
  replyText
} from '../state/manual'
import { peers } from '../state/room'
import { CopyButton } from './CopyButton'
import { Icon } from './icons'

export function ManualPanel() {
  const incoming = useSignal('')
  const busy = useSignal(false)
  const incomingRef = useRef<HTMLTextAreaElement>(null)
  if (!isManual.value) return null
  const connected = peers.value.length
  const replyIds = [...replies.value.keys()]
  const open = manualOpen.value

  const selectAll = (id: string) => {
    const el = document.getElementById(id)
    if (el instanceof HTMLTextAreaElement) el.select()
  }

  return (
    <section class="manual glass" data-testid="manual" aria-labelledby="manual-title">
      <button
        type="button"
        class="manual-head"
        aria-expanded={open}
        aria-controls="manual-body"
        data-testid="manual-toggle"
        onClick={() => (manualOpen.value = !open)}
      >
        <h2 id="manual-title">Connect with text codes</h2>
        <span class="muted" data-testid="manual-state">
          {connected > 0 ? (open ? `${connected} connected` : 'Add another person') : ''}
        </span>
        <Icon name={open ? 'chevronUp' : 'chevronDown'} size={18} />
      </button>
      <div id="manual-body" class="manual-body" hidden={!open}>
        <p class="muted small">
          No relay server: swap codes with each person (usually one or two round trips). In
          protected rooms codes are encrypted and expire after 15 minutes; Refresh makes a new one.
        </p>
        <div class="manual-step">
          <label for="manual-contact">1. Share your contact code</label>
          <textarea
            id="manual-contact"
            data-testid="manual-contact"
            readOnly
            value={contact.value}
            placeholder="Preparing your code…"
            spellcheck={false}
          />
          <div class="manual-actions">
            <button
              type="button"
              class="btn-ghost"
              data-testid="manual-refresh"
              title="Make a fresh contact code"
              onClick={() => {
                manualError.value = ''
                refreshContact(true).catch((e: unknown) => {
                  manualError.value = e instanceof Error ? e.message : 'Could not refresh the code.'
                })
              }}
            >
              Refresh
            </button>
            <CopyButton
              testid="manual-copy-contact"
              text={contactForCopy}
              onFail={() => selectAll('manual-contact')}
            >
              Copy code
            </CopyButton>
          </div>
        </div>
        <form
          class="manual-step"
          onSubmit={async (e) => {
            e.preventDefault()
            if (busy.value || !incoming.value.trim()) return
            busy.value = true
            const ok = await applyCode(incoming.value)
            busy.value = false
            if (ok) incoming.value = ''
            else incomingRef.current?.focus()
          }}
        >
          <label for="manual-incoming">2. Paste a friend’s code or reply</label>
          <textarea
            id="manual-incoming"
            ref={incomingRef}
            data-testid="manual-incoming"
            value={incoming.value}
            required
            spellcheck={false}
            aria-invalid={manualError.value ? true : undefined}
            aria-describedby="manual-error"
            onInput={(e) => {
              incoming.value = e.currentTarget.value
              manualError.value = ''
            }}
          />
          <p id="manual-error" class="manual-error" role="alert" data-testid="manual-error">
            {manualError.value}
          </p>
          <div class="manual-actions">
            <button
              class="btn-primary"
              data-testid="manual-apply"
              aria-disabled={busy.value || undefined}
            >
              Apply code
            </button>
          </div>
        </form>
        <p class="manual-hint" role="status" data-testid="manual-hint">
          {manualHint.value}
        </p>
        {replyIds.length > 0 && (
          <div class="manual-step" data-testid="manual-reply-step">
            <label for="manual-reply">3. Send the reply back</label>
            {replyIds.length > 1 && (
              <select
                aria-label="Reply for"
                data-testid="manual-recipient"
                value={replyTarget.value ?? ''}
                onChange={(e) => (replyTarget.value = e.currentTarget.value)}
              >
                {replyIds.map((id) => (
                  <option key={id} value={id}>
                    {peerOption(id)}
                  </option>
                ))}
              </select>
            )}
            <textarea
              id="manual-reply"
              data-testid="manual-reply"
              readOnly
              value={replyText.value}
              spellcheck={false}
            />
            <div class="manual-actions">
              <CopyButton
                testid="manual-copy-reply"
                text={() => replyText.peek()}
                disabled={!replyText.value}
                onFail={() => selectAll('manual-reply')}
              >
                Copy reply
              </CopyButton>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
