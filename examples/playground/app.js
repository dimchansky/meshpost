import { joinRoom, manualSignaling, tabSignaling } from '../../dist/index.js'

const el = (id) => document.getElementById(id)
const query = new URLSearchParams(location.hash.slice(1))
el('name').value = query.get('room') || 'room-' + crypto.randomUUID().slice(0, 8)
el('mode').value =
  query.get('mode') === 'manual' || (!query.has('mode') && location.protocol === 'file:')
    ? 'manual'
    : 'tabs'
el('mode').onchange = () => {
  el('localOption').hidden = el('mode').value !== 'manual'
}
el('mode').onchange()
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
function renderStatus() {
  el('status').textContent =
    'Discovery: ' + room.signalingState + ' · Connected peers: ' + room.peers.length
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
function outgoing(id, text) {
  if (!replies.has(id)) el('recipient').add(new Option(id.slice(0, 8), id))
  replies.set(id, text)
  el('outgoing').value = replies.get(el('recipient').value) ?? ''
}
el('recipient').onchange = () => {
  el('outgoing').value = replies.get(el('recipient').value) ?? ''
}
el('setup').onsubmit = (event) => {
  event.preventDefault()
  el('error').textContent = ''
  try {
    const name = el('name').value,
      mode = el('mode').value
    const iceServers = JSON.parse(el('ice').value)
    if (!Array.isArray(iceServers)) throw Error('Expected an array of ICE servers')
    // Validate browser-specific ICE options before entering the room.
    new RTCPeerConnection({ iceServers }).close()
    manual =
      mode === 'manual'
        ? manualSignaling(outgoing, { sameDevice: el('sameDevice').checked })
        : undefined
    room = joinRoom(name, {
      signaling: manual?.signaling ?? tabSignaling(),
      rtcConfig: { iceServers },
      handshakeTimeoutMs: manual ? 180_000 : 35_000
    })
    room.onSignalingChange(renderStatus)
    room.onPeerJoin(renderStatus)
    room.onPeerLeave((id) => {
      pointers.get(id)?.remove()
      pointers.delete(id)
      lastSequence.delete(id)
      renderStatus()
    })
    room.onPacket(receive)
    location.hash = new URLSearchParams({ room: name, mode })
    el('invite').href = location.href
    el('invite').target = '_blank'
    el('invite').rel = 'noopener'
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
    manual.accept(el('incoming').value.trim())
    el('incoming').value = ''
    el('error').textContent = ''
  } catch (error) {
    el('error').textContent = error.message
  }
}
el('field').onpointermove = (event) => {
  if (!room) return
  const rect = el('field').getBoundingClientRect()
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
  el('error').textContent = ''
  el('setup').hidden = false
  el('session').hidden = true
}
el('leave').onclick = leave
addEventListener('pagehide', leave)
