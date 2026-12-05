// Collaborative 2D drawing canvas with stroke-based Undo/Redo, 12-color palette +
// custom color picker, adaptive trajectory Eraser, Lamport z-ordering, non-blocking
// brush size ring, offset remote cursors, click-to-dot, and HiDPI PNG export.

import {
  brushWidths,
  decodeRipple,
  decodeStrokeChunk,
  decodeStrokeSnapshot,
  decodeUndoStroke,
  drawOp,
  encodeRipple,
  encodeStrokeChunk,
  encodeStrokeSnapshot,
  encodeUndoStroke,
  eraserWidths,
  presetColors,
  sanitizeFileName,
  strokeMode
} from './codec.js'

const minPointerSendIntervalMs = 20
const maxSegmentsPerPeer = 10_000
const maxStrokesPerPeer = 500
const maxRedoStrokes = 100
const maxChunkSegments = 1500
const maxLamportSafe = 0xffff_fffe
const minDrawStepPx = 2.5

function isEditableTarget(target) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      Boolean(target.closest('input, textarea, select, [contenteditable]')))
  )
}

function compareStrokeOrder(a, b) {
  if (a.order !== b.order) return a.order - b.order
  if (a.peerId !== b.peerId) return a.peerId < b.peerId ? -1 : 1
  return a.id - b.id
}

export function createPlaygroundCanvas({
  fieldEl,
  canvasEl,
  workspaceEl,
  colorPickerEl,
  eraserBtn,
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
  onMoveCursor,
  onSendRipple,
  onToolChange,
  onSendDraw
}) {
  const peerStrokes = new Map() // peerId -> Array<{ id, peerId, order, mode, widthIdx, hex, segments }>
  const localRedoStack = []
  const pointers = new Map()
  const pointerCoords = new Map()

  const brushRingEl = document.createElement('span')
  brushRingEl.className = 'brush-ring'
  brushRingEl.hidden = true
  brushRingEl.setAttribute('aria-hidden', 'true')
  fieldEl.append(brushRingEl)

  let frame
  let pendingPoint
  let lastLocalHover = null
  let lastSentAt = 0
  let nextStrokeId = 1
  let lamportOrder = 0
  let lastRendered = null // { order, peerId, id } | null

  let selectedPresetIdx = 0
  let usingCustomColor = false
  let customHex = '#ff4d8d'
  let selectedHex = presetColors[0][1]
  let selectedWidthIdx = 1
  let eraserMode = false
  let lastEmittedTool = ''
  let lastEmittedColor = ''

  let drawing = false
  let activePointerId = null
  let activeStrokeId = 0
  let activeStrokeOrder = 0
  let activeStrokeMode = strokeMode.brush
  let activeStrokeWidthIdx = 1
  let activeStrokeHex = selectedHex
  let strokeStartPoint = null
  let strokeHasSegments = false
  let lastDrawPoint = null
  let drawFrame
  let pendingSegments = []
  let clearAllConfirmTimer
  let clearAllArmed = false
  let expanded = false

  function advanceLamport(incomingOrder = 0) {
    if (incomingOrder > lamportOrder) {
      lamportOrder = Math.min(maxLamportSafe, incomingOrder)
    }
  }

  function nextLocalOrder() {
    if (lamportOrder < maxLamportSafe) {
      lamportOrder += 1
      return lamportOrder
    }
    return 0xffff_ffff
  }

  function currentToolWidthPx() {
    const table = eraserMode ? eraserWidths : brushWidths
    return table[selectedWidthIdx] ?? table[1]
  }

  function syncBrushRingStyle() {
    const diameter = Math.max(6, currentToolWidthPx())
    brushRingEl.style.width = diameter + 'px'
    brushRingEl.style.height = diameter + 'px'
    brushRingEl.classList.toggle('eraser', eraserMode)
    brushRingEl.style.borderColor = eraserMode ? '#334155' : selectedHex
  }

  function positionBrushRing(x, y) {
    const px = Math.round(x * fieldEl.clientWidth * 10) / 10
    const py = Math.round(y * fieldEl.clientHeight * 10) / 10
    brushRingEl.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, -50%)`
  }

  function positionRemotePointer(dot, x, y) {
    const px = Math.round(x * fieldEl.clientWidth * 10) / 10
    const py = Math.round(y * fieldEl.clientHeight * 10) / 10
    dot.style.transform = `translate3d(${px}px, ${py}px, 0) translate(10px, 10px)`
  }

  function drawRemotePointer(id, x, y) {
    if (id === getSelfId()) return
    let dot = pointers.get(id)
    if (!dot) {
      const color = peerColor(id)
      dot = document.createElement('span')
      dot.className = 'pointer'
      dot.style.setProperty('--peer-color', color)
      dot.style.background = color
      dot.textContent = peerLabel(id)
      pointers.set(id, dot)
      fieldEl.append(dot)
    }
    pointerCoords.set(id, [x, y])
    positionRemotePointer(dot, x, y)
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

  function drawStrokeSegments(ctx, w, h, stroke, segments) {
    const isEraser = stroke.mode === strokeMode.eraser
    const widthTable = isEraser ? eraserWidths : brushWidths
    const width = widthTable[stroke.widthIdx] ?? widthTable[1]
    ctx.save()
    ctx.globalCompositeOperation = isEraser ? 'destination-out' : 'source-over'
    ctx.strokeStyle = isEraser ? '#000000' : stroke.hex
    ctx.fillStyle = isEraser ? '#000000' : stroke.hex
    ctx.lineWidth = width
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (const [x1, y1, x2, y2] of segments) {
      const px1 = x1 * w
      const py1 = y1 * h
      const px2 = x2 * w
      const py2 = y2 * h
      if (px1 === px2 && py1 === py2) {
        ctx.beginPath()
        ctx.arc(px1, py1, width / 2, 0, Math.PI * 2)
        ctx.fill()
      } else {
        ctx.beginPath()
        ctx.moveTo(px1, py1)
        ctx.lineTo(px2, py2)
        ctx.stroke()
      }
    }
    ctx.restore()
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

    const all = []
    for (const strokes of peerStrokes.values()) {
      for (const stroke of strokes) all.push(stroke)
    }
    all.sort(compareStrokeOrder)
    for (const stroke of all) {
      drawStrokeSegments(ctx, w, h, stroke, stroke.segments)
    }
    const last = all[all.length - 1]
    lastRendered = last ? { order: last.order, peerId: last.peerId, id: last.id } : null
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

  function appendStrokeChunk(peerId, strokeId, order, mode, widthIdx, hex, segments) {
    if (segments.length === 0) return
    advanceLamport(order)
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
      target = { id: strokeId, peerId, order, mode, widthIdx, hex, segments: [] }
      strokes.push(target)
    }
    target.segments.push(...segments)
    const evicted = enforcePeerCaps(strokes)
    const resized = resize()
    if (!resized) {
      if (!evicted && (!lastRendered || compareStrokeOrder(target, lastRendered) >= 0)) {
        const w = canvasEl.clientWidth
        const h = canvasEl.clientHeight
        const ctx = canvasEl.getContext('2d')
        if (w && h && ctx) {
          drawStrokeSegments(ctx, w, h, target, segments)
          lastRendered = { order: target.order, peerId: target.peerId, id: target.id }
        }
      } else {
        redraw()
      }
    }
    updateButtons()
  }

  function sendStrokeChunks(strokeId, order, mode, widthIdx, hex, segments) {
    for (let i = 0; i < segments.length; i += maxChunkSegments) {
      const slice = segments.slice(i, i + maxChunkSegments)
      onSendDraw(encodeStrokeChunk(strokeId, order, mode, widthIdx, hex, slice))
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
    sendStrokeChunks(
      activeStrokeId,
      activeStrokeOrder,
      activeStrokeMode,
      activeStrokeWidthIdx,
      activeStrokeHex,
      batch
    )
  }

  function discardPendingSegments() {
    if (drawFrame) {
      cancelAnimationFrame(drawFrame)
      drawFrame = undefined
    }
    pendingSegments = []
  }

  function stopDrawing(pointerType) {
    fieldEl.classList.remove('is-drawing')
    if (pointerType === 'touch') {
      brushRingEl.hidden = true
    }
    if (!drawing) return
    const selfId = getSelfId()
    if (selfId && !strokeHasSegments && strokeStartPoint) {
      const [x, y] = strokeStartPoint
      const dotSeg = [x, y, x, y]
      strokeHasSegments = true
      localRedoStack.length = 0
      appendStrokeChunk(
        selfId,
        activeStrokeId,
        activeStrokeOrder,
        activeStrokeMode,
        activeStrokeWidthIdx,
        activeStrokeHex,
        [dotSeg]
      )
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
    appendStrokeChunk(
      selfId,
      restored.id,
      restored.order,
      restored.mode,
      restored.widthIdx,
      restored.hex,
      restored.segments
    )
    sendStrokeChunks(
      restored.id,
      restored.order,
      restored.mode,
      restored.widthIdx,
      restored.hex,
      restored.segments
    )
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
  let customSwatchLabel = null
  let customSwatchDot = null

  function syncBrushControls() {
    colorButtons.forEach((btn, idx) => {
      const active = !eraserMode && !usingCustomColor && idx === selectedPresetIdx
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
    })

    if (customSwatchLabel && customSwatchDot) {
      const customActive = !eraserMode && usingCustomColor
      customSwatchLabel.classList.toggle('active', customActive)
      customSwatchDot.style.background = customHex
    }

    eraserBtn.classList.toggle('active', eraserMode)
    eraserBtn.setAttribute('aria-pressed', String(eraserMode))

    const widthNames = eraserMode
      ? ['Small eraser', 'Medium eraser', 'Large eraser']
      : ['Small brush', 'Medium brush', 'Large brush']
    const widthTable = eraserMode ? eraserWidths : brushWidths
    widthButtons.forEach((btn, idx) => {
      const active = idx === selectedWidthIdx
      const px = widthTable[idx] ?? widthTable[1]
      const label = widthNames[idx] ?? 'Stroke'
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
      btn.setAttribute('aria-label', label)
      btn.title = `${label} (${px}px)`
    })

    syncBrushRingStyle()
    const currentTool = eraserMode ? 'eraser' : 'brush'
    if (currentTool !== lastEmittedTool || selectedHex !== lastEmittedColor) {
      lastEmittedTool = currentTool
      lastEmittedColor = selectedHex
      onToolChange?.({ tool: currentTool, color: selectedHex })
    }
  }

  function initBrushControls() {
    colorPickerEl.replaceChildren()
    presetColors.forEach(([name, hex], idx) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'color-swatch' + (hex.toLowerCase() === '#ffffff' ? ' white-swatch' : '')
      btn.style.background = hex
      btn.setAttribute('aria-label', 'Brush color ' + name)
      btn.title = name
      btn.onclick = () => {
        usingCustomColor = false
        selectedPresetIdx = idx
        selectedHex = hex
        eraserMode = false
        syncBrushControls()
      }
      colorButtons.push(btn)
      colorPickerEl.append(btn)
    })

    const label = document.createElement('label')
    label.className = 'color-swatch custom-swatch'
    label.title = 'Custom color palette'
    const dot = document.createElement('span')
    dot.className = 'custom-swatch-dot'
    dot.setAttribute('aria-hidden', 'true')
    dot.style.background = customHex
    const input = document.createElement('input')
    input.type = 'color'
    input.className = 'custom-color-input'
    input.value = customHex
    input.setAttribute('aria-label', 'Custom brush color')
    const applyCustom = () => {
      customHex = input.value || customHex
      usingCustomColor = true
      selectedHex = customHex
      eraserMode = false
      syncBrushControls()
    }
    input.onclick = applyCustom
    input.oninput = applyCustom
    input.onchange = applyCustom
    label.append(dot, input)
    customSwatchLabel = label
    customSwatchDot = dot
    colorPickerEl.append(label)

    const widthLabels = ['S', 'M', 'L']
    widthPickerEl.replaceChildren()
    brushWidths.forEach((_, idx) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'width-btn'
      btn.textContent = widthLabels[idx] ?? String(idx + 1)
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

  eraserBtn.onclick = () => {
    eraserMode = !eraserMode
    syncBrushControls()
  }

  undoBtn.onclick = undo
  redoBtn.onclick = redo
  savePngBtn.onclick = savePng

  expandBtn.onclick = () => {
    expanded = !expanded
    workspaceEl.classList.toggle('canvas-expanded', expanded)
    expandBtn.textContent = expanded ? 'Collapse' : 'Expand'
    expandBtn.setAttribute('aria-pressed', String(expanded))
    resize()
    if (lastLocalHover && !brushRingEl.hidden) {
      positionBrushRing(lastLocalHover[0], lastLocalHover[1])
    }
    for (const [id, [x, y]] of pointerCoords) {
      const dot = pointers.get(id)
      if (dot) positionRemotePointer(dot, x, y)
    }
  }

  clearMineBtn.onclick = () => {
    const selfId = getSelfId()
    if (!selfId) return
    fieldEl.classList.remove('is-drawing')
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
    fieldEl.classList.remove('is-drawing')
    discardPendingSegments()
    drawing = false
    activePointerId = null
    lastDrawPoint = null
    strokeStartPoint = null
    localRedoStack.length = 0
    peerStrokes.clear()
    lastRendered = null
    redraw()
    updateButtons()
    onSendDraw(new Uint8Array([drawOp.clearAll]))
  }

  window.addEventListener('keydown', (e) => {
    if (!getSelfId()) return
    if (e.isComposing || e.altKey) return
    if (isEditableTarget(e.target)) return
    if (document.getElementById('lightbox')?.open) return

    const mod = e.ctrlKey || e.metaKey
    if (mod) {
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
      return
    }

    if (e.repeat || e.shiftKey) return
    if (e.code === 'KeyE') {
      eraserMode = true
      syncBrushControls()
    } else if (e.code === 'KeyB') {
      eraserMode = false
      syncBrushControls()
    }
  })

  fieldEl.onpointermove = (event) => {
    const selfId = getSelfId()
    if (!selfId || !event.isPrimary) return
    if (drawing && event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      stopDrawing(event.pointerType)
    }
    const point = getFieldPoint(event)
    if (!point) return

    if (event.pointerType !== 'touch') {
      lastLocalHover = point
      syncBrushRingStyle()
      positionBrushRing(point[0], point[1])
      brushRingEl.hidden = false
    }

    if (drawing && event.pointerId === activePointerId && lastDrawPoint) {
      const dx = (point[0] - lastDrawPoint[0]) * fieldEl.clientWidth
      const dy = (point[1] - lastDrawPoint[1]) * fieldEl.clientHeight
      if (Math.hypot(dx, dy) >= minDrawStepPx) {
        const seg = [lastDrawPoint[0], lastDrawPoint[1], point[0], point[1]]
        lastDrawPoint = point
        strokeHasSegments = true
        localRedoStack.length = 0
        appendStrokeChunk(
          selfId,
          activeStrokeId,
          activeStrokeOrder,
          activeStrokeMode,
          activeStrokeWidthIdx,
          activeStrokeHex,
          [seg]
        )
        pendingSegments.push(seg)
        drawFrame ??= requestAnimationFrame(flushPendingSegments)
      }
    }
    pendingPoint = point
    frame ??= requestAnimationFrame(() => {
      frame = undefined
      if (!getSelfId()) return
      const [x, y] = pendingPoint
      const now = performance.now()
      if (now - lastSentAt >= minPointerSendIntervalMs) {
        lastSentAt = now
        onMoveCursor({ x, y })
      }
    })
  }

  fieldEl.onpointerleave = () => {
    if (!drawing) brushRingEl.hidden = true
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
    fieldEl.classList.add('is-drawing')
    activePointerId = event.pointerId
    activeStrokeId = nextStrokeId++ >>> 0
    activeStrokeOrder = nextLocalOrder()
    activeStrokeMode = eraserMode ? strokeMode.eraser : strokeMode.brush
    activeStrokeWidthIdx = selectedWidthIdx
    activeStrokeHex = selectedHex
    strokeStartPoint = point
    strokeHasSegments = false
    lastDrawPoint = point

    if (event.pointerType !== 'touch') {
      lastLocalHover = point
      syncBrushRingStyle()
      positionBrushRing(x, y)
      brushRingEl.hidden = false
    } else {
      brushRingEl.hidden = true
    }

    drawRipple(x, y, eraserMode ? 'var(--muted)' : selectedHex)
    onMoveCursor({ x, y })
    onSendRipple(encodeRipple(x, y))
  }

  const endFieldPointer = (event) => {
    if (event.pointerId === activePointerId) stopDrawing(event.pointerType)
  }
  fieldEl.onpointerup = endFieldPointer
  fieldEl.onpointercancel = endFieldPointer
  fieldEl.onlostpointercapture = endFieldPointer
  addEventListener('pointerup', endFieldPointer)
  addEventListener('pointercancel', endFieldPointer)
  addEventListener('blur', () => stopDrawing())

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      resize()
      if (lastLocalHover && !brushRingEl.hidden) {
        positionBrushRing(lastLocalHover[0], lastLocalHover[1])
      }
      for (const [id, [x, y]] of pointerCoords) {
        const dot = pointers.get(id)
        if (dot) positionRemotePointer(dot, x, y)
      }
    }).observe(fieldEl)
  }

  return {
    resize,
    updateButtons,
    getToolState() {
      return { tool: eraserMode ? 'eraser' : 'brush', color: selectedHex }
    },
    getMySnapshot() {
      const selfId = getSelfId()
      const mine = selfId ? peerStrokes.get(selfId) : undefined
      return mine && mine.length > 0 ? encodeStrokeSnapshot(mine) : null
    },
    updatePeerLabel(peerId) {
      const dot = pointers.get(peerId)
      if (dot) dot.textContent = peerLabel(peerId)
    },
    handleRemoteCursor(peerId, cursor) {
      if (!cursor) {
        this.removePeer(peerId)
        return
      }
      drawRemotePointer(peerId, cursor.x, cursor.y)
    },
    handleRemoteRipple(peerId, bytes) {
      const point = decodeRipple(bytes)
      if (point) drawRipple(point.x, point.y, peerColor(peerId))
    },
    handleRemoteDraw(peerId, bytes) {
      if (bytes.length === 0) return
      const op = bytes[0]
      if (op === drawOp.strokeChunk) {
        const chunk = decodeStrokeChunk(bytes)
        if (chunk) {
          appendStrokeChunk(
            peerId,
            chunk.id,
            chunk.order,
            chunk.mode,
            chunk.widthIdx,
            chunk.hex,
            chunk.segments
          )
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
        lastRendered = null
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
        for (const s of incoming) {
          s.peerId = peerId
          advanceLamport(s.order)
        }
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
    },
    reset() {
      disarmClearAll()
      fieldEl.classList.remove('is-drawing')
      cancelAnimationFrame(frame)
      frame = undefined
      discardPendingSegments()
      drawing = false
      activePointerId = null
      lastDrawPoint = null
      strokeStartPoint = null
      strokeHasSegments = false
      lastLocalHover = null
      nextStrokeId = 1
      lamportOrder = 0
      lastRendered = null
      localRedoStack.length = 0
      peerStrokes.clear()
      pointers.clear()
      pointerCoords.clear()
      if (expanded) {
        expanded = false
        workspaceEl.classList.remove('canvas-expanded')
        expandBtn.textContent = 'Expand'
        expandBtn.setAttribute('aria-pressed', 'false')
      }
      brushRingEl.hidden = true
      fieldEl.replaceChildren(canvasEl, brushRingEl)
      redraw()
      updateButtons()
    }
  }
}
