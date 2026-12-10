// The stage: participants shown large over the canvas, like the gallery of a video call.
// Grid: everyone, you included, in equal 16:9 tiles sized to fill the space. Focus: one person
// large, the others in a filmstrip, and that person's controls underneath (volume, mute, private
// message; for yourself, rename). Tapping a tile focuses it; G switches grid on and off; Escape
// or × goes back to the canvas. Each video here is another view of that peer, so the peer sends
// this link the largest size any of its tiles shows.
import { useSignal } from '@preact/signals'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { fitGrid } from '../lib/stageLayout'
import { displayName, myName, rename } from '../state/people'
import { peers, session } from '../state/room'
import { closeStage, showGrid, stage, takeOpener } from '../state/stage'
import { setPeerMuted, setPeerVolume, voiceSnapshot } from '../state/voice'
import { messagePrivately } from '../state/chat'
import { isTyping } from '../canvas/stage'
import { Icon } from './icons'
import { PersonTile } from './People'

const gridGap = 8

/** A layer above the stage that takes Escape first (a menu, the room details, a dialog). */
const layerAbove = () => document.querySelector('[role="menu"], .room-info, dialog[open]') !== null

function useBoxSize<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const read = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    read()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { ref, size }
}

function Grid({ ids }: { ids: readonly string[] }) {
  const { ref, size } = useBoxSize<HTMLDivElement>()
  const fit = fitGrid(ids.length, size.width, size.height, gridGap)
  return (
    <div class="stage-grid" ref={ref} data-testid="stage-grid">
      <div
        class="stage-grid-cells"
        style={{
          gridTemplateColumns: `repeat(${fit.columns}, ${fit.width}px)`,
          gap: `${gridGap}px`
        }}
      >
        {fit.width > 0 &&
          ids.map((id) => (
            <PersonTile
              key={id}
              peerId={id}
              variant="grid"
              testid="stage-tile"
              size={{ width: fit.width, height: fit.height }}
            />
          ))}
      </div>
    </div>
  )
}

function RenameForm({ onDone }: { onDone: () => void }) {
  const draft = useSignal(myName.peek())
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => inputRef.current?.select(), [])
  return (
    <form
      class="stage-rename"
      data-testid="rename-form"
      onSubmit={(e) => {
        e.preventDefault()
        rename(draft.value)
        onDone()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          onDone()
        }
      }}
    >
      <label class="sr-only" for="rename-input">
        Your display name
      </label>
      <input
        id="rename-input"
        ref={inputRef}
        class="stage-rename-input"
        data-testid="rename-input"
        maxLength={32}
        value={draft.value}
        autoComplete="nickname"
        onInput={(e) => (draft.value = e.currentTarget.value)}
      />
      <button type="submit" class="chip-btn primary" data-testid="rename-save">
        Save
      </button>
      <button type="button" class="chip-btn" data-testid="rename-cancel" onClick={onDone}>
        Cancel
      </button>
    </form>
  )
}

/** The person in focus: volume and mute for a peer, rename for yourself. */
function PersonControls({ peerId }: { peerId: string }) {
  const mesh = session.value
  const self = peerId === mesh?.id
  const editing = useSignal(false)
  const renameRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    editing.value = false
  }, [peerId])
  const name = displayName(peerId)
  const uid = self ? (mesh?.userId ?? null) : (mesh?.peerUserId(peerId) ?? null)
  const identity = (
    <span class="stage-id" title={uid ? `Verified device ID: ${uid}` : undefined}>
      {uid ? (
        <>
          <Icon name="shieldCheck" size={13} /> Verified {uid.slice(0, 8)}
        </>
      ) : (
        'Unverified'
      )}
    </span>
  )
  if (self) {
    return (
      <div class="stage-controls glass" data-testid="stage-controls">
        {editing.value ? (
          <RenameForm
            onDone={() => {
              editing.value = false
              requestAnimationFrame(() => renameRef.current?.focus())
            }}
          />
        ) : (
          <>
            <div class="stage-who">
              <strong>{name} (you)</strong>
              {identity}
            </div>
            <button
              type="button"
              ref={renameRef}
              class="chip-btn"
              data-testid="rename"
              onClick={() => (editing.value = true)}
            >
              <Icon name="pen" size={15} /> Rename
            </button>
          </>
        )}
      </div>
    )
  }
  const v = voiceSnapshot.value
  const muted = v.mutedPeers.includes(peerId)
  const hasAudio = v.remotePeers.includes(peerId)
  const volume = Math.round((v.peerVolumes[peerId] ?? 1) * 100)
  return (
    <div class="stage-controls glass" data-testid="stage-controls">
      <div class="stage-who">
        <strong>{name}</strong>
        {identity}
      </div>
      <div class="stage-volume">
        <button
          type="button"
          class={'icon-btn' + (muted ? ' is-inverted' : '')}
          data-testid="peer-mute"
          aria-pressed={muted}
          aria-label={muted ? `Unmute ${name}` : `Mute ${name}`}
          title={muted ? `Unmute ${name} for you` : `Mute ${name} for you`}
          onClick={() => setPeerMuted(peerId, !muted)}
        >
          <Icon name={muted ? 'volumeOff' : 'volume'} size={18} />
        </button>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={volume}
          data-testid="peer-volume"
          aria-label={`Volume for ${name}`}
          aria-valuetext={`${volume}%`}
          title={
            hasAudio
              ? 'How loud you hear them (only on this device)'
              : 'No audio from them yet; the volume applies once they speak'
          }
          onInput={(e) => setPeerVolume(peerId, Number(e.currentTarget.value) / 100)}
        />
        <span class="stage-volume-value" data-testid="peer-volume-value">
          {volume}%
        </span>
      </div>
      <button
        type="button"
        class="chip-btn"
        data-testid="peer-message"
        onClick={() => messagePrivately(peerId)}
      >
        <Icon name="message" size={15} /> Message privately
      </button>
    </div>
  )
}

function Focus({ peerId, ids }: { peerId: string; ids: readonly string[] }) {
  const others = ids.filter((id) => id !== peerId)
  return (
    <div class={'stage-focus' + (others.length ? '' : ' alone')}>
      <div class="stage-main-wrap">
        <PersonTile key={peerId} peerId={peerId} variant="main" testid="stage-main" />
      </div>
      {others.length > 0 && (
        <div class="stage-strip" aria-label="Others" role="group">
          {others.map((id) => (
            <PersonTile key={id} peerId={id} variant="strip" testid="stage-tile" />
          ))}
        </div>
      )}
      <PersonControls peerId={peerId} />
    </div>
  )
}

export function Stage() {
  const view = stage.value
  const selfId = session.value?.id
  const ids = selfId ? [selfId, ...peers.value] : []
  const closeRef = useRef<HTMLButtonElement>(null)
  const open = view !== null && selfId !== undefined

  // G: the grid on and off, from the canvas or the stage.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const isG = e.key.toLowerCase() === 'g' || e.code === 'KeyG'
      if (!isG || e.repeat || e.isComposing) return
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || isTyping(e)) return
      if (e.defaultPrevented || layerAbove() || !session.peek()) return
      if (stage.peek()?.layout === 'grid') closeStage()
      else showGrid()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!open) return
    closeRef.current?.focus({ preventScroll: true })
    // Escape closes the stage once everything above it had its turn: the chat sheet, menus and
    // the rename field stop the key themselves; the room details and dialogs are checked here.
    // Bubble phase, without stopping it, so the dock still disarms Leave.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || layerAbove()) return
      closeStage()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      // Back to where the stage was opened from (a tile, the People button), if focus was ours.
      // After the next frame: the column the opener sits in is shown again only then.
      const opener = takeOpener()
      const active = document.activeElement
      if (!active || active === document.body || active.closest('[data-testid="people-stage"]')) {
        requestAnimationFrame(() => {
          const now = document.activeElement
          if (now && now !== document.body) return
          if (opener?.isConnected && !opener.closest('[data-testid="people-stage"]')) {
            opener.focus({ preventScroll: true })
          }
        })
      }
    }
  }, [open])

  // Switching layout unmounts the tile that was pressed: keep focus inside the stage.
  useEffect(() => {
    if (open && (!document.activeElement || document.activeElement === document.body)) {
      closeRef.current?.focus({ preventScroll: true })
    }
  }, [view])

  if (!open || !view) return null
  const grid = view.layout === 'grid'
  return (
    <div class="stage-backdrop" data-testid="people-stage" data-layout={view.layout}>
      <section
        class="stage-view"
        role="region"
        aria-label={grid ? 'Everyone' : `${displayName(view.peerId)} in focus`}
      >
        <div class="stage-actions">
          {!grid && (
            <button
              type="button"
              class="round-btn glass"
              data-testid="stage-grid-toggle"
              aria-label="Show everyone"
              title="Show everyone (G)"
              onClick={showGrid}
            >
              <Icon name="grid" size={18} />
            </button>
          )}
          <button
            type="button"
            ref={closeRef}
            class="round-btn glass"
            data-testid="stage-close"
            aria-label="Back to the canvas"
            title="Back to the canvas (Esc)"
            onClick={closeStage}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
        {grid ? <Grid ids={ids} /> : <Focus peerId={view.peerId} ids={ids} />}
      </section>
    </div>
  )
}
