// Room-scoped voice store: mic state machine, device list, per-peer volume/mute, notices.
// Phone-call semantics: tap = start mic (off → live) or mute/unmute (live ↔ muted);
// "Turn off microphone" releases the hardware; the chevron opens the device menu.
import { computed, signal } from '@preact/signals'
import type { AudioInputDevice, Voice, VoiceSnapshot } from '@dimchansky/meshpost/voice'
import { listAudioInputs, onAudioInputsChange } from '@dimchansky/meshpost/voice'
import { loadSavedMicDevice, saveMicDevice } from '../lib/session'
import { onRoomStart, session } from './room'

const idle: VoiceSnapshot = {
  micStatus: 'off',
  micError: null,
  micStopReason: null,
  deviceId: null,
  autoplayBlocked: false,
  deafened: false,
  volume: 1,
  selfSpeaking: false,
  remotePeers: [],
  speakingPeers: [],
  mutedPeers: [],
  peerVolumes: {}
}

export const voiceSnapshot = signal<VoiceSnapshot>(idle)
export const micDevices = signal<readonly AudioInputDevice[]>([])
export const switchingDevice = signal(false)
/** Latest user-facing notice ({ text, error }), shown as a toast above the call dock. */
export const voiceNotice = signal<{ id: number; text: string; error: boolean } | null>(null)

export const micStatus = computed(() => voiceSnapshot.value.micStatus)
export const hasMic = computed(() => micStatus.value === 'live' || micStatus.value === 'muted')
export const speaking = computed(() => new Set(voiceSnapshot.value.speakingPeers))

let noticeId = 0
function notice(text: string, error = false): void {
  voiceNotice.value = { id: ++noticeId, text, error }
}

function voice(): Voice | null {
  return session.peek()?.voice ?? null
}

/** Selectable inputs: the browser's `default` alias duplicates a real device, so hide it. */
export const selectableDevices = computed(() =>
  micDevices.value.filter((d) => d.deviceId !== 'default')
)

export async function pressMic(): Promise<void> {
  const v = voice()
  if (!v || v.micStatus === 'requesting') return
  const wasInactive = v.micStatus === 'off' || v.micStatus === 'error'
  const requestedId = wasInactive ? loadSavedMicDevice() || null : null
  const next = await v.toggleMic()
  if (voice() !== v) return
  if (wasInactive && next === 'live') {
    if (requestedId && v.deviceId !== requestedId) {
      saveMicDevice('')
      notice('Saved microphone unavailable; using default')
    } else notice('Microphone on')
    const devices = await listAudioInputs()
    if (voice() === v) micDevices.value = devices
  } else if (next === 'error') {
    notice(v.micError?.message || 'Could not access microphone (check browser permissions)', true)
  }
}

export function turnMicOff(): void {
  const v = voice()
  if (!v || (v.micStatus !== 'live' && v.micStatus !== 'muted')) return
  v.stopMic()
  notice('Microphone off')
}

export async function chooseDevice(deviceId: string | null): Promise<void> {
  const v = voice()
  if (!v || v.micStatus === 'requesting' || switchingDevice.peek()) return
  switchingDevice.value = true
  try {
    if (v.micStatus === 'off' || v.micStatus === 'error') {
      // Not live: just remember the choice for the next start.
      saveMicDevice(deviceId ?? '')
      await v.switchDevice(deviceId)
      return
    }
    await v.switchDevice(deviceId)
    if (voice() !== v) return
    if (v.micError) notice(v.micError.message, true)
    else if (v.micStopReason !== null || (deviceId !== null && v.deviceId !== deviceId)) {
      if (v.micStopReason === 'ended') {
        notice('Microphone ended during switch. Tap the mic to start again.', true)
      }
    } else saveMicDevice(deviceId ?? '')
  } catch (err) {
    if (voice() === v) {
      notice(
        err instanceof Error && err.message
          ? err.message
          : 'Could not switch microphone. Check that the device is connected and try again.',
        true
      )
    }
  } finally {
    if (voice() === v) switchingDevice.value = false
  }
}

export function setDeafened(on: boolean): void {
  voice()?.setDeafened(on)
}
export function setPeerVolume(peerId: string, v: number): void {
  voice()?.setPeerVolume(peerId, v)
}
export function setPeerMuted(peerId: string, muted: boolean): void {
  voice()?.setPeerMuted(peerId, muted)
}
export function unlockAudio(): void {
  voice()?.unlockAudio()
}

onRoomStart((signal) => {
  // session is set right after starters run; subscribe on the next microtask.
  queueMicrotask(() => {
    const v = voice()
    if (!v || signal.aborted) return
    voiceSnapshot.value = v.getSnapshot()
    let prevStop = voiceSnapshot.value.micStopReason
    v.onChange(
      (snap) => {
        if (prevStop !== 'ended' && snap.micStopReason === 'ended') {
          notice('Microphone disconnected. Reconnect it or choose another microphone.', true)
        }
        prevStop = snap.micStopReason
        voiceSnapshot.value = snap
      },
      { signal }
    )
    onAudioInputsChange((d) => (micDevices.value = d), { immediate: true, signal })
  })
  signal.addEventListener(
    'abort',
    () => {
      voiceSnapshot.value = idle
      voiceNotice.value = null
      micDevices.value = []
      switchingDevice.value = false
    },
    { once: true }
  )
})
