// Collaborative 2D drawing canvas + live remote cursor & click-ripple overlays.

import {
  decodePointer,
  decodeSegments,
  drawOp,
  encodePointer,
  encodeSegments,
  isStaleSequence
} from './codec.js'

const minPointerSendIntervalMs = 20
const maxSegmentsPerPeer = 10_000
const minDrawStepPx = 2.5

export function createPlaygroundCanvas({
  fieldEl,
  canvasEl,
  clearMineBtn,
  clearAllBtn,
  getSelfId,
  peerLabel,
  peerColor,
  onSendPointer,
  onSendDraw
}) {
  const peerSegments = new Map()
  const pointers = new Map()
  const pointerCoords = new Map()
  const lastSequence = new Map()

  let frame
  let pendingPoint
  let lastSentAt = 0
  let sequence = 0
  let drawing = false
  let activePointerId = null
  let lastDrawPoint = null
  let drawFrame
  let pendingSegments = []

  const strokeColor = (peerId) => (peerId === getSelfId() ? '#0f6b64' : peerColor(peerId))

  function positionPointer(dot, x, y) {
    const px = Math.round(x * fieldEl.clientWidth * 10) / 10
    const py = Math.round(y * fieldEl.clientHeight * 10) / 10
    dot.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, -50%)`
  }

  function drawPointer(id, x, y) {
    let dot = pointers.get(id)
    if (!dot) {
      dot = document.createElement('span')
      dot.className = 'pointer' + (id === getSelfId() ? ' local' : '')
      if (id !== getSelfId()) dot.style.background = peerColor(id)
      dot.textContent = peerLabel(id)
      pointers.set(id, dot)
      fieldEl.append(dot)
    }
    pointerCoords.set(id, [x, y])
    positionPointer(dot, x, y)
  }

  function drawRipple(x, y, color) {
    const ring = document.createElement('span')
    ring.className = 'ripple'
    ring.style.left = x * 100 + '%'
    ring.style.top = y * 100 + '%'
    ring.style.borderColor = color
    fieldEl.append(ring)
    setTimeout(() => ring.remove(), 600)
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

  function redraw() {
    const w = canvasEl.clientWidth
    const h = canvasEl.clientHeight
    if (!w || !h) return
    const ctx = canvasEl.getContext('2d')
    if (!ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    for (const [peerId, list] of peerSegments) {
      const color = strokeColor(peerId)
      for (const seg of list) drawSegment(ctx, w, h, color, seg)
    }
  }

  function resize() {
    const w = canvasEl.clientWidth
    const h = canvasEl.clientHeight
    if (!w || !h) return false
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const targetW = Math.round(w * dpr)
    const targetH = Math.round(h * dpr)
    if (canvasEl.width === targetW && canvasEl.height === targetH) return false
    canvasEl.width = targetW
    canvasEl.height = targetH
    const ctx = canvasEl.getContext('2d')
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    redraw()
    return true
  }

  function updateButtons() {
    const selfId = getSelfId()
    const hasMine = Boolean(selfId && peerSegments.get(selfId)?.length)
    let hasAny = false
    for (const list of peerSegments.values()) {
      if (list.length > 0) {
        hasAny = true
        break
      }
    }
    clearMineBtn.disabled = !hasMine
    clearAllBtn.disabled = !hasAny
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
    const resized = resize()
    if (evicted) {
      if (!resized) redraw()
    } else if (!resized) {
      const w = canvasEl.clientWidth
      const h = canvasEl.clientHeight
      const ctx = canvasEl.getContext('2d')
      if (w && h && ctx) {
        const color = strokeColor(peerId)
        for (const seg of segments) drawSegment(ctx, w, h, color, seg)
      }
    }
    updateButtons()
  }

  function flushPendingSegments() {
    if (drawFrame) {
      cancelAnimationFrame(drawFrame)
      drawFrame = undefined
    }
    if (!getSelfId() || pendingSegments.length === 0) {
      pendingSegments = []
      return
    }
    const batch =
      pendingSegments.length > maxSegmentsPerPeer
        ? pendingSegments.slice(-maxSegmentsPerPeer)
        : pendingSegments
    pendingSegments = []
    onSendDraw(encodeSegments(drawOp.segments, batch))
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

  function getFieldPoint(event) {
    const rect = fieldEl.getBoundingClientRect()
    if (!rect.width || !rect.height) return null
    const clamp = (n) => Math.max(0, Math.min(1, n))
    return [
      clamp((event.clientX - rect.left) / rect.width),
      clamp((event.clientY - rect.top) / rect.height)
    ]
  }

  // Wire DOM interactions once.
  clearMineBtn.onclick = () => {
    const selfId = getSelfId()
    if (!selfId) return
    discardPendingSegments()
    drawing = false
    activePointerId = null
    lastDrawPoint = null
    if (!peerSegments.delete(selfId)) return
    redraw()
    updateButtons()
    onSendDraw(new Uint8Array([drawOp.clearMine]))
  }

  clearAllBtn.onclick = () => {
    if (!getSelfId()) return
    discardPendingSegments()
    drawing = false
    activePointerId = null
    lastDrawPoint = null
    if (peerSegments.size === 0) return
    peerSegments.clear()
    redraw()
    updateButtons()
    onSendDraw(new Uint8Array([drawOp.clearAll]))
  }

  fieldEl.onpointermove = (event) => {
    const selfId = getSelfId()
    if (!selfId || !event.isPrimary) return
    if (drawing && event.pointerType === 'mouse' && (event.buttons & 1) === 0) stopDrawing()
    const point = getFieldPoint(event)
    if (!point) return
    if (drawing && event.pointerId === activePointerId && lastDrawPoint) {
      const dx = (point[0] - lastDrawPoint[0]) * fieldEl.clientWidth
      const dy = (point[1] - lastDrawPoint[1]) * fieldEl.clientHeight
      if (Math.hypot(dx, dy) >= minDrawStepPx) {
        const seg = [lastDrawPoint[0], lastDrawPoint[1], point[0], point[1]]
        lastDrawPoint = point
        appendPeerSegments(selfId, [seg])
        pendingSegments.push(seg)
        drawFrame ??= requestAnimationFrame(flushPendingSegments)
      }
    }
    pendingPoint = point
    frame ??= requestAnimationFrame(() => {
      frame = undefined
      const currentSelf = getSelfId()
      if (!currentSelf) return
      const [x, y] = pendingPoint
      drawPointer(currentSelf, x, y)
      const now = performance.now()
      if (now - lastSentAt >= minPointerSendIntervalMs) {
        lastSentAt = now
        onSendPointer(encodePointer(++sequence, x, y, false))
      }
    })
  }

  fieldEl.onpointerdown = (event) => {
    const selfId = getSelfId()
    if (!selfId || !event.isPrimary) return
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
    drawPointer(selfId, x, y)
    drawRipple(x, y, 'var(--accent)')
    onSendPointer(encodePointer(++sequence, x, y, true))
  }

  const endFieldPointer = (event) => {
    if (event.pointerId === activePointerId) stopDrawing()
  }
  fieldEl.onpointerup = endFieldPointer
  fieldEl.onpointercancel = endFieldPointer
  fieldEl.onlostpointercapture = endFieldPointer
  addEventListener('pointerup', endFieldPointer)
  addEventListener('pointercancel', endFieldPointer)
  addEventListener('blur', stopDrawing)

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      resize()
      for (const [id, [x, y]] of pointerCoords) {
        const dot = pointers.get(id)
        if (dot) positionPointer(dot, x, y)
      }
    }).observe(fieldEl)
  }

  return {
    resize,
    updateButtons,
    getMySnapshot() {
      const selfId = getSelfId()
      const mine = selfId ? peerSegments.get(selfId) : undefined
      return mine && mine.length > 0 ? encodeSegments(drawOp.snapshot, mine) : null
    },
    updatePeerLabel(peerId) {
      const dot = pointers.get(peerId)
      if (dot) dot.textContent = peerLabel(peerId)
    },
    handleRemotePointer(peerId, bytes) {
      const point = decodePointer(bytes)
      if (!point || isStaleSequence(point.seq, lastSequence.get(peerId))) return
      lastSequence.set(peerId, point.seq)
      drawPointer(peerId, point.x, point.y)
      if (point.click) drawRipple(point.x, point.y, peerColor(peerId))
    },
    handleRemoteDraw(peerId, bytes) {
      if (bytes.length === 0) return
      const op = bytes[0]
      if (op === drawOp.segments && bytes.length >= 9 && (bytes.length - 1) % 8 === 0) {
        appendPeerSegments(peerId, decodeSegments(bytes))
      } else if (op === drawOp.snapshot && (bytes.length - 1) % 8 === 0) {
        this.applyRemoteSnapshot(peerId, bytes)
      } else if (op === drawOp.clearMine && bytes.length === 1) {
        peerSegments.delete(peerId)
        redraw()
        updateButtons()
      } else if (op === drawOp.clearAll && bytes.length === 1) {
        peerSegments.clear()
        redraw()
        updateButtons()
      }
    },
    applyRemoteSnapshot(peerId, bytes) {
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
      redraw()
      updateButtons()
    },
    removePeer(peerId) {
      pointers.get(peerId)?.remove()
      pointers.delete(peerId)
      pointerCoords.delete(peerId)
      lastSequence.delete(peerId)
    },
    reset() {
      cancelAnimationFrame(frame)
      frame = undefined
      discardPendingSegments()
      drawing = false
      activePointerId = null
      lastDrawPoint = null
      peerSegments.clear()
      pointers.clear()
      pointerCoords.clear()
      lastSequence.clear()
      fieldEl.replaceChildren(canvasEl)
      redraw()
      updateButtons()
    }
  }
}
