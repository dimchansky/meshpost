import { useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { securityBadge } from '../lib/joinForm'
import { inviteLink } from '../state/join'
import {
  activeConfig,
  session,
  statusText,
  statusTone,
  transportSummary,
  turnActive
} from '../state/room'
import { copyText } from '../lib/clipboard'
import { showNotice } from '../state/notices'
import { CallDock } from './CallDock'
import { CanvasStage } from './CanvasStage'
import { ChatSheet } from './ChatSheet'
import { CopyButton } from './CopyButton'
import { Icon } from './icons'
import { ManualPanel } from './ManualPanel'
import { People } from './People'
import { ShortcutsDialog } from './Shortcuts'
import { Stage } from './Stage'
import { StatsPanel } from './StatsPanel'
import { setStatsShown, statsShown } from '../state/stats'
import { ThemeSwitch } from './ThemeToggle'

const securityDetail: Record<string, string> = {
  'Open room': 'No password: anyone who knows the room name can join and read along.',
  'E2E encrypted':
    'Signaling and the peer handshake are end-to-end encrypted and mutually authenticated.',
  'E2E · Private':
    'End-to-end encrypted, and the room topic is hidden from relays (private topic).',
  'Offline mode': 'No relay: peers connect by exchanging text codes.'
}

/** What anyone holding the invite link gets, beyond the room name. */
function linkSecrets(c: { pass: string; turnKey: string }): string | null {
  if (c.pass && c.turnKey) return 'the room password and your TURN access key'
  if (c.pass) return 'the room password'
  if (c.turnKey) return 'your TURN access key'
  return null
}

function RoomInfo() {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('button, [tabindex]')?.focus()
  }, [])
  const config = activeConfig.value
  const mesh = session.value
  const link = inviteLink.value
  const transport = transportSummary.value
  const canShare = typeof navigator.share === 'function'
  if (!config || !mesh) return null
  const badge = securityBadge(config)
  const secrets = linkSecrets(config)
  return (
    <div
      ref={ref}
      class="room-info glass"
      role="dialog"
      aria-label="Room details"
      data-testid="room-info"
    >
      {link && (
        <div class="room-info-invite">
          <CopyButton
            class="btn-primary"
            testid="room-copy-invite"
            text={() => link}
            failText="Copy failed"
            title={secrets ? `The link includes ${secrets}` : 'Invite link for this room'}
          >
            <Icon name="link" size={16} /> Copy invite link
          </CopyButton>
          {canShare && (
            <button
              type="button"
              class="btn-secondary"
              data-testid="room-share"
              onClick={() => {
                navigator
                  .share({ title: 'Meshpost room: ' + config.room, url: link })
                  .catch(async (error: unknown) => {
                    if (error instanceof DOMException && error.name === 'AbortError') return
                    const ok = await copyText(link)
                    showNotice(
                      ok ? 'Sharing failed; invite link copied instead.' : 'Sharing failed.',
                      !ok
                    )
                  })
              }}
            >
              Share
            </button>
          )}
          {secrets && (
            <p class="muted small" data-testid="room-invite-warning">
              Anyone with this link can join: it carries {secrets}.
            </p>
          )}
        </div>
      )}
      <dl class="room-facts" data-testid="room-facts">
        <dt>Security</dt>
        <dd>
          <strong>{badge}</strong> — {securityDetail[badge]}
        </dd>
        {!config.mode && (
          <>
            <dt>Discovery</dt>
            <dd class="pre">{transport ? transport.title : 'Connecting…'}</dd>
          </>
        )}
        <dt>TURN relay</dt>
        <dd data-testid="room-turn">
          {turnActive.value ? 'On (fallback for strict networks)' : 'Off'}
        </dd>
        {mesh.userId && (
          <>
            <dt>Your verified ID</dt>
            <dd>
              <code class="selectable" data-testid="room-user-id">
                {mesh.userId}
              </code>
            </dd>
          </>
        )}
        <dt>Appearance</dt>
        <dd>
          <ThemeSwitch />
        </dd>
        <dt>Diagnostics</dt>
        <dd>
          <button
            type="button"
            class={'chip-btn' + (statsShown.value ? ' primary' : '')}
            data-testid="stats-toggle"
            aria-pressed={statsShown.value}
            title="Connection, audio and video per person"
            onClick={() => setStatsShown(!statsShown.peek())}
          >
            <Icon name="gauge" size={15} /> Connection stats
          </button>
        </dd>
        <dt>Session</dt>
        <dd>
          <code class="selectable" data-testid="room-session-id">
            {mesh.id}
          </code>
        </dd>
      </dl>
    </div>
  )
}

/** Shown cut in the middle when it doesn't fit, keeping its last characters (the unique part). */
const nameTail = 6
function RoomName({ name }: { name: string }) {
  if (name.length <= nameTail * 2) return <span class="room-name-head">{name}</span>
  return (
    <>
      <span class="room-name-head">{name.slice(0, -nameTail)}</span>
      <span class="room-name-tail">{name.slice(-nameTail)}</span>
    </>
  )
}
function RoomChip() {
  const config = activeConfig.value
  const transport = transportSummary.value
  const open = useSignal(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const close = (refocus: boolean) => {
    open.value = false
    if (refocus) toggleRef.current?.focus()
  }

  useEffect(() => {
    if (!open.value) return
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close(false)
    }
    // Escape closes the popover. Other handlers (chat) still see the key; the stage skips it
    // (prevented), so one Escape closes one layer.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Taken by the popover: the stage underneath stays open.
      e.preventDefault()
      close(true)
    }
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open.value])

  // Land keyboard and screen-reader users in the room once it opens.
  const nameRef = useRef<HTMLElement>(null)
  useEffect(() => {
    nameRef.current?.focus({ preventScroll: true })
  }, [])

  // Publish the room bar's width so the chat sheet below it can line up (at least as wide).
  const chipRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const chip = chipRef.current
    const room = chip?.closest<HTMLElement>('.room')
    if (!chip || !room || typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(([entry]) => {
      const w = entry?.borderBoxSize?.[0]?.inlineSize ?? chip.offsetWidth
      room.style.setProperty('--chip-w', `${Math.ceil(w)}px`)
    })
    ro.observe(chip)
    return () => {
      ro.disconnect()
      room.style.removeProperty('--chip-w')
    }
  }, [])

  return (
    <div
      class="room-chip-wrap"
      ref={rootRef}
      onFocusOut={(e) => {
        const next = e.relatedTarget
        if (open.value && next instanceof Node && !rootRef.current?.contains(next)) close(false)
      }}
    >
      <header class="room-chip glass" data-testid="room-chip" ref={chipRef}>
        <span class={'dot ' + statusTone.value} aria-hidden="true" />
        <div class="room-chip-text">
          <strong data-testid="room-name" tabIndex={-1} ref={nameRef} title={config?.room}>
            <RoomName name={config?.room ?? ''} />
          </strong>
          <span role="status" data-testid="room-status">
            {statusText.value}
          </span>
        </div>
        {config && (config.pass || config.mode) && (
          <span class="badge" data-testid="room-lock">
            {securityBadge(config)}
          </span>
        )}
        {turnActive.value && (
          <span class="badge" data-testid="room-turn-badge" title="TURN relay servers in use">
            TURN
          </span>
        )}
        {transport && !config?.mode && (
          <span
            class={'badge' + (transport.degraded ? ' degraded' : '')}
            title={transport.title}
            data-testid="room-transport"
          >
            {transport.text}
          </span>
        )}
        <button
          type="button"
          ref={toggleRef}
          class="round-btn"
          data-testid="room-info-toggle"
          aria-expanded={open.value}
          aria-haspopup="dialog"
          aria-label={config?.mode ? 'Room details' : 'Invite and room details'}
          title={config?.mode ? 'Room details' : 'Invite and room details'}
          onClick={() => (open.value = !open.value)}
        >
          <Icon name={config?.mode ? 'chevronDown' : 'link'} size={18} />
        </button>
      </header>
      {open.value && <RoomInfo />}
    </div>
  )
}

export function RoomScreen() {
  return (
    <div class="room" data-testid="room">
      <CanvasStage topLeft={<RoomChip />} />
      <ManualPanel />
      <People />
      <Stage />
      <StatsPanel />
      <ChatSheet />
      <CallDock />
      <ShortcutsDialog />
    </div>
  )
}
