// Join flow: the form (filled from an invite, the tab's saved session or defaults), the async
// join (TURN credentials, device identity) with cancel, auto-rejoin after reload and bfcache,
// device identity preview/reset, and the invite link of the joined room.
import { computed, signal } from '@preact/signals'
import { createIdentityStore, type PeerIdentity } from '@dimchansky/meshpost/identity'
import { fetchTurnCredentials } from '@dimchansky/meshpost/turn'
import {
  buildJoinRequest,
  fillForm,
  inviteUrl as makeInviteUrl,
  type JoinFormState
} from '../lib/joinForm'
import {
  canEncryptSignaling,
  clearSavedTurn,
  clearSession,
  decodeInvite,
  encodeInvite,
  generatePassword,
  loadSavedName,
  loadSavedTurn,
  loadSession,
  randomRoomSuffix,
  saveName,
  saveTurnSettings,
  type DecodedInvite,
  type RoomConfig
} from '../lib/session'
import { storageKeys } from '../lib/storage'
import { activeConfig, joinError, joinRoomSession, leaveRoomSession, phase, session } from './room'

export const secure = canEncryptSignaling()
const fresh = (): JoinFormState =>
  fillForm(null, {
    name: loadSavedName(),
    secure,
    generatePassword,
    randomRoom: () => 'room-' + randomRoomSuffix(),
    savedTurn: loadSavedTurn()
  }).form

export const form = signal<JoinFormState>(fresh())
/** Set when a protected room can't be joined here (no Web Crypto). */
export const blocked = signal<string | null>(null)
/** Guest view of an invite link (room settings collapsed behind "Edit room settings"). */
export const invite = signal<DecodedInvite | null>(null)
export const identityId = signal<string | null>(null)

export function updateForm(patch: Partial<JoinFormState>): void {
  form.value = { ...form.peek(), ...patch }
}

// ---- device identity ----
const identityStore = secure ? createIdentityStore({ key: storageKeys.identity }) : null

async function ensureIdentity(): Promise<PeerIdentity | undefined> {
  if (!identityStore) return undefined
  try {
    const id = await identityStore.load()
    identityId.value = id.userId
    return id
  } catch {
    return undefined
  }
}

/** Replace the saved device key (peers will see a new verified ID). */
export async function resetIdentity(): Promise<void> {
  if (!identityStore) return
  const id = await identityStore.rotate()
  identityId.value = id.userId
}

// ---- join ----
let joinAbort: AbortController | null = null

function applySource(source: RoomConfig | DecodedInvite | null, opts: { newRoom: boolean }): void {
  const r = fillForm(source, {
    name: loadSavedName(),
    secure,
    generatePassword: opts.newRoom ? generatePassword : null,
    randomRoom: () => 'room-' + randomRoomSuffix(),
    savedTurn: loadSavedTurn()
  })
  form.value = r.form
  blocked.value = r.blocked
  if (r.blocked) joinError.value = r.blocked
}

/** Set after leaving or cancelling, so the join screen puts focus back on Join. */
export const returnFocus = signal(false)

/**
 * Join with the current form. Errors land in `joinError`; returns once joined or failed.
 * `auto` marks an automatic rejoin (reload, back/forward cache): if it fails, the saved session
 * is dropped so a broken config doesn't retry on every load.
 */
export async function submitJoin({ auto = false }: { auto?: boolean } = {}): Promise<void> {
  if (phase.peek() !== 'setup') return
  joinError.value = ''
  const b = blocked.peek()
  if (b) {
    joinError.value = b
    return
  }
  let request
  try {
    request = buildJoinRequest(form.peek(), secure)
  } catch (error) {
    if (auto) clearSession()
    joinError.value = error instanceof Error ? error.message : String(error)
    return
  }
  const { config, name, rememberTurn } = request
  saveName(name)
  const controller = new AbortController()
  joinAbort = controller
  phase.value = 'joining'
  try {
    let turnConfig: RTCIceServer[] | undefined
    if (config.turnUrl) {
      try {
        turnConfig = await fetchTurnCredentials(config.turnUrl, {
          ...(config.turnKey ? { accessKey: config.turnKey } : {}),
          signal: controller.signal
        })
      } catch (error) {
        if (controller.signal.aborted) return
        throw new Error(
          `Could not get TURN credentials: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    if (controller.signal.aborted) return
    const identity = await ensureIdentity()
    if (controller.signal.aborted) return
    joinAbort = null // past the point of no return: cancel no longer applies
    joinRoomSession({ config, name, turnConfig, identity }) // moves to 'room'
    if (rememberTurn) saveTurnSettings(config.turnUrl, config.turnKey)
    invite.value = null
    // The invite/hash has done its job; keep the URL clean (the tab's session handles reloads).
    try {
      history.replaceState(null, '', location.pathname + location.search)
    } catch {
      // opaque origins
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      if (auto) clearSession()
      joinError.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    // Only the join that still owns the flow may reset it; a cancelled one must not touch a
    // newer join that started meanwhile.
    if (joinAbort === controller) {
      joinAbort = null
      if (phase.peek() === 'joining') phase.value = 'setup'
    } else if (!controller.signal.aborted && phase.peek() === 'joining' && !joinAbort) {
      phase.value = 'setup' // joinRoomSession threw
    }
  }
}

export function cancelJoin(): void {
  if (!joinAbort) return
  joinAbort.abort()
  joinAbort = null
  if (phase.peek() === 'joining') phase.value = 'setup'
  returnFocus.value = true
}

export function setRememberTurn(on: boolean): void {
  updateForm({ rememberTurn: on })
  if (!on) clearSavedTurn()
}

/** Leave the room (or a join in progress); the form keeps the room for a quick rejoin. */
export function leave(): void {
  cancelJoin()
  leaveRoomSession()
  returnFocus.value = true
}

/** Switch between automatic discovery and offline (text code) mode. */
export function setManual(manual: boolean): void {
  clearSession()
  const f = form.peek()
  updateForm({
    manual,
    pass: !manual && secure && f.pass.trim() === '' ? generatePassword() : f.pass
  })
}

export const inviteLink = computed(() => {
  const c = activeConfig.value
  if (!c || !session.value) return null
  try {
    return makeInviteUrl(location.href, encodeInvite(c), c)
  } catch {
    return null
  }
})

/** Read the URL fragment / saved session once at startup. */
export function initJoin(): void {
  void ensureIdentity()
  addEventListener('hashchange', () => location.reload())
  // A page frozen in the back/forward cache must not keep peers connected; when it comes back,
  // rejoin the tab's room (the saved session is kept for exactly this).
  addEventListener('pagehide', (e) => {
    if (!e.persisted) return
    if (joinAbort) cancelJoin()
    if (session.peek()) leaveRoomSession({ keepSession: true })
  })
  addEventListener('pageshow', (e) => {
    if (!e.persisted || session.peek() || phase.peek() !== 'setup') return
    const saved = loadSession()
    if (saved) {
      applySource(saved, { newRoom: false })
      void submitJoin({ auto: true })
    }
  })
  const params = new URLSearchParams(location.hash.slice(1))
  const decoded = decodeInvite(params)
  const invalid = (params.has('c') || params.has('pass')) && !decoded
  if (!decoded && !invalid) {
    const saved = loadSession()
    if (saved) {
      applySource(saved, { newRoom: false })
      void submitJoin({ auto: true })
      return
    }
  }
  if (decoded) {
    applySource(decoded, { newRoom: !decoded.hasRoom })
    invite.value = decoded.hasRoom ? decoded : null
  }
  if (invalid)
    joinError.value = 'Invalid or corrupted invite link. Check the URL or create a new room.'
}
