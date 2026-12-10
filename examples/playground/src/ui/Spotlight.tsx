// One peer's camera, enlarged over the canvas (opened from the peer card). It is a second view of
// that peer next to its tile, so the peer sends this link the larger of the two. It follows the
// peer's current camera stream and closes when the peer leaves or stops its camera.
import { useEffect, useRef } from 'preact/hooks'
import { displayName } from '../state/people'
import { peers } from '../state/room'
import { remoteCameras, spotlightPeer } from '../state/camera'
import { Icon } from './icons'
import { VideoView } from './People'

export function Spotlight() {
  const peerId = spotlightPeer.value
  const stream = peerId ? remoteCameras.value.get(peerId) : undefined
  const present = peerId !== null && peers.value.includes(peerId)
  const closeRef = useRef<HTMLButtonElement>(null)
  const open = Boolean(peerId && stream && present)

  useEffect(() => {
    if (peerId && !open) spotlightPeer.value = null
  }, [peerId, open])

  useEffect(() => {
    if (!open || !peerId) return
    closeRef.current?.focus()
    // Escape closes the spotlight unless a layer above it is open (a menu, the room details,
    // a dialog): that layer takes the key first.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (document.querySelector('[role="menu"], .room-info, dialog[open]')) return
      e.stopPropagation()
      spotlightPeer.value = null
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      // Back to the peer's tile (the card that opened the spotlight is gone).
      const active = document.activeElement
      if (!active || active === document.body || closeRef.current === active) {
        document
          .querySelector<HTMLElement>(`[data-testid="tile"][data-peer-id="${CSS.escape(peerId)}"]`)
          ?.focus({ preventScroll: true })
      }
    }
  }, [open, peerId])

  if (!open || !peerId || !stream) return null
  const name = displayName(peerId)
  return (
    <div
      class="spotlight-backdrop"
      data-testid="spotlight"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) spotlightPeer.value = null
      }}
    >
      <section class="spotlight glass" role="dialog" aria-label={`${name}'s camera`}>
        <VideoView key={stream.id} stream={stream} peerId={peerId} className="spotlight-video" />
        <div class="spotlight-bar">
          <span class="spotlight-name">{name}</span>
          <button
            type="button"
            ref={closeRef}
            class="round-btn"
            data-testid="spotlight-close"
            aria-label="Close enlarged video"
            title="Close (Esc)"
            onClick={() => (spotlightPeer.value = null)}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
      </section>
    </div>
  )
}
