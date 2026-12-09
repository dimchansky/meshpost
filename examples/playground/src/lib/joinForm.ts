// Pure join-form model (no DOM, no storage): fill the form from an invite, a saved session or
// defaults; validate it into a RoomConfig; and describe it. Unit-tested; JoinScreen and the
// join store wire it up.
import { sanitizeName } from './format'
import {
  normalizeRoomConfig,
  validateRelayUrl,
  validateRoomName,
  type DecodedInvite,
  type PublicTransport,
  type RoomConfig,
  type SavedTurn
} from './session'

export interface JoinFormState {
  name: string
  room: string
  pass: string
  /** The user's preference; only applies when a password is set and not in offline mode. */
  privateTopic: boolean
  publicTransport: PublicTransport
  wsUrl: string
  turnUrl: string
  turnKey: string
  rememberTurn: boolean
  manual: boolean
  /** Relay override from an invite (not editable in the form). */
  relay: string | null
}

export interface FillOptions {
  name: string
  /** Web Crypto available (HTTPS or localhost). */
  secure: boolean
  /** Generate a strong password when the source has none (new rooms only). */
  generatePassword: (() => string) | null
  randomRoom: () => string
  /** Remembered TURN settings, used only when the source doesn't carry TURN. */
  savedTurn: SavedTurn | null
}

export interface FillResult {
  form: JoinFormState
  /** Fail closed: a password-protected room can't be joined without Web Crypto. */
  blocked: string | null
}

export const insecureBlockedMessage =
  'This password-protected room requires HTTPS or localhost (Web Crypto API is unavailable). Cannot join without encryption.'

export function fillForm(source: RoomConfig | DecodedInvite | null, o: FillOptions): FillResult {
  const manual = source?.mode === 'manual'
  const hasPassField = source && 'hasPass' in source ? source.hasPass : Boolean(source?.pass)
  let pass = ''
  let blocked: string | null = null
  if (source?.pass) {
    pass = source.pass
    if (!o.secure) blocked = insecureBlockedMessage
  } else if (!hasPassField && o.generatePassword && !manual && o.secure) {
    pass = o.generatePassword()
  }
  // TURN travels as a (url, key) pair: an invite's pair is never mixed with a remembered key.
  // Remembered settings fill in only for a new room of your own: joining someone's invite (or
  // restoring a session) must not pull your access key into that room's invite links.
  const turn = source?.turnUrl
    ? { url: source.turnUrl, key: source.turnKey }
    : !source
      ? o.savedTurn
      : null
  const rememberTurn = Boolean(
    turn && o.savedTurn && o.savedTurn.url === turn.url && o.savedTurn.key === turn.key
  )
  return {
    blocked,
    form: {
      name: o.name,
      room: source?.room || o.randomRoom(),
      pass,
      privateTopic: source && source.pass && !manual ? source.privateTopic : true,
      publicTransport: manual ? 'auto' : (source?.publicTransport ?? 'auto'),
      wsUrl: manual ? '' : (source?.wsUrl ?? ''),
      turnUrl: manual ? '' : (turn?.url ?? ''),
      turnKey: manual ? '' : (turn?.key ?? ''),
      rememberTurn: !manual && rememberTurn,
      manual,
      relay: source?.relay ?? null
    }
  }
}

/** Whether the private-topic checkbox is meaningful right now. */
export function privateTopicAllowed(f: JoinFormState, secure: boolean): boolean {
  return !f.manual && secure && f.pass.length > 0 && f.pass.trim().length > 0
}

/** "Advanced · configured" when anything differs from the defaults. */
export function advancedConfigured(f: JoinFormState, secure: boolean): boolean {
  return (
    Boolean(f.relay) ||
    (privateTopicAllowed(f, secure) && !f.privateTopic) ||
    f.publicTransport !== 'auto' ||
    f.turnUrl.trim().length > 0 ||
    f.wsUrl.trim().length > 0
  )
}

export interface JoinRequest {
  config: RoomConfig
  name: string
  rememberTurn: boolean
}

/** Validate the form into a join request; throws an Error with a user-facing message. */
export function buildJoinRequest(f: JoinFormState, secure: boolean): JoinRequest {
  const room = validateRoomName(f.room.trim())
  const pass = f.pass // exact string: both sides must derive the same keys
  if (pass.length > 0 && pass.trim().length === 0) {
    throw new Error('Password cannot be only spaces. Clear it or type a real password.')
  }
  if (pass && !secure) {
    throw new Error('Password-protected rooms require HTTPS or localhost (Web Crypto API).')
  }
  const config = normalizeRoomConfig({
    room,
    pass,
    privateTopic: privateTopicAllowed(f, secure) && f.privateTopic,
    publicTransport: f.manual ? 'auto' : f.publicTransport,
    mode: f.manual ? 'manual' : undefined,
    relay: f.relay ?? undefined,
    wsUrl: f.manual ? '' : f.wsUrl.trim(),
    turnUrl: f.manual ? '' : f.turnUrl.trim(),
    turnKey: f.manual ? '' : f.turnKey.trim()
  })
  if (!config) throw new Error('Invalid room configuration (check field lengths)')
  if (config.wsUrl) checkUrl(config.wsUrl, 'Signaling WebSocket URL')
  if (config.relay) checkUrl(config.relay, 'Relay URL')
  if (config.turnUrl) assertHttpsUrl(config.turnUrl)
  return { config, name: sanitizeName(f.name), rememberTurn: !f.manual && f.rememberTurn }
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
}

/** wss:// (or ws://localhost), no credentials or fragment: the same rule the room enforces. */
function checkUrl(raw: string, label: string): void {
  try {
    validateRelayUrl(raw)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(msg.replace(/^Relay URL/, label))
  }
}

function assertHttpsUrl(raw: string): void {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('TURN broker URL must be a valid https:// URL')
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) {
    throw new Error(
      'TURN broker URL must use https:// (an HTTPS endpoint returning { iceServers }, not a turn: URL)'
    )
  }
}

/** Badge for an invite banner or the room chip. */
export function securityBadge(c: Pick<RoomConfig, 'pass' | 'privateTopic' | 'mode'>): string {
  if (c.mode === 'manual') return 'Offline mode'
  if (!c.pass) return 'Open room'
  return c.privateTopic ? 'E2E · Private' : 'E2E encrypted'
}

/** Invite link for a joined room; null for offline mode (codes are exchanged by hand). */
export function inviteUrl(base: string, encoded: string, config: RoomConfig): string | null {
  if (config.mode === 'manual') return null
  return base.split('#')[0] + '#' + encoded
}
