// Thin DOM controller binding playground voice buttons, zero-renegotiation mic switcher,
// autoplay banner, and the `KeyM` shortcut to `createVoice()`.

import { listAudioInputs, onAudioInputsChange } from './mesh.js'
import { isEditableTarget, loadSavedMicDevice, saveMicDevice } from './session.js'

export function createVoiceController({
  voiceBtn,
  stopMicBtn,
  micSelect,
  audioUnlockBtn,
  isShortcutBlocked,
  onStatusMessage,
  onChange
}) {
  let activeVoice = null
  let unsubscribe = null
  let unsubscribeDevices = null
  let switchingDevice = false
  let prevStopReason = null

  function syncMicSelectValue(targetId) {
    const val = targetId && [...micSelect.options].some((o) => o.value === targetId) ? targetId : ''
    if (micSelect.value !== val) micSelect.value = val
  }

  function hideMicSelect() {
    if (document.activeElement === micSelect) voiceBtn.focus()
    micSelect.hidden = true
    micSelect.disabled = false
    micSelect.replaceChildren()
  }

  function renderMicOptions(devices) {
    if (!activeVoice) {
      hideMicSelect()
      return
    }
    const selectable = devices.filter((d) => d.deviceId !== 'default')
    if (selectable.length < 1) {
      hideMicSelect()
      return
    }
    micSelect.replaceChildren(new Option('System default', ''))
    selectable.forEach((dev, idx) => {
      micSelect.add(new Option(dev.label || `Microphone ${idx + 1}`, dev.deviceId))
    })
    syncMicSelectValue(activeVoice.deviceId ?? loadSavedMicDevice())
    micSelect.hidden = false
  }

  function syncUi(snapshot) {
    const status = snapshot?.micStatus ?? 'off'
    const live = status === 'live'
    const softMuted = status === 'muted'
    const hasMic = live || softMuted

    if (status === 'requesting') voiceBtn.setAttribute('aria-disabled', 'true')
    else voiceBtn.removeAttribute('aria-disabled')
    voiceBtn.textContent =
      status === 'requesting'
        ? 'Starting…'
        : live
          ? 'Mic: ON'
          : softMuted
            ? 'Mic: Muted'
            : 'Mic: OFF'
    voiceBtn.classList.toggle('voice-active', live)
    voiceBtn.classList.toggle('voice-muted', softMuted)

    if (!hasMic && document.activeElement === stopMicBtn) voiceBtn.focus()
    stopMicBtn.hidden = !hasMic
    audioUnlockBtn.hidden = !snapshot?.autoplayBlocked

    if (!activeVoice) {
      hideMicSelect()
    } else {
      micSelect.disabled = switchingDevice || status === 'requesting'
      if (!micSelect.hidden && document.activeElement !== micSelect) {
        syncMicSelectValue(snapshot?.deviceId ?? loadSavedMicDevice())
      }
    }
  }

  async function handleToggleMic() {
    const voice = activeVoice
    if (!voice || voice.micStatus === 'requesting') return
    const wasInactive = voice.micStatus === 'off' || voice.micStatus === 'error'
    // Only an explicitly chosen (saved) device can be "unavailable"; with System default the
    // resolved device may legitimately differ between sessions.
    const requestedId = wasInactive ? loadSavedMicDevice() || null : null
    const next = await voice.toggleMic()
    if (activeVoice !== voice) return
    if (wasInactive && next === 'live') {
      if (requestedId && voice.deviceId !== requestedId) {
        saveMicDevice('')
        onStatusMessage('Saved microphone unavailable; using default')
      } else {
        onStatusMessage('Microphone on')
      }
      // Re-enumerate once mic permission is granted so hardware labels populate.
      const devices = await listAudioInputs()
      if (activeVoice === voice) renderMicOptions(devices)
    } else if (next === 'error') {
      onStatusMessage(
        voice.micError?.message || 'Could not access microphone (check browser permissions)',
        true
      )
    }
  }

  voiceBtn.onclick = () => {
    void handleToggleMic()
  }

  stopMicBtn.onclick = () => {
    if (!activeVoice) return
    if (activeVoice.micStatus !== 'live' && activeVoice.micStatus !== 'muted') return
    activeVoice.stopMic()
    onStatusMessage('Microphone off')
  }

  micSelect.onchange = async () => {
    const voice = activeVoice
    if (!voice || voice.micStatus === 'requesting') return
    const targetDeviceId = micSelect.value || null
    switchingDevice = true
    micSelect.disabled = true
    try {
      await voice.switchDevice(targetDeviceId)
      if (activeVoice !== voice) return
      if (voice.micError) {
        onStatusMessage(voice.micError.message, true)
        syncMicSelectValue(voice.deviceId)
      } else if (
        voice.micStopReason !== null ||
        (targetDeviceId !== null && voice.deviceId !== targetDeviceId)
      ) {
        if (voice.micStopReason === 'ended') {
          onStatusMessage('Microphone ended during switch. Click Mic to start again.', true)
        }
        syncMicSelectValue(voice.deviceId)
      } else {
        saveMicDevice(targetDeviceId ?? '')
      }
    } catch (err) {
      if (activeVoice === voice) {
        onStatusMessage(
          err?.message ||
            'Could not switch microphone. Check that the device is connected and try again.',
          true
        )
      }
    } finally {
      switchingDevice = false
      if (activeVoice === voice) micSelect.disabled = voice.micStatus === 'requesting'
    }
  }

  audioUnlockBtn.onclick = () => {
    activeVoice?.unlockAudio()
  }

  const handleKeyDown = (e) => {
    if (!activeVoice) return
    if (e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
    if (e.code !== 'KeyM' || isEditableTarget(e.target) || isShortcutBlocked()) return
    void handleToggleMic()
  }
  window.addEventListener('keydown', handleKeyDown)

  return {
    attach(voice) {
      unsubscribe?.()
      unsubscribeDevices?.()
      activeVoice = voice
      switchingDevice = false
      const initial = voice.getSnapshot()
      prevStopReason = initial.micStopReason
      unsubscribeDevices = onAudioInputsChange(
        (devices) => {
          if (activeVoice === voice) renderMicOptions(devices)
        },
        { immediate: true }
      )
      syncUi(initial)
      unsubscribe = voice.onChange((snapshot) => {
        if (prevStopReason !== 'ended' && snapshot.micStopReason === 'ended') {
          onStatusMessage(
            'Microphone disconnected. Reconnect it or choose another microphone.',
            true
          )
        }
        prevStopReason = snapshot.micStopReason
        syncUi(snapshot)
        onChange()
      })
    },
    reset() {
      unsubscribe?.()
      unsubscribe = null
      unsubscribeDevices?.()
      unsubscribeDevices = null
      activeVoice = null
      switchingDevice = false
      prevStopReason = null
      syncUi(null)
    },
    dispose() {
      this.reset()
      window.removeEventListener('keydown', handleKeyDown)
    }
  }
}
