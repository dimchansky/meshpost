// Room lifecycle store: one place that owns the MeshSession and exposes it to the UI as signals.

import { computed, signal } from '@preact/signals'
import type { PublicTransportEvent } from '@dimchansky/meshpost/public'
import type { SignalingState } from '@dimchansky/meshpost/signaling'
import { connectMesh, type MeshHandlers, type MeshSession } from '../lib/mesh'
import type { PeerIdentity } from '@dimchansky/meshpost/identity'
import type { PresencePayload } from '../lib/payloads'
import {
  clearSession,
  loadSavedCameraDevice,
  loadSavedCameraQuality,
  loadSavedMicDevice,
  saveSession,
  type RoomConfig
} from '../lib/session'
import { summarizeTransports, transportKey } from '../lib/transports'

export type Phase = 'setup' | 'joining' | 'room'

export const phase = signal<Phase>('setup')
export const session = signal<MeshSession | null>(null)
export const activeConfig = signal<RoomConfig | null>(null)
export const peers = signal<readonly string[]>([])
export const signalingState = signal<SignalingState>('connecting')
export const transports = signal<ReadonlyMap<string, PublicTransportEvent>>(new Map())
export const presenceByPeer = signal<ReadonlyMap<string, PresencePayload>>(new Map())
export const joinError = signal('')
/** TURN relay servers were fetched and handed to the room. */
export const turnActive = signal(false)

export const transportSummary = computed(() => summarizeTransports(transports.value))

export const statusText = computed(() => {
  const count = peers.value.length
  // short enough for the room chip's narrowest name stub; the green dot says "connected"
  if (count > 0) return `${count} ${count === 1 ? 'peer' : 'peers'}`
  if (activeConfig.value?.mode === 'manual') return 'Waiting for offline code exchange'
  switch (signalingState.value) {
    case 'online':
      return 'Waiting for others to join'
    case 'offline':
      return 'Discovery offline · reconnecting…'
    default:
      return 'Connecting to discovery…'
  }
})

export const statusTone = computed<'connected' | 'waiting' | 'offline'>(() => {
  if (peers.value.length > 0) return 'connected'
  return signalingState.value === 'offline' ? 'offline' : 'waiting'
})

/** Extra handlers other stores attach (chat, canvas, people) without the room store knowing them. */
export type RoomHandlerHooks = Partial<MeshHandlers>
const hooks = new Set<RoomHandlerHooks>()
/** Attach handlers until `signal` aborts (components detach on unmount). */
export function addRoomHooks(h: RoomHandlerHooks, signal: AbortSignal): void {
  if (signal.aborted) return
  hooks.add(h)
  signal.addEventListener('abort', () => hooks.delete(h), { once: true })
}
type Handler<K extends keyof MeshHandlers> = NonNullable<MeshHandlers[K]>
function emit<K extends keyof MeshHandlers>(key: K, ...args: Parameters<Handler<K>>): void {
  for (const h of hooks) {
    const fn = h[key] as ((...a: Parameters<Handler<K>>) => void) | undefined
    fn?.(...args)
  }
}

/**
 * Room-scoped modules (canvas, chat, people) start here before the mesh connects, so no early
 * message is missed; `signal` aborts when the room is left.
 */
const starters = new Set<(signal: AbortSignal) => void>()
export function onRoomStart(start: (signal: AbortSignal) => void): void {
  starters.add(start)
}
let roomAbort: AbortController | null = null

function syncPeers(mesh: MeshSession): void {
  peers.value = [...mesh.peers]
}

export interface JoinParams {
  config: RoomConfig
  name: string
  turnConfig?: readonly RTCIceServer[] | undefined
  identity?: PeerIdentity | undefined
}

export function joinRoomSession({ config, name, turnConfig, identity }: JoinParams): MeshSession {
  // Never run two meshes: a stale one would stay connected as a ghost peer.
  if (session.peek()) leaveRoomSession({ keepSession: true })
  transports.value = new Map()
  presenceByPeer.value = new Map()
  signalingState.value = 'connecting'
  roomAbort?.abort()
  roomAbort = new AbortController()
  for (const start of starters) start(roomAbort.signal)
  const initialPresence: PresencePayload = { name, tool: 'brush', color: '#0b0b0f' }
  let mesh: MeshSession | null = null
  const handlers: MeshHandlers = {
    onSignalingChange(state) {
      signalingState.value = state
      emit('onSignalingChange', state)
    },
    onError(error) {
      emit('onError', error)
    },
    onPeerJoin(peerId) {
      if (mesh) syncPeers(mesh)
      emit('onPeerJoin', peerId)
    },
    onPeerLeave(peerId) {
      emit('onPeerLeave', peerId)
      if (mesh) syncPeers(mesh)
    },
    onPresenceChange(peerId, next) {
      const map = new Map(presenceByPeer.value)
      if (next) map.set(peerId, next)
      else map.delete(peerId)
      presenceByPeer.value = map
      emit('onPresenceChange', peerId, next)
    },
    onDraw: (from, op) => emit('onDraw', from, op),
    onSnapshot: (from, bytes) => emit('onSnapshot', from, bytes),
    onCursorChange: (from, point) => emit('onCursorChange', from, point),
    onRipple: (from, point) => emit('onRipple', from, point),
    onChat: (from, payload) => emit('onChat', from, payload),
    onDirect: (from, payload) => emit('onDirect', from, payload),
    onHistoryRequest: (from, request) => emit('onHistoryRequest', from, request),
    onHistoryBundle: (from, bytes) => emit('onHistoryBundle', from, bytes),
    onDelete: (from, payload) => emit('onDelete', from, payload),
    onFile: (from, bytes) => emit('onFile', from, bytes),
    onFileProgress: (from, progress) => emit('onFileProgress', from, progress),
    onManualOutgoing: (peerId, text) => emit('onManualOutgoing', peerId, text),
    onTransportChange(event) {
      const map = new Map(transports.value)
      map.set(transportKey(event), event)
      transports.value = map
    }
  }
  try {
    mesh = connectMesh(
      {
        roomName: config.room,
        password: config.pass,
        privateTopic: config.privateTopic,
        publicTransport: config.publicTransport,
        useManual: config.mode === 'manual',
        relayUrl: config.relay,
        wsUrl: config.wsUrl || undefined,
        initialPresence,
        turnConfig,
        identity,
        micDeviceId: loadSavedMicDevice(),
        cameraDeviceId: loadSavedCameraDevice(),
        cameraQuality: loadSavedCameraQuality()
      },
      handlers
    )
  } catch (error) {
    // e.g. a relay URL rejected by pickSignaling: undo the room-scoped setup the starters did.
    roomAbort.abort()
    roomAbort = null
    transports.value = new Map()
    presenceByPeer.value = new Map()
    throw error
  }
  // Record what the room actually uses (private topic needs Web Crypto and a password).
  const effective: RoomConfig = { ...config, privateTopic: mesh.privateTopic }
  session.value = mesh
  activeConfig.value = effective
  turnActive.value = Boolean(turnConfig?.length)
  signalingState.value = mesh.signalingState
  syncPeers(mesh)
  saveSession(effective)
  phase.value = 'room'
  return mesh
}

/**
 * Leave the room. `keepSession` keeps the tab's saved room so it can rejoin (page restored from
 * the back/forward cache); a user leaving clears it.
 */
export function leaveRoomSession({ keepSession = false }: { keepSession?: boolean } = {}): void {
  const mesh = session.value
  session.value = null
  if (!keepSession) clearSession()
  mesh?.leave()
  roomAbort?.abort()
  roomAbort = null
  peers.value = []
  activeConfig.value = null
  turnActive.value = false
  phase.value = 'setup'
}
