// Thin DOM controller binding playground buttons, zero-renegotiation mic switcher,
// per-peer audio controls, autoplay banner, and the `KeyM` shortcut to `createVoice()`.

import { listAudioInputs, onAudioInputsChange } from './mesh.js'
import { loadSavedMicDevice, saveMicDevice } from './session.js'

function isEditableTarget(target) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      Boolean(target.closest('input, textarea, select, [contenteditable]')))
  )
}

export function createVoiceController({
  voiceBtn,
  stopMicBtn,
  micSelect,
  audioUnlockBtn,
  getMesh,
  onStatusMessage,
  onChange
}) {
  let activeVoice = null
  let lastSnapshot = null
  let unsubscribe = null
  let unsubscribeDevices = null
  let prevMicActive = false
  let stoppingManually = false
  let enumerateEpoch = 0

  function hideMicSelect() {
    if (!micSelect) return
    if (document.activeElement === micSelect) voiceBtn.focus()
    micSelect.hidden = true
    micSelect.disabled = false
    micSelect.replaceChildren()
  }

  function renderMicOptions(devices) {
    if (!micSelect || !activeVoice) {
      hideMicSelect()
      return
    }
    const selectable = devices.filter((d) => d.deviceId !== 'default')
    if (selectable.length < 1) {
      hideMicSelect()
      return
    }
    micSelect.replaceChildren()
    micSelect.add(new Option('System default', ''))
    selectable.forEach((dev, idx) => {
      const label = dev.label || `Microphone ${idx + 1}`
      micSelect.add(new Option(label, dev.deviceId))
    })
    const savedId = loadSavedMicDevice()
    const currentId = activeVoice.deviceId ?? savedId
    if (currentId && selectable.some((d) => d.deviceId === currentId)) {
      micSelect.value = currentId
    } else {
      micSelect.value = ''
    }
    micSelect.hidden = false
  }

  async function refreshMicDevices() {
    if (!micSelect || !activeVoice) {
      hideMicSelect()
      return
    }
    const voice = activeVoice
    const myEpoch = ++enumerateEpoch
    const devices = await listAudioInputs()
    if (myEpoch !== enumerateEpoch || activeVoice !== voice) return
    renderMicOptions(devices)
  }

  function syncUi(snapshot) {
    const status = snapshot?.micStatus ?? 'off'
    const live = status === 'live'
    const softMuted = status === 'muted'
    const hasMic = live || softMuted

    voiceBtn.disabled = status === 'requesting'
    voiceBtn.textContent = live ? 'Mic: ON' : softMuted ? 'Mic: Muted' : 'Mic: OFF'
    voiceBtn.classList.toggle('voice-active', live)
    voiceBtn.classList.toggle('voice-muted', softMuted)

    if (!hasMic && document.activeElement === stopMicBtn) voiceBtn.focus()
    stopMicBtn.hidden = !hasMic
    audioUnlockBtn.hidden = !snapshot?.autoplayBlocked

    if (!activeVoice) {
      enumerateEpoch++
      hideMicSelect()
    } else if (micSelect && !micSelect.hidden && document.activeElement !== micSelect) {
      const target = snapshot?.deviceId ?? loadSavedMicDevice() ?? ''
      const nextVal = target && [...micSelect.options].some((o) => o.value === target) ? target : ''
      if (micSelect.value !== nextVal) micSelect.value = nextVal
    }
  }

  async function handleToggleMic() {
    const voice = activeVoice ?? getMesh()?.voice ?? null
    if (!voice || voice.micStatus === 'requesting') return
    const wasInactive = voice.micStatus === 'off' || voice.micStatus === 'error'
    const requestedId = wasInactive ? (voice.deviceId ?? loadSavedMicDevice()) : null
    const next = await voice.toggleMic()
    if (activeVoice !== voice) return
    if (wasInactive && next === 'live') {
      if (requestedId && voice.deviceId !== requestedId) {
        saveMicDevice('')
        onStatusMessage('Saved microphone unavailable; using default')
      } else {
        onStatusMessage('Microphone on')
      }
      void refreshMicDevices()
    } else if (next === 'error') {
      onStatusMessage(
        voice.micError?.code === 'insecure-context'
          ? 'Microphone access requires HTTPS or localhost'
          : 'Could not access microphone (check browser permissions)',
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
    stoppingManually = true
    activeVoice.stopMic()
    stoppingManually = false
    onStatusMessage('Microphone off')
  }

  if (micSelect) {
    micSelect.onchange = async () => {
      const voice = activeVoice
      if (!voice) return
      const targetDeviceId = micSelect.value || null
      micSelect.disabled = true
      try {
        await voice.switchDevice(targetDeviceId)
        if (activeVoice !== voice) return
        if (voice.micError) {
          onStatusMessage(voice.micError.message, true)
          const fallbackVal =
            voice.deviceId && [...micSelect.options].some((o) => o.value === voice.deviceId)
              ? voice.deviceId
              : ''
          micSelect.value = fallbackVal
        } else {
          saveMicDevice(targetDeviceId ?? '')
        }
      } catch (err) {
        if (activeVoice === voice) {
          onStatusMessage(err?.message || 'Could not switch microphone', true)
        }
      } finally {
        if (activeVoice === voice && micSelect) micSelect.disabled = false
      }
    }
  }

  audioUnlockBtn.onclick = () => {
    activeVoice?.unlockAudio()
  }

  window.addEventListener('keydown', (e) => {
    if (!activeVoice && !getMesh()) return
    if (e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.code !== 'KeyM') return
    if (isEditableTarget(e.target)) return
    void handleToggleMic()
  })

  return {
    attach(voice) {
      unsubscribe?.()
      unsubscribeDevices?.()
      activeVoice = voice
      lastSnapshot = voice.getSnapshot()
      prevMicActive = lastSnapshot.micStatus === 'live' || lastSnapshot.micStatus === 'muted'
      unsubscribeDevices = onAudioInputsChange((devices) => {
        if (activeVoice !== voice) return
        enumerateEpoch++
        renderMicOptions(devices)
      })
      syncUi(lastSnapshot)
      void refreshMicDevices()
      unsubscribe = voice.onChange((snapshot) => {
        lastSnapshot = snapshot
        const nowActive = snapshot.micStatus === 'live' || snapshot.micStatus === 'muted'
        if (prevMicActive && snapshot.micStatus === 'off' && !stoppingManually) {
          onStatusMessage('Microphone disconnected', true)
        }
        prevMicActive = nowActive
        syncUi(snapshot)
        onChange()
      })
    },
    hasRemoteAudio: (peerId) => Boolean(lastSnapshot?.remotePeers.includes(peerId)),
    isSpeaking: (peerId) =>
      Boolean(
        lastSnapshot &&
          !lastSnapshot.deafened &&
          !lastSnapshot.mutedPeers.includes(peerId) &&
          lastSnapshot.speakingPeers.includes(peerId)
      ),
    isSelfSpeaking: () => Boolean(lastSnapshot?.selfSpeaking),
    isPeerMuted: (peerId) => Boolean(lastSnapshot?.mutedPeers.includes(peerId)),
    setPeerMuted: (peerId, muted) => activeVoice?.setPeerMuted(peerId, muted),
    getPeerVolume: (peerId) => lastSnapshot?.peerVolumes[peerId] ?? 1,
    setPeerVolume: (peerId, vol) => activeVoice?.setPeerVolume(peerId, vol),
    reset() {
      unsubscribe?.()
      unsubscribe = null
      unsubscribeDevices?.()
      unsubscribeDevices = null
      activeVoice = null
      lastSnapshot = null
      prevMicActive = false
      stoppingManually = false
      enumerateEpoch++
      syncUi(null)
    }
  }
}
