// Thin UI controller for the Meshpost playground.
// All @dimchansky/meshpost library calls live in ./mesh.js (and ./relay.js).

import { createPlaygroundCanvas } from './canvas.js'
import {
  decodeFileEnvelope,
  encodeFileEnvelope,
  formatBytes,
  safePreviewTypes,
  sanitizeFileName,
  sanitizeName
} from './codec.js'
import { connectMesh, createIdentityStore, fetchTurnCredentials, maxFileBytes } from './mesh.js'
import {
  canEncryptSignaling,
  canUseIdentity,
  clearSavedTurn,
  clearSession,
  decodeInvite,
  encodeInvite,
  generatePassword,
  loadSavedName,
  loadSavedTurn,
  loadSession,
  randomRoomSuffix,
  saveName,
  saveSession,
  saveTurnSettings
} from './session.js'
import { createVoiceController } from './voice.js'

const el = (id) => document.getElementById(id)
const query = new URLSearchParams(location.hash.slice(1))
const peerPalette = ['#2563eb', '#7c3aed', '#be185d', '#c2410c', '#0e7490', '#4338ca', '#15803d']
const statsPollIntervalMs = 2000

// Active session & UI state.
let mesh = null
let myName = ''
let inviteUrl = ''
let directTarget = null
let inspectedPeer = null
let unreadCount = 0
let activeMode = false
let activeRelay = null
let joining = false
let connectAbort = null
let roomJoinedAt = 0
let statsTimer
let statsInitialTimer
let statsPolling = false
let incomingTransferPeer = null
let incomingTransferTimer
let lightboxUrl = null
let activeIdentity = null
const identityStore = createIdentityStore({ key: 'meshpost-identity' })
const baseTitle = document.title || 'Meshpost playground'

const peerStats = new Map()
const peerRpcInfo = new Map()
const pingingPeers = new Set()
const lastKnownLeaveName = new Map()
const peerConnectMs = new Map()
const transportStates = new Map()
const joinNotices = new Map()
const joinNoticeTimers = new Map()
const replies = new Map()
const copyTimers = new Map()
const messageObjectUrls = new WeakMap()
const activeObjectUrls = new Set()

function peerColor(peerId) {
  const key = (mesh && (peerId === mesh.id ? mesh.userId : mesh.peerUserId(peerId))) || peerId
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  return peerPalette[hash % peerPalette.length]
}

function peerLabel(peerId) {
  if (mesh && peerId === mesh.id) return myName ? myName + ' (You)' : 'You'
  const name = sanitizeName(
    mesh?.presence.get(peerId)?.name ?? lastKnownLeaveName.get(peerId) ?? ''
  )
  return name ? name + ' (' + peerId.slice(0, 4) + ')' : peerId.slice(0, 8)
}

function syncMyPresence() {
  if (!mesh) return
  const { tool, color } = canvas.getToolState()
  mesh.presence.set({ name: myName, tool, color })
}

const canvas = createPlaygroundCanvas({
  fieldEl: el('field'),
  canvasEl: el('canvas'),
  workspaceEl: el('workspace'),
  colorPickerEl: el('colorPicker'),
  eraserBtn: el('eraserToggle'),
  widthPickerEl: el('widthPicker'),
  undoBtn: el('undoStroke'),
  redoBtn: el('redoStroke'),
  savePngBtn: el('savePng'),
  expandBtn: el('expandCanvas'),
  clearMineBtn: el('clearMine'),
  clearAllBtn: el('clearAll'),
  getSelfId: () => mesh?.id ?? null,
  getRoomName: () => el('roomTitle').textContent || 'meshpost',
  peerLabel,
  peerColor,
  onMoveCursor: (pos) => mesh?.cursors.set(pos),
  onSendRipple: (bytes) => mesh?.sendRipple(bytes),
  onToolChange: () => {
    syncMyPresence()
    if (mesh) renderPeers()
  },
  onSendDraw: (bytes) => mesh?.sendDraw(bytes)
})

const voice = createVoiceController({
  voiceBtn: el('voiceToggle'),
  stopMicBtn: el('stopMic'),
  micSelect: el('micSelect'),
  audioUnlockBtn: el('audioUnlock'),
  getMesh: () => mesh,
  onStatusMessage: (text, isError = false) => appendSystemMessage(text, isError),
  onChange: () => {
    if (mesh) {
      updateSpeakingIndicators()
      renderPeerDetails()
    }
  }
})

function markUnread() {
  if (document.visibilityState === 'visible') return
  unreadCount++
  document.title = `(${unreadCount}) ${baseTitle}`
}

function clearUnread() {
  if (unreadCount === 0) return
  unreadCount = 0
  document.title = baseTitle
}

function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  const btn = el('themeToggle')
  btn.textContent = dark ? '☀' : '☾'
  btn.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode')
  btn.title = dark ? 'Switch to light theme' : 'Switch to dark theme'
}

function initTheme() {
  let saved = null
  try {
    saved = localStorage.getItem('meshpost-theme')
  } catch {
    // Ignore storage restrictions on opaque origins.
  }
  const prefersDark =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  applyTheme(saved ? saved === 'dark' : prefersDark)
}

// ---------------------------------------------------------------------------
// 1. Setup form & session lifecycle
// ---------------------------------------------------------------------------

function renderIdentityPreview() {
  const group = el('identityGroup')
  if (!canUseIdentity()) {
    group.hidden = true
    return
  }
  group.hidden = false
  const preview = el('identityPreview')
  if (activeIdentity) {
    preview.textContent = '✓ ID ' + activeIdentity.userId.slice(0, 8)
    preview.title = 'Verified WebCrypto P-256 userId: ' + activeIdentity.userId
  } else {
    preview.textContent = '…'
    preview.removeAttribute('title')
  }
}

async function ensureIdentity(forceNew = false) {
  if (!canUseIdentity()) {
    activeIdentity = null
    renderIdentityPreview()
    return undefined
  }
  const identity = forceNew ? await identityStore.rotate() : await identityStore.load()
  activeIdentity = identity
  renderIdentityPreview()
  return identity
}

function updateAdvancedSummary() {
  const configured =
    el('privateTopic').checked ||
    el('publicTransport').value !== 'auto' ||
    el('turnUrl').value.trim().length > 0 ||
    el('wsUrl').value.trim().length > 0
  el('advancedSummary').textContent = configured
    ? 'Advanced (Privacy, TURN & WebSocket · configured)'
    : 'Advanced (Privacy, TURN & WebSocket)'
}

function syncPrivateTopicAvailability() {
  const checkbox = el('privateTopic')
  const allowed =
    !activeMode &&
    canEncryptSignaling() &&
    !el('password').disabled &&
    el('password').value.trim().length > 0
  checkbox.disabled = !allowed
  if (!allowed && checkbox.checked) checkbox.checked = false
  updateAdvancedSummary()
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
  const passwordSupported = activeMode || canEncryptSignaling()
  el('password').disabled = !passwordSupported
  el('togglePassword').disabled = !passwordSupported
  el('regenPassword').disabled = !passwordSupported
  if (!passwordSupported) {
    el('password').value = ''
    el('passwordNote').textContent =
      'Passwords over relays require HTTPS or localhost (use npm run demo:tabs).'
    el('passwordNote').hidden = false
  } else {
    el('passwordNote').hidden = true
  }
  syncPrivateTopicAvailability()
  return passwordSupported
}

function applySavedSessionToForm(saved) {
  activeMode = saved.mode === 'manual'
  activeRelay = saved.relay || null
  el('name').value = saved.room
  const passwordSupported = applyPasswordAvailability()
  el('password').value = passwordSupported ? saved.pass : ''
  el('privateTopic').checked = Boolean(saved.privateTopic && passwordSupported && saved.pass)
  el('publicTransport').value =
    saved.publicTransport === 'nostr' || saved.publicTransport === 'mqtt'
      ? saved.publicTransport
      : 'auto'
  syncPrivateTopicAvailability()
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
  el('password').addEventListener('input', syncPrivateTopicAvailability)
  el('privateTopic').addEventListener('change', updateAdvancedSummary)
  el('publicTransport').addEventListener('change', updateAdvancedSummary)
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
    } else if (!hasRoomInUrl && !activeMode && canEncryptSignaling()) {
      el('password').value = generatePassword()
    } else {
      el('password').value = ''
    }
  }
  el('privateTopic').checked = Boolean(
    invite?.privateTopic && !activeMode && el('password').value.trim().length > 0
  )
  el('publicTransport').value =
    !activeMode && (invite?.publicTransport === 'nostr' || invite?.publicTransport === 'mqtt')
      ? invite.publicTransport
      : 'auto'
  syncPrivateTopicAvailability()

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

async function connectRoom(name) {
  if (joining || mesh) return
  joining = true
  const joinBtn = el('joinBtn')
  const prevLabel = joinBtn.textContent
  joinBtn.disabled = true
  joinBtn.textContent = 'Joining...'

  const controller = new AbortController()
  connectAbort = controller

  try {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      throw new Error('Room name must be 1 to 64 letters, digits, hyphens, or underscores')
    }
    const useManual = activeMode
    const relayUrl = activeRelay
    const wsUrl = useManual ? '' : el('wsUrl').value.trim()
    const pass = el('password').disabled ? '' : el('password').value.trim()
    const privateTopic = Boolean(
      !useManual && pass && !el('privateTopic').disabled && el('privateTopic').checked
    )
    const rawTransport = el('publicTransport').value
    const publicTransport =
      !useManual && (rawTransport === 'nostr' || rawTransport === 'mqtt') ? rawTransport : 'auto'
    const turnUrl = useManual ? '' : el('turnUrl').value.trim()
    const turnKey = useManual || !turnUrl ? '' : el('turnKey').value.trim()
    myName = sanitizeName(el('displayName').value)
    saveName(myName)

    let turnConfig
    if (turnUrl) {
      try {
        turnConfig = await fetchTurnCredentials(turnUrl, {
          ...(turnKey ? { accessKey: turnKey } : {}),
          signal: controller.signal
        })
      } catch (error) {
        if (controller.signal.aborted) return
        throw error
      }
      if (controller.signal.aborted) return
    }

    if (!useManual && el('rememberTurn').checked) {
      saveTurnSettings(turnUrl, turnKey)
    }

    const identity = canUseIdentity() ? await ensureIdentity().catch(() => undefined) : undefined
    if (controller.signal.aborted) return

    transportStates.clear()
    renderTransportBadge()
    roomJoinedAt = performance.now()
    mesh = connectMesh(
      {
        roomName: name,
        password: pass,
        privateTopic,
        publicTransport,
        useManual,
        relayUrl,
        wsUrl,
        turnConfig,
        identity,
        initialPresence: { name: myName, ...canvas.getToolState() }
      },
      {
        onManualOutgoing: handleManualOutgoing,
        onSignalingChange: renderStatus,
        onTransportChange(ev) {
          transportStates.set(ev.transport + (ev.url ? ':' + ev.url : ''), ev)
          renderTransportBadge()
        },
        onError(err) {
          if (err.code === 'room-full') {
            appendSystemMessage('Room is full (max peers reached)', true)
          } else if (err.code === 'decrypt-failed') {
            appendSystemMessage(
              'Could not decrypt signaling messages — check the room password',
              true
            )
          } else if (err.code === 'clock-skew') {
            appendSystemMessage(
              'Signaling rejected due to clock skew (>60s) — check system time on both devices',
              true
            )
          } else if (err.code === 'ice-failed') {
            const who = err.peerId ? peerLabel(err.peerId) : 'a peer'
            appendSystemMessage(
              turnConfig
                ? 'Connection to ' + who + ' failed'
                : 'Direct connection to ' +
                    who +
                    ' failed — try configuring TURN in Advanced settings',
              true
            )
          } else if (
            err.code === 'signaling-error' ||
            err.code === 'media-error' ||
            err.code === 'auth-failed'
          ) {
            appendSystemMessage(err.message, true)
          }
        },
        onPeerJoin(peerId) {
          if (mesh?.manual) el('manualHint').textContent = ''
          const elapsedMs = Math.max(0, Math.round(performance.now() - roomJoinedAt))
          if (!mesh?.manual && elapsedMs < 30_000) peerConnectMs.set(peerId, elapsedMs)
          const snapshot = canvas.getMySnapshot()
          if (snapshot) void mesh?.sendSnapshot(snapshot, peerId)
          clearTimeout(joinNoticeTimers.get(peerId))
          joinNoticeTimers.set(
            peerId,
            setTimeout(() => {
              joinNoticeTimers.delete(peerId)
              if (mesh && mesh.peers.includes(peerId) && !joinNotices.has(peerId)) {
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
        },
        onPeerLeave(peerId) {
          // Capture label before presenceState deletes peerId, or fall back cleanly
          const label = peerLabel(peerId)
          clearTimeout(joinNoticeTimers.get(peerId))
          joinNoticeTimers.delete(peerId)
          joinNotices.delete(peerId)
          canvas.removePeer(peerId)
          peerStats.delete(peerId)
          peerRpcInfo.delete(peerId)
          pingingPeers.delete(peerId)
          peerConnectMs.delete(peerId)
          if (directTarget === peerId) directTarget = null
          if (inspectedPeer === peerId) inspectedPeer = null
          if (incomingTransferPeer === peerId) hideTransferProgress()
          lastKnownLeaveName.delete(peerId)
          appendSystemMessage(label + ' left')
          renderStatus()
        },
        onPresenceChange(peerId, next, prev, reason) {
          if (reason === 'leave') {
            // Peer left: preserve their last known display name on the upcoming departure notice if needed
            if (prev?.name) lastKnownLeaveName.set(peerId, sanitizeName(prev.name))
            return
          }
          lastKnownLeaveName.delete(peerId)
          if (!next) {
            canvas.updatePeerLabel(peerId)
            renderPeers()
            return
          }
          canvas.updatePeerLabel(peerId)
          if (joinNoticeTimers.has(peerId)) {
            clearTimeout(joinNoticeTimers.get(peerId))
            joinNoticeTimers.delete(peerId)
            joinNotices.set(peerId, appendSystemMessage(peerLabel(peerId) + ' joined'))
          } else {
            const notice = joinNotices.get(peerId)
            if (notice && notice.isConnected) notice.textContent = peerLabel(peerId) + ' joined'
          }
          renderPeers()
        },
        onCursorChange: (peerId, next) => canvas.handleRemoteCursor(peerId, next),
        onRipple: (peerId, bytes) => canvas.handleRemoteRipple(peerId, bytes),
        onDraw: (peerId, bytes) => canvas.handleRemoteDraw(peerId, bytes),
        onSnapshot: (peerId, bytes) => canvas.applyRemoteSnapshot(peerId, bytes),
        onFileProgress(peerId, progress) {
          const pct =
            progress.totalBytes > 0
              ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
              : 100
          incomingTransferPeer = peerId
          clearTimeout(incomingTransferTimer)
          incomingTransferTimer = setTimeout(hideTransferProgress, 10_000)
          showTransferProgress(
            'Receiving from ' +
              peerLabel(peerId) +
              '… ' +
              pct +
              '% (' +
              formatBytes(progress.totalBytes) +
              ')',
            pct
          )
        },
        onFile(peerId, bytes) {
          if (incomingTransferPeer === peerId || incomingTransferPeer === null) {
            hideTransferProgress()
          }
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
          markUnread()
        },
        onChat(peerId, payload) {
          appendMessage({
            author: peerLabel(peerId),
            color: peerColor(peerId),
            text: payload.text,
            mine: false
          })
          markUnread()
        },
        onDirect(peerId, payload) {
          appendMessage({
            author: peerLabel(peerId),
            meta: 'private',
            color: peerColor(peerId),
            text: payload.text,
            mine: false,
            direct: true
          })
          markUnread()
        }
      }
    )

    voice.attach(mesh.voice)
    const effectivePrivateTopic = Boolean(mesh.privateTopic)
    saveSession({
      room: name,
      pass,
      ...(effectivePrivateTopic ? { privateTopic: true } : {}),
      ...(publicTransport !== 'auto' ? { publicTransport } : {}),
      ...(useManual ? { mode: 'manual' } : {}),
      ...(relayUrl ? { relay: relayUrl } : {}),
      ...(wsUrl ? { wsUrl } : {}),
      ...(turnUrl ? { turnUrl, turnKey } : {})
    })

    const baseUrl = location.href.split('#')[0]
    inviteUrl =
      baseUrl +
      '#' +
      encodeInvite({
        room: name,
        pass,
        privateTopic: effectivePrivateTopic,
        publicTransport,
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
    const lockBadge = el('lockBadge')
    lockBadge.hidden = !pass
    if (pass) {
      if (effectivePrivateTopic) {
        lockBadge.textContent = 'E2E · Private'
        lockBadge.title = 'Signaling is E2E encrypted and room topic is cryptographically hidden'
      } else if (!useManual && canEncryptSignaling()) {
        lockBadge.textContent = 'E2E Encrypted'
        lockBadge.title = 'Signaling payloads are end-to-end encrypted with AES-256-GCM'
      } else {
        lockBadge.textContent = 'Protected'
        lockBadge.title = 'Room isolated with a shared password'
      }
    }
    el('turnBadge').hidden = !turnConfig
    el('contact').value = mesh.manual?.contact() ?? ''
    el('roomTitle').textContent = name
    const myIdEl = el('myId')
    if (mesh.userId) {
      myIdEl.textContent = 'Your peer ID: ' + mesh.id + ' · ✓ ID ' + mesh.userId.slice(0, 8)
      myIdEl.title = 'Verified WebCrypto P-256 userId: ' + mesh.userId
    } else {
      myIdEl.textContent = 'Your peer ID: ' + mesh.id
      myIdEl.removeAttribute('title')
    }
    el('manual').hidden = !mesh.manual
    el('setupCard').hidden = true
    el('session').hidden = false
    el('message').focus()
    canvas.resize()
    canvas.updateButtons()
    statsTimer = setInterval(() => void refreshPeerStats(), statsPollIntervalMs)
    renderStatus()
  } finally {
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
  if (!mesh) return
  el('turnBadge').hidden = true
  transportStates.clear()
  renderTransportBadge()
  clearInterval(statsTimer)
  statsTimer = undefined
  clearTimeout(statsInitialTimer)
  statsInitialTimer = undefined
  statsPolling = false
  voice.reset()
  mesh.leave()
  mesh = null
  directTarget = null
  inspectedPeer = null
  clearUnread()
  el('renameForm').hidden = true
  lastKnownLeaveName.clear()
  peerStats.clear()
  peerRpcInfo.clear()
  pingingPeers.clear()
  peerConnectMs.clear()
  for (const timer of joinNoticeTimers.values()) clearTimeout(timer)
  joinNoticeTimers.clear()
  joinNotices.clear()
  replies.clear()
  closeLightbox()
  for (const url of activeObjectUrls) URL.revokeObjectURL(url)
  activeObjectUrls.clear()
  hideTransferProgress()
  canvas.reset()
  renderPeerDetails()
  for (const id of ['messages', 'recipient', 'peerList']) el(id).replaceChildren()
  for (const id of ['outgoing', 'incoming', 'contact', 'message']) el(id).value = ''
  el('manualHint').textContent = ''
  el('error').textContent = ''
  el('setupCard').hidden = false
  el('session').hidden = true
  el('joinBtn').focus()
}

// ---------------------------------------------------------------------------
// 2. Messages, transfer progress, peers & stats rendering
// ---------------------------------------------------------------------------

function showTransferProgress(label, pct) {
  const clamped = Math.max(0, Math.min(100, pct))
  el('transferLabel').textContent = label
  el('transferFill').style.width = clamped + '%'
  el('transferBar').setAttribute('aria-valuenow', String(clamped))
  el('transferStatus').hidden = false
}

function hideTransferProgress() {
  clearTimeout(incomingTransferTimer)
  incomingTransferTimer = undefined
  incomingTransferPeer = null
  el('transferStatus').hidden = true
  el('transferLabel').textContent = ''
  el('transferFill').style.width = '0%'
  el('transferBar').setAttribute('aria-valuenow', '0')
}

function pruneMessages() {
  const list = el('messages')
  while (list.children.length > 50) {
    const old = list.lastChild
    if (!old) break
    const url = messageObjectUrls.get(old)
    if (url) {
      if (url === lightboxUrl) closeLightbox()
      URL.revokeObjectURL(url)
      activeObjectUrls.delete(url)
      messageObjectUrls.delete(old)
    }
    old.remove()
  }
}

function appendSystemMessage(text, isError = false) {
  const item = document.createElement('li')
  item.className = 'msg-system' + (isError ? ' msg-error' : '')
  item.textContent = text
  el('messages').prepend(item)
  pruneMessages()
  return item
}

function createMessageHead(author, meta, color) {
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
  return head
}

function appendMessage({ author, meta, color, text, mine, direct = false }) {
  const item = document.createElement('li')
  item.className = 'msg' + (mine ? ' mine' : '') + (direct ? ' direct' : '')
  const body = document.createElement('div')
  body.className = 'msg-text'
  body.textContent = text
  item.append(createMessageHead(author, meta, color), body)
  el('messages').prepend(item)
  pruneMessages()
}

function appendFileMessage({ author, meta, color, name, type, data, mine, direct = false }) {
  const item = document.createElement('li')
  item.className = 'msg' + (mine ? ' mine' : '') + (direct ? ' direct' : '')
  const wrap = document.createElement('div')
  wrap.className = 'msg-file'
  const safeType = safePreviewTypes.has(type) ? type : 'application/octet-stream'
  const blobUrl = URL.createObjectURL(new Blob([data], { type: safeType }))
  activeObjectUrls.add(blobUrl)
  messageObjectUrls.set(item, blobUrl)

  if (safePreviewTypes.has(safeType)) {
    const imgBtn = document.createElement('button')
    imgBtn.type = 'button'
    imgBtn.className = 'msg-img-btn'
    imgBtn.title = 'View full size'
    imgBtn.setAttribute('aria-label', 'View ' + name + ' full size')
    const img = document.createElement('img')
    img.className = 'msg-img'
    img.src = blobUrl
    img.alt = name
    imgBtn.append(img)
    imgBtn.onclick = () => openLightbox(blobUrl, name)
    wrap.append(imgBtn)
  }
  const link = document.createElement('a')
  link.className = 'msg-file-link'
  link.href = blobUrl
  link.download = name
  link.textContent = name
  wrap.append(link)

  item.append(createMessageHead(author, meta, color), wrap)
  el('messages').prepend(item)
  pruneMessages()
}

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

function renderTransportBadge() {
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

function renderStatus() {
  if (!mesh) return
  const count = mesh.peers.length
  const state = mesh.signalingState
  const dot = el('statusDot')
  dot.className = 'dot ' + (count > 0 ? 'connected' : state)

  if (count > 0) {
    el('status').textContent = `Connected peers: ${count}`
  } else if (mesh.manual) {
    el('status').textContent = 'Waiting for offline code exchange'
  } else if (state === 'online') {
    el('status').textContent = 'Connected peers: 0 · waiting for someone to join'
  } else if (state === 'offline') {
    el('status').textContent = 'Discovery offline · reconnecting...'
  } else {
    el('status').textContent = 'Connecting to discovery...'
  }

  renderTransportBadge()
  renderPeers()
  if (mesh.manual) renderRecipients()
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
  pill.classList.toggle('speaking', Boolean(peerId && voice.isSpeaking(peerId)))
}

function renderPeerDetails() {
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
  if (!mesh) return
  const selfPill = el('peerList').querySelector('.peer-pill.self')
  if (selfPill) selfPill.classList.toggle('speaking', voice.isSelfSpeaking())
  for (const pill of el('peerList').querySelectorAll('button[data-peer-id]')) {
    const id = pill.dataset.peerId
    if (id) applyPeerStats(pill, peerStats.get(id), id)
  }
}

function renderChatTargetSelect() {
  const select = el('chatTargetSelect')
  const bar = el('chatTargetBar')
  const peers = mesh ? mesh.peers : []
  if (directTarget && !peers.includes(directTarget)) directTarget = null
  const current = directTarget ?? ''
  select.replaceChildren(new Option('Everyone', ''))
  for (const peerId of peers) {
    select.add(new Option(peerLabel(peerId), peerId))
  }
  select.value = current
  bar.classList.toggle('private-mode', Boolean(directTarget))
}

async function refreshPeerStats() {
  const activeMesh = mesh
  if (!activeMesh || statsPolling || document.visibilityState !== 'visible') return
  const peerIds = activeMesh.peers
  if (peerIds.length === 0) return
  statsPolling = true
  try {
    const snapshots = await Promise.all(
      peerIds.map(async (id) => [id, await activeMesh.getStats(id)])
    )
    if (mesh !== activeMesh) return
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
    if (mesh === activeMesh) statsPolling = false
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

function renderPeers() {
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
  const selfSwatch = createToolSwatch(canvas.getToolState())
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
      el('renameInput').value = myName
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
  renderChatTargetSelect()
}

// ---------------------------------------------------------------------------
// 3. Manual exchange & clipboard helpers
// ---------------------------------------------------------------------------

function renderRecipients() {
  const select = el('recipient')
  const connected = new Set(mesh?.peers ?? [])
  for (const option of select.options) {
    const id = option.value
    option.textContent = id.slice(0, 8) + (connected.has(id) ? ' · connected' : ' · pending')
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
  const connected = new Set(mesh?.peers ?? [])
  if (!el('outgoing').value || connected.has(select.value)) select.value = peerId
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
// 4. File sharing (button + drag-and-drop) & DOM event handlers
// ---------------------------------------------------------------------------

async function sendSharedFile(file) {
  const activeMesh = mesh
  if (!file || !activeMesh) return
  if (file.size > maxFileBytes) {
    appendSystemMessage('File is too large (max ' + formatBytes(maxFileBytes) + ')', true)
    return
  }
  const cleanName = sanitizeFileName(file.name)
  const mime = file.type || 'application/octet-stream'
  let data
  let envelope
  const target = directTarget
  try {
    data = new Uint8Array(await file.arrayBuffer())
    envelope = encodeFileEnvelope({ name: cleanName, type: mime, direct: Boolean(target) }, data)
  } catch {
    appendSystemMessage('Could not read file "' + cleanName + '"', true)
    return
  }
  if (mesh !== activeMesh) return
  showTransferProgress('Sending ' + cleanName + '… 0%', 0)
  try {
    const results = await activeMesh.sendFile(envelope, {
      ...(target ? { to: target } : {}),
      onProgress(_peerId, sentBytes, totalBytes) {
        if (mesh !== activeMesh) return
        const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100
        showTransferProgress('Sending ' + cleanName + '… ' + pct + '%', pct)
      }
    })
    if (mesh !== activeMesh) return
    const sent = [...results.values()].filter((s) => s === 'sent').length
    const meta = target
      ? 'private to ' +
        peerLabel(target) +
        (sent ? ' · ' + formatBytes(data.byteLength) : ' (not delivered)')
      : results.size === 0
        ? 'no peers yet · ' + formatBytes(data.byteLength)
        : sent + '/' + results.size + ' sent · ' + formatBytes(data.byteLength)
    appendFileMessage({
      author: peerLabel(activeMesh.id),
      meta,
      name: cleanName,
      type: mime,
      data,
      mine: true,
      direct: Boolean(target)
    })
  } finally {
    if (mesh === activeMesh) hideTransferProgress()
  }
}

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
  syncPrivateTopicAvailability()
}

el('regenIdentity').onclick = () => {
  const btn = el('regenIdentity')
  btn.disabled = true
  void ensureIdentity(true)
    .catch(() => undefined)
    .finally(() => {
      btn.disabled = false
    })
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
  el('error').textContent = ''
  try {
    mesh?.manual?.accept(el('incoming').value)
    el('incoming').value = ''
  } catch (error) {
    el('error').textContent = error.message
  }
}

el('chat').onsubmit = (event) => {
  event.preventDefault()
  const text = el('message').value.trim()
  if (!text || !mesh) return
  const results = directTarget ? mesh.sendDirect(text, directTarget) : mesh.sendChat(text)
  const accepted = [...results.values()].filter((status) => status === 'accepted').length
  const meta = directTarget
    ? 'private to ' + peerLabel(directTarget) + (accepted ? '' : ' (not delivered)')
    : results.size === 0
      ? 'no peers yet'
      : accepted + '/' + results.size + ' accepted'
  appendMessage({
    author: peerLabel(mesh.id),
    meta,
    text,
    mine: true,
    direct: Boolean(directTarget)
  })
  el('message').value = ''
}

el('attachFile').onclick = () => {
  if (mesh) el('fileInput').click()
}

el('fileInput').onchange = () => {
  const input = el('fileInput')
  const file = input.files?.[0]
  input.value = ''
  if (file) void sendSharedFile(file)
}

const chatPanel = el('chatPanel')
chatPanel.addEventListener('dragover', (event) => {
  if (!mesh || !event.dataTransfer?.types?.includes('Files')) return
  event.preventDefault()
  chatPanel.classList.add('drag-over')
})
chatPanel.addEventListener('dragleave', (event) => {
  if (!chatPanel.contains(event.relatedTarget)) chatPanel.classList.remove('drag-over')
})
chatPanel.addEventListener('drop', (event) => {
  event.preventDefault()
  chatPanel.classList.remove('drag-over')
  const file = event.dataTransfer?.files?.[0]
  if (file && mesh) void sendSharedFile(file)
})

el('themeToggle').onclick = () => {
  const nextDark = document.documentElement.dataset.theme !== 'dark'
  applyTheme(nextDark)
  try {
    localStorage.setItem('meshpost-theme', nextDark ? 'dark' : 'light')
  } catch {
    // Ignore storage restrictions on opaque origins.
  }
}

el('chatTargetSelect').onchange = () => {
  directTarget = el('chatTargetSelect').value || null
  el('chatTargetBar').classList.toggle('private-mode', Boolean(directTarget))
  el('message').focus()
}

el('pingPeerBtn').onclick = async () => {
  const activeMesh = mesh
  const target = inspectedPeer
  if (!activeMesh || !target || pingingPeers.has(target) || !activeMesh.peers.includes(target))
    return
  pingingPeers.add(target)
  renderPeerDetails()
  const t0 = performance.now()
  const clientSendNow = Date.now()
  try {
    const res = await activeMesh.pingPeer(target, { timeoutMs: 4_000 })
    if (mesh !== activeMesh || !activeMesh.peers.includes(target)) return
    const rttMs = Math.max(0, Math.round(performance.now() - t0))
    const midpoint = clientSendNow + rttMs / 2
    const clockOffsetMs = Math.round(res.serverNow - midpoint)
    peerRpcInfo.set(target, { rttMs, clockOffsetMs })
  } catch (error) {
    if (mesh !== activeMesh || !activeMesh.peers.includes(target)) return
    const code = error && typeof error.code === 'string' ? error.code : 'failed'
    peerRpcInfo.set(target, { error: code })
  } finally {
    pingingPeers.delete(target)
    if (mesh === activeMesh) renderPeerDetails()
  }
}

el('mutePeerBtn').onclick = () => {
  if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) return
  const nextMuted = !voice.isPeerMuted(inspectedPeer)
  voice.setPeerMuted(inspectedPeer, nextMuted)
  renderPeerDetails()
  updateSpeakingIndicators()
}

el('peerVolume').oninput = () => {
  if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) return
  const pct = Math.max(0, Math.min(100, Number(el('peerVolume').value) || 0))
  el('peerVolumeValue').textContent = Math.round(pct) + '%'
  voice.setPeerVolume(inspectedPeer, pct / 100)
}

el('messagePeerBtn').onclick = () => {
  if (!mesh || !inspectedPeer || !mesh.peers.includes(inspectedPeer)) return
  directTarget = inspectedPeer
  renderChatTargetSelect()
  el('message').focus()
}

el('renameForm').onsubmit = (event) => {
  event.preventDefault()
  if (!mesh) return
  myName = sanitizeName(el('renameInput').value)
  el('displayName').value = myName
  saveName(myName)
  syncMyPresence()
  canvas.updatePeerLabel(mesh.id)
  el('renameForm').hidden = true
  renderPeers()
}

el('renameCancel').onclick = () => {
  el('renameForm').hidden = true
}

el('renameInput').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') el('renameForm').hidden = true
})

chatPanel.addEventListener('paste', (event) => {
  if (!mesh) return
  const items = event.clipboardData?.items
  if (!items) return
  for (const item of items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const raw = item.getAsFile()
      if (!raw) continue
      event.preventDefault()
      const ext = (item.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png'
      const file = raw.name ? raw : new File([raw], `pasted-image.${ext}`, { type: raw.type })
      void sendSharedFile(file)
      return
    }
  }
})

function openLightbox(blobUrl, name) {
  const dialog = el('lightbox')
  lightboxUrl = blobUrl
  el('lightboxImg').src = blobUrl
  el('lightboxImg').alt = name
  el('lightboxCaption').textContent = name
  const dl = el('lightboxDownload')
  dl.href = blobUrl
  dl.download = name
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal()
  } else {
    dialog.setAttribute('open', '')
  }
}

function closeLightbox() {
  const dialog = el('lightbox')
  lightboxUrl = null
  if (dialog.open) {
    if (typeof dialog.close === 'function') dialog.close()
    else dialog.removeAttribute('open')
  }
  el('lightboxImg').removeAttribute('src')
  el('lightboxImg').alt = ''
  el('lightboxCaption').textContent = ''
  el('lightboxDownload').removeAttribute('href')
}

el('lightboxClose').onclick = closeLightbox
el('lightbox').addEventListener('close', () => {
  lightboxUrl = null
  el('lightboxImg').removeAttribute('src')
  el('lightboxImg').alt = ''
  el('lightboxCaption').textContent = ''
  el('lightboxDownload').removeAttribute('href')
})
el('lightbox').addEventListener('click', (event) => {
  if (event.target === el('lightbox')) closeLightbox()
})

el('leave').onclick = () => {
  clearSession()
  leaveRoom()
}
addEventListener('hashchange', () => location.reload())
addEventListener('pagehide', (event) => {
  if (event.persisted) leaveRoom()
})
addEventListener('pageshow', (event) => {
  if (event.persisted && !mesh && !joining) {
    const saved = loadSession()
    if (saved) void tryAutoRejoin(saved)
  }
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    clearUnread()
    if (mesh) void refreshPeerStats()
  }
})

initTheme()
renderIdentityPreview()
void ensureIdentity().catch(() => undefined)
initSetupForm()
