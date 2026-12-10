// Camera store against a scripted fake Camera: on/off notices, a saved device that is gone,
// device and quality persistence, flip errors, and stale-room guards. Also the saved-quality
// validation in lib/session.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@dimchansky/meshpost/camera', () => ({
  listVideoInputs: vi.fn(async () => [
    { deviceId: 'front', label: 'Front' },
    { deviceId: 'back', label: 'Back' }
  ]),
  onVideoInputsChange: vi.fn(() => () => {})
}))

const { session } = await import('../src/state/room')
const cam = await import('../src/state/camera')
const notices = await import('../src/state/notices')
const { loadSavedCameraQuality, saveCameraQuality } = await import('../src/lib/session')

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k)
  }
}

type Status = 'off' | 'requesting' | 'live' | 'error'

function fakeCamera(
  script: {
    startDevice?: string
    failStart?: string
    switchError?: string
    flipError?: string
  } = {}
) {
  const snap = {
    status: 'off' as Status,
    error: null as { code: string; message: string } | null,
    deviceId: null as string | null,
    quality: '720p'
  }
  const c = {
    calls: [] as string[],
    snap,
    getSnapshot: () => ({ ...snap }),
    async toggleCamera() {
      c.calls.push('toggle')
      if (snap.status === 'live') snap.status = 'off'
      else if (script.failStart) {
        snap.status = 'error'
        snap.error = { code: 'permission-denied', message: script.failStart }
      } else {
        snap.status = 'live'
        snap.error = null
        snap.deviceId = script.startDevice ?? 'front'
      }
      return snap.status
    },
    async switchDevice(id: string | null) {
      c.calls.push('switch:' + id)
      if (script.switchError && snap.status === 'live') {
        snap.error = { code: 'not-found', message: script.switchError }
      } else snap.deviceId = id
    },
    async flip() {
      c.calls.push('flip')
      if (script.flipError) snap.error = { code: 'not-found', message: script.flipError }
    },
    async setQuality(q: string) {
      c.calls.push('quality:' + q)
      snap.quality = q
    }
  }
  session.value = { camera: c } as never
  return c
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  notices.notice.value = null
})
afterEach(() => {
  session.value = null
  vi.unstubAllGlobals()
})

describe('camera store', () => {
  it('turns the camera on and off with notices, then lists the real devices', async () => {
    const c = fakeCamera()
    await cam.pressCamera()
    expect(c.snap.status).toBe('live')
    expect(notices.notice.value?.text).toBe('Camera on')
    expect(cam.cameraDevices.value.map((d) => d.deviceId)).toEqual(['front', 'back'])
    await cam.pressCamera()
    expect(c.snap.status).toBe('off')
    expect(notices.notice.value?.text).toBe('Camera off')
  })

  it('reports and forgets a saved camera that is gone', async () => {
    localStorage.setItem('meshpost-camera-device', 'usb-cam')
    fakeCamera({ startDevice: 'front' })
    await cam.pressCamera()
    expect(notices.notice.value).toMatchObject({
      text: 'Saved camera unavailable; using default',
      error: false
    })
    expect(localStorage.getItem('meshpost-camera-device')).toBeNull()
  })

  it('surfaces start errors as error notices', async () => {
    fakeCamera({ failStart: 'Camera permission denied' })
    await cam.pressCamera()
    expect(notices.notice.value).toMatchObject({ text: 'Camera permission denied', error: true })
  })

  it('saves a chosen camera, unless switching the live camera failed', async () => {
    fakeCamera()
    await cam.chooseCamera('back')
    expect(localStorage.getItem('meshpost-camera-device')).toBe('back')
    session.value = null
    fakeCamera({ switchError: 'Camera not found', startDevice: 'back' })
    await cam.pressCamera()
    await cam.chooseCamera('front')
    expect(localStorage.getItem('meshpost-camera-device')).toBe('back')
    expect(notices.notice.value).toMatchObject({ text: 'Camera not found', error: true })
  })

  it('flips without saving, and reports flip errors', async () => {
    const c = fakeCamera({ flipError: 'No other camera' })
    await cam.flipCamera()
    expect(c.calls).toEqual(['flip'])
    expect(localStorage.getItem('meshpost-camera-device')).toBeNull()
    expect(notices.notice.value).toMatchObject({ text: 'No other camera', error: true })
  })

  it('saves the quality and applies it', async () => {
    const c = fakeCamera()
    await cam.setCameraQuality('1080p')
    expect(c.calls).toEqual(['quality:1080p'])
    expect(loadSavedCameraQuality()).toBe('1080p')
  })

  it('ignores results that arrive after the room changed', async () => {
    fakeCamera()
    const pending = cam.pressCamera()
    session.value = null
    await pending
    expect(notices.notice.value).toBeNull()
  })
})

describe('session: saved camera quality', () => {
  it('falls back to 720p for a missing or unknown value', () => {
    expect(loadSavedCameraQuality()).toBe('720p')
    localStorage.setItem('meshpost-camera-quality', '4k')
    expect(loadSavedCameraQuality()).toBe('720p')
    saveCameraQuality('auto')
    expect(loadSavedCameraQuality()).toBe('auto')
    saveCameraQuality('8k' as never)
    expect(loadSavedCameraQuality()).toBe('auto')
  })
})
