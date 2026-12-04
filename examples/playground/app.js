import {
  combineSignaling,
  createBlobChannel,
  createChannel,
  joinRoom,
  manualSignaling,
  mqttSignaling,
  tabSignaling,
  wsSignaling
} from '../../dist/index.js'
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
let snapshotChannel
let fileChannel
let chatChannel
let directChannel
let profileChannel
let manual

// UI, presence, and animation state.
let myName = ''
let inviteUrl = ''
let directTarget = null
let activeMode = false
let activeRelay = null
let joining = false
let connectAbort = null
let sessionAbort = null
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
let roomJoinedAt = 0
let localVoiceStream = null
let voiceMuted = false
const peerNames = new Map()
const peerStats = new Map()
const peerConnectMs = new Map()
const peerAudio = new Map()
const peerSegments = new Map()
const joinNotices = new Map()
const joinNoticeTimers = new Map()
const replies = new Map()
const pointers = new Map()
const pointerCoords = new Map()
const lastSequence = new Map()
const copyTimers = new Map()
const minPointerSendIntervalMs = 20
const statsPollIntervalMs = 2000
const maxSegmentsPerPeer = 10_000
const maxFileBytes = 8 * 1024 * 1024
const safePreviewTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const messageObjectUrls = new WeakMap()
const activeObjectUrls = new Set()
const minDrawStepPx = 2.5
const drawOp = { segments: 1, clearMine: 2, clearAll: 3, snapshot: 4 }
const sessionStorageKey = 'meshpost-session'
const turnStorageKey = 'meshpost-turn'
const iceUrlPattern = /^(stuns?|turns?):/i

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

function sanitizeFileName(raw) {
  if (typeof raw !== 'string') return 'file'
  const clean = raw
    .replace(/[\x00-\x1f\x7f/\\]/g, '_')
    .trim()
    .slice(0, 128)
  return clean || 'file'
}

function encodeFileEnvelope(meta, fileBytes) {
  const metaBytes = encoder.encode(JSON.stringify(meta))
  if (metaBytes.byteLength > 0xffff) throw new Error('File metadata too large')
  const out = new Uint8Array(2 + metaBytes.byteLength + fileBytes.byteLength)
  out[0] = (metaBytes.byteLength >>> 8) & 0xff
  out[1] = metaBytes.byteLength & 0xff
  out.set(metaBytes, 2)
  out.set(fileBytes, 2 + metaBytes.byteLength)
  return out
}

function decodeFileEnvelope(bytes) {
  if (bytes.byteLength < 2) return null
  const metaLen = (bytes[0] << 8) | bytes[1]
  if (bytes.byteLength < 2 + metaLen) return null
  try {
    const meta = JSON.parse(decoder.decode(bytes.subarray(2, 2 + metaLen)))
    if (!meta || typeof meta !== 'object') return null
    return {
      name: sanitizeFileName(meta.name),
      type: typeof meta.type === 'string' ? meta.type.slice(0, 128) : 'application/octet-stream',
      direct: Boolean(meta.direct),
      data: bytes.subarray(2 + metaLen)
    }
  } catch {
    return null
  }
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

function toBase64Url(text) {
  const bytes = encoder.encode(text)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(encoded) {
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return decoder.decode(bytes)
}

function encodeInvite({ room: roomName, pass, mode, relay, wsUrl, turnUrl, turnKey }) {
  const payload = { r: roomName }
  if (pass) payload.p = pass
  if (mode === 'manual') payload.m = 'manual'
  if (relay) payload.rl = relay
  if (wsUrl && mode !== 'manual') payload.ws = wsUrl
  if (turnUrl && mode !== 'manual') {
    payload.tu = turnUrl
    if (turnKey) payload.tk = turnKey
  }
  return 'c=' + toBase64Url(JSON.stringify(payload))
}

function decodeInvite(params) {
  if (params.has('c')) {
    const raw = params.get('c') || ''
    if (!raw || raw.length > 2048) return null
    try {
      const parsed = JSON.parse(fromBase64Url(raw))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      if (typeof parsed.r !== 'string' || parsed.r.length === 0 || parsed.r.length > 64) return null
      if (parsed.p !== undefined && (typeof parsed.p !== 'string' || parsed.p.length > 64))
        return null
      if (parsed.m !== undefined && parsed.m !== 'manual') return null
      if (parsed.rl !== undefined && (typeof parsed.rl !== 'string' || parsed.rl.length > 256))
        return null
      if (parsed.ws !== undefined && (typeof parsed.ws !== 'string' || parsed.ws.length > 256))
        return null
      if (parsed.tu !== undefined && (typeof parsed.tu !== 'string' || parsed.tu.length > 256))
        return null
      if (parsed.tk !== undefined && (typeof parsed.tk !== 'string' || parsed.tk.length > 128))
        return null
      return {
        room: parsed.r,
        pass: parsed.p ?? '',
        hasPass: parsed.p !== undefined,
        mode: parsed.m === 'manual' ? 'manual' : undefined,
        relay: parsed.rl || undefined,
        wsUrl: parsed.ws || '',
        hasTurn: typeof parsed.tu === 'string' && parsed.tu.length > 0,
        turnUrl: parsed.tu || '',
        turnKey: parsed.tu ? parsed.tk || '' : ''
      }
    } catch {
      return null
    }
  }
  const hasLegacy =
    params.has('room') || params.has('mode') || params.has('relay') || params.has('pass')
  if (!hasLegacy) return null
  return {
    room: params.get('room') || '',
    hasRoom: params.has('room'),
    pass: params.get('pass') || '',
    hasPass: params.has('pass'),
    mode: params.get('mode') === 'manual' ? 'manual' : undefined,
    relay: params.get('relay') || undefined,
    wsUrl: '',
    hasTurn: false,
    turnUrl: '',
    turnKey: ''
  }
}

function clearSavedTurn() {
  try {
    localStorage.removeItem(turnStorageKey)
  } catch {
    // Ignore storage errors on restricted origins.
  }
}

function saveTurnSettings(url, key) {
  try {
    if (url) localStorage.setItem(turnStorageKey, JSON.stringify({ url, key }))
    else localStorage.removeItem(turnStorageKey)
  } catch {
    // Ignore storage errors on restricted origins.
  }
}

function loadSavedTurn() {
  try {
    const raw = localStorage.getItem(turnStorageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.url !== 'string' ||
      parsed.url.length === 0 ||
      parsed.url.length > 256 ||
      typeof parsed.key !== 'string' ||
      parsed.key.length > 128
    ) {
      clearSavedTurn()
      return null
    }
    return { url: parsed.url, key: parsed.key }
  } catch {
    clearSavedTurn()
    return null
  }
}

function validateTurnUrl(raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('TURN broker URL must be a valid https:// URL')
  }
  const isLocalHttp =
    parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('TURN broker URL must use https:// (or http://localhost for local testing)')
  }
  if (parsed.username || parsed.password) {
    throw new Error('TURN broker URL must not include embedded credentials')
  }
  return parsed.toString()
}

function sanitizeIceServers(raw) {
  if (!Array.isArray(raw)) return []
  const valid = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const urls =
      typeof entry.urls === 'string'
        ? iceUrlPattern.test(entry.urls)
          ? entry.urls
          : null
        : Array.isArray(entry.urls)
          ? entry.urls.filter((u) => typeof u === 'string' && iceUrlPattern.test(u))
          : null
    if (!urls || (Array.isArray(urls) && urls.length === 0)) continue
    if (entry.username !== undefined && typeof entry.username !== 'string') continue
    if (entry.credential !== undefined && typeof entry.credential !== 'string') continue
    valid.push({
      urls,
      ...(entry.username !== undefined ? { username: entry.username } : {}),
      ...(entry.credential !== undefined ? { credential: entry.credential } : {})
    })
    if (valid.length >= 16) break
  }
  return valid
}

async function fetchTurnConfig(rawUrl, key, signal) {
  const url = validateTurnUrl(rawUrl)
  const headers = key ? { Authorization: 'Bearer ' + key } : {}
  const response = await fetch(url, { method: 'POST', headers, signal })
  if (response.status === 401) throw new Error('TURN access key rejected (401)')
  if (response.status === 403) throw new Error('TURN broker rejected this origin (403)')
  if (!response.ok) throw new Error('TURN broker failed with HTTP ' + response.status)
  let data
  try {
    data = await response.json()
  } catch {
    throw new Error('TURN broker returned invalid JSON')
  }
  const servers = sanitizeIceServers(data?.iceServers)
  if (servers.length === 0) throw new Error('TURN broker returned no valid ICE servers')
  return servers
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
      (parsed.relay !== undefined && typeof parsed.relay !== 'string') ||
      (parsed.wsUrl !== undefined &&
        (typeof parsed.wsUrl !== 'string' || parsed.wsUrl.length > 256)) ||
      (parsed.turnUrl !== undefined &&
        (typeof parsed.turnUrl !== 'string' || parsed.turnUrl.length > 256)) ||
      (parsed.turnKey !== undefined &&
        (typeof parsed.turnKey !== 'string' || parsed.turnKey.length > 128))
    ) {
      clearSession()
      return null
    }
    return {
      room: parsed.room,
      pass: parsed.pass,
      ...(parsed.mode === 'manual' ? { mode: 'manual' } : {}),
      ...(parsed.relay ? { relay: parsed.relay } : {}),
      ...(parsed.wsUrl ? { wsUrl: parsed.wsUrl } : {}),
      ...(parsed.turnUrl ? { turnUrl: parsed.turnUrl, turnKey: parsed.turnKey || '' } : {})
    }
  } catch {
    clearSession()
    return null
  }
}

function updateAdvancedSummary() {
  const configured = el('turnUrl').value.trim().length > 0 || el('wsUrl').value.trim().length > 0
  el('advancedSummary').textContent = configured
    ? 'Advanced (TURN & WebSocket · configured)'
    : 'Advanced (TURN & WebSocket)'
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
  el('advanced').hidden = activeMode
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
  el('wsUrl').value = saved.wsUrl || ''
  if (saved.turnUrl) {
    el('turnUrl').value = saved.turnUrl
    el('turnKey').value = saved.turnKey || ''
    const remembered = loadSavedTurn()
    el('rememberTurn').checked = Boolean(
      remembered && remembered.url === saved.turnUrl && remembered.key === (saved.turnKey || '')
    )
  } else {
    el('turnUrl').value = ''
    el('turnKey').value = ''
    el('rememberTurn').checked = false
  }
  updateAdvancedSummary()
  updateModeToggleHref()
}

async function tryAutoRejoin(saved) {
  applySavedSessionToForm(saved)
  try {
    await connectRoom(saved.room)
  } catch (error) {
    clearSession()
    el('error').textContent = error.message
  }
}

function initSetupForm() {
  el('displayName').value = loadSavedName()
  el('name').addEventListener('input', updateModeToggleHref)
  el('turnUrl').addEventListener('input', updateAdvancedSummary)
  el('wsUrl').addEventListener('input', updateAdvancedSummary)
  el('rememberTurn').addEventListener('change', () => {
    if (!el('rememberTurn').checked) clearSavedTurn()
  })

  const invite = decodeInvite(query)
  const hasRawUrlParams =
    query.has('c') ||
    query.has('room') ||
    query.has('mode') ||
    query.has('relay') ||
    query.has('pass')

  if (!hasRawUrlParams) {
    const saved = loadSession()
    if (saved) {
      void tryAutoRejoin(saved)
      return
    }
  }

  activeMode = invite?.mode === 'manual'
  activeRelay = invite?.relay || null
  const hasRoomInUrl = Boolean(invite && (invite.hasRoom ?? Boolean(invite.room)))
  el('name').value = invite?.room || 'room-' + randomRoomSuffix()

  const passwordSupported = applyPasswordAvailability()
  if (passwordSupported) {
    if (invite?.hasPass) {
      el('password').value = invite.pass
    } else if (!hasRoomInUrl && !activeMode && canEncryptOverMqtt()) {
      // Pre-fill a strong random password when creating a fresh room.
      el('password').value = generatePassword()
    } else {
      el('password').value = ''
    }
  }

  el('wsUrl').value = invite?.wsUrl || ''

  // Atomic (turnUrl, turnKey) handling: invite tu/tk never mixes with localStorage key.
  if (invite?.hasTurn) {
    el('turnUrl').value = invite.turnUrl
    el('turnKey').value = invite.turnKey
    el('rememberTurn').checked = false
  } else {
    const remembered = loadSavedTurn()
    if (remembered) {
      el('turnUrl').value = remembered.url
      el('turnKey').value = remembered.key
      el('rememberTurn').checked = true
    } else {
      el('turnUrl').value = ''
      el('turnKey').value = ''
      el('rememberTurn').checked = false
    }
  }

  updateAdvancedSummary()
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

function validateRelayUrl(raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('Relay URL must be a valid wss:// URL')
  }
  const isLocalWs =
    parsed.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'wss:' && !isLocalWs) {
    throw new Error('Relay URL must use wss:// (or ws://localhost for local testing)')
  }
  return parsed.toString()
}

function createSignaling(useManual, relayUrl, wsUrl) {
  if (useManual) {
    manual = manualSignaling(handleManualOutgoing)
    return manual.signaling
  }
  manual = undefined
  if (wsUrl) {
    const ws = wsSignaling(validateRelayUrl(wsUrl))
    return location.protocol === 'file:' ? ws : combineSignaling(tabSignaling(), ws)
  }
  if (relayUrl) {
    return mqttSignaling({ urls: [validateRelayUrl(relayUrl)] })
  }
  if (location.protocol === 'file:') {
    return mqttSignaling()
  }
  if (!isLocalHost(location.hostname)) {
    return combineSignaling(tabSignaling(), mqttSignaling())
  }
  return autoSignaling()
}

async function connectRoom(name) {
  if (joining || room) return
  joining = true
  const joinBtn = el('joinBtn')
  const prevLabel = joinBtn.textContent
  joinBtn.disabled = true
  joinBtn.textContent = 'Joining...'

  const controller = new AbortController()
  connectAbort = controller
  let timedOut = false
  const timeoutId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, 6000)

  try {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      throw new Error('Room name must be 1 to 64 letters, digits, hyphens, or underscores')
    }
    const useManual = activeMode
    const relayUrl = activeRelay
    const wsUrl = useManual ? '' : el('wsUrl').value.trim()
    const pass = el('password').disabled ? '' : el('password').value.trim()
    const turnUrl = useManual ? '' : el('turnUrl').value.trim()
    const turnKey = useManual || !turnUrl ? '' : el('turnKey').value.trim()
    myName = sanitizeName(el('displayName').value)
    saveName(myName)

    let turnConfig
    if (turnUrl) {
      try {
        turnConfig = await fetchTurnConfig(turnUrl, turnKey, controller.signal)
      } catch (error) {
        if (timedOut) throw new Error('TURN credential request timed out')
        if (controller.signal.aborted) return
        throw error
      }
      if (controller.signal.aborted) return
    }

    if (!useManual && el('rememberTurn').checked) {
      saveTurnSettings(turnUrl, turnKey)
    }

    const signaling = createSignaling(useManual, relayUrl, wsUrl)

    roomJoinedAt = performance.now()
    room = joinRoom(name, {
      appId: 'meshpost-playground',
      ...(pass ? { password: pass } : {}),
      ...(turnConfig ? { turnConfig } : {}),
      signaling,
      handshakeTimeoutMs: useManual ? 180_000 : 35_000
    })

    saveSession({
      room: name,
      pass,
      ...(useManual ? { mode: 'manual' } : {}),
      ...(relayUrl ? { relay: relayUrl } : {}),
      ...(wsUrl ? { wsUrl } : {}),
      ...(turnUrl ? { turnUrl, turnKey } : {})
    })

    // Create named logical channels over the room's underlying links.
    pointerChannel = createChannel(room, 'pointer', { delivery: 'unreliable' })
    drawChannel = createChannel(room, 'draw', { delivery: 'reliable' })
    snapshotChannel = createBlobChannel(room, 'draw-snap', { maxReceiveBytes: 2 * 1024 * 1024 })
    fileChannel = createBlobChannel(room, 'file', { maxReceiveBytes: maxFileBytes + 4096 })
    chatChannel = createChannel(room, 'chat', { delivery: 'reliable' })
    directChannel = createChannel(room, 'direct', { delivery: 'reliable' })
    profileChannel = createChannel(room, 'profile', { delivery: 'reliable' })

    // Subscribe to membership and discovery state changes.
    sessionAbort = new AbortController()
    const listen = { signal: sessionAbort.signal }
    room.onSignalingChange(renderStatus, listen)
    room.onError((err) => {
      if (err.code === 'room-full') {
        appendSystemMessage('Room is full (max peers reached)')
      } else if (err.code === 'decrypt-failed') {
        appendSystemMessage('Could not decrypt signaling messages — check the room password')
      } else if (err.code === 'ice-failed') {
        const who = err.peerId ? peerLabel(err.peerId) : 'a peer'
        appendSystemMessage(
          turnConfig
            ? 'Connection to ' + who + ' failed'
            : 'Direct connection to ' + who + ' failed — try configuring TURN in Advanced settings'
        )
      } else if (err.code === 'signaling-error' || err.code === 'media-error') {
        appendSystemMessage(err.message)
      }
    }, listen)
    room.onPeerStream((peerId, stream) => {
      if (stream.getAudioTracks().length === 0) return
      let byPeer = peerAudio.get(peerId)
      if (!byPeer) {
        byPeer = new Map()
        peerAudio.set(peerId, byPeer)
      }
      if (byPeer.has(stream.id)) return
      const audio = document.createElement('audio')
      audio.autoplay = true
      audio.playsInline = true
      audio.srcObject = stream
      audio.hidden = true
      document.body.append(audio)
      void audio.play().catch(() => {})
      byPeer.set(stream.id, audio)
      renderPeers()
    }, listen)
    room.onPeerStreamEnd((peerId, stream) => {
      const byPeer = peerAudio.get(peerId)
      const audio = byPeer?.get(stream.id)
      if (audio) {
        audio.srcObject = null
        audio.remove()
        byPeer.delete(stream.id)
        if (byPeer.size === 0) peerAudio.delete(peerId)
        renderPeers()
      }
    }, listen)
    room.onPeerJoin((peerId) => {
      if (manual) el('manualHint').textContent = ''
      const elapsedMs = Math.max(0, Math.round(performance.now() - roomJoinedAt))
      if (!manual && elapsedMs < 30_000) peerConnectMs.set(peerId, elapsedMs)
      if (myName) profileChannel.send(encoder.encode(myName), { to: peerId })
      const mine = peerSegments.get(room.id)
      if (mine && mine.length > 0) {
        void snapshotChannel.send(encodeSegments(drawOp.snapshot, mine), { to: peerId })
      }
      clearTimeout(joinNoticeTimers.get(peerId))
      joinNoticeTimers.set(
        peerId,
        setTimeout(() => {
          joinNoticeTimers.delete(peerId)
          if (room && room.peers.includes(peerId) && !joinNotices.has(peerId)) {
            joinNotices.set(peerId, appendSystemMessage(peerLabel(peerId) + ' joined'))
          }
        }, 150)
      )
      renderStatus()
      if (!statsInitialTimer) {
        statsInitialTimer = setTimeout(() => {
          statsInitialTimer = undefined
          void refreshPeerStats()
        }, 500)
      }
    }, listen)
    room.onPeerLeave((peerId) => {
      const label = peerLabel(peerId)
      clearTimeout(joinNoticeTimers.get(peerId))
      joinNoticeTimers.delete(peerId)
      joinNotices.delete(peerId)
      pointers.get(peerId)?.remove()
      pointers.delete(peerId)
      pointerCoords.delete(peerId)
      lastSequence.delete(peerId)
      peerNames.delete(peerId)
      peerStats.delete(peerId)
      peerConnectMs.delete(peerId)
      if (directTarget === peerId) directTarget = null
      appendSystemMessage(label + ' left')
      renderStatus()
    }, listen)

    // Share display names on top of Meshpost without any central server.
    profileChannel.onPacket((peerId, bytes) => {
      const clean = sanitizeName(decoder.decode(bytes))
      if (clean) peerNames.set(peerId, clean)
      else peerNames.delete(peerId)
      const dot = pointers.get(peerId)
      if (dot) dot.textContent = peerLabel(peerId)
      if (joinNoticeTimers.has(peerId)) {
        clearTimeout(joinNoticeTimers.get(peerId))
        joinNoticeTimers.delete(peerId)
        joinNotices.set(peerId, appendSystemMessage(peerLabel(peerId) + ' joined'))
      } else {
        const notice = joinNotices.get(peerId)
        if (notice && notice.isConnected) notice.textContent = peerLabel(peerId) + ' joined'
      }
      renderPeers()
    }, listen)

    pointerChannel.onPacket((peerId, bytes) => {
      const point = decodePointer(bytes)
      if (!point || isStaleSequence(point.seq, lastSequence.get(peerId))) return
      lastSequence.set(peerId, point.seq)
      drawPointer(peerId, point.x, point.y)
      if (point.click) drawRipple(point.x, point.y, peerColor(peerId))
    }, listen)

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
    }, listen)

    snapshotChannel.onBlob((peerId, bytes) => {
      if (bytes.length === 0 || bytes[0] !== drawOp.snapshot || (bytes.length - 1) % 8 !== 0) return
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
    }, listen)

    fileChannel.onProgress((peerId, progress) => {
      const pct = Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
      const statusEl = el('transferStatus')
      statusEl.textContent =
        'Receiving from ' +
        peerLabel(peerId) +
        '… ' +
        pct +
        '% (' +
        formatBytes(progress.totalBytes) +
        ')'
      statusEl.hidden = false
    }, listen)

    fileChannel.onBlob((peerId, bytes) => {
      el('transferStatus').hidden = true
      const decoded = decodeFileEnvelope(bytes)
      if (!decoded) return
      appendFileMessage({
        author: peerLabel(peerId),
        meta: decoded.direct
          ? 'private · ' + formatBytes(decoded.data.byteLength)
          : formatBytes(decoded.data.byteLength),
        color: peerColor(peerId),
        name: decoded.name,
        type: decoded.type,
        data: decoded.data,
        mine: false,
        direct: decoded.direct
      })
    }, listen)

    chatChannel.onPacket((peerId, bytes) => {
      appendMessage({
        author: peerLabel(peerId),
        color: peerColor(peerId),
        text: decoder.decode(bytes),
        mine: false
      })
    }, listen)

    directChannel.onPacket((peerId, bytes) => {
      appendMessage({
        author: peerLabel(peerId),
        meta: 'private',
        color: peerColor(peerId),
        text: decoder.decode(bytes),
        mine: false,
        direct: true
      })
    }, listen)

    // Build the compact shareable invite URL in memory, then strip the hash from the address bar.
    const baseUrl = location.href.split('#')[0]
    inviteUrl =
      baseUrl +
      '#' +
      encodeInvite({
        room: name,
        pass,
        mode: useManual ? 'manual' : undefined,
        relay: relayUrl,
        wsUrl,
        turnUrl,
        turnKey
      })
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
    el('turnBadge').hidden = !turnConfig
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
  } finally {
    clearTimeout(timeoutId)
    if (connectAbort === controller) connectAbort = null
    joining = false
    joinBtn.disabled = false
    joinBtn.textContent = prevLabel
  }
}

function leaveRoom() {
  if (connectAbort) {
    connectAbort.abort()
    connectAbort = null
  }
  if (!room) return
  el('turnBadge').hidden = true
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
  if (sessionAbort) {
    sessionAbort.abort()
    sessionAbort = null
  }
  stopLocalVoice(false)
  for (const byPeer of peerAudio.values()) {
    for (const audio of byPeer.values()) {
      audio.srcObject = null
      audio.remove()
    }
  }
  peerAudio.clear()
  snapshotChannel?.close()
  fileChannel?.close()
  room.leave()
  room = undefined
  pointerChannel = undefined
  drawChannel = undefined
  snapshotChannel = undefined
  fileChannel = undefined
  chatChannel = undefined
  directChannel = undefined
  profileChannel = undefined
  manual = undefined
  directTarget = null
  for (const url of activeObjectUrls) URL.revokeObjectURL(url)
  activeObjectUrls.clear()
  el('transferStatus').hidden = true
  el('transferStatus').textContent = ''
  peerNames.clear()
  peerStats.clear()
  peerConnectMs.clear()
  peerSegments.clear()
  for (const timer of joinNoticeTimers.values()) clearTimeout(timer)
  joinNoticeTimers.clear()
  joinNotices.clear()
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

function pruneMessages() {
  const list = el('messages')
  while (list.children.length > 50) {
    const old = list.lastChild
    if (!old) break
    const url = messageObjectUrls.get(old)
    if (url) {
      URL.revokeObjectURL(url)
      activeObjectUrls.delete(url)
      messageObjectUrls.delete(old)
    }
    old.remove()
  }
}

function appendSystemMessage(text) {
  const item = document.createElement('li')
  item.className = 'msg-system'
  item.textContent = text
  el('messages').prepend(item)
  pruneMessages()
  return item
}

function appendFileMessage({ author, meta, color, name, type, data, mine, direct = false }) {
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

  const wrap = document.createElement('div')
  wrap.className = 'msg-file'
  const blobUrl = URL.createObjectURL(new Blob([data], { type }))
  activeObjectUrls.add(blobUrl)
  messageObjectUrls.set(item, blobUrl)

  if (safePreviewTypes.has(type)) {
    const img = document.createElement('img')
    img.className = 'msg-img'
    img.src = blobUrl
    img.alt = name
    wrap.append(img)
  }
  const link = document.createElement('a')
  link.className = 'msg-file-link'
  link.href = blobUrl
  link.download = name
  link.textContent = name
  wrap.append(link)

  item.append(head, wrap)
  el('messages').prepend(item)
  pruneMessages()
}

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
  pruneMessages()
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

function formatPeerMeta(stats, peerId) {
  const parts = []
  if (peerId && peerAudio.has(peerId)) parts.push('🔊')
  if (stats) {
    if (stats.rttMs !== null) parts.push(stats.rttMs + ' ms')
    if (stats.route === 'relay') parts.push('relay')
  }
  return parts.length ? ' · ' + parts.join(' · ') : ''
}

function formatPeerTitle(stats, peerId) {
  const connectMs = peerId ? peerConnectMs.get(peerId) : undefined
  if (!stats) {
    return connectMs !== undefined ? 'Connected in ' + connectMs + ' ms' : 'Measuring connection...'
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
}

function renderPeerDetails() {
  const details = el('peerDetails')
  if (!room || !directTarget || !room.peers.includes(directTarget)) {
    details.hidden = true
    if (details.textContent) details.textContent = ''
    return
  }
  const next =
    peerLabel(directTarget) + ' · ' + formatPeerTitle(peerStats.get(directTarget), directTarget)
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
      if (id) applyPeerStats(pill, peerStats.get(id), id)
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
    applyPeerStats(pill, peerStats.get(peerId), peerId)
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
  if (!w || !h) return false
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const targetW = Math.round(w * dpr)
  const targetH = Math.round(h * dpr)
  if (canvas.width === targetW && canvas.height === targetH) return false
  canvas.width = targetW
  canvas.height = targetH
  const ctx = canvas.getContext('2d')
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  redrawCanvas()
  return true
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
  const resized = resizeCanvas()
  if (evicted) {
    if (!resized) redrawCanvas()
  } else if (!resized) {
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
  tmp.style.top = '0'
  tmp.style.left = '0'
  tmp.style.opacity = '0'
  document.body.append(tmp)
  tmp.select()
  tmp.setSelectionRange(0, text.length)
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

el('setup').onsubmit = async (event) => {
  event.preventDefault()
  el('error').textContent = ''
  try {
    await connectRoom(el('name').value)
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

el('attachFile').onclick = () => {
  if (!room || !fileChannel) return
  el('fileInput').click()
}

el('fileInput').onchange = async () => {
  const input = el('fileInput')
  const file = input.files?.[0]
  input.value = ''
  if (!file || !room || !fileChannel) return
  if (file.size > maxFileBytes) {
    appendSystemMessage('File is too large (max ' + formatBytes(maxFileBytes) + ')')
    return
  }
  const cleanName = sanitizeFileName(file.name)
  const mime = file.type || 'application/octet-stream'
  const data = new Uint8Array(await file.arrayBuffer())
  if (!room || !fileChannel) return
  const target = directTarget
  const envelope = encodeFileEnvelope(
    { name: cleanName, type: mime, direct: Boolean(target) },
    data
  )
  const statusEl = el('transferStatus')
  statusEl.textContent = 'Sending ' + cleanName + '… 0%'
  statusEl.hidden = false
  try {
    const results = await fileChannel.send(envelope, {
      ...(target ? { to: target } : {}),
      signal: sessionAbort?.signal,
      onProgress(_peerId, sentBytes, totalBytes) {
        const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100
        statusEl.textContent = 'Sending ' + cleanName + '… ' + pct + '%'
      }
    })
    const sent = [...results.values()].filter((s) => s === 'sent').length
    const meta = target
      ? 'private to ' +
        peerLabel(target) +
        (sent ? ' · ' + formatBytes(data.byteLength) : ' (not delivered)')
      : results.size === 0
        ? 'no peers yet · ' + formatBytes(data.byteLength)
        : sent + '/' + results.size + ' sent · ' + formatBytes(data.byteLength)
    appendFileMessage({
      author: peerLabel(room.id),
      meta,
      name: cleanName,
      type: mime,
      data,
      mine: true,
      direct: Boolean(target)
    })
  } finally {
    statusEl.hidden = true
    statusEl.textContent = ''
  }
}

function updateVoiceButtons() {
  const inVoice = Boolean(localVoiceStream)
  el('voiceToggle').textContent = inVoice ? 'Leave voice' : 'Join voice'
  el('muteToggle').hidden = !inVoice
  el('muteToggle').textContent = voiceMuted ? 'Unmute' : 'Mute'
}

function stopLocalVoice(detachFromRoom = true) {
  if (!localVoiceStream) {
    voiceMuted = false
    updateVoiceButtons()
    return
  }
  const stream = localVoiceStream
  localVoiceStream = null
  voiceMuted = false
  if (detachFromRoom && room) room.removeStream(stream)
  for (const track of stream.getTracks()) track.stop()
  updateVoiceButtons()
}

el('voiceToggle').onclick = async () => {
  if (!room) return
  if (localVoiceStream) {
    stopLocalVoice(true)
    appendSystemMessage('Left voice chat')
    return
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    appendSystemMessage('Microphone access requires HTTPS or localhost')
    return
  }
  const activeRoom = room
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (room !== activeRoom) {
      for (const track of stream.getTracks()) track.stop()
      return
    }
    localVoiceStream = stream
    voiceMuted = false
    room.addStream(stream)
    updateVoiceButtons()
    appendSystemMessage('Joined voice chat')
  } catch {
    appendSystemMessage('Could not access microphone (check browser permissions)')
  }
}

el('muteToggle').onclick = () => {
  if (!localVoiceStream) return
  voiceMuted = !voiceMuted
  for (const track of localVoiceStream.getAudioTracks()) {
    track.enabled = !voiceMuted
  }
  updateVoiceButtons()
}

el('leave').onclick = () => {
  clearSession()
  leaveRoom()
}
addEventListener('hashchange', () => location.reload())
addEventListener('pagehide', leaveRoom)
addEventListener('pageshow', (event) => {
  if (event.persisted && !room && !joining) {
    const saved = loadSession()
    if (saved) void tryAutoRejoin(saved)
  }
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && room) void refreshPeerStats()
})

initSetupForm()
