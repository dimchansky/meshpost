// Chat feed, direct-message targeting, chunked file/image sharing, progress bar, & lightbox.

import {
  decodeFileEnvelope,
  encodeFileEnvelope,
  formatBytes,
  safePreviewTypes,
  sanitizeFileName
} from './codec.js'

export function createChatController({
  el,
  getMesh,
  peerLabel,
  peerColor,
  markUnread,
  maxFileBytes
}) {
  let directTarget = null
  let incomingTransferPeer = null
  let incomingTransferTimer
  let lightboxUrl = null
  const messageObjectUrls = new WeakMap()
  const activeObjectUrls = new Set()

  function resetLightboxDom() {
    lightboxUrl = null
    el('lightboxImg').removeAttribute('src')
    el('lightboxImg').alt = ''
    el('lightboxCaption').textContent = ''
    el('lightboxDownload').removeAttribute('href')
  }

  function openLightbox(blobUrl, name) {
    const dialog = el('lightbox')
    lightboxUrl = blobUrl
    el('lightboxImg').src = blobUrl
    el('lightboxImg').alt = name
    el('lightboxCaption').textContent = name
    const dl = el('lightboxDownload')
    dl.href = blobUrl
    dl.download = name
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal()
    } else {
      dialog.setAttribute('open', '')
    }
  }

  function closeLightbox() {
    const dialog = el('lightbox')
    if (dialog.open) {
      if (typeof dialog.close === 'function') dialog.close()
      else dialog.removeAttribute('open')
    }
    resetLightboxDom()
  }

  function showTransferProgress(label, pct) {
    const clamped = Math.max(0, Math.min(100, pct))
    el('transferLabel').textContent = label
    el('transferFill').style.width = clamped + '%'
    el('transferBar').setAttribute('aria-valuenow', String(clamped))
    el('transferStatus').hidden = false
  }

  function hideTransferProgress() {
    clearTimeout(incomingTransferTimer)
    incomingTransferTimer = undefined
    incomingTransferPeer = null
    el('transferStatus').hidden = true
    el('transferLabel').textContent = ''
    el('transferFill').style.width = '0%'
    el('transferBar').setAttribute('aria-valuenow', '0')
  }

  function pruneMessages() {
    const list = el('messages')
    while (list.children.length > 50) {
      const old = list.lastChild
      if (!old) break
      const url = messageObjectUrls.get(old)
      if (url) {
        if (url === lightboxUrl) closeLightbox()
        URL.revokeObjectURL(url)
        activeObjectUrls.delete(url)
        messageObjectUrls.delete(old)
      }
      old.remove()
    }
  }

  function appendSystemMessage(text, isError = false) {
    const item = document.createElement('li')
    item.className = 'msg-system' + (isError ? ' msg-error' : '')
    item.textContent = text
    el('messages').prepend(item)
    pruneMessages()
    return item
  }

  function createMessageHead(author, meta, color) {
    const head = document.createElement('div')
    head.className = 'msg-head'
    const who = document.createElement('span')
    who.textContent = author
    if (color) who.style.color = color
    head.append(who)
    if (meta) {
      const info = document.createElement('span')
      info.textContent = '· ' + meta
      head.append(info)
    }
    return head
  }

  function appendMessage({ author, meta, color, text, mine, direct = false }) {
    const item = document.createElement('li')
    item.className = 'msg' + (mine ? ' mine' : '') + (direct ? ' direct' : '')
    const body = document.createElement('div')
    body.className = 'msg-text'
    body.textContent = text
    item.append(createMessageHead(author, meta, color), body)
    el('messages').prepend(item)
    pruneMessages()
  }

  function appendFileMessage({ author, meta, color, name, type, data, mine, direct = false }) {
    const item = document.createElement('li')
    item.className = 'msg' + (mine ? ' mine' : '') + (direct ? ' direct' : '')
    const wrap = document.createElement('div')
    wrap.className = 'msg-file'
    const safeType = safePreviewTypes.has(type) ? type : 'application/octet-stream'
    const blobUrl = URL.createObjectURL(new Blob([data], { type: safeType }))
    activeObjectUrls.add(blobUrl)
    messageObjectUrls.set(item, blobUrl)

    if (safePreviewTypes.has(safeType)) {
      const imgBtn = document.createElement('button')
      imgBtn.type = 'button'
      imgBtn.className = 'msg-img-btn'
      imgBtn.title = 'View full size'
      imgBtn.setAttribute('aria-label', 'View ' + name + ' full size')
      const img = document.createElement('img')
      img.className = 'msg-img'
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

    item.append(createMessageHead(author, meta, color), wrap)
    el('messages').prepend(item)
    pruneMessages()
  }

  function renderTargetSelect() {
    const mesh = getMesh()
    const select = el('chatTargetSelect')
    const bar = el('chatTargetBar')
    const peers = mesh ? mesh.peers : []
    if (directTarget && !peers.includes(directTarget)) directTarget = null
    const current = directTarget ?? ''
    select.replaceChildren(new Option('Everyone', ''))
    for (const peerId of peers) {
      select.add(new Option(peerLabel(peerId), peerId))
    }
    select.value = current
    bar.classList.toggle('private-mode', Boolean(directTarget))
  }

  async function sendSharedFile(file) {
    const activeMesh = getMesh()
    if (!file || !activeMesh) return
    if (file.size > maxFileBytes) {
      appendSystemMessage('File is too large (max ' + formatBytes(maxFileBytes) + ')', true)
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
      appendSystemMessage('Could not read file "' + cleanName + '"', true)
      return
    }
    if (getMesh() !== activeMesh) return
    showTransferProgress('Sending ' + cleanName + '… 0%', 0)
    try {
      const results = await activeMesh.sendFile(envelope, {
        ...(target ? { to: target } : {}),
        onProgress(_peerId, sentBytes, totalBytes) {
          if (getMesh() !== activeMesh) return
          const pct =
            totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100
          showTransferProgress('Sending ' + cleanName + '… ' + pct + '%', pct)
        }
      })
      if (getMesh() !== activeMesh) return
      const sent = [...results.values()].filter((s) => s === 'sent').length
      const meta = target
        ? 'private to ' +
          peerLabel(target) +
          (sent ? ' · ' + formatBytes(data.byteLength) : ' (not delivered)')
        : results.size === 0
          ? 'no peers yet · ' + formatBytes(data.byteLength)
          : sent + '/' + results.size + ' sent · ' + formatBytes(data.byteLength)
      appendFileMessage({
        author: peerLabel(activeMesh.id),
        meta,
        name: cleanName,
        type: mime,
        data,
        mine: true,
        direct: Boolean(target)
      })
    } finally {
      if (getMesh() === activeMesh) hideTransferProgress()
    }
  }

  el('chat').onsubmit = (event) => {
    event.preventDefault()
    const mesh = getMesh()
    const text = el('message').value.trim()
    if (!text || !mesh) return
    const results = directTarget ? mesh.sendDirect(text, directTarget) : mesh.sendChat(text)
    const accepted = [...results.values()].filter((status) => status === 'accepted').length
    const meta = directTarget
      ? 'private to ' + peerLabel(directTarget) + (accepted ? '' : ' (not delivered)')
      : results.size === 0
        ? 'no peers yet'
        : accepted + '/' + results.size + ' accepted'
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
    event.preventDefault()
    chatPanel.classList.remove('drag-over')
    const file = event.dataTransfer?.files?.[0]
    if (file && getMesh()) void sendSharedFile(file)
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
    directTarget = el('chatTargetSelect').value || null
    el('chatTargetBar').classList.toggle('private-mode', Boolean(directTarget))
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
    setDirectTarget(peerId) {
      directTarget = peerId
      renderTargetSelect()
      el('message').focus()
    },
    handleFileProgress(peerId, progress) {
      const pct =
        progress.totalBytes > 0
          ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
          : 100
      incomingTransferPeer = peerId
      clearTimeout(incomingTransferTimer)
      incomingTransferTimer = setTimeout(hideTransferProgress, 10_000)
      showTransferProgress(
        'Receiving from ' +
          peerLabel(peerId) +
          '… ' +
          pct +
          '% (' +
          formatBytes(progress.totalBytes) +
          ')',
        pct
      )
    },
    handleIncomingFile(peerId, bytes) {
      if (incomingTransferPeer === peerId || incomingTransferPeer === null) {
        hideTransferProgress()
      }
      const decoded = decodeFileEnvelope(bytes)
      if (!decoded) return
      appendFileMessage({
        author: peerLabel(peerId),
        meta: decoded.direct
          ? 'private · ' + formatBytes(decoded.data.byteLength)
          : formatBytes(decoded.data.byteLength),
        color: peerColor(peerId),
        name: decoded.name,
        type: decoded.type,
        data: decoded.data,
        mine: false,
        direct: decoded.direct
      })
      markUnread()
    },
    onPeerLeave(peerId) {
      if (directTarget === peerId) directTarget = null
      if (incomingTransferPeer === peerId) hideTransferProgress()
    },
    reset() {
      directTarget = null
      closeLightbox()
      for (const url of activeObjectUrls) URL.revokeObjectURL(url)
      activeObjectUrls.clear()
      hideTransferProgress()
      renderTargetSelect()
      el('messages').replaceChildren()
      el('message').value = ''
    }
  }
}
