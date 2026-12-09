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
  shouldConfirmLeave,
  onConnectRoom,
  onLeave
}) {
  let activeMode = false
  let activeRelay = null
  let blockedProtectedRoom = false
  let privateTopicPreference = true
  let contactCreatedAt = 0
  let inviteUrl = ''
  let leaveArmed = false
  let regenIdArmed = false
  let regenIdBusy = false
  const manualContactAutoRefreshMs = 10 * 60_000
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
      preview.title = 'Verified device ID: ' + current.userId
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
    const privateTopicOptOut = !el('privateTopic').disabled && !el('privateTopic').checked
    const configured =
      hasRelay ||
      privateTopicOptOut ||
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
    const rawPass = el('password').value
    const allowed =
      !activeMode &&
      canEncryptSignaling() &&
      !el('password').disabled &&
      rawPass.length > 0 &&
      rawPass.trim().length > 0
    checkbox.disabled = !allowed
    checkbox.checked = allowed ? privateTopicPreference : false
    const hint = el('privateTopicHint')
    if (hint) hint.hidden = allowed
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
    const passHelp = el('passwordHelp')
    if (passHelp) {
      passHelp.textContent = activeMode
        ? 'Optional shared password for AES-256-GCM encrypted offline cards (requires HTTPS or localhost).'
        : 'Auto-generated 128-bit secret for E2E encryption and mutual peer authentication. Clear for an open room.'
    }
  }

  function applyPasswordAvailability(updateSummary = true) {
    const passwordSupported = canEncryptSignaling()
    el('password').disabled = !passwordSupported
    el('togglePassword').disabled = !passwordSupported
    el('regenPassword').disabled = !passwordSupported
    if (!passwordSupported) {
      el('passwordNote').textContent =
        'Password-protected rooms require HTTPS or localhost (Web Crypto API).'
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
    blockedProtectedRoom = false
    el('name').value = config?.room || 'room-' + randomRoomSuffix()

    const passwordSupported = applyPasswordAvailability(false)
    const configHasPassword = Boolean(
      config && typeof config.pass === 'string' && config.pass.length > 0
    )
    if (passwordSupported) {
      if (config?.hasPass ?? (config && typeof config.pass === 'string')) {
        el('password').value = config.pass
      } else if (generateDefaultPassword && !activeMode && canEncryptSignaling()) {
        el('password').value = generatePassword()
      } else {
        el('password').value = ''
      }
    } else if (configHasPassword) {
      // Fail closed: never silently strip a password from a private invite/session on plain HTTP.
      el('password').value = config.pass
      blockedProtectedRoom = true
      el('error').textContent =
        'This password-protected room requires HTTPS or localhost (Web Crypto API is unavailable). Cannot join without encryption.'
    } else {
      el('password').value = ''
    }

    const hasExplicitPrivateTopic = config?.privateTopic !== undefined
    if (hasExplicitPrivateTopic && configHasPassword && !activeMode) {
      privateTopicPreference = Boolean(config.privateTopic)
    } else if (generateDefaultPassword || !hasExplicitPrivateTopic) {
      privateTopicPreference = true
    }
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
    if (blockedProtectedRoom) {
      throw new Error(
        'This password-protected room requires HTTPS or localhost (Web Crypto API is unavailable).'
      )
    }
    const room = validateRoomName((roomOverride ?? el('name').value).trim())
    const rawPass = el('password').value
    if (rawPass.length > 0 && rawPass.trim().length === 0) {
      throw new Error(
        'Password cannot consist only of whitespace. Clear the field to join an open room.'
      )
    }
    // Preserve exact password string to stay 100% consistent with joinRoom({ password }).
    const pass = rawPass
    if (pass && !canEncryptSignaling()) {
      throw new Error('Password-protected rooms require HTTPS or localhost (Web Crypto API).')
    }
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

  function setCopyButtonState(button, feedbackText) {
    const defaultSpan = button.querySelector('.copy-label-default')
    const feedbackSpan = button.querySelector('.copy-label-feedback')
    if (defaultSpan && feedbackSpan) {
      const showingFeedback = Boolean(feedbackText)
      if (showingFeedback) feedbackSpan.textContent = feedbackText
      button.classList.toggle('is-copied', showingFeedback)
      defaultSpan.setAttribute('aria-hidden', String(showingFeedback))
      feedbackSpan.setAttribute('aria-hidden', String(!showingFeedback))
      return
    }
    button.dataset.label ??= button.textContent
    button.textContent = feedbackText || button.dataset.label
  }

  async function copyText(text, buttonId, fallbackFieldId) {
    if (!text) return
    const button = el(buttonId)
    let copied = false
    try {
      await navigator.clipboard.writeText(text)
      copied = true
    } catch {
      copied = fallbackCopyText(text)
      if (!copied && fallbackFieldId) el(fallbackFieldId).select()
    }
    clearTimeout(copyTimers.get(buttonId))
    const feedbackText = copied
      ? 'Copied!'
      : fallbackFieldId
        ? 'Press Ctrl+C to copy'
        : 'Copy from New tab'
    setCopyButtonState(button, feedbackText)
    copyTimers.set(
      buttonId,
      setTimeout(() => {
        copyTimers.delete(buttonId)
        setCopyButtonState(button, null)
      }, 2000)
    )
  }

  function clearCopyTimers() {
    for (const [buttonId, timer] of copyTimers) {
      clearTimeout(timer)
      const btn = el(buttonId)
      if (btn) setCopyButtonState(btn, null)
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

  function setInviteGuestMode(invite) {
    const banner = el('inviteBanner')
    const settingsFields = el('roomSettingsFields')
    const modeSwitch = el('modeSwitch')
    const toggleBtn = el('toggleInviteSettings')
    if (!banner || !settingsFields) return
    const isGuestInvite = Boolean(invite?.hasRoom)
    banner.hidden = !isGuestInvite
    settingsFields.hidden = isGuestInvite
    if (modeSwitch) modeSwitch.hidden = isGuestInvite
    if (toggleBtn) {
      toggleBtn.textContent = 'Edit room settings'
      toggleBtn.setAttribute('aria-expanded', 'false')
    }
    if (isGuestInvite) {
      el('inviteRoomName').textContent = invite.room
      const badge = el('inviteRoomBadge')
      if (invite.mode === 'manual') {
        badge.textContent = 'Offline mode'
      } else if (invite.pass) {
        badge.textContent = invite.privateTopic ? 'E2E · Private' : 'E2E encrypted'
      } else {
        badge.textContent = 'Open room'
      }
    }
  }

  function disarmLeave() {
    if (!leaveArmed) return
    leaveArmed = false
    const leaveBtn = el('leave')
    leaveBtn.textContent = 'Leave room'
    leaveBtn.classList.remove('confirming')
    const cancelBtn = el('cancelLeave')
    if (cancelBtn) cancelBtn.hidden = true
  }

  function syncOutgoingField() {
    const next = replies.get(el('recipient').value) ?? ''
    if (el('outgoing').value !== next) el('outgoing').value = next
    el('copyOutgoing').disabled = !next
    const step3 = el('manualStep3')
    if (step3) step3.hidden = replies.size === 0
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
  }

  el('regenPassword').onclick = () => {
    el('password').value = generatePassword()
    syncPrivateTopicAvailability()
  }

  function disarmRegenIdentity() {
    if (!regenIdArmed) return
    regenIdArmed = false
    const btn = el('regenIdentity')
    btn.textContent = 'Reset ID'
    btn.classList.remove('confirming')
    const cancelBtn = el('cancelRegenIdentity')
    if (cancelBtn) cancelBtn.hidden = true
  }

  function formatManualAcceptError(error) {
    const raw = error?.message || ''
    if (/expired|clock skewed/i.test(raw)) {
      return 'That code expired (encrypted codes stay valid for 15 minutes) or system clocks differ. Ask your friend to click Refresh and send a fresh code.'
    }
    if (/already used/i.test(raw)) {
      return 'That code was already used. Ask your friend to click Refresh (or send their latest reply) and paste the new code.'
    }
    if (/wrong room|wrong password|decrypt/i.test(raw)) {
      return raw + ' Check that both sides use the same room and password.'
    }
    if (/json|unexpected token|syntax|parse|expected/i.test(raw) || !raw) {
      return 'Could not read that code. Ask your friend to copy the full code again and paste it here.'
    }
    return raw + ' Ask your friend to click Refresh and retry.'
  }

  el('cancelRegenIdentity')?.addEventListener('click', () => {
    disarmRegenIdentity()
    el('regenIdentity').focus()
    const live = el('identityStatusLive')
    if (live) live.textContent = 'Identity reset cancelled.'
  })

  el('regenIdentity').onclick = () => {
    if (regenIdBusy) return
    const btn = el('regenIdentity')
    if (!regenIdArmed) {
      regenIdArmed = true
      btn.textContent = 'Confirm reset ID'
      btn.classList.add('confirming')
      const cancelBtn = el('cancelRegenIdentity')
      if (cancelBtn) cancelBtn.hidden = false
      const live = el('identityStatusLive')
      if (live) {
        live.textContent =
          'Replacing your device ID cannot be undone. Peers will see a new verified ID. Select Confirm reset ID again or Cancel.'
      }
      return
    }
    disarmRegenIdentity()
    regenIdBusy = true
    btn.setAttribute('aria-disabled', 'true')
    void ensureIdentity(true)
      .then(() => {
        const live = el('identityStatusLive')
        if (live) live.textContent = 'Device identity updated.'
      })
      .catch(() => undefined)
      .finally(() => {
        regenIdBusy = false
        btn.removeAttribute('aria-disabled')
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

  async function refreshContactCard(showStatus = false) {
    const manual = getMesh()?.manual
    if (!manual) return ''
    const fresh = await manual.contact()
    el('contact').value = fresh
    contactCreatedAt = Date.now()
    if (showStatus) {
      el('manualHint').textContent = 'Fresh contact code generated.'
    }
    return fresh
  }

  el('recipient').onchange = syncOutgoingField
  el('refreshContact')?.addEventListener('click', async () => {
    const manualErr = el('manualError')
    if (manualErr) manualErr.textContent = ''
    try {
      await refreshContactCard(true)
    } catch (error) {
      if (manualErr) manualErr.textContent = error?.message || 'Failed to refresh contact code.'
    }
  })
  el('copyContact').onclick = async () => {
    try {
      let text = el('contact').value
      if (
        getMesh()?.manual &&
        (!text || Date.now() - contactCreatedAt >= manualContactAutoRefreshMs)
      ) {
        text = await refreshContactCard(false)
      }
      await copyText(text, 'copyContact', 'contact')
    } catch (error) {
      const manualErr = el('manualError')
      if (manualErr) manualErr.textContent = error?.message || 'Failed to prepare contact code.'
    }
  }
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

  el('toggleInviteSettings')?.addEventListener('click', () => {
    const settingsFields = el('roomSettingsFields')
    const modeSwitch = el('modeSwitch')
    const btn = el('toggleInviteSettings')
    const opening = settingsFields.hidden
    settingsFields.hidden = !opening
    if (modeSwitch) modeSwitch.hidden = !opening
    btn.textContent = opening ? 'Hide room settings' : 'Edit room settings'
    btn.setAttribute('aria-expanded', String(opening))
  })

  el('incoming').addEventListener('input', () => {
    el('incoming').removeAttribute('aria-invalid')
    const manualErr = el('manualError')
    if (manualErr && manualErr.textContent) manualErr.textContent = ''
  })

  el('exchange').onsubmit = async (event) => {
    event.preventDefault()
    el('error').textContent = ''
    const manualErr = el('manualError')
    if (manualErr) manualErr.textContent = ''
    try {
      await getMesh()?.manual?.accept(el('incoming').value)
      el('incoming').value = ''
      el('incoming').removeAttribute('aria-invalid')
    } catch (error) {
      const msg = formatManualAcceptError(error)
      if (manualErr) manualErr.textContent = msg
      else el('error').textContent = msg
      el('incoming').setAttribute('aria-invalid', 'true')
      el('incoming').focus()
    }
  }

  el('cancelLeave')?.addEventListener('click', () => {
    disarmLeave()
    el('leave').focus()
    const live = el('leaveConfirmLive')
    if (live) live.textContent = 'Leave cancelled.'
  })

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Escape') {
      if (leaveArmed) {
        disarmLeave()
        el('leave').focus()
      } else if (regenIdArmed) {
        disarmRegenIdentity()
        el('regenIdentity').focus()
      }
    }
  })

  el('leave').onclick = () => {
    if (!leaveArmed && shouldConfirmLeave?.()) {
      leaveArmed = true
      const leaveBtn = el('leave')
      leaveBtn.textContent = 'Confirm leave?'
      leaveBtn.classList.add('confirming')
      const cancelBtn = el('cancelLeave')
      if (cancelBtn) cancelBtn.hidden = false
      const live = el('leaveConfirmLive')
      if (live) {
        live.textContent =
          'Select Confirm leave again to disconnect and clear local chat, or Cancel.'
      }
      return
    }
    disarmLeave()
    clearSession()
    onLeave()
  }

  return {
    readJoinRequest,
    setInviteUrl(url) {
      inviteUrl = url
    },
    async bindManual(manual) {
      el('contact').value = manual ? await manual.contact() : ''
      contactCreatedAt = manual ? Date.now() : 0
      el('manual').hidden = !manual
      const details = el('manualDetails')
      if (details) details.open = true
      const badge = el('manualBadge')
      if (badge) badge.textContent = ''
      const manualErr = el('manualError')
      if (manualErr) manualErr.textContent = ''
      syncOutgoingField()
    },
    onManualPeerConnected() {
      const details = el('manualDetails')
      if (details && details.open) details.open = false
      const badge = el('manualBadge')
      if (badge) badge.textContent = '· Connected (expand to add another peer)'
    },
    clearManualHint() {
      el('manualHint').textContent = ''
    },
    renderIdentityPreview,
    ensureIdentity,
    applySavedSessionToForm(saved) {
      setInviteGuestMode(null)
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
      el('privateTopic').addEventListener('change', () => {
        if (!el('privateTopic').disabled) {
          privateTopicPreference = el('privateTopic').checked
        }
        updateAdvancedSummary()
      })
      el('publicTransport').addEventListener('change', updateAdvancedSummary)
      el('turnUrl').addEventListener('input', updateAdvancedSummary)
      el('wsUrl').addEventListener('input', updateAdvancedSummary)
      el('rememberTurn').addEventListener('change', () => {
        if (!el('rememberTurn').checked) clearSavedTurn()
      })

      const invite = decodeInvite(query)
      const invalidInvite = (query.has('c') || query.has('pass')) && !invite
      if (!invite && !invalidInvite) {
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
      if (invalidInvite) {
        el('error').textContent =
          'Invalid or corrupted invite link. Check the URL or create a new room.'
      }
      setInviteGuestMode(invite)
    },
    resetSessionUi() {
      disarmLeave()
      clearCopyTimers()
      contactCreatedAt = 0
      activeRelay = null
      inviteUrl = ''
      replies.clear()
      el('recipient').replaceChildren()
      for (const id of ['outgoing', 'incoming', 'contact']) el(id).value = ''
      el('copyOutgoing').disabled = true
      const step3 = el('manualStep3')
      if (step3) step3.hidden = true
      el('manual').hidden = true
      el('manualHint').textContent = ''
      const manualErr = el('manualError')
      if (manualErr) manualErr.textContent = ''
      const badge = el('manualBadge')
      if (badge) badge.textContent = ''
      el('error').textContent = ''
      setInviteGuestMode(null)
      updateAdvancedSummary()
      updateModeToggleHref()
    }
  }
}
