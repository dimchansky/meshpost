import { isRoomClosed, isRoomStreamRegistered, type Room } from './room.js'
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

/** @internal */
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

  let selectedDeviceId = config.initialDeviceId
  let selectedDeviceExact = config.initialDeviceExact
  let micStatus: MicStatus = 'off'
  let micError: MicError | null = null
  let micStopReason: MicStopReason | null = null
  let closed = false

  let localStream: MediaStream | null = null
  let localTrackCleanups: Array<() => void> = []
  const pendingSwapTracks = new Set<MediaStreamTrack>()
  let micEpoch = 0
  let switchEpoch = 0
  let inFlightSwitches = 0
  let desiredMuted = false
  let inFlightMic: Promise<MicStatus> | null = null
  let swapQueue: Promise<void> = Promise.resolve()

  let audioSessionSwitched = false
  let prevAudioSessionType: string | null = null

  const buildConstraints = (deviceOverride: string | null, exact: boolean) =>
    buildAudioConstraints(baseConstraints, deviceOverride, exact)

  function restoreAudioSession(): void {
    if (!audioSessionSwitched) return
    audioSessionSwitched = false
    const prev = prevAudioSessionType
    prevAudioSessionType = null
    if (prev === null) return
    const session = audio.getAudioSession()
    if (session && session.type === 'play-and-record') {
      try {
        session.type = prev
      } catch {
        // Ignore restricted audioSession writes.
      }
    }
  }

  function switchAudioSessionForMic(): void {
    const session = audio.getAudioSession()
    if (!session || session.type === 'play-and-record') return
    const prev = session.type
    try {
      session.type = 'play-and-record'
      if (session.type === 'play-and-record') {
        audioSessionSwitched = true
        prevAudioSessionType = prev
      }
    } catch {
      // Ignore unsupported audioSession writes.
    }
  }

  function teardownLocalStream(
    detachFromRoom: boolean,
    reason: MicStopReason | null = null
  ): boolean {
    const hadActiveOrPending = Boolean(localStream) || micStatus !== 'off'
    let changed = false
    for (const cleanup of localTrackCleanups) cleanup()
    localTrackCleanups = []
    for (const track of pendingSwapTracks) {
      track.enabled = false
      track.stop()
    }
    pendingSwapTracks.clear()

    if (localStream) {
      const stream = localStream
      localStream = null
      if (detachFromRoom && !isRoomClosed(room)) {
        try {
          room.removeStream(stream, targetPeer)
        } catch {
          // Ignore if room closed concurrently.
        }
      }
      try {
        for (const track of stream.getTracks()) track.stop()
      } catch {
        // Ignore broken custom MediaStream.getTracks() during teardown.
      }
      changed = true
    }
    if (micStatus !== 'off') {
      micStatus = 'off'
      changed = true
    }
    if (micError !== null) {
      micError = null
      changed = true
    }
    if (reason !== null && hadActiveOrPending && micStopReason !== reason) {
      micStopReason = reason
      changed = true
    }
    if (reason === 'stopped') {
      desiredMuted = false
    }
    onLocalStream(null, { isLive: false })
    restoreAudioSession()
    return changed
  }

  function bindLocalTrackEnded(stream: MediaStream): void {
    for (const cleanup of localTrackCleanups) cleanup()
    localTrackCleanups = []
    for (const track of pendingSwapTracks) {
      track.enabled = false
      track.stop()
    }
    pendingSwapTracks.clear()
    const onTrackEnded = () => {
      if (closed || localStream !== stream) return
      const changed = teardownLocalStream(true, 'ended')
      if (changed) onChange()
    }
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', onTrackEnded, { once: true })
      localTrackCleanups.push(() => track.removeEventListener('ended', onTrackEnded))
    }
  }

  function failMic(error: MicError): MicStatus {
    restoreAudioSession()
    micStatus = 'error'
    micError = error
    micStopReason = null
    onChange()
    return closed ? 'off' : micStatus
  }

  function applySoftMute(muted: boolean): void {
    if (closed) return
    const next = Boolean(muted)
    if (!localStream) {
      if (inFlightSwitches > 0) {
        desiredMuted = next
      }
      return
    }
    desiredMuted = next
    const nextStatus: MicStatus = next ? 'muted' : 'live'
    if (micStatus === nextStatus) return
    for (const track of localStream.getAudioTracks()) {
      track.enabled = !next
    }
    for (const track of pendingSwapTracks) {
      track.enabled = !next
    }
    micStatus = nextStatus
    micError = null
    onLocalStream(localStream, { isLive: !next })
    onChange()
  }

  function acquireMic(): Promise<MicStatus> {
    if (closed) return Promise.resolve('off')
    if (inFlightMic) return inFlightMic

    const getUserMedia = audio.getUserMedia
    if (!getUserMedia) {
      return Promise.resolve(
        failMic(
          Object.freeze({
            code: 'insecure-context',
            message: 'Microphone access requires HTTPS or localhost'
          })
        )
      )
    }

    const epoch = ++micEpoch
    desiredMuted = false
    const requestedDeviceId = selectedDeviceId
    const requestedDeviceExact = selectedDeviceExact
    micStatus = 'requesting'
    micError = null
    micStopReason = null
    switchAudioSessionForMic()

    let initialGum: Promise<MediaStream>
    try {
      initialGum = Promise.resolve(
        getUserMedia({
          audio: buildConstraints(requestedDeviceId, requestedDeviceExact)
        })
      )
    } catch (err) {
      initialGum = Promise.reject(err)
    }

    let promise!: Promise<MicStatus>
    const clearInFlight = () => {
      if (inFlightMic === promise) inFlightMic = null
    }

    promise = (async (): Promise<MicStatus> => {
      let stream: MediaStream
      let fellBackToDefault = false
      try {
        stream = await initialGum
      } catch (err) {
        if (closed || epoch !== micEpoch) {
          clearInFlight()
          return 'off'
        }
        const classified = classifyMicError(err)
        if (
          fallbackToDefaultOnNotFound &&
          requestedDeviceId !== null &&
          classified.code === 'not-found'
        ) {
          try {
            stream = await getUserMedia({ audio: buildConstraints(null, false) })
            fellBackToDefault = true
          } catch (fallbackErr) {
            clearInFlight()
            if (closed || epoch !== micEpoch) return 'off'
            return failMic(classifyMicError(fallbackErr))
          }
        } else {
          clearInFlight()
          return failMic(classified)
        }
      }

      if (closed || epoch !== micEpoch || isRoomClosed(room)) {
        try {
          for (const track of stream.getTracks()) track.stop()
        } catch {
          // Ignore broken custom MediaStream.getTracks() during teardown.
        }
        clearInFlight()
        if (!closed && epoch === micEpoch) {
          return failMic(Object.freeze({ code: 'room-closed', message: 'Room is closed' }))
        }
        return 'off'
      }

      try {
        room.addStream(stream, {
          ...(targetPeer !== undefined ? { to: targetPeer } : {}),
          tag: streamTag
        })
      } catch {
        try {
          for (const track of stream.getTracks()) track.stop()
        } catch {
          // Ignore broken custom MediaStream.getTracks() during teardown.
        }
        clearInFlight()
        return failMic(Object.freeze({ code: 'room-closed', message: 'Room is closed' }))
      }

      localStream = stream
      const actualDeviceId = stream.getAudioTracks()[0]?.getSettings?.().deviceId
      const resolvedActual =
        typeof actualDeviceId === 'string' && actualDeviceId.length > 0 ? actualDeviceId : null
      if (fellBackToDefault) {
        selectedDeviceId = resolvedActual
        selectedDeviceExact = false
      } else {
        selectedDeviceId = requestedDeviceId ?? resolvedActual
      }
      micStatus = 'live'
      micError = null
      clearInFlight()

      bindLocalTrackEnded(stream)
      onLocalStream(stream, { isLive: true, rebindAnalyser: true, unlock: true })
      if (!closed && epoch === micEpoch && localStream === stream) {
        onChange()
      }
      return closed ? 'off' : micStatus
    })()

    inFlightMic = promise
    void promise.finally(clearInFlight)
    onChange()
    return promise
  }

  return {
    get status() {
      return micStatus
    },
    get error() {
      return micError
    },
    get stopReason() {
      return micStopReason
    },
    get deviceId() {
      return selectedDeviceId
    },
    toggleMic() {
      if (closed) return Promise.resolve('off')
      if (inFlightMic) return inFlightMic
      if (localStream) {
        applySoftMute(micStatus === 'live')
        return Promise.resolve(micStatus)
      }
      return acquireMic()
    },
    startMic() {
      if (closed) return Promise.resolve('off')
      if (inFlightMic) return inFlightMic
      if (localStream) {
        applySoftMute(false)
        return Promise.resolve(closed ? 'off' : micStatus)
      }
      return acquireMic()
    },
    setMuted: applySoftMute,
    stopMic() {
      if (closed) return
      const wasRequesting = inFlightMic !== null
      micEpoch++
      switchEpoch++
      inFlightMic = null
      const changed = teardownLocalStream(true, 'stopped')
      if (changed || wasRequesting) onChange()
    },
    async switchDevice(deviceId?: string | null) {
      const nextDeviceId = normalizeDeviceIdArg(deviceId)
      if (closed) return 'off'
      if (inFlightMic !== null) {
        micEpoch++
        switchEpoch++
        inFlightMic = null
        selectedDeviceId = nextDeviceId
        selectedDeviceExact = nextDeviceId !== null
        return acquireMic()
      }
      if (!localStream || (micStatus !== 'live' && micStatus !== 'muted')) {
        // Supersede any earlier in-flight switchDevice() so it cannot later auto-publish
        // over this explicit pre-selection in the 'off'/'error' state.
        switchEpoch++
        const hadError = micStatus === 'error' || micError !== null
        const hadStopReason = micStopReason !== null
        const deviceChanged = selectedDeviceId !== nextDeviceId
        selectedDeviceId = nextDeviceId
        selectedDeviceExact = nextDeviceId !== null
        if (hadError) {
          micStatus = 'off'
          micError = null
        }
        if (hadStopReason) micStopReason = null
        if (hadError || hadStopReason || deviceChanged) onChange()
        return micStatus
      }
      const getUserMedia = audio.getUserMedia
      if (!getUserMedia) {
        micError = Object.freeze({
          code: 'insecure-context',
          message: 'Microphone access requires HTTPS or localhost'
        })
        onChange()
        return micStatus
      }
      if (typeof room.replaceStreamTrack !== 'function') {
        throw new TypeError('Room instance does not support replaceStreamTrack')
      }

      const epoch = micEpoch
      const sEpoch = ++switchEpoch
      const isCancelled = () =>
        closed || epoch !== micEpoch || sEpoch !== switchEpoch || isRoomClosed(room)

      inFlightSwitches++
      let switchFinished = false
      const finishSwitch = () => {
        if (switchFinished) return
        switchFinished = true
        inFlightSwitches--
      }
      try {
        let newStream: MediaStream
        try {
          newStream = await getUserMedia({
            audio: buildConstraints(nextDeviceId, nextDeviceId !== null)
          })
        } catch (err) {
          finishSwitch()
          if (closed) return 'off'
          if (epoch !== micEpoch || sEpoch !== switchEpoch) return micStatus
          micError = classifyMicError(err)
          onChange()
          return closed ? 'off' : micStatus
        }

        if (isCancelled()) {
          finishSwitch()
          for (const t of newStream.getTracks()) t.stop()
          return closed ? 'off' : micStatus
        }

        let resultStatus: MicStatus = micStatus
        const runSwap = swapQueue.then(async () => {
          if (isCancelled()) {
            for (const t of newStream.getTracks()) t.stop()
            resultStatus = closed ? 'off' : micStatus
            return
          }
          const audioTracks = newStream.getAudioTracks()
          const newTrack = audioTracks[0]
          for (const extra of newStream.getTracks()) {
            if (extra !== newTrack) extra.stop()
          }
          if (!newTrack) {
            resultStatus = micStatus
            return
          }

          // If an intermediate track ended while this newer switchDevice() was in flight (without
          // an explicit stopMic()/close(), so micEpoch is unchanged), localStream was torn down to
          // null. Publish this newly acquired working stream directly so the latest device selection
          // succeeds instead of leaving the mic stuck in 'off'.
          if (!localStream) {
            if (newTrack.readyState === 'ended') {
              try {
                newTrack.stop()
              } catch {}
              resultStatus = micStatus
              return
            }
            newTrack.enabled = !desiredMuted
            switchAudioSessionForMic()
            try {
              room.addStream(newStream, {
                ...(targetPeer !== undefined ? { to: targetPeer } : {}),
                tag: streamTag
              })
            } catch (err) {
              try {
                newTrack.stop()
              } catch {}
              finishSwitch()
              resultStatus = failMic(classifyMicError(err))
              return
            }
            localStream = newStream
            const actualDeviceId = newTrack.getSettings?.().deviceId
            selectedDeviceId =
              nextDeviceId ??
              (typeof actualDeviceId === 'string' && actualDeviceId.length > 0
                ? actualDeviceId
                : null)
            selectedDeviceExact = nextDeviceId !== null
            micStatus = desiredMuted ? 'muted' : 'live'
            micError = null
            micStopReason = null
            finishSwitch()
            bindLocalTrackEnded(newStream)
            onLocalStream(newStream, { isLive: !desiredMuted, rebindAnalyser: true, unlock: true })
            if (!closed && epoch === micEpoch && localStream === newStream) {
              onChange()
            }
            resultStatus = closed ? 'off' : micStatus
            return
          }

          const targetStream = localStream
          const oldTrack = targetStream.getAudioTracks()[0]
          if (!oldTrack) {
            newTrack.stop()
            resultStatus = micStatus
            return
          }
          newTrack.enabled = micStatus === 'live'
          pendingSwapTracks.add(newTrack)
          for (const cleanup of localTrackCleanups) cleanup()
          localTrackCleanups = []

          try {
            await room.replaceStreamTrack(targetStream, oldTrack, newTrack)
          } catch (err) {
            pendingSwapTracks.delete(newTrack)
            const stillRegistered = isRoomStreamRegistered(room, targetStream, targetPeer)
            let hasOldTrack = false
            let hasNewTrack = false
            let hasLiveAudioTrack = false
            let hasEndedAudioTrack = false
            try {
              const tracksNow = targetStream.getTracks()
              hasOldTrack = tracksNow.includes(oldTrack)
              hasNewTrack = tracksNow.includes(newTrack)
              const audioNow = targetStream.getAudioTracks()
              hasLiveAudioTrack = audioNow.some((t) => t.readyState !== 'ended')
              hasEndedAudioTrack = audioNow.length > 0 && !hasLiveAudioTrack
            } catch {
              hasOldTrack = false
              hasNewTrack = false
              hasLiveAudioTrack = false
              hasEndedAudioTrack = false
            }

            if (!closed && epoch === micEpoch && localStream === targetStream) {
              if (!stillRegistered || (!hasLiveAudioTrack && !hasEndedAudioTrack)) {
                // Room unregistered the corrupted publication (or local stream lost its audio track):
                // tear down local mic state, stop all captured tracks, and transition to 'error' so
                // callers see the mic is no longer publishing and can call startMic() again cleanly.
                teardownLocalStream(stillRegistered, null)
                if (!hasOldTrack) {
                  try {
                    oldTrack.stop()
                  } catch {}
                }
                if (!hasNewTrack) {
                  try {
                    newTrack.stop()
                  } catch {}
                }
                finishSwitch()
                failMic(classifyMicError(err))
              } else if (hasEndedAudioTrack) {
                // The restored original track ended while replaceStreamTrack() was in flight and
                // localTrackCleanups was detached: run the standard hardware-ended transition so
                // callers leave 'live'/'muted', clear the stream, and can re-acquire via startMic().
                teardownLocalStream(true, 'ended')
                if (!hasOldTrack) {
                  try {
                    oldTrack.stop()
                  } catch {}
                }
                if (!hasNewTrack) {
                  try {
                    newTrack.stop()
                  } catch {}
                }
                finishSwitch()
                onChange()
              } else {
                if (!hasOldTrack) {
                  try {
                    oldTrack.stop()
                  } catch {}
                }
                try {
                  newTrack.stop()
                } catch {}
                bindLocalTrackEnded(targetStream)
                if (sEpoch === switchEpoch || micError === null) {
                  micError = classifyMicError(err)
                }
                finishSwitch()
                onChange()
              }
            } else {
              if (!stillRegistered || !hasOldTrack) {
                try {
                  oldTrack.stop()
                } catch {}
              }
              try {
                newTrack.stop()
              } catch {}
            }
            resultStatus = closed ? 'off' : micStatus
            return
          }

          pendingSwapTracks.delete(newTrack)
          // oldTrack has been removed from targetStream; always release hardware even if cancelled mid-await.
          oldTrack.stop()

          if (closed || epoch !== micEpoch || localStream !== targetStream) {
            newTrack.enabled = false
            newTrack.stop()
            resultStatus = closed ? 'off' : micStatus
            return
          }
          // Re-apply current mute state in case mute/unmute toggled concurrently with swap completion.
          newTrack.enabled = micStatus === 'live'

          // Always verify newTrack is still live even when a newer switchDevice() bumped switchEpoch:
          // that newer request may fail getUserMedia() and never enter swapQueue, so skipping this
          // check would strand the controller in 'live' with an ended track.
          if (newTrack.readyState === 'ended') {
            teardownLocalStream(true, 'ended')
            finishSwitch()
            onChange()
            resultStatus = closed ? 'off' : micStatus
            return
          }

          // Track B is now the live track in targetStream and on the wire; always rebind listeners,
          // update the analyser, and record its actual deviceId even if a newer switchDevice() is
          // pending or already failed getUserMedia(). Only clear micError if no newer request exists
          // so a newer request's getUserMedia() error (e.g. NotFoundError) is preserved.
          const actualDeviceId = newTrack.getSettings?.().deviceId
          selectedDeviceId =
            nextDeviceId ??
            (typeof actualDeviceId === 'string' && actualDeviceId.length > 0
              ? actualDeviceId
              : null)
          selectedDeviceExact = nextDeviceId !== null
          if (sEpoch === switchEpoch) {
            micError = null
          }
          finishSwitch()
          bindLocalTrackEnded(targetStream)
          onLocalStream(targetStream, { isLive: micStatus === 'live', rebindAnalyser: true })
          onChange()
          resultStatus = closed ? 'off' : micStatus
        })
        swapQueue = runSwap.catch(() => {})
        await runSwap
        return resultStatus
      } finally {
        finishSwitch()
      }
    },
    close(roomClosing: boolean) {
      if (closed) return
      closed = true
      micEpoch++
      switchEpoch++
      inFlightMic = null
      teardownLocalStream(!roomClosing, 'stopped')
    }
  }
}
