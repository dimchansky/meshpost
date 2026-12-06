// Chat feed, direct-message targeting, chunked file/image sharing, progress bar, & lightbox.

import {
  decodeFileEnvelope,
  encodeFileEnvelope,
  formatBytes,
  safePreviewTypes,
  sanitizeFileName
} from './codec.js'

const maxRetainedMessages = 50
const maxRetainedBlobBytes = 32 * 1024 * 1024

export function createChatController({
  el,
  getMesh,
  peerLabel,
  peerColor,
  markUnread,
  maxFileBytes
}) {
  let directTarget = null
  let directTargetOffline = false
  let directTargetOfflineLabel = ''
  let nextTransferSeq = 0
  let lightboxUrl = null
  let retainedBlobBytes = 0

  const activeTransfers = new Map() // key -> { label, pct, timer? }
  const joinNotices = new Map() // peerId -> <li>
  const joinNoticeTimers = new Map() // peerId -> timer
  const messageBlobs = new WeakMap() // <li> -> { url, bytes }
  const activeObjectUrls = new Set()

  function resetLightboxDom() {
    lightboxUrl = null
    el('lightboxStage').replaceChildren()
    el('lightboxCaption').textContent = ''
    el('lightboxDownload').removeAttribute('href')
  }

  function openLightbox(blobUrl, name) {
    const dialog = el('lightbox')
    lightboxUrl = blobUrl
    const img = document.createElement('img')
    img.id = 'lightboxImg'
    img.className = 'lightbox-img'
    img.src = blobUrl
    img.alt = name
    el('lightboxStage').replaceChildren(img)
    el('lightboxCaption').textContent = name
    const dl = el('lightboxDownload')
    dl.href = blobUrl
    dl.download = name
    if (!dialog.open) dialog.showModal()
  }

  function closeLightbox() {
    const dialog = el('lightbox')
    if (dialog.open) dialog.close()
    else resetLightboxDom()
  }

  function renderTransferBar() {
    const statusEl = el('transferStatus')
    if (activeTransfers.size === 0) {
      statusEl.hidden = true
      el('transferLabel').textContent = ''
      el('transferFill').style.transform = 'scaleX(0)'
      el('transferBar').setAttribute('aria-valuenow', '0')
      return
    }
    // Display the most recently updated transfer, noting if others run concurrently.
    let latest = null
    for (const entry of activeTransfers.values()) latest = entry
    const clamped = Math.max(0, Math.min(100, latest.pct))
    const suffix = activeTransfers.size > 1 ? ` (+${activeTransfers.size - 1} more)` : ''
    el('transferLabel').textContent = latest.label + suffix
    el('transferFill').style.transform = `scaleX(${clamped / 100})`
    el('transferBar').setAttribute('aria-valuenow', String(clamped))
    statusEl.hidden = false
  }

  function upsertTransfer(key, label, pct, timeoutMs) {
    const prev = activeTransfers.get(key)
    if (prev?.timer) clearTimeout(prev.timer)
    const entry = { label, pct }
    if (timeoutMs) {
      entry.timer = setTimeout(() => clearTransfer(key), timeoutMs)
    }
    // Re-insert so iteration order keeps most recent last.
    activeTransfers.delete(key)
    activeTransfers.set(key, entry)
    renderTransferBar()
  }

  function clearTransfer(key) {
    const entry = activeTransfers.get(key)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    activeTransfers.delete(key)
    renderTransferBar()
  }

  function clearAllTransfers() {
    for (const entry of activeTransfers.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    activeTransfers.clear()
    renderTransferBar()
  }

  function revokeMessageBlob(node) {
    const blob = messageBlobs.get(node)
    if (!blob) return
    if (blob.url === lightboxUrl) closeLightbox()
    URL.revokeObjectURL(blob.url)
    activeObjectUrls.delete(blob.url)
    retainedBlobBytes = Math.max(0, retainedBlobBytes - blob.bytes)
    messageBlobs.delete(node)
  }

  function pruneMessages() {
    const list = el('messages')
    while (list.children.length > maxRetainedMessages) {
      const old = list.firstChild
      if (!old) break
      revokeMessageBlob(old)
      old.remove()
    }
    // Enforce total retained Blob memory budget by evicting oldest file blobs first.
    if (retainedBlobBytes > maxRetainedBlobBytes) {
      for (let node = list.firstChild; node && retainedBlobBytes > maxRetainedBlobBytes; ) {
        const next = node.nextSibling
        if (messageBlobs.has(node)) {
          revokeMessageBlob(node)
          node.remove()
        }
        node = next
      }
    }
  }

  function syncEmptyState() {
    const emptyEl = el('chatEmpty')
    if (emptyEl) emptyEl.hidden = Boolean(el('messages').querySelector('.msg'))
  }

  function appendItem(item, forceScroll = false) {
    const list = el('messages')
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48
    list.append(item)
    pruneMessages()
    syncEmptyState()
    if (forceScroll || nearBottom) list.scrollTop = list.scrollHeight
  }

  function appendSystemMessage(text, isError = false) {
    const item = document.createElement('li')
    item.className = 'msg-system' + (isError ? ' msg-error' : '')
    item.textContent = text
    appendItem(item)
    return item
  }

  function createMessageHead(author, meta, color, peerId) {
    const head = document.createElement('div')
    head.className = 'msg-head'
    const who = document.createElement('span')
    who.textContent = author
    if (peerId) who.dataset.peerColorId = peerId
    if (color) who.style.color = color
    head.append(who)
    if (meta) {
      const info = document.createElement('span')
      info.textContent = '· ' + meta
      head.append(info)
    }
    return head
  }

  function appendMessage({ author, meta, color, peerId, text, mine, direct = false }) {
    const item = document.createElement('li')
    item.className = 'msg' + (mine ? ' mine' : '') + (direct ? ' direct' : '')
    const body = document.createElement('div')
    body.className = 'msg-text'
    body.textContent = text
    item.append(createMessageHead(author, meta, color, peerId), body)
    appendItem(item, mine)
  }

  function appendFileMessage({
    author,
    meta,
    color,
    peerId,
    name,
    type,
    data,
    mine,
    direct = false
  }) {
    const item = document.createElement('li')
    item.className = 'msg' + (mine ? ' mine' : '') + (direct ? ' direct' : '')
    const wrap = document.createElement('div')
    wrap.className = 'msg-file'
    const isPreview = safePreviewTypes.has(type)
    const safeType = isPreview ? type : 'application/octet-stream'
    const blobUrl = URL.createObjectURL(new Blob([data], { type: safeType }))
    activeObjectUrls.add(blobUrl)
    retainedBlobBytes += data.byteLength
    messageBlobs.set(item, { url: blobUrl, bytes: data.byteLength })

    if (isPreview) {
      const imgBtn = document.createElement('button')
      imgBtn.type = 'button'
      imgBtn.className = 'msg-img-btn'
      imgBtn.title = 'View full size'
      imgBtn.setAttribute('aria-label', 'View ' + name + ' full size')
      const img = document.createElement('img')
      img.className = 'msg-img'
      img.loading = 'lazy'
      img.decoding = 'async'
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

    item.append(createMessageHead(author, meta, color, peerId), wrap)
    appendItem(item, mine)
  }

  function renderTargetSelect() {
    const mesh = getMesh()
    const select = el('chatTargetSelect')
    const bar = el('chatTargetBar')
    const peers = mesh ? mesh.peers : []

    if (directTarget && peers.includes(directTarget)) {
      directTargetOffline = false
      directTargetOfflineLabel = ''
    } else if (directTarget && !directTargetOffline) {
      directTargetOffline = true
      directTargetOfflineLabel = directTarget.slice(0, 8)
    }

    const desired = [['', 'Everyone']]
    for (const peerId of peers) {
      desired.push([peerId, peerLabel(peerId)])
    }
    if (directTarget && directTargetOffline) {
      desired.push([directTarget, directTargetOfflineLabel + ' (offline)'])
    }

    // Diff options in-place so an open native <select> menu is never closed unnecessarily.
    let changed = select.options.length !== desired.length
    if (!changed) {
      for (let i = 0; i < desired.length; i++) {
        const opt = select.options[i]
        if (opt.value !== desired[i][0] || opt.textContent !== desired[i][1]) {
          changed = true
          break
        }
      }
    }
    if (changed) {
      select.replaceChildren(...desired.map(([val, label]) => new Option(label, val)))
    }
    const nextValue = directTarget ?? ''
    if (select.value !== nextValue) select.value = nextValue
    bar.classList.toggle('private-mode', Boolean(directTarget))
    const labelEl = el('chatTargetLabel')
    if (labelEl) labelEl.textContent = directTarget ? 'Private to:' : 'To:'
    const offlineBar = el('offlineDmBar')
    if (offlineBar) {
      const showOffline = Boolean(directTarget && directTargetOffline)
      offlineBar.hidden = !showOffline
      if (showOffline) {
        el('offlineDmName').textContent = directTargetOfflineLabel || 'This peer'
      }
    }
  }

  function guardOfflineDirectTarget() {
    if (!directTarget || !directTargetOffline) return false
    appendSystemMessage(
      'Recipient ' + directTargetOfflineLabel + ' left — switch to another peer or Everyone',
      true
    )
    return true
  }

  async function sendSharedFile(file) {
    const activeMesh = getMesh()
    if (!file || !activeMesh) return
    if (guardOfflineDirectTarget()) return
    if (file.size > maxFileBytes) {
      appendSystemMessage(
        'File is too large (max ' + formatBytes(maxFileBytes) + '). Choose a smaller file.',
        true
      )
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
      appendSystemMessage(
        'Could not read “' + cleanName + '”. Check file permissions or choose another file.',
        true
      )
      return
    }
    if (getMesh() !== activeMesh) return
    if (target && !activeMesh.peers.includes(target)) {
      directTargetOffline = true
      directTargetOfflineLabel = directTargetOfflineLabel || target.slice(0, 8)
      renderTargetSelect()
      guardOfflineDirectTarget()
      return
    }

    const transferKey = 'out:' + ++nextTransferSeq
    const recipientCount = target ? 1 : Math.max(1, activeMesh.peers.length)
    const sentByPeer = new Map()
    upsertTransfer(transferKey, 'Sending ' + cleanName + '… 0%', 0)
    try {
      const results = await activeMesh.sendFile(envelope, {
        ...(target ? { to: target } : {}),
        onProgress(peerId, sentBytes, totalBytes) {
          if (getMesh() !== activeMesh) return
          sentByPeer.set(peerId, sentBytes)
          let sum = 0
          for (const v of sentByPeer.values()) sum += v
          const denom = totalBytes * Math.max(recipientCount, sentByPeer.size)
          const pct = denom > 0 ? Math.min(100, Math.round((sum / denom) * 100)) : 100
          upsertTransfer(transferKey, 'Sending ' + cleanName + '… ' + pct + '%', pct)
        }
      })
      if (getMesh() !== activeMesh) return
      const sent = [...results.values()].filter((s) => s === 'sent').length
      const meta = target
        ? 'Private to ' +
          peerLabel(target) +
          (sent ? ' · ' + formatBytes(data.byteLength) : ' (not delivered)')
        : results.size === 0
          ? 'No peers yet · ' + formatBytes(data.byteLength)
          : (sent === results.size ? 'Sent' : sent + '/' + results.size + ' sent') +
            ' · ' +
            formatBytes(data.byteLength)
      appendFileMessage({
        author: peerLabel(activeMesh.id),
        meta,
        name: cleanName,
        type: mime,
        data,
        mine: true,
        direct: Boolean(target)
      })
    } catch (error) {
      if (getMesh() === activeMesh) {
        const detail = error?.message ? ' (' + error.message + ')' : ''
        appendSystemMessage(
          'Could not send “' + cleanName + '”' + detail + '. Check your connection and try again.',
          true
        )
      }
    } finally {
      if (getMesh() === activeMesh) clearTransfer(transferKey)
    }
  }

  el('chat').onsubmit = (event) => {
    event.preventDefault()
    const mesh = getMesh()
    const text = el('message').value.trim()
    if (!text || !mesh) return
    if (guardOfflineDirectTarget()) return
    const results = directTarget ? mesh.sendDirect(text, directTarget) : mesh.sendChat(text)
    const accepted = [...results.values()].filter((status) => status === 'accepted').length
    const meta = directTarget
      ? 'Private to ' + peerLabel(directTarget) + (accepted ? '' : ' (not delivered)')
      : results.size === 0
        ? 'No peers yet'
        : accepted === results.size
          ? 'Delivered'
          : accepted > 0
            ? 'Delivered to ' + accepted + '/' + results.size
            : 'Not delivered'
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
    if (getMesh()) el('fileInput').click()
  }

  el('fileInput').onchange = () => {
    const input = el('fileInput')
    const file = input.files?.[0]
    input.value = ''
    if (file) void sendSharedFile(file)
  }

  const chatPanel = el('chatPanel')
  chatPanel.addEventListener('dragover', (event) => {
    if (!getMesh() || !event.dataTransfer?.types?.includes('Files')) return
    event.preventDefault()
    chatPanel.classList.add('drag-over')
  })
  chatPanel.addEventListener('dragleave', (event) => {
    if (!chatPanel.contains(event.relatedTarget)) chatPanel.classList.remove('drag-over')
  })
  chatPanel.addEventListener('drop', (event) => {
    chatPanel.classList.remove('drag-over')
    const file = event.dataTransfer?.files?.[0]
    if (!file) return
    event.preventDefault()
    if (getMesh()) void sendSharedFile(file)
  })
  chatPanel.addEventListener('paste', (event) => {
    if (!getMesh()) return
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

  el('chatTargetSelect').onchange = () => {
    const next = el('chatTargetSelect').value || null
    const mesh = getMesh()
    if (next && mesh && mesh.peers.includes(next)) {
      directTarget = next
      directTargetOffline = false
      directTargetOfflineLabel = ''
    } else if (!next) {
      directTarget = null
      directTargetOffline = false
      directTargetOfflineLabel = ''
    }
    renderTargetSelect()
    el('message').focus()
  }

  el('switchToEveryone').onclick = () => {
    directTarget = null
    directTargetOffline = false
    directTargetOfflineLabel = ''
    renderTargetSelect()
    el('message').focus()
  }

  el('lightboxClose').onclick = closeLightbox
  el('lightbox').addEventListener('close', resetLightboxDom)
  el('lightbox').addEventListener('click', (event) => {
    if (event.target === el('lightbox')) closeLightbox()
  })

  return {
    appendSystemMessage,
    appendMessage,
    renderTargetSelect,
    announcePeerJoin(peerId) {
      clearTimeout(joinNoticeTimers.get(peerId))
      joinNoticeTimers.set(
        peerId,
        setTimeout(() => {
          joinNoticeTimers.delete(peerId)
          const mesh = getMesh()
          if (mesh && mesh.peers.includes(peerId) && !joinNotices.has(peerId)) {
            joinNotices.set(peerId, appendSystemMessage(peerLabel(peerId) + ' joined'))
          }
        }, 150)
      )
    },
    refreshPeerJoin(peerId) {
      if (joinNoticeTimers.has(peerId)) {
        clearTimeout(joinNoticeTimers.get(peerId))
        joinNoticeTimers.delete(peerId)
        joinNotices.set(peerId, appendSystemMessage(peerLabel(peerId) + ' joined'))
        return
      }
      const notice = joinNotices.get(peerId)
      if (!notice) return
      if (!notice.isConnected) {
        joinNotices.delete(peerId)
        return
      }
      notice.textContent = peerLabel(peerId) + ' joined'
    },
    setDirectTarget(peerId) {
      directTarget = peerId
      directTargetOffline = false
      directTargetOfflineLabel = ''
      renderTargetSelect()
      el('message').focus()
    },
    handleFileProgress(peerId, progress) {
      const pct =
        progress.totalBytes > 0
          ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
          : 100
      upsertTransfer(
        'in:' + peerId,
        'Receiving from ' +
          peerLabel(peerId) +
          '… ' +
          pct +
          '% (' +
          formatBytes(progress.totalBytes) +
          ')',
        pct,
        10_000
      )
    },
    handleIncomingFile(peerId, bytes) {
      clearTransfer('in:' + peerId)
      const decoded = decodeFileEnvelope(bytes)
      if (!decoded) return
      appendFileMessage({
        author: peerLabel(peerId),
        meta: decoded.direct
          ? 'Private · ' + formatBytes(decoded.data.byteLength)
          : formatBytes(decoded.data.byteLength),
        color: peerColor(peerId),
        peerId,
        name: decoded.name,
        type: decoded.type,
        data: decoded.data,
        mine: false,
        direct: decoded.direct
      })
      markUnread()
    },
    onPeerLeave(peerId, label) {
      clearTimeout(joinNoticeTimers.get(peerId))
      joinNoticeTimers.delete(peerId)
      joinNotices.delete(peerId)
      clearTransfer('in:' + peerId)
      if (directTarget === peerId) {
        directTargetOffline = true
        directTargetOfflineLabel = label || peerId.slice(0, 8)
      }
      renderTargetSelect()
    },
    refreshThemeColors() {
      for (const elNode of el('messages').querySelectorAll('[data-peer-color-id]')) {
        const id = elNode.dataset.peerColorId
        if (id) elNode.style.color = peerColor(id)
      }
    },
    hasMessages() {
      return el('messages').children.length > 0
    },
    reset() {
      directTarget = null
      directTargetOffline = false
      directTargetOfflineLabel = ''
      for (const timer of joinNoticeTimers.values()) clearTimeout(timer)
      joinNoticeTimers.clear()
      joinNotices.clear()
      closeLightbox()
      for (const url of activeObjectUrls) URL.revokeObjectURL(url)
      activeObjectUrls.clear()
      retainedBlobBytes = 0
      clearAllTransfers()
      renderTargetSelect()
      el('messages').replaceChildren()
      el('message').value = ''
      syncEmptyState()
    }
  }
}
