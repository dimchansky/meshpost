import { isRoomClosed, type Room } from './room.js'
import { reportAsyncError } from './listeners.js'
import type { MicError, MicStatus, MicStopReason } from './voice.js'

/** @internal */
export interface AudioSessionLike {
  type: string
}

interface NavigatorWithAudioSession {
  audioSession?: AudioSessionLike
}

/** @internal */
export interface MicAudioAdapter {
  readonly getUserMedia: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined
  getAudioSession: () => AudioSessionLike | null
}

/** @internal */
export const defaultAudioConstraints: MediaTrackConstraints = Object.freeze({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true
})

/** @internal */
export const defaultMicAudioAdapter: MicAudioAdapter = {
  get getUserMedia() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return undefined
    return (constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)
  },
  getAudioSession() {
    if (typeof navigator === 'undefined') return null
    const session = (navigator as unknown as NavigatorWithAudioSession).audioSession
    return session && typeof session === 'object' && typeof session.type === 'string'
      ? session
      : null
  }
}

/** @internal */
export function normalizeDeviceIdArg(deviceId: string | null | undefined): string | null {
  if (deviceId === undefined || deviceId === null || deviceId === '') return null
  if (typeof deviceId !== 'string' || deviceId.trim().length === 0) {
    throw new TypeError('Expected deviceId to be a non-empty string, null, or undefined')
  }
  return deviceId
}

function buildAudioConstraints(
  baseConstraints: MediaTrackConstraints | true,
  deviceOverride: string | null,
  exact: boolean
): MediaTrackConstraints | boolean {
  if (deviceOverride !== null) {
    const base =
      typeof baseConstraints === 'object' ? { ...baseConstraints } : { ...defaultAudioConstraints }
    base.deviceId = exact ? { exact: deviceOverride } : { ideal: deviceOverride }
    return base
  }
  if (baseConstraints === true) return true
  const copy = { ...baseConstraints }
  delete copy.deviceId
  return copy
}

function classifyMicError(err: unknown): MicError {
  // Room refused to publish (per-peer stream/track limits): surface its reason as is.
  if (err instanceof RangeError) {
    return Object.freeze({ code: 'unknown', message: err.message })
  }
  const name =
    err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return Object.freeze({
      code: 'permission-denied',
      message: 'Microphone permission denied'
    })
  }
  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    name === 'OverconstrainedError' ||
    name === 'ConstraintNotSatisfiedError'
  ) {
    return Object.freeze({
      code: 'not-found',
      message: 'No matching microphone device found'
    })
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return Object.freeze({
      code: 'in-use',
      message: 'Microphone is already in use by another application'
    })
  }
  if (name === 'SecurityError') {
    return Object.freeze({
      code: 'insecure-context',
      message: 'Microphone access requires HTTPS or localhost'
    })
  }
  return Object.freeze({
    code: 'unknown',
    message: 'Could not access microphone'
  })
}

/** @internal */
export interface LocalMicConfig {
  readonly room: Room
  readonly baseConstraints: MediaTrackConstraints | true
  readonly initialDeviceId: string | null
  readonly initialDeviceExact: boolean
  readonly fallbackToDefaultOnNotFound: boolean
  readonly targetPeer: string | undefined
  readonly streamTag: string
  readonly audio?: MicAudioAdapter
  readonly onLocalStream: (
    stream: MediaStream | null,
    options: {
      readonly isLive: boolean
      readonly rebindAnalyser?: boolean
      readonly unlock?: boolean
    }
  ) => void
  readonly onChange: () => void
}

/** @internal */
export interface LocalMic {
  readonly status: MicStatus
  readonly error: MicError | null
  readonly stopReason: MicStopReason | null
  readonly deviceId: string | null
  toggleMic(): Promise<MicStatus>
  startMic(): Promise<MicStatus>
  setMuted(muted: boolean): void
  stopMic(): void
  switchDevice(deviceId?: string | null): Promise<MicStatus>
  close(roomClosing: boolean): void
}

interface ActiveMic {
  /** Stream handle published via `room.addStream()`; LocalMic owns and mutates its track list. */
  readonly stream: MediaStream
  readonly track: MediaStreamTrack
  /** Device request (`intent` shape) this track satisfies. */
  readonly requestedId: string | null
  readonly exact: boolean
  readonly unbind: () => void
}

const insecureContextError: MicError = Object.freeze({
  code: 'insecure-context',
  message: 'Microphone access requires HTTPS or localhost'
})
const roomClosedError: MicError = Object.freeze({ code: 'room-closed', message: 'Room is closed' })

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop()
}

function trackDeviceId(track: MediaStreamTrack): string | null {
  const id = track.getSettings?.().deviceId
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * Local microphone controller built as a reconciler:
 * commands only edit `intent`; a single `drive()` loop (one per `generation`) makes `active`
 * match it. `stopMic()` / `close()` release hardware synchronously and bump `generation`, so any
 * in-flight loop discards whatever it acquires. Status is a pure projection of this state.
 *
 * @internal
 */
export function createLocalMic(config: LocalMicConfig): LocalMic {
  const {
    room,
    baseConstraints,
    fallbackToDefaultOnNotFound,
    targetPeer,
    streamTag,
    onLocalStream,
    onChange
  } = config
  const audio = config.audio ?? defaultMicAudioAdapter

  const intent = {
    on: false,
    muted: false,
    deviceId: config.initialDeviceId,
    exact: config.initialDeviceExact
  }
  let active: ActiveMic | null = null
  let error: MicError | null = null
  let stopReason: MicStopReason | null = null
  let reportedDeviceId = config.initialDeviceId
  let loop: Promise<MicStatus> | null = null
  let generation = 0

  // A targeted mic registers with Room only while its peer is joined (Room ends the registration
  // when the peer leaves for good or returns under another identity): publish again on each join,
  // but only to the identity (peerUserId) it was first published to, never to whoever returns
  // under that peer ID.
  let boundUserId: string | null | undefined
  const publishTo = (stream: MediaStream): boolean => {
    if (targetPeer === undefined) return room.addStream(stream, { tag: streamTag })
    const userId = room.peerUserId(targetPeer)
    if (boundUserId !== undefined && userId !== boundUserId) return false
    const registered = room.addStream(stream, { to: targetPeer, tag: streamTag })
    if (registered) boundUserId ??= userId
    return registered
  }
  const offTargetJoin =
    targetPeer === undefined || isRoomClosed(room)
      ? () => {}
      : room.onPeerJoin((id) => {
          if (closed || id !== targetPeer || !active) return
          if (active.track.readyState === 'ended') return
          try {
            publishTo(active.stream)
          } catch (err) {
            reportAsyncError(err)
          }
        })
  // Wakes a loop blocked in getUserMedia() when the intent it is acquiring for changes, so a
  // superseding switchDevice()/stopMic() never waits for a slow or hung permission prompt.
  let wakeLoop: () => void = () => {}
  // Acquired tracks not yet active (being handed to the room, possibly already on the wire):
  // mute applies to them immediately and stopMic()/close() stop them synchronously.
  const pendingTracks = new Set<MediaStreamTrack>()
  let closed = false

  let audioSessionSwitched = false
  let prevAudioSessionType: string | null = null

  const status = (): MicStatus => {
    if (closed) return 'off'
    if (active) return intent.muted ? 'muted' : 'live'
    if (intent.on && loop) return 'requesting'
    return error ? 'error' : 'off'
  }

  const deviceChangePending = (): boolean =>
    active !== null && (active.requestedId !== intent.deviceId || active.exact !== intent.exact)

  function restoreAudioSession(): void {
    if (!audioSessionSwitched) return
    audioSessionSwitched = false
    const prev = prevAudioSessionType
    prevAudioSessionType = null
    const session = audio.getAudioSession()
    if (prev !== null && session && session.type === 'play-and-record') {
      try {
        session.type = prev
      } catch {
        // Restricted audioSession writes are not fatal.
      }
    }
  }

  function switchAudioSessionForMic(): void {
    const session = audio.getAudioSession()
    if (audioSessionSwitched || !session || session.type === 'play-and-record') return
    const prev = session.type
    try {
      session.type = 'play-and-record'
    } catch {
      return
    }
    if (session.type === 'play-and-record') {
      audioSessionSwitched = true
      prevAudioSessionType = prev
    }
  }

  function stopPendingTracks(): void {
    for (const track of pendingTracks) {
      track.enabled = false
      track.stop()
    }
    pendingTracks.clear()
  }

  /** Unpublish (unless the room is going away) and stop the active track. */
  function releaseActive(detachFromRoom: boolean): void {
    const current = active
    if (!current) return
    active = null
    current.unbind()
    if (detachFromRoom && !isRoomClosed(room)) room.removeStream(current.stream, targetPeer)
    stopStream(current.stream)
    // The track is normally in the stream; stop it directly only if the stream did not.
    if (current.track.readyState !== 'ended') current.track.stop()
    onLocalStream(null, { isLive: false })
  }

  function setActive(
    next: Omit<ActiveMic, 'unbind'>,
    resolvedId: string | null,
    firstPublish: boolean
  ) {
    const onEnded = () => handleTrackEnded(next.track)
    next.track.addEventListener('ended', onEnded, { once: true })
    active = {
      ...next,
      unbind: () => next.track.removeEventListener('ended', onEnded)
    }
    reportedDeviceId = next.requestedId ?? resolvedId
    error = null
    stopReason = null
    onLocalStream(next.stream, {
      isLive: !intent.muted,
      rebindAnalyser: true,
      ...(firstPublish ? { unlock: true } : {})
    })
    // The track may have ended while the room was publishing it; 'ended' will not fire again.
    if (next.track.readyState === 'ended') handleTrackEnded(next.track)
  }

  function handleTrackEnded(track: MediaStreamTrack): void {
    if (closed || active?.track !== track) return
    const switching = deviceChangePending() && loop !== null
    releaseActive(true)
    if (!switching) {
      intent.on = false
      stopReason = 'ended'
      restoreAudioSession()
    }
    onChange()
  }

  async function requestStream(
    requestedId: string | null,
    exact: boolean,
    initial: boolean
  ): Promise<{ readonly stream: MediaStream; readonly fellBack: boolean }> {
    const getUserMedia = audio.getUserMedia
    if (!getUserMedia) throw insecureContextError
    try {
      const stream = await getUserMedia({
        audio: buildAudioConstraints(baseConstraints, requestedId, exact)
      })
      return { stream, fellBack: false }
    } catch (err) {
      const canFallBack =
        initial &&
        fallbackToDefaultOnNotFound &&
        requestedId !== null &&
        classifyMicError(err).code === 'not-found'
      if (!canFallBack) throw err
      const stream = await getUserMedia({
        audio: buildAudioConstraints(baseConstraints, null, false)
      })
      return { stream, fellBack: true }
    }
  }

  /** Swap the active track (or publish fresh). Returns false if the result was discarded. */
  async function publish(
    gen: number,
    stream: MediaStream,
    track: MediaStreamTrack,
    requestedId: string | null,
    exact: boolean
  ): Promise<boolean> {
    const previous = active
    if (previous) {
      let unregistered = false
      try {
        await room.replaceStreamTrack(previous.stream, previous.track, track)
      } catch (err) {
        // A targeted mic whose peer is not joined has no Room registration (Room's replaceStreamTrack
        // rejects with exactly 'Stream is not published'): swap locally.
        unregistered =
          targetPeer !== undefined &&
          err instanceof Error &&
          err.message === 'Stream is not published'
        if (active === previous && !unregistered) throw err
      }
      if (closed || gen !== generation || !intent.on) return false
      if (active === previous) {
        previous.unbind()
        previous.track.stop()
        previous.stream.removeTrack(previous.track)
        previous.stream.addTrack(track)
        // The peer may have joined while the swap was in flight.
        if (unregistered && !isRoomClosed(room) && track.readyState !== 'ended') {
          publishTo(previous.stream)
        }
        active = null
        setActive(
          { stream: previous.stream, track, requestedId, exact },
          trackDeviceId(track),
          false
        )
        return true
      }
      // The previous track ended while the swap was in flight and was unpublished; publish fresh.
    }
    if (isRoomClosed(room)) throw roomClosedError
    // The track ended while the swap was in flight: Room refuses ended tracks, and setActive()
    // reports it as ended (micStopReason 'ended'), as for a track that ends once published.
    if (track.readyState === 'ended') {
      setActive({ stream, track, requestedId, exact }, trackDeviceId(track), previous === null)
      return true
    }
    publishTo(stream)
    setActive({ stream, track, requestedId, exact }, trackDeviceId(track), previous === null)
    return true
  }

  async function runLoop(gen: number): Promise<void> {
    const stale = () => closed || gen !== generation
    for (;;) {
      if (stale() || !intent.on) return
      if (active && !deviceChangePending()) return
      const requestedId = intent.deviceId
      const exact = intent.exact
      const superseded = () => intent.deviceId !== requestedId || intent.exact !== exact
      const initial = active === null
      const woken = new Promise<'woken'>((resolve) => {
        wakeLoop = () => resolve('woken')
      })
      const request = requestStream(requestedId, exact, initial)
      let acquired: { readonly stream: MediaStream; readonly fellBack: boolean }
      try {
        const outcome = await Promise.race([request, woken])
        if (outcome === 'woken') {
          request.then(({ stream }) => stopStream(stream)).catch(() => {})
          continue
        }
        acquired = outcome
      } catch (err) {
        if (stale()) return
        if (superseded()) continue
        error = err === insecureContextError ? insecureContextError : classifyMicError(err)
        if (active) {
          // A failed live switch keeps the current device.
          intent.deviceId = active.requestedId
          intent.exact = active.exact
        } else {
          intent.on = false
          restoreAudioSession()
        }
        return
      }
      const { stream, fellBack } = acquired
      if (stale() || !intent.on || superseded()) {
        stopStream(stream)
        continue
      }
      const track = stream.getAudioTracks()[0]
      for (const extra of stream.getTracks()) if (extra !== track) extra.stop()
      if (!track || track.readyState === 'ended') {
        stopStream(stream)
        error = classifyMicError(null)
        if (active) {
          intent.deviceId = active.requestedId
          intent.exact = active.exact
        } else {
          intent.on = false
          restoreAudioSession()
        }
        return
      }
      track.enabled = !intent.muted
      pendingTracks.add(track)
      let resolvedRequest = requestedId
      let resolvedExact = exact
      if (fellBack) {
        resolvedRequest = trackDeviceId(track)
        resolvedExact = false
        intent.deviceId = resolvedRequest
        intent.exact = false
      }
      let published: boolean
      try {
        published = await publish(gen, stream, track, resolvedRequest, resolvedExact)
      } catch (err) {
        pendingTracks.delete(track)
        track.stop()
        if (stale()) return
        if (active && !isRoomClosed(room)) {
          // The room refused the swap (e.g. the new track ended): keep the current device.
          error = classifyMicError(err)
          intent.deviceId = active.requestedId
          intent.exact = active.exact
          return
        }
        releaseActive(true)
        intent.on = false
        error = isRoomClosed(room) ? roomClosedError : classifyMicError(err)
        restoreAudioSession()
        return
      }
      pendingTracks.delete(track)
      if (!published) {
        track.stop()
        continue
      }
      onChange()
    }
  }

  function drive(): Promise<MicStatus> {
    if (!loop) {
      const gen = generation
      const current: Promise<MicStatus> = runLoop(gen).then(
        () => {
          if (loop === current) loop = null
          // A command issued between runLoop()'s last check and here (e.g. from a change
          // listener) found this loop still set and joined it: honour its intent now.
          if (!closed && gen === generation && intent.on && (!active || deviceChangePending())) {
            return drive()
          }
          onChange()
          return status()
        },
        (err: unknown) => {
          if (loop === current) {
            loop = null
            if (!closed && gen === generation && !active) {
              intent.on = false
              error = classifyMicError(err)
              restoreAudioSession()
            }
            onChange()
          }
          return status()
        }
      )
      loop = current
    }
    return loop
  }

  function setMuted(muted: boolean): void {
    if (closed) return
    const next = Boolean(muted)
    if (intent.muted === next) return
    intent.muted = next
    for (const track of pendingTracks) track.enabled = !next
    if (active) {
      active.track.enabled = !next
      onLocalStream(active.stream, { isLive: !next })
    }
    onChange()
  }

  function startMic(): Promise<MicStatus> {
    if (closed) return Promise.resolve('off')
    setMuted(false)
    if (intent.on) return loop ?? Promise.resolve(status())
    if (!audio.getUserMedia) {
      error = insecureContextError
      stopReason = null
      onChange()
      return Promise.resolve(status())
    }
    intent.on = true
    error = null
    stopReason = null
    switchAudioSessionForMic()
    const result = drive()
    onChange()
    return result
  }

  return {
    get status() {
      return status()
    },
    get error() {
      return closed ? null : error
    },
    get stopReason() {
      return stopReason
    },
    get deviceId() {
      return reportedDeviceId
    },
    toggleMic() {
      const current = status()
      if (current === 'live' || current === 'muted') {
        setMuted(current === 'live')
        return Promise.resolve(status())
      }
      if (current === 'requesting') return loop!
      return startMic()
    },
    startMic,
    setMuted,
    stopMic() {
      if (closed) return
      const wasOn = intent.on || active !== null
      generation++
      wakeLoop()
      loop = null
      intent.on = false
      intent.muted = false
      stopPendingTracks()
      releaseActive(true)
      restoreAudioSession()
      const changed = wasOn || error !== null
      error = null
      if (wasOn) stopReason = 'stopped'
      if (changed) onChange()
    },
    async switchDevice(deviceId?: string | null) {
      const next = normalizeDeviceIdArg(deviceId)
      if (closed) return 'off'
      const changedDevice = intent.deviceId !== next || intent.exact !== (next !== null)
      intent.deviceId = next
      intent.exact = next !== null
      if (changedDevice) wakeLoop()
      if (!intent.on) {
        const changed = reportedDeviceId !== next || error !== null || stopReason !== null
        reportedDeviceId = next
        error = null
        stopReason = null
        if (changed) onChange()
        return status()
      }
      error = null
      onChange()
      return drive()
    },
    close(roomClosing: boolean) {
      if (closed) return
      closed = true
      offTargetJoin()
      generation++
      wakeLoop()
      loop = null
      intent.on = false
      stopPendingTracks()
      releaseActive(!roomClosing)
      restoreAudioSession()
    }
  }
}
