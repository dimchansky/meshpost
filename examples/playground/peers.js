// Peer roster pills, transport diagnostics badge, stats polling, RPC ping, inspector, & inline rename.

import { formatBytes, sanitizeName } from './codec.js'
import { saveName } from './session.js'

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

function createToolSwatch(toolState) {
  if (!toolState) return null
  const swatch = document.createElement('span')
  swatch.setAttribute('aria-hidden', 'true')
  if (toolState.tool === 'eraser') {
    swatch.className = 'peer-tool-swatch eraser'
    swatch.textContent = '⌫'
  } else {
    swatch.className = 'peer-tool-swatch'
    swatch.style.background = toolState.color
  }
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

export function createPeersController({
  el,
  getMesh,
  getMyName,
  setMyName,
  getToolState,
  syncMyPresence,
  updateSelfCanvasLabel,
  peerLabel,
  voice,
  onRenderChatTargets,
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
  const transportStates = new Map()

  function renderTransportBadge() {
    const mesh = getMesh()
    const badge = el('transportBadge')
    if (!mesh || mesh.manual || transportStates.size === 0) {
      badge.hidden = true
      badge.textContent = ''
      badge.removeAttribute('title')
      badge.classList.remove('degraded')
      return
    }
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
    badge.textContent = text
    badge.title = lines.join('\n')
    badge.classList.toggle('degraded', degraded)
    badge.hidden = false
  }

  function formatPeerMeta(stats, peerId) {
    const parts = []
    if (peerId && voice.isPeerMuted(peerId)) parts.push('🔇')
    else if (peerId && voice.hasRemoteAudio(peerId)) parts.push('🔊')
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

  function applyPeerStats(pill, stats, peerId) {
    const meta = pill.querySelector('.peer-meta')
    const nextMeta = formatPeerMeta(stats, peerId)
    if (meta && meta.textContent !== nextMeta) meta.textContent = nextMeta
    const nextTitle = formatPeerTitle(stats, peerId)
    if (pill.title !== nextTitle) pill.title = nextTitle
    pill.classList.toggle('speaking', Boolean(peerId && voice.isSpeaking(peerId)))
  }

  function renderPeerDetails() {
    const mesh = getMesh()
    const details = el('peerDetails')
    const textEl = el('peerDetailsText')
    const pingBtn = el('pingPeerBtn')
    if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) {
      details.hidden = true
      if (textEl.textContent) textEl.textContent = ''
      pingBtn.disabled = false
      pingBtn.textContent = 'Ping (RPC)'
      return
    }
    const rpc = peerRpcInfo.get(inspectedPeer)
    let rpcSuffix = ''
    if (rpc) {
      if (rpc.error) {
        rpcSuffix = ' · RPC: ' + rpc.error
      } else {
        const sign = rpc.clockOffsetMs >= 0 ? '+' : ''
        rpcSuffix = ` · RPC ping ${rpc.rttMs} ms (clock Δ ${sign}${rpc.clockOffsetMs} ms)`
      }
    }
    const uid = mesh.peerUserId(inspectedPeer)
    const idSuffix = uid ? ' · Verified ID: ' + uid.slice(0, 8) : ''
    const presence = mesh.presence.get(inspectedPeer)
    const toolSuffix = presence
      ? presence.tool === 'eraser'
        ? ' · Tool: Eraser'
        : ' · Tool: Brush ' + presence.color.toUpperCase()
      : ''
    const next =
      peerLabel(inspectedPeer) +
      idSuffix +
      ' · ' +
      formatPeerTitle(peerStats.get(inspectedPeer), inspectedPeer) +
      toolSuffix +
      rpcSuffix
    if (textEl.textContent !== next) textEl.textContent = next
    if (uid) textEl.title = 'Verified WebCrypto P-256 userId: ' + uid
    else textEl.removeAttribute('title')
    const busy = pingingPeers.has(inspectedPeer)
    pingBtn.disabled = busy
    pingBtn.textContent = busy ? 'Pinging…' : 'Ping (RPC)'
    const muted = voice.isPeerMuted(inspectedPeer)
    const muteBtn = el('mutePeerBtn')
    muteBtn.setAttribute('aria-pressed', String(muted))
    muteBtn.textContent = muted ? 'Unmute' : 'Mute'
    const pct = Math.round(voice.getPeerVolume(inspectedPeer) * 100)
    const volInput = el('peerVolume')
    if (document.activeElement !== volInput) {
      volInput.value = String(pct)
    }
    el('peerVolumeValue').textContent = pct + '%'
    details.hidden = false
  }

  function updateSpeakingIndicators() {
    if (!getMesh()) return
    const selfPill = el('peerList').querySelector('.peer-pill.self')
    if (selfPill) selfPill.classList.toggle('speaking', voice.isSelfSpeaking())
    for (const pill of el('peerList').querySelectorAll('button[data-peer-id]')) {
      const id = pill.dataset.peerId
      if (id) applyPeerStats(pill, peerStats.get(id), id)
    }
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
        if (id) applyPeerStats(pill, peerStats.get(id), id)
      }
      renderPeerDetails()
    } finally {
      if (getMesh() === activeMesh) statsPolling = false
    }
  }

  function renderPeers() {
    const mesh = getMesh()
    if (!mesh) return
    const container = el('peerList')
    const active = document.activeElement
    const focusedPeerId = active instanceof HTMLElement ? active.dataset.peerId : null
    const focusedSelf = active instanceof HTMLElement && active.classList.contains('self')
    container.replaceChildren()

    const selfPill = document.createElement('button')
    selfPill.type = 'button'
    selfPill.className = 'peer-pill self' + (voice.isSelfSpeaking() ? ' speaking' : '')
    selfPill.title = 'Click to change your display name'
    const selfLed = document.createElement('span')
    selfLed.className = 'voice-led'
    selfLed.setAttribute('aria-hidden', 'true')
    const selfVerified = createVerifiedBadge(mesh.userId)
    const selfSwatch = createToolSwatch(getToolState())
    const editHint = document.createElement('span')
    editHint.className = 'edit-hint'
    editHint.setAttribute('aria-hidden', 'true')
    editHint.textContent = '✎'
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
      applyPeerStats(pill, peerStats.get(peerId), peerId)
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
    onRenderChatTargets()
  }

  el('pingPeerBtn').onclick = async () => {
    const activeMesh = getMesh()
    const target = inspectedPeer
    if (!activeMesh || !target || pingingPeers.has(target) || !activeMesh.peers.includes(target))
      return
    pingingPeers.add(target)
    renderPeerDetails()
    const t0 = performance.now()
    const clientSendNow = Date.now()
    try {
      const res = await activeMesh.pingPeer(target, { timeoutMs: 4_000 })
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
    const mesh = getMesh()
    if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) return
    voice.setPeerMuted(inspectedPeer, !voice.isPeerMuted(inspectedPeer))
    renderPeerDetails()
    updateSpeakingIndicators()
  }

  el('peerVolume').oninput = () => {
    const mesh = getMesh()
    if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) return
    const pct = Math.max(0, Math.min(100, Number(el('peerVolume').value) || 0))
    el('peerVolumeValue').textContent = Math.round(pct) + '%'
    voice.setPeerVolume(inspectedPeer, pct / 100)
  }

  el('messagePeerBtn').onclick = () => {
    const mesh = getMesh()
    if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) return
    onSelectDirectTarget(inspectedPeer)
  }

  el('renameForm').onsubmit = (event) => {
    event.preventDefault()
    const mesh = getMesh()
    if (!mesh) return
    const nextName = sanitizeName(el('renameInput').value)
    setMyName(nextName)
    el('displayName').value = nextName
    saveName(nextName)
    syncMyPresence()
    updateSelfCanvasLabel(mesh.id)
    el('renameForm').hidden = true
    renderPeers()
  }

  el('renameCancel').onclick = () => {
    el('renameForm').hidden = true
  }

  el('renameInput').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') el('renameForm').hidden = true
  })

  return {
    recordTransport(ev) {
      transportStates.set(ev.transport + (ev.url ? ':' + ev.url : ''), ev)
      renderTransportBadge()
    },
    clearTransports() {
      transportStates.clear()
      renderTransportBadge()
    },
    renderTransportBadge,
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
      transportStates.clear()
      renderTransportBadge()
      peerStats.clear()
      peerRpcInfo.clear()
      pingingPeers.clear()
      peerConnectMs.clear()
      renderPeerDetails()
      el('peerList').replaceChildren()
    }
  }
}
