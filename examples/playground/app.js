import { createChannel, joinRoom, manualSignaling, mqttSignaling } from '../../dist/index.js'
import { autoSignaling } from './relay.js'

// ---------------------------------------------------------------------------
// 1. State, helpers, and setup defaults
// ---------------------------------------------------------------------------

const el = (id) => document.getElementById(id)
const query = new URLSearchParams(location.hash.slice(1))
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const peerPalette = ['#2563eb', '#7c3aed', '#be185d', '#c2410c', '#0e7490', '#4338ca', '#15803d']

// Active Meshpost session state.
let room
let pointerChannel
let drawChannel
let chatChannel
let directChannel
let profileChannel
let manual

// UI, presence, and animation state.
let myName = ''
let inviteUrl = ''
let directTarget = null
let activeMode = query.get('mode') === 'manual'
let activeRelay = query.get('relay') || null
let frame
let pendingPoint
let lastSentAt = 0
let sequence = 0
let drawing = false
let activePointerId = null
let lastDrawPoint = null
let drawFrame
let pendingSegments = []
let statsTimer
let statsInitialTimer
let statsPolling = false
const peerNames = new Map()
const peerStats = new Map()
const peerSegments = new Map()
const replies = new Map()
const pointers = new Map()
const pointerCoords = new Map()
const lastSequence = new Map()
const copyTimers = new Map()
const minPointerSendIntervalMs = 20
const statsPollIntervalMs = 2000
const maxSegmentsPerPeer = 1500
const minDrawStepPx = 2.5
const drawOp = { segments: 1, clearMine: 2, clearAll: 3, snapshot: 4 }
const sessionStorageKey = 'meshpost-session'

function randomRoomSuffix() {
  const bytes = crypto.getRandomValues(new Uint8Array(4))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function canEncryptOverMqtt() {
  return Boolean(globalThis.crypto?.subtle)
}

function generatePassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function peerColor(peerId) {
  let hash = 0
  for (let i = 0; i < peerId.length; i++) hash = (hash * 31 + peerId.charCodeAt(i)) >>> 0
  return peerPalette[hash % peerPalette.length]
}

function peerLabel(peerId) {
  if (room && peerId === room.id) return myName ? myName + ' (You)' : 'You'
  const name = peerNames.get(peerId)
  return name ? name + ' (' + peerId.slice(0, 4) + ')' : peerId.slice(0, 8)
}

function sanitizeName(raw) {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 24)
}

function loadSavedName() {
  try {
    return sanitizeName(localStorage.getItem('meshpost-name') || '')
  } catch {
    return ''
  }
}

function saveName(name) {
  try {
    if (name) localStorage.setItem('meshpost-name', name)
    else localStorage.removeItem('meshpost-name')
  } catch {
    // Ignore storage errors on restricted origins.
  }
}

function clearSession() {
  try {
    sessionStorage.removeItem(sessionStorageKey)
  } catch {
    // Ignore storage errors on restricted origins.
  }
}

function saveSession(session) {
  try {
    sessionStorage.setItem(sessionStorageKey, JSON.stringify(session))
  } catch {
    // Ignore storage errors on restricted origins.
  }
}

function loadSession() {
  try {
    const raw = sessionStorage.getItem(sessionStorageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.room !== 'string' ||
      parsed.room.length === 0 ||
      parsed.room.length > 64 ||
      typeof parsed.pass !== 'string' ||
      parsed.pass.length > 64 ||
      (parsed.mode !== undefined && parsed.mode !== 'manual') ||
      (parsed.relay !== undefined && typeof parsed.relay !== 'string')
    ) {
      clearSession()
      return null
    }
    return {
      room: parsed.room,
      pass: parsed.pass,
      ...(parsed.mode === 'manual' ? { mode: 'manual' } : {}),
      ...(parsed.relay ? { relay: parsed.relay } : {})
    }
  } catch {
    clearSession()
    return null
  }
}

function updateModeToggleHref() {
  const toggle = el('modeToggle')
  const params = new URLSearchParams({
    room: el('name').value.trim() || 'room-' + randomRoomSuffix()
  })
  if (activeRelay) params.set('relay', activeRelay)
  if (activeMode) {
    toggle.textContent = 'Back to automatic discovery'
  } else {
    params.set('mode', 'manual')
    toggle.textContent = 'Offline mode (connect with text codes)'
  }
  toggle.href = '#' + params.toString()
}

function applyPasswordAvailability() {
  const passwordSupported = activeMode || canEncryptOverMqtt()
  el('password').disabled = !passwordSupported
  el('togglePassword').disabled = !passwordSupported
  el('regenPassword').disabled = !passwordSupported
  if (!passwordSupported) {
    el('password').value = ''
    el('passwordNote').textContent =
      'Passwords over public relays require HTTPS or localhost (use npm run demo:tabs).'
    el('passwordNote').hidden = false
  } else {
    el('passwordNote').hidden = true
  }
  return passwordSupported
}

function applySavedSessionToForm(saved) {
  activeMode = saved.mode === 'manual'
  activeRelay = saved.relay || null
  el('name').value = saved.room
  const passwordSupported = applyPasswordAvailability()
  el('password').value = passwordSupported ? saved.pass : ''
  updateModeToggleHref()
}

function tryAutoRejoin(saved) {
  applySavedSessionToForm(saved)
  try {
    connectRoom(saved.room)
  } catch (error) {
    clearSession()
    el('error').textContent = error.message
  }
}

function initSetupForm() {
  el('displayName').value = loadSavedName()
  el('name').addEventListener('input', updateModeToggleHref)

  const hasUrlParams =
    query.has('room') || query.has('mode') || query.has('relay') || query.has('pass')
  if (!hasUrlParams) {
    const saved = loadSession()
    if (saved) {
      tryAutoRejoin(saved)
      return
    }
  }

  activeMode = query.get('mode') === 'manual'
  activeRelay = query.get('relay') || null
  const hasRoomInUrl = query.has('room')
  el('name').value = query.get('room') || 'room-' + randomRoomSuffix()

  const passwordSupported = applyPasswordAvailability()
  if (passwordSupported) {
    if (query.has('pass')) {
      el('password').value = query.get('pass')
    } else if (!hasRoomInUrl && !activeMode && canEncryptOverMqtt()) {
      // Pre-fill a strong random password when creating a fresh room.
      el('password').value = generatePassword()
    }
  }

  updateModeToggleHref()
}

// ---------------------------------------------------------------------------
// 2. Binary encoding for pointer updates (9 bytes: uint32 seq, uint16 x, uint16 y, uint8 click)
// ---------------------------------------------------------------------------

function encodePointer(seq, x, y, click = false) {
  const packet = new Uint8Array(9)
  const view = new DataView(packet.buffer)
  view.setUint32(0, seq)
  view.setUint16(4, Math.round(x * 65535))
  view.setUint16(6, Math.round(y * 65535))
  packet[8] = click ? 1 : 0
  return packet
}

function decodePointer(bytes) {
  if (bytes.length !== 9) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    seq: view.getUint32(0),
    x: view.getUint16(4) / 65535,
    y: view.getUint16(6) / 65535,
    click: bytes[8] === 1
  }
}

// Unreliable packets can arrive out of order. Keep only newer uint32 sequence numbers.
function isStaleSequence(seq, last) {
  if (last === undefined) return false
  return seq === last || (seq - last) >>> 0 >= 0x80000000
}

// Binary encoding for collaborative drawing (1-byte opcode + N * 8-byte uint16 segments).
function encodeSegments(op, segments) {
  const packet = new Uint8Array(1 + segments.length * 8)
  const view = new DataView(packet.buffer)
  packet[0] = op
  const clamp = (n) => Math.max(0, Math.min(1, n))
  let offset = 1
  for (const [x1, y1, x2, y2] of segments) {
    view.setUint16(offset, Math.round(clamp(x1) * 65535))
    view.setUint16(offset + 2, Math.round(clamp(y1) * 65535))
    view.setUint16(offset + 4, Math.round(clamp(x2) * 65535))
    view.setUint16(offset + 6, Math.round(clamp(y2) * 65535))
    offset += 8
  }
  return packet
}

function decodeSegments(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const segments = []
  for (let offset = 1; offset + 8 <= bytes.byteLength; offset += 8) {
    segments.push([
      view.getUint16(offset) / 65535,
      view.getUint16(offset + 2) / 65535,
      view.getUint16(offset + 4) / 65535,
      view.getUint16(offset + 6) / 65535
    ])
  }
  return segments
}

// ---------------------------------------------------------------------------
// 3. Meshpost room setup
// ---------------------------------------------------------------------------

function isLocalHost(hostname) {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname.endsWith('.local') ||
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
  )
}

function createSignaling(useManual, relayUrl) {
  if (useManual) {
    manual = manualSignaling(handleManualOutgoing)
    return manual.signaling
  }
  manual = undefined
  if (relayUrl) {
    return mqttSignaling({ urls: [relayUrl] })
  }
  if (location.protocol === 'file:' || !isLocalHost(location.hostname)) {
    return mqttSignaling()
  }
  return autoSignaling()
}

function connectRoom(name) {
  const useManual = activeMode
  const relayUrl = activeRelay
  const pass = el('password').disabled ? '' : el('password').value.trim()
  myName = sanitizeName(el('displayName').value)
  saveName(myName)

  const signaling = createSignaling(useManual, relayUrl)

  room = joinRoom(name, {
    appId: 'meshpost-playground',
    ...(pass ? { password: pass } : {}),
    signaling,
    handshakeTimeoutMs: useManual ? 180_000 : 35_000
  })

  saveSession({
    room: name,
    pass,
    ...(useManual ? { mode: 'manual' } : {}),
    ...(relayUrl ? { relay: relayUrl } : {})
  })

  // Create named logical channels over the room's underlying links.
  pointerChannel = createChannel(room, 'pointer', { delivery: 'unreliable' })
  drawChannel = createChannel(room, 'draw', { delivery: 'reliable' })
  chatChannel = createChannel(room, 'chat', { delivery: 'reliable' })
  directChannel = createChannel(room, 'direct', { delivery: 'reliable' })
  profileChannel = createChannel(room, 'profile', { delivery: 'reliable' })

  // Subscribe to membership and discovery state changes.
  room.onSignalingChange(renderStatus)
  room.onPeerJoin((peerId) => {
    if (manual) el('manualHint').textContent = ''
    if (myName) profileChannel.send(encoder.encode(myName), { to: peerId })
    const mine = peerSegments.get(room.id)
    if (mine && mine.length > 0) {
      drawChannel.send(encodeSegments(drawOp.snapshot, mine), { to: peerId })
    }
    renderStatus()
    if (!statsInitialTimer) {
      statsInitialTimer = setTimeout(() => {
        statsInitialTimer = undefined
        void refreshPeerStats()
      }, 500)
    }
  })
  room.onPeerLeave((peerId) => {
    pointers.get(peerId)?.remove()
    pointers.delete(peerId)
    pointerCoords.delete(peerId)
    lastSequence.delete(peerId)
    peerNames.delete(peerId)
    peerStats.delete(peerId)
    if (directTarget === peerId) directTarget = null
    renderStatus()
  })

  // Share display names on top of Meshpost without any central server.
  profileChannel.onPacket((peerId, bytes) => {
    const clean = sanitizeName(decoder.decode(bytes))
    if (clean) peerNames.set(peerId, clean)
    else peerNames.delete(peerId)
    const dot = pointers.get(peerId)
    if (dot) dot.textContent = peerLabel(peerId)
    renderPeers()
  })

  pointerChannel.onPacket((peerId, bytes) => {
    const point = decodePointer(bytes)
    if (!point || isStaleSequence(point.seq, lastSequence.get(peerId))) return
    lastSequence.set(peerId, point.seq)
    drawPointer(peerId, point.x, point.y)
    if (point.click) drawRipple(point.x, point.y, peerColor(peerId))
  })

  drawChannel.onPacket((peerId, bytes) => {
    if (bytes.length === 0) return
    const op = bytes[0]
    if (op === drawOp.segments && bytes.length >= 9 && (bytes.length - 1) % 8 === 0) {
      appendPeerSegments(peerId, decodeSegments(bytes))
    } else if (op === drawOp.snapshot && (bytes.length - 1) % 8 === 0) {
      const incoming = decodeSegments(bytes)
      if (incoming.length === 0) {
        peerSegments.delete(peerId)
      } else {
        peerSegments.set(
          peerId,
          incoming.length > maxSegmentsPerPeer ? incoming.slice(-maxSegmentsPerPeer) : incoming
        )
      }
      redrawCanvas()
      updateDrawButtons()
    } else if (op === drawOp.clearMine && bytes.length === 1) {
      peerSegments.delete(peerId)
      redrawCanvas()
      updateDrawButtons()
    } else if (op === drawOp.clearAll && bytes.length === 1) {
      peerSegments.clear()
      redrawCanvas()
      updateDrawButtons()
    }
  })

  chatChannel.onPacket((peerId, bytes) => {
    appendMessage({
      author: peerLabel(peerId),
      color: peerColor(peerId),
      text: decoder.decode(bytes),
      mine: false
    })
  })

  directChannel.onPacket((peerId, bytes) => {
    appendMessage({
      author: peerLabel(peerId),
      meta: 'private',
      color: peerColor(peerId),
      text: decoder.decode(bytes),
      mine: false,
      direct: true
    })
  })

  // Build the shareable invite URL in memory, then strip room & password from the address bar.
  const params = new URLSearchParams({ room: name })
  if (useManual) params.set('mode', 'manual')
  if (relayUrl) params.set('relay', relayUrl)
  if (pass) params.set('pass', pass)
  const baseUrl = location.href.split('#')[0]
  inviteUrl = baseUrl + '#' + params.toString()
  try {
    history.replaceState(null, '', location.pathname + location.search)
  } catch {
    // Ignore history restrictions on opaque origins.
  }

  el('invite').href = inviteUrl
  el('invite').target = '_blank'
  el('invite').rel = 'noopener'
  el('invite').hidden = useManual
  el('copyInvite').hidden = useManual
  el('shareInvite').hidden = useManual || typeof navigator.share !== 'function'
  el('lockBadge').hidden = !pass
  el('contact').value = manual?.contact() ?? ''
  el('roomTitle').textContent = name
  el('myId').textContent = 'Your peer ID: ' + room.id
  el('manual').hidden = !manual
  el('setupCard').hidden = true
  el('session').hidden = false
  resizeCanvas()
  updateDrawButtons()
  statsTimer = setInterval(() => void refreshPeerStats(), statsPollIntervalMs)
  renderStatus()
}

function leaveRoom() {
  if (!room) return
  cancelAnimationFrame(frame)
  frame = undefined
  discardPendingSegments()
  drawing = false
  activePointerId = null
  lastDrawPoint = null
  clearInterval(statsTimer)
  statsTimer = undefined
  clearTimeout(statsInitialTimer)
  statsInitialTimer = undefined
  statsPolling = false
  room.leave()
  room = undefined
  pointerChannel = undefined
  drawChannel = undefined
  chatChannel = undefined
  directChannel = undefined
  profileChannel = undefined
  manual = undefined
  directTarget = null
  peerNames.clear()
  peerStats.clear()
  peerSegments.clear()
  replies.clear()
  pointers.clear()
  pointerCoords.clear()
  lastSequence.clear()
  el('field').replaceChildren(el('canvas'))
  redrawCanvas()
  updateDrawButtons()
  renderPeerDetails()
  for (const id of ['messages', 'recipient', 'peerList']) el(id).replaceChildren()
  for (const id of ['outgoing', 'incoming', 'contact', 'message']) el(id).value = ''
  el('manualHint').textContent = ''
  el('error').textContent = ''
  el('setupCard').hidden = false
  el('session').hidden = true
}

// ---------------------------------------------------------------------------
// 4. UI rendering and manual-exchange helpers
// ---------------------------------------------------------------------------

function appendMessage({ author, meta, color, text, mine, direct = false }) {
  const item = document.createElement('li')
  item.className = 'msg' + (mine ? ' mine' : '') + (direct ? ' direct' : '')

  const head = document.createElement('div')
  head.className = 'msg-head'
  const who = document.createElement('span')
  who.textContent = author
  if (color) who.style.color = color
  head.append(who)
  if (meta) {
    const info = document.createElement('span')
    info.textContent = '· ' + meta
    head.append(info)
  }

  const body = document.createElement('div')
  body.className = 'msg-text'
  body.textContent = text

  item.append(head, body)
  el('messages').prepend(item)
  if (el('messages').children.length > 50) el('messages').lastChild.remove()
}

function renderStatus() {
  const state = room.signalingState
  el('status').textContent = 'Discovery: ' + state + ' · Connected peers: ' + room.peers.length
  el('statusDot').className =
    'dot ' + (state === 'online' ? 'online' : state === 'offline' ? 'offline' : '')
  renderPeers()
  if (manual) renderRecipients()
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
}

function formatPeerMeta(stats) {
  if (!stats) return ''
  const parts = []
  if (stats.rttMs !== null) parts.push(stats.rttMs + ' ms')
  if (stats.route === 'relay') parts.push('relay')
  return parts.length ? ' · ' + parts.join(' · ') : ''
}

function formatPeerTitle(stats) {
  if (!stats) return 'Measuring connection...'
  const route =
    stats.route === 'direct'
      ? 'Direct P2P'
      : stats.route === 'relay'
        ? 'Relayed (TURN)'
        : 'Connected'
  const parts = [route]
  if (stats.rttMs !== null) parts.push(stats.rttMs + ' ms')
  parts.push('Sent ' + formatBytes(stats.bytesSent))
  parts.push('Received ' + formatBytes(stats.bytesReceived))
  return parts.join(' · ')
}

function applyPeerStats(pill, stats) {
  const meta = pill.querySelector('.peer-meta')
  const nextMeta = formatPeerMeta(stats)
  if (meta && meta.textContent !== nextMeta) meta.textContent = nextMeta
  const nextTitle = formatPeerTitle(stats)
  if (pill.title !== nextTitle) pill.title = nextTitle
}

function renderPeerDetails() {
  const details = el('peerDetails')
  if (!room || !directTarget || !room.peers.includes(directTarget)) {
    details.hidden = true
    if (details.textContent) details.textContent = ''
    return
  }
  const next = peerLabel(directTarget) + ' · ' + formatPeerTitle(peerStats.get(directTarget))
  if (details.textContent !== next) details.textContent = next
  details.hidden = false
}

async function refreshPeerStats() {
  const activeRoom = room
  if (!activeRoom || statsPolling || document.visibilityState !== 'visible') return
  const peerIds = activeRoom.peers
  if (peerIds.length === 0) return
  statsPolling = true
  try {
    const snapshots = await Promise.all(
      peerIds.map(async (id) => [id, await activeRoom.getStats(id)])
    )
    if (room !== activeRoom) return
    const currentPeers = new Set(activeRoom.peers)
    for (const [id, stats] of snapshots) {
      if (stats && currentPeers.has(id)) {
        peerStats.set(id, stats)
      }
    }
    for (const pill of el('peerList').querySelectorAll('button[data-peer-id]')) {
      const id = pill.dataset.peerId
      if (id) applyPeerStats(pill, peerStats.get(id))
    }
    renderPeerDetails()
  } finally {
    if (room === activeRoom) statsPolling = false
  }
}

function renderPeers() {
  const container = el('peerList')
  const focusedPeerId =
    document.activeElement instanceof HTMLElement ? document.activeElement.dataset.peerId : null
  container.replaceChildren()

  const selfPill = document.createElement('span')
  selfPill.className = 'peer-pill self'
  const selfSwatch = document.createElement('span')
  selfSwatch.className = 'swatch'
  selfSwatch.style.background = 'var(--accent)'
  selfPill.append(selfSwatch, ' ', peerLabel(room.id))
  container.append(selfPill)

  let restoreFocus = null
  for (const peerId of room.peers) {
    const pill = document.createElement('button')
    pill.type = 'button'
    pill.dataset.peerId = peerId
    const selected = directTarget === peerId
    pill.className = 'peer-pill' + (selected ? ' selected' : '')
    pill.setAttribute('aria-pressed', String(selected))
    const swatch = document.createElement('span')
    swatch.className = 'swatch'
    swatch.style.background = peerColor(peerId)
    const meta = document.createElement('span')
    meta.className = 'peer-meta'
    pill.append(swatch, ' ', peerLabel(peerId), meta)
    applyPeerStats(pill, peerStats.get(peerId))
    pill.onclick = () => {
      directTarget = directTarget === peerId ? null : peerId
      renderPeers()
      if (directTarget && !peerStats.has(directTarget)) void refreshPeerStats()
    }
    container.append(pill)
    if (peerId === focusedPeerId) restoreFocus = pill
  }
  restoreFocus?.focus()
  renderPeerDetails()

  el('chatTarget').textContent = directTarget
    ? 'Sending directly to ' + peerLabel(directTarget) + ' (select again for everyone)'
    : 'Sending to everyone (select a peer above to send directly)'
}

function positionPointer(dot, x, y) {
  const field = el('field')
  const px = Math.round(x * field.clientWidth * 10) / 10
  const py = Math.round(y * field.clientHeight * 10) / 10
  dot.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, -50%)`
}

function drawPointer(id, x, y) {
  let dot = pointers.get(id)
  if (!dot) {
    dot = document.createElement('span')
    dot.className = 'pointer' + (id === room.id ? ' local' : '')
    if (id !== room.id) dot.style.background = peerColor(id)
    dot.textContent = peerLabel(id)
    pointers.set(id, dot)
    el('field').append(dot)
  }
  pointerCoords.set(id, [x, y])
  positionPointer(dot, x, y)
}

function strokeColor(peerId) {
  return room && peerId === room.id ? '#0f6b64' : peerColor(peerId)
}

function drawSegment(ctx, w, h, color, [x1, y1, x2, y2]) {
  ctx.strokeStyle = color
  ctx.lineWidth = 3
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(x1 * w, y1 * h)
  ctx.lineTo(x2 * w, y2 * h)
  ctx.stroke()
}

function redrawCanvas() {
  const canvas = el('canvas')
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  if (!w || !h) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  for (const [peerId, list] of peerSegments) {
    const color = strokeColor(peerId)
    for (const seg of list) drawSegment(ctx, w, h, color, seg)
  }
}

function resizeCanvas() {
  const canvas = el('canvas')
  const w = canvas.clientWidth
  const h = canvas.clientHeight
  if (!w || !h) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const targetW = Math.round(w * dpr)
  const targetH = Math.round(h * dpr)
  if (canvas.width === targetW && canvas.height === targetH) return
  canvas.width = targetW
  canvas.height = targetH
  const ctx = canvas.getContext('2d')
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  redrawCanvas()
}

function updateDrawButtons() {
  const hasMine = Boolean(room && peerSegments.get(room.id)?.length)
  let hasAny = false
  for (const list of peerSegments.values()) {
    if (list.length > 0) {
      hasAny = true
      break
    }
  }
  el('clearMine').disabled = !hasMine
  el('clearAll').disabled = !hasAny
}

function appendPeerSegments(peerId, segments) {
  if (segments.length === 0) return
  let list = peerSegments.get(peerId)
  if (!list) {
    list = []
    peerSegments.set(peerId, list)
  }
  list.push(...segments)
  let evicted = false
  if (list.length > maxSegmentsPerPeer) {
    list.splice(0, list.length - maxSegmentsPerPeer)
    evicted = true
  }
  resizeCanvas()
  if (evicted) {
    redrawCanvas()
  } else {
    const canvas = el('canvas')
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    const ctx = canvas.getContext('2d')
    if (w && h && ctx) {
      const color = strokeColor(peerId)
      for (const seg of segments) drawSegment(ctx, w, h, color, seg)
    }
  }
  updateDrawButtons()
}

function flushPendingSegments() {
  if (drawFrame) {
    cancelAnimationFrame(drawFrame)
    drawFrame = undefined
  }
  if (!drawChannel || pendingSegments.length === 0) {
    pendingSegments = []
    return
  }
  const batch =
    pendingSegments.length > maxSegmentsPerPeer
      ? pendingSegments.slice(-maxSegmentsPerPeer)
      : pendingSegments
  pendingSegments = []
  drawChannel.send(encodeSegments(drawOp.segments, batch))
}

function discardPendingSegments() {
  if (drawFrame) {
    cancelAnimationFrame(drawFrame)
    drawFrame = undefined
  }
  pendingSegments = []
}

function stopDrawing() {
  if (!drawing) return
  drawing = false
  activePointerId = null
  lastDrawPoint = null
  flushPendingSegments()
}

if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => {
    resizeCanvas()
    for (const [id, [x, y]] of pointerCoords) {
      const dot = pointers.get(id)
      if (dot) positionPointer(dot, x, y)
    }
  }).observe(el('field'))
}

function drawRipple(x, y, color) {
  const ring = document.createElement('span')
  ring.className = 'ripple'
  ring.style.left = x * 100 + '%'
  ring.style.top = y * 100 + '%'
  ring.style.borderColor = color
  el('field').append(ring)
  setTimeout(() => ring.remove(), 600)
}

function renderRecipients() {
  const select = el('recipient')
  const connected = new Set(room?.peers ?? [])
  for (const option of select.options) {
    const id = option.value
    const suffix = connected.has(id) ? ' · connected' : ' · pending'
    option.textContent = id.slice(0, 8) + suffix
  }
}

function syncOutgoingField() {
  const next = replies.get(el('recipient').value) ?? ''
  if (el('outgoing').value !== next) el('outgoing').value = next
}

function handleManualOutgoing(peerId, text) {
  const select = el('recipient')
  if (!replies.has(peerId)) {
    select.add(new Option(peerId.slice(0, 8) + ' · pending', peerId))
    if (!select.value) select.value = peerId
  }
  replies.set(peerId, text)
  const connected = new Set(room?.peers ?? [])
  if (!el('outgoing').value || connected.has(select.value)) {
    select.value = peerId
  }
  syncOutgoingField()
  el('manualHint').textContent = 'Reply ready for ' + peerId.slice(0, 8)
}

function fallbackCopyText(text) {
  const tmp = document.createElement('textarea')
  tmp.value = text
  tmp.setAttribute('readonly', '')
  tmp.style.position = 'fixed'
  tmp.style.opacity = '0'
  document.body.append(tmp)
  tmp.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  tmp.remove()
  return copied
}

async function copyText(text, buttonId, fallbackFieldId) {
  if (!text) return
  const button = el(buttonId)
  button.dataset.label ??= button.textContent
  let copied = false
  try {
    await navigator.clipboard.writeText(text)
    copied = true
  } catch {
    copied = fallbackCopyText(text)
    if (!copied && fallbackFieldId) el(fallbackFieldId).select()
  }
  clearTimeout(copyTimers.get(buttonId))
  button.textContent = copied ? 'Copied!' : 'Copy failed'
  copyTimers.set(
    buttonId,
    setTimeout(() => {
      copyTimers.delete(buttonId)
      button.textContent = button.dataset.label
    }, 1500)
  )
}

// ---------------------------------------------------------------------------
// 5. DOM event handlers
// ---------------------------------------------------------------------------

el('togglePassword').onclick = () => {
  const input = el('password')
  const show = input.type === 'password'
  input.type = show ? 'text' : 'password'
  el('togglePassword').setAttribute('aria-pressed', String(show))
  el('togglePassword').setAttribute('aria-label', show ? 'Hide password' : 'Show password')
  el('eyeOpen').hidden = show
  el('eyeClosed').hidden = !show
}

el('regenPassword').onclick = () => {
  el('password').value = generatePassword()
}

el('modeToggle').onclick = (event) => {
  event.preventDefault()
  clearSession()
  location.hash = el('modeToggle').getAttribute('href').slice(1)
  location.reload()
}

el('recipient').onchange = syncOutgoingField
el('copyContact').onclick = () => copyText(el('contact').value, 'copyContact', 'contact')
el('copyOutgoing').onclick = () => copyText(el('outgoing').value, 'copyOutgoing', 'outgoing')
el('copyInvite').onclick = () => copyText(inviteUrl, 'copyInvite')
el('shareInvite').onclick = async () => {
  if (!inviteUrl || typeof navigator.share !== 'function') return
  try {
    await navigator.share({
      title: 'Meshpost room: ' + el('roomTitle').textContent,
      url: inviteUrl
    })
  } catch (error) {
    if (error && error.name === 'AbortError') return
    await copyText(inviteUrl, 'shareInvite')
  }
}

el('setup').onsubmit = (event) => {
  event.preventDefault()
  el('error').textContent = ''
  try {
    connectRoom(el('name').value)
  } catch (error) {
    el('error').textContent = error.message
  }
}

el('exchange').onsubmit = (event) => {
  event.preventDefault()
  if (!manual) return
  try {
    el('manualHint').textContent = 'Preparing reply...'
    manual.accept(el('incoming').value.trim())
    el('incoming').value = ''
    el('error').textContent = ''
  } catch (error) {
    el('manualHint').textContent = ''
    el('error').textContent = error.message
  }
}

el('clearMine').onclick = () => {
  if (!room || !drawChannel) return
  discardPendingSegments()
  peerSegments.delete(room.id)
  redrawCanvas()
  updateDrawButtons()
  drawChannel.send(new Uint8Array([drawOp.clearMine]))
}

el('clearAll').onclick = () => {
  if (!room || !drawChannel) return
  discardPendingSegments()
  peerSegments.clear()
  redrawCanvas()
  updateDrawButtons()
  drawChannel.send(new Uint8Array([drawOp.clearAll]))
}

function getFieldPoint(event) {
  const rect = el('field').getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  const clamp = (n) => Math.max(0, Math.min(1, n))
  return [
    clamp((event.clientX - rect.left) / rect.width),
    clamp((event.clientY - rect.top) / rect.height)
  ]
}

el('field').onpointermove = (event) => {
  if (!room || !event.isPrimary) return
  if (drawing && event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
    stopDrawing()
  }
  const point = getFieldPoint(event)
  if (!point) return
  if (drawing && event.pointerId === activePointerId && lastDrawPoint) {
    const field = el('field')
    const dx = (point[0] - lastDrawPoint[0]) * field.clientWidth
    const dy = (point[1] - lastDrawPoint[1]) * field.clientHeight
    if (Math.hypot(dx, dy) >= minDrawStepPx) {
      const seg = [lastDrawPoint[0], lastDrawPoint[1], point[0], point[1]]
      lastDrawPoint = point
      appendPeerSegments(room.id, [seg])
      pendingSegments.push(seg)
      drawFrame ??= requestAnimationFrame(flushPendingSegments)
    }
  }
  pendingPoint = point
  frame ??= requestAnimationFrame(() => {
    frame = undefined
    const [x, y] = pendingPoint
    drawPointer(room.id, x, y)
    const now = performance.now()
    if (now - lastSentAt >= minPointerSendIntervalMs) {
      lastSentAt = now
      pointerChannel.send(encodePointer(++sequence, x, y, false))
    }
  })
}

el('field').onpointerdown = (event) => {
  if (!room || !event.isPrimary) return
  if (event.pointerType === 'mouse' && event.button !== 0) return
  try {
    event.currentTarget.setPointerCapture?.(event.pointerId)
  } catch {
    // Ignore pointer capture errors on synthetic or unsupported events.
  }
  const point = getFieldPoint(event)
  if (!point) return
  const [x, y] = point
  drawing = true
  activePointerId = event.pointerId
  lastDrawPoint = point
  drawPointer(room.id, x, y)
  drawRipple(x, y, 'var(--accent)')
  pointerChannel.send(encodePointer(++sequence, x, y, true))
}

const endFieldPointer = (event) => {
  if (event.pointerId === activePointerId) stopDrawing()
}

el('field').onpointerup = endFieldPointer
el('field').onpointercancel = endFieldPointer
el('field').onlostpointercapture = endFieldPointer
addEventListener('pointerup', endFieldPointer)
addEventListener('pointercancel', endFieldPointer)
addEventListener('blur', stopDrawing)

el('chat').onsubmit = (event) => {
  event.preventDefault()
  const text = el('message').value.trim()
  if (!text) return
  const payload = encoder.encode(text)
  // Use a separate 'direct' channel for private messages so the recipient knows it was sent only to them.
  const results = directTarget
    ? directChannel.send(payload, { to: directTarget })
    : chatChannel.send(payload)
  const accepted = [...results.values()].filter((status) => status === 'accepted').length
  const meta = directTarget
    ? 'private to ' + peerLabel(directTarget) + (accepted ? '' : ' (not delivered)')
    : results.size === 0
      ? 'no peers yet'
      : accepted + '/' + results.size + ' accepted'
  appendMessage({
    author: peerLabel(room.id),
    meta,
    text,
    mine: true,
    direct: Boolean(directTarget)
  })
  el('message').value = ''
}

el('leave').onclick = () => {
  clearSession()
  leaveRoom()
}
addEventListener('hashchange', () => location.reload())
addEventListener('pagehide', leaveRoom)
addEventListener('pageshow', (event) => {
  if (event.persisted && !room) {
    const saved = loadSession()
    if (saved) tryAutoRejoin(saved)
  }
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && room) void refreshPeerStats()
})

initSetupForm()
