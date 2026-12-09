// Voice store against a scripted fake Voice: start/fallback notices, device choice persistence,
// turn-off, and stale-room guards.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@dimchansky/meshpost/voice', () => ({
  listAudioInputs: vi.fn(async () => []),
  onAudioInputsChange: vi.fn(() => () => {})
}))

const { session } = await import('../src/state/room')
const voice = await import('../src/state/voice')
const notices = await import('../src/state/notices')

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

type Status = 'off' | 'requesting' | 'live' | 'muted' | 'error'

function fakeVoice(
  script: { startDevice?: string | null; failStart?: string; switchError?: string } = {}
) {
  const v = {
    micStatus: 'off' as Status,
    deviceId: null as string | null,
    micError: null as { message: string } | null,
    micStopReason: null as string | null,
    calls: [] as string[],
    async toggleMic() {
      v.calls.push('toggle')
      if (v.micStatus === 'live') v.micStatus = 'muted'
      else if (v.micStatus === 'muted') v.micStatus = 'live'
      else if (script.failStart) {
        v.micStatus = 'error'
        v.micError = { message: script.failStart }
      } else {
        v.micStatus = 'live'
        v.deviceId = script.startDevice === undefined ? 'builtin' : script.startDevice
      }
      return v.micStatus
    },
    stopMic() {
      v.calls.push('stop')
      v.micStatus = 'off'
      v.micStopReason = 'stopped'
    },
    async switchDevice(id: string | null) {
      v.calls.push('switch:' + id)
      if (script.switchError) throw new Error(script.switchError)
      v.deviceId = id
      return v.micStatus
    },
    setDeafened: vi.fn(),
    setPeerVolume: vi.fn(),
    setPeerMuted: vi.fn(),
    unlockAudio: vi.fn()
  }
  session.value = { voice: v } as never
  return v
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  notices.notice.value = null
})
afterEach(() => {
  session.value = null
  vi.unstubAllGlobals()
})

describe('voice store', () => {
  it('starts the mic with a notice, then toggles mute', async () => {
    const v = fakeVoice()
    await voice.pressMic()
    expect(v.micStatus).toBe('live')
    expect(notices.notice.value?.text).toBe('Microphone on')
    await voice.pressMic()
    expect(v.micStatus).toBe('muted')
  })

  it('reports and forgets a saved device that is gone', async () => {
    localStorage.setItem('meshpost-mic-device', 'usb')
    fakeVoice({ startDevice: 'builtin' })
    await voice.pressMic()
    expect(notices.notice.value).toMatchObject({
      text: 'Saved microphone unavailable; using default',
      error: false
    })
    expect(localStorage.getItem('meshpost-mic-device')).toBeNull()
  })

  it('surfaces start errors as error notices', async () => {
    fakeVoice({ failStart: 'Permission denied' })
    await voice.pressMic()
    expect(notices.notice.value).toMatchObject({ text: 'Permission denied', error: true })
  })

  it('remembers a chosen device whether or not the mic is on', async () => {
    const v = fakeVoice()
    await voice.chooseDevice('usb')
    expect(v.calls).toEqual(['switch:usb'])
    expect(localStorage.getItem('meshpost-mic-device')).toBe('usb')
    await voice.pressMic()
    await voice.chooseDevice(null)
    expect(localStorage.getItem('meshpost-mic-device')).toBeNull()
    expect(voice.switchingDevice.value).toBe(false)
  })

  it('does not save a device the switch failed to reach, and reports the error', async () => {
    const v = fakeVoice({ switchError: 'Device busy' })
    await voice.pressMic()
    v.calls.length = 0
    await voice.chooseDevice('usb')
    expect(localStorage.getItem('meshpost-mic-device')).toBeNull()
    expect(notices.notice.value).toMatchObject({ text: 'Device busy', error: true })
    expect(voice.switchingDevice.value).toBe(false)
  })

  it('turns the mic off only when it holds the hardware', async () => {
    const v = fakeVoice()
    voice.turnMicOff()
    expect(v.calls).toEqual([])
    await voice.pressMic()
    voice.turnMicOff()
    expect(v.micStatus).toBe('off')
    expect(notices.notice.value?.text).toBe('Microphone off')
  })

  it('ignores results that arrive after the room changed', async () => {
    const v = fakeVoice()
    const pending = voice.pressMic()
    session.value = null
    await pending
    expect(v.micStatus).toBe('live')
    expect(notices.notice.value).toBeNull()
  })

  it('selectable devices hide the browser default alias', () => {
    voice.micDevices.value = [
      { deviceId: 'default', label: 'Default', groupId: 'g' },
      { deviceId: 'b', label: 'B', groupId: 'g' }
    ] as never
    expect(voice.selectableDevices.value.map((d) => d.deviceId)).toEqual(['b'])
  })
})
