import { createChannel, joinRoom, manualSignaling, mqttSignaling } from '../../dist/index.js'
import { autoSignaling } from './relay.js'

// ---------------------------------------------------------------------------
// 1. State and DOM helpers
// ---------------------------------------------------------------------------

const el = (id) => document.getElementById(id)
const query = new URLSearchParams(location.hash.slice(1))
const encoder = new TextEncoder()
const decoder = new TextDecoder()

// Active Meshpost session state.
let room
let pointerChannel
let chatChannel
let manual

// UI and pointer animation state.
let frame
let pendingPoint
let sequence = 0
const replies = new Map()
const pointers = new Map()
const lastSequence = new Map()

el('name').value = query.get('room') || 'room-' + crypto.randomUUID().slice(0, 8)

function isManualMode() {
  return query.get('mode') === 'manual'
}

// ---------------------------------------------------------------------------
// 2. Binary encoding for pointer coordinates (8 bytes: uint32 seq, uint16 x, uint16 y)
// ---------------------------------------------------------------------------

function encodePointer(seq, x, y) {
  const packet = new Uint8Array(8)
  const view = new DataView(packet.buffer)
  view.setUint32(0, seq)
  view.setUint16(4, Math.round(x * 65535))
  view.setUint16(6, Math.round(y * 65535))
  return packet
}

function decodePointer(bytes) {
  if (bytes.length !== 8) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    seq: view.getUint32(0),
    x: view.getUint16(4) / 65535,
    y: view.getUint16(6) / 65535
  }
}

// Unreliable packets can arrive out of order. Keep only newer uint32 sequence numbers.
function isStaleSequence(seq, last) {
  if (last === undefined) return false
  return seq === last || (seq - last) >>> 0 >= 0x80000000
}

// ---------------------------------------------------------------------------
// 3. Meshpost room setup
// ---------------------------------------------------------------------------

function createSignaling(useManual, relayUrl) {
  if (useManual) {
    manual = manualSignaling(handleManualOutgoing)
    return manual.signaling
  }
  manual = undefined
  if (relayUrl) {
    return mqttSignaling({ urls: [relayUrl] })
  }
  if (location.protocol === 'file:') {
    return mqttSignaling()
  }
  return autoSignaling()
}

function connectRoom(name) {
  const useManual = isManualMode()
  const relayUrl = query.get('relay')
  const pass = query.get('pass')

  const signaling = createSignaling(useManual, relayUrl)

  room = joinRoom(name, {
    appId: 'meshpost-playground',
    ...(pass ? { password: pass } : {}),
    signaling,
    handshakeTimeoutMs: useManual ? 180_000 : 35_000
  })

  // Subscribe to membership and discovery state changes.
  room.onSignalingChange(renderStatus)
  room.onPeerJoin(() => {
    if (manual) el('manualHint').textContent = ''
    renderStatus()
  })
  room.onPeerLeave((peerId) => {
    pointers.get(peerId)?.remove()
    pointers.delete(peerId)
    lastSequence.delete(peerId)
    renderStatus()
  })

  // Create two named logical channels over the room's underlying links.
  pointerChannel = createChannel(room, 'pointer', { delivery: 'unreliable' })
  chatChannel = createChannel(room, 'chat', { delivery: 'reliable' })

  pointerChannel.onPacket((peerId, bytes) => {
    const point = decodePointer(bytes)
    if (!point || isStaleSequence(point.seq, lastSequence.get(peerId))) return
    lastSequence.set(peerId, point.seq)
    drawPointer(peerId, point.x, point.y)
  })

  chatChannel.onPacket((peerId, bytes) => {
    logMessage(peerId.slice(0, 8) + ': ' + decoder.decode(bytes))
  })

  // Keep room parameters in the URL hash so the invite link matches this session.
  const params = new URLSearchParams({ room: name })
  if (useManual) params.set('mode', 'manual')
  if (relayUrl) params.set('relay', relayUrl)
  if (pass) params.set('pass', pass)
  location.hash = params

  el('invite').href = location.href
  el('invite').target = '_blank'
  el('invite').rel = 'noopener'
  el('invite').hidden = useManual
  el('contact').value = manual?.contact() ?? ''
  el('roomTitle').textContent = name
  el('myId').textContent = 'Your session: ' + room.id
  el('manual').hidden = !manual
  el('setup').hidden = true
  el('session').hidden = false
  renderStatus()
}

function leaveRoom() {
  if (!room) return
  cancelAnimationFrame(frame)
  frame = undefined
  room.leave()
  room = undefined
  pointerChannel = undefined
  chatChannel = undefined
  manual = undefined
  replies.clear()
  pointers.clear()
  lastSequence.clear()
  for (const id of ['field', 'messages', 'recipient']) el(id).replaceChildren()
  for (const id of ['outgoing', 'incoming', 'contact']) el(id).value = ''
  el('manualHint').textContent = ''
  el('error').textContent = ''
  el('setup').hidden = false
  el('session').hidden = true
}

// ---------------------------------------------------------------------------
// 4. UI rendering and manual-exchange helpers
// ---------------------------------------------------------------------------

function logMessage(text) {
  const item = document.createElement('li')
  item.textContent = text
  el('messages').prepend(item)
  if (el('messages').children.length > 50) el('messages').lastChild.remove()
}

function renderStatus() {
  el('status').textContent =
    'Discovery: ' + room.signalingState + ' · Connected peers: ' + room.peers.length
  if (manual) renderRecipients()
}

function drawPointer(id, x, y) {
  let dot = pointers.get(id)
  if (!dot) {
    dot = document.createElement('span')
    dot.className = 'pointer' + (id === room.id ? ' local' : '')
    dot.textContent = id === room.id ? 'You' : id.slice(0, 8)
    pointers.set(id, dot)
    el('field').append(dot)
  }
  dot.style.left = x * 100 + '%'
  dot.style.top = y * 100 + '%'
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

async function copyField(fieldId, buttonId) {
  const text = el(fieldId).value
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    const button = el(buttonId)
    button.textContent = 'Copied'
    setTimeout(() => {
      button.textContent = 'Copy'
    }, 1500)
  } catch {
    el(fieldId).select()
  }
}

// ---------------------------------------------------------------------------
// 5. DOM event handlers
// ---------------------------------------------------------------------------

el('recipient').onchange = syncOutgoingField
el('copyContact').onclick = () => copyField('contact', 'copyContact')
el('copyOutgoing').onclick = () => copyField('outgoing', 'copyOutgoing')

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

el('field').onpointermove = (event) => {
  if (!room) return
  const rect = el('field').getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const clamp = (n) => Math.max(0, Math.min(1, n))
  pendingPoint = [
    clamp((event.clientX - rect.left) / rect.width),
    clamp((event.clientY - rect.top) / rect.height)
  ]
  frame ??= requestAnimationFrame(() => {
    frame = undefined
    const [x, y] = pendingPoint
    drawPointer(room.id, x, y)
    pointerChannel.send(encodePointer(++sequence, x, y))
  })
}

el('chat').onsubmit = (event) => {
  event.preventDefault()
  const text = el('message').value.trim()
  if (!text) return
  // send() returns a ReadonlyMap<peerId, SendResult> immediately.
  const results = chatChannel.send(encoder.encode(text))
  const accepted = [...results.values()].filter((status) => status === 'accepted').length
  logMessage('You (' + accepted + '/' + results.size + ' accepted): ' + text)
  el('message').value = ''
}

el('leave').onclick = leaveRoom
addEventListener('pagehide', leaveRoom)
