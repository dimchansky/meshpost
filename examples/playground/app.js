// Thin UI coordinator for the Meshpost playground.
// All @dimchansky/meshpost library calls live in ./mesh.js (and ./relay.js).

import { createPlaygroundCanvas } from './canvas.js'
import { createChatController } from './chat.js'
import { sanitizeName } from './codec.js'
import { connectMesh, createIdentityStore, fetchTurnCredentials, maxFileBytes } from './mesh.js'
import { createPeersController } from './peers.js'
import {
  canEncryptSignaling,
  canUseIdentity,
  clearSession,
  encodeInvite,
  loadSession,
  safeLocal,
  saveName,
  saveSession,
  saveTurnSettings
} from './session.js'
import { createSetupController } from './setup.js'
import { createVoiceController } from './voice.js'

const el = (id) => document.getElementById(id)
const query = new URLSearchParams(location.hash.slice(1))
const peerPalette = ['#2563eb', '#7c3aed', '#be185d', '#c2410c', '#0e7490', '#4338ca', '#15803d']
const baseTitle = document.title || 'Meshpost playground'

let mesh = null
let myName = ''
let unreadCount = 0
let joining = false
let connectAbort = null
let roomJoinedAt = 0

const identityStore = createIdentityStore({ key: 'meshpost-identity' })
const joinNotices = new Map()
const joinNoticeTimers = new Map()

function peerColor(peerId) {
  const key = (mesh && (peerId === mesh.id ? mesh.userId : mesh.peerUserId(peerId))) || peerId
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  return peerPalette[hash % peerPalette.length]
}

function peerLabel(peerId) {
  if (mesh && peerId === mesh.id) return myName ? myName + ' (You)' : 'You'
  const name = sanitizeName(mesh?.presence.get(peerId)?.name ?? '')
  return name ? name + ' (' + peerId.slice(0, 4) + ')' : peerId.slice(0, 8)
}

function syncMyPresence() {
  if (!mesh) return
  mesh.presence.set({ name: myName, ...canvas.getToolState() })
}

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

const chat = createChatController({
  el,
  getMesh: () => mesh,
  peerLabel,
  peerColor,
  markUnread,
  maxFileBytes
})

const voice = createVoiceController({
  voiceBtn: el('voiceToggle'),
  stopMicBtn: el('stopMic'),
  micSelect: el('micSelect'),
  audioUnlockBtn: el('audioUnlock'),
  getMesh: () => mesh,
  onStatusMessage: chat.appendSystemMessage,
  onChange: () => {
    if (mesh) {
      peers.updateSpeakingIndicators()
      peers.renderPeerDetails()
    }
  }
})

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
  getPeerIds: () => mesh?.peers ?? [],
  getMaxDrawPayloadBytes: () => mesh?.maxDrawPayloadBytes ?? 16_300,
  getRoomName: () => el('roomTitle').textContent || 'meshpost',
  isShortcutBlocked: () => Boolean(el('lightbox')?.open),
  peerLabel,
  peerColor,
  onMoveCursor: (pos) => mesh?.cursors.set(pos),
  onSendRipple: (point) => mesh?.sendRipple(point),
  onToolChange: () => {
    syncMyPresence()
    if (mesh) peers.renderPeers()
  },
  onSendDraw: (op) => mesh?.sendDraw(op)
})

const peers = createPeersController({
  el,
  getMesh: () => mesh,
  getMyName: () => myName,
  setMyName: (name) => {
    myName = name
  },
  getToolState: () => canvas.getToolState(),
  syncMyPresence,
  updateSelfCanvasLabel: (id) => canvas.updatePeerLabel(id),
  peerLabel,
  voice,
  onRenderChatTargets: chat.renderTargetSelect,
  onSelectDirectTarget: chat.setDirectTarget
})

const setup = createSetupController({
  el,
  query,
  identityStore,
  getMesh: () => mesh,
  onConnectRoom: connectRoom,
  onLeave: leaveRoom
})

function renderStatus() {
  if (!mesh) return
  const count = mesh.peers.length
  const state = mesh.signalingState
  el('statusDot').className = 'dot ' + (count > 0 ? 'connected' : state)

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

  peers.renderTransportBadge()
  peers.renderPeers()
  if (mesh.manual) setup.renderRecipients()
}

function handleRoomError(err, hasTurn) {
  if (err.code === 'room-full') {
    chat.appendSystemMessage('Room is full (max peers reached)', true)
  } else if (err.code === 'decrypt-failed') {
    chat.appendSystemMessage('Could not decrypt signaling messages — check the room password', true)
  } else if (err.code === 'clock-skew') {
    chat.appendSystemMessage(
      'Signaling rejected due to clock skew (>60s) — check system time on both devices',
      true
    )
  } else if (err.code === 'ice-failed') {
    const who = err.peerId ? peerLabel(err.peerId) : 'a peer'
    chat.appendSystemMessage(
      hasTurn
        ? 'Connection to ' + who + ' failed'
        : 'Direct connection to ' + who + ' failed — try configuring TURN in Advanced settings',
      true
    )
  } else if (
    err.code === 'signaling-error' ||
    err.code === 'media-error' ||
    err.code === 'auth-failed'
  ) {
    chat.appendSystemMessage(err.message, true)
  }
}

async function tryAutoRejoin(saved) {
  setup.applySavedSessionToForm(saved)
  try {
    await connectRoom(saved.room)
  } catch (error) {
    clearSession()
    el('error').textContent = error.message
  }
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
    const useManual = setup.getMode()
    const relayUrl = setup.getRelay()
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

    const identity = canUseIdentity()
      ? await setup.ensureIdentity().catch(() => undefined)
      : undefined
    if (controller.signal.aborted) return

    peers.clearTransports()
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
        onManualOutgoing: setup.handleManualOutgoing,
        onSignalingChange: renderStatus,
        onTransportChange: peers.recordTransport,
        onError: (err) => handleRoomError(err, Boolean(turnConfig)),
        onPeerJoin(peerId) {
          canvas.markPeerJoin(peerId)
          if (mesh?.manual) el('manualHint').textContent = ''
          const elapsedMs = Math.max(0, Math.round(performance.now() - roomJoinedAt))
          if (!mesh?.manual && elapsedMs < 30_000) peers.recordPeerConnect(peerId, elapsedMs)
          const snapshot = canvas.getMySnapshot()
          if (snapshot) void mesh?.sendSnapshot(snapshot, peerId)
          clearTimeout(joinNoticeTimers.get(peerId))
          joinNoticeTimers.set(
            peerId,
            setTimeout(() => {
              joinNoticeTimers.delete(peerId)
              if (mesh && mesh.peers.includes(peerId) && !joinNotices.has(peerId)) {
                joinNotices.set(peerId, chat.appendSystemMessage(peerLabel(peerId) + ' joined'))
              }
            }, 150)
          )
          renderStatus()
          peers.scheduleInitialStats()
        },
        onPeerLeave(peerId) {
          const label = peerLabel(peerId)
          clearTimeout(joinNoticeTimers.get(peerId))
          joinNoticeTimers.delete(peerId)
          joinNotices.delete(peerId)
          canvas.removePeer(peerId)
          peers.onPeerLeave(peerId)
          chat.onPeerLeave(peerId)
          chat.appendSystemMessage(label + ' left')
          renderStatus()
        },
        onPresenceChange(peerId, next, _prev, reason) {
          if (reason === 'leave') return
          canvas.updatePeerLabel(peerId)
          if (next) {
            if (joinNoticeTimers.has(peerId)) {
              clearTimeout(joinNoticeTimers.get(peerId))
              joinNoticeTimers.delete(peerId)
              joinNotices.set(peerId, chat.appendSystemMessage(peerLabel(peerId) + ' joined'))
            } else {
              const notice = joinNotices.get(peerId)
              if (notice && notice.isConnected) notice.textContent = peerLabel(peerId) + ' joined'
            }
          }
          peers.renderPeers()
        },
        onCursorChange: (peerId, next) => canvas.handleRemoteCursor(peerId, next),
        onRipple: (peerId, point) => canvas.handleRemoteRipple(peerId, point),
        onDraw: (peerId, op) => canvas.handleRemoteDraw(peerId, op),
        onSnapshot: (peerId, bytes) => canvas.applyRemoteSnapshot(peerId, bytes),
        onFileProgress: chat.handleFileProgress,
        onFile: chat.handleIncomingFile,
        onChat(peerId, payload) {
          chat.appendMessage({
            author: peerLabel(peerId),
            color: peerColor(peerId),
            text: payload.text,
            mine: false
          })
          markUnread()
        },
        onDirect(peerId, payload) {
          chat.appendMessage({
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

    const nextInviteUrl =
      location.href.split('#')[0] +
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
    setup.setInviteUrl(nextInviteUrl)
    try {
      history.replaceState(null, '', location.pathname + location.search)
    } catch {
      // Ignore history restrictions on opaque origins.
    }

    el('invite').href = nextInviteUrl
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
    peers.startStatsPolling()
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
  voice.reset()
  mesh.leave()
  mesh = null
  clearUnread()
  for (const timer of joinNoticeTimers.values()) clearTimeout(timer)
  joinNoticeTimers.clear()
  joinNotices.clear()
  peers.reset()
  chat.reset()
  setup.resetSessionUi()
  canvas.reset()
  el('setupCard').hidden = false
  el('session').hidden = true
  el('joinBtn').focus()
}

el('themeToggle').onclick = () => {
  const nextDark = document.documentElement.dataset.theme !== 'dark'
  applyTheme(nextDark)
  safeLocal.set('meshpost-theme', nextDark ? 'dark' : 'light')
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
    if (mesh) void peers.refreshPeerStats()
  }
})

const savedTheme = safeLocal.get('meshpost-theme')
const prefersDark =
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-color-scheme: dark)').matches
applyTheme(savedTheme ? savedTheme === 'dark' : prefersDark)
setup.renderIdentityPreview()
void setup.ensureIdentity().catch(() => undefined)
setup.initForm(tryAutoRejoin)
