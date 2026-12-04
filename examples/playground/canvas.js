// Collaborative 2D drawing canvas with stroke-based Undo/Redo, brush colors &
// widths, click-to-dot, HiDPI PNG export, expand toggle, and live remote cursors.

import {
  brushColors,
  brushWidths,
  decodePointer,
  decodeStrokeChunk,
  decodeStrokeSnapshot,
  decodeUndoStroke,
  drawOp,
  encodePointer,
  encodeStrokeChunk,
  encodeStrokeSnapshot,
  encodeUndoStroke,
  isStaleSequence,
  sanitizeFileName
} from './codec.js'

const minPointerSendIntervalMs = 20
const maxSegmentsPerPeer = 10_000
const maxStrokesPerPeer = 500
const maxRedoStrokes = 100
const maxChunkSegments = 1500
const minDrawStepPx = 2.5

function isEditableTarget(target) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      Boolean(target.closest('input, textarea, select, [contenteditable]')))
  )
}

export function createPlaygroundCanvas({
  fieldEl,
  canvasEl,
  workspaceEl,
  colorPickerEl,
  widthPickerEl,
  undoBtn,
  redoBtn,
  savePngBtn,
  expandBtn,
  clearMineBtn,
  clearAllBtn,
  getSelfId,
  getRoomName,
  peerLabel,
  peerColor,
  onSendPointer,
  onSendDraw
}) {
  const peerStrokes = new Map() // peerId -> Array<{ id, colorIdx, widthIdx, segments }>
  const localRedoStack = []
  const pointers = new Map()
  const pointerCoords = new Map()
  const lastSequence = new Map()

  let frame
  let pendingPoint
  let lastSentAt = 0
  let sequence = 0
  let nextStrokeId = 1
  let selectedColorIdx = 0
  let selectedWidthIdx = 1
  let drawing = false
  let activePointerId = null
  let activeStrokeId = 0
  let strokeStartPoint = null
  let strokeHasSegments = false
  let lastDrawPoint = null
  let drawFrame
  let pendingSegments = []
  let clearAllConfirmTimer
  let clearAllArmed = false
  let expanded = false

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

  function drawSegment(ctx, w, h, color, width, [x1, y1, x2, y2]) {
    const px1 = x1 * w
    const py1 = y1 * h
    const px2 = x2 * w
    const py2 = y2 * h
    if (px1 === px2 && py1 === py2) {
      ctx.fillStyle = color
      ctx.beginPath()
      ctx.arc(px1, py1, width / 2, 0, Math.PI * 2)
      ctx.fill()
      return
    }
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(px1, py1)
    ctx.lineTo(px2, py2)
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
    for (const strokes of peerStrokes.values()) {
      for (const stroke of strokes) {
        const color = brushColors[stroke.colorIdx] ?? brushColors[0]
        const width = brushWidths[stroke.widthIdx] ?? brushWidths[1]
        for (const seg of stroke.segments) drawSegment(ctx, w, h, color, width, seg)
      }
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

  function disarmClearAll() {
    clearTimeout(clearAllConfirmTimer)
    clearAllConfirmTimer = undefined
    if (clearAllArmed) {
      clearAllArmed = false
      clearAllBtn.textContent = 'Clear all'
      clearAllBtn.classList.remove('confirming')
    }
  }

  function updateButtons() {
    const selfId = getSelfId()
    const myStrokes = selfId ? peerStrokes.get(selfId) : undefined
    const hasMine = Boolean(myStrokes && myStrokes.length > 0)
    let hasAny = false
    for (const strokes of peerStrokes.values()) {
      if (strokes.length > 0) {
        hasAny = true
        break
      }
    }
    undoBtn.disabled = !hasMine
    redoBtn.disabled = localRedoStack.length === 0
    savePngBtn.disabled = !hasAny
    clearMineBtn.disabled = !hasMine
    clearAllBtn.disabled = !hasAny
    if (!hasAny) disarmClearAll()
  }

  function enforcePeerCaps(strokes) {
    let evicted = false
    if (strokes.length > maxStrokesPerPeer) {
      strokes.splice(0, strokes.length - maxStrokesPerPeer)
      evicted = true
    }
    let totalSegments = 0
    for (const s of strokes) totalSegments += s.segments.length
    while (totalSegments > maxSegmentsPerPeer && strokes.length > 0) {
      const oldest = strokes[0]
      const excess = totalSegments - maxSegmentsPerPeer
      if (oldest.segments.length <= excess) {
        totalSegments -= oldest.segments.length
        strokes.shift()
      } else {
        oldest.segments.splice(0, excess)
        totalSegments -= excess
      }
      evicted = true
    }
    return evicted
  }

  function appendStrokeChunk(peerId, strokeId, colorIdx, widthIdx, segments) {
    if (segments.length === 0) return
    let strokes = peerStrokes.get(peerId)
    if (!strokes) {
      strokes = []
      peerStrokes.set(peerId, strokes)
    }
    let target = null
    for (let i = strokes.length - 1; i >= 0; i--) {
      if (strokes[i].id === strokeId) {
        target = strokes[i]
        break
      }
    }
    if (!target) {
      target = { id: strokeId, colorIdx, widthIdx, segments: [] }
      strokes.push(target)
    }
    target.segments.push(...segments)
    const evicted = enforcePeerCaps(strokes)
    const resized = resize()
    if (evicted) {
      if (!resized) redraw()
    } else if (!resized) {
      const w = canvasEl.clientWidth
      const h = canvasEl.clientHeight
      const ctx = canvasEl.getContext('2d')
      if (w && h && ctx) {
        const color = brushColors[target.colorIdx] ?? brushColors[0]
        const width = brushWidths[target.widthIdx] ?? brushWidths[1]
        for (const seg of segments) drawSegment(ctx, w, h, color, width, seg)
      }
    }
    updateButtons()
  }

  function sendStrokeChunks(strokeId, colorIdx, widthIdx, segments) {
    for (let i = 0; i < segments.length; i += maxChunkSegments) {
      const slice = segments.slice(i, i + maxChunkSegments)
      onSendDraw(encodeStrokeChunk(strokeId, colorIdx, widthIdx, slice))
    }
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
    sendStrokeChunks(activeStrokeId, selectedColorIdx, selectedWidthIdx, batch)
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
    const selfId = getSelfId()
    if (selfId && !strokeHasSegments && strokeStartPoint) {
      const [x, y] = strokeStartPoint
      const dotSeg = [x, y, x, y]
      strokeHasSegments = true
      localRedoStack.length = 0
      appendStrokeChunk(selfId, activeStrokeId, selectedColorIdx, selectedWidthIdx, [dotSeg])
      pendingSegments.push(dotSeg)
    }
    drawing = false
    activePointerId = null
    lastDrawPoint = null
    strokeStartPoint = null
    flushPendingSegments()
  }

  function undo() {
    const selfId = getSelfId()
    if (!selfId) return
    stopDrawing()
    const strokes = peerStrokes.get(selfId)
    if (!strokes || strokes.length === 0) return
    const popped = strokes.pop()
    if (strokes.length === 0) peerStrokes.delete(selfId)
    localRedoStack.push(popped)
    if (localRedoStack.length > maxRedoStrokes) localRedoStack.shift()
    redraw()
    updateButtons()
    onSendDraw(encodeUndoStroke(popped.id))
  }

  function redo() {
    const selfId = getSelfId()
    if (!selfId || localRedoStack.length === 0) return
    stopDrawing()
    const restored = localRedoStack.pop()
    appendStrokeChunk(selfId, restored.id, restored.colorIdx, restored.widthIdx, restored.segments)
    sendStrokeChunks(restored.id, restored.colorIdx, restored.widthIdx, restored.segments)
  }

  function savePng() {
    if (!canvasEl.width || !canvasEl.height) return
    const out = document.createElement('canvas')
    out.width = canvasEl.width
    out.height = canvasEl.height
    const ctx = out.getContext('2d')
    if (!ctx) return
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(canvasEl, 0, 0)
    const link = document.createElement('a')
    const base = sanitizeFileName(getRoomName?.() || 'meshpost')
    link.download = base + '-canvas.png'
    link.href = out.toDataURL('image/png')
    link.click()
  }

  const colorButtons = []
  const widthButtons = []

  function syncBrushControls() {
    colorButtons.forEach((btn, idx) => {
      const active = idx === selectedColorIdx
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
    })
    widthButtons.forEach((btn, idx) => {
      const active = idx === selectedWidthIdx
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
    })
  }

  function initBrushControls() {
    const colorNames = ['Teal', 'Blue', 'Red', 'Amber', 'Violet', 'Charcoal']
    colorPickerEl.replaceChildren()
    brushColors.forEach((hex, idx) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'color-swatch'
      btn.style.background = hex
      btn.setAttribute('aria-label', 'Brush color ' + (colorNames[idx] ?? idx + 1))
      btn.title = colorNames[idx] ?? hex
      btn.onclick = () => {
        selectedColorIdx = idx
        syncBrushControls()
      }
      colorButtons.push(btn)
      colorPickerEl.append(btn)
    })

    const widthLabels = ['S', 'M', 'L']
    const widthNames = ['Small brush', 'Medium brush', 'Large brush']
    widthPickerEl.replaceChildren()
    brushWidths.forEach((px, idx) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'width-btn'
      btn.textContent = widthLabels[idx] ?? String(px)
      btn.setAttribute('aria-label', widthNames[idx] ?? px + 'px brush')
      btn.title = (widthNames[idx] ?? 'Brush') + ' (' + px + 'px)'
      btn.onclick = () => {
        selectedWidthIdx = idx
        syncBrushControls()
      }
      widthButtons.push(btn)
      widthPickerEl.append(btn)
    })
    syncBrushControls()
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

  initBrushControls()

  // Wire DOM interactions once.
  undoBtn.onclick = undo
  redoBtn.onclick = redo
  savePngBtn.onclick = savePng

  expandBtn.onclick = () => {
    expanded = !expanded
    workspaceEl.classList.toggle('canvas-expanded', expanded)
    expandBtn.textContent = expanded ? 'Collapse' : 'Expand'
    expandBtn.setAttribute('aria-pressed', String(expanded))
    resize()
    for (const [id, [x, y]] of pointerCoords) {
      const dot = pointers.get(id)
      if (dot) positionPointer(dot, x, y)
    }
  }

  clearMineBtn.onclick = () => {
    const selfId = getSelfId()
    if (!selfId) return
    discardPendingSegments()
    drawing = false
    activePointerId = null
    lastDrawPoint = null
    strokeStartPoint = null
    localRedoStack.length = 0
    if (!peerStrokes.delete(selfId)) return
    redraw()
    updateButtons()
    onSendDraw(new Uint8Array([drawOp.clearMine]))
  }

  clearAllBtn.onclick = () => {
    if (!getSelfId() || peerStrokes.size === 0) return
    if (!clearAllArmed) {
      clearAllArmed = true
      clearAllBtn.textContent = 'Confirm clear?'
      clearAllBtn.classList.add('confirming')
      clearTimeout(clearAllConfirmTimer)
      clearAllConfirmTimer = setTimeout(disarmClearAll, 3000)
      return
    }
    disarmClearAll()
    discardPendingSegments()
    drawing = false
    activePointerId = null
    lastDrawPoint = null
    strokeStartPoint = null
    localRedoStack.length = 0
    peerStrokes.clear()
    redraw()
    updateButtons()
    onSendDraw(new Uint8Array([drawOp.clearAll]))
  }

  window.addEventListener('keydown', (e) => {
    if (!getSelfId()) return
    if (e.isComposing || e.altKey) return
    if (isEditableTarget(e.target)) return
    const mod = e.ctrlKey || e.metaKey
    if (!mod) return
    if (e.code === 'KeyZ' && !e.shiftKey) {
      e.preventDefault()
      undo()
    } else if (
      (e.code === 'KeyZ' && e.shiftKey) ||
      (e.code === 'KeyY' && e.ctrlKey && !e.metaKey)
    ) {
      e.preventDefault()
      redo()
    }
  })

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
        strokeHasSegments = true
        localRedoStack.length = 0
        appendStrokeChunk(selfId, activeStrokeId, selectedColorIdx, selectedWidthIdx, [seg])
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
    activeStrokeId = nextStrokeId++ >>> 0
    strokeStartPoint = point
    strokeHasSegments = false
    lastDrawPoint = point
    drawPointer(selfId, x, y)
    drawRipple(x, y, brushColors[selectedColorIdx] ?? 'var(--accent)')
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
      const mine = selfId ? peerStrokes.get(selfId) : undefined
      return mine && mine.length > 0 ? encodeStrokeSnapshot(mine) : null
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
      if (op === drawOp.strokeChunk) {
        const chunk = decodeStrokeChunk(bytes)
        if (chunk) {
          appendStrokeChunk(peerId, chunk.id, chunk.colorIdx, chunk.widthIdx, chunk.segments)
        }
      } else if (op === drawOp.undoStroke) {
        const strokeId = decodeUndoStroke(bytes)
        if (strokeId === null) return
        const strokes = peerStrokes.get(peerId)
        if (!strokes) return
        const idx = strokes.findIndex((s) => s.id === strokeId)
        if (idx === -1) return
        strokes.splice(idx, 1)
        if (strokes.length === 0) peerStrokes.delete(peerId)
        redraw()
        updateButtons()
      } else if (op === drawOp.snapshot) {
        this.applyRemoteSnapshot(peerId, bytes)
      } else if (op === drawOp.clearMine && bytes.length === 1) {
        peerStrokes.delete(peerId)
        redraw()
        updateButtons()
      } else if (op === drawOp.clearAll && bytes.length === 1) {
        peerStrokes.clear()
        localRedoStack.length = 0
        redraw()
        updateButtons()
      }
    },
    applyRemoteSnapshot(peerId, bytes) {
      const incoming = decodeStrokeSnapshot(bytes)
      if (!incoming) return
      if (incoming.length === 0) {
        peerStrokes.delete(peerId)
      } else {
        enforcePeerCaps(incoming)
        peerStrokes.set(peerId, incoming)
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
      disarmClearAll()
      cancelAnimationFrame(frame)
      frame = undefined
      discardPendingSegments()
      drawing = false
      activePointerId = null
      lastDrawPoint = null
      strokeStartPoint = null
      strokeHasSegments = false
      localRedoStack.length = 0
      peerStrokes.clear()
      pointers.clear()
      pointerCoords.clear()
      lastSequence.clear()
      if (expanded) {
        expanded = false
        workspaceEl.classList.remove('canvas-expanded')
        expandBtn.textContent = 'Expand'
        expandBtn.setAttribute('aria-pressed', 'false')
      }
      fieldEl.replaceChildren(canvasEl)
      redraw()
      updateButtons()
    }
  }
}
