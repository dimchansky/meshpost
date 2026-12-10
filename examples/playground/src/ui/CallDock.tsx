// Bottom call dock, phone-call style: mic (tap = start / mute / unmute, chevron = device menu
// with "Turn off microphone"), camera, speaker (deafen), chat, people (a menu: tiles beside the
// canvas, everyone on the stage, or hidden), leave (two-step when it would drop something).
// Voice notices show as a toast above the dock; a pill unlocks blocked audio.
import { useSignal, useSignalEffect } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { inkCounts } from '../state/canvas'
import { peopleOpen } from '../state/people'
import { closeStage, showGrid, stage } from '../state/stage'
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
import { cameraLabel, micLabel } from '../lib/callText'
import {
  cameraDevices,
  cameraSnapshot,
  canFlip,
  chooseCamera,
  flipCamera,
  pressCamera,
  setCameraQuality
} from '../state/camera'
import { cameraQualities } from '../lib/session'
import type { CameraQuality } from '@dimchansky/meshpost/camera'
import { notice } from '../state/notices'
import { chatOpen, hasMessages, setChatOpen, unread } from '../state/chat'
import { badgeText } from '../lib/chatModel'
import { Icon } from './icons'
import { isTyping } from '../canvas/stage'
import { useMenuKeys, type CloseMenu } from './useMenuKeys'

function MicMenu({ onClose }: { onClose: CloseMenu }) {
  const { ref: menuRef, onKeyDown } = useMenuKeys(onClose)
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

type PeopleView = 'sidebar' | 'grid' | 'hidden'

const peopleViews: ReadonlyArray<{
  view: PeopleView
  icon: 'sidebar' | 'grid' | 'eyeOff'
  label: string
}> = [
  { view: 'sidebar', icon: 'sidebar', label: 'Beside the canvas' },
  { view: 'grid', icon: 'grid', label: 'Full screen' },
  { view: 'hidden', icon: 'eyeOff', label: 'Hidden' }
]

function currentPeopleView(): PeopleView {
  if (stage.value) return 'grid'
  return peopleOpen.value ? 'sidebar' : 'hidden'
}

function PeopleMenu({ onClose }: { onClose: CloseMenu }) {
  const { ref: menuRef, onKeyDown } = useMenuKeys(onClose)
  const current = currentPeopleView()
  const pick = (view: PeopleView) => {
    onClose(view !== 'grid')
    if (view === 'grid') {
      showGrid()
      return
    }
    closeStage()
    peopleOpen.value = view === 'sidebar'
  }
  return (
    <div
      class="dock-menu glass"
      role="menu"
      aria-label="People"
      data-testid="people-menu"
      id="people-menu"
      ref={menuRef}
      onKeyDown={onKeyDown}
    >
      <div class="dock-menu-title">Show people</div>
      {peopleViews.map((p) => (
        <button
          key={p.view}
          type="button"
          role="menuitemradio"
          tabIndex={-1}
          aria-checked={current === p.view}
          class="dock-menu-item"
          data-testid={'people-view-' + p.view}
          onClick={() => pick(p.view)}
        >
          <span class="dock-menu-check">
            {current === p.view && <Icon name="check" size={16} />}
          </span>
          <span class="dock-menu-icon" aria-hidden="true">
            <Icon name={p.icon} size={16} />
          </span>
          <span class="dock-menu-label">{p.label}</span>
        </button>
      ))}
    </div>
  )
}

const qualityText: Record<CameraQuality, string> = {
  auto: 'Auto (best up to 1080p)',
  '360p': '360p',
  '720p': '720p',
  '1080p': '1080p'
}

function CameraMenu({ onClose }: { onClose: CloseMenu }) {
  const { ref: menuRef, onKeyDown } = useMenuKeys(onClose)
  const snap = cameraSnapshot.value
  const devices = cameraDevices.value
  const busy = snap.status === 'requesting' || snap.switching
  const current = snap.deviceId
  const isCurrent = (id: string | null) =>
    id === null ? !current || !devices.some((d) => d.deviceId === current) : current === id
  const run = (task: () => Promise<void>) => {
    onClose(true)
    void task()
  }
  return (
    <div
      class="dock-menu glass"
      role="menu"
      aria-label="Camera"
      data-testid="camera-menu"
      id="camera-menu"
      ref={menuRef}
      onKeyDown={onKeyDown}
    >
      <div role="group" aria-labelledby="camera-menu-devices">
        <div class="dock-menu-title" id="camera-menu-devices">
          Camera
        </div>
        {[{ deviceId: null as string | null, label: 'Default camera' }, ...devices].map((d, i) => (
          <button
            key={d.deviceId ?? ''}
            type="button"
            role="menuitemradio"
            tabIndex={-1}
            aria-checked={isCurrent(d.deviceId)}
            aria-disabled={busy || undefined}
            class="dock-menu-item"
            data-testid={d.deviceId === null ? 'camera-device-default' : 'camera-device'}
            onClick={() => !busy && run(() => chooseCamera(d.deviceId))}
          >
            <span class="dock-menu-check">
              {isCurrent(d.deviceId) && <Icon name="check" size={16} />}
            </span>
            <span class="dock-menu-label">{d.label || `Camera ${i}`}</span>
          </button>
        ))}
      </div>
      <div class="dock-menu-sep" role="separator" />
      <div role="group" aria-labelledby="camera-menu-quality">
        <div class="dock-menu-title" id="camera-menu-quality">
          Quality
        </div>
        {cameraQualities.map((q) => (
          <button
            key={q}
            type="button"
            role="menuitemradio"
            tabIndex={-1}
            aria-checked={snap.quality === q}
            aria-disabled={busy || undefined}
            class="dock-menu-item"
            data-testid="camera-quality"
            data-quality={q}
            onClick={() => !busy && run(() => setCameraQuality(q))}
          >
            <span class="dock-menu-check">
              {snap.quality === q && <Icon name="check" size={16} />}
            </span>
            <span class="dock-menu-label">{qualityText[q]}</span>
          </button>
        ))}
      </div>
      {canFlip.value && (
        <>
          <div class="dock-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={busy || undefined}
            class="dock-menu-item"
            data-testid="camera-flip"
            onClick={() => !busy && run(flipCamera)}
          >
            <span class="dock-menu-check">
              <Icon name="flip" size={16} />
            </span>
            <span class="dock-menu-label">Flip camera</span>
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
  const cameraMenuOpen = useSignal(false)
  const peopleMenuOpen = useSignal(false)
  const peopleRef = useRef<HTMLButtonElement>(null)
  const closePeopleMenu: CloseMenu = (returnFocus) => {
    peopleMenuOpen.value = false
    if (returnFocus) peopleRef.current?.focus()
  }
  const leaveArmed = useSignal(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const chevronRef = useRef<HTMLButtonElement>(null)
  const cameraChevronRef = useRef<HTMLButtonElement>(null)
  const closeMenu: CloseMenu = (returnFocus) => {
    menuOpen.value = false
    if (returnFocus) chevronRef.current?.focus()
  }
  const closeCameraMenu: CloseMenu = (returnFocus) => {
    cameraMenuOpen.value = false
    if (returnFocus) cameraChevronRef.current?.focus()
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
  const cam = cameraSnapshot.value
  const camLabel = cameraLabel(cam.status, cam.switching)
  const camLive = cam.status === 'live'

  // Close the device menu on outside click / Escape; Escape also disarms Leave.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        menuOpen.value = false
        cameraMenuOpen.value = false
        peopleMenuOpen.value = false
        leaveArmed.value = false
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // A menu that closes takes the key: layers below it (the stage) keep theirs.
        if (menuOpen.peek() || cameraMenuOpen.peek() || peopleMenuOpen.peek()) e.preventDefault()
        if (menuOpen.peek()) closeMenu(true)
        if (cameraMenuOpen.peek()) closeCameraMenu(true)
        if (peopleMenuOpen.peek()) closePeopleMenu(true)
        leaveArmed.value = false
        return
      }
      // By character (AZERTY) or by key position (non-Latin layouts such as Russian, where M is 'ь').
      const isM = e.key.toLowerCase() === 'm' || e.code === 'KeyM'
      const isV = e.key.toLowerCase() === 'v' || e.code === 'KeyV'
      if ((!isM && !isV) || e.repeat || e.isComposing) return
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || isTyping(e)) return
      if (document.querySelector('dialog[open]')) return
      void (isM ? pressMic() : pressCamera())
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
      {cameraMenuOpen.value && <CameraMenu onClose={closeCameraMenu} />}
      {peopleMenuOpen.value && <PeopleMenu onClose={closePeopleMenu} />}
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
              onClick={() => {
                cameraMenuOpen.value = false
                peopleMenuOpen.value = false
                menuOpen.value = !menuOpen.value
              }}
            >
              <Icon name="chevronUp" size={14} />
            </button>
          </div>
          <span class="dock-label" aria-hidden="true">
            {label.text}
          </span>
        </div>

        <div class={'dock-item mic-split camera-' + cam.status}>
          <div class="mic-pair">
            <button
              type="button"
              class="call-btn camera-btn"
              data-testid="camera"
              data-state={cam.status}
              aria-label={camLabel.action}
              aria-pressed={camLive}
              title={camLabel.action}
              aria-disabled={cam.status === 'requesting' || undefined}
              onClick={() => cam.status !== 'requesting' && void pressCamera()}
            >
              <Icon name={camLive ? 'video' : 'videoOff'} size={22} />
            </button>
            <button
              type="button"
              class="mic-chevron"
              ref={cameraChevronRef}
              aria-controls={cameraMenuOpen.value ? 'camera-menu' : undefined}
              data-testid="camera-chevron"
              aria-label="Camera options"
              aria-haspopup="menu"
              aria-expanded={cameraMenuOpen.value}
              onClick={() => {
                menuOpen.value = false
                peopleMenuOpen.value = false
                cameraMenuOpen.value = !cameraMenuOpen.value
              }}
            >
              <Icon name="chevronUp" size={14} />
            </button>
          </div>
          <span class="dock-label" aria-hidden="true">
            {camLabel.text}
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
            ref={peopleRef}
            class={'call-btn' + (currentPeopleView() !== 'hidden' ? ' is-on' : '')}
            data-testid="people-toggle"
            aria-haspopup="menu"
            aria-expanded={peopleMenuOpen.value}
            aria-controls={peopleMenuOpen.value ? 'people-menu' : undefined}
            aria-label={`People (${peers.value.length + 1})`}
            title="How to show people"
            onClick={() => {
              menuOpen.value = false
              cameraMenuOpen.value = false
              peopleMenuOpen.value = !peopleMenuOpen.value
            }}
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
