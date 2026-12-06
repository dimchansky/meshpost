// Setup form, saved session / invite hydration, identity preview, manual exchange UI, & clipboard.

import {
  canEncryptSignaling,
  canUseIdentity,
  clearSavedTurn,
  clearSession,
  decodeInvite,
  generatePassword,
  loadSavedName,
  loadSavedTurn,
  loadSession,
  randomRoomSuffix
} from './session.js'

export function createSetupController({
  el,
  query,
  identityStore,
  getMesh,
  onConnectRoom,
  onLeave
}) {
  let activeMode = false
  let activeRelay = null
  let inviteUrl = ''
  const replies = new Map()
  const copyTimers = new Map()

  function renderIdentityPreview() {
    const group = el('identityGroup')
    if (!canUseIdentity()) {
      group.hidden = true
      return
    }
    group.hidden = false
    const preview = el('identityPreview')
    const current = identityStore.current
    if (current) {
      preview.textContent = '✓ ID ' + current.userId.slice(0, 8)
      preview.title = 'Verified WebCrypto P-256 userId: ' + current.userId
    } else {
      preview.textContent = '…'
      preview.removeAttribute('title')
    }
  }

  async function ensureIdentity(forceNew = false) {
    if (!canUseIdentity()) {
      renderIdentityPreview()
      return undefined
    }
    const identity = forceNew ? await identityStore.rotate() : await identityStore.load()
    renderIdentityPreview()
    return identity
  }

  function updateAdvancedSummary() {
    const configured =
      el('privateTopic').checked ||
      el('publicTransport').value !== 'auto' ||
      el('turnUrl').value.trim().length > 0 ||
      el('wsUrl').value.trim().length > 0
    el('advancedSummary').textContent = configured
      ? 'Advanced (Privacy, TURN & WebSocket · configured)'
      : 'Advanced (Privacy, TURN & WebSocket)'
  }

  function syncPrivateTopicAvailability() {
    const checkbox = el('privateTopic')
    const allowed =
      !activeMode &&
      canEncryptSignaling() &&
      !el('password').disabled &&
      el('password').value.trim().length > 0
    checkbox.disabled = !allowed
    if (!allowed && checkbox.checked) checkbox.checked = false
    updateAdvancedSummary()
  }

  function updateModeToggleHref() {
    const toggle = el('modeToggle')
    const params = new URLSearchParams({
      room: el('name').value.trim() || 'room-' + randomRoomSuffix()
    })
    if (activeRelay) params.set('relay', activeRelay)
    if (activeMode) {
      toggle.textContent = 'Back to automatic discovery'
    } else {
      params.set('mode', 'manual')
      toggle.textContent = 'Offline mode (connect with text codes)'
    }
    toggle.href = '#' + params.toString()
    el('advanced').hidden = activeMode
  }

  function applyPasswordAvailability() {
    const passwordSupported = activeMode || canEncryptSignaling()
    el('password').disabled = !passwordSupported
    el('togglePassword').disabled = !passwordSupported
    el('regenPassword').disabled = !passwordSupported
    if (!passwordSupported) {
      el('password').value = ''
      el('passwordNote').textContent =
        'Passwords over relays require HTTPS or localhost (use npm run demo:tabs).'
      el('passwordNote').hidden = false
    } else {
      el('passwordNote').hidden = true
    }
    syncPrivateTopicAvailability()
    return passwordSupported
  }

  function applySavedSessionToForm(saved) {
    activeMode = saved.mode === 'manual'
    activeRelay = saved.relay || null
    el('name').value = saved.room
    const passwordSupported = applyPasswordAvailability()
    el('password').value = passwordSupported ? saved.pass : ''
    el('privateTopic').checked = Boolean(saved.privateTopic && passwordSupported && saved.pass)
    el('publicTransport').value =
      saved.publicTransport === 'nostr' || saved.publicTransport === 'mqtt'
        ? saved.publicTransport
        : 'auto'
    syncPrivateTopicAvailability()
    el('wsUrl').value = saved.wsUrl || ''
    if (saved.turnUrl) {
      el('turnUrl').value = saved.turnUrl
      el('turnKey').value = saved.turnKey || ''
      const remembered = loadSavedTurn()
      el('rememberTurn').checked = Boolean(
        remembered && remembered.url === saved.turnUrl && remembered.key === (saved.turnKey || '')
      )
    } else {
      el('turnUrl').value = ''
      el('turnKey').value = ''
      el('rememberTurn').checked = false
    }
    updateAdvancedSummary()
    updateModeToggleHref()
  }

  function fallbackCopyText(text) {
    const tmp = document.createElement('textarea')
    tmp.value = text
    tmp.setAttribute('readonly', '')
    tmp.style.position = 'fixed'
    tmp.style.top = '0'
    tmp.style.left = '0'
    tmp.style.opacity = '0'
    document.body.append(tmp)
    tmp.select()
    tmp.setSelectionRange(0, text.length)
    let copied = false
    try {
      copied = document.execCommand('copy')
    } catch {
      copied = false
    }
    tmp.remove()
    return copied
  }

  async function copyText(text, buttonId, fallbackFieldId) {
    if (!text) return
    const button = el(buttonId)
    button.dataset.label ??= button.textContent
    let copied = false
    try {
      await navigator.clipboard.writeText(text)
      copied = true
    } catch {
      copied = fallbackCopyText(text)
      if (!copied && fallbackFieldId) el(fallbackFieldId).select()
    }
    clearTimeout(copyTimers.get(buttonId))
    button.textContent = copied ? 'Copied!' : 'Copy failed'
    copyTimers.set(
      buttonId,
      setTimeout(() => {
        copyTimers.delete(buttonId)
        button.textContent = button.dataset.label
      }, 1500)
    )
  }

  function renderRecipients() {
    const select = el('recipient')
    const connected = new Set(getMesh()?.peers ?? [])
    for (const option of select.options) {
      const id = option.value
      option.textContent = id.slice(0, 8) + (connected.has(id) ? ' · connected' : ' · pending')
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
    const connected = new Set(getMesh()?.peers ?? [])
    if (!el('outgoing').value || connected.has(select.value)) select.value = peerId
    syncOutgoingField()
    el('manualHint').textContent = 'Reply ready for ' + peerId.slice(0, 8)
  }

  el('togglePassword').onclick = () => {
    const input = el('password')
    const show = input.type === 'password'
    input.type = show ? 'text' : 'password'
    el('togglePassword').setAttribute('aria-pressed', String(show))
    el('togglePassword').setAttribute('aria-label', show ? 'Hide password' : 'Show password')
    el('eyeOpen').hidden = show
    el('eyeClosed').hidden = !show
  }

  el('regenPassword').onclick = () => {
    el('password').value = generatePassword()
    syncPrivateTopicAvailability()
  }

  el('regenIdentity').onclick = () => {
    const btn = el('regenIdentity')
    btn.disabled = true
    void ensureIdentity(true)
      .catch(() => undefined)
      .finally(() => {
        btn.disabled = false
      })
  }

  el('modeToggle').onclick = (event) => {
    event.preventDefault()
    clearSession()
    location.hash = el('modeToggle').getAttribute('href').slice(1)
    location.reload()
  }

  el('recipient').onchange = syncOutgoingField
  el('copyContact').onclick = () => copyText(el('contact').value, 'copyContact', 'contact')
  el('copyOutgoing').onclick = () => copyText(el('outgoing').value, 'copyOutgoing', 'outgoing')
  el('copyInvite').onclick = () => copyText(inviteUrl, 'copyInvite')
  el('shareInvite').onclick = async () => {
    if (!inviteUrl || typeof navigator.share !== 'function') return
    try {
      await navigator.share({
        title: 'Meshpost room: ' + el('roomTitle').textContent,
        url: inviteUrl
      })
    } catch (error) {
      if (error && error.name === 'AbortError') return
      await copyText(inviteUrl, 'shareInvite')
    }
  }

  el('setup').onsubmit = async (event) => {
    event.preventDefault()
    el('error').textContent = ''
    try {
      await onConnectRoom(el('name').value)
    } catch (error) {
      el('error').textContent = error.message
    }
  }

  el('exchange').onsubmit = (event) => {
    event.preventDefault()
    el('error').textContent = ''
    try {
      getMesh()?.manual?.accept(el('incoming').value)
      el('incoming').value = ''
    } catch (error) {
      el('error').textContent = error.message
    }
  }

  el('leave').onclick = () => {
    clearSession()
    onLeave()
  }

  return {
    getMode: () => activeMode,
    getRelay: () => activeRelay,
    setInviteUrl(url) {
      inviteUrl = url
    },
    renderIdentityPreview,
    ensureIdentity,
    applySavedSessionToForm,
    handleManualOutgoing,
    renderRecipients,
    initForm(onAutoRejoin) {
      el('displayName').value = loadSavedName()
      el('name').addEventListener('input', updateModeToggleHref)
      el('password').addEventListener('input', syncPrivateTopicAvailability)
      el('privateTopic').addEventListener('change', updateAdvancedSummary)
      el('publicTransport').addEventListener('change', updateAdvancedSummary)
      el('turnUrl').addEventListener('input', updateAdvancedSummary)
      el('wsUrl').addEventListener('input', updateAdvancedSummary)
      el('rememberTurn').addEventListener('change', () => {
        if (!el('rememberTurn').checked) clearSavedTurn()
      })

      const invite = decodeInvite(query)
      const hasRawUrlParams =
        query.has('c') ||
        query.has('room') ||
        query.has('mode') ||
        query.has('relay') ||
        query.has('pass')

      if (!hasRawUrlParams) {
        const saved = loadSession()
        if (saved) {
          void onAutoRejoin(saved)
          return
        }
      }

      activeMode = invite?.mode === 'manual'
      activeRelay = invite?.relay || null
      const hasRoomInUrl = Boolean(invite && (invite.hasRoom ?? Boolean(invite.room)))
      el('name').value = invite?.room || 'room-' + randomRoomSuffix()

      const passwordSupported = applyPasswordAvailability()
      if (passwordSupported) {
        if (invite?.hasPass) {
          el('password').value = invite.pass
        } else if (!hasRoomInUrl && !activeMode && canEncryptSignaling()) {
          el('password').value = generatePassword()
        } else {
          el('password').value = ''
        }
      }
      el('privateTopic').checked = Boolean(
        invite?.privateTopic && !activeMode && el('password').value.trim().length > 0
      )
      el('publicTransport').value =
        !activeMode && (invite?.publicTransport === 'nostr' || invite?.publicTransport === 'mqtt')
          ? invite.publicTransport
          : 'auto'
      syncPrivateTopicAvailability()
      el('wsUrl').value = invite?.wsUrl || ''

      // Atomic (turnUrl, turnKey) handling: invite tu/tk never mixes with localStorage key.
      if (invite?.hasTurn) {
        el('turnUrl').value = invite.turnUrl
        el('turnKey').value = invite.turnKey
        el('rememberTurn').checked = false
      } else {
        const remembered = loadSavedTurn()
        if (remembered) {
          el('turnUrl').value = remembered.url
          el('turnKey').value = remembered.key
          el('rememberTurn').checked = true
        } else {
          el('turnUrl').value = ''
          el('turnKey').value = ''
          el('rememberTurn').checked = false
        }
      }

      updateAdvancedSummary()
      updateModeToggleHref()
    },
    resetSessionUi() {
      replies.clear()
      el('recipient').replaceChildren()
      for (const id of ['outgoing', 'incoming', 'contact']) el(id).value = ''
      el('manualHint').textContent = ''
      el('error').textContent = ''
    }
  }
}
