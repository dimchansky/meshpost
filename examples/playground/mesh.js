// =============================================================================
// Meshpost Integration Facade
//
// This is the SINGLE file in the playground that uses @dimchansky/meshpost.
// Read this file (plus ./relay.js) to see every library API in one place:
//   - Signaling adapters & composition (withLocalTabs, MQTT, WebSocket, Manual)
//   - fetchTurnCredentials() with built-in timeout & validation
//   - joinRoom() with password encryption, TURN config, and Trickle ICE
//   - createPeerState() for auto-hydrated peer presence & coalesced unreliable cursors
//   - createChannel() for compact binary reliable drawing & ephemeral click ripples
//   - createCodecChannel() + jsonCodec() for typed chat & direct messages
//   - createRpc() for reliable request-response P2P ping & clock-offset diagnostics
//   - createBlobChannel() for >16 KiB canvas snapshots & P2P file/image transfers
//   - createVoice() for headless P2P voice chat, soft-mute, & iOS autoplay unlock
//   - ListenOptions ({ signal }) for one-line teardown of all subscriptions
//   - room.onError() structured diagnostics & room.getStats() link metrics
// =============================================================================

// In your app: import { ... } from '@dimchansky/meshpost'
import {
  createBlobChannel,
  createChannel,
  createCodecChannel,
  createPeerState,
  createRpc,
  createVoice,
  fetchTurnCredentials,
  joinRoom,
  jsonCodec,
  manualSignaling,
  mqttSignaling,
  withLocalTabs,
  wsSignaling
} from '../../dist/index.js'
import {
  cursorCodec,
  isChatPayload,
  isPingRequest,
  isPingResponse,
  isPresencePayload
} from './codec.js'
import { autoSignaling } from './relay.js'
import { canEncryptSignaling, isLocalHost, validateRelayUrl } from './session.js'

export { fetchTurnCredentials }
export const maxFileBytes = 8 * 1024 * 1024

function pickSignaling({ useManual, relayUrl, wsUrl, password, privateTopic, onManualOutgoing }) {
  if (useManual) {
    const manual = manualSignaling(onManualOutgoing)
    return { signaling: manual.signaling, manual, effectivePrivateTopic: false }
  }
  const canEncrypt = canEncryptSignaling()
  const effectivePrivateTopic = Boolean(privateTopic && password && canEncrypt)
  if (wsUrl) {
    const ws = wsSignaling(validateRelayUrl(wsUrl), {
      encrypt: canEncrypt,
      privateTopic: effectivePrivateTopic
    })
    return { signaling: withLocalTabs(ws), manual: undefined, effectivePrivateTopic }
  }
  if (relayUrl) {
    return {
      signaling: mqttSignaling({
        urls: [validateRelayUrl(relayUrl)],
        privateTopic: effectivePrivateTopic
      }),
      manual: undefined,
      effectivePrivateTopic
    }
  }
  if (location.protocol === 'file:') {
    return {
      signaling: mqttSignaling({ privateTopic: effectivePrivateTopic }),
      manual: undefined,
      effectivePrivateTopic
    }
  }
  if (!isLocalHost(location.hostname)) {
    // Combine instant same-browser tabs with public MQTT relays while keeping network status accurate.
    return {
      signaling: withLocalTabs(mqttSignaling({ privateTopic: effectivePrivateTopic })),
      manual: undefined,
      effectivePrivateTopic
    }
  }
  return {
    signaling: autoSignaling({ encrypt: canEncrypt, privateTopic: effectivePrivateTopic }),
    manual: undefined,
    effectivePrivateTopic
  }
}

/**
 * Join a Meshpost room, open all logical, chunked, & voice controllers, wire every
 * event to a single AbortController, and return a clean handle for the UI layer.
 */
export function connectMesh(config, handlers) {
  const {
    roomName,
    password,
    privateTopic,
    useManual,
    relayUrl,
    wsUrl,
    turnConfig,
    initialPresence
  } = config
  const { signaling, manual, effectivePrivateTopic } = pickSignaling({
    useManual,
    relayUrl,
    wsUrl,
    password,
    privateTopic,
    onManualOutgoing: handlers.onManualOutgoing
  })

  // 1. Join the full-mesh WebRTC room.
  const room = joinRoom(roomName, {
    appId: 'meshpost-playground',
    ...(password ? { password } : {}),
    ...(turnConfig ? { turnConfig } : {}),
    signaling,
    handshakeTimeoutMs: useManual ? 180_000 : 35_000
  })

  // 2. Open replicated peer state stores, binary/typed channels, RPC, blob channels, & voice.
  const presenceState = createPeerState(room, 'presence', {
    codec: jsonCodec(isPresencePayload),
    ...(initialPresence ? { initial: initialPresence } : {})
  })
  const cursorState = createPeerState(room, 'cursor', {
    delivery: 'unreliable',
    coalesce: true,
    codec: cursorCodec
  })
  const rippleChannel = createChannel(room, 'ripple', { delivery: 'unreliable' })
  const drawChannel = createChannel(room, 'draw', { delivery: 'reliable' })
  const snapshotChannel = createBlobChannel(room, 'draw-snap', {
    maxReceiveBytes: 2 * 1024 * 1024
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
    timeoutMs: 5_000,
    requestCodec: jsonCodec(isPingRequest),
    responseCodec: jsonCodec(isPingResponse)
  })
  const voice = createVoice(room)

  // 3. Bind every subscription to one AbortController for clean, leak-free teardown.
  const abort = new AbortController()
  const listen = { signal: abort.signal }

  room.onSignalingChange(handlers.onSignalingChange, listen)
  room.onError(handlers.onError, listen)
  room.onPeerJoin(handlers.onPeerJoin, listen)
  room.onPeerLeave(handlers.onPeerLeave, listen)

  presenceState.onChange(handlers.onPresenceChange, listen)
  cursorState.onChange(handlers.onCursorChange, listen)
  rippleChannel.onPacket(handlers.onRipple, listen)
  drawChannel.onPacket(handlers.onDraw, listen)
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
    get peers() {
      return room.peers
    },
    get signalingState() {
      return room.signalingState
    },
    manual,
    voice,
    presence: presenceState,
    cursors: cursorState,
    privateTopic: effectivePrivateTopic,
    getStats: (peerId) => room.getStats(peerId),
    pingPeer: (peerId, options) => pingRpc.call(peerId, { sentAt: Date.now() }, options),
    sendRipple: (bytes) => rippleChannel.send(bytes),
    sendDraw: (bytes) => drawChannel.send(bytes),
    sendSnapshot: (bytes, to) => snapshotChannel.send(bytes, { to, signal: abort.signal }),
    sendFile: (bytes, { to, onProgress } = {}) =>
      fileChannel.send(bytes, {
        ...(to ? { to } : {}),
        signal: abort.signal,
        onProgress
      }),
    sendChat: (text) => chatChannel.send({ text }),
    sendDirect: (text, to) => directChannel.send({ text }, { to }),
    leave() {
      abort.abort()
      presenceState.close()
      cursorState.close()
      pingRpc.close()
      voice.close()
      snapshotChannel.close()
      fileChannel.close()
      room.leave()
    }
  }
}
