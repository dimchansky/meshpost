// Session persistence, compact #c= invite URLs, safe storage helpers, and relay URL validation.

import { decoder, encoder, sanitizeName } from './codec.js'

const sessionStorageKey = 'meshpost-session'
const turnStorageKey = 'meshpost-turn'
const micDeviceStorageKey = 'meshpost-mic-device'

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

export const canUseIdentity = canEncryptSignaling

export function generatePassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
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

function toBase64Url(text) {
  const bytes = encoder.encode(text)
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

export function encodeInvite({
  room: roomName,
  pass,
  privateTopic,
  publicTransport,
  mode,
  relay,
  wsUrl,
  turnUrl,
  turnKey
}) {
  const payload = { r: roomName }
  if (pass) {
    payload.p = pass
    if (privateTopic && mode !== 'manual') payload.pt = 1
  }
  if (mode === 'manual') payload.m = 'manual'
  else if (publicTransport === 'nostr' || publicTransport === 'mqtt') payload.tr = publicTransport
  if (relay) payload.rl = relay
  if (wsUrl && mode !== 'manual') payload.ws = wsUrl
  if (turnUrl && mode !== 'manual') {
    payload.tu = turnUrl
    if (turnKey) payload.tk = turnKey
  }
  return 'c=' + toBase64Url(JSON.stringify(payload))
}

export function decodeInvite(params) {
  if (params.has('c')) {
    const raw = params.get('c') || ''
    if (!raw || raw.length > 2048) return null
    try {
      const parsed = JSON.parse(fromBase64Url(raw))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      if (typeof parsed.r !== 'string' || parsed.r.length === 0 || parsed.r.length > 64) return null
      if (parsed.p !== undefined && (typeof parsed.p !== 'string' || parsed.p.length > 64))
        return null
      if (parsed.pt !== undefined && parsed.pt !== 1) return null
      if (parsed.m !== undefined && parsed.m !== 'manual') return null
      if (parsed.tr !== undefined && parsed.tr !== 'nostr' && parsed.tr !== 'mqtt') return null
      if (parsed.rl !== undefined && (typeof parsed.rl !== 'string' || parsed.rl.length > 256))
        return null
      if (parsed.ws !== undefined && (typeof parsed.ws !== 'string' || parsed.ws.length > 256))
        return null
      if (parsed.tu !== undefined && (typeof parsed.tu !== 'string' || parsed.tu.length > 256))
        return null
      if (parsed.tk !== undefined && (typeof parsed.tk !== 'string' || parsed.tk.length > 128))
        return null
      return {
        room: parsed.r,
        pass: parsed.p ?? '',
        hasPass: parsed.p !== undefined,
        privateTopic: Boolean(parsed.pt === 1 && parsed.p && parsed.m !== 'manual'),
        publicTransport:
          parsed.m !== 'manual' && (parsed.tr === 'nostr' || parsed.tr === 'mqtt')
            ? parsed.tr
            : 'auto',
        mode: parsed.m === 'manual' ? 'manual' : undefined,
        relay: parsed.rl || undefined,
        wsUrl: parsed.ws || '',
        hasTurn: typeof parsed.tu === 'string' && parsed.tu.length > 0,
        turnUrl: parsed.tu || '',
        turnKey: parsed.tu ? parsed.tk || '' : ''
      }
    } catch {
      return null
    }
  }
  const hasLegacy =
    params.has('room') || params.has('mode') || params.has('relay') || params.has('pass')
  if (!hasLegacy) return null
  return {
    room: params.get('room') || '',
    hasRoom: params.has('room'),
    pass: params.get('pass') || '',
    hasPass: params.has('pass'),
    privateTopic: false,
    publicTransport: 'auto',
    mode: params.get('mode') === 'manual' ? 'manual' : undefined,
    relay: params.get('relay') || undefined,
    wsUrl: '',
    hasTurn: false,
    turnUrl: '',
    turnKey: ''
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

export function saveSession(session) {
  safeSession.set(sessionStorageKey, JSON.stringify(session))
}

export function loadSession() {
  const raw = safeSession.get(sessionStorageKey)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.room !== 'string' ||
      parsed.room.length === 0 ||
      parsed.room.length > 64 ||
      typeof parsed.pass !== 'string' ||
      parsed.pass.length > 64 ||
      (parsed.privateTopic !== undefined && typeof parsed.privateTopic !== 'boolean') ||
      (parsed.publicTransport !== undefined &&
        parsed.publicTransport !== 'auto' &&
        parsed.publicTransport !== 'nostr' &&
        parsed.publicTransport !== 'mqtt') ||
      (parsed.mode !== undefined && parsed.mode !== 'manual') ||
      (parsed.relay !== undefined && typeof parsed.relay !== 'string') ||
      (parsed.wsUrl !== undefined &&
        (typeof parsed.wsUrl !== 'string' || parsed.wsUrl.length > 256)) ||
      (parsed.turnUrl !== undefined &&
        (typeof parsed.turnUrl !== 'string' || parsed.turnUrl.length > 256)) ||
      (parsed.turnKey !== undefined &&
        (typeof parsed.turnKey !== 'string' || parsed.turnKey.length > 128))
    ) {
      clearSession()
      return null
    }
    return {
      room: parsed.room,
      pass: parsed.pass,
      ...(parsed.privateTopic && parsed.pass && parsed.mode !== 'manual'
        ? { privateTopic: true }
        : {}),
      ...(parsed.mode !== 'manual' &&
      (parsed.publicTransport === 'nostr' || parsed.publicTransport === 'mqtt')
        ? { publicTransport: parsed.publicTransport }
        : {}),
      ...(parsed.mode === 'manual' ? { mode: 'manual' } : {}),
      ...(parsed.relay ? { relay: parsed.relay } : {}),
      ...(parsed.wsUrl ? { wsUrl: parsed.wsUrl } : {}),
      ...(parsed.turnUrl ? { turnUrl: parsed.turnUrl, turnKey: parsed.turnKey || '' } : {})
    }
  } catch {
    clearSession()
    return null
  }
}
