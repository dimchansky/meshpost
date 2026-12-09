// Session persistence, canonical RoomConfig normalization, compact #c= invite URLs,
// safe storage helpers, and relay URL validation.

import { decoder, encoder, sanitizeName } from './codec.js'

const sessionStorageKey = 'meshpost-session'
const turnStorageKey = 'meshpost-turn'
const micDeviceStorageKey = 'meshpost-mic-device'

export const roomNamePattern = /^[a-zA-Z0-9_-]{1,64}$/

export function validateRoomName(name) {
  if (typeof name !== 'string' || !roomNamePattern.test(name)) {
    throw new Error('Room name must be 1 to 64 letters, digits, hyphens, or underscores')
  }
  return name
}

function safeStorage(getStore) {
  return {
    get(key) {
      try {
        return getStore().getItem(key)
      } catch {
        return null
      }
    },
    set(key, value) {
      try {
        getStore().setItem(key, value)
      } catch {
        // Ignore storage errors on restricted origins.
      }
    },
    remove(key) {
      try {
        getStore().removeItem(key)
      } catch {
        // Ignore storage errors on restricted origins.
      }
    }
  }
}

export const safeLocal = safeStorage(() => localStorage)
const safeSession = safeStorage(() => sessionStorage)

export function isEditableTarget(target) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      Boolean(target.closest('input, textarea, select, [contenteditable]')))
  )
}

export function randomRoomSuffix() {
  const bytes = crypto.getRandomValues(new Uint8Array(4))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function canEncryptSignaling() {
  return Boolean(globalThis.crypto?.subtle)
}

function bytesToBase64Url(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(encoded) {
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return decoder.decode(bytes)
}

export function generatePassword() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))
}

export function isLocalHost(host) {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  )
}

export function loadSavedMicDevice() {
  const raw = safeLocal.get(micDeviceStorageKey)
  return typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 256 ? raw : null
}

export function saveMicDevice(deviceId) {
  if (typeof deviceId === 'string' && deviceId.trim().length > 0 && deviceId.length <= 256) {
    safeLocal.set(micDeviceStorageKey, deviceId)
  } else {
    safeLocal.remove(micDeviceStorageKey)
  }
}

export function loadSavedName() {
  return sanitizeName(safeLocal.get('meshpost-name') || '')
}

export function saveName(name) {
  if (name) safeLocal.set('meshpost-name', name)
  else safeLocal.remove('meshpost-name')
}

/**
 * Validate and normalize the canonical 9-field Playground RoomConfig.
 * Returns `null` if any required/present field violates its type or length invariant.
 */
export function normalizeRoomConfig(raw, { requireRoom = true } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const room = raw.room ?? ''
  if (typeof room !== 'string') return null
  if (requireRoom) {
    if (!roomNamePattern.test(room)) return null
  } else if (room.length > 0 && !roomNamePattern.test(room)) {
    return null
  }

  if (raw.pass !== undefined && typeof raw.pass !== 'string') return null
  const pass = raw.pass ?? ''
  if (pass.length > 64) return null
  if (pass.length > 0 && pass.trim().length === 0) return null

  const rawMode = raw.mode
  if (rawMode !== undefined && rawMode !== null && rawMode !== '' && rawMode !== 'manual') {
    return null
  }
  const isManual = rawMode === 'manual'

  const rawPrivateTopic = raw.privateTopic
  if (rawPrivateTopic !== undefined && typeof rawPrivateTopic !== 'boolean') return null
  if (rawPrivateTopic === true && !isManual && pass.length === 0) return null

  const rawTransport = raw.publicTransport
  if (
    rawTransport !== undefined &&
    rawTransport !== 'auto' &&
    rawTransport !== 'nostr' &&
    rawTransport !== 'mqtt'
  ) {
    return null
  }

  const rawRelay = raw.relay
  if (
    rawRelay !== undefined &&
    rawRelay !== null &&
    (typeof rawRelay !== 'string' || rawRelay.length > 256)
  ) {
    return null
  }
  const relay = typeof rawRelay === 'string' && rawRelay.length > 0 ? rawRelay : undefined

  const rawWsUrl = raw.wsUrl
  if (
    rawWsUrl !== undefined &&
    rawWsUrl !== null &&
    (typeof rawWsUrl !== 'string' || rawWsUrl.length > 256)
  ) {
    return null
  }
  const wsUrl = !isManual && typeof rawWsUrl === 'string' ? rawWsUrl : ''

  const rawTurnUrl = raw.turnUrl
  if (
    rawTurnUrl !== undefined &&
    rawTurnUrl !== null &&
    (typeof rawTurnUrl !== 'string' || rawTurnUrl.length > 256)
  ) {
    return null
  }
  const rawTurnKey = raw.turnKey
  if (
    rawTurnKey !== undefined &&
    rawTurnKey !== null &&
    (typeof rawTurnKey !== 'string' || rawTurnKey.length > 128)
  ) {
    return null
  }
  const turnUrl = !isManual && typeof rawTurnUrl === 'string' ? rawTurnUrl : ''
  const turnKey = turnUrl && typeof rawTurnKey === 'string' ? rawTurnKey : ''

  return {
    room,
    pass,
    privateTopic: Boolean(rawPrivateTopic && pass && !isManual),
    publicTransport:
      !isManual && (rawTransport === 'nostr' || rawTransport === 'mqtt') ? rawTransport : 'auto',
    ...(isManual ? { mode: 'manual' } : {}),
    ...(relay ? { relay } : {}),
    wsUrl,
    turnUrl,
    turnKey
  }
}

export function encodeInvite(rawConfig) {
  const cfg = normalizeRoomConfig(rawConfig)
  if (!cfg) throw new Error('Invalid room configuration')
  const payload = { r: cfg.room }
  if (cfg.pass) {
    payload.p = cfg.pass
    if (cfg.privateTopic) payload.pt = 1
  }
  if (cfg.mode === 'manual') payload.m = 'manual'
  else if (cfg.publicTransport === 'nostr' || cfg.publicTransport === 'mqtt') {
    payload.tr = cfg.publicTransport
  }
  if (cfg.relay) payload.rl = cfg.relay
  if (cfg.wsUrl) payload.ws = cfg.wsUrl
  if (cfg.turnUrl) {
    payload.tu = cfg.turnUrl
    if (cfg.turnKey) payload.tk = cfg.turnKey
  }
  return 'c=' + bytesToBase64Url(encoder.encode(JSON.stringify(payload)))
}

export function decodeInvite(params) {
  if (params.has('c')) {
    const raw = params.get('c') || ''
    if (!raw || raw.length > 2048) return null
    try {
      const parsed = JSON.parse(fromBase64Url(raw))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      if (parsed.pt !== undefined && parsed.pt !== 1) return null
      const hasPassKey = Object.prototype.hasOwnProperty.call(parsed, 'p')
      if (hasPassKey && (typeof parsed.p !== 'string' || parsed.p.trim().length === 0)) return null
      if (parsed.pt === 1 && (!hasPassKey || parsed.m === 'manual')) return null
      const normalized = normalizeRoomConfig({
        room: parsed.r,
        pass: hasPassKey ? parsed.p : undefined,
        privateTopic: parsed.pt === 1,
        publicTransport: parsed.tr,
        mode: parsed.m,
        relay: parsed.rl,
        wsUrl: parsed.ws,
        turnUrl: parsed.tu,
        turnKey: parsed.tk
      })
      if (!normalized) return null
      return {
        ...normalized,
        hasRoom: true,
        hasPass: hasPassKey,
        hasTurn: normalized.turnUrl.length > 0
      }
    } catch {
      return null
    }
  }
  const hasLegacy =
    params.has('room') || params.has('mode') || params.has('relay') || params.has('pass')
  if (!hasLegacy) return null
  if (params.has('pass') && (params.get('pass') ?? '').trim().length === 0) return null
  const rawRelay = params.get('relay') || undefined
  const legacyPass = params.get('pass') ?? ''
  const isManualLegacy = params.get('mode') === 'manual'
  const normalized = normalizeRoomConfig(
    {
      room: params.get('room') || '',
      pass: legacyPass,
      privateTopic: Boolean(legacyPass && !isManualLegacy),
      mode: isManualLegacy ? 'manual' : undefined,
      relay: rawRelay && rawRelay.length <= 256 ? rawRelay : undefined
    },
    { requireRoom: false }
  )
  if (!normalized) return null
  return {
    ...normalized,
    hasRoom: normalized.room.length > 0,
    hasPass: params.has('pass'),
    hasTurn: false
  }
}

export function clearSavedTurn() {
  safeLocal.remove(turnStorageKey)
}

export function saveTurnSettings(url, key) {
  if (url) safeLocal.set(turnStorageKey, JSON.stringify({ url, key }))
  else clearSavedTurn()
}

export function loadSavedTurn() {
  const raw = safeLocal.get(turnStorageKey)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.url !== 'string' ||
      parsed.url.length === 0 ||
      parsed.url.length > 256 ||
      typeof parsed.key !== 'string' ||
      parsed.key.length > 128
    ) {
      clearSavedTurn()
      return null
    }
    return { url: parsed.url, key: parsed.key }
  } catch {
    clearSavedTurn()
    return null
  }
}

export function validateRelayUrl(raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('Relay URL must be a valid wss:// URL')
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('Relay URL must not contain credentials or URL fragments')
  }
  const isLocalWs =
    parsed.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'wss:' && !isLocalWs) {
    throw new Error('Relay URL must use wss:// (or ws://localhost for local testing)')
  }
  return parsed.toString()
}

export function clearSession() {
  safeSession.remove(sessionStorageKey)
}

export function saveSession(rawConfig) {
  const cfg = normalizeRoomConfig(rawConfig)
  if (!cfg) return
  safeSession.set(
    sessionStorageKey,
    JSON.stringify({
      room: cfg.room,
      pass: cfg.pass,
      ...(cfg.privateTopic ? { privateTopic: true } : {}),
      ...(cfg.publicTransport !== 'auto' ? { publicTransport: cfg.publicTransport } : {}),
      ...(cfg.mode === 'manual' ? { mode: 'manual' } : {}),
      ...(cfg.relay ? { relay: cfg.relay } : {}),
      ...(cfg.wsUrl ? { wsUrl: cfg.wsUrl } : {}),
      ...(cfg.turnUrl ? { turnUrl: cfg.turnUrl, turnKey: cfg.turnKey } : {})
    })
  )
}

export function loadSession() {
  const raw = safeSession.get(sessionStorageKey)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    const normalized = normalizeRoomConfig(parsed)
    if (!normalized) {
      clearSession()
      return null
    }
    return normalized
  } catch {
    clearSession()
    return null
  }
}
