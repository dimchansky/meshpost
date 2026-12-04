// P2P Voice Chat helper: local mic capture, mute toggle, remote <audio> playback,
// and a single shared lazy AudioContext + AnalyserNode speaking indicator.

export function createVoiceController({ voiceBtn, muteBtn, getMesh, onStatusMessage, onChange }) {
  let localStream = null
  let muted = false
  let requesting = false
  let audioCtx = null
  let meterTimer
  const remotePeers = new Map() // peerId -> Map<streamId, { audio, analyser, source, data }>
  const speakingPeers = new Set()

  function updateButtons() {
    const inVoice = Boolean(localStream)
    voiceBtn.textContent = inVoice ? 'Leave voice' : 'Join voice'
    voiceBtn.classList.toggle('voice-active', inVoice)
    muteBtn.hidden = !inVoice
    muteBtn.textContent = muted ? 'Unmute' : 'Mute'
    muteBtn.classList.toggle('voice-muted', muted)
  }

  function ensureMeter() {
    if (meterTimer || remotePeers.size === 0) return
    meterTimer = setInterval(() => {
      let changed = false
      for (const [peerId, streams] of remotePeers) {
        let active = false
        for (const entry of streams.values()) {
          if (!entry.analyser || !entry.data) continue
          entry.analyser.getByteTimeDomainData(entry.data)
          let sum = 0
          for (let i = 0; i < entry.data.length; i++) {
            const d = (entry.data[i] - 128) / 128
            sum += d * d
          }
          if (Math.sqrt(sum / entry.data.length) > 0.03) {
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
      if (changed) onChange()
    }, 180)
  }

  function stopMeterIfEmpty() {
    if (remotePeers.size > 0) return
    clearInterval(meterTimer)
    meterTimer = undefined
    speakingPeers.clear()
    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      void ctx.close().catch(() => {})
    }
  }

  function createAnalyser(stream) {
    if (typeof AudioContext !== 'function') return {}
    try {
      audioCtx ??= new AudioContext()
      if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {})
      const source = audioCtx.createMediaStreamSource(stream)
      const analyser = audioCtx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      return { source, analyser, data: new Uint8Array(analyser.fftSize) }
    } catch {
      return {}
    }
  }

  function stopLocal(detachFromRoom = true) {
    if (!localStream) {
      muted = false
      updateButtons()
      return
    }
    const stream = localStream
    localStream = null
    muted = false
    const mesh = getMesh()
    if (detachFromRoom && mesh) mesh.removeStream(stream)
    for (const track of stream.getTracks()) track.stop()
    updateButtons()
  }

  voiceBtn.onclick = async () => {
    const activeMesh = getMesh()
    if (!activeMesh || requesting) return
    if (localStream) {
      stopLocal(true)
      onStatusMessage('Left voice chat')
      return
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      onStatusMessage('Microphone access requires HTTPS or localhost', true)
      return
    }
    requesting = true
    voiceBtn.disabled = true
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (getMesh() !== activeMesh) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      localStream = stream
      muted = false
      activeMesh.addStream(stream)
      updateButtons()
      onStatusMessage('Joined voice chat')
    } catch {
      onStatusMessage('Could not access microphone (check browser permissions)', true)
    } finally {
      requesting = false
      voiceBtn.disabled = false
    }
  }

  muteBtn.onclick = () => {
    if (!localStream) return
    muted = !muted
    for (const track of localStream.getAudioTracks()) track.enabled = !muted
    updateButtons()
  }

  return {
    hasRemoteAudio: (peerId) => remotePeers.has(peerId),
    isSpeaking: (peerId) => speakingPeers.has(peerId),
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
      void audio.play().catch(() => {})
      const meter = createAnalyser(stream)
      byPeer.set(stream.id, { audio, ...meter })
      ensureMeter()
      onChange()
    },
    removeRemoteStream(peerId, stream) {
      const byPeer = remotePeers.get(peerId)
      const entry = byPeer?.get(stream.id)
      if (!entry) return
      entry.source?.disconnect()
      entry.audio.srcObject = null
      entry.audio.remove()
      byPeer.delete(stream.id)
      if (byPeer.size === 0) {
        remotePeers.delete(peerId)
        speakingPeers.delete(peerId)
      }
      stopMeterIfEmpty()
      onChange()
    },
    reset() {
      stopLocal(false)
      for (const byPeer of remotePeers.values()) {
        for (const entry of byPeer.values()) {
          entry.source?.disconnect()
          entry.audio.srcObject = null
          entry.audio.remove()
        }
      }
      remotePeers.clear()
      stopMeterIfEmpty()
    }
  }
}
