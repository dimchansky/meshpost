// Bottom call dock, phone-call style: mic (tap = start / mute / unmute, chevron = device menu
// with "Turn off microphone"), speaker (deafen), people, leave (two-step when it would drop
// something). Voice notices show as a toast above the dock; a pill unlocks blocked audio.
import { useSignal, useSignalEffect } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { inkCounts } from '../state/canvas'
import { peopleOpen } from '../state/people'
import { leave } from '../state/join'
import { peers } from '../state/room'
import {
  chooseDevice,
  hasMic,
  micStatus,
  pressMic,
  selectableDevices,
  setDeafened,
  switchingDevice,
  turnMicOff,
  unlockAudio,
  voiceSnapshot
} from '../state/voice'
import { micLabel } from '../lib/callText'
import { notice } from '../state/notices'
import { chatOpen, hasMessages, setChatOpen, unread } from '../state/chat'
import { badgeText } from '../lib/chatModel'
import { Icon } from './icons'
import { isTyping } from '../canvas/stage'

/** Close callback: `returnFocus` puts keyboard focus back on the chevron. */
type CloseMenu = (returnFocus: boolean) => void

function MicMenu({ onClose }: { onClose: CloseMenu }) {
  const menuRef = useRef<HTMLDivElement>(null)
  const items = () => [
    ...(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])
  ]
  // Keyboard model of a menu: focus the checked item on open, arrows/Home/End move,
  // Escape closes back to the chevron, Tab closes and continues from the chevron.
  useEffect(() => {
    const all = items()
    ;(all.find((el) => el.getAttribute('aria-checked') === 'true') ?? all[0])?.focus()
  }, [])
  const onKeyDown = (e: KeyboardEvent) => {
    const all = items()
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
    if (next >= 0) {
      e.preventDefault()
      all[next]?.focus()
    }
  }
  const snap = voiceSnapshot.value
  const current = snap.deviceId
  const devices = selectableDevices.value
  const busy = switchingDevice.value || snap.micStatus === 'requesting'
  const pick = (id: string | null) => {
    onClose(true)
    void chooseDevice(id)
  }
  const isCurrent = (id: string | null) =>
    id === null ? !current || !devices.some((d) => d.deviceId === current) : current === id
  return (
    <div
      class="dock-menu glass"
      role="menu"
      aria-label="Microphone"
      data-testid="mic-menu"
      id="mic-menu"
      ref={menuRef}
      onKeyDown={onKeyDown}
    >
      <div class="dock-menu-title">Microphone</div>
      {[{ deviceId: null as string | null, label: 'System default' }, ...devices].map((d, i) => (
        <button
          key={d.deviceId ?? ''}
          type="button"
          role="menuitemradio"
          tabIndex={-1}
          aria-checked={isCurrent(d.deviceId)}
          aria-disabled={busy || undefined}
          class="dock-menu-item"
          data-testid={d.deviceId === null ? 'mic-device-default' : 'mic-device'}
          onClick={() => !busy && pick(d.deviceId)}
        >
          <span class="dock-menu-check">
            {isCurrent(d.deviceId) && <Icon name="check" size={16} />}
          </span>
          <span class="dock-menu-label">{d.label || `Microphone ${i}`}</span>
        </button>
      ))}
      {hasMic.value && (
        <>
          <div class="dock-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            class="dock-menu-item danger"
            data-testid="mic-off"
            onClick={() => {
              onClose(true)
              turnMicOff()
            }}
          >
            <span class="dock-menu-check">
              <Icon name="micOff" size={16} />
            </span>
            <span class="dock-menu-label">Turn off microphone</span>
          </button>
        </>
      )}
    </div>
  )
}

function Toast() {
  const shown = useSignal<{ id: number; text: string; error: boolean } | null>(null)
  useSignalEffect(() => {
    const n = notice.value
    if (!n) return
    shown.value = n
    const t = setTimeout(() => {
      if (shown.peek()?.id === n.id) shown.value = null
    }, 4000)
    return () => clearTimeout(t)
  })
  const n = shown.value
  return (
    <div class="dock-toast-slot" role="status" aria-live="polite" data-testid="call-notice">
      {n && <div class={'dock-toast glass' + (n.error ? ' error' : '')}>{n.text}</div>}
    </div>
  )
}

export function CallDock() {
  const menuOpen = useSignal(false)
  const leaveArmed = useSignal(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const chevronRef = useRef<HTMLButtonElement>(null)
  const closeMenu: CloseMenu = (returnFocus) => {
    menuOpen.value = false
    if (returnFocus) chevronRef.current?.focus()
  }

  // An armed Leave quietly disarms if not confirmed.
  useSignalEffect(() => {
    if (!leaveArmed.value) return
    const t = setTimeout(() => (leaveArmed.value = false), 4000)
    return () => clearTimeout(t)
  })
  const status = micStatus.value
  const snap = voiceSnapshot.value
  const label = micLabel(status)
  const deafened = snap.deafened

  // Close the device menu on outside click / Escape; Escape also disarms Leave.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        menuOpen.value = false
        leaveArmed.value = false
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (menuOpen.peek()) closeMenu(true)
        leaveArmed.value = false
        return
      }
      // By character (AZERTY) or by key position (non-Latin layouts such as Russian, where M is 'ь').
      const isM = e.key.toLowerCase() === 'm' || e.code === 'KeyM'
      if (!isM || e.repeat || e.isComposing) return
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || isTyping(e)) return
      if (document.querySelector('dialog[open]')) return
      void pressMic()
    }
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  const onLeave = () => {
    const wouldLose = peers.peek().length > 0 || inkCounts.peek().hasAny || hasMessages.peek()
    if (!leaveArmed.peek() && wouldLose) {
      leaveArmed.value = true
      return
    }
    leaveArmed.value = false
    leave()
  }

  return (
    <div class="call-dock-wrap" ref={rootRef}>
      <Toast />
      {snap.autoplayBlocked && (
        <button
          type="button"
          class="audio-unlock glass"
          data-testid="audio-unlock"
          onClick={unlockAudio}
        >
          <Icon name="volume" size={16} /> Tap to enable sound
        </button>
      )}
      {menuOpen.value && <MicMenu onClose={closeMenu} />}
      <div
        class="call-dock glass"
        role="toolbar"
        aria-label="Call controls"
        data-testid="call-dock"
      >
        <div
          class={
            'dock-item mic-split mic-' +
            status +
            (snap.selfSpeaking && status === 'live' ? ' speaking' : '')
          }
        >
          <div class="mic-pair">
            <button
              type="button"
              class="call-btn mic-btn"
              data-testid="mic"
              data-state={status}
              aria-label={label.action}
              title={label.action}
              aria-disabled={status === 'requesting' || undefined}
              onClick={() => void pressMic()}
            >
              <Icon name={status === 'live' ? 'mic' : 'micOff'} size={22} />
            </button>
            <button
              type="button"
              class="mic-chevron"
              ref={chevronRef}
              aria-controls={menuOpen.value ? 'mic-menu' : undefined}
              data-testid="mic-chevron"
              aria-label="Microphone options"
              aria-haspopup="menu"
              aria-expanded={menuOpen.value}
              onClick={() => (menuOpen.value = !menuOpen.value)}
            >
              <Icon name="chevronUp" size={14} />
            </button>
          </div>
          <span class="dock-label" aria-hidden="true">
            {label.text}
          </span>
        </div>

        <div class="dock-item">
          <button
            type="button"
            class={'call-btn' + (deafened ? ' is-inverted' : '')}
            data-testid="speaker"
            aria-pressed={deafened}
            aria-label={deafened ? 'Turn sound back on' : 'Mute all incoming sound'}
            title={deafened ? 'Turn sound back on' : 'Mute all incoming sound'}
            onClick={() => setDeafened(!deafened)}
          >
            <Icon name={deafened ? 'volumeOff' : 'volume'} size={22} />
          </button>
          <span class="dock-label" aria-hidden="true">
            {deafened ? 'Sound off' : 'Sound'}
          </span>
        </div>

        <div class="dock-item">
          <button
            type="button"
            class={'call-btn' + (chatOpen.value ? ' is-on' : '')}
            data-testid="chat-toggle"
            aria-pressed={chatOpen.value}
            aria-label={unread.value ? `Chat, ${unread.value} unread` : 'Chat'}
            title="Show or hide chat"
            onClick={() => setChatOpen(!chatOpen.value)}
          >
            <Icon name="message" size={22} />
            {unread.value > 0 && (
              <span class="call-badge unread" aria-hidden="true" data-testid="chat-badge">
                {badgeText(unread.value)}
              </span>
            )}
          </button>
          <span class="dock-label" aria-hidden="true">
            Chat
          </span>
        </div>

        <div class="dock-item">
          <button
            type="button"
            class={'call-btn' + (peopleOpen.value ? ' is-on' : '')}
            data-testid="people-toggle"
            aria-pressed={peopleOpen.value}
            aria-label={`People (${peers.value.length + 1})`}
            title="Show or hide participants"
            onClick={() => (peopleOpen.value = !peopleOpen.value)}
          >
            <Icon name="users" size={22} />
            <span class="call-badge" aria-hidden="true">
              {peers.value.length + 1}
            </span>
          </button>
          <span class="dock-label" aria-hidden="true">
            People
          </span>
        </div>

        <div class="dock-item">
          <button
            type="button"
            class={'call-btn leave' + (leaveArmed.value ? ' armed' : '')}
            data-testid="leave"
            aria-label={leaveArmed.value ? 'Confirm leave' : 'Leave room'}
            title={leaveArmed.value ? 'Tap again to leave' : 'Leave room'}
            onClick={onLeave}
          >
            <Icon name="phoneOff" size={22} />
          </button>
          <span class="dock-label" aria-hidden="true" data-testid="leave-label">
            {leaveArmed.value ? 'Tap to leave' : 'Leave'}
          </span>
        </div>
      </div>
      <span class="sr-only" aria-live="assertive">
        {leaveArmed.value ? 'Press Leave again to disconnect, or Escape to stay.' : ''}
      </span>
    </div>
  )
}
