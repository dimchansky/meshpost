// Room-scoped camera store: on/off, device and quality choice, flip, and the remote camera per
// peer. The camera is either sending or off (no soft mute); the chevron opens the camera menu.
import { computed, signal } from '@preact/signals'
import type {
  Camera,
  CameraQuality,
  CameraSnapshot,
  VideoInputDevice
} from '@dimchansky/meshpost/camera'
import { listVideoInputs, onVideoInputsChange } from '@dimchansky/meshpost/camera'
import { loadSavedCameraDevice, saveCameraDevice, saveCameraQuality } from '../lib/session'
import { showNotice } from './notices'
import { onRoomStart, session } from './room'

const idle: CameraSnapshot = {
  status: 'off',
  error: null,
  stopReason: null,
  switching: false,
  interrupted: false,
  deviceId: null,
  facingMode: null,
  quality: '720p',
  settings: null,
  localStream: null,
  remote: []
}

export const cameraSnapshot = signal<CameraSnapshot>(idle)
export const cameraDevices = signal<readonly VideoInputDevice[]>([])
/** The peer whose camera is enlarged, or null. */
export const spotlightPeer = signal<string | null>(null)

export const cameraStatus = computed(() => cameraSnapshot.value.status)
export const cameraOn = computed(
  () => cameraStatus.value === 'live' || cameraStatus.value === 'requesting'
)
/** Latest camera stream per peer (a peer that restarts its camera replaces its old stream). */
export const remoteCameras = computed(() => {
  const map = new Map<string, MediaStream>()
  for (const { peerId, stream } of cameraSnapshot.value.remote) map.set(peerId, stream)
  return map
})
/**
 * Flip is offered with two or more cameras, or when the live camera reports a facing (phones
 * may list a single placeholder device until permission is granted).
 */
export const canFlip = computed(
  () =>
    cameraDevices.value.length >= 2 ||
    (cameraStatus.value === 'live' && cameraSnapshot.value.facingMode !== null)
)

function camera(): Camera | null {
  return session.peek()?.camera ?? null
}

async function refreshDevices(c: Camera): Promise<void> {
  const devices = await listVideoInputs()
  if (camera() === c) cameraDevices.value = devices
}

/** Start the camera, or stop it. `getUserMedia()` runs inside this call (a user gesture). */
export async function pressCamera(): Promise<void> {
  const c = camera()
  if (!c) return
  const wasOff = c.getSnapshot().status === 'off' || c.getSnapshot().status === 'error'
  const requestedId = wasOff ? loadSavedCameraDevice() : null
  const next = await c.toggleCamera()
  if (camera() !== c) return
  if (!wasOff) {
    if (next === 'off') showNotice('Camera off')
    return
  }
  if (next === 'live') {
    const snap = c.getSnapshot()
    if (requestedId && snap.deviceId !== requestedId) {
      saveCameraDevice(null)
      showNotice('Saved camera unavailable; using default')
    } else showNotice('Camera on')
    // Before the first grant browsers list placeholders; the real list arrives now.
    await refreshDevices(c)
  } else if (next === 'error') {
    showNotice(c.getSnapshot().error?.message || 'Could not access the camera', true)
  }
}

export async function chooseCamera(deviceId: string | null): Promise<void> {
  const c = camera()
  if (!c) return
  const live = c.getSnapshot().status === 'live'
  await c.switchDevice(deviceId)
  if (camera() !== c) return
  const snap = c.getSnapshot()
  if (!live) {
    saveCameraDevice(deviceId)
    return
  }
  if (snap.error) showNotice(snap.error.message, true)
  else saveCameraDevice(deviceId)
}

/** Front ↔ back (or the next camera). Not saved: the saved device stays the user's choice. */
export async function flipCamera(): Promise<void> {
  const c = camera()
  if (!c) return
  await c.flip()
  if (camera() !== c) return
  const err = c.getSnapshot().error
  if (err) showNotice(err.message, true)
}

export async function setCameraQuality(quality: CameraQuality): Promise<void> {
  const c = camera()
  if (!c) return
  saveCameraQuality(quality)
  await c.setQuality(quality)
  if (camera() !== c) return
  const err = c.getSnapshot().error
  if (err) showNotice(err.message, true)
}

onRoomStart((signal) => {
  // session is set right after starters run; subscribe on the next microtask.
  queueMicrotask(() => {
    const c = camera()
    if (!c || signal.aborted) return
    cameraSnapshot.value = c.getSnapshot()
    let prevStop = cameraSnapshot.value.stopReason
    c.onChange(
      (snap) => {
        if (prevStop !== 'ended' && snap.stopReason === 'ended') {
          showNotice('Camera disconnected. Reconnect it or choose another camera.', true)
        }
        prevStop = snap.stopReason
        cameraSnapshot.value = snap
      },
      { signal }
    )
    onVideoInputsChange((d) => (cameraDevices.value = d), { immediate: true, signal })
  })
  signal.addEventListener(
    'abort',
    () => {
      cameraSnapshot.value = idle
      cameraDevices.value = []
      spotlightPeer.value = null
    },
    { once: true }
  )
})
