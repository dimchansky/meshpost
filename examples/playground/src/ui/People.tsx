// Participants: the column of 16:9 tiles beside the canvas, and the tile itself, shared with the
// stage. A tile shows the person's camera (or their avatar), name, mic state, pen colour and a
// speaking ring. Tapping any tile, your own included, opens the stage with that person in focus;
// per-person controls (volume, mute, private message, rename) live there. Every remote video
// reports its displayed size to that peer's camera (camera.viewPeer() + observeVideoView()), so
// the peer sends this link no more than shown. A hidden column stays mounted: its tiles then
// report "not displayed", and peers shown nowhere else pause the video they send here.
import { useEffect, useRef, useState } from 'preact/hooks'
import { initials } from '../lib/callText'
import { displayName, peopleOpen } from '../state/people'
import { color as myColor, tool as myTool } from '../state/canvas'
import { inkOnPaper } from '../lib/colors'
import { peers, presenceByPeer, session } from '../state/room'
import { voiceSnapshot } from '../state/voice'
import { peerColor } from './CanvasStage'
import { cameraSnapshot, remoteCameras } from '../state/camera'
import { focusOn, stage } from '../state/stage'
import { trackView } from '../state/stats'
import { attachVideo, observeVideoView } from '@dimchansky/meshpost/camera'
import { Icon } from './icons'

type AudioState = 'muted' | 'live' | 'idle'

export function audioState(peerId: string): AudioState {
  const v = voiceSnapshot.value
  if (v.mutedPeers.includes(peerId)) return 'muted'
  if (v.remotePeers.includes(peerId)) return 'live'
  return 'idle'
}

const audioText: Record<AudioState, string> = {
  live: 'audio on',
  muted: 'muted by you',
  idle: 'no audio'
}

export function Avatar({ peerId, name }: { peerId: string; name: string }) {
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
 * A camera stream in a tile (column or stage). With `peerId` it reports its displayed size to
 * that peer's camera. Playback resumes when the page or the panel becomes visible again (iOS
 * may leave a hidden <video> paused). In a 16:9 tile a landscape frame fills it (cropping a
 * little); a portrait or square one, such as a phone held upright, is shown whole, since filling
 * the tile would keep only a strip of it. The focus view (`fit` in `className`) always shows the
 * whole frame.
 */
export function VideoView({
  stream,
  peerId,
  mirror = false,
  shown = true,
  className = 'tile-video'
}: {
  stream: MediaStream
  peerId?: string | undefined
  mirror?: boolean
  shown?: boolean
  className?: string
}) {
  const ref = useRef<HTMLVideoElement>(null)
  const [portrait, setPortrait] = useState(false)
  useEffect(() => {
    const video = ref.current
    const camera = session.peek()?.camera
    if (!video) return
    const detach = attachVideo(video, stream)
    // The frame size arrives with the first frame and changes when the sender rotates.
    const onFrameSize = () =>
      setPortrait(video.videoWidth > 0 && video.videoHeight >= video.videoWidth)
    video.addEventListener('loadedmetadata', onFrameSize)
    video.addEventListener('resize', onFrameSize)
    onFrameSize()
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
      video.removeEventListener('loadedmetadata', onFrameSize)
      video.removeEventListener('resize', onFrameSize)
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
      class={
        className +
        (portrait && !className.split(' ').includes('fit') ? ' fit' : '') +
        (mirror ? ' mirrored' : '')
      }
      data-frame={portrait ? 'portrait' : 'landscape'}
      muted
      playsInline
      autoPlay
      aria-hidden="true"
    />
  )
}

/** Where a tile sits: the canvas column, the stage grid, the stage filmstrip, or in focus. */
export type TileVariant = 'column' | 'grid' | 'strip' | 'main'

/**
 * One participant. Every variant but `main` is a button that puts this person in focus on the
 * stage. `shown` false (a hidden column) reports the video as not displayed.
 */
export function PersonTile({
  peerId,
  variant,
  shown = true,
  testid,
  size
}: {
  peerId: string
  variant: TileVariant
  shown?: boolean
  testid: string
  size?: { width: number; height: number }
}) {
  const mesh = session.value
  const self = peerId === mesh?.id
  const name = displayName(peerId)
  const v = voiceSnapshot.value
  const cam = cameraSnapshot.value
  const audio: AudioState = self ? (v.micStatus === 'live' ? 'live' : 'idle') : audioState(peerId)
  const speaking = self
    ? v.micStatus === 'live' && v.selfSpeaking
    : audio === 'live' && v.speakingPeers.includes(peerId)
  const verified = Boolean(self ? mesh?.userId : mesh?.peerUserId(peerId))
  const presence = self ? undefined : presenceByPeer.value.get(peerId)
  const stream = self ? cam.localStream : (remoteCameras.value.get(peerId) ?? null)
  const cameraOn = self ? cam.status === 'live' : stream !== null
  const micText = self
    ? v.micStatus === 'live'
      ? 'microphone on'
      : v.micStatus === 'muted'
        ? 'microphone muted'
        : 'microphone off'
    : audioText[audio]
  const label =
    `${name}${self ? ' (you)' : ''}, ${micText}${cameraOn ? ', camera on' : ''}` +
    `${speaking ? ', speaking' : ''}${verified ? ', verified' : ''}`
  const cls =
    `tile tile-${variant}` +
    (self ? ' self' : '') +
    (speaking ? ' speaking' : '') +
    (stream ? ' has-video' : '')
  // Your own mic: red when off or muted. A peer: red when you muted them, grey with no audio.
  const micClass = self
    ? audio === 'live'
      ? ''
      : ' off'
    : audio === 'muted'
      ? ' off'
      : audio === 'idle'
        ? ' idle'
        : ''
  const micIcon = audio === 'muted' ? 'volumeOff' : audio === 'live' ? 'mic' : 'micOff'
  const body = (
    <>
      <Avatar peerId={peerId} name={name} />
      {stream && (
        // Selfie views are mirrored, like a mirror; the back camera never is.
        <VideoView
          key={stream.id}
          stream={stream}
          peerId={self ? undefined : peerId}
          mirror={self && cam.facingMode !== 'environment'}
          shown={shown}
          className={variant === 'main' ? 'tile-video fit' : 'tile-video'}
        />
      )}
      {self && cam.status === 'live' && (cam.interrupted || cam.switching) && (
        <span class="tile-veil" data-testid="self-camera-veil">
          {cam.interrupted ? 'Camera paused' : 'Switching camera…'}
        </span>
      )}
      <span class="tile-bar">
        <span class={'tile-mic' + micClass} aria-hidden="true">
          <Icon name={micIcon} size={14} />
        </span>
        {self && myTool.value !== 'hand' && (
          <span
            class="tile-tool"
            // the tile is dark in both themes
            style={
              myTool.value === 'eraser' ? undefined : { color: inkOnPaper(myColor.value, true) }
            }
            title={myTool.value === 'eraser' ? 'Drawing with the eraser' : 'Your pen colour'}
            data-testid="self-tool"
            aria-hidden="true"
          >
            <Icon name={myTool.value === 'eraser' ? 'eraser' : 'pen'} size={13} />
          </span>
        )}
        {presence && (
          <span
            class={'tile-tool dot' + (presence.tool === 'eraser' ? ' eraser' : '')}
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
        {self && <span class="tile-meta">You</span>}
      </span>
    </>
  )
  const style = size ? { width: `${size.width}px`, height: `${size.height}px` } : undefined
  if (variant === 'main') {
    return (
      <div class={cls} data-testid={testid} data-peer-id={peerId} role="img" aria-label={label}>
        {body}
      </div>
    )
  }
  return (
    <button
      type="button"
      class={cls}
      style={style}
      data-testid={testid}
      data-peer-id={peerId}
      data-audio={self ? undefined : audio}
      aria-label={`${label}. Show large`}
      onClick={(e) => focusOn(peerId, e.currentTarget)}
    >
      {body}
    </button>
  )
}

export function People() {
  const ids = peers.value
  const selfId = session.value?.id
  const shown = peopleOpen.value
  // Hidden, not unmounted: hidden tiles tell their peers to pause the video sent here. Behind the
  // stage the column is only made invisible (still laid out), so its tiles keep reporting their
  // size: a peer shown only here never pauses for a moment while the stage opens or closes.
  return (
    <aside
      class={'people' + (stage.value ? ' behind-stage' : '')}
      aria-label="Participants"
      data-testid="people"
      hidden={!shown}
    >
      <div class="people-strip">
        {selfId && <PersonTile peerId={selfId} variant="column" shown={shown} testid="tile-self" />}
        {ids.map((id) => (
          <PersonTile key={id} peerId={id} variant="column" shown={shown} testid="tile" />
        ))}
      </div>
    </aside>
  )
}
