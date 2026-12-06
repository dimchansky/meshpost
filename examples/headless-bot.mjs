// Headless Node.js 22+ / Bun / Deno peer using injected RTCPeerConnection (werift).
// Usage:
//   npm install @dimchansky/meshpost werift
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws my-secret
import { RTCPeerConnection } from 'werift'
import { joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createIdentity } from '@dimchansky/meshpost/identity'

const roomName = process.argv[2] || 'meshpost-bot-demo'
const wsUrl = process.argv[3] || 'ws://127.0.0.1:4173/ws'
const password = process.argv[4] || undefined

// Generate a non-extractable ECDSA P-256 identity so remote peers can verify room.peerUserId(id).
const identity = await createIdentity({ extractable: false })

const room = joinRoom(roomName, {
  ...(password ? { password } : {}),
  identity,
  RTCPeerConnection,
  // Node.js 22+, Bun, and Deno provide global WebSocket; pass { WebSocket } on older runtimes.
  signaling: wsSignaling(wsUrl)
})

const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
const ping = createRpc(room, 'ping')

room.onSignalingChange((state, reason) => {
  console.log(`[signaling] ${state}${reason ? ` (${reason})` : ''}`)
})

room.onPeerJoin((peerId) => {
  const verified = room.peerUserId(peerId)
  console.log(`[join] ${peerId}${verified ? ` (verified ${verified.slice(0, 12)}…)` : ''}`)
  chat.send(`Hello from headless bot (${identity.userId.slice(0, 8)})!`, { to: peerId })
})

room.onPeerLeave((peerId) => {
  console.log(`[leave] ${peerId}`)
})

room.onError((err) => {
  console.error(`[error] ${err.code}: ${err.message}`)
})

chat.onMessage((from, text) => {
  console.log(`[chat] ${from.slice(0, 8)}: ${text}`)
  chat.send(`echo: ${text}`, { to: from })
})

ping.handle((_from, payload) => ({
  pong: true,
  botId: room.id,
  userId: identity.userId,
  received: payload ?? null,
  at: Date.now()
}))

console.log(
  `Bot ${room.id.slice(0, 8)} (userId ${identity.userId.slice(0, 12)}…) joining "${roomName}" via ${wsUrl}`
)

const shutdown = () => {
  console.log('Leaving room…')
  room.leave()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
