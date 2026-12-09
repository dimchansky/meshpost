import { bindAbort, createListeners, reportAsyncError } from './listeners.js'
import { bindRoomLifecycle, getRoomRemoteStreams, type ListenOptions, type Room } from './room.js'
import { createLocalMic, defaultAudioConstraints, normalizeDeviceIdArg } from './voice-mic.js'
import { createRemoteAudio } from './voice-remote.js'
import { streamTagPattern } from './stream-tags.js'

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i])

const sameRecord = (
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>
): boolean => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => b[key] === a[key])
}

/** Current state of the local microphone managed by `createVoice()`. */
export type MicStatus = 'off' | 'requesting' | 'live' | 'muted' | 'error'

/**
 * Why the local microphone transitioned to `'off'`:
 * - `'stopped'`: stopped locally via `stopMic()` or `close()`
 * - `'ended'`: hardware microphone track ended unexpectedly (unplugged device or OS/browser permission revoked)
 */
export type MicStopReason = 'stopped' | 'ended'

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
  /** Why the local microphone transitioned to `'off'` (`'stopped'`, `'ended'`, or `null` if never stopped or currently active/errored). */
  readonly micStopReason: MicStopReason | null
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
  /**
   * Optional target peer ID scoping outgoing microphone audio only (`room.addStream(stream, { to })`).
   * Incoming audio from all peers still plays. The microphone is sent once the peer has joined, again
   * after its reconnects, and only to the `peerUserId()` it was first sent to (never to another
   * identity returning under the same peer ID).
   */
  to?: string
  /**
   * Stream tag attached to outgoing microphone streams and matched on incoming streams.
   * Incoming audio streams whose `meta.tag` equals `streamTag` (or is `undefined` when
   * `strictStreamTag` is `false` and the stream has no video) are played; streams tagged with another value (e.g. `'screen'`) are ignored.
   * @default 'voice'
   */
  streamTag?: string
  /**
   * When `true` (default), ignore untagged (`meta.tag === undefined`) incoming streams. When `false`,
   * untagged streams are played too, unless they carry a video track (or gain one): those are
   * camera streams, not voice.
   * @default true
   */
  strictStreamTag?: boolean
}

/** Headless P2P voice chat controller built on top of a `Room`. */
export interface Voice extends VoiceSnapshot {
  /**
   * Return an immutable snapshot of all current voice states (synchronous and always current). The
   * same object (with the same array/record fields) is returned until something changes, so it can
   * back React's `useSyncExternalStore`.
   */
  getSnapshot(): VoiceSnapshot
  /**
   * Acquire microphone on first call (`'off' | 'error'` -> `'requesting'` -> `'live'`),
   * or toggle instant soft-mute (`track.enabled`) without WebRTC renegotiation (`'live'` <-> `'muted'`).
   * While `'requesting'`, returns the in-flight request unchanged. Resolves to `'off'` if closed.
   */
  toggleMic(): Promise<MicStatus>
  /**
   * Ask for the microphone to be live: acquire it if not active, and clear any mute intent (unmuting a
   * soft-muted or still-requesting mic). Concurrent calls while `'requesting'` coalesce onto the in-flight
   * request. Resolves with the settled status, or `'off'` if closed.
   */
  startMic(): Promise<MicStatus>
  /**
   * Soft-mute (`true`) or unmute (`false`) the local microphone via `track.enabled` (no renegotiation).
   * Always records the mute intent, also while `'requesting'` or mid-switch: it is applied to the track
   * when it arrives and immediately to an in-flight replacement track. In plain `'off'` / `'error'` it has
   * no lasting effect (the next `startMic()` starts unmuted).
   */
  setMuted(muted: boolean): void
  /**
   * Stop hardware microphone tracks (`track.stop()`) synchronously, unpublish the stream (`room.removeStream`),
   * and abandon any pending `getUserMedia()` (a late track is stopped on arrival and never published).
   */
  stopMic(): void
  /**
   * Select or hot-swap the local microphone input device (`deviceId`, or `null`/`undefined`/`''` for system default).
   * - `'off'` / `'error'`: only pre-selects the device for the next `startMic()`.
   * - `'requesting'`: abandons the pending `getUserMedia()` and requests the new device instead.
   * - `'live'` / `'muted'`: swaps the track via `room.replaceStreamTrack()` without SDP renegotiation. A failed
   *   switch (or a swap the room refuses) keeps the current device live and sets `micError`. If the active track
   *   ends while the switch is pending, status becomes `'requesting'` and the new device is published fresh via
   *   `room.addStream()` (in-band renegotiation).
   * A superseded call (by a later `switchDevice()` or `stopMic()`) resolves with the final settled status,
   * not necessarily `'off'`.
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
  /**
   * Subscribe to state changes in `VoiceSnapshot`. Supports `ListenOptions` (`{ once, signal }`).
   * Asynchronous and coalesced: delivered on a microtask after the change with a snapshot of the
   * committed state (several changes may produce one call); changes made inside a listener arrive as
   * a follow-up call on the next macrotask. Nothing is delivered after `close()`. Use `getSnapshot()` for synchronous state.
   */
  onChange(fn: (snapshot: VoiceSnapshot) => void, options?: ListenOptions): () => void
  /** Release microphone tracks, remove hidden `<audio>` elements, close `AudioContext`, restore `audioSession`, and detach all listeners. */
  close(): void
}

const minSpeakingIntervalMs = 50
const maxSpeakingIntervalMs = 60_000
const defaultSpeakingThreshold = 0.03
const defaultSpeakingIntervalMs = 180
const defaultStreamTag = 'voice'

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
        reportAsyncError(error)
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
  const strictStreamTag = options?.strictStreamTag ?? true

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

  let closed = false
  // Post-commit, coalesced notifications:
  // mutations only mark the snapshot dirty; listeners run later with the latest committed state,
  // so they never observe a half-applied transition and cannot re-enter one. Changes made by a
  // listener are delivered on the next macrotask, so a listener that always mutates cannot starve
  // the event loop.
  let changeScheduled = false
  let firingChanges = false
  let deferredFlush: ReturnType<typeof setTimeout> | null = null
  const changes = createListeners<[VoiceSnapshot]>()

  // Stable snapshots (React useSyncExternalStore): every call rebuilds the state, but each array
  // or record field keeps its previous object while its content is equal, and the whole snapshot
  // keeps its previous object while every field is identical. Nothing can go stale.
  let cachedSnapshot: VoiceSnapshot | null = null

  function getSnapshot(): VoiceSnapshot {
    const next = buildSnapshot()
    const prev = cachedSnapshot
    if (prev) {
      const shared = {
        ...next,
        remotePeers: sameList(prev.remotePeers, next.remotePeers)
          ? prev.remotePeers
          : next.remotePeers,
        speakingPeers: sameList(prev.speakingPeers, next.speakingPeers)
          ? prev.speakingPeers
          : next.speakingPeers,
        mutedPeers: sameList(prev.mutedPeers, next.mutedPeers) ? prev.mutedPeers : next.mutedPeers,
        peerVolumes: sameRecord(prev.peerVolumes, next.peerVolumes)
          ? prev.peerVolumes
          : next.peerVolumes
      }
      const keys = Object.keys(shared) as Array<keyof VoiceSnapshot>
      if (keys.every((key) => prev[key] === shared[key])) return prev
      cachedSnapshot = Object.freeze(shared)
    } else {
      cachedSnapshot = next
    }
    return cachedSnapshot
  }

  function buildSnapshot(): VoiceSnapshot {
    return Object.freeze({
      micStatus: mic.status,
      micError: mic.error,
      micStopReason: mic.stopReason,
      deviceId: mic.deviceId,
      autoplayBlocked: remote.autoplayBlocked,
      deafened: remote.deafened,
      volume: remote.volume,
      selfSpeaking: remote.selfSpeaking,
      remotePeers: remote.remotePeers,
      speakingPeers: remote.speakingPeers,
      mutedPeers: remote.mutedPeers,
      peerVolumes: remote.peerVolumes
    })
  }

  function flushChanges(): void {
    changeScheduled = false
    deferredFlush = null
    if (closed) return
    firingChanges = true
    try {
      changes.fire(getSnapshot())
    } finally {
      firingChanges = false
    }
  }

  function emitChange(): void {
    if (closed || changeScheduled) return
    changeScheduled = true
    if (firingChanges) deferredFlush = setTimeout(flushChanges, 0)
    else queueMicrotask(flushChanges)
  }

  const remote = createRemoteAudio({
    initialVolume,
    initialDeafened: Boolean(options?.deafened),
    autoUnlock,
    speakingDetection,
    speakingThreshold,
    speakingIntervalMs,
    streamTag,
    strictStreamTag,
    onChange: emitChange
  })

  const mic = createLocalMic({
    room,
    baseConstraints,
    initialDeviceId: selectedDeviceId,
    initialDeviceExact: selectedDeviceExact,
    fallbackToDefaultOnNotFound,
    targetPeer,
    streamTag,
    onLocalStream: remote.setLocalStream,
    onChange: emitChange
  })

  let offStream = () => {}
  let offStreamEnd = () => {}

  function closeInternal(roomClosing: boolean): void {
    if (closed) return
    closed = true
    if (deferredFlush !== null) clearTimeout(deferredFlush)
    deferredFlush = null
    offStream()
    offStreamEnd()
    mic.close(roomClosing)
    remote.close()
    changes.clear()
  }

  // Shuts voice down with the room (synchronously here if it is already closed).
  const lifecycle = bindRoomLifecycle(room, () => closeInternal(true))
  if (!lifecycle.isClosed()) {
    offStream = room.onPeerStream(remote.addRemoteStream)
    offStreamEnd = room.onPeerStreamEnd(remote.removeRemoteStream)
    for (const [peerId, stream, meta] of getRoomRemoteStreams(room)) {
      remote.addRemoteStream(peerId, stream, meta)
    }
  }

  return {
    get micStatus() {
      return mic.status
    },
    get micError() {
      return mic.error
    },
    get micStopReason() {
      return mic.stopReason
    },
    get deviceId() {
      return mic.deviceId
    },
    get autoplayBlocked() {
      return remote.autoplayBlocked
    },
    get deafened() {
      return remote.deafened
    },
    get volume() {
      return remote.volume
    },
    get selfSpeaking() {
      return remote.selfSpeaking
    },
    get remotePeers() {
      return getSnapshot().remotePeers
    },
    get speakingPeers() {
      return getSnapshot().speakingPeers
    },
    get mutedPeers() {
      return getSnapshot().mutedPeers
    },
    get peerVolumes() {
      return getSnapshot().peerVolumes
    },
    getSnapshot,
    toggleMic: mic.toggleMic,
    startMic: mic.startMic,
    setMuted: mic.setMuted,
    stopMic: mic.stopMic,
    switchDevice: mic.switchDevice,
    setVolume: remote.setVolume,
    setPeerVolume: remote.setPeerVolume,
    getPeerVolume: remote.getPeerVolume,
    setDeafened: remote.setDeafened,
    setPeerMuted: remote.setPeerMuted,
    isPeerMuted: remote.isPeerMuted,
    unlockAudio: remote.unlockAudio,
    onChange(fn, listenOpts) {
      return changes.add(fn, listenOpts)
    },
    close(): void {
      closeInternal(false)
      lifecycle.close()
    }
  }
}
