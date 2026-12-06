// Thin UI coordinator for the Meshpost playground.
// All @dimchansky/meshpost library calls live in ./mesh.js (and ./relay.js).

import { createPlaygroundCanvas } from './canvas.js'
import { createChatController } from './chat.js'
import { sanitizeName } from './codec.js'
import { connectMesh, createIdentityStore, fetchTurnCredentials, maxFileBytes } from './mesh.js'
import { createPeersController, summarizeTransports } from './peers.js'
import {
  canEncryptSignaling,
  clearSession,
  encodeInvite,
  loadSavedMicDevice,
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
const peerPaletteLight = [
  '#1d4ed8',
  '#6d28d9',
  '#be185d',
  '#b45309',
  '#0e7490',
  '#4338ca',
  '#15803d'
]
const peerPaletteDark = [
  '#7cc0ff',
  '#c4b5fd',
  '#f9a8d4',
  '#fdba74',
  '#5eead4',
  '#a5b4fc',
  '#86efac'
]
const baseTitle = document.title || 'Meshpost playground'

let mesh = null
let myName = ''
let unreadCount = 0
let joining = false
let connectAbort = null
let roomJoinedAt = 0
let inspectorOpen = false

const identityStore = createIdentityStore({ key: 'meshpost-identity' })
const transportStates = new Map()

function renderTransportBadge() {
  const badge = el('transportBadge')
  const summary = !mesh || mesh.manual ? null : summarizeTransports(transportStates)
  if (!summary) {
    badge.hidden = true
    badge.textContent = ''
    badge.removeAttribute('title')
    badge.classList.remove('degraded')
    return
  }
  badge.textContent = summary.text
  badge.title = summary.title
  badge.classList.toggle('degraded', summary.degraded)
  badge.hidden = false
}

function recordTransport(ev) {
  transportStates.set(ev.transport + (ev.url ? ':' + ev.url : ''), ev)
  renderTransportBadge()
}

function clearTransports() {
  transportStates.clear()
  renderTransportBadge()
}

function peerColor(peerId) {
  const key = (mesh && (peerId === mesh.id ? mesh.userId : mesh.peerUserId(peerId))) || peerId
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  const palette =
    document.documentElement.dataset.theme === 'dark' ? peerPaletteDark : peerPaletteLight
  return palette[hash % palette.length]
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

let activeRoomTitle = ''

function pageTitleBase() {
  return activeRoomTitle ? `${activeRoomTitle} · ${baseTitle}` : baseTitle
}

function markUnread() {
  if (document.visibilityState === 'visible') return
  unreadCount++
  document.title = `(${unreadCount}) ${pageTitleBase()}`
}

function clearUnread() {
  unreadCount = 0
  document.title = pageTitleBase()
}

function withoutTransitions(fn) {
  const style = document.createElement('style')
  style.textContent = '*,*::before,*::after{transition:none!important}'
  document.head.append(style)
  try {
    fn()
    void document.body?.offsetHeight
  } finally {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => style.remove())
    })
  }
}

function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  const themeMeta = document.querySelector('meta[name="theme-color"]')
  if (themeMeta) themeMeta.setAttribute('content', dark ? '#0e1416' : '#0f6b64')
  const btn = el('themeToggle')
  el('iconMoon').toggleAttribute('hidden', dark)
  el('iconSun').toggleAttribute('hidden', !dark)
  btn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme')
  btn.title = dark ? 'Switch to light theme' : 'Switch to dark theme'
  chat?.refreshThemeColors()
  canvas?.refreshThemeColors()
}

const chat = createChatController({
  el,
  getMesh: () => mesh,
  peerLabel,
  peerColor,
  markUnread,
  maxFileBytes
})

const isLightboxOpen = () => Boolean(el('lightbox')?.open)

const voice = createVoiceController({
  voiceBtn: el('voiceToggle'),
  stopMicBtn: el('stopMic'),
  micSelect: el('micSelect'),
  audioUnlockBtn: el('audioUnlock'),
  isShortcutBlocked: isLightboxOpen,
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
  colorMenuBtn: el('colorMenuBtn'),
  activeColorDotEl: el('activeColorDot'),
  colorPopoverEl: el('colorPopover'),
  colorPickerEl: el('colorPicker'),
  eraserBtn: el('eraserToggle'),
  widthPickerEl: el('widthPicker'),
  undoBtn: el('undoStroke'),
  redoBtn: el('redoStroke'),
  canvasMoreBtn: el('canvasMoreBtn'),
  canvasMoreMenuEl: el('canvasMoreMenu'),
  savePngBtn: el('savePng'),
  expandBtn: el('expandCanvas'),
  clearMineBtn: el('clearMine'),
  clearAllBtn: el('clearAll'),
  cancelClearAllBtn: el('cancelClearAll'),
  canvasStatusEl: el('canvasStatus'),
  getSelfId: () => mesh?.id ?? null,
  getPeerIds: () => mesh?.peers ?? [],
  getMaxDrawPayloadBytes: () => mesh?.maxDrawPayloadBytes ?? 16_300,
  getRoomName: () => el('roomTitle').textContent || 'meshpost',
  isShortcutBlocked: isLightboxOpen,
  peerLabel,
  peerColor,
  onMoveCursor: (pos) => mesh?.cursors.set(pos),
  onSendRipple: (point) => mesh?.sendRipple(point),
  onToolChange: (toolState) => {
    syncMyPresence()
    if (mesh) peers.updateSelfToolSwatch(toolState)
  },
  onSendDraw: (op) => mesh?.sendDraw(op),
  onStatusMessage: chat.appendSystemMessage
})

const peers = createPeersController({
  el,
  getMesh: () => mesh,
  getMyName: () => myName,
  getToolState: () => canvas.getToolState(),
  peerLabel,
  onRename: (nextName) => {
    myName = nextName
    el('displayName').value = nextName
    saveName(nextName)
    syncMyPresence()
    peers.renderPeers()
  },
  onSelectDirectTarget: chat.setDirectTarget
})

const setup = createSetupController({
  el,
  query,
  identityStore,
  getMesh: () => mesh,
  shouldConfirmLeave: () =>
    Boolean(mesh && (mesh.peers.length > 0 || canvas.hasStrokes() || chat.hasMessages())),
  onConnectRoom: connectRoom,
  onLeave: leaveRoom
})

function renderMyId() {
  const myIdEl = el('myId')
  if (!mesh) {
    myIdEl.textContent = ''
    myIdEl.removeAttribute('title')
    return
  }
  const shortUid = mesh.userId ? mesh.userId.slice(0, 8) : ''
  if (inspectorOpen) {
    myIdEl.textContent = mesh.userId
      ? 'Session ' + mesh.id + ' · Verified ID: ' + mesh.userId + ' · ✓ ID ' + shortUid
      : 'Session ' + mesh.id
  } else {
    myIdEl.textContent = shortUid ? '✓ ID ' + shortUid : 'Session ' + mesh.id.slice(0, 8)
  }
  myIdEl.title = mesh.userId
    ? `Verified device ID: ${mesh.userId} · Session: ${mesh.id}`
    : `Session ID: ${mesh.id}`
}

function setInspectorOpen(open) {
  inspectorOpen = Boolean(open)
  el('session').classList.toggle('inspector-open', inspectorOpen)
  const btn = el('inspectorToggle')
  if (btn) btn.setAttribute('aria-pressed', String(inspectorOpen))
  renderMyId()
}

function renderStatus() {
  if (!mesh) return
  const count = mesh.peers.length
  const state = mesh.signalingState
  const dotState = count > 0 ? 'connected' : state === 'offline' ? 'offline' : 'waiting'
  el('statusDot').className = 'dot ' + dotState

  if (count > 0) {
    el('status').textContent = `Connected peers: ${count}`
  } else if (mesh.manual) {
    el('status').textContent = 'Waiting for offline code exchange'
  } else if (state === 'online') {
    el('status').textContent = 'Waiting for others to join'
  } else if (state === 'offline') {
    el('status').textContent = 'Discovery offline · reconnecting…'
  } else {
    el('status').textContent = 'Connecting to discovery…'
  }

  renderTransportBadge()
  peers.renderPeers()
  if (mesh.manual) setup.renderRecipients()
}

function handleRoomError(err, hasTurn) {
  if (err.code === 'room-full') {
    chat.appendSystemMessage(
      'Room is full (max peers reached). Wait for someone to leave or join a different room.',
      true
    )
  } else if (err.code === 'decrypt-failed') {
    chat.appendSystemMessage(
      'Could not decrypt signaling messages — check the room password and rejoin.',
      true
    )
  } else if (err.code === 'clock-skew') {
    chat.appendSystemMessage(
      'Signaling rejected due to clock skew (>60s) — sync system time on both devices and rejoin.',
      true
    )
  } else if (err.code === 'ice-failed') {
    const who = err.peerId ? peerLabel(err.peerId) : 'a peer'
    chat.appendSystemMessage(
      hasTurn
        ? 'Could not connect to ' + who + '. Check your network or TURN settings and try again.'
        : 'Direct connection to ' + who + ' failed — try configuring TURN in Advanced settings.',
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

async function connectRoom(nameOverride) {
  if (joining || mesh) return
  joining = true
  const joinBtn = el('joinBtn')
  const prevLabel = joinBtn.textContent
  joinBtn.setAttribute('aria-disabled', 'true')
  joinBtn.textContent = 'Joining…'

  const controller = new AbortController()
  connectAbort = controller
  let nextMesh = null

  try {
    const { config, displayName, rememberTurn } = setup.readJoinRequest(nameOverride)
    const useManual = config.mode === 'manual'
    myName = displayName
    saveName(myName)

    let turnConfig
    if (config.turnUrl) {
      try {
        turnConfig = await fetchTurnCredentials(config.turnUrl, {
          ...(config.turnKey ? { accessKey: config.turnKey } : {}),
          signal: controller.signal
        })
      } catch (error) {
        if (controller.signal.aborted) return
        throw error
      }
      if (controller.signal.aborted) return
    }

    if (rememberTurn) {
      saveTurnSettings(config.turnUrl, config.turnKey)
    }

    const identity = await setup.ensureIdentity().catch(() => undefined)
    if (controller.signal.aborted) return

    clearTransports()
    roomJoinedAt = performance.now()
    nextMesh = connectMesh(
      {
        roomName: config.room,
        password: config.pass,
        privateTopic: config.privateTopic,
        publicTransport: config.publicTransport,
        useManual,
        relayUrl: config.relay,
        wsUrl: config.wsUrl,
        turnConfig,
        identity,
        micDeviceId: loadSavedMicDevice(),
        initialPresence: { name: myName, ...canvas.getToolState() }
      },
      {
        onManualOutgoing: setup.handleManualOutgoing,
        onSignalingChange: renderStatus,
        onTransportChange: recordTransport,
        onError: (err) => handleRoomError(err, Boolean(turnConfig)),
        onPeerJoin(peerId) {
          canvas.markPeerJoin(peerId)
          if (mesh?.manual) {
            setup.clearManualHint()
            setup.onManualPeerConnected()
          }
          const elapsedMs = Math.max(0, Math.round(performance.now() - roomJoinedAt))
          if (!mesh?.manual && elapsedMs < 30_000) peers.recordPeerConnect(peerId, elapsedMs)
          const snapshot = canvas.getMySnapshot()
          if (snapshot) void mesh?.sendSnapshot(snapshot, peerId)
          chat.announcePeerJoin(peerId)
          chat.renderTargetSelect()
          renderStatus()
          peers.scheduleInitialStats()
        },
        onPeerLeave(peerId) {
          const label = peerLabel(peerId)
          canvas.removePeer(peerId)
          peers.onPeerLeave(peerId)
          chat.onPeerLeave(peerId, label)
          chat.appendSystemMessage(label + ' left')
          renderStatus()
        },
        onPresenceChange(peerId, next, _prev, reason) {
          if (reason === 'leave') return
          canvas.updatePeerLabel(peerId)
          if (next) chat.refreshPeerJoin(peerId)
          chat.renderTargetSelect()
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
            peerId,
            text: payload.text,
            mine: false
          })
          markUnread()
        },
        onDirect(peerId, payload) {
          chat.appendMessage({
            author: peerLabel(peerId),
            meta: 'Private',
            color: peerColor(peerId),
            peerId,
            text: payload.text,
            mine: false,
            direct: true
          })
          markUnread()
        }
      }
    )

    mesh = nextMesh
    voice.attach(mesh.voice)
    const activeConfig = { ...config, privateTopic: Boolean(mesh.privateTopic) }
    saveSession(activeConfig)

    const nextInviteUrl = location.href.split('#')[0] + '#' + encodeInvite(activeConfig)
    setup.setInviteUrl(nextInviteUrl)
    try {
      history.replaceState(null, '', location.pathname + location.search)
    } catch {
      // Ignore history restrictions on opaque origins.
    }

    const inviteGroup = el('inviteGroup')
    if (inviteGroup) inviteGroup.hidden = useManual
    const inviteEl = el('invite')
    inviteEl.href = nextInviteUrl
    inviteEl.hidden = useManual
    inviteEl.title = activeConfig.turnKey
      ? activeConfig.pass
        ? 'Invite link (includes room password and TURN access key)'
        : 'Invite link (includes TURN access key)'
      : 'Invite link for this room'
    el('copyInvite').hidden = useManual
    el('copyInvite').title = inviteEl.title
    el('shareInvite').hidden = useManual || typeof navigator.share !== 'function'
    const lockBadge = el('lockBadge')
    lockBadge.hidden = !activeConfig.pass
    if (activeConfig.pass) {
      if (activeConfig.privateTopic) {
        lockBadge.textContent = 'E2E · Private'
        lockBadge.title = 'Signaling is E2E encrypted and room topic is cryptographically hidden'
      } else if (!useManual && canEncryptSignaling()) {
        lockBadge.textContent = 'E2E encrypted'
        lockBadge.title = 'Signaling payloads are end-to-end encrypted with AES-256-GCM'
      } else {
        lockBadge.textContent = 'Protected'
        lockBadge.title = 'Room isolated with a shared password'
      }
    }
    el('turnBadge').hidden = !turnConfig
    setup.bindManual(mesh.manual)
    activeRoomTitle = activeConfig.room
    document.title = pageTitleBase()
    el('roomTitle').textContent = activeConfig.room
    renderMyId()
    el('setupCard').hidden = true
    el('session').hidden = false
    el('roomTitle').focus({ preventScroll: true })
    canvas.resize()
    canvas.updateButtons()
    chat.renderTargetSelect()
    peers.startStatsPolling()
    renderStatus()
  } catch (error) {
    if (nextMesh) {
      voice.reset()
      nextMesh.leave()
      if (mesh === nextMesh) mesh = null
      clearTransports()
      el('turnBadge').hidden = true
      setup.resetSessionUi()
      el('setupCard').hidden = false
      el('session').hidden = true
    }
    throw error
  } finally {
    if (connectAbort === controller) connectAbort = null
    joining = false
    joinBtn.removeAttribute('aria-disabled')
    joinBtn.textContent = prevLabel
  }
}

function setShortcutsOpen(open) {
  const pop = el('shortcutsPopover')
  const btn = el('shortcutsBtn')
  if (!pop || !btn) return
  pop.classList.remove('popover-flip', 'popover-sheet')
  pop.hidden = !open
  btn.setAttribute('aria-expanded', String(open))
  if (open) {
    const rect = pop.getBoundingClientRect()
    if (rect.left < 8 || rect.right > window.innerWidth - 8) {
      pop.classList.add('popover-flip')
      const flipped = pop.getBoundingClientRect()
      if (flipped.left < 8 || flipped.right > window.innerWidth - 8) {
        pop.classList.remove('popover-flip')
        pop.classList.add('popover-sheet')
      }
    }
  }
}

function leaveRoom() {
  setShortcutsOpen(false)
  if (connectAbort) {
    connectAbort.abort()
    connectAbort = null
  }
  if (!mesh) return
  el('turnBadge').hidden = true
  voice.reset()
  mesh.leave()
  mesh = null
  activeRoomTitle = ''
  clearUnread()
  clearTransports()
  peers.reset()
  chat.reset()
  setup.resetSessionUi()
  canvas.reset()
  el('setupCard').hidden = false
  el('session').hidden = true
  el('joinBtn').focus()
}

el('inspectorToggle').onclick = () => {
  setInspectorOpen(!inspectorOpen)
}

el('shortcutsBtn')?.addEventListener('click', () => {
  const pop = el('shortcutsPopover')
  if (pop) setShortcutsOpen(pop.hidden)
})

const shortcutsAnchor = el('shortcutsBtn')?.closest('.popover-anchor')
if (shortcutsAnchor) {
  shortcutsAnchor.addEventListener('focusout', (event) => {
    const next = event.relatedTarget
    if (next instanceof Node && shortcutsAnchor.contains(next)) return
    setShortcutsOpen(false)
  })
}

document.addEventListener('pointerdown', (event) => {
  const pop = el('shortcutsPopover')
  const btn = el('shortcutsBtn')
  if (!pop || pop.hidden || !(event.target instanceof Node)) return
  if (!pop.contains(event.target) && !btn?.contains(event.target)) setShortcutsOpen(false)
})

window.addEventListener('keydown', (e) => {
  const pop = el('shortcutsPopover')
  if (e.code === 'Escape' && pop && !pop.hidden) {
    setShortcutsOpen(false)
    el('shortcutsBtn')?.focus()
  }
})

el('themeToggle').onclick = () => {
  const nextDark = document.documentElement.dataset.theme !== 'dark'
  withoutTransitions(() => applyTheme(nextDark))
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
