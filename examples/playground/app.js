import { joinRoom, manualSignaling, mqttSignaling } from '../../dist/index.js'
import { autoSignaling } from './relay.js'

const el = (id) => document.getElementById(id)
const query = new URLSearchParams(location.hash.slice(1))
el('name').value = query.get('room') || 'room-' + crypto.randomUUID().slice(0, 8)
const isManualMode = () => query.get('mode') === 'manual'
const customRelay = () => query.get('relay')

let room,
  manual,
  frame,
  pendingPoint,
  sequence = 0
const replies = new Map(),
  pointers = new Map(),
  lastSequence = new Map()
const encoder = new TextEncoder(),
  decoder = new TextDecoder()

function log(text) {
  const item = document.createElement('li')
  item.textContent = text
  el('messages').prepend(item)
  if (el('messages').children.length > 50) el('messages').lastChild.remove()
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
function renderStatus() {
  el('status').textContent =
    'Discovery: ' + room.signalingState + ' · Connected peers: ' + room.peers.length
  if (manual) renderRecipients()
}
function draw(id, x, y) {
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
function receive(id, bytes, delivery) {
  if (delivery === 'reliable' && bytes[0] === 2) {
    log(id.slice(0, 8) + ': ' + decoder.decode(bytes.subarray(1)))
  } else if (delivery === 'unreliable' && bytes[0] === 1 && bytes.length === 9) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const seq = view.getUint32(1),
      last = lastSequence.get(id)
    if (last !== undefined && (seq - last) >>> 0 >= 0x80000000) return
    if (last === seq) return
    lastSequence.set(id, seq)
    draw(id, view.getUint16(5) / 65535, view.getUint16(7) / 65535)
  }
}
function syncOutgoingField() {
  const next = replies.get(el('recipient').value) ?? ''
  if (el('outgoing').value !== next) el('outgoing').value = next
}
function outgoing(id, text) {
  const select = el('recipient')
  if (!replies.has(id)) {
    select.add(new Option(id.slice(0, 8) + ' · pending', id))
    if (!select.value) select.value = id
  }
  replies.set(id, text)
  const connected = new Set(room?.peers ?? [])
  if (!el('outgoing').value || connected.has(select.value)) {
    select.value = id
  }
  syncOutgoingField()
  el('manualHint').textContent = 'Reply ready for ' + id.slice(0, 8)
}
el('recipient').onchange = syncOutgoingField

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
el('copyContact').onclick = () => copyField('contact', 'copyContact')
el('copyOutgoing').onclick = () => copyField('outgoing', 'copyOutgoing')

el('setup').onsubmit = (event) => {
  event.preventDefault()
  el('error').textContent = ''
  try {
    const name = el('name').value
    const useManual = isManualMode()
    const relayUrl = customRelay()
    const pass = query.get('pass')
    manual = useManual ? manualSignaling(outgoing) : undefined
    const signaling = manual
      ? manual.signaling
      : relayUrl
        ? mqttSignaling({ urls: [relayUrl] })
        : location.protocol === 'file:'
          ? mqttSignaling()
          : autoSignaling()
    room = joinRoom(name, {
      appId: 'meshpost-playground',
      ...(pass ? { password: pass } : {}),
      signaling,
      handshakeTimeoutMs: manual ? 180_000 : 35_000
    })
    room.onSignalingChange(renderStatus)
    room.onPeerJoin(() => {
      if (manual) el('manualHint').textContent = ''
      renderStatus()
    })
    room.onPeerLeave((id) => {
      pointers.get(id)?.remove()
      pointers.delete(id)
      lastSequence.delete(id)
      renderStatus()
    })
    room.onPacket(receive)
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
  } catch (error) {
    el('error').textContent = error.message
  }
}
el('exchange').onsubmit = (event) => {
  event.preventDefault()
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
    draw(room.id, x, y)
    const packet = new Uint8Array(9)
    const view = new DataView(packet.buffer)
    packet[0] = 1
    view.setUint32(1, ++sequence)
    view.setUint16(5, Math.round(x * 65535))
    view.setUint16(7, Math.round(y * 65535))
    room.send(packet)
  })
}
el('chat').onsubmit = (event) => {
  event.preventDefault()
  const text = el('message').value.trim()
  if (!text) return
  const body = encoder.encode(text)
  const packet = new Uint8Array(body.length + 1)
  packet[0] = 2
  packet.set(body, 1)
  const result = room.send(packet, { delivery: 'reliable' })
  const accepted = [...result.values()].filter((status) => status === 'accepted').length
  log('You (' + accepted + '/' + result.size + ' accepted): ' + text)
  el('message').value = ''
}
function leave() {
  if (!room) return
  cancelAnimationFrame(frame)
  frame = undefined
  room.leave()
  room = manual = undefined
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
el('leave').onclick = leave
addEventListener('pagehide', leave)
