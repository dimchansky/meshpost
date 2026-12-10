// Canonical RoomConfig normalization, compact #c= invites (plus legacy #room= params),
// saved session / name / mic / TURN settings, and relay URL validation. No DOM.
import type { CameraQuality } from '@dimchansky/meshpost/camera'
import { decoder, encoder, sanitizeName } from './format'
import { safeLocal, safeSession, storageKeys } from './storage'

export const roomNamePattern = /^[a-zA-Z0-9_-]{1,64}$/

export type PublicTransport = 'auto' | 'nostr' | 'mqtt'

/** The 9-field room configuration shared by the join form, invites, and the saved session. */
export interface RoomConfig {
  room: string
  pass: string
  privateTopic: boolean
  publicTransport: PublicTransport
  mode?: 'manual'
  relay?: string
  wsUrl: string
  turnUrl: string
  turnKey: string
}

export interface DecodedInvite extends RoomConfig {
  hasRoom: boolean
  hasPass: boolean
  hasTurn: boolean
}

export function validateRoomName(name: unknown): string {
  if (typeof name !== 'string' || !roomNamePattern.test(name)) {
    throw new Error('Room name must be 1 to 64 letters, digits, hyphens, or underscores')
  }
  return name
}

export function randomRoomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function canEncryptSignaling(): boolean {
  return Boolean(globalThis.crypto?.subtle)
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(encoded: string): string {
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return decoder.decode(bytes)
}

/** 128-bit random secret, base64url (22 chars). */
export function generatePassword(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))
}

export function isLocalHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  )
}

export function loadSavedMicDevice(): string | null {
  const raw = safeLocal.get(storageKeys.micDevice)
  return typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 256 ? raw : null
}

export function saveMicDevice(deviceId: string | null): void {
  if (typeof deviceId === 'string' && deviceId.trim().length > 0 && deviceId.length <= 256) {
    safeLocal.set(storageKeys.micDevice, deviceId)
  } else {
    safeLocal.remove(storageKeys.micDevice)
  }
}

export function loadSavedCameraDevice(): string | null {
  const raw = safeLocal.get(storageKeys.cameraDevice)
  return typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 256 ? raw : null
}

export function saveCameraDevice(deviceId: string | null): void {
  if (typeof deviceId === 'string' && deviceId.trim().length > 0 && deviceId.length <= 256) {
    safeLocal.set(storageKeys.cameraDevice, deviceId)
  } else {
    safeLocal.remove(storageKeys.cameraDevice)
  }
}

export const cameraQualities: readonly CameraQuality[] = ['auto', '360p', '720p', '1080p']
export const defaultCameraQuality: CameraQuality = '720p'

/** The saved quality, or the default for a missing or unknown value (never throws). */
export function loadSavedCameraQuality(): CameraQuality {
  const raw = safeLocal.get(storageKeys.cameraQuality)
  return cameraQualities.find((q) => q === raw) ?? defaultCameraQuality
}

export function saveCameraQuality(quality: CameraQuality): void {
  if (cameraQualities.includes(quality)) safeLocal.set(storageKeys.cameraQuality, quality)
}

export function loadStatsShown(): boolean {
  // The camera build's key for the old Video stats panel; nothing reads it any more.
  safeLocal.remove('meshpost-video-stats')
  return safeLocal.get(storageKeys.stats) === '1'
}

export function saveStatsShown(shown: boolean): void {
  if (shown) safeLocal.set(storageKeys.stats, '1')
  else safeLocal.remove(storageKeys.stats)
}

export function loadSavedName(): string {
  return sanitizeName(safeLocal.get(storageKeys.name) || '')
}

export function saveName(name: string): void {
  if (name) safeLocal.set(storageKeys.name, name)
  else safeLocal.remove(storageKeys.name)
}

function optionalString(value: unknown, max: number): string | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length > max) return null
  return value
}

/**
 * Validate and normalize a RoomConfig. Returns `null` when any present field violates its
 * type or length invariant (callers treat that as a corrupted invite or session).
 */
export function normalizeRoomConfig(
  raw: unknown,
  { requireRoom = true }: { requireRoom?: boolean } = {}
): RoomConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const room = r.room ?? ''
  if (typeof room !== 'string') return null
  if (requireRoom ? !roomNamePattern.test(room) : room.length > 0 && !roomNamePattern.test(room)) {
    return null
  }

  if (r.pass !== undefined && typeof r.pass !== 'string') return null
  const pass = (r.pass as string | undefined) ?? ''
  if (pass.length > 64) return null
  if (pass.length > 0 && pass.trim().length === 0) return null

  const rawMode = r.mode
  if (rawMode !== undefined && rawMode !== null && rawMode !== '' && rawMode !== 'manual') {
    return null
  }
  const isManual = rawMode === 'manual'

  const rawPrivateTopic = r.privateTopic
  if (rawPrivateTopic !== undefined && typeof rawPrivateTopic !== 'boolean') return null
  if (rawPrivateTopic === true && !isManual && pass.length === 0) return null

  const rawTransport = r.publicTransport
  if (
    rawTransport !== undefined &&
    rawTransport !== 'auto' &&
    rawTransport !== 'nostr' &&
    rawTransport !== 'mqtt'
  ) {
    return null
  }

  const rawRelay = optionalString(r.relay, 256)
  const rawWsUrl = optionalString(r.wsUrl, 256)
  const rawTurnUrl = optionalString(r.turnUrl, 256)
  const rawTurnKey = optionalString(r.turnKey, 128)
  if (rawRelay === null || rawWsUrl === null || rawTurnUrl === null || rawTurnKey === null) {
    return null
  }
  const relay = rawRelay && rawRelay.length > 0 ? rawRelay : undefined
  const wsUrl = !isManual && rawWsUrl !== undefined ? rawWsUrl : ''
  const turnUrl = !isManual && rawTurnUrl !== undefined ? rawTurnUrl : ''
  const turnKey = turnUrl && rawTurnKey !== undefined ? rawTurnKey : ''

  return {
    room,
    pass,
    privateTopic: Boolean(rawPrivateTopic && pass && !isManual),
    publicTransport:
      !isManual && (rawTransport === 'nostr' || rawTransport === 'mqtt') ? rawTransport : 'auto',
    ...(isManual ? { mode: 'manual' as const } : {}),
    ...(relay ? { relay } : {}),
    wsUrl,
    turnUrl,
    turnKey
  }
}

/** Compact invite fragment `c=<base64url(JSON)>` with short keys r/p/pt/m/tr/rl/ws/tu/tk. */
export function encodeInvite(rawConfig: unknown): string {
  const cfg = normalizeRoomConfig(rawConfig)
  if (!cfg) throw new Error('Invalid room configuration')
  const payload: Record<string, string | number> = { r: cfg.room }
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

/** Parse `#c=` (or legacy `#room=&pass=&mode=&relay=`) params. `null` = no invite or corrupted. */
export function decodeInvite(params: URLSearchParams): DecodedInvite | null {
  if (params.has('c')) {
    const raw = params.get('c') || ''
    if (!raw || raw.length > 2048) return null
    try {
      const parsed: unknown = JSON.parse(fromBase64Url(raw))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const p = parsed as Record<string, unknown>
      if (p.pt !== undefined && p.pt !== 1) return null
      const hasPassKey = Object.prototype.hasOwnProperty.call(p, 'p')
      if (hasPassKey && (typeof p.p !== 'string' || p.p.trim().length === 0)) return null
      if (p.pt === 1 && (!hasPassKey || p.m === 'manual')) return null
      const normalized = normalizeRoomConfig({
        room: p.r,
        pass: hasPassKey ? p.p : undefined,
        privateTopic: p.pt === 1,
        publicTransport: p.tr,
        mode: p.m,
        relay: p.rl,
        wsUrl: p.ws,
        turnUrl: p.tu,
        turnKey: p.tk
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

export interface SavedTurn {
  url: string
  key: string
}

export function clearSavedTurn(): void {
  safeLocal.remove(storageKeys.turn)
}

export function saveTurnSettings(url: string, key: string): void {
  if (url) safeLocal.set(storageKeys.turn, JSON.stringify({ url, key }))
  else clearSavedTurn()
}

export function loadSavedTurn(): SavedTurn | null {
  const raw = safeLocal.get(storageKeys.turn)
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    const p = parsed as Record<string, unknown> | null
    if (
      !p ||
      typeof p !== 'object' ||
      typeof p.url !== 'string' ||
      p.url.length === 0 ||
      p.url.length > 256 ||
      typeof p.key !== 'string' ||
      p.key.length > 128
    ) {
      clearSavedTurn()
      return null
    }
    return { url: p.url, key: p.key }
  } catch {
    clearSavedTurn()
    return null
  }
}

export function validateRelayUrl(raw: string): string {
  let parsed: URL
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

export function clearSession(): void {
  safeSession.remove(storageKeys.session)
}

export function saveSession(rawConfig: unknown): void {
  const cfg = normalizeRoomConfig(rawConfig)
  if (!cfg) return
  safeSession.set(
    storageKeys.session,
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

export function loadSession(): RoomConfig | null {
  const raw = safeSession.get(storageKeys.session)
  if (!raw) return null
  try {
    const normalized = normalizeRoomConfig(JSON.parse(raw))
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
