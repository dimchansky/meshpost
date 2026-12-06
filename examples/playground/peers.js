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
  badge.textContent = '✓'
  badge.title = 'Verified WebCrypto P-256 userId: ' + userId
  badge.setAttribute('aria-label', 'Verified identity')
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

  function formatPeerMeta(voice, stats, peerId) {
    const parts = []
    if (voice && peerId) {
      if (voice.isPeerMuted(peerId)) parts.push('🔇')
      else if (voice.remotePeers.includes(peerId)) parts.push('🔊')
    }
    if (stats) {
      if (stats.rttMs !== null) parts.push(stats.rttMs + ' ms')
      if (stats.route === 'relay') parts.push('relay')
    }
    return parts.length ? ' · ' + parts.join(' · ') : ''
  }

  function formatPeerTitle(stats, peerId) {
    const connectMs = peerId ? peerConnectMs.get(peerId) : undefined
    if (!stats) {
      return connectMs !== undefined
        ? 'Connected in ' + connectMs + ' ms'
        : 'Measuring connection...'
    }
    const route =
      stats.route === 'direct'
        ? 'Direct P2P'
        : stats.route === 'relay'
          ? 'Relayed (TURN)'
          : 'Connected'
    const parts = [route]
    if (stats.rttMs !== null) parts.push(stats.rttMs + ' ms')
    if (connectMs !== undefined) parts.push('Joined in ' + connectMs + ' ms')
    parts.push('Sent ' + formatBytes(stats.bytesSent))
    parts.push('Received ' + formatBytes(stats.bytesReceived))
    return parts.join(' · ')
  }

  function applyPeerStats(pill, voice, stats, peerId) {
    const meta = pill.querySelector('.peer-meta')
    const nextMeta = formatPeerMeta(voice, stats, peerId)
    if (meta && meta.textContent !== nextMeta) meta.textContent = nextMeta
    const nextTitle = formatPeerTitle(stats, peerId)
    if (pill.title !== nextTitle) pill.title = nextTitle
    pill.classList.toggle('speaking', Boolean(peerId && isPeerSpeaking(voice, peerId)))
  }

  function renderPeerDetails() {
    const details = el('peerDetails')
    const textEl = el('peerDetailsText')
    const pingBtn = el('pingPeerBtn')
    const current = getInspected()
    if (!current) {
      details.hidden = true
      if (textEl.textContent) textEl.textContent = ''
      pingBtn.disabled = false
      pingBtn.textContent = 'Ping (RPC)'
      return
    }
    const { mesh, peerId } = current
    const voice = mesh.voice
    const rpc = peerRpcInfo.get(peerId)
    let rpcSuffix = ''
    if (rpc) {
      if (rpc.error) {
        rpcSuffix = ' · RPC: ' + rpc.error
      } else {
        const sign = rpc.clockOffsetMs >= 0 ? '+' : ''
        rpcSuffix = ` · RPC ping ${rpc.rttMs} ms (clock Δ ${sign}${rpc.clockOffsetMs} ms)`
      }
    }
    const uid = mesh.peerUserId(peerId)
    const idSuffix = uid ? ' · Verified ID: ' + uid.slice(0, 8) : ''
    const presence = mesh.presence.get(peerId)
    const toolSuffix = presence
      ? presence.tool === 'eraser'
        ? ' · Tool: Eraser'
        : ' · Tool: Brush ' + presence.color.toUpperCase()
      : ''
    const next =
      peerLabel(peerId) +
      idSuffix +
      ' · ' +
      formatPeerTitle(peerStats.get(peerId), peerId) +
      toolSuffix +
      rpcSuffix
    if (textEl.textContent !== next) textEl.textContent = next
    if (uid) textEl.title = 'Verified WebCrypto P-256 userId: ' + uid
    else textEl.removeAttribute('title')
    const busy = pingingPeers.has(peerId)
    pingBtn.disabled = busy
    pingBtn.textContent = busy ? 'Pinging…' : 'Ping (RPC)'
    const muted = voice.isPeerMuted(peerId)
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
    details.hidden = false
  }

  function updateSpeakingIndicators() {
    const mesh = getMesh()
    if (!mesh) return
    const voice = mesh.voice
    const selfPill = el('peerList').querySelector('.peer-pill.self')
    if (selfPill) selfPill.classList.toggle('speaking', voice.selfSpeaking)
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
    selfPill.title = 'Click to change your display name'
    const selfLed = document.createElement('span')
    selfLed.className = 'voice-led'
    selfLed.setAttribute('aria-hidden', 'true')
    const selfVerified = createVerifiedBadge(mesh.userId)
    const selfSwatch = createToolSwatch(getToolState())
    const editHint = document.createElement('span')
    editHint.className = 'edit-hint'
    editHint.setAttribute('aria-hidden', 'true')
    editHint.append(createIcon('edit', 12))
    selfPill.append(selfLed, ' ', peerLabel(mesh.id))
    if (selfVerified) selfPill.append(' ', selfVerified)
    if (selfSwatch) selfPill.append(selfSwatch)
    selfPill.append(' ', editHint)
    selfPill.onclick = () => {
      const form = el('renameForm')
      const opening = form.hidden
      form.hidden = !opening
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
      pill.setAttribute('aria-pressed', String(inspected))
      const led = document.createElement('span')
      led.className = 'voice-led'
      led.setAttribute('aria-hidden', 'true')
      const verified = createVerifiedBadge(mesh.peerUserId(peerId))
      const swatch = createToolSwatch(mesh.presence.get(peerId))
      const meta = document.createElement('span')
      meta.className = 'peer-meta'
      pill.append(led, ' ', peerLabel(peerId))
      if (verified) pill.append(' ', verified)
      if (swatch) pill.append(swatch)
      pill.append(meta)
      applyPeerStats(pill, voice, peerStats.get(peerId), peerId)
      pill.onclick = () => {
        inspectedPeer = inspectedPeer === peerId ? null : peerId
        renderPeers()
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

  el('renameForm').onsubmit = (event) => {
    event.preventDefault()
    if (!getMesh()) return
    const nextName = sanitizeName(el('renameInput').value)
    el('renameForm').hidden = true
    onRename(nextName)
  }

  el('renameCancel').onclick = () => {
    el('renameForm').hidden = true
  }

  el('renameInput').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') el('renameForm').hidden = true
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
