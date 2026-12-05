// Thin DOM controller binding playground buttons, zero-renegotiation mic switcher,
// per-peer audio controls, autoplay banner, and the `KeyM` shortcut to `createVoice()`.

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
  let prevMicActive = false
  let stoppingManually = false
  let deviceChangeAttached = false
  let enumerateEpoch = 0

  function hideMicSelect() {
    if (!micSelect) return
    if (document.activeElement === micSelect) voiceBtn.focus()
    micSelect.hidden = true
    micSelect.disabled = false
    micSelect.replaceChildren()
  }

  async function refreshMicDevices() {
    if (!micSelect) return
    const voice = activeVoice
    const status = voice?.micStatus ?? 'off'
    if (!voice || (status !== 'live' && status !== 'muted')) {
      hideMicSelect()
      return
    }
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.mediaDevices?.enumerateDevices !== 'function'
    ) {
      hideMicSelect()
      return
    }
    const myEpoch = ++enumerateEpoch
    let devices
    try {
      devices = await navigator.mediaDevices.enumerateDevices()
    } catch {
      if (myEpoch === enumerateEpoch) hideMicSelect()
      return
    }
    if (
      myEpoch !== enumerateEpoch ||
      activeVoice !== voice ||
      (voice.micStatus !== 'live' && voice.micStatus !== 'muted')
    ) {
      return
    }
    const inputs = devices.filter(
      (d) => d && d.kind === 'audioinput' && typeof d.deviceId === 'string' && d.deviceId.length > 0
    )
    if (inputs.length < 2) {
      hideMicSelect()
      return
    }
    micSelect.replaceChildren()
    inputs.forEach((dev, idx) => {
      const label = (dev.label && dev.label.trim()) || `Microphone ${idx + 1}`
      micSelect.add(new Option(label, dev.deviceId))
    })
    const currentId = voice.deviceId
    if (currentId && inputs.some((d) => d.deviceId === currentId)) {
      micSelect.value = currentId
    } else if (inputs[0]) {
      micSelect.value = inputs[0].deviceId
    }
    micSelect.hidden = false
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

    if (hasMic) {
      void refreshMicDevices()
    } else {
      enumerateEpoch++
      hideMicSelect()
    }
  }

  async function handleToggleMic() {
    const voice = activeVoice ?? getMesh()?.voice ?? null
    if (!voice || voice.micStatus === 'requesting') return
    const wasInactive = voice.micStatus === 'off' || voice.micStatus === 'error'
    const next = await voice.toggleMic()
    if (activeVoice !== voice) return
    if (wasInactive && next === 'live') {
      onStatusMessage('Microphone on')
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
          if (voice.deviceId && [...micSelect.options].some((o) => o.value === voice.deviceId)) {
            micSelect.value = voice.deviceId
          }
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

  const onDeviceChange = () => {
    void refreshMicDevices()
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
      activeVoice = voice
      lastSnapshot = voice.getSnapshot()
      prevMicActive = lastSnapshot.micStatus === 'live' || lastSnapshot.micStatus === 'muted'
      if (!deviceChangeAttached && typeof navigator !== 'undefined') {
        navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange)
        deviceChangeAttached = true
      }
      syncUi(lastSnapshot)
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
      activeVoice = null
      lastSnapshot = null
      prevMicActive = false
      stoppingManually = false
      enumerateEpoch++
      if (deviceChangeAttached && typeof navigator !== 'undefined') {
        navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange)
        deviceChangeAttached = false
      }
      syncUi(null)
    }
  }
}
