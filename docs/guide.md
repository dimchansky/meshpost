# Meshpost Guide

A progressive walkthrough of `@dimchansky/meshpost`, from a 15-line peer-to-peer chat to replicated state, RPC, large file transfers, verifiable identities, and production teardown.

- Looking for microphone, camera or other media streams? See [Voice & Media](./voice-and-media.md).
- Looking for signaling transports, TURN, edge workers, or Node/Bun/Deno? See [Signaling & Production](./signaling-and-production.md).
- Looking for exact types and option defaults? See [API Reference](./api.md) and [Behavior & Security Spec](./behavior.md).

---

## 1. Minimal P2P chat (15 lines)

`joinRoom()` creates a hostless WebRTC mesh room and starts discovering peers immediately. Multiplexed channels (`createCodecChannel`) let you send typed messages without opening extra `RTCDataChannel`s.

```ts
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { publicSignaling } from '@dimchansky/meshpost/public'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'

// Create a random 128-bit secret (22 base64url chars) and share it with peers via a #hash invite or secure chat
const roomSecret = generateRoomSecret()

const room = joinRoom('team-standup', {
  password: roomSecret,
  signaling: publicSignaling()
})

const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })

room.onPeerJoin((peerId) => console.log('joined:', peerId))
room.onPeerLeave((peerId) => console.log('left:', peerId))
chat.onMessage((from, text) => console.log(from, text))

// Broadcast to everyone, or pass { to: peerId } for a direct message
chat.send('Hello mesh!')
```

What happens under the hood:

- `publicSignaling()` connects to public MQTT + port-443 Nostr relays **and** wraps them with `withLocalTabs()` for instant same-browser tab discovery.
- Setting `password` encrypts signaling end-to-end with `AES-256-GCM` (`privateTopic: true` by default) **and** enforces mandatory mutual DTLS-bound `PeerLink` authentication before any application data, state, reclaim token, or media track is exchanged.
- Every browser tab gets a random `room.id` (UUID v4). A page reload gets a fresh `room.id` and automatically reclaims its previous ghost session.

For a zero-build single HTML file you can open directly, see [examples/minimal-chat.html](../examples/minimal-chat.html).

---

## 2. Typed codecs, binary `DataView`, and `ListenOptions`

### Validated JSON messages

Pass a TypeScript type guard to `jsonCodec()` to validate untrusted remote packets at runtime and infer `Codec<T>` automatically. Malformed frames are silently dropped without throwing or consuming `{ once: true }` listeners.

```ts
import { createCodecChannel, jsonCodec } from '@dimchansky/meshpost/channel'

interface ChatMessage {
  text: string
  sentAt: number
}

const isChatMessage = (v: unknown): v is ChatMessage =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as ChatMessage).text === 'string' &&
  typeof (v as ChatMessage).sentAt === 'number'

const chat = createCodecChannel(room, 'chat', jsonCodec(isChatMessage), {
  delivery: 'reliable'
})

chat.onMessage((from, msg) => {
  // msg is typed as ChatMessage
  console.log(from, msg.text, new Date(msg.sentAt))
})
```

### Custom binary `Codec<T>`

For high-frequency game ticks or cursors, implement `Codec<T>` with a `DataView` to avoid JSON overhead:

```ts
import { createCodecChannel, type Codec } from '@dimchansky/meshpost/channel'

interface Cursor {
  x: number
  y: number
}

const cursorCodec: Codec<Cursor> = {
  encode({ x, y }) {
    const buf = new ArrayBuffer(8)
    const view = new DataView(buf)
    view.setFloat32(0, x, true)
    view.setFloat32(4, y, true)
    return new Uint8Array(buf)
  },
  decode(bytes) {
    if (bytes.byteLength !== 8) throw new Error('Invalid cursor')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const x = view.getFloat32(0, true)
    const y = view.getFloat32(4, true)
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Non-finite cursor')
    return { x, y }
  }
}

const cursors = createCodecChannel(room, 'cursor', cursorCodec, {
  delivery: 'unreliable'
})
```

### Cancelling subscriptions with `AbortController`

Every event subscription (`room.on*`, `channel.on*`, `state.onChange`, `rpc.handle`, `blobs.on*`, `voice.onChange`, `onAudioInputsChange`, `camera.onChange`, `onVideoInputsChange`) accepts `ListenOptions`: `{ once?: boolean, signal?: AbortSignal }`. Tie all UI/session listeners to one `AbortController`:

```ts
const ac = new AbortController()
const { signal } = ac

room.onPeerJoin((id) => console.log('joined', id), { signal })
chat.onMessage((from, msg) => console.log(from, msg), { signal })
room.onPeerJoin((id) => console.log('first peer:', id), { once: true, signal })

// One call unsubscribes everything
ac.abort()
```

---

## 3. Raw binary channels, delivery modes, and backpressure

Each peer link maintains two native `RTCDataChannel`s:

- `'unreliable'` (default) — unordered, zero retransmits (`maxRetransmits: 0`). Ideal for cursors, positions, and telemetry where the newest snapshot replaces older ones.
- `'reliable'` — ordered, guaranteed delivery. Ideal for chat, commands, RPC, and state hydration.

Both `room.send()` and `channel.send()` are **synchronous** and return `ReadonlyMap<string, SendResult>` (`'accepted' | 'unavailable' | 'busy' | 'too-large'`). The hard per-packet cap is `16 KiB` (`16,384` bytes, including channel header).

When a peer's WebRTC send buffer reaches its high-water mark, `send()` returns `'busy'` for that peer without blocking other peers. Resume when `room.onDrain` fires:

```ts
import { createChannel } from '@dimchansky/meshpost/channel'

const frames = createChannel(room, 'frames', { delivery: 'reliable' })
const pending = new Map<string, Uint8Array[]>()

function enqueue(peerId: string, bytes: Uint8Array) {
  const queue = pending.get(peerId) ?? []
  if (queue.length === 0) {
    const status = frames.send(bytes, { to: peerId }).get(peerId)
    if (status === 'accepted') return
    if (status !== 'busy') return // 'unavailable' or 'too-large'
  }
  queue.push(bytes)
  pending.set(peerId, queue)
}

room.onDrain((peerId, delivery) => {
  if (delivery !== 'reliable') return
  const queue = pending.get(peerId)
  while (queue && queue.length > 0) {
    const status = frames.send(queue[0], { to: peerId }).get(peerId)
    if (status === 'busy') return
    queue.shift()
  }
  pending.delete(peerId)
})

room.onPeerLeave((peerId) => pending.delete(peerId))
```

---

## 4. Replicated per-peer state (`createPeerState`)

`createPeerState()` synchronizes one value per peer (display names, ready flags, player loadouts, live cursors). It automatically:

- Hydrates your latest state reliably to every late joiner on `onPeerJoin`.
- Drops out-of-order packets using RFC 1982 `u32` sequence numbers (safe for `'unreliable'` delivery).
- Coalesces `'busy'` updates and retries the latest value on `room.onDrain` (`coalesce: true` by default).
- Removes disconnected peers automatically on `onPeerLeave`.

```ts
import { createPeerState } from '@dimchansky/meshpost/state'
import { jsonCodec } from '@dimchansky/meshpost/channel'

interface Presence {
  name: string
  ready: boolean
}

const isPresence = (v: unknown): v is Presence =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as Presence).name === 'string' &&
  typeof (v as Presence).ready === 'boolean'

// Important: register your own room.onPeerLeave BEFORE createPeerState()
// if you want to read presence.get(peerId) before createPeerState deletes it.
let presence: ReturnType<typeof createPeerState<Presence>>

room.onPeerLeave((peerId) => {
  const departed = presence.get(peerId)
  console.log(`${departed?.name ?? peerId} left`)
})

presence = createPeerState<Presence>(room, 'presence', {
  delivery: 'reliable',
  codec: jsonCodec(isPresence),
  initial: { name: 'Alice', ready: false }
})

presence.onChange((peerId, next, prev, reason) => {
  // reason distinguishes 'set' | 'clear' | 'leave'
  if (reason === 'set' && next) {
    console.log(peerId, 'updated:', prev, '->', next)
  } else if (reason === 'clear') {
    console.log(peerId, 'cleared presence')
  }
})

// Later: update or clear your own state
presence.set({ name: 'Alice', ready: true })
presence.clear()
```

---

## 5. Request-response RPC (`createRpc`)

Each `createRpc(room, name)` creates a dedicated typed request-response endpoint over a reliable channel, with automatic correlation IDs, per-peer anti-spoofing, timeouts, `AbortSignal`, disconnect cancellation, and structured `RpcError` codes (`'timeout' | 'aborted' | 'disconnected' | 'unavailable' | 'busy' | 'too-large' | 'unhandled' | 'remote-error' | 'closed'`).

```ts
import { createRpc, RpcError } from '@dimchansky/meshpost/rpc'

interface PingReq {
  sentAt: number
}
interface PingRes {
  echoedAt: number
  serverNow: number
}

const ping = createRpc<PingReq, PingRes>(room, 'ping', { timeoutMs: 5_000 })

// Register the handler (at most one active handler per endpoint)
ping.handle((_from, req) => ({
  echoedAt: req.sentAt,
  serverNow: Date.now()
}))

// Call a remote peer with optional AbortSignal & timeout override
const ac = new AbortController()
try {
  const res = await ping.call(
    peerId,
    { sentAt: Date.now() },
    { timeoutMs: 3_000, signal: ac.signal }
  )
  console.log('RTT ms:', Date.now() - res.echoedAt)
} catch (err) {
  if (err instanceof RpcError) {
    console.warn(`RPC failed (${err.code}) for ${err.peerId}: ${err.message}`)
  }
}
```

---

## 6. Large files & binary blobs (`createBlobChannel`)

For payloads larger than the `16 KiB` packet cap (images, canvas snapshots, saved files), `createBlobChannel()` chunks data over a reliable channel with `onDrain` backpressure, progress callbacks, `AbortSignal`, and bounded receive memory.

```ts
import { createBlobChannel } from '@dimchansky/meshpost/blob'

const files = createBlobChannel(room, 'files', {
  maxReceiveBytes: 10 * 1024 * 1024, // 10 MiB per incoming transfer (default: 4 MiB)
  maxConcurrentPerPeer: 2 // default: 4
})

files.onProgress((from, { receivedBytes, totalBytes }) => {
  const pct = totalBytes ? Math.round((receivedBytes / totalBytes) * 100) : 100
  console.log(`Receiving from ${from}: ${pct}%`)
})

files.onBlob((from, bytes) => {
  const blob = new Blob([bytes])
  console.log(`Received ${blob.size} bytes from ${from}`)
})

async function sendFile(file: File, targetPeerId?: string, signal?: AbortSignal) {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const results = await files.send(bytes, {
    ...(targetPeerId ? { to: targetPeerId } : {}),
    ...(signal ? { signal } : {}),
    onProgress(peerId, sentBytes, totalBytes) {
      console.log(`To ${peerId}: ${sentBytes}/${totalBytes}`)
    }
  })
  // Each peer resolves to 'sent' | 'aborted' | 'unavailable' | 'too-large'
  return results
}
```

> **Memory sizing note:** Worst-case receive RAM is `maxPeers × maxConcurrentPerPeer × maxReceiveBytes`. Tune these bounds if your room accepts untrusted peers.

---

## 7. Verifiable peer identity (`createIdentityStore` & `peerUserId`)

By default, peers are anonymous (`room.userId === null`). Pass a WebCrypto `ECDSA P-256` `PeerIdentity` to `joinRoom()` to prove ownership of a stable 22-character `userId` over each WebRTC DTLS link — bound cryptographically to both peers' DTLS certificate fingerprints so even an active MitM on unencrypted signaling cannot relay or spoof identities.

### Persistent identity with `createIdentityStore`

`createIdentityStore()` handles `localStorage` persistence, concurrent `load()` coalescing, race-safe `rotate()` / `clear()`, corrupt-entry self-healing, and graceful fallback when `localStorage` throws `SecurityError`.

```ts
import { createIdentityStore } from '@dimchansky/meshpost/identity'
import { joinRoom } from '@dimchansky/meshpost/room'
import { publicSignaling } from '@dimchansky/meshpost/public'

const identityStore = createIdentityStore({ key: 'myapp:identity:v1' })
const identity = await identityStore.load()

// Synchronously read the cached identity anywhere later (null before load() or after clear())
console.log('My verified userId:', identityStore.current?.userId)

const room = joinRoom('guild-chat', {
  password: roomSecret, // 128-bit secret from generateRoomSecret() shared among guild members
  identity,
  signaling: publicSignaling()
})

const allowedHosts = new Set(['<known-22-char-userId>'])

room.onPeerJoin((peerId) => {
  const userId = room.peerUserId(peerId)
  if (!userId) {
    console.log(peerId, 'is anonymous')
  } else if (allowedHosts.has(userId)) {
    console.log(peerId, 'verified as host:', userId)
  }
})
```

> **Room password vs. `createIdentity()` vs. allowlists:** `password` controls who can join the room and receive **broadcast** data/media. `createIdentity()` proves who owns a `userId` (sender attribution), not whether that peer may enter the room. If you enforce a `userId` allowlist in your app, send restricted data and media explicitly with `{ to: peerId }` (`room.send()`, `createCodecChannel()`, `createRpc()`, `createBlobChannel()`, `room.addStream()`) after checking `room.peerUserId(peerId)`. A targeted `addStream()` registration is bound to that `userId`: it survives transient reconnects, ends when the peer leaves for good, and is dropped if the peer ID returns with another `userId` (register again from `onPeerJoin`). Note that `createPeerState()` automatically replicates and hydrates state to **all** room peers and has no per-recipient filtering — never place subset-confidential data in `createPeerState()` (use an explicitly targeted channel, `createRpc()`, or a separate room instead).

### Stronger XSS isolation (non-extractable keys)

`createIdentityStore()` stores an extractable JWK in `localStorage` (readable by same-origin scripts if your app suffers an XSS vulnerability). If you need keys that cannot be exported by JavaScript, generate a non-extractable key with `createIdentity({ extractable: false })` — note that `PeerIdentity` holds the private `CryptoKey` internally, so for cross-reload non-extractable persistence you can keep the identity in memory for the session or store a non-extractable key pair directly in IndexedDB (or use `createIdentity({ extractable: false })` in Node/Bun/Deno, as shown in [examples/headless-bot.mjs](../examples/headless-bot.mjs)).

---

## 8. Diagnostics, stats, and clean teardown

### Monitoring errors and signaling state

```ts
room.onSignalingChange((state, reason) => {
  console.log('Signaling:', state, reason ?? '')
})

room.onError((err) => {
  // err.code: 'room-full' | 'ice-failed' | 'media-error' | 'auth-failed'
  //         | 'decrypt-failed' | 'clock-skew' | 'signaling-error'
  console.warn(`[${err.code}]`, err.message, err.peerId ?? '')
})
```

### Inspecting live connection stats

```ts
for (const peerId of room.peers) {
  const stats = await room.getStats(peerId)
  if (stats) {
    // route: 'direct' | 'relay' | 'unknown'
    console.log(
      peerId,
      stats.route,
      `${stats.rttMs ?? '?'}ms`,
      stats.bytesSent,
      stats.bytesReceived
    )
  }
}
```

### Clean teardown

Calling `room.leave()` automatically closes every `createPeerState`, `createRpc`, `createBlobChannel`, `createVoice`, and `createCamera` attached to that room, sends a best-effort goodbye frame, shuts down signaling, and releases all peer connections.

```ts
// Leaving explicitly (e.g. "Leave room" button):
ac.abort() // detaches your app's event listeners
room.leave() // closes room + all attached state/rpc/blob/voice/camera helpers
```

> **Do not call `room.leave()` inside a `pagehide` listener.** `joinRoom()` already registers its own `pagehide` handler to notify peers and persist a one-time `F5` ghost-session reclaim token to `sessionStorage`. Calling `room.leave()` on `pagehide` clears that token and disables instant reload reclaim.

---

## Next steps

- [Voice & Media](./voice-and-media.md) — microphone capture, camera video with per-link quality, hot-swapping devices, per-peer mixer, and screen sharing
- [Signaling & Production](./signaling-and-production.md) — `publicSignaling`, custom WS/SSE relays, TURN, edge workers, importmaps, and headless peers
- [API Reference](./api.md) — every export across all 18 subpaths
- [Interactive Playground](../examples/playground/README.md) — full working app using every feature above
- [Security Policy](../SECURITY.md) — threat model, cryptographic guarantees, residual risks, and storage inventory
