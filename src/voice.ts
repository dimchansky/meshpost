import { bindAbort, createListeners } from './listeners.js'
import {
  getRoomRemoteStreams,
  isRoomClosed,
  onRoomClose,
  type ListenOptions,
  type PeerStreamMeta,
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
  readonly deviceId: string | null
  readonly autoplayBlocked: boolean
  readonly deafened: boolean
  readonly volume: number
  readonly selfSpeaking: boolean
  readonly remotePeers: readonly string[]
  /** Remote peer IDs whose incoming audio currently exceeds `speakingThreshold` (independent of `deafened` / `mutedPeers`). */
  readonly speakingPeers: readonly string[]
  readonly mutedPeers: readonly string[]
  /** Sparse map of overridden per-peer playback volumes (`!== 1`). Peers absent from this map default to `1`. */
  readonly peerVolumes: Readonly<Record<string, number>>
}

/** Audio input device descriptor returned by `listAudioInputs()` and `onAudioInputsChange()`. */
export interface AudioInputDevice {
  readonly deviceId: string
  readonly label: string
  readonly groupId: string
}

/** Configuration options for `createVoice()`. */
export interface VoiceOptions {
  /** Initial playback volume for incoming peer audio (`0` to `1`). @default 1 */
  volume?: number
  /** Start with incoming peer audio muted locally (`audio.muted = true`). @default false */
  deafened?: boolean
  /**
   * Preferred local microphone `deviceId` (or `null` / `''` for system default).
   * Takes precedence over `audioConstraints.deviceId` without overwriting `defaultAudioConstraints`.
   */
  deviceId?: string | null
  /**
   * When `true` and initial microphone acquisition (`toggleMic()` / `startMic()`) fails with `'not-found'`
   * for a non-null `deviceId` (e.g. an unplugged saved USB headset), automatically retry once using
   * the system default microphone within the same request (no `'error'` flash).
   * Does not auto-fallback during an explicit live `switchDevice(brokenId)` call.
   * @default false
   */
  fallbackToDefaultOnNotFound?: boolean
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
  /** Optional target peer ID scoping outgoing microphone audio only (`room.addStream(stream, { to })`). Incoming audio from all peers still plays. */
  to?: string
  /**
   * Stream tag attached to outgoing microphone streams and matched on incoming streams.
   * Incoming audio streams whose `meta.tag` equals `streamTag` (or is `undefined` when
   * `strictStreamTag` is `false`) are played; streams tagged with another value (e.g. `'screen'`) are ignored.
   * @default 'voice'
   */
  streamTag?: string
  /**
   * When `true`, ignore untagged (`meta.tag === undefined`) incoming audio streams as well.
   * @default false
   */
  strictStreamTag?: boolean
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
  /**
   * Select or hot-swap the local microphone input device (`deviceId`, or `null`/`undefined`/`''` for system default).
   * When `'live'` or `'muted'`, swaps the active track via `room.replaceStreamTrack()` without SDP renegotiation.
   */
  switchDevice(deviceId?: string | null): Promise<MicStatus>
  /** Set playback volume (`0` to `1`, clamped) on all current and future remote `<audio>` elements. */
  setVolume(volume: number): void
  /** Set local playback volume (`0` to `1`, clamped, scaled by master `voice.volume`) for a specific peer. */
  setPeerVolume(peerId: string, volume: number): void
  /** Read local playback volume (`0` to `1`, default `1`) configured for a specific peer. */
  getPeerVolume(peerId: string): number
  /** Mute (`true`) or unmute (`false`) all incoming remote `<audio>` elements locally. Unmuting also triggers `unlockAudio()`. */
  setDeafened(deafened: boolean): void
  /** Locally mute (`true`) or unmute (`false`) incoming audio from a specific peer (independent of `deafened`). */
  setPeerMuted(peerId: string, muted: boolean): void
  /** Check whether a specific peer is locally muted via `setPeerMuted()`. */
  isPeerMuted(peerId: string): boolean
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
const maxPeerAudioPrefs = 128
const minSpeakingIntervalMs = 50
const maxSpeakingIntervalMs = 60_000
const defaultSpeakingThreshold = 0.03
const defaultSpeakingIntervalMs = 180
const defaultStreamTag = 'voice'
const streamTagPattern = /^[a-zA-Z0-9._-]{1,32}$/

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

function normalizeDeviceIdArg(deviceId: string | null | undefined): string | null {
  if (deviceId === undefined || deviceId === null || deviceId === '') return null
  if (typeof deviceId !== 'string' || deviceId.trim().length === 0) {
    throw new TypeError('Expected deviceId to be a non-empty string, null, or undefined')
  }
  return deviceId
}

/**
 * List available audio input (microphone) devices safely across browser and non-DOM runtimes.
 * Returns an empty frozen array if `navigator.mediaDevices.enumerateDevices()` is unavailable or rejects.
 * Entries are deduplicated by non-empty `deviceId` and returned with trimmed labels (may be `''` before first `getUserMedia`).
 */
export async function listAudioInputs(): Promise<readonly AudioInputDevice[]> {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.mediaDevices?.enumerateDevices !== 'function'
  ) {
    return Object.freeze([])
  }
  let raw: MediaDeviceInfo[]
  try {
    raw = await navigator.mediaDevices.enumerateDevices()
  } catch {
    return Object.freeze([])
  }
  const seen = new Set<string>()
  const result: AudioInputDevice[] = []
  for (const dev of raw) {
    if (!dev || dev.kind !== 'audioinput') continue
    if (typeof dev.deviceId !== 'string' || dev.deviceId.length === 0) continue
    if (seen.has(dev.deviceId)) continue
    seen.add(dev.deviceId)
    result.push(
      Object.freeze({
        deviceId: dev.deviceId,
        label: typeof dev.label === 'string' ? dev.label.trim() : '',
        groupId: typeof dev.groupId === 'string' ? dev.groupId : ''
      })
    )
  }
  return Object.freeze(result)
}

/** Options for `onAudioInputsChange()`. */
export interface AudioInputsChangeOptions extends ListenOptions {
  /**
   * Immediately run `listAudioInputs()` and invoke the listener using the same internal epoch
   * guard as `'devicechange'` events (preventing out-of-order initial vs hot-plug races).
   * @default false
   */
  immediate?: boolean
}

/**
 * Subscribe to `navigator.mediaDevices` `'devicechange'` events and receive the updated
 * `listAudioInputs()` array (guarded against out-of-order async enumerations and supporting `ListenOptions`).
 * Pass `{ immediate: true }` to also deliver the initial device list through the same race guard.
 * Returns an idempotent unsubscribe function.
 */
export function onAudioInputsChange(
  fn: (devices: readonly AudioInputDevice[]) => void,
  options?: AudioInputsChangeOptions
): () => void {
  if (typeof fn !== 'function') throw new TypeError('Expected a listener function')
  if (options?.immediate !== undefined && typeof options.immediate !== 'boolean') {
    throw new TypeError('Expected immediate option to be a boolean')
  }
  const signal = options?.signal
  if (signal?.aborted) return () => {}
  const immediate = options?.immediate ?? false
  const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
  const canListen = typeof mediaDevices?.addEventListener === 'function'
  if (!canListen && !immediate) {
    return () => {}
  }
  const once = Boolean(options?.once)
  let active = true
  let epoch = 0
  let unbindAbort: (() => void) | undefined

  const off = () => {
    if (!active) return
    active = false
    epoch++
    unbindAbort?.()
    if (canListen) {
      try {
        mediaDevices!.removeEventListener('devicechange', handleChange)
      } catch {
        // Ignore cleanup errors on restricted runtimes.
      }
    }
  }

  const handleChange = () => {
    if (!active) return
    const myEpoch = ++epoch
    void listAudioInputs().then((devices) => {
      if (!active || myEpoch !== epoch) return
      if (once || !canListen) off()
      try {
        fn(devices)
      } catch (error) {
        globalThis.reportError?.(error)
      }
    })
  }

  if (canListen) {
    mediaDevices!.addEventListener('devicechange', handleChange)
  }
  unbindAbort = bindAbort(signal, off)
  if (immediate) handleChange()
  return off
}

const listeners = createListeners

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
  const baseConstraints: MediaTrackConstraints | true =
    rawConstraints === undefined
      ? { ...defaultAudioConstraints }
      : rawConstraints === true
        ? true
        : { ...rawConstraints }

  const targetPeer = options?.to
  if (targetPeer !== undefined && typeof targetPeer !== 'string') {
    throw new TypeError('Expected target peer ID to be a string')
  }

  const streamTag = options?.streamTag ?? defaultStreamTag
  if (typeof streamTag !== 'string' || !streamTagPattern.test(streamTag)) {
    throw new TypeError('Invalid streamTag')
  }

  if (options?.strictStreamTag !== undefined && typeof options.strictStreamTag !== 'boolean') {
    throw new TypeError('Expected strictStreamTag to be a boolean')
  }
  const strictStreamTag = options?.strictStreamTag ?? false

  if (
    options?.fallbackToDefaultOnNotFound !== undefined &&
    typeof options.fallbackToDefaultOnNotFound !== 'boolean'
  ) {
    throw new TypeError('Expected fallbackToDefaultOnNotFound to be a boolean')
  }
  const fallbackToDefaultOnNotFound = options?.fallbackToDefaultOnNotFound ?? false

  const autoUnlock = options?.autoUnlock !== false
  const speakingDetection = options?.speakingDetection !== false

  let selectedDeviceId: string | null = null
  let selectedDeviceExact = false
  if (options?.deviceId !== undefined) {
    selectedDeviceId = normalizeDeviceIdArg(options.deviceId)
    selectedDeviceExact = selectedDeviceId !== null
  } else if (typeof baseConstraints === 'object' && baseConstraints.deviceId !== undefined) {
    const rawDev = baseConstraints.deviceId
    if (typeof rawDev === 'string' && rawDev.trim().length > 0) {
      selectedDeviceId = rawDev
      selectedDeviceExact = false
    } else if (rawDev && typeof rawDev === 'object' && !Array.isArray(rawDev)) {
      if (typeof rawDev.exact === 'string' && rawDev.exact.trim().length > 0) {
        selectedDeviceId = rawDev.exact
        selectedDeviceExact = true
      } else if (typeof rawDev.ideal === 'string' && rawDev.ideal.trim().length > 0) {
        selectedDeviceId = rawDev.ideal
        selectedDeviceExact = false
      }
    }
  }

  function buildAudioConstraints(
    deviceOverride: string | null,
    exact: boolean
  ): MediaTrackConstraints | boolean {
    if (deviceOverride !== null) {
      const base =
        typeof baseConstraints === 'object'
          ? { ...baseConstraints }
          : { ...defaultAudioConstraints }
      base.deviceId = exact ? { exact: deviceOverride } : { ideal: deviceOverride }
      return base
    }
    if (baseConstraints === true) return true
    const copy = { ...baseConstraints }
    delete copy.deviceId
    return copy
  }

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
  let switchEpoch = 0
  let inFlightMic: Promise<MicStatus> | null = null
  let swapQueue: Promise<void> = Promise.resolve()

  let audioSessionSwitched = false
  let prevAudioSessionType: string | null = null

  let audioCtx: AudioContextWithInterrupted | null = null
  let silentSink: GainNode | null = null
  let meterTimer: ReturnType<typeof setInterval> | undefined
  let gestureListenersAttached = false
  let visibilityListenerAttached = false

  const remotePeers = new Map<string, Map<string, RemoteStreamEntry>>()
  const speakingPeers = new Set<string>()
  const peerVolumes = new Map<string, number>()
  const mutedPeers = new Set<string>()
  const changes = listeners<[VoiceSnapshot]>()

  function effectiveVolumeFor(peerId: string): number {
    return Math.max(0, Math.min(1, volume * (peerVolumes.get(peerId) ?? 1)))
  }

  function effectiveMutedFor(peerId: string): boolean {
    return deafened || mutedPeers.has(peerId)
  }

  function validatePeerIdArg(peerId: unknown): asserts peerId is string {
    if (typeof peerId !== 'string' || peerId.length === 0 || peerId.length > 128) {
      throw new TypeError('Expected a non-empty peerId string')
    }
  }

  function buildPeerVolumes(): Readonly<Record<string, number>> {
    return Object.freeze(Object.fromEntries(peerVolumes))
  }

  function buildSnapshot(): VoiceSnapshot {
    return Object.freeze({
      micStatus,
      micError,
      deviceId: selectedDeviceId,
      autoplayBlocked,
      deafened,
      volume,
      selfSpeaking,
      remotePeers: Object.freeze([...remotePeers.keys()]),
      speakingPeers: Object.freeze([...speakingPeers]),
      mutedPeers: Object.freeze([...mutedPeers]),
      peerVolumes: buildPeerVolumes()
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

  function bindLocalTrackEnded(stream: MediaStream): void {
    for (const cleanup of localTrackCleanups) cleanup()
    localTrackCleanups = []
    const onTrackEnded = () => {
      if (closed || localStream !== stream) return
      const changed = teardownLocalStream(true)
      if (changed) emitChange()
    }
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', onTrackEnded, { once: true })
      localTrackCleanups.push(() => track.removeEventListener('ended', onTrackEnded))
    }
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
    const requestedDeviceId = selectedDeviceId
    const requestedDeviceExact = selectedDeviceExact
    micStatus = 'requesting'
    micError = null
    emitChange()
    if (closed || epoch !== micEpoch) return Promise.resolve('off')

    switchAudioSessionForMic()

    const promise = (async (): Promise<MicStatus> => {
      let stream: MediaStream
      let fellBackToDefault = false
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: buildAudioConstraints(requestedDeviceId, requestedDeviceExact)
        })
      } catch (err) {
        if (closed || epoch !== micEpoch) return 'off'
        const classified = classifyMicError(err)
        if (
          fallbackToDefaultOnNotFound &&
          requestedDeviceId !== null &&
          classified.code === 'not-found'
        ) {
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: buildAudioConstraints(null, false)
            })
            fellBackToDefault = true
          } catch (fallbackErr) {
            if (closed || epoch !== micEpoch) return 'off'
            restoreAudioSession()
            micStatus = 'error'
            micError = classifyMicError(fallbackErr)
            emitChange()
            return 'error'
          }
        } else {
          restoreAudioSession()
          micStatus = 'error'
          micError = classified
          emitChange()
          return 'error'
        }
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
        room.addStream(stream, {
          ...(targetPeer !== undefined ? { to: targetPeer } : {}),
          tag: streamTag
        })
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

      bindLocalTrackEnded(stream)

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

  function addRemoteStream(peerId: string, stream: MediaStream, meta?: PeerStreamMeta): void {
    if (closed || typeof document === 'undefined' || !document.body) return
    if (!stream || typeof stream.getAudioTracks !== 'function') return
    if (stream.getAudioTracks().length === 0) return
    const incomingTag = meta?.tag
    if (incomingTag === undefined ? strictStreamTag : incomingTag !== streamTag) return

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
    audio.muted = effectiveMutedFor(peerId)
    applyAudioVolume(audio, effectiveVolumeFor(peerId))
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
    switchEpoch++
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
    peerVolumes.clear()
    mutedPeers.clear()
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

    for (const [peerId, stream, meta] of getRoomRemoteStreams(room)) {
      addRemoteStream(peerId, stream, meta)
    }
  }

  return {
    get micStatus() {
      return micStatus
    },
    get micError() {
      return micError
    },
    get deviceId() {
      return selectedDeviceId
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
    get mutedPeers() {
      return Object.freeze([...mutedPeers])
    },
    get peerVolumes() {
      return buildPeerVolumes()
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
      switchEpoch++
      inFlightMic = null
      const changed = teardownLocalStream(true)
      if (changed || wasRequesting) emitChange()
    },
    async switchDevice(deviceId?: string | null): Promise<MicStatus> {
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
        const hadError = micStatus === 'error' || micError !== null
        const deviceChanged = selectedDeviceId !== nextDeviceId
        selectedDeviceId = nextDeviceId
        selectedDeviceExact = nextDeviceId !== null
        if (hadError) {
          micStatus = 'off'
          micError = null
        }
        if (hadError || deviceChanged) {
          emitChange()
        }
        return micStatus
      }
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        micError = Object.freeze({
          code: 'insecure-context',
          message: 'Microphone access requires HTTPS or localhost'
        })
        emitChange()
        return micStatus
      }
      if (typeof room.replaceStreamTrack !== 'function') {
        throw new TypeError('Room instance does not support replaceStreamTrack')
      }

      const epoch = micEpoch
      const sEpoch = ++switchEpoch
      let newStream: MediaStream
      try {
        newStream = await navigator.mediaDevices.getUserMedia({
          audio: buildAudioConstraints(nextDeviceId, nextDeviceId !== null)
        })
      } catch (err) {
        if (closed) return 'off'
        if (epoch !== micEpoch || sEpoch !== switchEpoch) return micStatus
        micError = classifyMicError(err)
        emitChange()
        return micStatus
      }

      if (
        closed ||
        epoch !== micEpoch ||
        sEpoch !== switchEpoch ||
        !localStream ||
        isRoomClosed(room)
      ) {
        for (const t of newStream.getTracks()) t.stop()
        return closed ? 'off' : micStatus
      }

      let resultStatus: MicStatus = micStatus
      const runSwap = swapQueue.then(async () => {
        if (
          closed ||
          epoch !== micEpoch ||
          sEpoch !== switchEpoch ||
          !localStream ||
          isRoomClosed(room)
        ) {
          for (const t of newStream.getTracks()) t.stop()
          resultStatus = closed ? 'off' : micStatus
          return
        }
        const audioTracks = newStream.getAudioTracks()
        const newTrack = audioTracks[0]
        for (const extra of newStream.getTracks()) {
          if (extra !== newTrack) extra.stop()
        }
        const targetStream = localStream
        const oldTrack = targetStream.getAudioTracks()[0]
        if (!newTrack || !oldTrack) {
          newTrack?.stop()
          resultStatus = micStatus
          return
        }
        newTrack.enabled = micStatus === 'live'
        for (const cleanup of localTrackCleanups) cleanup()
        localTrackCleanups = []

        let replaceInvoked = false
        try {
          replaceInvoked = true
          await room.replaceStreamTrack(targetStream, oldTrack, newTrack)
        } catch (err) {
          if (replaceInvoked && !targetStream.getTracks().includes(oldTrack)) {
            oldTrack.stop()
          }
          newTrack.stop()
          if (!closed && epoch === micEpoch && localStream === targetStream) {
            if (!targetStream.getAudioTracks().length) {
              teardownLocalStream(true)
            } else {
              bindLocalTrackEnded(targetStream)
            }
            micError = classifyMicError(err)
            emitChange()
          }
          resultStatus = closed ? 'off' : micStatus
          return
        }

        // oldTrack has been removed from targetStream; always release hardware even if cancelled mid-await.
        oldTrack.stop()

        if (closed || epoch !== micEpoch || localStream !== targetStream) {
          newTrack.stop()
          resultStatus = closed ? 'off' : micStatus
          return
        }
        if (sEpoch !== switchEpoch) {
          // A newer switchDevice() is queued next in swapQueue and will replace newTrack!
          bindLocalTrackEnded(targetStream)
          resultStatus = micStatus
          return
        }

        bindLocalTrackEnded(targetStream)
        if (localMeter) {
          localMeter.source?.disconnect()
          localMeter.analyser?.disconnect()
          localMeter = null
        }
        const meter = createAnalyser(targetStream)
        localMeter = meter.analyser ? meter : null
        ensureMeter()

        const actualDeviceId = newTrack.getSettings?.().deviceId
        selectedDeviceId =
          nextDeviceId ??
          (typeof actualDeviceId === 'string' && actualDeviceId.length > 0 ? actualDeviceId : null)
        selectedDeviceExact = nextDeviceId !== null
        micError = null
        emitChange()
        resultStatus = micStatus
      })
      swapQueue = runSwap.catch(() => {})
      await runSwap
      return resultStatus
    },
    setVolume(nextVolume: number): void {
      if (typeof nextVolume !== 'number' || !Number.isFinite(nextVolume)) {
        throw new RangeError('Expected a finite volume')
      }
      if (closed) return
      const clamped = Math.max(0, Math.min(1, nextVolume))
      if (clamped === volume) return
      volume = clamped
      for (const [peerId, byPeer] of remotePeers) {
        const eff = effectiveVolumeFor(peerId)
        for (const entry of byPeer.values()) {
          applyAudioVolume(entry.audio, eff)
        }
      }
      emitChange()
    },
    setPeerVolume(peerId: string, nextPeerVolume: number): void {
      validatePeerIdArg(peerId)
      if (typeof nextPeerVolume !== 'number' || !Number.isFinite(nextPeerVolume)) {
        throw new RangeError('Expected a finite volume')
      }
      if (closed) return
      const clamped = Math.max(0, Math.min(1, nextPeerVolume))
      const prev = peerVolumes.get(peerId) ?? 1
      if (clamped === prev) return
      if (clamped === 1) {
        peerVolumes.delete(peerId)
      } else {
        if (!peerVolumes.has(peerId) && peerVolumes.size >= maxPeerAudioPrefs) {
          let victim: string | undefined
          for (const k of peerVolumes.keys()) {
            if (!remotePeers.has(k)) {
              victim = k
              break
            }
          }
          victim ??= peerVolumes.keys().next().value
          if (victim !== undefined) peerVolumes.delete(victim)
        }
        peerVolumes.delete(peerId)
        peerVolumes.set(peerId, clamped)
      }
      const byPeer = remotePeers.get(peerId)
      if (byPeer) {
        const eff = effectiveVolumeFor(peerId)
        for (const entry of byPeer.values()) {
          applyAudioVolume(entry.audio, eff)
        }
      }
      emitChange()
    },
    getPeerVolume(peerId: string): number {
      if (typeof peerId !== 'string' || peerId.length === 0) return 1
      return peerVolumes.get(peerId) ?? 1
    },
    setDeafened(nextDeafened: boolean): void {
      if (closed) return
      const next = Boolean(nextDeafened)
      if (next === deafened) return
      deafened = next
      for (const [peerId, byPeer] of remotePeers) {
        const effMuted = effectiveMutedFor(peerId)
        for (const entry of byPeer.values()) {
          entry.audio.muted = effMuted
        }
      }
      if (!next) unlockAudio()
      emitChange()
    },
    setPeerMuted(peerId: string, muted: boolean): void {
      validatePeerIdArg(peerId)
      if (closed) return
      const next = Boolean(muted)
      const was = mutedPeers.has(peerId)
      if (next === was) return
      if (next) {
        if (mutedPeers.size >= maxPeerAudioPrefs) {
          let victim: string | undefined
          for (const k of mutedPeers) {
            if (!remotePeers.has(k)) {
              victim = k
              break
            }
          }
          victim ??= mutedPeers.values().next().value
          if (victim !== undefined) mutedPeers.delete(victim)
        }
        mutedPeers.add(peerId)
      } else {
        mutedPeers.delete(peerId)
      }
      const byPeer = remotePeers.get(peerId)
      if (byPeer) {
        const effMuted = effectiveMutedFor(peerId)
        for (const entry of byPeer.values()) {
          entry.audio.muted = effMuted
        }
      }
      if (!next && !deafened) unlockAudio()
      emitChange()
    },
    isPeerMuted(peerId: string): boolean {
      return typeof peerId === 'string' && mutedPeers.has(peerId)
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
