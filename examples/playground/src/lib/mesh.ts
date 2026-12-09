// =============================================================================
// meshpost integration facade: start here to see every room primitive wired in one place.
//   - joinRoom() with password E2E encryption, verified identities, F5 reclaim
//   - createPeerState() for auto-hydrated presence
//   - createCodecChannel() for chat and direct messages
//   - createBlobChannel() for files and images larger than one 16 KiB packet
//   - createRpc() for request/response ping with clock-offset diagnostics
//   - createVoice() for voice with mic device switching, per-peer volume and mute
// Every subscription is bound to one AbortController, so leave() is a one-liner.
// =============================================================================

import {
  createBlobChannel,
  type BlobProgress,
  type BlobSendStatus
} from '@dimchansky/meshpost/blob'
import { createCodecChannel, jsonCodec } from '@dimchansky/meshpost/channel'
import type { PeerIdentity } from '@dimchansky/meshpost/identity'
import type { ManualSignaling } from '@dimchansky/meshpost/manual'
import type { PublicTransportEvent } from '@dimchansky/meshpost/public'
import {
  joinRoom,
  type PeerStats,
  type RoomError,
  type SendResult
} from '@dimchansky/meshpost/room'
import { createRpc } from '@dimchansky/meshpost/rpc'
import type { SignalingState } from '@dimchansky/meshpost/signaling'
import { createPeerState, type PeerState } from '@dimchansky/meshpost/state'
import { createVoice, type Voice } from '@dimchansky/meshpost/voice'
import {
  isChatPayload,
  isPingRequest,
  isPingResponse,
  isPresencePayload,
  maxFileBytes,
  type ChatPayload,
  type PingResponse,
  type PresencePayload
} from './payloads'
import { drawCodec, maxSnapshotBytes, pointCodec, type DrawOp, type Point } from './canvas/codec'
import { pickSignaling } from './relay'
import type { PublicTransport } from './session'

export interface MeshConfig {
  roomName: string
  password: string
  privateTopic: boolean
  publicTransport: PublicTransport
  useManual: boolean
  relayUrl?: string | undefined
  wsUrl?: string | undefined
  turnConfig?: readonly RTCIceServer[] | undefined
  identity?: PeerIdentity | undefined
  micDeviceId?: string | null | undefined
  initialPresence: PresencePayload
}

export interface MeshHandlers {
  onSignalingChange(state: SignalingState): void
  onError(error: RoomError): void
  onPeerJoin(peerId: string): void
  onPeerLeave(peerId: string): void
  onPresenceChange(peerId: string, next: PresencePayload | undefined): void
  onChat(from: string, payload: ChatPayload): void
  onDirect(from: string, payload: ChatPayload): void
  onFile(from: string, bytes: Uint8Array): void
  onFileProgress(from: string, progress: BlobProgress): void
  onDraw(from: string, op: DrawOp): void
  onSnapshot(from: string, bytes: Uint8Array): void
  onCursorChange(from: string, point: Point | undefined): void
  onRipple(from: string, point: Point): void
  onManualOutgoing?(peerId: string, text: string): void
  onTransportChange?(event: PublicTransportEvent): void
}

export interface MeshSession {
  readonly id: string
  readonly userId: string | null
  readonly peers: readonly string[]
  readonly signalingState: SignalingState
  readonly manual: ManualSignaling | undefined
  readonly privateTopic: boolean
  readonly voice: Voice
  readonly presence: PeerState<PresencePayload>
  readonly cursors: PeerState<Point>
  readonly maxDrawPayloadBytes: number
  /** Best-effort broadcast; never throws (a closed room just drops the op). */
  sendDraw(op: DrawOp): void
  sendSnapshot(bytes: Uint8Array, to: string): Promise<unknown>
  sendRipple(point: Point): void
  peerUserId(peerId: string): string | null
  getStats(peerId: string): Promise<PeerStats | null>
  pingPeer(peerId: string, options?: { signal?: AbortSignal }): Promise<PingResponse>
  sendChat(text: string): ReadonlyMap<string, SendResult>
  sendDirect(text: string, to: string): ReadonlyMap<string, SendResult>
  sendFile(
    bytes: Uint8Array,
    options?: { to?: string; onProgress?: (peerId: string, sent: number, total: number) => void }
  ): Promise<ReadonlyMap<string, BlobSendStatus>>
  leave(): void
}

export function connectMesh(config: MeshConfig, handlers: MeshHandlers): MeshSession {
  const abort = new AbortController()
  const listen = { signal: abort.signal }
  const { onTransportChange } = handlers

  const { signaling, manual, effectivePrivateTopic } = pickSignaling({
    useManual: config.useManual,
    relayUrl: config.relayUrl,
    wsUrl: config.wsUrl,
    password: config.password,
    privateTopic: config.privateTopic,
    publicTransport: config.publicTransport,
    onManualOutgoing: handlers.onManualOutgoing?.bind(handlers),
    onTransportChange: onTransportChange
      ? (event) => {
          if (!abort.signal.aborted) onTransportChange.call(handlers, event)
        }
      : undefined
  })

  // 1. Join the full-mesh WebRTC room.
  const room = joinRoom(config.roomName, {
    appId: 'meshpost-playground',
    signaling,
    ...(config.password ? { password: config.password } : {}),
    ...(config.turnConfig ? { turnConfig: config.turnConfig } : {}),
    ...(config.identity ? { identity: config.identity } : {}),
    handshakeTimeoutMs: config.useManual ? 180_000 : 35_000
  })

  try {
    // 2. Membership listeners go first so a departing peer's presence is still readable
    //    inside onPeerLeave (createPeerState drops it on its own leave listener).
    room.onSignalingChange((state) => handlers.onSignalingChange(state), listen)
    room.onError((error) => handlers.onError(error), listen)
    room.onPeerJoin((peerId) => handlers.onPeerJoin(peerId), listen)
    room.onPeerLeave((peerId) => handlers.onPeerLeave(peerId), listen)

    // 3. Replicated state, typed channels, blobs, RPC and voice. room.leave() closes them all.
    const presence = createPeerState(room, 'presence', {
      codec: jsonCodec(isPresencePayload),
      initial: config.initialPresence
    })
    // Canvas: world-coordinate wire format v2 (see canvas/codec.ts).
    const cursors = createPeerState(room, 'cursor2', {
      delivery: 'unreliable',
      coalesce: true,
      codec: pointCodec
    })
    const ripples = createCodecChannel(room, 'ripple2', pointCodec, { delivery: 'unreliable' })
    const draw = createCodecChannel(room, 'draw2', drawCodec, { delivery: 'reliable' })
    const snapshots = createBlobChannel(room, 'draw-snap2', { maxReceiveBytes: maxSnapshotBytes })
    const chat = createCodecChannel(room, 'chat', jsonCodec(isChatPayload), {
      delivery: 'reliable'
    })
    const direct = createCodecChannel(room, 'direct', jsonCodec(isChatPayload), {
      delivery: 'reliable'
    })
    const files = createBlobChannel(room, 'file', { maxReceiveBytes: maxFileBytes + 4096 })
    const ping = createRpc(room, 'ping', {
      timeoutMs: 4_000,
      requestCodec: jsonCodec(isPingRequest),
      responseCodec: jsonCodec(isPingResponse)
    })
    const voice = createVoice(room, {
      deviceId: config.micDeviceId ?? null,
      fallbackToDefaultOnNotFound: true
    })

    // 4. Inbound subscriptions, all bound to the same AbortController.
    presence.onChange((peerId, next) => handlers.onPresenceChange(peerId, next), listen)
    cursors.onChange((peerId, next) => handlers.onCursorChange(peerId, next), listen)
    ripples.onMessage((from, point) => handlers.onRipple(from, point), listen)
    draw.onMessage((from, op) => handlers.onDraw(from, op), listen)
    snapshots.onBlob((from, bytes) => handlers.onSnapshot(from, bytes), listen)
    chat.onMessage((from, value) => handlers.onChat(from, value), listen)
    direct.onMessage((from, value) => handlers.onDirect(from, value), listen)
    files.onProgress((from, progress) => handlers.onFileProgress(from, progress), listen)
    files.onBlob((from, bytes) => handlers.onFile(from, bytes), listen)
    ping.handle(() => ({ serverNow: Date.now() }), listen)

    return {
      get id() {
        return room.id
      },
      get userId() {
        return room.userId
      },
      get peers() {
        return room.peers
      },
      get signalingState() {
        return room.signalingState
      },
      manual,
      privateTopic: effectivePrivateTopic,
      voice,
      presence,
      cursors,
      maxDrawPayloadBytes: draw.maxPayloadBytes,
      sendDraw: (op) => void trySend(() => draw.send(op)),
      sendSnapshot: (bytes, to) => snapshots.send(bytes, { to }),
      sendRipple: (point) => void trySend(() => ripples.send(point)),
      peerUserId: (peerId) => room.peerUserId(peerId),
      getStats: (peerId) => room.getStats(peerId),
      pingPeer: (peerId, options) => ping.call(peerId, { sentAt: Date.now() }, options),
      sendChat: (text) => chat.send({ text }),
      sendDirect: (text, to) => direct.send({ text }, { to }),
      sendFile: (bytes, options = {}) =>
        files.send(bytes, {
          ...(options.to ? { to: options.to } : {}),
          ...(options.onProgress ? { onProgress: options.onProgress } : {})
        }),
      leave() {
        abort.abort()
        room.leave()
      }
    }
  } catch (error) {
    abort.abort()
    room.leave()
    throw error
  }
}

function trySend(fn: () => unknown): boolean {
  try {
    fn()
    return true
  } catch {
    return false
  }
}
