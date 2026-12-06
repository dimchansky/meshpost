// =============================================================================
// Meshpost Integration Facade
//
// Start here to see every @dimchansky/meshpost room primitive wired in one clean place:
//   - joinRoom() with password E2E encryption, verified peerUserId(), F5 reclaim, & Trickle ICE
//   - createPeerState() for auto-hydrated presence & coalesced unreliable cursors
//   - createCodecChannel() for binary draw (using Channel.maxPayloadBytes), ripples, chat, & DMs
//   - createRpc() for reliable request-response P2P ping & clock-offset diagnostics
//   - createBlobChannel() for >16 KiB canvas snapshots & P2P file/image transfers
//   - createVoice() + listAudioInputs() / onAudioInputsChange() for tagged P2P voice
//   - createIdentityStore() + fetchTurnCredentials() + ListenOptions ({ signal })
// =============================================================================

import { createBlobChannel } from '@dimchansky/meshpost/blob'
import { createCodecChannel, jsonCodec } from '@dimchansky/meshpost/channel'
import { createIdentityStore } from '@dimchansky/meshpost/identity'
import { joinRoom } from '@dimchansky/meshpost/room'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createPeerState } from '@dimchansky/meshpost/state'
import { fetchTurnCredentials } from '@dimchansky/meshpost/turn'
import { createVoice, listAudioInputs, onAudioInputsChange } from '@dimchansky/meshpost/voice'
import {
  cursorCodec,
  drawCodec,
  isChatPayload,
  isPingRequest,
  isPingResponse,
  isPresencePayload,
  maxSnapshotBytes
} from './codec.js'
import { pickSignaling } from './relay.js'

export { createIdentityStore, fetchTurnCredentials, listAudioInputs, onAudioInputsChange }
export const maxFileBytes = 8 * 1024 * 1024

/**
 * Join a Meshpost room, open all logical, chunked, & voice controllers, bind every
 * subscription to one AbortController, and return a clean handle for the UI layer.
 * Atomically cleans up the room if any controller setup throws.
 */
export function connectMesh(config, handlers) {
  const {
    roomName,
    password,
    privateTopic,
    publicTransport,
    useManual,
    relayUrl,
    wsUrl,
    turnConfig,
    identity,
    micDeviceId,
    initialPresence
  } = config

  const abort = new AbortController()
  const listen = { signal: abort.signal }
  const onTransportChange = handlers.onTransportChange
    ? (event) => {
        if (!abort.signal.aborted) handlers.onTransportChange(event)
      }
    : undefined

  const { signaling, manual, effectivePrivateTopic } = pickSignaling({
    useManual,
    relayUrl,
    wsUrl,
    password,
    privateTopic,
    publicTransport,
    onManualOutgoing: handlers.onManualOutgoing,
    onTransportChange
  })

  // 1. Join the full-mesh WebRTC room.
  const room = joinRoom(roomName, {
    appId: 'meshpost-playground',
    ...(password ? { password } : {}),
    turnConfig,
    identity,
    signaling,
    handshakeTimeoutMs: useManual ? 180_000 : 35_000
  })

  try {
    // 2. Register room membership listeners BEFORE createPeerState so peer presence is still
    //    readable inside onPeerLeave (e.g. to show the departing peer's display name).
    room.onSignalingChange(handlers.onSignalingChange, listen)
    room.onError(handlers.onError, listen)
    room.onPeerJoin(handlers.onPeerJoin, listen)
    room.onPeerLeave(handlers.onPeerLeave, listen)

    // 3. Open replicated peer state, typed channels, RPC, blob channels, & voice.
    //    All controllers automatically close when room.leave() is called.
    const presenceState = createPeerState(room, 'presence', {
      codec: jsonCodec(isPresencePayload),
      initial: initialPresence
    })
    const cursorState = createPeerState(room, 'cursor', {
      delivery: 'unreliable',
      coalesce: true,
      codec: cursorCodec
    })
    const rippleChannel = createCodecChannel(room, 'ripple', cursorCodec, {
      delivery: 'unreliable'
    })
    const drawChannel = createCodecChannel(room, 'draw', drawCodec, { delivery: 'reliable' })
    const snapshotChannel = createBlobChannel(room, 'draw-snap', {
      maxReceiveBytes: maxSnapshotBytes
    })
    const fileChannel = createBlobChannel(room, 'file', {
      maxReceiveBytes: maxFileBytes + 4096
    })
    const chatChannel = createCodecChannel(room, 'chat', jsonCodec(isChatPayload), {
      delivery: 'reliable'
    })
    const directChannel = createCodecChannel(room, 'direct', jsonCodec(isChatPayload), {
      delivery: 'reliable'
    })
    const pingRpc = createRpc(room, 'ping', {
      timeoutMs: 4_000,
      requestCodec: jsonCodec(isPingRequest),
      responseCodec: jsonCodec(isPingResponse)
    })
    const voice = createVoice(room, {
      deviceId: micDeviceId ?? null,
      fallbackToDefaultOnNotFound: true
    })

    // 4. Bind every module listener to the same AbortController for one-line teardown.
    presenceState.onChange(handlers.onPresenceChange, listen)
    cursorState.onChange(handlers.onCursorChange, listen)
    rippleChannel.onMessage(handlers.onRipple, listen)
    drawChannel.onMessage(handlers.onDraw, listen)
    snapshotChannel.onBlob(handlers.onSnapshot, listen)
    fileChannel.onProgress(handlers.onFileProgress, listen)
    fileChannel.onBlob(handlers.onFile, listen)
    chatChannel.onMessage(handlers.onChat, listen)
    directChannel.onMessage(handlers.onDirect, listen)
    pingRpc.handle(() => ({ serverNow: Date.now() }), listen)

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
      peerUserId: (peerId) => room.peerUserId(peerId),
      manual,
      voice,
      presence: presenceState,
      cursors: cursorState,
      privateTopic: effectivePrivateTopic,
      maxDrawPayloadBytes: drawChannel.maxPayloadBytes,
      getStats: (peerId) => room.getStats(peerId),
      pingPeer: (peerId, options) => pingRpc.call(peerId, { sentAt: Date.now() }, options),
      sendRipple: (point) => rippleChannel.send(point),
      sendDraw: (op) => drawChannel.send(op),
      sendSnapshot: (bytes, to) => snapshotChannel.send(bytes, { to }),
      sendFile: (bytes, { to, onProgress } = {}) =>
        fileChannel.send(bytes, {
          ...(to ? { to } : {}),
          onProgress
        }),
      sendChat: (text) => chatChannel.send({ text }),
      sendDirect: (text, to) => directChannel.send({ text }, { to }),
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
