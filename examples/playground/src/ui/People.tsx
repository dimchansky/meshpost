// Participants: a strip of 16:9 tiles. Each tile shows the person's camera (or their avatar),
// name, mic/sound state, a speaking ring and the round-trip time. Selecting a remote tile opens
// its card (volume, mute, connection details, RPC ping, enlarge video); selecting your own tile
// renames you. Every remote video reports its displayed size to that peer's camera
// (camera.viewPeer() + observeVideoView()), so the peer sends this link no more than shown.
// A closed panel stays mounted but hidden: its tiles then report "not displayed" and those
// peers pause the video they send here.
import { useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { initials, peerFacts, tileMeta } from '../lib/callText'
import {
  connectMs,
  displayName,
  focusedPeer,
  myName,
  peerStats,
  peopleOpen,
  pinging,
  pingPeer,
  pingResults,
  rename
} from '../state/people'
import { color as myColor, tool as myTool } from '../state/canvas'
import { inkOnPaper } from '../lib/colors'
import { peers, presenceByPeer, session } from '../state/room'
import { setPeerMuted, setPeerVolume, voiceSnapshot } from '../state/voice'
import { peerColor } from './CanvasStage'
import { messagePrivately } from '../state/chat'
import { cameraSnapshot, remoteCameras, spotlightPeer } from '../state/camera'
import { trackView } from '../state/videoStats'
import { attachVideo, observeVideoView } from '@dimchansky/meshpost/camera'
import { Icon } from './icons'

type AudioState = 'muted' | 'live' | 'idle'

function audioState(peerId: string): AudioState {
  const v = voiceSnapshot.value
  if (v.mutedPeers.includes(peerId)) return 'muted'
  if (v.remotePeers.includes(peerId)) return 'live'
  return 'idle'
}

/** Return keyboard focus to a tile after its card or rename form goes away. */
function focusTile(selector: string): void {
  requestAnimationFrame(() =>
    document.querySelector<HTMLElement>(`.people-strip ${selector}`)?.focus()
  )
}

const audioText: Record<AudioState, string> = {
  live: 'audio on',
  muted: 'muted by you',
  idle: 'no audio'
}

function Avatar({ peerId, name }: { peerId: string; name: string }) {
  return (
    <span
      class="tile-avatar"
      style={{ background: peerColor(peerId, 'avatar') }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  )
}

/**
 * A camera stream in a tile or the spotlight. With `peerId` it reports its displayed size to
 * that peer's camera. Playback resumes when the page or the panel becomes visible again (iOS
 * may leave a hidden <video> paused).
 */
export function VideoView({
  stream,
  peerId,
  mirror = false,
  shown = true,
  className = 'tile-video'
}: {
  stream: MediaStream
  peerId?: string
  mirror?: boolean
  shown?: boolean
  className?: string
}) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const video = ref.current
    const camera = session.peek()?.camera
    if (!video) return
    const detach = attachVideo(video, stream)
    let stopObserving = () => {}
    let release = () => {}
    if (peerId && camera) {
      const view = trackView(peerId, camera.viewPeer(peerId))
      stopObserving = observeVideoView(view, video)
      release = () => view.release()
    }
    const resume = () => {
      if (document.visibilityState === 'visible' && video.paused) void video.play().catch(() => {})
    }
    document.addEventListener('visibilitychange', resume)
    return () => {
      document.removeEventListener('visibilitychange', resume)
      stopObserving()
      release()
      detach()
    }
  }, [stream, peerId])
  useEffect(() => {
    const video = ref.current
    if (shown && video?.paused) void video.play().catch(() => {})
  }, [shown])
  return (
    <video
      ref={ref}
      class={className + (mirror ? ' mirrored' : '')}
      muted
      playsInline
      autoPlay
      aria-hidden="true"
    />
  )
}

function SelfTile({ shown }: { shown: boolean }) {
  const id = session.value?.id
  const editing = useSignal(false)
  const draft = useSignal('')
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing.value) inputRef.current?.select()
  }, [editing.value])
  if (!id) return null
  const v = voiceSnapshot.value
  const cam = cameraSnapshot.value
  const name = myName.value || 'You'
  const micOn = v.micStatus === 'live'
  const speaking = micOn && v.selfSpeaking
  if (editing.value) {
    return (
      <form
        class="tile self editing"
        data-testid="rename-form"
        onSubmit={(e) => {
          e.preventDefault()
          rename(draft.value)
          editing.value = false
          focusTile('[data-testid="tile-self"]')
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            editing.value = false
            focusTile('[data-testid="tile-self"]')
          }
        }}
      >
        <label class="sr-only" for="rename-input">
          Your display name
        </label>
        <input
          id="rename-input"
          ref={inputRef}
          class="tile-rename"
          data-testid="rename-input"
          maxLength={32}
          value={draft.value}
          autoComplete="nickname"
          onInput={(e) => (draft.value = e.currentTarget.value)}
        />
        <div class="tile-rename-actions">
          <button type="submit" class="chip-btn primary" data-testid="rename-save">
            Save
          </button>
          <button
            type="button"
            class="chip-btn"
            data-testid="rename-cancel"
            onClick={() => {
              editing.value = false
              focusTile('[data-testid="tile-self"]')
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    )
  }
  return (
    <button
      type="button"
      class={'tile self' + (speaking ? ' speaking' : '') + (cam.localStream ? ' has-video' : '')}
      data-testid="tile-self"
      data-peer-id={id}
      aria-label={`${name} (you${session.value?.userId ? ', verified' : ''}${cam.status === 'live' ? ', camera on' : ''}). Rename`}
      onClick={() => {
        draft.value = myName.peek()
        editing.value = true
      }}
    >
      <Avatar peerId={id} name={name} />
      {cam.localStream && (
        // Selfie views are mirrored, like a mirror; the back camera never is.
        <VideoView
          key={cam.localStream.id}
          stream={cam.localStream}
          mirror={cam.facingMode !== 'environment'}
          shown={shown}
        />
      )}
      {cam.status === 'live' && (cam.interrupted || cam.switching) && (
        <span class="tile-veil" data-testid="self-camera-veil">
          {cam.interrupted ? 'Camera paused' : 'Switching camera…'}
        </span>
      )}
      <span class="tile-bar">
        <span class={'tile-mic' + (micOn ? '' : ' off')} aria-hidden="true">
          <Icon name={micOn ? 'mic' : 'micOff'} size={14} />
        </span>
        {myTool.value !== 'hand' && (
          <span
            class="tile-tool"
            style={
              myTool.value === 'eraser' ? undefined : { color: inkOnPaper(myColor.value, true) } // the tile is dark in both themes
            }
            title={myTool.value === 'eraser' ? 'Drawing with the eraser' : 'Your pen colour'}
            data-testid="self-tool"
            aria-hidden="true"
          >
            <Icon name={myTool.value === 'eraser' ? 'eraser' : 'pen'} size={13} />
          </span>
        )}
        <span class="tile-name">{name}</span>
        {session.value?.userId && (
          <span
            class="tile-verified"
            title={`Verified identity ${session.value.userId.slice(0, 8)}`}
            aria-hidden="true"
          >
            <Icon name="shieldCheck" size={13} />
          </span>
        )}
        <span class="tile-meta">You</span>
      </span>
      <span class="sr-only">
        {v.micStatus === 'live'
          ? 'Microphone on'
          : v.micStatus === 'muted'
            ? 'Microphone muted'
            : 'Microphone off'}
        {speaking ? ', speaking' : ''}
      </span>
    </button>
  )
}

function PeerTile({ peerId, shown }: { peerId: string; shown: boolean }) {
  const presence = presenceByPeer.value.get(peerId)
  const name = displayName(peerId)
  const audio = audioState(peerId)
  const speaking = audio === 'live' && voiceSnapshot.value.speakingPeers.includes(peerId)
  const stats = peerStats.value.get(peerId)
  const focused = focusedPeer.value === peerId
  const verified = Boolean(session.value?.peerUserId(peerId))
  const meta = tileMeta(stats)
  const video = remoteCameras.value.get(peerId)
  return (
    <button
      type="button"
      class={
        'tile' +
        (speaking ? ' speaking' : '') +
        (focused ? ' focused' : '') +
        (video ? ' has-video' : '')
      }
      data-testid="tile"
      data-peer-id={peerId}
      data-audio={audio}
      aria-expanded={focused}
      aria-controls={focused ? 'peer-card' : undefined}
      aria-label={`${name}, ${audioText[audio]}${video ? ', camera on' : ''}${speaking ? ', speaking' : ''}${verified ? ', verified' : ''}${meta ? ', ' + meta : ''}. Volume and details`}
      onClick={() => (focusedPeer.value = focused ? null : peerId)}
    >
      <Avatar peerId={peerId} name={name} />
      {video && <VideoView key={video.id} stream={video} peerId={peerId} shown={shown} />}
      <span class="tile-bar">
        <span
          class={'tile-mic' + (audio === 'muted' ? ' off' : audio === 'idle' ? ' idle' : '')}
          aria-hidden="true"
        >
          <Icon
            name={audio === 'muted' ? 'volumeOff' : audio === 'live' ? 'mic' : 'micOff'}
            size={14}
          />
        </span>
        {presence && (
          <span
            class={'tile-tool' + (presence.tool === 'eraser' ? ' eraser' : '')}
            style={presence.tool === 'eraser' ? undefined : { background: presence.color }}
            aria-hidden="true"
          />
        )}
        <span class="tile-name">{name}</span>
        {verified && (
          <span class="tile-verified" title="Verified identity" aria-hidden="true">
            <Icon name="shieldCheck" size={13} />
          </span>
        )}
        {meta && (
          <span class="tile-meta" data-testid="tile-meta">
            {meta}
          </span>
        )}
      </span>
    </button>
  )
}

function PeerCard({ peerId }: { peerId: string }) {
  const cardRef = useRef<HTMLElement>(null)
  // Move focus into the card when it opens for another peer.
  useEffect(() => {
    cardRef.current?.querySelector<HTMLElement>('[data-testid="peer-volume"]')?.focus()
  }, [peerId])
  const mesh = session.value
  const name = displayName(peerId)
  const v = voiceSnapshot.value
  const muted = v.mutedPeers.includes(peerId)
  const hasAudio = v.remotePeers.includes(peerId)
  const volume = Math.round((v.peerVolumes[peerId] ?? 1) * 100)
  const stats = peerStats.value.get(peerId)
  const joinMs = connectMs.value.get(peerId)
  const uid = mesh?.peerUserId(peerId) ?? null
  const presence = presenceByPeer.value.get(peerId)
  const ping = pingResults.value.get(peerId)
  const busy = pinging.value.has(peerId)
  const facts = peerFacts({ stats, joinMs, presence, ping })
  return (
    <section
      ref={cardRef}
      id="peer-card"
      class="peer-card glass"
      aria-label={`${name} details`}
      data-testid="peer-card"
    >
      <header class="peer-card-head">
        <Avatar peerId={peerId} name={name} />
        <div class="peer-card-title">
          <strong>{name}</strong>
          <span title={uid ? `Verified device ID: ${uid}` : undefined}>
            {uid ? (
              <>
                <Icon name="shieldCheck" size={13} /> Verified ID {uid.slice(0, 8)}
              </>
            ) : (
              'Unverified'
            )}
          </span>
        </div>
        <button
          type="button"
          class="icon-btn"
          aria-label="Close details"
          data-testid="peer-card-close"
          onClick={() => {
            focusedPeer.value = null
            focusTile(`[data-peer-id="${CSS.escape(peerId)}"]`)
          }}
        >
          <Icon name="x" size={18} />
        </button>
      </header>
      <div class="peer-volume">
        <button
          type="button"
          class={'icon-btn' + (muted ? ' is-inverted' : '')}
          data-testid="peer-mute"
          aria-pressed={muted}
          aria-label={muted ? `Unmute ${name}` : `Mute ${name}`}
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
              ? 'Local playback volume for this peer'
              : 'No live audio from this peer yet (pre-set playback volume)'
          }
          onInput={(e) => setPeerVolume(peerId, Number(e.currentTarget.value) / 100)}
        />
        <span class="peer-volume-value" data-testid="peer-volume-value">
          {volume}%
        </span>
      </div>
      <ul class="peer-facts" data-testid="peer-facts">
        {facts.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
      <div class="peer-card-actions">
        <button
          type="button"
          class="chip-btn"
          data-testid="peer-message"
          onClick={() => messagePrivately(peerId)}
        >
          <Icon name="message" size={15} /> Message privately
        </button>
        {remoteCameras.value.has(peerId) && (
          <button
            type="button"
            class="chip-btn"
            data-testid="peer-enlarge"
            onClick={() => {
              focusedPeer.value = null
              spotlightPeer.value = peerId
            }}
          >
            <Icon name="expand" size={15} /> Enlarge video
          </button>
        )}
        <button
          type="button"
          class="chip-btn"
          data-testid="peer-ping"
          aria-disabled={busy || undefined}
          onClick={() => !busy && void pingPeer(peerId)}
        >
          <Icon name="activity" size={15} /> {busy ? 'Pinging…' : 'Ping (RPC)'}
        </button>
      </div>
    </section>
  )
}

export function People() {
  const ids = peers.value
  const focus = focusedPeer.value
  const shown = peopleOpen.value
  // Hidden, not unmounted: hidden tiles tell their peers to pause the video sent here.
  return (
    <aside class="people" aria-label="Participants" data-testid="people" hidden={!shown}>
      <div class="people-strip">
        <SelfTile shown={shown} />
        {ids.map((id) => (
          <PeerTile key={id} peerId={id} shown={shown} />
        ))}
      </div>
      {shown && focus && ids.includes(focus) && <PeerCard peerId={focus} />}
    </aside>
  )
}
