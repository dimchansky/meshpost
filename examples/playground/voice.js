// P2P Voice Chat helper: always-on remote <audio> playback with Autoplay Policy
// recovery, 3-state local mic toggle (Mic: OFF / ON / Muted) + hardware release,
// layout-independent `M` shortcut, and a shared lazy AudioContext speaking meter
// for both remote peers and the local microphone.

const GESTURE_EVENTS = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']
const CAPTURE_OPTS = { capture: true }
const SPEAKING_THRESHOLD = 0.03

function isAudioCtxPaused(ctx) {
  return Boolean(ctx && ctx.state !== 'running' && ctx.state !== 'closed')
}

function isEditableTarget(target) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      Boolean(target.closest('input, textarea, select, [contenteditable]')))
  )
}

function isAnalyserActive(analyser, data) {
  if (!analyser || !data) return false
  analyser.getByteTimeDomainData(data)
  let sum = 0
  for (let i = 0; i < data.length; i++) {
    const d = (data[i] - 128) / 128
    sum += d * d
  }
  return Math.sqrt(sum / data.length) > SPEAKING_THRESHOLD
}

export function createVoiceController({
  voiceBtn,
  stopMicBtn,
  audioUnlockBtn,
  getMesh,
  onStatusMessage,
  onChange
}) {
  let localStream = null
  let localMeter = null
  let selfSpeaking = false
  let muted = false
  let requesting = false
  let audioCtx = null
  let silentSink = null
  let meterTimer
  let autoplayBlocked = false
  let gestureListenersAttached = false
  const remotePeers = new Map() // peerId -> Map<streamId, { audio, blocked, analyser, source, data }>
  const speakingPeers = new Set()

  function updateButtons() {
    const live = Boolean(localStream) && !muted
    const softMuted = Boolean(localStream) && muted
    voiceBtn.textContent = live ? 'Mic: ON' : softMuted ? 'Mic: Muted' : 'Mic: OFF'
    voiceBtn.classList.toggle('voice-active', live)
    voiceBtn.classList.toggle('voice-muted', softMuted)
    if (!localStream && document.activeElement === stopMicBtn) voiceBtn.focus()
    stopMicBtn.hidden = !localStream
  }

  function hasBlockedRemoteAudio() {
    for (const streams of remotePeers.values()) {
      for (const entry of streams.values()) {
        if (entry.blocked || entry.audio.paused) return true
      }
    }
    return false
  }

  function attachGestureListeners() {
    if (gestureListenersAttached) return
    gestureListenersAttached = true
    for (const type of GESTURE_EVENTS) {
      window.addEventListener(type, unlockAudio, CAPTURE_OPTS)
    }
  }

  function detachGestureListeners() {
    if (!gestureListenersAttached) return
    gestureListenersAttached = false
    for (const type of GESTURE_EVENTS) {
      window.removeEventListener(type, unlockAudio, CAPTURE_OPTS)
    }
  }

  function markAutoplayBlocked() {
    autoplayBlocked = true
    audioUnlockBtn.hidden = false
    attachGestureListeners()
  }

  function clearAutoplayBlocked() {
    autoplayBlocked = false
    audioUnlockBtn.hidden = true
    if (!isAudioCtxPaused(audioCtx)) {
      detachGestureListeners()
    }
  }

  function reconcileAudioUnlockState() {
    if (autoplayBlocked && !hasBlockedRemoteAudio()) {
      autoplayBlocked = false
      audioUnlockBtn.hidden = true
    }
    if (!autoplayBlocked && !isAudioCtxPaused(audioCtx)) {
      detachGestureListeners()
    }
  }

  function tryPlayEntry(peerId, streamId, entry) {
    void entry.audio
      .play()
      .then(() => {
        if (remotePeers.get(peerId)?.get(streamId) !== entry) return
        entry.blocked = false
        reconcileAudioUnlockState()
      })
      .catch((err) => {
        if (err?.name !== 'NotAllowedError') return
        if (remotePeers.get(peerId)?.get(streamId) !== entry) return
        entry.blocked = true
        markAutoplayBlocked()
      })
  }

  // Never gate on an in-flight boolean or await audioCtx.resume(): on iOS Safari,
  // pointerdown is not a media activation gesture and leaves audioCtx.resume()
  // pending forever until a subsequent touchend/pointerup/click calls resume() again.
  function unlockAudio() {
    if (isAudioCtxPaused(audioCtx)) {
      void audioCtx
        .resume()
        .then(() => reconcileAudioUnlockState())
        .catch(() => {})
    }
    let attemptedPlay = false
    for (const [peerId, streams] of remotePeers) {
      for (const [streamId, entry] of streams) {
        if (entry.audio.paused) {
          attemptedPlay = true
          tryPlayEntry(peerId, streamId, entry)
        }
      }
    }
    if (!attemptedPlay) {
      reconcileAudioUnlockState()
    }
  }

  function ensureMeter() {
    if (meterTimer || (remotePeers.size === 0 && !localMeter)) return
    meterTimer = setInterval(() => {
      let changed = false
      for (const [peerId, streams] of remotePeers) {
        let active = false
        for (const entry of streams.values()) {
          if (isAnalyserActive(entry.analyser, entry.data)) {
            active = true
            break
          }
        }
        const was = speakingPeers.has(peerId)
        if (active && !was) {
          speakingPeers.add(peerId)
          changed = true
        } else if (!active && was) {
          speakingPeers.delete(peerId)
          changed = true
        }
      }

      const nextSelf =
        Boolean(localStream) && !muted && isAnalyserActive(localMeter?.analyser, localMeter?.data)
      if (nextSelf !== selfSpeaking) {
        selfSpeaking = nextSelf
        changed = true
      }

      if (changed) onChange()
    }, 180)
  }

  function stopMeterIfEmpty() {
    if (remotePeers.size === 0) {
      speakingPeers.clear()
      clearAutoplayBlocked()
    }
    if (remotePeers.size > 0 || localMeter) return
    clearInterval(meterTimer)
    meterTimer = undefined
    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      silentSink?.disconnect()
      silentSink = null
      ctx.onstatechange = null
      void ctx.close().catch(() => {})
    }
    detachGestureListeners()
  }

  function createAnalyser(stream) {
    if (typeof AudioContext !== 'function') return {}
    try {
      if (!audioCtx) {
        const ctx = new AudioContext()
        ctx.onstatechange = () => {
          if (audioCtx !== ctx) return
          if (isAudioCtxPaused(ctx)) attachGestureListeners()
          else reconcileAudioUnlockState()
        }
        const gain = ctx.createGain()
        gain.gain.value = 0
        gain.connect(ctx.destination)
        audioCtx = ctx
        silentSink = gain
      }
      if (isAudioCtxPaused(audioCtx)) {
        void audioCtx.resume().catch(() => {})
        attachGestureListeners()
      }
      const source = audioCtx.createMediaStreamSource(stream)
      const analyser = audioCtx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      if (silentSink) analyser.connect(silentSink)
      return { source, analyser, data: new Uint8Array(analyser.fftSize) }
    } catch {
      return {}
    }
  }

  function stopLocal(detachFromRoom = true) {
    const wasSpeaking = selfSpeaking
    selfSpeaking = false
    if (localMeter) {
      localMeter.source?.disconnect()
      localMeter.analyser?.disconnect()
      localMeter = null
    }
    if (!localStream) {
      muted = false
      updateButtons()
      stopMeterIfEmpty()
      if (wasSpeaking) onChange()
      return
    }
    const stream = localStream
    localStream = null
    muted = false
    const mesh = getMesh()
    if (detachFromRoom && mesh) mesh.removeStream(stream)
    for (const track of stream.getTracks()) track.stop()
    updateButtons()
    stopMeterIfEmpty()
    if (wasSpeaking) onChange()
  }

  async function toggleMic() {
    const activeMesh = getMesh()
    if (!activeMesh || requesting) return
    if (localStream) {
      muted = !muted
      for (const track of localStream.getAudioTracks()) track.enabled = !muted
      if (muted && selfSpeaking) {
        selfSpeaking = false
        onChange()
      }
      updateButtons()
      return
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      onStatusMessage('Microphone access requires HTTPS or localhost', true)
      return
    }
    requesting = true
    voiceBtn.disabled = true
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      })
      if (getMesh() !== activeMesh) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      localStream = stream
      muted = false
      const meter = createAnalyser(stream)
      localMeter = meter.analyser ? meter : null
      ensureMeter()
      for (const track of stream.getAudioTracks()) {
        track.addEventListener(
          'ended',
          () => {
            if (localStream !== stream) return
            stopLocal(true)
            onStatusMessage('Microphone disconnected', true)
          },
          { once: true }
        )
      }
      activeMesh.addStream(stream)
      unlockAudio()
      updateButtons()
      onStatusMessage('Microphone on')
    } catch {
      onStatusMessage('Could not access microphone (check browser permissions)', true)
    } finally {
      requesting = false
      voiceBtn.disabled = false
    }
  }

  voiceBtn.onclick = () => {
    void toggleMic()
  }

  stopMicBtn.onclick = () => {
    if (!localStream) return
    stopLocal(true)
    onStatusMessage('Microphone off')
  }

  audioUnlockBtn.onclick = () => {
    unlockAudio()
  }

  window.addEventListener('keydown', (e) => {
    if (!getMesh()) return
    if (e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.code !== 'KeyM') return
    if (isEditableTarget(e.target)) return
    void toggleMic()
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !getMesh()) return
    if (isAudioCtxPaused(audioCtx)) {
      void audioCtx.resume().catch(() => {})
      attachGestureListeners()
    }
    for (const [peerId, streams] of remotePeers) {
      for (const [streamId, entry] of streams) {
        if (entry.audio.paused) {
          tryPlayEntry(peerId, streamId, entry)
        }
      }
    }
  })

  return {
    hasRemoteAudio: (peerId) => remotePeers.has(peerId),
    isSpeaking: (peerId) => speakingPeers.has(peerId),
    isSelfSpeaking: () => selfSpeaking,
    addRemoteStream(peerId, stream) {
      if (stream.getAudioTracks().length === 0) return
      let byPeer = remotePeers.get(peerId)
      if (!byPeer) {
        byPeer = new Map()
        remotePeers.set(peerId, byPeer)
      }
      if (byPeer.has(stream.id)) return
      const audio = document.createElement('audio')
      audio.autoplay = true
      audio.playsInline = true
      audio.srcObject = stream
      audio.hidden = true
      document.body.append(audio)
      const meter = createAnalyser(stream)
      const entry = { audio, blocked: false, ...meter }
      byPeer.set(stream.id, entry)
      const onPlaybackAccepted = () => {
        if (remotePeers.get(peerId)?.get(stream.id) !== entry || entry.audio.paused) return
        entry.blocked = false
        reconcileAudioUnlockState()
      }
      audio.addEventListener('play', onPlaybackAccepted)
      audio.addEventListener('playing', onPlaybackAccepted)
      tryPlayEntry(peerId, stream.id, entry)
      ensureMeter()
      onChange()
    },
    removeRemoteStream(peerId, stream) {
      const byPeer = remotePeers.get(peerId)
      const entry = byPeer?.get(stream.id)
      if (!entry) return
      entry.source?.disconnect()
      entry.analyser?.disconnect()
      entry.audio.srcObject = null
      entry.audio.remove()
      byPeer.delete(stream.id)
      if (byPeer.size === 0) {
        remotePeers.delete(peerId)
        speakingPeers.delete(peerId)
      }
      stopMeterIfEmpty()
      reconcileAudioUnlockState()
      onChange()
    },
    reset() {
      stopLocal(false)
      for (const byPeer of remotePeers.values()) {
        for (const entry of byPeer.values()) {
          entry.source?.disconnect()
          entry.analyser?.disconnect()
          entry.audio.srcObject = null
          entry.audio.remove()
        }
      }
      remotePeers.clear()
      stopMeterIfEmpty()
    }
  }
}
