# Meshpost

[![CI](https://github.com/dimchansky/meshpost/actions/workflows/ci.yml/badge.svg)](https://github.com/dimchansky/meshpost/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40dimchansky%2Fmeshpost)](https://www.npmjs.com/package/@dimchansky/meshpost)

**Live demo:** [dimchansky.github.io/meshpost](https://dimchansky.github.io/meshpost/) — open on two devices or browser tabs to test direct peer-to-peer cursors and chat.

Meshpost connects browsers directly to send small binary packets (up to 16 KiB) with no backend server for app traffic.

- **Direct peer-to-peer:** Browsers connect directly to each other. There is no host or central relay for your data.
- **Two delivery modes:** Send fast unreliable packets (for cursors or game positions) or ordered reliable packets (for chat or commands).
- **Resilient:** Connected peers keep talking even if the first person leaves or the discovery server goes offline.
- **Zero runtime dependencies:** TypeScript ES modules built on native browser WebRTC.

## Quick start: 2-browser chat in 30 lines

1. Install from npm, or clone and build from source (requires Node.js 22+):

   ```sh
   npm install @dimchansky/meshpost
   ```

   Or build from source:

   ```sh
   git clone https://github.com/dimchansky/meshpost.git
   cd meshpost
   npm ci
   npm run build
   ```

2. Import `joinRoom` and a signaling adapter (used only to help browsers find each other) in your browser app (use `@dimchansky/meshpost` if installed as a package, or `./dist/index.js` from a local build):

   ```ts
   import { joinRoom, mqttSignaling } from '@dimchansky/meshpost'

   const encoder = new TextEncoder()
   const decoder = new TextDecoder()

   // Join a room. Browsers with the same appId and room name connect automatically.
   const room = joinRoom('lobby', {
     appId: 'my-chat-app',
     signaling: mqttSignaling()
   })

   room.onPeerJoin((peerId) => console.log('Joined:', peerId))
   room.onPeerLeave((peerId) => console.log('Left:', peerId))

   // Receive binary packets and decode text.
   const stop = room.onPacket((from, bytes, delivery) => {
     if (delivery === 'reliable') {
       console.log(from, decoder.decode(bytes))
     }
   })

   // Send a reliable message to all connected peers.
   // Note: delivery defaults to 'unreliable'. Set 'reliable' for messages that must arrive.
   function sendMessage(text: string) {
     const results = room.send(encoder.encode(text), { delivery: 'reliable' })
     for (const [peerId, status] of results) {
       console.log(peerId, status) // 'accepted' | 'busy' | 'unavailable' | 'too-large'
     }
   }

   // Clean up when the tab closes.
   window.addEventListener(
     'pagehide',
     () => {
       stop()
       room.leave()
     },
     { once: true }
   )
   ```

3. Use `createChannel` when your app has multiple message types (so modules do not collide):

   ```ts
   import { createChannel } from '@dimchansky/meshpost'

   const cursors = createChannel(room, 'cursor', { delivery: 'unreliable' })
   const chat = createChannel(room, 'chat', { delivery: 'reliable' })

   cursors.onPacket((from, bytes) => updateCursor(from, bytes))
   chat.onPacket((from, bytes) => showChat(from, decoder.decode(bytes)))

   // Broadcast a cursor update to everyone.
   cursors.send(cursorBytes)

   // Send a reliable command to one specific peer and inspect the result.
   const status = chat.send(encoder.encode('hello'), { to: peerId }).get(peerId)
   ```

## Choose a signaling adapter

Browsers need a signaling adapter only to find each other and start the connection. After that, data travels directly between browsers.

| Adapter                      | Best for                                                                      | Server needed?     |
| ---------------------------- | ----------------------------------------------------------------------------- | ------------------ |
| `mqttSignaling(options?)`    | Different browsers, devices, and networks out of the box                      | No (public relays) |
| `wsSignaling(url, options?)` | Production apps with your own WebSocket signaling server (`wss://`)           | Your WS server     |
| `tabSignaling()`             | Multiple tabs in the same browser profile (works offline)                     | No                 |
| `manualSignaling(outgoing)`  | Completely offline browsers (no network needed) by copying and pasting text   | No                 |
| `combineSignaling(...list)`  | Composing multiple adapters (e.g. instant local tabs + remote MQTT/WebSocket) | Depends on list    |
| Custom `Signaling`           | Custom transports (such as Server-Sent Events or an existing backend channel) | Your server        |

### Local tabs (`tabSignaling`)

```ts
import { joinRoom, tabSignaling } from '@dimchansky/meshpost'

const room = joinRoom('arena', {
  appId: 'my-game',
  signaling: tabSignaling()
})
```

### Offline copy-paste (`manualSignaling`)

```ts
import { joinRoom, manualSignaling } from '@dimchansky/meshpost'

const manual = manualSignaling((toPeerId, replyText) => {
  // Show replyText to the user to send to `toPeerId`.
})

const room = joinRoom('offline-room', {
  appId: 'my-app',
  signaling: manual.signaling,
  handshakeTimeoutMs: 180_000
})

const myContactCard = manual.contact() // Share this text with the other browser.
manual.accept(pastedTextFromPeer) // Paste incoming contact cards and replies here.
manual.forget(oldPeerId) // Optional: stop retrying an old contact.
```

> **Password note:** Pass `password: 'secret'` to `joinRoom()` so only peers with the same password can join the room. With `mqttSignaling()`, this also encrypts setup messages. Browsers allow encryption only on `https://` pages or `http://localhost` (`127.0.0.1`), so using `password` with `mqttSignaling()` on `file://` or plain `http://<lan-ip>` throws an error. (`tabSignaling()`, `wsSignaling()`, and `manualSignaling()` support `password` everywhere.)

## Public API reference

### `joinRoom(name, options)`

Creates a room, assigns a random peer ID (`room.id`), and immediately starts looking for other peers.

- `name`: Room name. Must match `^[a-zA-Z0-9_-]{1,64}$`.
- Throws an error immediately if `name`, `appId`, `password`, timeouts, `maxPeers`, or `rtcConfig` are invalid.

| `RoomOptions` field     | Type                      | Default             | Purpose                                                                                                          |
| ----------------------- | ------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `signaling`             | `Signaling`               | _(required)_        | Adapter that helps browsers find each other and start direct connections.                                        |
| `appId`                 | `string`                  | `'meshpost'`        | Keeps your app's rooms separate from other apps on the same relay (`[a-zA-Z0-9._-]{1,64}`).                      |
| `password`              | `string`                  | `undefined`         | Optional shared password. Keeps rooms separate and encrypts setup messages on MQTT.                              |
| `turnConfig`            | `readonly RTCIceServer[]` | `[]`                | Extra TURN (or STUN) servers appended to `rtcConfig.iceServers` (or `defaultIceServers` when omitted).           |
| `rtcConfig`             | `RTCConfiguration`        | `defaultIceServers` | Custom WebRTC config. Keeps `defaultIceServers` unless you set `iceServers` (pass `{ iceServers: [] }` offline). |
| `handshakeTimeoutMs`    | `number`                  | `35_000`            | Max time to wait per connection attempt before retrying.                                                         |
| `iceGatheringTimeoutMs` | `number`                  | `2_500`             | Max time to wait for network addresses before starting a connection.                                             |
| `maxPeers`              | `number`                  | `32`                | Maximum simultaneous peer connections.                                                                           |

### `Room`

| Member                                                | Description                                                                                                                                                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `room.id`                                             | Your peer ID (`string`). A page reload creates a new peer ID.                                                                                                                                   |
| `room.peers`                                          | Current list of connected peer IDs (returns a fresh copy each time).                                                                                                                            |
| `room.signalingState`                                 | Current adapter state: `'connecting' \| 'online' \| 'offline' \| 'closed'`.                                                                                                                     |
| `room.send(bytes, options?: SendOptions)`             | Sends a `Uint8Array`. `options` accepts `{ to?: string, delivery?: Delivery }` (`Delivery` is `'unreliable' \| 'reliable'`, default `'unreliable'`). Returns `ReadonlyMap<string, SendResult>`. |
| `room.getStats(peerId)`                               | Returns `Promise<PeerStats \| null>` with ping, route, byte counts, and send buffer sizes (`null` if not connected).                                                                            |
| `room.onPacket(fn, options?: ListenOptions)`          | Runs when a packet arrives (`(from, bytes, delivery) => ...`). Returns an unsubscribe function.                                                                                                 |
| `room.onDrain(fn, options?: ListenOptions)`           | Runs when a full send buffer has space again (`(peerId, delivery) => ...`, after `send()` returned `'busy'`). Returns unsubscribe.                                                              |
| `room.onPeerJoin(fn, options?: ListenOptions)`        | Runs when a peer finishes connecting and is ready to exchange packets (`(peerId) => ...`). Returns unsubscribe.                                                                                 |
| `room.onPeerLeave(fn, options?: ListenOptions)`       | Runs when a connected peer disconnects (`(peerId) => ...`). Returns unsubscribe.                                                                                                                |
| `room.onSignalingChange(fn, options?: ListenOptions)` | Runs on future `signalingState` changes (`(state, reason?) => ...`). Returns unsubscribe.                                                                                                       |
| `room.onError(fn, options?: ListenOptions)`           | Runs on structured room or signaling errors (`(error: RoomError) => ...`, codes `'room-full' \| 'ice-failed' \| 'media-error' \| 'decrypt-failed' \| 'signaling-error'`). Returns unsubscribe.  |
| `room.addStream(stream, to?)`                         | Attaches a local `MediaStream` (audio/video) to all connected and future peers, or selectively to one peer (`to`).                                                                              |
| `room.removeStream(stream, to?)`                      | Detaches a previously added local `MediaStream` from all peers, or from one peer (`to`).                                                                                                        |
| `room.onPeerStream(fn, options?: ListenOptions)`      | Runs when a remote peer adds a `MediaStream` (`(peerId, stream) => ...`). Fires strictly after `onPeerJoin`. Returns unsubscribe.                                                               |
| `room.onPeerStreamEnd(fn, options?: ListenOptions)`   | Runs when a remote peer removes a `MediaStream` or disconnects (`(peerId, stream) => ...`). Returns unsubscribe.                                                                                |
| `room.leave()`                                        | Leaves the room, tells peers you left, and closes all connections. Safe to call more than once.                                                                                                 |

All `on*` methods (on `Room`, `Channel`, and `BlobChannel`) optionally accept `ListenOptions` (`{ once?: boolean, signal?: AbortSignal }`) to auto-unsubscribe after the first invocation or when an `AbortSignal` aborts.

`room.onError` emits a `RoomError` object: `{ code: RoomErrorCode, message: string, peerId?: string }`.

#### P2P Voice / MediaStreams

```ts
const mic = await navigator.mediaDevices.getUserMedia({ audio: true })
room.addStream(mic) // Broadcast to all current & future peers (or pass peerId as 2nd arg)

room.onPeerStream((peerId, stream) => {
  const audio = new Audio()
  audio.srcObject = stream
  audio.play()
})
room.onPeerStreamEnd((peerId, stream) => console.log('Stream ended:', peerId, stream.id))

// Later: detach from room and stop local microphone tracks yourself.
room.removeStream(mic)
for (const track of mic.getTracks()) track.stop()
```

> **Note:** `removeStream()` does not stop local `MediaStreamTrack`s (call `track.stop()` when done), and streams with 0 tracks or tracks added to a `MediaStream` _after_ `addStream()` are not renegotiated automatically. On auto-rejoined tabs (e.g. after a reload), browsers may reject `audio.play()` with `NotAllowedError` until a user gesture — catch it and retry on the first `pointerdown`/`touchend`/`click`/`keydown` (see [examples/playground/voice.js](examples/playground/voice.js)).

### `SendResult`

`room.send()` and `channel.send()` return a `ReadonlyMap<string, SendResult>` immediately. Meshpost does not queue failed packets in the background:

| Value           | Meaning                                                                             |
| --------------- | ----------------------------------------------------------------------------------- |
| `'accepted'`    | Browser accepted the packet for sending.                                            |
| `'busy'`        | Send buffer is full (`64 KiB` unreliable / `256 KiB` reliable). Wait for `onDrain`. |
| `'unavailable'` | Target peer is not connected, unknown, or is yourself.                              |
| `'too-large'`   | Packet is larger than 16,384 bytes (or larger than the other browser allows).       |

### `PeerStats`

`await room.getStats(peerId)` returns a read-only snapshot for a connected peer, or `null` if the peer is not connected or the room is closed:

| Field                | Type             | Meaning                                                                                               |
| -------------------- | ---------------- | ----------------------------------------------------------------------------------------------------- |
| `rttMs`              | `number \| null` | Current round-trip ping in whole milliseconds (`null` if not measured yet).                           |
| `route`              | `PeerRoute`      | `'direct'` for peer-to-peer, `'relay'` through a TURN server, or `'unknown'` if not reported yet.     |
| `bytesSent`          | `number`         | Total app payload bytes sent to this peer across both delivery modes (unreliable and reliable).       |
| `bytesReceived`      | `number`         | Total app payload bytes received from this peer across both delivery modes (unreliable and reliable). |
| `bufferedUnreliable` | `number`         | Bytes currently waiting in the unreliable send buffer.                                                |
| `bufferedReliable`   | `number`         | Bytes currently waiting in the reliable send buffer.                                                  |

### `createChannel(room, name, options?: ChannelOptions)`

Creates a named message stream (such as `'chat'` or `'cursor'`) on your existing room connections. Each channel only receives packets sent to its own name.

- `name`: 1–64 UTF-8 bytes. Uses `1 + nameBytes.length` bytes of the 16,384-byte packet limit.
- `options` (`ChannelOptions`): `{ delivery?: Delivery }`. Defaults to `'unreliable'`.
- Returns a `Channel` with `{ name, delivery, send(bytes, options?: ChannelSendOptions), onPacket((from, bytes) => ..., options?: ListenOptions) }` (`ChannelSendOptions` is `{ to?: string }`).

### `createBlobChannel(room, name, options?: BlobChannelOptions)`

Creates an opt-in chunked reliable transfer helper for payloads larger than Meshpost's `16,384`-byte packet limit (such as files, images, or large state snapshots). Built strictly on top of `createChannel(room, name, { delivery: 'reliable' })` and `room.onDrain`.

- `options` (`BlobChannelOptions`): `{ maxReceiveBytes?, chunkSize?, receiveTimeoutMs?, maxConcurrentPerPeer? }`. Defaults: `4 MiB` max receive, `15 KiB` chunk size, `30 s` receive inactivity timeout, `4` concurrent incoming transfers per peer.
- Returns a `BlobChannel` with `{ name, send(bytes, options?: BlobSendOptions), onBlob((from, bytes) => ..., options?: ListenOptions), onProgress((from, progress: BlobProgress) => ..., options?: ListenOptions), close() }` where `BlobProgress` is `{ transferId, receivedBytes, totalBytes }`.
- `send(bytes, { to?, onProgress?: (peerId, sentBytes, totalBytes) => void, signal? })` paces each recipient independently using `room.onDrain` and resolves to `ReadonlyMap<string, BlobSendStatus>` (`'sent' | 'aborted' | 'unavailable' | 'too-large'`).

```ts
import { createBlobChannel } from '@dimchansky/meshpost'

const files = createBlobChannel(room, 'file', { maxReceiveBytes: 8 * 1024 * 1024 })
files.onProgress((from, { receivedBytes, totalBytes }) =>
  console.log(from, receivedBytes, totalBytes)
)
files.onBlob((from, bytes) => console.log('Received', bytes.byteLength, 'bytes from', from))

const results = await files.send(fileBytes, {
  onProgress: (peerId, sent, total) => console.log(peerId, sent, total)
})
```

### Signaling exports

- `mqttSignaling({ urls?, appId?, password?, handshakeTimeoutMs? })` — Connects browsers across different devices and networks using built-in public MQTT relay servers (`defaultMqttRelays`).
- `wsSignaling(url, { reconnect?, handshakeTimeoutMs?, pingIntervalMs? })` — Connects browsers through your own WebSocket (`ws://` / `wss://`) signaling server (defaults: `reconnect: true`, `handshakeTimeoutMs: 10_000`, `pingIntervalMs: 25_000`). See [docs/behavior.md](docs/behavior.md) and [examples/serve.mjs](examples/serve.mjs) for the minimal JSON server protocol.
- `combineSignaling(...adapters)` — Combines multiple `Signaling` adapters, merging peer rosters and keeping discovery online as long as any child adapter is online (e.g. `combineSignaling(tabSignaling(), wsSignaling('wss://relay.example/ws'))`).
- `tabSignaling()` — Connects tabs open to the same site (same protocol, domain, and port) in the same browser. Works offline with no server.
- `manualSignaling(outgoing)` — Connects completely offline browsers by copying and pasting text. Returns `{ signaling, contact(), accept(text), forget(peerId) }`.
- `defaultIceServers` — Built-in Cloudflare and Google public servers (STUN) that help browsers find their public network address.
- Custom adapter types and helpers: `Signaling`, `Discovery`, `SignalingSession`, `SignalingState`, `SignalingErrorCode`, `Signal`, `IceCandidatePayload`, `RoomError`, `RoomErrorCode`, `ListenOptions`, `ManualSignaling`, `MqttSignalingOptions`, `WsSignalingOptions`, `isSignal`, `isUuid`, and `withLoopbackFallback` (adds a local `127.0.0.1` fallback for same-machine connections).

## Connecting through strict firewalls (TURN)

- Most home, mobile, and same-computer connections work out of the box using Meshpost's built-in public STUN servers (`defaultIceServers`) and local-device fallback.
- Strict corporate firewalls and restrictive routers block direct connections. For those networks, add a TURN relay server (a server that forwards traffic when a direct link fails).
- Add your TURN credentials without replacing the default servers:

```ts
const room = joinRoom('lobby', {
  appId: 'my-app',
  signaling: mqttSignaling(),
  turnConfig: [{ urls: 'turns:turn.example.org:5349', username: 'user', credential: 'secret' }]
})
```

## Try the interactive playground

### Option 1: Local dev server (recommended)

```sh
npm ci
npm run demo:tabs
```

Open the printed URL (for example `http://127.0.0.1:4173`) and click **Join room**. New rooms pre-fill a strong random password automatically.

- To join from another tab, click **Open another participant**.
- To join from **another browser** (such as Safari or Firefox) or another device, click **Copy invite link** and open that URL there (or enter the same room name and password).
- To test from another device on your LAN, run `HOST=0.0.0.0 npm run demo:tabs`.
- Stopping the server does not disconnect active peer-to-peer links.

### Option 2: Standalone single HTML file (zero server)

```sh
npm run demo
```

Open **dist/playground.html** directly in two browsers (`file://`). Enter the same room name and click **Join room**.

- By default, `dist/playground.html` uses `mqttSignaling()` when opened via `file://` or hosted on a public `https://` origin (such as GitHub Pages).
- For completely offline copy-paste exchange with zero network requests, open `dist/playground.html#mode=manual` (or click **Offline mode** on the join screen).
- When hosted on `localhost` or a LAN host without the demo's local `/ws` relay server, it automatically falls back to `tabSignaling()` (same-browser tabs only).

### Read the example code

All `@dimchansky/meshpost` usage in the playground is intentionally concentrated in **one file** so you can learn the full API in one place:

- [examples/playground/mesh.js](examples/playground/mesh.js) — **Start here.** Single facade wiring `joinRoom()`, signaling adapters (`combineSignaling`, `mqttSignaling`, `wsSignaling`, `tabSignaling`, `manualSignaling`), `createChannel()` (`pointer`, `draw`, `chat`, `direct`, `profile`), `createBlobChannel()` (`draw-snap`, `file`), `ListenOptions` (`{ signal }`), `room.onError()`, `room.getStats()`, and `room.addStream()` / `onPeerStream()`.
- [examples/playground/relay.js](examples/playground/relay.js) — `autoSignaling()` composing `tabSignaling()` and `wsSignaling()` with a silent fallback to `tabSignaling()` on plain static localhost servers.
- [examples/playground/codec.js](examples/playground/codec.js) — Pure binary codecs for pointer updates, canvas strokes, and file metadata envelopes.
- [examples/playground/canvas.js](examples/playground/canvas.js) — Collaborative 2D drawing canvas and remote cursor/ripple overlays.
- [examples/playground/voice.js](examples/playground/voice.js) — Local microphone capture, mute toggle, remote `<audio>` playback, and `AnalyserNode` speaking indicator.
- [examples/playground/session.js](examples/playground/session.js) — Compact `#c=` invite URLs, `sessionStorage` auto-rejoin, and TURN credential broker fetch.
- [examples/playground/app.js](examples/playground/app.js) — Thin UI controller connecting DOM controls to `mesh.js` and the helper modules.
- [examples/playground/index.html](examples/playground/index.html) — Minimal HTML markup for the playground.
- [examples/turn-worker/](examples/turn-worker/README.md) — Ready-to-deploy Cloudflare Worker template that issues short-lived TURN credentials (supporting Metered Open Relay, Cloudflare Realtime TURN, and self-hosted `coturn`) behind an `Origin` allowlist and shared access key.

## Project layout and tests

| Path                    | Purpose                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `src/`                  | Core room lifecycle, channels, and signaling adapters                          |
| `examples/playground/`  | Interactive demo source                                                        |
| `examples/turn-worker/` | Optional Cloudflare Worker credential broker for Metered, CF TURN, or `coturn` |
| `examples/build.mjs`    | Bundles the playground into one portable HTML file                             |
| `examples/serve.mjs`    | Local dev server with WebSocket (`/ws`) and SSE signaling relays               |
| `tests/`                | Playwright E2E tests using real browser WebRTC data channels                   |
| `dist/`                 | Built ES modules, `.d.ts` declarations, and `playground.html`                  |

Run the test suite:

```sh
npm ci
npx playwright install chromium
npm test
```

To use an already-installed Google Chrome instead of downloading Chromium, run `MESHPOST_CHROME_CHANNEL=chrome npm test`.

For full limits, wire protocol details, edge cases, and the security model, read [docs/behavior.md](docs/behavior.md).

## Browser support

- Runs in modern browsers (Chrome, Firefox, Safari) with WebRTC `RTCDataChannel`, `WebSocket`, and `BroadcastChannel`. Meshpost is a browser library (not for Node.js).
- `mqttSignaling()` with `password` uses browser Web Crypto (`crypto.subtle`), which requires `https://` or `http://localhost` (`127.0.0.1`).

## License

MIT — see [LICENSE](LICENSE).
