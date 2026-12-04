// =============================================================================
// Meshpost Integration Facade
//
// This is the SINGLE file in the playground that uses @dimchansky/meshpost.
// Read this file (plus ./relay.js) to see every library API in one place:
//   - Signaling adapters & composition (MQTT, WebSocket, BroadcastChannel, Manual)
//   - joinRoom() with password encryption, TURN config, and Trickle ICE
//   - createChannel() for unreliable cursors & reliable drawing/chat/direct/profile
//   - createBlobChannel() for >16 KiB canvas snapshots & P2P file/image transfers
//   - ListenOptions ({ signal }) for one-line teardown of all subscriptions
//   - room.onError() structured diagnostics & room.getStats() link metrics
//   - room.addStream() / removeStream() / onPeerStream() for in-band P2P voice
// =============================================================================

// In your app: import { ... } from '@dimchansky/meshpost'
import {
  combineSignaling,
  createBlobChannel,
  createChannel,
  joinRoom,
  manualSignaling,
  mqttSignaling,
  tabSignaling,
  wsSignaling
} from '../../dist/index.js'
import { autoSignaling } from './relay.js'
import { isLocalHost, validateRelayUrl } from './session.js'

export const maxFileBytes = 8 * 1024 * 1024

function pickSignaling({ useManual, relayUrl, wsUrl, onManualOutgoing }) {
  if (useManual) {
    const manual = manualSignaling(onManualOutgoing)
    return { signaling: manual.signaling, manual }
  }
  if (wsUrl) {
    const ws = wsSignaling(validateRelayUrl(wsUrl))
    const signaling = location.protocol === 'file:' ? ws : combineSignaling(tabSignaling(), ws)
    return { signaling, manual: undefined }
  }
  if (relayUrl) {
    return { signaling: mqttSignaling({ urls: [validateRelayUrl(relayUrl)] }), manual: undefined }
  }
  if (location.protocol === 'file:') {
    return { signaling: mqttSignaling(), manual: undefined }
  }
  if (!isLocalHost(location.hostname)) {
    // Combine instant same-browser tabs with public MQTT relays for cross-device peers.
    return { signaling: combineSignaling(tabSignaling(), mqttSignaling()), manual: undefined }
  }
  return { signaling: autoSignaling(), manual: undefined }
}

/**
 * Join a Meshpost room, open all logical & chunked channels, wire every event
 * to a single AbortController, and return a clean handle for the UI layer.
 */
export function connectMesh(config, handlers) {
  const { roomName, password, useManual, relayUrl, wsUrl, turnConfig } = config
  const { signaling, manual } = pickSignaling({
    useManual,
    relayUrl,
    wsUrl,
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

  // 2. Open named logical channels & chunked blob channels over the room's links.
  const pointerChannel = createChannel(room, 'pointer', { delivery: 'unreliable' })
  const drawChannel = createChannel(room, 'draw', { delivery: 'reliable' })
  const snapshotChannel = createBlobChannel(room, 'draw-snap', {
    maxReceiveBytes: 2 * 1024 * 1024
  })
  const fileChannel = createBlobChannel(room, 'file', {
    maxReceiveBytes: maxFileBytes + 4096
  })
  const chatChannel = createChannel(room, 'chat', { delivery: 'reliable' })
  const directChannel = createChannel(room, 'direct', { delivery: 'reliable' })
  const profileChannel = createChannel(room, 'profile', { delivery: 'reliable' })

  // 3. Bind every subscription to one AbortController for clean, leak-free teardown.
  const abort = new AbortController()
  const listen = { signal: abort.signal }

  room.onSignalingChange(handlers.onSignalingChange, listen)
  room.onError(handlers.onError, listen)
  room.onPeerJoin(handlers.onPeerJoin, listen)
  room.onPeerLeave(handlers.onPeerLeave, listen)
  room.onPeerStream(handlers.onPeerStream, listen)
  room.onPeerStreamEnd(handlers.onPeerStreamEnd, listen)

  profileChannel.onPacket(handlers.onProfile, listen)
  pointerChannel.onPacket(handlers.onPointer, listen)
  drawChannel.onPacket(handlers.onDraw, listen)
  snapshotChannel.onBlob(handlers.onSnapshot, listen)
  fileChannel.onProgress(handlers.onFileProgress, listen)
  fileChannel.onBlob(handlers.onFile, listen)
  chatChannel.onPacket(handlers.onChat, listen)
  directChannel.onPacket(handlers.onDirect, listen)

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
    getStats: (peerId) => room.getStats(peerId),
    sendProfile: (bytes, to) => profileChannel.send(bytes, to ? { to } : undefined),
    sendPointer: (bytes) => pointerChannel.send(bytes),
    sendDraw: (bytes) => drawChannel.send(bytes),
    sendSnapshot: (bytes, to) => snapshotChannel.send(bytes, { to, signal: abort.signal }),
    sendFile: (bytes, { to, onProgress } = {}) =>
      fileChannel.send(bytes, {
        ...(to ? { to } : {}),
        signal: abort.signal,
        onProgress
      }),
    sendChat: (bytes) => chatChannel.send(bytes),
    sendDirect: (bytes, to) => directChannel.send(bytes, { to }),
    addStream: (stream) => room.addStream(stream),
    removeStream: (stream) => room.removeStream(stream),
    leave() {
      abort.abort()
      snapshotChannel.close()
      fileChannel.close()
      room.leave()
    }
  }
}
