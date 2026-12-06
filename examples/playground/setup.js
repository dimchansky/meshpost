// Setup form, saved session / invite hydration, identity preview, manual exchange UI, & clipboard.

import { sanitizeName } from './codec.js'
import {
  canEncryptSignaling,
  clearSavedTurn,
  clearSession,
  decodeInvite,
  generatePassword,
  loadSavedName,
  loadSavedTurn,
  loadSession,
  normalizeRoomConfig,
  randomRoomSuffix,
  validateRoomName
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
    if (!canEncryptSignaling()) {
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
    if (!canEncryptSignaling()) {
      renderIdentityPreview()
      return undefined
    }
    const identity = forceNew ? await identityStore.rotate() : await identityStore.load()
    renderIdentityPreview()
    return identity
  }

  function updateAdvancedSummary() {
    const hasRelay = Boolean(activeRelay)
    const configured =
      hasRelay ||
      el('privateTopic').checked ||
      el('publicTransport').value !== 'auto' ||
      el('turnUrl').value.trim().length > 0 ||
      el('wsUrl').value.trim().length > 0
    const summary = el('advancedSummary')
    summary.textContent = configured
      ? 'Advanced (Privacy, TURN & WebSocket · configured)'
      : 'Advanced (Privacy, TURN & WebSocket)'
    if (hasRelay) summary.title = 'Custom relay override: ' + activeRelay
    else summary.removeAttribute('title')
  }

  function syncPrivateTopicAvailability(updateSummary = true) {
    const checkbox = el('privateTopic')
    const allowed =
      !activeMode &&
      canEncryptSignaling() &&
      !el('password').disabled &&
      el('password').value.trim().length > 0
    checkbox.disabled = !allowed
    if (!allowed && checkbox.checked) checkbox.checked = false
    if (updateSummary) updateAdvancedSummary()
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

  function applyPasswordAvailability(updateSummary = true) {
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
    syncPrivateTopicAvailability(updateSummary)
    return passwordSupported
  }

  function applyConfigToForm(
    config,
    { generateDefaultPassword = false, allowSavedTurnFallback = false } = {}
  ) {
    activeMode = config?.mode === 'manual'
    activeRelay = config?.relay || null
    el('name').value = config?.room || 'room-' + randomRoomSuffix()

    const passwordSupported = applyPasswordAvailability(false)
    if (passwordSupported) {
      if (config?.hasPass ?? (config && typeof config.pass === 'string')) {
        el('password').value = config.pass
      } else if (generateDefaultPassword && !activeMode && canEncryptSignaling()) {
        el('password').value = generatePassword()
      } else {
        el('password').value = ''
      }
    }

    el('privateTopic').checked = Boolean(
      config?.privateTopic && !activeMode && el('password').value.trim().length > 0
    )
    el('publicTransport').value =
      !activeMode && (config?.publicTransport === 'nostr' || config?.publicTransport === 'mqtt')
        ? config.publicTransport
        : 'auto'
    syncPrivateTopicAvailability(false)
    el('wsUrl').value = config?.wsUrl || ''

    // Atomic (turnUrl, turnKey) handling: invite tu/tk never mixes with localStorage key.
    if (config?.turnUrl) {
      el('turnUrl').value = config.turnUrl
      el('turnKey').value = config.turnKey || ''
      const remembered = allowSavedTurnFallback ? null : loadSavedTurn()
      el('rememberTurn').checked = Boolean(
        remembered && remembered.url === config.turnUrl && remembered.key === (config.turnKey || '')
      )
    } else if (allowSavedTurnFallback) {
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
    } else {
      el('turnUrl').value = ''
      el('turnKey').value = ''
      el('rememberTurn').checked = false
    }

    updateAdvancedSummary()
    updateModeToggleHref()
  }

  function readJoinRequest(roomOverride) {
    const room = validateRoomName((roomOverride ?? el('name').value).trim())
    const pass = el('password').disabled ? '' : el('password').value.trim()
    const rawTransport = el('publicTransport').value
    const config = normalizeRoomConfig({
      room,
      pass,
      privateTopic: Boolean(
        !activeMode && pass && !el('privateTopic').disabled && el('privateTopic').checked
      ),
      publicTransport:
        !activeMode && (rawTransport === 'nostr' || rawTransport === 'mqtt')
          ? rawTransport
          : 'auto',
      mode: activeMode ? 'manual' : undefined,
      relay: activeRelay || undefined,
      wsUrl: activeMode ? '' : el('wsUrl').value.trim(),
      turnUrl: activeMode ? '' : el('turnUrl').value.trim(),
      turnKey: activeMode ? '' : el('turnKey').value.trim()
    })
    if (!config) {
      throw new Error('Invalid room configuration (check field lengths)')
    }
    return {
      config,
      displayName: sanitizeName(el('displayName').value),
      rememberTurn: !activeMode && el('rememberTurn').checked
    }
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

  function clearCopyTimers() {
    for (const [buttonId, timer] of copyTimers) {
      clearTimeout(timer)
      const btn = el(buttonId)
      if (btn?.dataset.label) btn.textContent = btn.dataset.label
    }
    copyTimers.clear()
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

  // Toggle automatic <-> offline manual mode in-place without reloading the page or stripping the password.
  el('modeToggle').onclick = (event) => {
    event.preventDefault()
    clearSession()
    activeMode = !activeMode
    applyPasswordAvailability(false)
    if (!activeMode && !el('password').disabled && el('password').value.trim().length === 0) {
      el('password').value = generatePassword()
    }
    syncPrivateTopicAvailability(true)
    updateModeToggleHref()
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
    readJoinRequest,
    setInviteUrl(url) {
      inviteUrl = url
    },
    bindManual(manual) {
      el('contact').value = manual ? manual.contact() : ''
      el('manual').hidden = !manual
    },
    clearManualHint() {
      el('manualHint').textContent = ''
    },
    renderIdentityPreview,
    ensureIdentity,
    applySavedSessionToForm(saved) {
      applyConfigToForm(saved, {
        generateDefaultPassword: false,
        allowSavedTurnFallback: false
      })
    },
    handleManualOutgoing,
    renderRecipients,
    initForm(onAutoRejoin) {
      el('displayName').value = loadSavedName()
      el('name').addEventListener('input', updateModeToggleHref)
      el('password').addEventListener('input', () => syncPrivateTopicAvailability())
      el('privateTopic').addEventListener('change', updateAdvancedSummary)
      el('publicTransport').addEventListener('change', updateAdvancedSummary)
      el('turnUrl').addEventListener('input', updateAdvancedSummary)
      el('wsUrl').addEventListener('input', updateAdvancedSummary)
      el('rememberTurn').addEventListener('change', () => {
        if (!el('rememberTurn').checked) clearSavedTurn()
      })

      const invite = decodeInvite(query)
      if (!invite && !query.has('c')) {
        const saved = loadSession()
        if (saved) {
          void onAutoRejoin(saved)
          return
        }
      }

      applyConfigToForm(invite, {
        generateDefaultPassword: !invite?.hasRoom,
        allowSavedTurnFallback: !invite?.hasTurn
      })
    },
    resetSessionUi() {
      clearCopyTimers()
      activeRelay = null
      inviteUrl = ''
      replies.clear()
      el('recipient').replaceChildren()
      for (const id of ['outgoing', 'incoming', 'contact']) el(id).value = ''
      el('manual').hidden = true
      el('manualHint').textContent = ''
      el('error').textContent = ''
      updateAdvancedSummary()
      updateModeToggleHref()
    }
  }
}
