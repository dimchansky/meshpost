// Collaborative 2D drawing canvas DOM & rendering adapter built over `createCanvasDocument()`.
// Handles Canvas 2D rendering, HiDPI PNG export, toolbar controls, brush ring, offset remote
// cursors, rate-limited click ripples, 120Hz-safe pointer throttling, and keyboard shortcuts.

import { createCanvasDocument } from './canvas-model.js'
import {
  brushWidths,
  decodeStrokeSnapshot,
  drawChunkHeaderBytes,
  encodeStrokeSnapshot,
  eraserWidths,
  maxSegmentsPerPeer,
  presetColors,
  sanitizeFileName,
  strokeMode
} from './codec.js'
import { isEditableTarget } from './session.js'

const minPointerSendIntervalMs = 20
const minRemoteRippleIntervalMs = 100
const maxActiveRipples = 24
const minDrawStepPx = 2.5

export function createPlaygroundCanvas({
  fieldEl,
  canvasEl,
  workspaceEl,
  colorMenuBtn,
  activeColorDotEl,
  colorPopoverEl,
  colorPickerEl,
  eraserBtn,
  widthPickerEl,
  undoBtn,
  redoBtn,
  canvasMoreBtn,
  canvasMoreMenuEl,
  savePngBtn,
  expandBtn,
  clearMineBtn,
  clearAllBtn,
  cancelClearAllBtn,
  canvasStatusEl,
  getSelfId,
  getPeerIds,
  getMaxDrawPayloadBytes,
  getRoomName,
  isShortcutBlocked,
  peerLabel,
  peerColor,
  onMoveCursor,
  onSendRipple,
  onToolChange,
  onSendDraw,
  onStatusMessage
}) {
  const doc = createCanvasDocument()
  const ctx = canvasEl.getContext('2d')
  const pointers = new Map()
  const pointerCoords = new Map()
  const lastRemoteRippleAt = new Map()
  const rippleTimers = new Set()
  let activeRipples = 0

  const brushRingEl = document.createElement('span')
  brushRingEl.className = 'brush-ring'
  brushRingEl.hidden = true
  brushRingEl.setAttribute('aria-hidden', 'true')
  fieldEl.append(brushRingEl)

  let cursorFrame
  let cursorTimer
  let pendingPoint = null
  let lastLocalHover = null
  let lastSentAt = 0

  let selectedPresetIdx = 0
  let usingCustomColor = false
  let customHex = '#ff4d8d'
  let selectedHex = presetColors[0][1]
  let selectedWidthIdx = 1
  let eraserMode = false
  let lastEmittedTool = 'brush'
  let lastEmittedColor = selectedHex

  // Active local stroke state (null when not drawing).
  let activeStroke = null // { id, peerId, order, mode, widthIdx, hex } | null
  let activePointerId = null
  let strokeStartPoint = null
  let strokeHasSegments = false
  let lastDrawPoint = null
  let drawFrame
  let pendingSegments = []

  let clearAllArmed = false
  let expanded = false

  function maxChunkSegments() {
    const budget = getMaxDrawPayloadBytes()
    return Math.max(1, Math.floor((budget - drawChunkHeaderBytes) / 8))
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
      dot.setAttribute('aria-hidden', 'true')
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
    if (activeRipples >= maxActiveRipples) return
    activeRipples++
    const ring = document.createElement('span')
    ring.className = 'ripple'
    ring.setAttribute('aria-hidden', 'true')
    ring.style.left = x * 100 + '%'
    ring.style.top = y * 100 + '%'
    ring.style.borderColor = color
    fieldEl.append(ring)
    const timer = setTimeout(() => {
      rippleTimers.delete(timer)
      ring.remove()
      activeRipples = Math.max(0, activeRipples - 1)
    }, 600)
    rippleTimers.add(timer)
  }

  function drawStrokeSegments(w, h, stroke, segments) {
    if (!ctx) return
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

  function redraw(orderedStrokes) {
    if (!ctx) return
    const w = canvasEl.clientWidth
    const h = canvasEl.clientHeight
    if (!w || !h) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    const strokes = orderedStrokes ?? doc.getOrderedStrokes()
    for (const stroke of strokes) {
      drawStrokeSegments(w, h, stroke, stroke.segments)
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
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    redraw()
    return true
  }

  function renderPlan(plan) {
    if (plan.kind === 'noop') return
    const resized = resize()
    if (!resized) {
      if (plan.kind === 'append') {
        const w = canvasEl.clientWidth
        const h = canvasEl.clientHeight
        if (w && h) drawStrokeSegments(w, h, plan.stroke, plan.segments)
      } else {
        redraw(plan.strokes)
      }
    }
    updateButtons()
  }

  function announceCanvas(msg) {
    if (canvasStatusEl) canvasStatusEl.textContent = msg
  }

  function disarmClearAll() {
    if (clearAllArmed) {
      clearAllArmed = false
      clearAllBtn.textContent = 'Clear all'
      clearAllBtn.classList.remove('confirming')
    }
    if (cancelClearAllBtn) cancelClearAllBtn.hidden = true
  }

  function updateButtons() {
    const { hasMine, hasAny, hasRedo } = doc.getCounts(getSelfId())
    undoBtn.disabled = !hasMine
    redoBtn.disabled = !hasRedo
    savePngBtn.disabled = !hasAny
    clearMineBtn.disabled = !hasMine
    clearAllBtn.disabled = !hasAny
    if (!hasAny) disarmClearAll()
  }

  function sendStrokeChunks(stroke, segments) {
    const limit = maxChunkSegments()
    for (let i = 0; i < segments.length; i += limit) {
      onSendDraw({ kind: 'chunk', stroke, segments: segments.slice(i, i + limit) })
    }
  }

  function flushPendingSegments(stroke = activeStroke) {
    if (drawFrame) {
      cancelAnimationFrame(drawFrame)
      drawFrame = undefined
    }
    if (!getSelfId() || !stroke || pendingSegments.length === 0) {
      pendingSegments = []
      return
    }
    const batch =
      pendingSegments.length > maxSegmentsPerPeer
        ? pendingSegments.slice(-maxSegmentsPerPeer)
        : pendingSegments
    pendingSegments = []
    sendStrokeChunks(stroke, batch)
  }

  function clearActiveStrokeState() {
    fieldEl.classList.remove('is-drawing')
    activeStroke = null
    activePointerId = null
    lastDrawPoint = null
    strokeStartPoint = null
    strokeHasSegments = false
  }

  function cancelActiveStroke() {
    if (drawFrame) {
      cancelAnimationFrame(drawFrame)
      drawFrame = undefined
    }
    pendingSegments = []
    clearActiveStrokeState()
  }

  function stopDrawing(pointerType) {
    fieldEl.classList.remove('is-drawing')
    if (pointerType === 'touch') brushRingEl.hidden = true
    if (!activeStroke) return
    const stroke = activeStroke
    const selfId = getSelfId()
    if (selfId && !strokeHasSegments && strokeStartPoint) {
      const [x, y] = strokeStartPoint
      const dotSeg = [x, y, x, y]
      strokeHasSegments = true
      renderPlan(doc.applyLocalSegments(selfId, stroke, [dotSeg]))
      pendingSegments.push(dotSeg)
    }
    clearActiveStrokeState()
    flushPendingSegments(stroke)
  }

  function undo() {
    const selfId = getSelfId()
    if (!selfId) return
    stopDrawing()
    const res = doc.undoLocal(selfId)
    if (!res) return
    redraw(res.strokes)
    updateButtons()
    onSendDraw({ kind: 'undo', id: res.strokeId })
  }

  function redo() {
    const selfId = getSelfId()
    if (!selfId) return
    stopDrawing()
    const res = doc.redoLocal(selfId)
    if (!res) return
    renderPlan(res.plan)
    updateButtons()
    for (const stroke of res.strokes) sendStrokeChunks(stroke, stroke.segments)
  }

  function savePng() {
    if (!canvasEl.width || !canvasEl.height) return
    const out = document.createElement('canvas')
    out.width = canvasEl.width
    out.height = canvasEl.height
    const outCtx = out.getContext('2d')
    if (!outCtx) return
    outCtx.fillStyle = '#ffffff'
    outCtx.fillRect(0, 0, out.width, out.height)
    outCtx.drawImage(canvasEl, 0, 0)
    const link = document.createElement('a')
    link.download = sanitizeFileName(getRoomName() || 'meshpost') + '-canvas.png'
    link.href = out.toDataURL('image/png')
    link.click()
  }

  const colorButtons = []
  const widthButtons = []
  let customSwatchLabel = null
  let customSwatchDot = null

  function setColorPopoverOpen(open) {
    if (!colorPopoverEl || !colorMenuBtn) return
    colorPopoverEl.hidden = !open
    colorMenuBtn.setAttribute('aria-expanded', String(open))
    if (open) setMoreMenuOpen(false)
  }

  function setMoreMenuOpen(open) {
    if (!canvasMoreMenuEl || !canvasMoreBtn) return
    canvasMoreMenuEl.hidden = !open
    canvasMoreBtn.setAttribute('aria-expanded', String(open))
    if (open) {
      if (colorPopoverEl && colorMenuBtn) {
        colorPopoverEl.hidden = true
        colorMenuBtn.setAttribute('aria-expanded', 'false')
      }
    } else {
      disarmClearAll()
    }
  }

  function closeToolPopovers() {
    setColorPopoverOpen(false)
    setMoreMenuOpen(false)
  }

  function syncBrushControls(emit = true) {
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

    if (activeColorDotEl) {
      activeColorDotEl.style.background = selectedHex
      activeColorDotEl.classList.toggle('white-swatch', selectedHex.toLowerCase() === '#ffffff')
    }
    if (colorMenuBtn) {
      colorMenuBtn.classList.toggle('active', !eraserMode)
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
    if (emit && (currentTool !== lastEmittedTool || selectedHex !== lastEmittedColor)) {
      lastEmittedTool = currentTool
      lastEmittedColor = selectedHex
      onToolChange({ tool: currentTool, color: selectedHex })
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
        setColorPopoverOpen(false)
        colorMenuBtn?.focus()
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

    syncBrushControls(false)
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

  function flushCursor() {
    cursorFrame = undefined
    clearTimeout(cursorTimer)
    cursorTimer = undefined
    if (!getSelfId() || !pendingPoint) return
    const now = performance.now()
    const elapsed = now - lastSentAt
    if (elapsed >= minPointerSendIntervalMs) {
      const [x, y] = pendingPoint
      pendingPoint = null
      lastSentAt = now
      onMoveCursor({ x, y })
    } else {
      cursorTimer = setTimeout(flushCursor, Math.ceil(minPointerSendIntervalMs - elapsed))
    }
  }

  initBrushControls()

  if (colorMenuBtn && colorPopoverEl) {
    colorMenuBtn.onclick = () => {
      setColorPopoverOpen(colorPopoverEl.hidden)
    }
  }
  if (canvasMoreBtn && canvasMoreMenuEl) {
    canvasMoreBtn.onclick = () => {
      setMoreMenuOpen(canvasMoreMenuEl.hidden)
    }
  }

  const handleDocumentPointerDown = (event) => {
    const target = event.target
    if (!(target instanceof Node)) return
    if (
      colorPopoverEl &&
      !colorPopoverEl.hidden &&
      !colorPopoverEl.contains(target) &&
      !colorMenuBtn?.contains(target)
    ) {
      setColorPopoverOpen(false)
    }
    if (
      canvasMoreMenuEl &&
      !canvasMoreMenuEl.hidden &&
      !canvasMoreMenuEl.contains(target) &&
      !canvasMoreBtn?.contains(target)
    ) {
      setMoreMenuOpen(false)
    }
  }
  document.addEventListener('pointerdown', handleDocumentPointerDown)

  const handlePopoverFocusOut = (anchor, closeFn) => (event) => {
    const next = event.relatedTarget
    if (next instanceof Node && anchor.contains(next)) return
    closeFn(false)
  }
  const colorAnchor = colorMenuBtn?.closest('.popover-anchor')
  if (colorAnchor) {
    colorAnchor.addEventListener(
      'focusout',
      handlePopoverFocusOut(colorAnchor, setColorPopoverOpen)
    )
  }
  const moreAnchor = canvasMoreBtn?.closest('.popover-anchor')
  if (moreAnchor) {
    moreAnchor.addEventListener('focusout', handlePopoverFocusOut(moreAnchor, setMoreMenuOpen))
  }

  eraserBtn.onclick = () => {
    eraserMode = !eraserMode
    syncBrushControls()
    closeToolPopovers()
  }
  undoBtn.onclick = undo
  redoBtn.onclick = redo
  savePngBtn.onclick = () => {
    savePng()
    setMoreMenuOpen(false)
    canvasMoreBtn?.focus()
  }

  function repositionOverlays() {
    resize()
    if (lastLocalHover && !brushRingEl.hidden) {
      positionBrushRing(lastLocalHover[0], lastLocalHover[1])
    }
    for (const [id, [x, y]] of pointerCoords) {
      const dot = pointers.get(id)
      if (dot) positionRemotePointer(dot, x, y)
    }
  }

  expandBtn.onclick = () => {
    expanded = !expanded
    workspaceEl.classList.toggle('canvas-expanded', expanded)
    expandBtn.textContent = expanded ? 'Collapse' : 'Expand'
    expandBtn.setAttribute('aria-pressed', String(expanded))
    repositionOverlays()
  }

  clearMineBtn.onclick = () => {
    const selfId = getSelfId()
    if (!selfId) return
    cancelActiveStroke()
    if (!doc.clearMineLocal(selfId)) return
    redraw()
    updateButtons()
    onSendDraw({ kind: 'clearMine' })
    setMoreMenuOpen(false)
    canvasMoreBtn?.focus()
    announceCanvas('Cleared your strokes. Select Redo to restore.')
    onStatusMessage?.('Cleared your strokes — select Redo to restore')
  }

  if (cancelClearAllBtn) {
    cancelClearAllBtn.onclick = () => {
      disarmClearAll()
      clearAllBtn.focus()
      announceCanvas('Clear all cancelled.')
    }
  }

  clearAllBtn.onclick = () => {
    if (!getSelfId() || !doc.getCounts(getSelfId()).hasAny) return
    if (!clearAllArmed) {
      clearAllArmed = true
      clearAllBtn.textContent = 'Confirm clear?'
      clearAllBtn.classList.add('confirming')
      if (cancelClearAllBtn) cancelClearAllBtn.hidden = false
      announceCanvas('Select Confirm clear again to erase everyone’s drawings, or Cancel.')
      return
    }
    disarmClearAll()
    cancelActiveStroke()
    if (!doc.clearAllLocal(getPeerIds())) return
    redraw([])
    updateButtons()
    onSendDraw({ kind: 'clearAll' })
    setMoreMenuOpen(false)
    canvasMoreBtn?.focus()
    announceCanvas('Canvas cleared for everyone.')
  }

  const handleKeyDown = (e) => {
    if (e.code === 'Escape') {
      const hadOpen =
        (colorPopoverEl && !colorPopoverEl.hidden) || (canvasMoreMenuEl && !canvasMoreMenuEl.hidden)
      if (hadOpen) {
        const focusTarget = colorPopoverEl && !colorPopoverEl.hidden ? colorMenuBtn : canvasMoreBtn
        closeToolPopovers()
        focusTarget?.focus()
        return
      }
    }
    if (!getSelfId()) return
    if (e.isComposing || e.altKey) return
    if (isEditableTarget(e.target) || isShortcutBlocked()) return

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
  }
  window.addEventListener('keydown', handleKeyDown)

  fieldEl.onpointermove = (event) => {
    const selfId = getSelfId()
    if (!selfId || !event.isPrimary) return
    if (activeStroke && event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      stopDrawing(event.pointerType)
    }
    const point = getFieldPoint(event)
    if (!point) return

    if (event.pointerType !== 'touch') {
      lastLocalHover = point
      positionBrushRing(point[0], point[1])
      brushRingEl.hidden = false
    }

    if (activeStroke && event.pointerId === activePointerId && lastDrawPoint) {
      const dx = (point[0] - lastDrawPoint[0]) * fieldEl.clientWidth
      const dy = (point[1] - lastDrawPoint[1]) * fieldEl.clientHeight
      if (Math.hypot(dx, dy) >= minDrawStepPx) {
        const seg = [lastDrawPoint[0], lastDrawPoint[1], point[0], point[1]]
        lastDrawPoint = point
        strokeHasSegments = true
        renderPlan(doc.applyLocalSegments(selfId, activeStroke, [seg]))
        pendingSegments.push(seg)
        drawFrame ??= requestAnimationFrame(() => flushPendingSegments())
      }
    }
    pendingPoint = point
    if (!cursorFrame && !cursorTimer) {
      cursorFrame = requestAnimationFrame(flushCursor)
    }
  }

  fieldEl.onpointerleave = () => {
    if (!activeStroke) brushRingEl.hidden = true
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
    activeStroke = doc.beginStroke(selfId, {
      mode: eraserMode ? strokeMode.eraser : strokeMode.brush,
      widthIdx: selectedWidthIdx,
      hex: selectedHex
    })
    fieldEl.classList.add('is-drawing')
    activePointerId = event.pointerId
    strokeStartPoint = point
    strokeHasSegments = false
    lastDrawPoint = point

    if (event.pointerType !== 'touch') {
      lastLocalHover = point
      positionBrushRing(x, y)
      brushRingEl.hidden = false
    } else {
      brushRingEl.hidden = true
    }

    drawRipple(x, y, eraserMode ? 'var(--muted)' : selectedHex)
    lastSentAt = performance.now()
    pendingPoint = null
    clearTimeout(cursorTimer)
    cursorTimer = undefined
    onMoveCursor({ x, y })
    onSendRipple({ x, y })
  }

  const endFieldPointer = (event) => {
    if (event.pointerId === activePointerId) stopDrawing(event.pointerType)
  }
  const handleWindowBlur = () => stopDrawing()
  fieldEl.onpointerup = endFieldPointer
  fieldEl.onpointercancel = endFieldPointer
  fieldEl.onlostpointercapture = endFieldPointer
  window.addEventListener('pointerup', endFieldPointer)
  window.addEventListener('pointercancel', endFieldPointer)
  window.addEventListener('blur', handleWindowBlur)

  let resizeObserver = null
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(repositionOverlays)
    resizeObserver.observe(fieldEl)
  }

  return {
    resize,
    updateButtons,
    getToolState() {
      return { tool: eraserMode ? 'eraser' : 'brush', color: selectedHex }
    },
    hasStrokes() {
      const selfId = getSelfId()
      return selfId ? doc.getCounts(selfId).hasAny : false
    },
    getMySnapshot() {
      const mine = doc.exportSnapshot(getSelfId())
      return mine ? encodeStrokeSnapshot(mine) : null
    },
    markPeerJoin(peerId) {
      doc.markPeerActive(peerId)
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
    handleRemoteRipple(peerId, point) {
      if (!point) return
      const now = performance.now()
      const prev = lastRemoteRippleAt.get(peerId) ?? -Infinity
      if (now - prev < minRemoteRippleIntervalMs) return
      lastRemoteRippleAt.set(peerId, now)
      drawRipple(point.x, point.y, peerColor(peerId))
    },
    handleRemoteDraw(peerId, op) {
      if (op.kind === 'clearAll') cancelActiveStroke()
      const plan = doc.applyRemoteOp(peerId, op, getPeerIds())
      renderPlan(plan)
    },
    applyRemoteSnapshot(peerId, bytes) {
      const incoming = decodeStrokeSnapshot(bytes)
      if (!incoming) return
      renderPlan(doc.applyRemoteSnapshot(peerId, incoming))
    },
    removePeer(peerId) {
      doc.markPeerInactive(peerId)
      pointers.get(peerId)?.remove()
      pointers.delete(peerId)
      pointerCoords.delete(peerId)
      lastRemoteRippleAt.delete(peerId)
    },
    reset() {
      disarmClearAll()
      closeToolPopovers()
      cancelActiveStroke()
      cancelAnimationFrame(cursorFrame)
      cursorFrame = undefined
      clearTimeout(cursorTimer)
      cursorTimer = undefined
      pendingPoint = null
      lastLocalHover = null
      doc.reset()
      pointers.clear()
      pointerCoords.clear()
      lastRemoteRippleAt.clear()
      for (const timer of rippleTimers) clearTimeout(timer)
      rippleTimers.clear()
      activeRipples = 0
      if (expanded) {
        expanded = false
        workspaceEl.classList.remove('canvas-expanded')
        expandBtn.textContent = 'Expand'
        expandBtn.setAttribute('aria-pressed', 'false')
      }
      brushRingEl.hidden = true
      fieldEl.replaceChildren(canvasEl, brushRingEl)
      if (ctx) {
        ctx.save()
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.clearRect(0, 0, canvasEl.width, canvasEl.height)
        ctx.restore()
      }
      redraw([])
      updateButtons()
    },
    refreshThemeColors() {
      for (const [id, dot] of pointers) {
        const color = peerColor(id)
        dot.style.setProperty('--peer-color', color)
        dot.style.background = color
      }
    },
    dispose() {
      this.reset()
      document.removeEventListener('pointerdown', handleDocumentPointerDown)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('pointerup', endFieldPointer)
      window.removeEventListener('pointercancel', endFieldPointer)
      window.removeEventListener('blur', handleWindowBlur)
      resizeObserver?.disconnect()
      resizeObserver = null
    }
  }
}
