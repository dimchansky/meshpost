// Headless Node.js 22+ peer using injected RTCPeerConnection (`werift@0.29.3`).
//
// Security notes:
// - Avoid passing room secrets as CLI arguments (process.argv is visible in shell history and
//   process listings like `ps`). Prefer --password-stdin, --password-file, or --generate-secret.
// - Protected rooms and DTLS-bound PeerIdentity verification require a WebRTC stack that enforces
//   RFC 8122 DTLS certificate fingerprint verification against SDP `a=fingerprint:` in both DTLS
//   client and server roles. `werift@0.29.3` is the exact version experimentally verified with
//   Meshpost; this example requires `0.29.3` in protected mode (refusing older, prerelease, and
//   unverified newer versions) and disables DTLS-bound PeerIdentity in `--open` mode whenever a
//   different `werift` version is installed (see SECURITY.md).
//
// Usage:
//   npm install @dimchansky/meshpost && npm install --save-exact werift@0.29.3
//   # 1. Generate a fresh 128-bit room secret and print it once (caution: stdout may be logged):
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --generate-secret
//   # 2. Pass an existing secret safely via stdin:
//   printf '%s' "$ROOM_SECRET" | node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --password-stdin
//   # 3. Or read from a 0600 file:
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --password-file ./room.secret
//   # 4. Explicit open room (no shared-secret authentication):
//   node examples/headless-bot.mjs my-room ws://127.0.0.1:4173/ws --open
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'
import { createRpc } from '@dimchansky/meshpost/rpc'
import { createIdentity } from '@dimchansky/meshpost/identity'

const verifiedWeriftVersion = '0.29.3'
const minVerifiedWerift = [0, 29, 3]

const usage = `Usage: node examples/headless-bot.mjs [roomName] [wsUrl] <auth-flag>

Specify exactly ONE authentication source:
  --password-stdin          Read room secret from stdin (recommended for scripts)
  --password-file <path>    Read room secret from a 0600 file
  --generate-secret         Generate a 128-bit secret and print it to stdout
  --open                    Explicitly join an open room (no shared-secret auth)
  MESHPOST_ROOM_SECRET      Environment variable fallback (if no flag is set)
  --help, -h                Show this help`

/**
 * Classifies a semver string relative to the exact verified version `0.29.3`.
 * Only the exact literal `'0.29.3'` is classified as `'verified'` (leading zeros such as
 * `'00.29.3'` are `'invalid'` per SemVer 2.0.0, and build metadata such as `'0.29.3+custom'`
 * is `'unverified-build'`). Prereleases of `0.29.3` (e.g. `0.29.3-alpha.1`) are `< 0.29.3`.
 */
function classifyWeriftVersion(version) {
  const str = String(version)
  if (str === verifiedWeriftVersion) return 'verified'
  const m =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(
      str
    )
  if (!m) return 'invalid'
  const nums = [Number(m[1]), Number(m[2]), Number(m[3])]
  const prerelease = m[4] ?? null
  for (let i = 0; i < 3; i++) {
    if (nums[i] < minVerifiedWerift[i]) return 'older'
    if (nums[i] > minVerifiedWerift[i]) return prerelease ? 'newer-prerelease' : 'newer'
  }
  if (prerelease) return 'older'
  return 'unverified-build'
}

/**
 * Walks up from `import.meta.resolve('werift')` to read `werift`'s `package.json`,
 * working even when `package.json` is not exposed in `werift`'s `"exports"` map.
 */
function readInstalledWeriftVersion(resolvedUrl) {
  let dir = dirname(fileURLToPath(resolvedUrl))
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'package.json')
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8'))
      if (pkg && pkg.name === 'werift' && typeof pkg.version === 'string') {
        return pkg.version
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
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
    let raw
    try {
      raw = readFileSync(parsed.passwordFile, 'utf8').replace(/\r?\n$/, '')
    } catch (err) {
      // Never echo the file path in stderr in case a secret was accidentally passed as the path.
      const code = err && typeof err === 'object' && 'code' in err ? ` (${err.code})` : ''
      throw new Error(`Unable to read room secret from --password-file${code}`)
    }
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

let weriftResolvedUrl
try {
  weriftResolvedUrl = import.meta.resolve('werift')
} catch {
  console.error(
    `Missing peer dependency "werift". Install the verified version with: npm install --save-exact werift@${verifiedWeriftVersion}`
  )
  process.exit(1)
}

let installedVersion = null
try {
  installedVersion = readInstalledWeriftVersion(weriftResolvedUrl)
} catch {
  installedVersion = null
}
const versionStatus = installedVersion ? classifyWeriftVersion(installedVersion) : 'missing'
const isVerifiedWerift = installedVersion === verifiedWeriftVersion

if (password !== undefined) {
  if (!installedVersion) {
    console.error(
      `Unable to read installed "werift" version metadata; refusing protected room without verified RFC 8122 version (werift@${verifiedWeriftVersion}).`
    )
    process.exit(1)
  }
  if (!isVerifiedWerift) {
    const verifyHint =
      versionStatus === 'newer' || versionStatus === 'newer-prerelease'
        ? ` Verify it separately first with: WERIFT_VERSION=${installedVersion} node scripts/test-werift.mjs --require-rfc8122`
        : ''
    console.error(
      `Refusing protected room with unverified werift@${installedVersion}: only werift@${verifiedWeriftVersion} is experimentally verified for RFC 8122 DTLS certificate fingerprint verification. Install with: npm install --save-exact werift@${verifiedWeriftVersion}.${verifyHint}`
    )
    process.exit(1)
  }
} else if (!isVerifiedWerift) {
  console.error(
    `Notice: werift@${installedVersion ?? 'unknown'} is not the verified RFC 8122 release (${verifiedWeriftVersion}); disabling DTLS-bound PeerIdentity in --open mode (no Verified ID).`
  )
}

let RTCPeerConnection
try {
  ;({ RTCPeerConnection } = await import(weriftResolvedUrl))
} catch (err) {
  console.error(
    `Failed to load installed "werift" module: ${err instanceof Error ? err.message : String(err)}`
  )
  process.exit(1)
}

// Enable DTLS-bound ECDSA P-256 identity ONLY when the underlying WebRTC stack is RFC 8122-verified.
const identity = isVerifiedWerift ? await createIdentity({ extractable: false }) : undefined

const room = joinRoom(parsed.roomName, {
  ...(password !== undefined ? { password } : {}),
  ...(identity ? { identity } : {}),
  RTCPeerConnection,
  // Node.js 22+ includes global WebSocket; pass { WebSocket } on older runtimes.
  signaling: wsSignaling(parsed.wsUrl)
})

const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
const ping = createRpc(room, 'ping')
const greetingPrefix = 'Hello from headless bot '
const echoPrefix = 'echo: '
const botLabel = identity ? identity.userId.slice(0, 8) : room.id.slice(0, 8)

room.onSignalingChange((state, reason) => {
  console.log(`[signaling] ${state}${reason ? ` (${reason})` : ''}`)
})

room.onPeerJoin((peerId) => {
  const verified = identity ? room.peerUserId(peerId) : null
  console.log(`[join] ${peerId}${verified ? ` (verified ${verified.slice(0, 12)}…)` : ''}`)
  chat.send(`${greetingPrefix}(${botLabel})!`, { to: peerId })
})

room.onPeerLeave((peerId) => {
  console.log(`[leave] ${peerId}`)
})

room.onError((err) => {
  console.error(`[error] ${err.code}: ${err.message}`)
})

chat.onMessage((from, text) => {
  console.log(`[chat] ${from.slice(0, 8)}: ${text}`)
  // Keep bot-to-bot exchanges finite: never echo automated greetings or prior echoes.
  if (text.startsWith(echoPrefix) || text.startsWith(greetingPrefix)) return
  chat.send(`${echoPrefix}${text}`, { to: from })
})

ping.handle((_from, payload) => ({
  pong: true,
  botId: room.id,
  userId: identity?.userId ?? null,
  received: payload ?? null,
  at: Date.now()
}))

const shutdown = () => {
  console.log('Leaving room…')
  room.leave()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

console.log(
  `Bot ${room.id.slice(0, 8)} (${identity ? `userId ${identity.userId.slice(0, 12)}…` : 'identity disabled — unverified werift'}) joining "${parsed.roomName}" (${password ? 'protected' : 'open room — no shared-secret auth'}) via ${parsed.wsUrl}`
)
