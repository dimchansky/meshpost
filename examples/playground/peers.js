// Peer roster pills, transport summary helper, stats polling, RPC ping, inspector, & inline rename.

import { formatBytes, sanitizeName } from './codec.js'
import { createIcon } from './icons.js'

const statsPollIntervalMs = 2000
const transportOrder = ['ws', 'nostr', 'mqtt', 'tabs']
const transportLabels = { ws: 'WS', nostr: 'Nostr', mqtt: 'MQTT', tabs: 'Tabs' }

function sanitizeTransportUrl(raw) {
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    return parsed.host + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '')
  } catch {
    return ''
  }
}

/** Pure reducer summarizing active signaling transport events for `#transportBadge`. */
export function summarizeTransports(transportStates) {
  if (!transportStates || transportStates.size === 0) return null
  const onlineKinds = new Set()
  let hasNetworkConnecting = false
  let hasAnyConnecting = false
  const lines = []
  for (const kind of transportOrder) {
    for (const ev of transportStates.values()) {
      if (ev.transport !== kind) continue
      if (ev.state === 'online') onlineKinds.add(kind)
      if (ev.state === 'connecting') {
        hasAnyConnecting = true
        if (kind !== 'tabs') hasNetworkConnecting = true
      }
      const host = sanitizeTransportUrl(ev.url)
      const label = transportLabels[kind] + (host ? ' (' + host + ')' : '')
      lines.push(label + ': ' + ev.state + (ev.reason ? ' — ' + ev.reason : ''))
    }
  }
  const hasNetworkOnline =
    onlineKinds.has('ws') || onlineKinds.has('nostr') || onlineKinds.has('mqtt')
  let text
  let degraded = false
  if (hasNetworkOnline) {
    text = transportOrder
      .filter((k) => onlineKinds.has(k))
      .map((k) => transportLabels[k])
      .join(' · ')
  } else if (onlineKinds.has('tabs')) {
    text = hasNetworkConnecting ? 'Tabs · Connecting…' : 'Tabs only'
    degraded = true
  } else if (hasAnyConnecting) {
    text = 'Signaling…'
    degraded = true
  } else {
    text = 'Signaling offline'
    degraded = true
  }
  return { text, title: lines.join('\n'), degraded }
}

function applyToolSwatch(swatch, toolState) {
  if (toolState.tool === 'eraser') {
    swatch.className = 'peer-tool-swatch eraser'
    swatch.style.background = ''
    swatch.replaceChildren(createIcon('eraser', 12))
  } else {
    swatch.className = 'peer-tool-swatch'
    swatch.replaceChildren()
    swatch.style.background = toolState.color
  }
}

function createToolSwatch(toolState) {
  if (!toolState) return null
  const swatch = document.createElement('span')
  swatch.setAttribute('aria-hidden', 'true')
  applyToolSwatch(swatch, toolState)
  return swatch
}

function createVerifiedBadge(userId) {
  if (!userId) return null
  const badge = document.createElement('span')
  badge.className = 'verified-id-badge'
  badge.title = 'Verified device ID: ' + userId
  const glyph = document.createElement('span')
  glyph.setAttribute('aria-hidden', 'true')
  glyph.textContent = '✓'
  const sr = document.createElement('span')
  sr.className = 'sr-only'
  sr.textContent = 'Verified identity'
  badge.append(glyph, sr)
  return badge
}

function isPeerSpeaking(voice, peerId) {
  return Boolean(
    voice && !voice.deafened && !voice.isPeerMuted(peerId) && voice.speakingPeers.includes(peerId)
  )
}

export function createPeersController({
  el,
  getMesh,
  getMyName,
  getToolState,
  peerLabel,
  onRename,
  onSelectDirectTarget
}) {
  let inspectedPeer = null
  let statsTimer
  let statsInitialTimer
  let statsPolling = false

  const peerStats = new Map()
  const peerRpcInfo = new Map()
  const pingingPeers = new Set()
  const peerConnectMs = new Map()

  function getInspected() {
    const mesh = getMesh()
    if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) return null
    return { mesh, peerId: inspectedPeer }
  }

  function getPeerAudioState(voice, peerId) {
    if (!voice || !peerId) return 'idle'
    if (voice.isPeerMuted(peerId)) return 'muted'
    if (voice.remotePeers.includes(peerId)) return 'live'
    return 'idle'
  }

  function formatPeerStatsChips(stats, peerId) {
    const connectMs = peerId ? peerConnectMs.get(peerId) : undefined
    if (!stats) {
      return [
        connectMs !== undefined ? 'Connected in ' + connectMs + ' ms' : 'Measuring connection…'
      ]
    }
    const route =
      stats.route === 'direct'
        ? 'Direct P2P'
        : stats.route === 'relay'
          ? 'Relayed (TURN)'
          : 'Connected'
    const chips = [route]
    if (stats.rttMs !== null) chips.push(stats.rttMs + ' ms')
    if (connectMs !== undefined) chips.push('Joined in ' + connectMs + ' ms')
    chips.push('Sent ' + formatBytes(stats.bytesSent))
    chips.push('Received ' + formatBytes(stats.bytesReceived))
    return chips
  }

  function formatPeerTitle(stats, peerId) {
    return formatPeerStatsChips(stats, peerId).join(' · ')
  }

  function applyPeerStats(pill, voice, stats, peerId) {
    const audioState = getPeerAudioState(voice, peerId)
    pill.dataset.audioState = audioState
    const led = pill.querySelector('.voice-led')
    if (led) led.hidden = audioState === 'idle'

    const meta = pill.querySelector('.peer-meta')
    if (meta) {
      const rttPart = stats && stats.rttMs !== null ? stats.rttMs + ' ms' : ''
      const relayPart = stats && stats.route === 'relay' ? 'relay' : ''
      const textParts = [rttPart, relayPart].filter(Boolean)
      const sig = `${audioState}|${textParts.join('|')}`
      if (meta.dataset.sig !== sig) {
        meta.dataset.sig = sig
        meta.replaceChildren()
        if (audioState === 'muted' || audioState === 'live') {
          const audioBadge = document.createElement('span')
          audioBadge.className = 'peer-audio-icon' + (audioState === 'muted' ? ' is-muted' : '')
          const audioSr = document.createElement('span')
          audioSr.className = 'sr-only'
          audioSr.textContent = audioState === 'muted' ? 'Peer muted' : 'Peer audio active'
          audioBadge.append(
            createIcon(audioState === 'muted' ? 'volumeOff' : 'volume', 14),
            audioSr
          )
          meta.append(audioBadge)
        }
        if (textParts.length) {
          const statsSpan = document.createElement('span')
          statsSpan.textContent = textParts.join(' · ')
          meta.append(statsSpan)
        }
      }
      meta.hidden = audioState === 'idle' && textParts.length === 0
    }
    const nextTitle = formatPeerTitle(stats, peerId)
    if (pill.title !== nextTitle) pill.title = nextTitle
    const speaking = Boolean(peerId && isPeerSpeaking(voice, peerId))
    pill.classList.toggle('speaking', speaking)
    const speakText = pill.querySelector('.speaking-sr')
    if (speakText) speakText.textContent = speaking ? ' (speaking)' : ''
  }

  function renderPeerDetails() {
    const details = el('peerDetails')
    const textEl = el('peerDetailsText')
    const pingBtn = el('pingPeerBtn')
    const current = getInspected()
    if (!current) {
      details.hidden = true
      if (textEl.childNodes.length) textEl.replaceChildren()
      textEl.dataset.sig = ''
      pingBtn.removeAttribute('aria-disabled')
      pingBtn.textContent = 'Ping (RPC)'
      return
    }
    const { mesh, peerId } = current
    const voice = mesh.voice
    const chips = [peerLabel(peerId)]
    const uid = mesh.peerUserId(peerId)
    if (uid) chips.push('Verified ID: ' + uid.slice(0, 8))
    chips.push(...formatPeerStatsChips(peerStats.get(peerId), peerId))
    const presence = mesh.presence.get(peerId)
    if (presence) {
      chips.push(
        presence.tool === 'eraser' ? 'Tool: Eraser' : 'Tool: Brush ' + presence.color.toUpperCase()
      )
    }
    const rpc = peerRpcInfo.get(peerId)
    if (rpc) {
      if (rpc.error) {
        chips.push('Ping failed — check connection and retry')
      } else {
        const sign = rpc.clockOffsetMs >= 0 ? '+' : ''
        chips.push(`RPC ping ${rpc.rttMs} ms (clock Δ ${sign}${rpc.clockOffsetMs} ms)`)
      }
    }
    const sig = chips.join('\u0000')
    if (textEl.dataset.sig !== sig) {
      textEl.dataset.sig = sig
      textEl.replaceChildren(
        ...chips.map((label, idx) => {
          const chip = document.createElement('span')
          chip.className = idx === 0 ? 'metric-chip metric-chip-name' : 'metric-chip'
          chip.textContent = label
          return chip
        })
      )
    }
    if (uid) textEl.title = 'Verified device ID: ' + uid
    else textEl.removeAttribute('title')
    const busy = pingingPeers.has(peerId)
    if (busy) pingBtn.setAttribute('aria-disabled', 'true')
    else pingBtn.removeAttribute('aria-disabled')
    pingBtn.textContent = busy ? 'Pinging…' : 'Ping (RPC)'
    const muted = voice.isPeerMuted(peerId)
    const hasAudio = voice.remotePeers.includes(peerId)
    const muteBtn = el('mutePeerBtn')
    muteBtn.setAttribute('aria-pressed', String(muted))
    muteBtn.setAttribute('aria-label', muted ? 'Unmute peer' : 'Mute peer')
    muteBtn.textContent = muted ? 'Unmute' : 'Mute'
    const pct = Math.round(voice.getPeerVolume(peerId) * 100)
    const volInput = el('peerVolume')
    if (document.activeElement !== volInput) {
      volInput.value = String(pct)
    }
    el('peerVolumeValue').textContent = pct + '%'
    const volControl = volInput.closest('.peer-volume-control')
    if (volControl) {
      volControl.classList.toggle('audio-idle', !hasAudio)
      volControl.title = hasAudio
        ? 'Local playback volume for this peer'
        : 'No live audio from this peer yet (pre-set playback volume)'
    }
    details.hidden = false
  }

  function syncSelfVoiceIndicators(selfPill, voice) {
    const speaking = Boolean(voice.selfSpeaking)
    selfPill.classList.toggle('speaking', speaking)
    const selfLed = selfPill.querySelector('.voice-led')
    if (selfLed) selfLed.hidden = voice.micStatus !== 'live'
    const selfMuted = selfPill.querySelector('.self-muted-icon')
    if (selfMuted) selfMuted.hidden = voice.micStatus !== 'muted'
    const speakText = selfPill.querySelector('.speaking-sr')
    if (speakText) speakText.textContent = speaking ? ' (speaking)' : ''
  }

  function updateSpeakingIndicators() {
    const mesh = getMesh()
    if (!mesh) return
    const voice = mesh.voice
    const selfPill = el('peerList').querySelector('.peer-pill.self')
    if (selfPill) syncSelfVoiceIndicators(selfPill, voice)
    for (const pill of el('peerList').querySelectorAll('button[data-peer-id]')) {
      const id = pill.dataset.peerId
      if (id) applyPeerStats(pill, voice, peerStats.get(id), id)
    }
  }

  function updateSelfToolSwatch(toolState) {
    const selfPill = el('peerList').querySelector('.peer-pill.self')
    const swatch = selfPill?.querySelector('.peer-tool-swatch')
    if (swatch) applyToolSwatch(swatch, toolState)
  }

  async function refreshPeerStats() {
    const activeMesh = getMesh()
    if (!activeMesh || statsPolling || document.visibilityState !== 'visible') return
    const peerIds = activeMesh.peers
    if (peerIds.length === 0) return
    statsPolling = true
    try {
      const snapshots = await Promise.all(
        peerIds.map(async (id) => [id, await activeMesh.getStats(id)])
      )
      if (getMesh() !== activeMesh) return
      const currentPeers = new Set(activeMesh.peers)
      for (const [id, stats] of snapshots) {
        if (stats && currentPeers.has(id)) peerStats.set(id, stats)
      }
      for (const pill of el('peerList').querySelectorAll('button[data-peer-id]')) {
        const id = pill.dataset.peerId
        if (id) applyPeerStats(pill, activeMesh.voice, peerStats.get(id), id)
      }
      renderPeerDetails()
    } finally {
      if (getMesh() === activeMesh) statsPolling = false
    }
  }

  function syncPeerSelection() {
    for (const pill of el('peerList').querySelectorAll('button[data-peer-id]')) {
      const inspected = pill.dataset.peerId === inspectedPeer
      pill.classList.toggle('selected', inspected)
      pill.setAttribute('aria-expanded', String(inspected))
    }
    renderPeerDetails()
  }

  function renderPeers() {
    const mesh = getMesh()
    if (!mesh) return
    const voice = mesh.voice
    const container = el('peerList')
    const active = document.activeElement
    const focusedPeerId = active instanceof HTMLElement ? active.dataset.peerId : null
    const focusedSelf = active instanceof HTMLElement && active.classList.contains('self')
    container.replaceChildren()

    const selfPill = document.createElement('button')
    selfPill.type = 'button'
    selfPill.className = 'peer-pill self' + (voice.selfSpeaking ? ' speaking' : '')
    selfPill.title = 'Change your display name'
    selfPill.setAttribute('aria-expanded', String(!el('renameForm').hidden))
    selfPill.setAttribute('aria-controls', 'renameForm')
    const selfLed = document.createElement('span')
    selfLed.className = 'voice-led'
    selfLed.setAttribute('aria-hidden', 'true')
    const selfMutedIcon = document.createElement('span')
    selfMutedIcon.className = 'peer-audio-icon is-muted self-muted-icon'
    selfMutedIcon.append(createIcon('volumeOff', 14))
    const selfMutedSr = document.createElement('span')
    selfMutedSr.className = 'sr-only'
    selfMutedSr.textContent = 'Microphone muted'
    selfMutedIcon.append(selfMutedSr)
    const selfSpeakSr = document.createElement('span')
    selfSpeakSr.className = 'sr-only speaking-sr'
    const selfVerified = createVerifiedBadge(mesh.userId)
    const selfSwatch = createToolSwatch(getToolState())
    const editHint = document.createElement('span')
    editHint.className = 'edit-hint'
    editHint.setAttribute('aria-hidden', 'true')
    editHint.append(createIcon('edit', 14))
    selfPill.append(selfLed, selfMutedIcon, peerLabel(mesh.id), selfSpeakSr)
    if (selfVerified) selfPill.append(selfVerified)
    if (selfSwatch) selfPill.append(selfSwatch)
    selfPill.append(editHint)
    syncSelfVoiceIndicators(selfPill, voice)
    selfPill.onclick = () => {
      const form = el('renameForm')
      const opening = form.hidden
      form.hidden = !opening
      selfPill.setAttribute('aria-expanded', String(opening))
      if (opening) {
        el('renameInput').value = getMyName()
        el('renameInput').focus()
        el('renameInput').select()
      }
    }
    container.append(selfPill)

    let restoreFocus = focusedSelf ? selfPill : null
    for (const peerId of mesh.peers) {
      const pill = document.createElement('button')
      pill.type = 'button'
      pill.dataset.peerId = peerId
      const inspected = inspectedPeer === peerId
      pill.className = 'peer-pill' + (inspected ? ' selected' : '')
      pill.setAttribute('aria-expanded', String(inspected))
      pill.setAttribute('aria-controls', 'peerDetails')
      const led = document.createElement('span')
      led.className = 'voice-led'
      led.setAttribute('aria-hidden', 'true')
      const speakSr = document.createElement('span')
      speakSr.className = 'sr-only speaking-sr'
      const verified = createVerifiedBadge(mesh.peerUserId(peerId))
      const swatch = createToolSwatch(mesh.presence.get(peerId))
      const meta = document.createElement('span')
      meta.className = 'peer-meta'
      const caret = document.createElement('span')
      caret.className = 'peer-caret'
      caret.setAttribute('aria-hidden', 'true')
      caret.append(createIcon('chevronDown', 14))
      pill.append(led, peerLabel(peerId), speakSr)
      if (verified) pill.append(verified)
      if (swatch) pill.append(swatch)
      pill.append(meta, caret)
      applyPeerStats(pill, voice, peerStats.get(peerId), peerId)
      pill.onclick = () => {
        inspectedPeer = inspectedPeer === peerId ? null : peerId
        syncPeerSelection()
        if (inspectedPeer && !peerStats.has(inspectedPeer)) void refreshPeerStats()
      }
      container.append(pill)
      if (peerId === focusedPeerId) restoreFocus = pill
    }
    restoreFocus?.focus()
    renderPeerDetails()
  }

  el('pingPeerBtn').onclick = async () => {
    const current = getInspected()
    if (!current || pingingPeers.has(current.peerId)) return
    const { mesh: activeMesh, peerId: target } = current
    pingingPeers.add(target)
    renderPeerDetails()
    const t0 = performance.now()
    const clientSendNow = Date.now()
    try {
      const res = await activeMesh.pingPeer(target)
      if (getMesh() !== activeMesh || !activeMesh.peers.includes(target)) return
      const rttMs = Math.max(0, Math.round(performance.now() - t0))
      const midpoint = clientSendNow + rttMs / 2
      const clockOffsetMs = Math.round(res.serverNow - midpoint)
      peerRpcInfo.set(target, { rttMs, clockOffsetMs })
    } catch (error) {
      if (getMesh() !== activeMesh || !activeMesh.peers.includes(target)) return
      const code = error && typeof error.code === 'string' ? error.code : 'failed'
      peerRpcInfo.set(target, { error: code })
    } finally {
      pingingPeers.delete(target)
      if (getMesh() === activeMesh) renderPeerDetails()
    }
  }

  el('mutePeerBtn').onclick = () => {
    const current = getInspected()
    if (!current) return
    const { voice } = current.mesh
    voice.setPeerMuted(current.peerId, !voice.isPeerMuted(current.peerId))
  }

  el('peerVolume').oninput = () => {
    const current = getInspected()
    if (!current) return
    const pct = Math.max(0, Math.min(100, Number(el('peerVolume').value) || 0))
    el('peerVolumeValue').textContent = Math.round(pct) + '%'
    current.mesh.voice.setPeerVolume(current.peerId, pct / 100)
  }

  el('messagePeerBtn').onclick = () => {
    const current = getInspected()
    if (!current) return
    onSelectDirectTarget(current.peerId)
  }

  function closeRenameForm(returnFocus = true) {
    el('renameForm').hidden = true
    const selfPill = el('peerList').querySelector('.peer-pill.self')
    if (selfPill) {
      selfPill.setAttribute('aria-expanded', 'false')
      if (returnFocus) selfPill.focus()
    }
  }

  el('renameForm').onsubmit = (event) => {
    event.preventDefault()
    if (!getMesh()) return
    const nextName = sanitizeName(el('renameInput').value)
    closeRenameForm(false)
    onRename(nextName)
    el('peerList').querySelector('.peer-pill.self')?.focus()
  }

  el('renameCancel').onclick = () => closeRenameForm(true)

  el('renameForm').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeRenameForm(true)
  })

  return {
    recordPeerConnect(peerId, elapsedMs) {
      peerConnectMs.set(peerId, elapsedMs)
    },
    startStatsPolling() {
      statsTimer = setInterval(() => void refreshPeerStats(), statsPollIntervalMs)
    },
    scheduleInitialStats() {
      if (!statsInitialTimer) {
        statsInitialTimer = setTimeout(() => {
          statsInitialTimer = undefined
          void refreshPeerStats()
        }, 500)
      }
    },
    refreshPeerStats,
    renderPeers,
    renderPeerDetails,
    updateSpeakingIndicators,
    updateSelfToolSwatch,
    onPeerLeave(peerId) {
      peerStats.delete(peerId)
      peerRpcInfo.delete(peerId)
      pingingPeers.delete(peerId)
      peerConnectMs.delete(peerId)
      if (inspectedPeer === peerId) inspectedPeer = null
    },
    reset() {
      clearInterval(statsTimer)
      statsTimer = undefined
      clearTimeout(statsInitialTimer)
      statsInitialTimer = undefined
      statsPolling = false
      inspectedPeer = null
      el('renameForm').hidden = true
      peerStats.clear()
      peerRpcInfo.clear()
      pingingPeers.clear()
      peerConnectMs.clear()
      renderPeerDetails()
      el('peerList').replaceChildren()
    }
  }
}
