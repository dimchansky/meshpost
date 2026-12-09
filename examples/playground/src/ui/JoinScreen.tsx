// Join screen: name, room, password (show/hide, new), Advanced (device identity, private topic,
// public relays, signaling WebSocket, TURN broker), and an invite banner for guests.
import { useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { advancedConfigured, privateTopicAllowed, securityBadge } from '../lib/joinForm'
import type { JoinFormState } from '../lib/joinForm'
import { generatePassword } from '../lib/session'
import {
  blocked,
  cancelJoin,
  form,
  identityId,
  invite,
  resetIdentity,
  returnFocus,
  secure,
  setManual,
  setRememberTurn,
  submitJoin,
  updateForm
} from '../state/join'
import { joinError, phase } from '../state/room'
import { Icon } from './icons'
import { ThemeToggle } from './ThemeToggle'

/** Hosts of servers an invite asks the guest to contact (beyond the built-in public relays). */
function customServers(c: Pick<JoinFormState, 'relay' | 'wsUrl' | 'turnUrl' | 'manual'>): string[] {
  if (c.manual) return []
  const host = (raw: string) => {
    try {
      return new URL(raw).host
    } catch {
      return raw
    }
  }
  const out: string[] = []
  if (c.relay) out.push('relay ' + host(c.relay))
  if (c.wsUrl) out.push('WebSocket ' + host(c.wsUrl))
  if (c.turnUrl) out.push('TURN ' + host(c.turnUrl))
  return out
}

function IdentityRow() {
  const armed = useSignal(false)
  const busy = useSignal(false)
  const status = useSignal('')
  const resetRef = useRef<HTMLButtonElement>(null)
  const id = identityId.value
  if (!secure) return null
  const disarm = (message: string) => {
    armed.value = false
    status.value = message
    resetRef.current?.focus()
  }
  return (
    <div
      class="identity-row"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && armed.value) {
          e.preventDefault()
          disarm('Identity reset cancelled.')
        }
      }}
    >
      <span class="identity-label">
        Device identity{' '}
        <code data-testid="identity-id" title={id ? `Verified device ID: ${id}` : undefined}>
          {id ? `✓ ID ${id.slice(0, 8)}` : '…'}
        </code>
      </span>
      <span class="identity-actions">
        {armed.value && (
          <button
            type="button"
            class="link-btn"
            data-testid="identity-cancel"
            onClick={() => disarm('Identity reset cancelled.')}
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          ref={resetRef}
          class={'link-btn danger' + (armed.value ? ' armed' : '')}
          data-testid="identity-reset"
          aria-disabled={busy.value || undefined}
          title="Replace your saved device identity with a new key"
          onClick={() => {
            if (busy.value) return
            if (!armed.value) {
              armed.value = true
              status.value =
                'Replacing your device ID cannot be undone. Peers will see a new verified ID. Select Confirm reset again or Cancel.'
              return
            }
            disarm('Resetting your device ID…')
            busy.value = true
            void resetIdentity()
              .then(() => (status.value = 'Device identity updated.'))
              .catch(() => (status.value = 'Could not reset the device identity.'))
              .finally(() => (busy.value = false))
          }}
        >
          {armed.value ? 'Confirm reset' : 'Reset ID'}
        </button>
      </span>
      <span class="sr-only" role="status">
        {status.value}
      </span>
    </div>
  )
}

export function JoinScreen() {
  const f = form.value
  const showPass = useSignal(false)
  const editInvite = useSignal(false)
  const joining = phase.value === 'joining'
  const guest = invite.value
  const nameRef = useRef<HTMLInputElement>(null)
  const submitRef = useRef<HTMLButtonElement>(null)
  const ptAllowed = privateTopicAllowed(f, secure)
  const configured = advancedConfigured(f, secure)

  useEffect(() => {
    if (guest) nameRef.current?.focus()
  }, [])
  // After leaving a room or cancelling a join, continue from the Join button.
  useEffect(() => {
    if (!returnFocus.value) return
    returnFocus.value = false
    submitRef.current?.focus()
  }, [returnFocus.value])

  const editing = Boolean(guest) && editInvite.value
  // While editing an invite, describe what the form will actually join.
  const badge = editing
    ? securityBadge({
        pass: f.pass,
        privateTopic: ptAllowed && f.privateTopic,
        ...(f.manual ? { mode: 'manual' as const } : {})
      })
    : guest && securityBadge(guest)
  // From the form, so edits (or offline mode) are reflected in the warning.
  const servers = guest ? customServers(f) : []

  const onSubmit = (e: Event) => {
    e.preventDefault()
    void submitJoin()
  }

  return (
    <main class="join">
      <form
        class="join-card"
        noValidate
        onSubmit={onSubmit}
        data-testid="join-form"
        aria-busy={joining}
      >
        <div class="join-head">
          <h1 class="join-title">Meshpost</h1>
          <ThemeToggle class="field-btn" />
        </div>
        <p class="join-lead">Talk, draw and share files directly between browsers.</p>

        {guest && (
          <div class="invite-banner" data-testid="invite-banner">
            <span>
              You’re invited to{' '}
              <strong>
                <bdi>{guest.room}</bdi>
              </strong>
            </span>
            <span class="badge" data-testid="invite-badge">
              {badge}
            </span>
            <button
              type="button"
              class="link-btn"
              data-testid="invite-edit"
              aria-expanded={editInvite.value}
              aria-controls="room-settings"
              onClick={() => (editInvite.value = !editInvite.value)}
            >
              {editInvite.value ? 'Hide room settings' : 'Edit room settings'}
            </button>
            {servers.length > 0 && (
              <p class="invite-servers" data-testid="invite-servers">
                This invite connects through its own servers: {servers.join(', ')}. Join only if you
                trust whoever sent it.
              </p>
            )}
          </div>
        )}

        <label class="field">
          <span>
            Your name <span class="muted">(optional)</span>
          </span>
          <input
            ref={nameRef}
            data-testid="join-name"
            value={f.name}
            maxLength={24}
            placeholder="e.g. Alice"
            autoComplete="nickname"
            onInput={(e) => updateForm({ name: e.currentTarget.value })}
          />
        </label>

        <div id="room-settings" hidden={Boolean(guest) && !editInvite.value} class="room-settings">
          <label class="field">
            <span>Room</span>
            <input
              data-testid="join-room"
              value={f.room}
              required
              maxLength={64}
              pattern="[A-Za-z0-9_\-]{1,64}"
              title="Use 1 to 64 letters, digits, hyphens, or underscores"
              spellcheck={false}
              onInput={(e) => updateForm({ room: e.currentTarget.value })}
            />
          </label>

          <div class="field">
            <label for="join-password">
              Password <span class="muted">(optional)</span>
            </label>
            <div class="input-row">
              <input
                id="join-password"
                data-testid="join-password"
                type={(showPass.value ? 'text' : 'password') as 'text'}
                value={f.pass}
                maxLength={64}
                placeholder="No password"
                spellcheck={false}
                autoComplete="off"
                disabled={!secure}
                aria-describedby="password-help"
                onInput={(e) => updateForm({ pass: e.currentTarget.value })}
              />
              <button
                type="button"
                class="field-btn"
                data-testid="join-password-toggle"
                aria-pressed={showPass.value}
                aria-label={showPass.value ? 'Hide password' : 'Show password'}
                disabled={!secure}
                onClick={() => (showPass.value = !showPass.value)}
              >
                <Icon name={showPass.value ? 'eyeOff' : 'eye'} size={18} />
              </button>
              <button
                type="button"
                class="field-btn text"
                data-testid="join-password-new"
                title="Generate a strong password"
                disabled={!secure}
                onClick={() => updateForm({ pass: generatePassword() })}
              >
                New
              </button>
            </div>
            <p id="password-help" class="field-hint">
              {!secure
                ? 'Password-protected rooms require HTTPS or localhost (Web Crypto API).'
                : f.manual
                  ? 'Optional shared password for AES-256-GCM encrypted offline cards.'
                  : 'Auto-generated 128-bit secret for end-to-end encryption and mutual peer authentication. Clear it for an open room.'}
            </p>
          </div>

          {!f.manual && (
            <details class="advanced" data-testid="join-advanced">
              <summary>
                Advanced <span class="muted">(privacy, TURN &amp; WebSocket)</span>
                {configured && <span class="badge subtle">configured</span>}
              </summary>
              <div class="advanced-body">
                <IdentityRow />
                <label class="check">
                  <input
                    type="checkbox"
                    data-testid="join-private-topic"
                    checked={ptAllowed && f.privateTopic}
                    disabled={!ptAllowed}
                    onChange={(e) => updateForm({ privateTopic: e.currentTarget.checked })}
                  />
                  <span>
                    Hide room activity on relays (private topic)
                    {!ptAllowed && <span class="muted"> — requires a room password</span>}
                  </span>
                </label>
                <label class="field">
                  <span>Public relays</span>
                  <select
                    data-testid="join-transport"
                    value={f.publicTransport}
                    onChange={(e) =>
                      updateForm({
                        publicTransport: e.currentTarget.value as typeof f.publicTransport
                      })
                    }
                  >
                    <option value="auto">Auto (WS + MQTT + Nostr, port 443)</option>
                    <option value="nostr">Nostr relays only (port 443)</option>
                    <option value="mqtt">MQTT brokers only</option>
                  </select>
                </label>
                <label class="field">
                  <span>Signaling WebSocket URL</span>
                  <input
                    data-testid="join-ws"
                    value={f.wsUrl}
                    inputMode="url"
                    maxLength={256}
                    spellcheck={false}
                    autoComplete="off"
                    placeholder="wss://your-relay.example/ws"
                    onInput={(e) => updateForm({ wsUrl: e.currentTarget.value })}
                  />
                </label>
                <p id="turn-hint" class="field-hint">
                  TURN broker: an HTTPS endpoint (<code>POST</code> →{' '}
                  <code>{'{ iceServers }'}</code>), not a raw <code>turn:</code> URL.
                </p>
                <label class="field">
                  <span>TURN broker URL</span>
                  <input
                    data-testid="join-turn-url"
                    value={f.turnUrl}
                    inputMode="url"
                    maxLength={256}
                    spellcheck={false}
                    autoComplete="off"
                    aria-describedby="turn-hint"
                    placeholder="https://your-turn.workers.dev"
                    onInput={(e) => updateForm({ turnUrl: e.currentTarget.value })}
                  />
                </label>
                <label class="field">
                  <span>Access key</span>
                  <input
                    data-testid="join-turn-key"
                    type="password"
                    value={f.turnKey}
                    maxLength={128}
                    spellcheck={false}
                    autoComplete="off"
                    placeholder="Shared secret key"
                    onInput={(e) => updateForm({ turnKey: e.currentTarget.value })}
                  />
                </label>
                <label class="check">
                  <input
                    type="checkbox"
                    data-testid="join-remember-turn"
                    checked={f.rememberTurn}
                    onChange={(e) => setRememberTurn(e.currentTarget.checked)}
                  />
                  <span>Remember TURN settings on this device</span>
                </label>
                {f.relay && (
                  <p class="field-hint" title={f.relay}>
                    Custom relay from the invite: <code>{f.relay}</code>
                  </p>
                )}
              </div>
            </details>
          )}
        </div>

        {joinError.value && (
          <p class="join-error" role="alert" data-testid="join-error">
            {joinError.value}
          </p>
        )}
        <div class="join-actions">
          <button
            class="btn-primary"
            type="submit"
            ref={submitRef}
            data-testid="join-submit"
            aria-disabled={joining || Boolean(blocked.value) || undefined}
          >
            {joining ? 'Joining…' : guest && f.room.trim() ? `Join ${f.room.trim()}` : 'Join room'}
          </button>
          {joining && (
            <button type="button" class="btn-ghost" data-testid="join-cancel" onClick={cancelJoin}>
              Cancel
            </button>
          )}
        </div>
        {(!guest || editInvite.value) && (
          <p class="mode-switch">
            <button
              type="button"
              class="link-btn"
              data-testid="join-mode"
              aria-pressed={f.manual}
              onClick={() => setManual(!f.manual)}
            >
              {f.manual ? 'Back to automatic discovery' : 'Offline mode (connect with text codes)'}
            </button>
          </p>
        )}
      </form>
    </main>
  )
}
