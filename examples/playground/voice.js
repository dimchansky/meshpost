// Thin DOM controller binding playground buttons, autoplay banner, and the
// layout-independent `KeyM` shortcut to Meshpost's headless `createVoice()` API.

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
  audioUnlockBtn,
  getMesh,
  onStatusMessage,
  onChange
}) {
  let activeVoice = null
  let unsubscribe = null
  let prevMicActive = false
  let stoppingManually = false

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
  }

  async function handleToggleMic() {
    const voice = activeVoice ?? getMesh()?.voice ?? null
    if (!voice || voice.micStatus === 'requesting') return
    const wasInactive = voice.micStatus === 'off' || voice.micStatus === 'error'
    const next = await voice.toggleMic()
    if (activeVoice !== voice) return
    if (wasInactive && next === 'live') {
      onStatusMessage('Microphone on')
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
      prevMicActive = voice.micStatus === 'live' || voice.micStatus === 'muted'
      syncUi(voice.getSnapshot())
      unsubscribe = voice.onChange((snapshot) => {
        const nowActive = snapshot.micStatus === 'live' || snapshot.micStatus === 'muted'
        if (prevMicActive && snapshot.micStatus === 'off' && !stoppingManually) {
          onStatusMessage('Microphone disconnected', true)
        }
        prevMicActive = nowActive
        syncUi(snapshot)
        onChange()
      })
    },
    hasRemoteAudio: (peerId) => Boolean(activeVoice?.remotePeers.includes(peerId)),
    isSpeaking: (peerId) => Boolean(activeVoice?.speakingPeers.includes(peerId)),
    isSelfSpeaking: () => Boolean(activeVoice?.selfSpeaking),
    reset() {
      unsubscribe?.()
      unsubscribe = null
      activeVoice = null
      prevMicActive = false
      stoppingManually = false
      syncUi(null)
    }
  }
}
