// Headless Node.js 22+ / Bun / Deno peer using injected RTCPeerConnection (werift).
//
// Security note: avoid passing room secrets as CLI arguments (process.argv is visible in shell
// history and process listings like `ps`). Prefer --password-stdin, --password-file, or
// --generate-secret.
//
// Usage:
//   npm install @dimchansky/meshpost werift
//   # 1. Generate a fresh 128-bit room secret and print it once:
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --generate-secret
//   # 2. Pass an existing secret safely via stdin:
//   printf '%s' "$ROOM_SECRET" | node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --password-stdin
//   # 3. Or read from a 0600 file:
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --password-file ./room.secret
//   # 4. Explicit open (unencrypted) demo room:
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --open
import { readFileSync } from 'node:fs'
import { RTCPeerConnection } from 'werift'
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createIdentity } from '@dimchansky/meshpost/identity'

const args = process.argv.slice(2)
const roomName = args[0] && !args[0].startsWith('--') ? args[0] : 'meshpost-bot-demo'
const wsUrl = args[1] && !args[1].startsWith('--') ? args[1] : 'ws://127.0.0.1:4173/ws'

const hasFlag = (flag) => args.includes(flag)
const getFlagValue = (flag) => {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

async function resolveRoomSecret() {
  if (hasFlag('--open')) return undefined

  if (hasFlag('--generate-secret')) {
    const generated = generateRoomSecret()
    console.log(`Generated 128-bit room secret (share privately with peers): ${generated}`)
    return generated
  }

  if (hasFlag('--password-stdin')) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
      .toString('utf8')
      .replace(/\r?\n$/, '')
    if (!raw || raw.trim().length === 0) {
      throw new Error('Empty room secret received on stdin')
    }
    return raw
  }

  const secretFile = getFlagValue('--password-file')
  if (secretFile !== undefined) {
    const raw = readFileSync(secretFile, 'utf8').replace(/\r?\n$/, '')
    if (!raw || raw.trim().length === 0) {
      throw new Error(`Empty room secret in file: ${secretFile}`)
    }
    return raw
  }

  // Env var fallback (still prefer --password-stdin or --password-file in shared environments).
  if (process.env.MESHPOST_ROOM_SECRET !== undefined) {
    const envSecret = process.env.MESHPOST_ROOM_SECRET
    if (!envSecret || envSecret.trim().length === 0) {
      throw new Error('MESHPOST_ROOM_SECRET is set but empty/whitespace')
    }
    return envSecret
  }

  console.error(
    'Refusing to join an open room implicitly. Provide a secret via --password-stdin, --password-file <path>, --generate-secret, MESHPOST_ROOM_SECRET, or pass --open explicitly.'
  )
  process.exit(1)
}

const password = await resolveRoomSecret()

// Generate a non-extractable ECDSA P-256 identity so remote peers can verify room.peerUserId(id).
const identity = await createIdentity({ extractable: false })

const room = joinRoom(roomName, {
  ...(password !== undefined ? { password } : {}),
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
  `Bot ${room.id.slice(0, 8)} (userId ${identity.userId.slice(0, 12)}…) joining "${roomName}" (${password ? 'protected' : 'open'}) via ${wsUrl}`
)

const shutdown = () => {
  console.log('Leaving room…')
  room.leave()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
