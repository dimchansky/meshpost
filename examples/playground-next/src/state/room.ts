// Room lifecycle store: one place that owns the MeshSession and exposes it to the UI as signals.

import { computed, signal } from '@preact/signals'
import type { PublicTransportEvent } from '@dimchansky/meshpost/public'
import type { SignalingState } from '@dimchansky/meshpost/signaling'
import { connectMesh, type MeshHandlers, type MeshSession } from '../lib/mesh'
import type { PresencePayload } from '../lib/payloads'
import { clearSession, saveSession, type RoomConfig } from '../lib/session'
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

export const transportSummary = computed(() => summarizeTransports(transports.value))

export const statusText = computed(() => {
  const count = peers.value.length
  if (count > 0) return 'Connected peers: ' + count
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
const hooks: RoomHandlerHooks[] = []
export function addRoomHooks(h: RoomHandlerHooks): void {
  hooks.push(h)
}
type Handler<K extends keyof MeshHandlers> = NonNullable<MeshHandlers[K]>
function emit<K extends keyof MeshHandlers>(key: K, ...args: Parameters<Handler<K>>): void {
  for (const h of hooks) {
    const fn = h[key] as ((...a: Parameters<Handler<K>>) => void) | undefined
    fn?.(...args)
  }
}

function syncPeers(mesh: MeshSession): void {
  peers.value = [...mesh.peers]
}

export interface JoinParams {
  config: RoomConfig
  name: string
}

export function joinRoomSession({ config, name }: JoinParams): MeshSession {
  transports.value = new Map()
  presenceByPeer.value = new Map()
  signalingState.value = 'connecting'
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
    onChat: (from, payload) => emit('onChat', from, payload),
    onDirect: (from, payload) => emit('onDirect', from, payload),
    onFile: (from, bytes) => emit('onFile', from, bytes),
    onFileProgress: (from, progress) => emit('onFileProgress', from, progress),
    onManualOutgoing: (peerId, text) => emit('onManualOutgoing', peerId, text),
    onTransportChange(event) {
      const map = new Map(transports.value)
      map.set(transportKey(event), event)
      transports.value = map
    }
  }
  mesh = connectMesh(
    {
      roomName: config.room,
      password: config.pass,
      privateTopic: config.privateTopic,
      publicTransport: config.publicTransport,
      useManual: config.mode === 'manual',
      relayUrl: config.relay,
      wsUrl: config.wsUrl || undefined,
      initialPresence
    },
    handlers
  )
  session.value = mesh
  activeConfig.value = config
  signalingState.value = mesh.signalingState
  syncPeers(mesh)
  saveSession(config)
  phase.value = 'room'
  return mesh
}

export function leaveRoomSession(): void {
  const mesh = session.value
  session.value = null
  clearSession()
  mesh?.leave()
  peers.value = []
  activeConfig.value = null
  phase.value = 'setup'
}
