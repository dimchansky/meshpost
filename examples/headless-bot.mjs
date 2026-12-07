// Headless Node.js 22+ / Bun / Deno peer using injected RTCPeerConnection (`werift@^0.29.3`).
//
// Security notes:
// - Avoid passing room secrets as CLI arguments (process.argv is visible in shell history and
//   process listings like `ps`). Prefer --password-stdin, --password-file, or --generate-secret.
// - Protected rooms require a WebRTC stack that enforces RFC 8122 DTLS certificate fingerprint
//   verification against SDP `a=fingerprint:`. `werift@0.29.3` has been experimentally verified
//   to enforce RFC 8122 in both DTLS client and server roles; older versions such as `0.22.2` do
//   NOT and are refused by this example in protected mode (see SECURITY.md).
//
// Usage:
//   npm install @dimchansky/meshpost werift@^0.29.3
//   # 1. Generate a fresh 128-bit room secret and print it once (caution: stdout may be logged):
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --generate-secret
//   # 2. Pass an existing secret safely via stdin:
//   printf '%s' "$ROOM_SECRET" | node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --password-stdin
//   # 3. Or read from a 0600 file:
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --password-file ./room.secret
//   # 4. Explicit open room (no shared-secret authentication):
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --open
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createIdentity } from '@dimchansky/meshpost/identity'

const minVerifiedWerift = [0, 29, 3]

const usage = `Usage: node examples/headless-bot.mjs [roomName] [wsUrl] <auth-flag>

Specify exactly ONE authentication source:
  --password-stdin          Read room secret from stdin (recommended for scripts)
  --password-file <path>    Read room secret from a 0600 file
  --generate-secret         Generate a 128-bit secret and print it to stdout
  --open                    Explicitly join an open room (no shared-secret auth)
  MESHPOST_ROOM_SECRET      Environment variable fallback (if no flag is set)
  --help, -h                Show this help`

function isSemverAtLeast(version, min) {
  const parts = String(version)
    .split('-')[0]
    .split('.')
    .map((n) => Number.parseInt(n, 10))
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return false
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== min[i]) return parts[i] > min[i]
  }
  return true
}

function parseCliArgs(argv, env) {
  const positionals = []
  let open = false
  let generateSecret = false
  let passwordStdin = false
  let passwordFile

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      return { help: true }
    }
    if (arg === '--open') {
      if (open) throw new Error('Duplicate flag: --open')
      open = true
    } else if (arg === '--generate-secret') {
      if (generateSecret) throw new Error('Duplicate flag: --generate-secret')
      generateSecret = true
    } else if (arg === '--password-stdin') {
      if (passwordStdin) throw new Error('Duplicate flag: --password-stdin')
      passwordStdin = true
    } else if (arg === '--password-file') {
      if (passwordFile !== undefined) throw new Error('Duplicate flag: --password-file')
      const next = argv[++i]
      if (!next || next.startsWith('-')) {
        throw new Error('Missing path value after --password-file')
      }
      passwordFile = next
    } else if (arg.startsWith('-')) {
      // Never echo unknown flags in stderr in case a user accidentally passed a secret with leading '-'.
      throw new Error('Unknown CLI option. Run with --help to see supported flags.')
    } else {
      positionals.push(arg)
    }
  }

  if (positionals.length > 2) {
    // Never echo extra positional arguments: older invocations passed the room password as arg #3.
    throw new Error(
      'Unexpected extra positional argument. Pass room secrets via --password-stdin or --password-file <path>, never as CLI arguments.'
    )
  }

  const sources = []
  if (open) sources.push('--open')
  if (generateSecret) sources.push('--generate-secret')
  if (passwordStdin) sources.push('--password-stdin')
  if (passwordFile !== undefined) sources.push('--password-file')
  if (env.MESHPOST_ROOM_SECRET !== undefined) sources.push('MESHPOST_ROOM_SECRET')

  if (sources.length === 0) {
    throw new Error(
      'Refusing to join an open room implicitly. Specify exactly one of: --password-stdin, --password-file <path>, --generate-secret, MESHPOST_ROOM_SECRET, or --open.'
    )
  }
  if (sources.length > 1) {
    throw new Error(
      `Conflicting authentication sources (${sources.join(', ')}). Specify exactly one.`
    )
  }

  return {
    help: false,
    roomName: positionals[0] ?? 'meshpost-bot-demo',
    wsUrl: positionals[1] ?? 'ws://127.0.0.1:4173/ws',
    open,
    generateSecret,
    passwordStdin,
    passwordFile
  }
}

async function resolveRoomSecret(parsed, env) {
  if (parsed.open) return undefined

  if (parsed.generateSecret) {
    const generated = generateRoomSecret()
    console.error(
      'Warning: printing generated room secret to stdout. Avoid capturing stdout in systemd, Docker, CI, or shared terminal logs.'
    )
    console.log(`Generated 128-bit room secret (share privately with peers): ${generated}`)
    return generated
  }

  if (parsed.passwordStdin) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
      .toString('utf8')
      .replace(/\r?\n$/, '')
    if (!raw || raw.trim().length === 0) {
      throw new Error('Empty or whitespace-only room secret received on stdin')
    }
    return raw
  }

  if (parsed.passwordFile !== undefined) {
    const raw = readFileSync(parsed.passwordFile, 'utf8').replace(/\r?\n$/, '')
    if (!raw || raw.trim().length === 0) {
      throw new Error('Empty or whitespace-only room secret in --password-file')
    }
    return raw
  }

  const envSecret = env.MESHPOST_ROOM_SECRET
  if (!envSecret || envSecret.trim().length === 0) {
    throw new Error('MESHPOST_ROOM_SECRET is set but empty or whitespace-only')
  }
  return envSecret
}

let parsed
let password
try {
  parsed = parseCliArgs(process.argv.slice(2), process.env)
  if (parsed.help) {
    console.log(usage)
    process.exit(0)
  }
  password = await resolveRoomSecret(parsed, process.env)
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

let RTCPeerConnection
try {
  if (password !== undefined) {
    const require = createRequire(import.meta.url)
    const weriftPkg = require('werift/package.json')
    if (!isSemverAtLeast(weriftPkg.version, minVerifiedWerift)) {
      console.error(
        `Refusing protected room with werift@${weriftPkg.version}: RFC 8122 DTLS certificate fingerprint verification requires werift >= ${minVerifiedWerift.join('.')}. Upgrade with: npm install werift@^0.29.3`
      )
      process.exit(1)
    }
  }
  ;({ RTCPeerConnection } = await import('werift'))
} catch {
  console.error('Missing peer dependency "werift". Install it with: npm install werift@^0.29.3')
  process.exit(1)
}

// Generate a non-extractable ECDSA P-256 identity so remote peers can verify room.peerUserId(id).
const identity = await createIdentity({ extractable: false })

const room = joinRoom(parsed.roomName, {
  ...(password !== undefined ? { password } : {}),
  identity,
  RTCPeerConnection,
  // Node.js 22+, Bun, and Deno provide global WebSocket; pass { WebSocket } on older runtimes.
  signaling: wsSignaling(parsed.wsUrl)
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
  `Bot ${room.id.slice(0, 8)} (userId ${identity.userId.slice(0, 12)}…) joining "${parsed.roomName}" (${password ? 'protected' : 'open room — no shared-secret auth'}) via ${parsed.wsUrl}`
)

const shutdown = () => {
  console.log('Leaving room…')
  room.leave()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
