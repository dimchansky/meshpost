import type { MicError } from './voice.js'

interface AudioSessionLike {
  type: string
}

interface NavigatorWithAudioSession {
  audioSession?: AudioSessionLike
}

/** @internal */
export const defaultAudioConstraints: MediaTrackConstraints = Object.freeze({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true
})

/** @internal */
export function getIosAudioSession(): AudioSessionLike | null {
  if (typeof navigator === 'undefined') return null
  const session = (navigator as unknown as NavigatorWithAudioSession).audioSession
  return session && typeof session === 'object' && typeof session.type === 'string' ? session : null
}

/** @internal */
export function classifyMicError(err: unknown): MicError {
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
export function normalizeDeviceIdArg(deviceId: string | null | undefined): string | null {
  if (deviceId === undefined || deviceId === null || deviceId === '') return null
  if (typeof deviceId !== 'string' || deviceId.trim().length === 0) {
    throw new TypeError('Expected deviceId to be a non-empty string, null, or undefined')
  }
  return deviceId
}

/** @internal */
export function buildAudioConstraints(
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

/** @internal */
export function applyAudioVolume(audio: HTMLAudioElement, volume: number): void {
  try {
    audio.volume = volume
  } catch {
    // Ignore read-only volume property on certain iOS WebKit builds.
  }
}

/** @internal */
export function validatePeerIdArg(peerId: unknown): asserts peerId is string {
  if (typeof peerId !== 'string' || peerId.length === 0 || peerId.length > 128) {
    throw new TypeError('Expected a non-empty peerId string')
  }
}

/** @internal */
export function evictPeerPref(
  collection: {
    readonly size: number
    keys(): IterableIterator<string>
    delete(key: string): boolean
  },
  activePeers: ReadonlyMap<string, unknown>,
  maxSize: number
): void {
  if (collection.size < maxSize) return
  let victim: string | undefined
  for (const k of collection.keys()) {
    if (!activePeers.has(k)) {
      victim = k
      break
    }
  }
  victim ??= collection.keys().next().value
  if (victim !== undefined) collection.delete(victim)
}
