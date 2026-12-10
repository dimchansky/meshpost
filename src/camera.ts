import { createListeners } from './listeners.js'
import { listInputs, onInputsChange, type InputsChangeOptions } from './media-inputs.js'
import { bindRoomLifecycle, getRoomRemoteStreams, type ListenOptions, type Room } from './room.js'
import { streamTagPattern } from './stream-tags.js'
import {
  createVideoCapture,
  type CaptureError,
  type CaptureErrorCode,
  type VideoCapture,
  type VideoSource
} from './video-capture.js'

/** Current state of the local camera managed by `createCamera()`. */
export type CameraStatus = 'off' | 'requesting' | 'live' | 'error'

/**
 * Capture quality. Each preset is a ceiling: the requested capture size and the highest bitrate
 * per link. `'auto'` takes the best the camera offers up to 1080p.
 */
export type CameraQuality = 'auto' | '360p' | '720p' | '1080p'

/** Which way a camera faces (`'user'`: front, `'environment'`: back). */
export type CameraFacing = 'user' | 'environment'

/**
 * Why the camera transitioned to `'off'`:
 * - `'stopped'`: stopped locally via `stopCamera()` or `close()`
 * - `'ended'`: the track ended on its own (device unplugged, permission revoked)
 */
export type CameraStopReason = 'stopped' | 'ended'

/** Structured error codes describing why camera capture failed. */
export type CameraErrorCode = CaptureErrorCode

/** Structured camera error exposed on `snapshot.error`. */
export type CameraError = CaptureError

/** Capture settings of the live track. */
export interface CameraSettings {
  readonly width: number
  readonly height: number
  readonly frameRate: number
}

/** A remote camera stream (`meta.tag === streamTag`) from a peer. */
export interface RemoteCamera {
  readonly peerId: string
  readonly stream: MediaStream
}

/** Immutable state snapshot returned by `camera.getSnapshot()` and passed to `onChange()`. */
export interface CameraSnapshot {
  readonly status: CameraStatus
  /** Why capture failed. May be set while `'live'`: a failed switch keeps the previous camera. */
  readonly error: CameraError | null
  readonly stopReason: CameraStopReason | null
  /** A device, facing or quality change is in progress while live. */
  readonly switching: boolean
  /** The track is muted by the OS or browser (e.g. the app is in the background): frames are frozen. */
  readonly interrupted: boolean
  /** Device of the live track (else the preselected one, `null` for the default). */
  readonly deviceId: string | null
  /** Facing of the live track; `null` when unknown (desktop cameras). */
  readonly facingMode: CameraFacing | null
  readonly quality: CameraQuality
  readonly settings: CameraSettings | null
  /** The local preview: a new stream object whenever the track changes. `null` while off. */
  readonly localStream: MediaStream | null
  /** Remote camera streams, in arrival order. */
  readonly remote: readonly RemoteCamera[]
}

/** Video input device descriptor returned by `listVideoInputs()` and `onVideoInputsChange()`. */
export interface VideoInputDevice {
  readonly deviceId: string
  readonly label: string
  readonly groupId: string
}

/** Configuration options for `createCamera()`. */
export interface CameraOptions {
  /** @default '720p' */
  quality?: CameraQuality
  /** Preferred camera (`null` / `''`: system default). Not together with `facingMode`. */
  deviceId?: string | null
  /** Preferred facing (a preference, not a requirement). Not together with `deviceId`. */
  facingMode?: CameraFacing
  /**
   * When the saved `deviceId` is missing on the first start, use the default camera instead of
   * failing with `'not-found'`. Does not apply to an explicit `switchDevice()`.
   * @default false
   */
  fallbackToDefaultOnNotFound?: boolean
  /**
   * Stream tag of the outgoing camera stream; incoming streams with this tag are listed in
   * `remote`.
   * @default 'camera'
   */
  streamTag?: string
  /**
   * Send the camera to this peer only, with the same rules as `createVoice({ to })`. Incoming
   * cameras from all peers are still listed.
   */
  to?: string
}

/** Headless camera controller built on top of a `Room`. */
export interface Camera {
  /** Synchronous, always current; the same object until something changes. */
  getSnapshot(): CameraSnapshot
  /**
   * Ask for the camera to be live (`'off' | 'error'` → `'requesting'` → `'live'`). Calls
   * `getUserMedia()` synchronously, so call it from a user gesture. Concurrent calls coalesce.
   * Resolves with the settled status, `'off'` if closed.
   */
  startCamera(): Promise<CameraStatus>
  /**
   * Unpublish the camera and stop its track (the camera indicator goes out). Synchronous; a
   * pending `getUserMedia()` is abandoned and its late track stopped.
   */
  stopCamera(): void
  /** `stopCamera()` if live or requesting, else `startCamera()`. */
  toggleCamera(): Promise<CameraStatus>
  /**
   * Use another camera (`null` / `''`: default). Off: only preselects it. Live: the new camera
   * is opened first and swapped in without renegotiation; a failure keeps the current one and
   * sets `error`. Overlapping calls settle to the last one.
   */
  switchDevice(deviceId?: string | null): Promise<CameraStatus>
  /**
   * Switch between the front and back camera (or, where cameras report no facing, to the next
   * camera). The current camera stops first, as phones rarely open two. With fewer than two
   * cameras nothing changes. Off: preselects the other facing.
   */
  flip(): Promise<CameraStatus>
  /** Change the quality preset. Live: the camera is reopened with the new capture size. */
  setQuality(quality: CameraQuality): Promise<CameraStatus>
  /**
   * Subscribe to snapshot changes (coalesced, after the change is committed). Supports
   * `{ once, signal }`. Nothing is delivered after `close()`.
   */
  onChange(fn: (snapshot: CameraSnapshot) => void, options?: ListenOptions): () => void
  /** Stop the camera, stop listening to the room, and drop all listeners. */
  close(): void
}

/** @internal Capture APIs used by the camera (injectable for tests). */
export interface CameraMediaAdapter {
  readonly getUserMedia: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined
  createStream(tracks: MediaStreamTrack[]): MediaStream
  listVideoInputs(): Promise<readonly VideoInputDevice[]>
}

/** @internal */
export const defaultCameraMediaAdapter: CameraMediaAdapter = {
  get getUserMedia() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return undefined
    return (constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints)
  },
  createStream: (tracks) => new MediaStream(tracks),
  listVideoInputs: () => listInputs('videoinput')
}

/**
 * List available cameras. Returns an empty frozen array where enumeration is unavailable or
 * fails. Labels may be `''` before the first granted `getUserMedia()`.
 */
export function listVideoInputs(): Promise<readonly VideoInputDevice[]> {
  return listInputs('videoinput')
}

/** Options for `onVideoInputsChange()`. */
export type VideoInputsChangeOptions = InputsChangeOptions

/**
 * Receive the fresh `listVideoInputs()` array on every `'devicechange'` (race-guarded). Pass
 * `{ immediate: true }` to also get the current list. Returns an idempotent unsubscribe function.
 */
export function onVideoInputsChange(
  fn: (devices: readonly VideoInputDevice[]) => void,
  options?: VideoInputsChangeOptions
): () => void {
  return onInputsChange('videoinput', fn, options)
}

/** Options for `attachVideo()`. */
export interface AttachVideoOptions {
  /** @default true (camera streams carry no audio; required for autoplay on iOS) */
  muted?: boolean
}

/**
 * Show `stream` in a `<video>` element with the settings mobile browsers need (`muted`,
 * `playsInline`, `autoplay`) and start playback. Returns `detach()`, which clears `srcObject`
 * unless another stream was attached since.
 */
export function attachVideo(
  element: HTMLVideoElement,
  stream: MediaStream,
  options?: AttachVideoOptions
): () => void {
  if (!element || typeof element !== 'object' || !('srcObject' in element)) {
    throw new TypeError('Expected a video element')
  }
  if (options?.muted !== undefined && typeof options.muted !== 'boolean') {
    throw new TypeError('Expected muted to be a boolean')
  }
  element.muted = options?.muted ?? true
  element.playsInline = true
  element.autoplay = true
  if (element.srcObject !== stream) element.srcObject = stream
  try {
    void Promise.resolve(element.play()).catch(() => {})
  } catch {
    // Autoplay may be refused; `autoplay` retries when allowed.
  }
  return () => {
    if (element.srcObject === stream) element.srcObject = null
  }
}

/** @internal */
export interface CameraRequest {
  readonly deviceId: string | null
  /** `deviceId` is required (a saved or chosen device) rather than preferred. */
  readonly exact: boolean
  readonly facing: CameraFacing | null
  /** `facing` is required (a flip) rather than preferred. */
  readonly facingExact: boolean
  readonly quality: CameraQuality
}

const presets = {
  '360p': { width: 640, height: 360, maxBitrate: 800_000 },
  '720p': { width: 1280, height: 720, maxBitrate: 2_500_000 },
  '1080p': { width: 1920, height: 1080, maxBitrate: 4_500_000 },
  auto: { width: 1920, height: 1080, maxBitrate: 4_500_000 }
} as const

/** @internal The ceiling for what was actually captured (its short edge). */
export function cameraMaxBitrate(quality: CameraQuality, settings: MediaTrackSettings): number {
  const preset = presets[quality].maxBitrate
  const { width, height } = settings
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    return preset
  }
  const short = Math.min(width, height)
  const captured =
    short >= 1080
      ? presets['1080p'].maxBitrate
      : short >= 720
        ? presets['720p'].maxBitrate
        : presets['360p'].maxBitrate
  return Math.min(preset, captured)
}

const qualities: readonly CameraQuality[] = ['auto', '360p', '720p', '1080p']
const defaultStreamTag = 'camera'

const toFacing = (value: unknown): CameraFacing | null =>
  value === 'user' || value === 'environment' ? value : null

function normalizeDeviceId(deviceId: string | null | undefined): string | null {
  if (deviceId === undefined || deviceId === null || deviceId === '') return null
  if (typeof deviceId !== 'string' || deviceId.trim().length === 0) {
    throw new TypeError('Expected deviceId to be a non-empty string, null, or undefined')
  }
  return deviceId
}

function checkQuality(quality: unknown): CameraQuality {
  if (!qualities.includes(quality as CameraQuality)) {
    throw new TypeError(`Expected quality to be one of ${qualities.join(', ')}`)
  }
  return quality as CameraQuality
}

function videoConstraints(request: CameraRequest): MediaTrackConstraints {
  const { width, height } = presets[request.quality]
  const constraints: MediaTrackConstraints = {
    width: { ideal: width },
    height: { ideal: height },
    frameRate: { ideal: 30 }
  }
  if (request.deviceId !== null) {
    constraints.deviceId = request.exact ? { exact: request.deviceId } : { ideal: request.deviceId }
  } else if (request.facing !== null) {
    constraints.facingMode = request.facingExact
      ? { exact: request.facing }
      : { ideal: request.facing }
  }
  return constraints
}

const insecureContextError: CameraError = Object.freeze({
  code: 'insecure-context',
  message: 'Camera access requires HTTPS or localhost'
})

/** @internal */
export function classifyCameraError(err: unknown): CameraError {
  // Room refused to publish (per-peer stream/track limits): surface its reason as is.
  if (err instanceof RangeError) return Object.freeze({ code: 'unknown', message: err.message })
  if (err === insecureContextError) return insecureContextError
  const name =
    err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return Object.freeze({ code: 'permission-denied', message: 'Camera permission denied' })
  }
  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    name === 'OverconstrainedError' ||
    name === 'ConstraintNotSatisfiedError'
  ) {
    return Object.freeze({ code: 'not-found', message: 'No matching camera found' })
  }
  // Firefox reports a camera held by another application as AbortError.
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return Object.freeze({ code: 'in-use', message: 'The camera is in use or cannot be opened' })
  }
  if (name === 'SecurityError') return insecureContextError
  return Object.freeze({ code: 'unknown', message: 'Could not access the camera' })
}

const sameRequest = (a: CameraRequest, b: CameraRequest): boolean =>
  a.deviceId === b.deviceId &&
  a.exact === b.exact &&
  a.facing === b.facing &&
  a.facingExact === b.facingExact &&
  a.quality === b.quality

function cameraSource(
  media: CameraMediaAdapter,
  fallbackToDefaultOnNotFound: boolean
): VideoSource<CameraRequest> {
  const request = (constraints: MediaTrackConstraints): Promise<MediaStream> => {
    const getUserMedia = media.getUserMedia
    if (!getUserMedia) return Promise.reject(insecureContextError)
    return getUserMedia({ video: constraints, audio: false })
  }
  return {
    contentHint: 'motion',
    sameRequest,
    // Another camera opens while the current one keeps sending. The same camera cannot be
    // reopened at a larger size while it is open (Chrome keeps the running capture format), and
    // phones rarely open front and back together: those stop the current track first.
    policy: (from, to) =>
      from.quality !== to.quality || to.facingExact ? 'stop-first' : 'open-first',
    maxBitrate: (req, settings) => cameraMaxBitrate(req.quality, settings),
    classify: classifyCameraError,
    createStream: (tracks) => media.createStream(tracks),
    acquire(req, initial) {
      const first = request(videoConstraints(req))
      const canFallBack = initial && fallbackToDefaultOnNotFound && req.deviceId !== null
      if (!canFallBack) return first.then((stream) => ({ stream, request: req }))
      return first.then(
        (stream) => ({ stream, request: req }),
        async (err: unknown) => {
          if (classifyCameraError(err).code !== 'not-found') throw err
          const fallback: CameraRequest = { ...req, deviceId: null, exact: false }
          return { stream: await request(videoConstraints(fallback)), request: fallback }
        }
      )
    }
  }
}

const sameSettings = (a: CameraSettings | null, b: CameraSettings | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.width === b.width &&
    a.height === b.height &&
    a.frameRate === b.frameRate)

const sameRemote = (a: readonly RemoteCamera[], b: readonly RemoteCamera[]): boolean =>
  a.length === b.length && a.every((r, i) => r.peerId === b[i]!.peerId && r.stream === b[i]!.stream)

/** @internal `createCamera` with injectable capture APIs. */
export function createCameraWith(
  room: Room,
  options: CameraOptions | undefined,
  media: CameraMediaAdapter,
  internal?: { readonly restartTimeoutMs?: number }
): Camera {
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
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('Expected an options object')
  }
  const quality = checkQuality(options?.quality ?? '720p')
  const deviceId = normalizeDeviceId(options?.deviceId)
  const facing = options?.facingMode
  if (facing !== undefined && toFacing(facing) === null) {
    throw new TypeError("Expected facingMode to be 'user' or 'environment'")
  }
  if (facing !== undefined && deviceId !== null) {
    throw new TypeError('Pass either deviceId or facingMode, not both')
  }
  if (
    options?.fallbackToDefaultOnNotFound !== undefined &&
    typeof options.fallbackToDefaultOnNotFound !== 'boolean'
  ) {
    throw new TypeError('Expected fallbackToDefaultOnNotFound to be a boolean')
  }
  const streamTag = options?.streamTag ?? defaultStreamTag
  if (typeof streamTag !== 'string' || !streamTagPattern.test(streamTag)) {
    throw new TypeError('Invalid streamTag')
  }
  const targetPeer = options?.to
  if (targetPeer !== undefined && typeof targetPeer !== 'string') {
    throw new TypeError('Expected target peer ID to be a string')
  }

  let closed = false
  // Post-commit, coalesced notifications (as in createVoice): listeners run on a microtask with
  // the latest committed state; changes they make arrive on the next macrotask.
  let changeScheduled = false
  let firingChanges = false
  let deferredFlush: ReturnType<typeof setTimeout> | null = null
  const changes = createListeners<[CameraSnapshot]>()
  const flushChanges = () => {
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
  const emitChange = () => {
    if (closed || changeScheduled) return
    changeScheduled = true
    if (firingChanges) deferredFlush = setTimeout(flushChanges, 0)
    else queueMicrotask(flushChanges)
  }

  const capture: VideoCapture<CameraRequest> = createVideoCapture({
    room,
    source: cameraSource(media, options?.fallbackToDefaultOnNotFound ?? false),
    initialRequest: {
      deviceId,
      exact: deviceId !== null,
      facing: facing ?? null,
      facingExact: false,
      quality
    },
    streamTag,
    targetPeer,
    onChange: emitChange,
    ...(internal?.restartTimeoutMs !== undefined
      ? { restartTimeoutMs: internal.restartTimeoutMs }
      : {})
  })

  let remote: readonly RemoteCamera[] = Object.freeze([])
  const addRemote = (peerId: string, stream: MediaStream, meta: { readonly tag?: string }) => {
    if (closed || meta?.tag !== streamTag) return
    if (remote.some((r) => r.peerId === peerId && r.stream === stream)) return
    remote = Object.freeze([...remote, Object.freeze({ peerId, stream })])
    emitChange()
  }
  const removeRemote = (peerId: string, stream: MediaStream) => {
    if (closed) return
    const next = remote.filter((r) => !(r.peerId === peerId && r.stream === stream))
    if (next.length === remote.length) return
    remote = Object.freeze(next)
    emitChange()
  }

  let cached: CameraSnapshot | null = null
  function getSnapshot(): CameraSnapshot {
    const track = capture.track
    const raw = track?.getSettings?.() ?? null
    const settings: CameraSettings | null = raw
      ? Object.freeze({
          width: raw.width ?? 0,
          height: raw.height ?? 0,
          frameRate: raw.frameRate ?? 0
        })
      : null
    const request = capture.request
    const liveDevice = typeof raw?.deviceId === 'string' && raw.deviceId ? raw.deviceId : null
    const next: CameraSnapshot = {
      status: capture.status,
      error: capture.error,
      stopReason: capture.stopReason,
      switching: capture.switching,
      interrupted: capture.interrupted,
      deviceId: track ? (liveDevice ?? request.deviceId) : request.deviceId,
      facingMode: track ? toFacing(raw?.facingMode) : request.facing,
      quality: request.quality,
      settings,
      localStream: closed ? null : capture.preview,
      remote
    }
    const prev = cached
    if (prev) {
      const shared: CameraSnapshot = {
        ...next,
        settings: sameSettings(prev.settings, next.settings) ? prev.settings : next.settings,
        remote: sameRemote(prev.remote, next.remote) ? prev.remote : next.remote
      }
      const keys = Object.keys(shared) as Array<keyof CameraSnapshot>
      if (keys.every((key) => prev[key] === shared[key])) return prev
      cached = Object.freeze(shared)
    } else {
      cached = Object.freeze(next)
    }
    return cached
  }

  let offStream = () => {}
  let offStreamEnd = () => {}
  const closeInternal = (roomClosing: boolean) => {
    if (closed) return
    closed = true
    if (deferredFlush !== null) clearTimeout(deferredFlush)
    deferredFlush = null
    offStream()
    offStreamEnd()
    capture.close(roomClosing)
    remote = Object.freeze([])
    changes.clear()
  }
  const lifecycle = bindRoomLifecycle(room, () => closeInternal(true))
  if (!lifecycle.isClosed()) {
    offStream = room.onPeerStream(addRemote)
    offStreamEnd = room.onPeerStreamEnd(removeRemote)
    for (const [peerId, stream, meta] of getRoomRemoteStreams(room)) addRemote(peerId, stream, meta)
  }

  const withRequest = (patch: Partial<CameraRequest>): Promise<CameraStatus> =>
    capture.setRequest({ ...capture.request, ...patch })

  return {
    getSnapshot,
    startCamera: () => capture.start(),
    stopCamera: () => capture.stop(),
    toggleCamera() {
      const status = capture.status
      if (status === 'live' || status === 'requesting') {
        capture.stop()
        return Promise.resolve(capture.status)
      }
      return capture.start()
    },
    switchDevice(next) {
      const id = normalizeDeviceId(next)
      if (closed) return Promise.resolve('off')
      return withRequest({ deviceId: id, exact: id !== null, facing: null, facingExact: false })
    },
    async flip() {
      if (closed) return 'off'
      const track = capture.track
      if (!track) {
        // Off (or between tracks): preselect the other facing for the next start.
        const current = capture.request.facing
        return withRequest({
          deviceId: null,
          exact: false,
          facing: current === 'environment' ? 'user' : 'environment',
          facingExact: false
        })
      }
      const settings = track.getSettings?.() ?? {}
      const inputs = await media.listVideoInputs()
      // Re-check: the camera may have stopped or changed while devices were listed.
      if (closed || capture.track !== track) return capture.status
      if (inputs.length < 2) return capture.status
      const nextDevice = () => {
        const at = inputs.findIndex((d) => d.deviceId === settings.deviceId)
        return withRequest({
          deviceId: inputs[(at + 1) % inputs.length]!.deviceId,
          exact: true,
          facing: null,
          facingExact: false
        })
      }
      const facingNow = toFacing(settings.facingMode)
      if (facingNow === null) return nextDevice()
      const result = await withRequest({
        deviceId: null,
        exact: false,
        facing: facingNow === 'user' ? 'environment' : 'user',
        facingExact: true
      })
      // A laptop camera may report a facing while the other camera (USB) reports none: no camera
      // faces the other way, so cycle to the next one instead.
      if (!closed && result === 'live' && capture.error?.code === 'not-found') return nextDevice()
      return result
    },
    setQuality(next) {
      const q = checkQuality(next)
      if (closed) return Promise.resolve('off')
      return withRequest({ quality: q })
    },
    onChange(fn, listenOptions) {
      return changes.add(fn, listenOptions)
    },
    close() {
      closeInternal(false)
      lifecycle.close()
    }
  }
}

/**
 * Create a headless camera controller attached to a `Room`: two states (live or off, never a
 * black soft-mute), device choice, front/back flip, quality presets, and the list of remote
 * cameras. Video only; the microphone stays with `createVoice()`.
 */
export function createCamera(room: Room, options?: CameraOptions): Camera {
  return createCameraWith(room, options, defaultCameraMediaAdapter)
}
