import {
  getRoomRemoteStreams,
  isRoomClosed,
  onRoomClose,
  type ListenOptions,
  type Room
} from './room.js'

/** Current state of the local microphone managed by `createVoice()`. */
export type MicStatus = 'off' | 'requesting' | 'live' | 'muted' | 'error'

/** Structured error codes describing why local microphone capture failed. */
export type MicErrorCode =
  | 'permission-denied'
  | 'not-found'
  | 'in-use'
  | 'insecure-context'
  | 'room-closed'
  | 'unknown'

/** Structured microphone capture error exposed on `voice.micError`. */
export interface MicError {
  readonly code: MicErrorCode
  readonly message: string
}

/** Immutable state snapshot emitted by `voice.getSnapshot()` and `voice.onChange()`. */
export interface VoiceSnapshot {
  readonly micStatus: MicStatus
  readonly micError: MicError | null
  readonly autoplayBlocked: boolean
  readonly deafened: boolean
  readonly volume: number
  readonly selfSpeaking: boolean
  readonly remotePeers: readonly string[]
  readonly speakingPeers: readonly string[]
}

/** Configuration options for `createVoice()`. */
export interface VoiceOptions {
  /** Initial playback volume for incoming peer audio (`0` to `1`). @default 1 */
  volume?: number
  /** Start with incoming peer audio muted locally (`audio.muted = true`). @default false */
  deafened?: boolean
  /**
   * Custom audio track constraints passed to `getUserMedia`.
   * @default { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
   */
  audioConstraints?: MediaTrackConstraints | true
  /** Automatically attach global capture-phase gesture & visibility listeners to unlock blocked playback. @default true */
  autoUnlock?: boolean
  /** Enable shared lazy AudioContext + AnalyserNode speaking detection (`selfSpeaking` & `speakingPeers`). @default true */
  speakingDetection?: boolean
  /** RMS amplitude threshold (`0` to `1`) for speaking detection. @default 0.03 */
  speakingThreshold?: number
  /** Polling interval in milliseconds (`50` to `60000`) for speaking detection. @default 180 */
  speakingIntervalMs?: number
  /** Optional target peer ID scoping outgoing microphone audio only (`room.addStream(stream, to)`). Incoming audio from all peers still plays. */
  to?: string
}

/** Headless P2P voice chat controller built on top of a `Room`. */
export interface Voice extends VoiceSnapshot {
  /** Return an immutable snapshot of all current voice states. */
  getSnapshot(): VoiceSnapshot
  /**
   * Acquire microphone on first call (`'off' | 'error'` -> `'requesting'` -> `'live'`),
   * or toggle instant soft-mute (`track.enabled`) without WebRTC renegotiation (`'live'` <-> `'muted'`).
   * Concurrent calls while `'requesting'` coalesce onto the in-flight request. Resolves to `'off'` if closed.
   */
  toggleMic(): Promise<MicStatus>
  /**
   * Acquire microphone if not active, or unmute if currently soft-muted.
   * Concurrent calls while `'requesting'` coalesce onto the in-flight request. Resolves to `'off'` if closed.
   */
  startMic(): Promise<MicStatus>
  /** Soft-mute (`true`) or unmute (`false`) an already-acquired local microphone (`'live' | 'muted'`). No-op otherwise. */
  setMuted(muted: boolean): void
  /** Detach local stream from the room (`room.removeStream`), cancel any in-flight `getUserMedia`, and stop hardware microphone tracks (`track.stop()`). */
  stopMic(): void
  /** Set playback volume (`0` to `1`, clamped) on all current and future remote `<audio>` elements. */
  setVolume(volume: number): void
  /** Mute (`true`) or unmute (`false`) all incoming remote `<audio>` elements locally. Unmuting also triggers `unlockAudio()`. */
  setDeafened(deafened: boolean): void
  /** Manually trigger synchronous `AudioContext.resume()` + `audio.play()` retry. */
  unlockAudio(): void
  /** Subscribe to any state change in `VoiceSnapshot`. Supports `ListenOptions` (`{ once, signal }`). */
  onChange(fn: (snapshot: VoiceSnapshot) => void, options?: ListenOptions): () => void
  /** Release microphone tracks, remove hidden `<audio>` elements, close `AudioContext`, restore `audioSession`, and detach all listeners. */
  close(): void
}

interface AudioSessionLike {
  type: string
}

interface NavigatorWithAudioSession {
  readonly audioSession?: AudioSessionLike
}

interface AudioContextWithInterrupted extends Omit<AudioContext, 'state'> {
  readonly state: AudioContextState | 'interrupted'
}

interface MeterEntry {
  source?: MediaStreamAudioSourceNode
  analyser?: AnalyserNode
  data?: Uint8Array<ArrayBuffer>
}

interface RemoteStreamEntry extends MeterEntry {
  audio: HTMLAudioElement
  blocked: boolean
}

const defaultAudioConstraints: MediaTrackConstraints = Object.freeze({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true
})

const gestureEvents = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'] as const
const captureOpts: AddEventListenerOptions = { capture: true }
const maxRemoteStreamsPerPeer = 4
const minSpeakingIntervalMs = 50
const maxSpeakingIntervalMs = 60_000
const defaultSpeakingThreshold = 0.03
const defaultSpeakingIntervalMs = 180

function isAudioCtxPaused(ctx: AudioContextWithInterrupted | null): boolean {
  return ctx !== null && ctx.state !== 'running' && ctx.state !== 'closed'
}

function getIosAudioSession(): AudioSessionLike | null {
  if (typeof navigator === 'undefined') return null
  const session = (navigator as unknown as NavigatorWithAudioSession).audioSession
  return session && typeof session === 'object' && typeof session.type === 'string' ? session : null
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
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return Object.freeze({
      code: 'not-found',
      message: 'No microphone device found'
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

function listeners<T extends unknown[]>() {
  type Entry = { fn: (...args: T) => void; once: boolean; off: () => void }
  const entries = new Set<Entry>()
  let closed = false
  return {
    add(fn: (...args: T) => void, options?: ListenOptions) {
      const signal = options?.signal
      if (closed || signal?.aborted) return () => {}
      const entry: Entry = {
        fn,
        once: Boolean(options?.once),
        off() {
          if (!entries.delete(entry)) return
          signal?.removeEventListener('abort', entry.off)
        }
      }
      entries.add(entry)
      signal?.addEventListener('abort', entry.off, { once: true })
      return entry.off
    },
    fire(...args: T) {
      for (const entry of [...entries]) {
        if (!entries.has(entry)) continue
        if (entry.once) entry.off()
        try {
          entry.fn(...args)
        } catch (error) {
          globalThis.reportError?.(error)
        }
      }
    },
    clear() {
      closed = true
      for (const entry of [...entries]) entry.off()
    }
  }
}

function applyAudioVolume(audio: HTMLAudioElement, volume: number): void {
  try {
    audio.volume = volume
  } catch {
    // Ignore read-only volume property on certain iOS WebKit builds.
  }
}

/**
 * Create a headless P2P voice chat controller attached to a `Room`.
 *
 * Automatically plays incoming peer audio streams, manages local microphone capture with instant
 * soft-mute (`track.enabled`) vs full hardware release, tracks speaking peers via a shared lazy
 * `AudioContext`, and handles browser Autoplay Policy & iOS Safari audio unlocking.
 */
export function createVoice(room: Room, options?: VoiceOptions): Voice {
  if (
    !room ||
    typeof room !== 'object' ||
    typeof room.onPeerStream !== 'function' ||
    typeof room.onPeerStreamEnd !== 'function' ||
    typeof room.addStream !== 'function' ||
    typeof room.removeStream !== 'function'
  ) {
    throw new TypeError('Expected a valid Room instance')
  }

  const initialVolume = options?.volume ?? 1
  if (
    typeof initialVolume !== 'number' ||
    !Number.isFinite(initialVolume) ||
    initialVolume < 0 ||
    initialVolume > 1
  ) {
    throw new RangeError('Expected volume between 0 and 1')
  }

  const speakingThreshold = options?.speakingThreshold ?? defaultSpeakingThreshold
  if (
    typeof speakingThreshold !== 'number' ||
    !Number.isFinite(speakingThreshold) ||
    speakingThreshold < 0 ||
    speakingThreshold > 1
  ) {
    throw new RangeError('Expected speakingThreshold between 0 and 1')
  }

  const speakingIntervalMs = options?.speakingIntervalMs ?? defaultSpeakingIntervalMs
  if (
    !Number.isSafeInteger(speakingIntervalMs) ||
    speakingIntervalMs < minSpeakingIntervalMs ||
    speakingIntervalMs > maxSpeakingIntervalMs
  ) {
    throw new RangeError('Expected a safe integer speakingIntervalMs between 50 and 60000')
  }

  const rawConstraints = options?.audioConstraints
  if (
    rawConstraints !== undefined &&
    rawConstraints !== true &&
    (typeof rawConstraints !== 'object' || rawConstraints === null || Array.isArray(rawConstraints))
  ) {
    throw new TypeError('Expected audioConstraints to be true or a MediaTrackConstraints object')
  }
  const resolvedConstraints: MediaTrackConstraints | boolean =
    rawConstraints === undefined
      ? { ...defaultAudioConstraints }
      : rawConstraints === true
        ? true
        : { ...rawConstraints }

  const targetPeer = options?.to
  if (targetPeer !== undefined && typeof targetPeer !== 'string') {
    throw new TypeError('Expected target peer ID to be a string')
  }

  const autoUnlock = options?.autoUnlock !== false
  const speakingDetection = options?.speakingDetection !== false

  let volume = initialVolume
  let deafened = Boolean(options?.deafened)
  let micStatus: MicStatus = 'off'
  let micError: MicError | null = null
  let autoplayBlocked = false
  let selfSpeaking = false
  let closed = false

  let localStream: MediaStream | null = null
  let localMeter: MeterEntry | null = null
  let localTrackCleanups: Array<() => void> = []
  let micEpoch = 0
  let inFlightMic: Promise<MicStatus> | null = null

  let audioSessionSwitched = false
  let prevAudioSessionType: string | null = null

  let audioCtx: AudioContextWithInterrupted | null = null
  let silentSink: GainNode | null = null
  let meterTimer: ReturnType<typeof setInterval> | undefined
  let gestureListenersAttached = false
  let visibilityListenerAttached = false

  const remotePeers = new Map<string, Map<string, RemoteStreamEntry>>()
  const speakingPeers = new Set<string>()
  const changes = listeners<[VoiceSnapshot]>()

  function buildSnapshot(): VoiceSnapshot {
    return Object.freeze({
      micStatus,
      micError,
      autoplayBlocked,
      deafened,
      volume,
      selfSpeaking,
      remotePeers: Object.freeze([...remotePeers.keys()]),
      speakingPeers: Object.freeze([...speakingPeers])
    })
  }

  function emitChange(): void {
    if (closed) return
    changes.fire(buildSnapshot())
  }

  function restoreAudioSession(): void {
    if (!audioSessionSwitched) return
    audioSessionSwitched = false
    const prev = prevAudioSessionType
    prevAudioSessionType = null
    if (prev === null) return
    const session = getIosAudioSession()
    if (session && session.type === 'play-and-record') {
      try {
        session.type = prev
      } catch {
        // Ignore restricted audioSession writes.
      }
    }
  }

  function switchAudioSessionForMic(): void {
    const session = getIosAudioSession()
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

  function hasBlockedRemoteAudio(): boolean {
    for (const streams of remotePeers.values()) {
      for (const entry of streams.values()) {
        if (entry.blocked || entry.audio.paused) return true
      }
    }
    return false
  }

  function attachGestureListeners(): void {
    if (!autoUnlock || closed || gestureListenersAttached || typeof window === 'undefined') return
    gestureListenersAttached = true
    for (const type of gestureEvents) {
      window.addEventListener(type, unlockAudio, captureOpts)
    }
  }

  function detachGestureListeners(): void {
    if (!gestureListenersAttached || typeof window === 'undefined') return
    gestureListenersAttached = false
    for (const type of gestureEvents) {
      window.removeEventListener(type, unlockAudio, captureOpts)
    }
  }

  function markAutoplayBlocked(): void {
    if (closed) return
    const changed = !autoplayBlocked
    autoplayBlocked = true
    attachGestureListeners()
    if (changed) emitChange()
  }

  function reconcileUnlockState(): void {
    if (closed) return
    let changed = false
    if (autoplayBlocked && !hasBlockedRemoteAudio()) {
      autoplayBlocked = false
      changed = true
    }
    if (!autoplayBlocked && !isAudioCtxPaused(audioCtx)) {
      detachGestureListeners()
    }
    if (changed) emitChange()
  }

  function tryPlayEntry(peerId: string, streamId: string, entry: RemoteStreamEntry): void {
    let playPromise: Promise<void> | undefined
    try {
      playPromise = entry.audio.play()
    } catch {
      return
    }
    if (!playPromise || typeof playPromise.then !== 'function') return
    void playPromise
      .then(() => {
        if (closed || remotePeers.get(peerId)?.get(streamId) !== entry) return
        entry.blocked = false
        reconcileUnlockState()
      })
      .catch((err: unknown) => {
        if (closed || remotePeers.get(peerId)?.get(streamId) !== entry) return
        const name =
          err && typeof err === 'object' && 'name' in err
            ? String((err as { name: unknown }).name)
            : ''
        if (name !== 'NotAllowedError') return
        entry.blocked = true
        markAutoplayBlocked()
      })
  }

  // Never gate on an in-flight boolean or await audioCtx.resume(): on iOS Safari,
  // pointerdown is not a media activation gesture and leaves audioCtx.resume()
  // pending forever until a subsequent touchend/pointerup/click calls resume() again.
  function unlockAudio(): void {
    if (closed) return
    if (isAudioCtxPaused(audioCtx)) {
      void audioCtx!
        .resume()
        .then(() => reconcileUnlockState())
        .catch(() => {})
    }
    let attemptedPlay = false
    for (const [peerId, streams] of remotePeers) {
      for (const [streamId, entry] of streams) {
        if (entry.audio.paused) {
          attemptedPlay = true
          tryPlayEntry(peerId, streamId, entry)
        }
      }
    }
    if (!attemptedPlay) {
      reconcileUnlockState()
    }
  }

  function isAnalyserActive(entry: MeterEntry | null): boolean {
    if (!entry?.analyser || !entry.data) return false
    entry.analyser.getByteTimeDomainData(entry.data)
    let sum = 0
    for (let i = 0; i < entry.data.length; i++) {
      const d = (entry.data[i]! - 128) / 128
      sum += d * d
    }
    return Math.sqrt(sum / entry.data.length) > speakingThreshold
  }

  function ensureMeter(): void {
    if (!speakingDetection || closed || meterTimer !== undefined) return
    if (remotePeers.size === 0 && !localMeter) return
    meterTimer = setInterval(() => {
      if (closed) return
      let changed = false
      for (const [peerId, streams] of remotePeers) {
        let active = false
        for (const entry of streams.values()) {
          if (isAnalyserActive(entry)) {
            active = true
            break
          }
        }
        const was = speakingPeers.has(peerId)
        if (active && !was) {
          speakingPeers.add(peerId)
          changed = true
        } else if (!active && was) {
          speakingPeers.delete(peerId)
          changed = true
        }
      }

      const nextSelf = micStatus === 'live' && isAnalyserActive(localMeter)
      if (nextSelf !== selfSpeaking) {
        selfSpeaking = nextSelf
        changed = true
      }

      if (changed) emitChange()
    }, speakingIntervalMs)
  }

  function stopMeterIfEmpty(): void {
    if (remotePeers.size === 0) {
      speakingPeers.clear()
      autoplayBlocked = false
      if (!isAudioCtxPaused(audioCtx)) {
        detachGestureListeners()
      }
    }
    if (remotePeers.size > 0 || localMeter) return
    if (meterTimer !== undefined) {
      clearInterval(meterTimer)
      meterTimer = undefined
    }
    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      silentSink?.disconnect()
      silentSink = null
      ;(ctx as unknown as AudioContext).onstatechange = null
      void ctx.close().catch(() => {})
    }
    detachGestureListeners()
  }

  function createAnalyser(stream: MediaStream): MeterEntry {
    if (!speakingDetection || typeof AudioContext !== 'function') return {}
    try {
      if (!audioCtx) {
        const rawCtx = new AudioContext()
        const ctx = rawCtx as unknown as AudioContextWithInterrupted
        rawCtx.onstatechange = () => {
          if (closed || audioCtx !== ctx) return
          if (isAudioCtxPaused(ctx)) attachGestureListeners()
          else reconcileUnlockState()
        }
        const gain = rawCtx.createGain()
        gain.gain.value = 0
        gain.connect(rawCtx.destination)
        audioCtx = ctx
        silentSink = gain
      }
      if (isAudioCtxPaused(audioCtx)) {
        void audioCtx.resume().catch(() => {})
        attachGestureListeners()
      }
      const rawCtx = audioCtx as unknown as AudioContext
      const source = rawCtx.createMediaStreamSource(stream)
      const analyser = rawCtx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      if (silentSink) analyser.connect(silentSink)
      return { source, analyser, data: new Uint8Array(analyser.fftSize) }
    } catch {
      return {}
    }
  }

  function teardownLocalStream(detachFromRoom: boolean): boolean {
    let changed = false
    for (const cleanup of localTrackCleanups) cleanup()
    localTrackCleanups = []

    if (localMeter) {
      localMeter.source?.disconnect()
      localMeter.analyser?.disconnect()
      localMeter = null
    }
    if (selfSpeaking) {
      selfSpeaking = false
      changed = true
    }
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
      for (const track of stream.getTracks()) track.stop()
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
    restoreAudioSession()
    stopMeterIfEmpty()
    return changed
  }

  function acquireMic(): Promise<MicStatus> {
    if (closed) return Promise.resolve('off')
    if (inFlightMic) return inFlightMic

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      micStatus = 'error'
      micError = Object.freeze({
        code: 'insecure-context',
        message: 'Microphone access requires HTTPS or localhost'
      })
      emitChange()
      return Promise.resolve('error')
    }

    const epoch = ++micEpoch
    micStatus = 'requesting'
    micError = null
    emitChange()
    if (closed || epoch !== micEpoch) return Promise.resolve('off')

    switchAudioSessionForMic()

    const promise = (async (): Promise<MicStatus> => {
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: resolvedConstraints })
      } catch (err) {
        if (closed || epoch !== micEpoch) return 'off'
        restoreAudioSession()
        micStatus = 'error'
        micError = classifyMicError(err)
        emitChange()
        return 'error'
      }

      if (closed || epoch !== micEpoch || isRoomClosed(room)) {
        for (const track of stream.getTracks()) track.stop()
        if (!closed && epoch === micEpoch) {
          restoreAudioSession()
          micStatus = 'error'
          micError = Object.freeze({
            code: 'room-closed',
            message: 'Room is closed'
          })
          emitChange()
          return 'error'
        }
        return 'off'
      }

      try {
        room.addStream(stream, targetPeer)
      } catch {
        restoreAudioSession()
        for (const track of stream.getTracks()) track.stop()
        micStatus = 'error'
        micError = Object.freeze({
          code: 'room-closed',
          message: 'Room is closed'
        })
        emitChange()
        return 'error'
      }

      localStream = stream
      micStatus = 'live'
      micError = null

      const onTrackEnded = () => {
        if (closed || localStream !== stream) return
        const changed = teardownLocalStream(true)
        if (changed) emitChange()
      }
      localTrackCleanups = []
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', onTrackEnded, { once: true })
        localTrackCleanups.push(() => track.removeEventListener('ended', onTrackEnded))
      }

      const meter = createAnalyser(stream)
      localMeter = meter.analyser ? meter : null
      ensureMeter()
      unlockAudio()
      emitChange()
      return 'live'
    })()

    inFlightMic = promise
    void promise.finally(() => {
      if (inFlightMic === promise) {
        inFlightMic = null
      }
    })
    return promise
  }

  function teardownRemoteEntry(entry: RemoteStreamEntry): void {
    entry.source?.disconnect()
    entry.analyser?.disconnect()
    try {
      entry.audio.pause()
    } catch {
      // Ignore non-standard audio element implementations.
    }
    entry.audio.srcObject = null
    entry.audio.remove()
  }

  function addRemoteStream(peerId: string, stream: MediaStream): void {
    if (closed || typeof document === 'undefined' || !document.body) return
    if (!stream || typeof stream.getAudioTracks !== 'function') return
    if (stream.getAudioTracks().length === 0) return

    let byPeer = remotePeers.get(peerId)
    if (!byPeer) {
      byPeer = new Map()
      remotePeers.set(peerId, byPeer)
    }
    if (byPeer.has(stream.id)) return
    if (byPeer.size >= maxRemoteStreamsPerPeer) return

    const audio = document.createElement('audio')
    audio.autoplay = true
    audio.setAttribute('playsinline', '')
    audio.hidden = true
    audio.muted = deafened
    applyAudioVolume(audio, volume)
    audio.srcObject = stream
    document.body.append(audio)

    const meter = createAnalyser(stream)
    const entry: RemoteStreamEntry = { audio, blocked: false, ...meter }
    byPeer.set(stream.id, entry)

    const onPlaybackAccepted = () => {
      if (closed || remotePeers.get(peerId)?.get(stream.id) !== entry || entry.audio.paused) return
      entry.blocked = false
      reconcileUnlockState()
    }
    audio.addEventListener('play', onPlaybackAccepted)
    audio.addEventListener('playing', onPlaybackAccepted)

    tryPlayEntry(peerId, stream.id, entry)
    ensureMeter()
    emitChange()
  }

  function removeRemoteStream(peerId: string, stream: MediaStream): void {
    if (closed) return
    const byPeer = remotePeers.get(peerId)
    const entry = byPeer?.get(stream.id)
    if (!entry || !byPeer) return

    teardownRemoteEntry(entry)
    byPeer.delete(stream.id)
    if (byPeer.size === 0) {
      remotePeers.delete(peerId)
      speakingPeers.delete(peerId)
    }
    stopMeterIfEmpty()
    reconcileUnlockState()
    emitChange()
  }

  const onVisibilityChange = () => {
    if (closed || typeof document === 'undefined' || document.visibilityState !== 'visible') return
    if (isAudioCtxPaused(audioCtx)) {
      void audioCtx!
        .resume()
        .then(() => reconcileUnlockState())
        .catch(() => {})
      attachGestureListeners()
    }
    for (const [peerId, streams] of remotePeers) {
      for (const [streamId, entry] of streams) {
        if (entry.audio.paused) {
          tryPlayEntry(peerId, streamId, entry)
        }
      }
    }
  }

  function closeInternal(roomClosing: boolean): void {
    if (closed) return
    closed = true
    micEpoch++
    inFlightMic = null

    offStream()
    offStreamEnd()
    offRoomClose()
    if (visibilityListenerAttached && typeof document !== 'undefined') {
      visibilityListenerAttached = false
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    detachGestureListeners()

    teardownLocalStream(!roomClosing)

    for (const byPeer of remotePeers.values()) {
      for (const entry of byPeer.values()) {
        teardownRemoteEntry(entry)
      }
    }
    remotePeers.clear()
    speakingPeers.clear()
    autoplayBlocked = false
    stopMeterIfEmpty()
    changes.clear()
  }

  let offStream = () => {}
  let offStreamEnd = () => {}
  let offRoomClose = () => {}

  if (isRoomClosed(room)) {
    closed = true
    changes.clear()
  } else {
    offStream = room.onPeerStream(addRemoteStream)
    offStreamEnd = room.onPeerStreamEnd(removeRemoteStream)
    offRoomClose = onRoomClose(room, () => closeInternal(true))

    if (autoUnlock && typeof document !== 'undefined') {
      visibilityListenerAttached = true
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    for (const [peerId, stream] of getRoomRemoteStreams(room)) {
      addRemoteStream(peerId, stream)
    }
  }

  return {
    get micStatus() {
      return micStatus
    },
    get micError() {
      return micError
    },
    get autoplayBlocked() {
      return autoplayBlocked
    },
    get deafened() {
      return deafened
    },
    get volume() {
      return volume
    },
    get selfSpeaking() {
      return selfSpeaking
    },
    get remotePeers() {
      return Object.freeze([...remotePeers.keys()])
    },
    get speakingPeers() {
      return Object.freeze([...speakingPeers])
    },
    getSnapshot: buildSnapshot,
    toggleMic(): Promise<MicStatus> {
      if (closed) return Promise.resolve('off')
      if (inFlightMic) return inFlightMic
      if (localStream) {
        const nextMuted = micStatus === 'live'
        for (const track of localStream.getAudioTracks()) {
          track.enabled = !nextMuted
        }
        micStatus = nextMuted ? 'muted' : 'live'
        micError = null
        if (nextMuted) selfSpeaking = false
        emitChange()
        return Promise.resolve(micStatus)
      }
      return acquireMic()
    },
    startMic(): Promise<MicStatus> {
      if (closed) return Promise.resolve('off')
      if (inFlightMic) return inFlightMic
      if (localStream) {
        if (micStatus === 'muted') {
          for (const track of localStream.getAudioTracks()) {
            track.enabled = true
          }
          micStatus = 'live'
          micError = null
          emitChange()
        }
        return Promise.resolve('live')
      }
      return acquireMic()
    },
    setMuted(muted: boolean): void {
      if (closed || !localStream) return
      const next = Boolean(muted)
      const nextStatus: MicStatus = next ? 'muted' : 'live'
      if (micStatus === nextStatus) return
      for (const track of localStream.getAudioTracks()) {
        track.enabled = !next
      }
      micStatus = nextStatus
      micError = null
      if (next) selfSpeaking = false
      emitChange()
    },
    stopMic(): void {
      if (closed) return
      const wasRequesting = inFlightMic !== null
      micEpoch++
      inFlightMic = null
      const changed = teardownLocalStream(true)
      if (changed || wasRequesting) emitChange()
    },
    setVolume(nextVolume: number): void {
      if (typeof nextVolume !== 'number' || !Number.isFinite(nextVolume)) {
        throw new RangeError('Expected a finite volume')
      }
      if (closed) return
      const clamped = Math.max(0, Math.min(1, nextVolume))
      if (clamped === volume) return
      volume = clamped
      for (const byPeer of remotePeers.values()) {
        for (const entry of byPeer.values()) {
          applyAudioVolume(entry.audio, clamped)
        }
      }
      emitChange()
    },
    setDeafened(nextDeafened: boolean): void {
      if (closed) return
      const next = Boolean(nextDeafened)
      if (next === deafened) return
      deafened = next
      for (const byPeer of remotePeers.values()) {
        for (const entry of byPeer.values()) {
          entry.audio.muted = next
        }
      }
      if (!next) unlockAudio()
      emitChange()
    },
    unlockAudio,
    onChange(fn, listenOpts) {
      return changes.add(fn, listenOpts)
    },
    close(): void {
      closeInternal(false)
    }
  }
}
