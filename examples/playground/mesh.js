// =============================================================================
// Meshpost Integration Facade
//
// This is the SINGLE file in the playground that uses @dimchansky/meshpost.
// Read this file (plus ./relay.js) to see every library API in one place:
//   - Signaling adapters & composition (publicSignaling + onTransportChange, withLocalTabs, WS, Manual)
//   - createIdentityStore() for persistent WebCrypto P-256 peer identity
//   - fetchTurnCredentials() with built-in timeout & validation
//   - joinRoom() with password encryption, verified peerUserId(), F5 session reclaim, & Trickle ICE
//   - createPeerState() for auto-hydrated peer presence & coalesced unreliable cursors
//   - createChannel() for compact binary reliable drawing & ephemeral click ripples
//   - createCodecChannel() + jsonCodec() for typed chat & direct messages
//   - createRpc() for reliable request-response P2P ping & clock-offset diagnostics
//   - createBlobChannel() for >16 KiB canvas snapshots & P2P file/image transfers
//   - createVoice() + listAudioInputs() / onAudioInputsChange() for tagged P2P voice, persistent mic switcher, & per-peer volume/mute
//   - ListenOptions ({ signal }) for one-line teardown of all subscriptions
//   - room.onError() structured diagnostics & room.getStats() link metrics
// =============================================================================

// Uses granular `@dimchansky/meshpost/<subpath>` exports (importmap & tree-shaking ready):
import { createBlobChannel } from '@dimchansky/meshpost/blob'
import { createChannel, createCodecChannel, jsonCodec } from '@dimchansky/meshpost/channel'
import { withLocalTabs } from '@dimchansky/meshpost/combine'
import { createIdentityStore } from '@dimchansky/meshpost/identity'
import { manualSignaling } from '@dimchansky/meshpost/manual'
import { publicSignaling } from '@dimchansky/meshpost/public'
import { joinRoom } from '@dimchansky/meshpost/room'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createPeerState } from '@dimchansky/meshpost/state'
import { fetchTurnCredentials } from '@dimchansky/meshpost/turn'
import { createVoice, listAudioInputs, onAudioInputsChange } from '@dimchansky/meshpost/voice'
import { wsSignaling } from '@dimchansky/meshpost/ws'
import {
  cursorCodec,
  isChatPayload,
  isPingRequest,
  isPingResponse,
  isPresencePayload
} from './codec.js'
import { autoSignaling, observeLocalAdapter } from './relay.js'
import {
  canEncryptSignaling,
  isLocalHost,
  loadSavedMicDevice,
  validateRelayUrl
} from './session.js'

export { createIdentityStore, fetchTurnCredentials, listAudioInputs, onAudioInputsChange }
export const maxFileBytes = 8 * 1024 * 1024
const hostedOrigin = 'https://dimchansky.github.io'
const hostedWsRelays = ['wss://meshpost-ws-relay.dimchansky.workers.dev/ws']

function buildPublicSignaling({
  publicTransport,
  effectivePrivateTopic,
  customRelayUrl,
  localTabs = true,
  wsUrls = [],
  wsEncrypt = true,
  onTransportChange
}) {
  if (customRelayUrl) {
    const validated = validateRelayUrl(customRelayUrl)
    return publicSignaling({
      localTabs,
      privateTopic: effectivePrivateTopic,
      mqtt: publicTransport === 'nostr' ? false : [validated],
      nostr: publicTransport === 'nostr' ? [validated] : false,
      ...(onTransportChange ? { onTransportChange } : {})
    })
  }
  return publicSignaling({
    wsUrls: publicTransport === 'auto' ? wsUrls : [],
    wsEncrypt,
    localTabs,
    privateTopic: effectivePrivateTopic,
    mqtt: publicTransport !== 'nostr',
    nostr: publicTransport !== 'mqtt',
    ...(onTransportChange ? { onTransportChange } : {})
  })
}

function pickSignaling({
  useManual,
  relayUrl,
  wsUrl,
  password,
  privateTopic,
  publicTransport,
  onManualOutgoing,
  onTransportChange
}) {
  if (useManual) {
    const manual = manualSignaling(onManualOutgoing)
    return { signaling: manual.signaling, manual, effectivePrivateTopic: false }
  }
  const canEncrypt = canEncryptSignaling()
  const effectivePrivateTopic = Boolean(privateTopic && password && canEncrypt)
  if (wsUrl) {
    const validatedWs = validateRelayUrl(wsUrl)
    const ws = observeLocalAdapter(
      wsSignaling(validatedWs, {
        encrypt: canEncrypt,
        privateTopic: effectivePrivateTopic
      }),
      'ws',
      onTransportChange,
      validatedWs
    )
    return { signaling: withLocalTabs(ws), manual: undefined, effectivePrivateTopic }
  }
  if (relayUrl) {
    return {
      signaling: buildPublicSignaling({
        publicTransport,
        effectivePrivateTopic,
        customRelayUrl: relayUrl,
        localTabs: false,
        onTransportChange
      }),
      manual: undefined,
      effectivePrivateTopic
    }
  }
  if (location.protocol === 'file:') {
    return {
      signaling: buildPublicSignaling({
        publicTransport,
        effectivePrivateTopic,
        localTabs: false,
        onTransportChange
      }),
      manual: undefined,
      effectivePrivateTopic
    }
  }
  if (!isLocalHost(location.hostname)) {
    return {
      signaling: buildPublicSignaling({
        publicTransport,
        effectivePrivateTopic,
        wsUrls: location.origin === hostedOrigin ? hostedWsRelays : [],
        wsEncrypt: canEncrypt,
        onTransportChange
      }),
      manual: undefined,
      effectivePrivateTopic
    }
  }
  if (publicTransport === 'nostr' || publicTransport === 'mqtt') {
    return {
      signaling: buildPublicSignaling({
        publicTransport,
        effectivePrivateTopic,
        wsEncrypt: canEncrypt,
        onTransportChange
      }),
      manual: undefined,
      effectivePrivateTopic
    }
  }
  return {
    signaling: autoSignaling({
      encrypt: canEncrypt,
      privateTopic: effectivePrivateTopic,
      onTransportChange
    }),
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
    publicTransport,
    useManual,
    relayUrl,
    wsUrl,
    turnConfig,
    identity,
    initialPresence
  } = config
  const abort = new AbortController()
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
    ...(turnConfig ? { turnConfig } : {}),
    ...(identity ? { identity } : {}),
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
  const savedMicDevice = loadSavedMicDevice()
  const voice = createVoice(room, {
    ...(savedMicDevice ? { deviceId: savedMicDevice } : {}),
    fallbackToDefaultOnNotFound: true
  })

  // 3. Bind every subscription to one AbortController for clean, leak-free teardown.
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
