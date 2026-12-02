# Meshpost

Meshpost connects browsers directly to send small binary packets (up to 16 KiB) with no backend server for app traffic.

- **Direct peer-to-peer:** Browsers connect directly to each other. There is no host or central relay for your data.
- **Two delivery modes:** Send fast unreliable packets (for cursors or game positions) or ordered reliable packets (for chat or commands).
- **Resilient:** Connected peers keep talking even if the first participant leaves or signaling goes offline.
- **Zero runtime dependencies:** TypeScript ES modules built on native browser WebRTC.

## Quick start: 2-browser chat in 30 lines

1. Build the library (requires Node.js 22+):

   ```sh
   npm ci
   npm run build
   ```

2. Import `joinRoom` and a signaling adapter in your browser app (or use `@dimchansky/meshpost` if installed as a package):

   ```ts
   import { joinRoom, mqttSignaling } from './dist/index.js'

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
   import { createChannel } from './dist/index.js'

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

Browsers need a signaling adapter only to find peers and exchange initial connection metadata. After that, data travels directly between browsers.

| Adapter                     | Best for                                                  | Server needed?     |
| --------------------------- | --------------------------------------------------------- | ------------------ |
| `mqttSignaling(options?)`   | Different browsers, devices, and networks out of the box  | No (public relays) |
| `tabSignaling()`            | Multiple tabs in the same browser profile (works offline) | No                 |
| `manualSignaling(outgoing)` | Fully offline or air-gapped browsers via copy-paste text  | No                 |
| Custom `Signaling`          | Production apps with your own WebSocket or SSE backend    | Your server        |

### Local tabs (`tabSignaling`)

```ts
import { joinRoom, tabSignaling } from './dist/index.js'

const room = joinRoom('arena', {
  appId: 'my-game',
  signaling: tabSignaling()
})
```

### Offline copy-paste (`manualSignaling`)

```ts
import { joinRoom, manualSignaling } from './dist/index.js'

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

> **Password note:** Pass `password: 'secret'` to `joinRoom()` to isolate rooms. With `mqttSignaling()`, `password` encrypts signaling messages with AES-256-GCM. Browser encryption (`crypto.subtle`) requires a secure context (`https://` or `http://localhost` / `127.0.0.1`) and throws an error on `file://` or plain `http://<lan-ip>`.

## Public API reference

### `joinRoom(name, options)`

Creates a room, assigns a fresh random UUID (`room.id`), and starts peer discovery immediately.

- `name`: Room ID. Must match `^[a-zA-Z0-9_-]{1,64}$`.
- Throws synchronously if `name`, `appId`, `password`, timeouts, `maxPeers`, or `rtcConfig` are invalid.

| `RoomOptions` field     | Type                      | Default             | Purpose                                                         |
| ----------------------- | ------------------------- | ------------------- | --------------------------------------------------------------- |
| `signaling`             | `Signaling`               | _(required)_        | Discovery and SDP exchange adapter.                             |
| `appId`                 | `string`                  | `'meshpost'`        | Isolates rooms across apps (`[a-zA-Z0-9._-]{1,64}`).            |
| `password`              | `string`                  | `undefined`         | Optional non-empty shared secret for room isolation/encryption. |
| `turnConfig`            | `readonly RTCIceServer[]` | `[]`                | Extra TURN/STUN servers appended to `defaultIceServers`.        |
| `rtcConfig`             | `RTCConfiguration`        | `defaultIceServers` | Full WebRTC config override (pass `{ iceServers: [] }` offline) |
| `handshakeTimeoutMs`    | `number`                  | `35_000`            | Max time per connection attempt before retrying.                |
| `iceGatheringTimeoutMs` | `number`                  | `2_500`             | Soft cap for gathering network candidates before sending SDP.   |
| `maxPeers`              | `number`                  | `32`                | Maximum simultaneous peer connections.                          |

### `Room`

| Member                                            | Description                                                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `room.id`                                         | Local session UUID (`string`). A page reload creates a new ID.                                          |
| `room.peers`                                      | Snapshot array of currently connected peer IDs (`readonly string[]`).                                   |
| `room.signalingState`                             | Current adapter state: `'connecting' \| 'online' \| 'offline' \| 'closed'`.                             |
| `room.send(bytes, { to?, delivery? })`            | Sends a `Uint8Array`. `delivery` defaults to `'unreliable'`. Returns `ReadonlyMap<string, SendResult>`. |
| `room.onPacket((from, bytes, delivery) => ...)`   | Subscribes to incoming packets. Returns an unsubscribe function.                                        |
| `room.onDrain((peerId, delivery) => ...)`         | Fires when a buffered channel drains below half its limit. Returns unsubscribe.                         |
| `room.onPeerJoin((peerId) => ...)`                | Fires when both channels open for a peer. Returns unsubscribe.                                          |
| `room.onPeerLeave((peerId) => ...)`               | Fires when a connected peer disconnects. Returns unsubscribe.                                           |
| `room.onSignalingChange((state, reason?) => ...)` | Fires on future `signalingState` changes. Returns unsubscribe.                                          |
| `room.leave()`                                    | Idempotent teardown. Stops sends, notifies peers, and closes all connections.                           |

### `SendResult`

`room.send()` and `channel.send()` return a `ReadonlyMap<string, SendResult>` immediately (no hidden send queue):

| Value           | Meaning                                                                                |
| --------------- | -------------------------------------------------------------------------------------- |
| `'accepted'`    | Browser queued the packet for sending on this channel.                                 |
| `'busy'`        | Channel buffer is full (`64 KiB` unreliable / `256 KiB` reliable). Wait for `onDrain`. |
| `'unavailable'` | Target peer is not connected, unknown, or is yourself.                                 |
| `'too-large'`   | Packet exceeds 16,384 bytes (or a smaller peer SCTP limit).                            |

### `createChannel(room, name, options?)`

Multiplexes named logical channels over the room's existing connections without creating extra WebRTC channels.

- `name`: 1–64 UTF-8 bytes. Adds a `1 + nameBytes.length` byte prefix to each packet.
- `options.delivery`: `'unreliable'` (default) or `'reliable'`.
- Returns a `Channel` with `{ name, delivery, send(bytes, { to? }), onPacket((from, bytes) => ...) }`.

### Signaling exports

- `mqttSignaling({ urls?, appId?, password?, handshakeTimeoutMs? })` — Multi-broker MQTT-over-WebSocket adapter. `defaultMqttRelays` lists the built-in public brokers.
- `tabSignaling()` — Same-origin `BroadcastChannel` adapter.
- `manualSignaling(outgoing)` — Returns `{ signaling, contact(), accept(text), forget(peer) }`.
- `defaultIceServers` — Built-in Cloudflare and Google public STUN servers.
- Custom adapter types and helpers: `Signaling`, `Discovery`, `SignalingSession`, `SignalingState`, `Signal`, `ManualSignaling`, `MqttSignalingOptions`, `isSignal`, `isUuid`, `withLoopbackFallback`.

## Production NAT and TURN

- Meshpost includes public STUN servers (`defaultIceServers`) and automatic local loopback fallback. Most home and mobile networks connect directly.
- Strict corporate firewalls or symmetric NATs require a TURN relay server.
- Add your TURN credentials without replacing the default STUN servers:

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

Open the printed URL (for example `http://127.0.0.1:4173`) in two tabs or **two different browsers** (such as Chrome and Safari/Firefox). Enter the same room name and click **Join room**.

- To test from another device on your LAN, run `HOST=0.0.0.0 npm run demo:tabs`.
- Stopping the server does not disconnect active peer-to-peer links.

### Option 2: Standalone single HTML file (zero server)

```sh
npm run demo
```

Open **dist/playground.html** directly in two browsers (`file://`). Enter the same room name and click **Join room**.

- By default, `dist/playground.html` uses `mqttSignaling()` for automatic discovery.
- For completely offline copy-paste exchange with zero network requests, open `dist/playground.html#mode=manual`.
- On a static HTTPS host without `/events`, the playground falls back to `tabSignaling()`.

### Read the example code

- [examples/playground/app.js](examples/playground/app.js) — Shows `joinRoom`, `createChannel('pointer')` (unreliable + sequence filtering), `createChannel('chat')` (reliable), checking `SendResult`, and manual exchange.
- [examples/playground/relay.js](examples/playground/relay.js) — Shows how to write a custom `Signaling` adapter using Server-Sent Events with a fallback to `tabSignaling()`.
- [examples/playground/index.html](examples/playground/index.html) — Minimal HTML markup for the playground.

## Project layout and tests

| Path                   | Purpose                                                       |
| ---------------------- | ------------------------------------------------------------- |
| `src/`                 | Core room lifecycle, channels, and signaling adapters         |
| `examples/playground/` | Interactive demo source                                       |
| `examples/build.mjs`   | Bundles the playground into one portable HTML file            |
| `examples/serve.mjs`   | Local dev server with SSE signaling relay                     |
| `tests/`               | Playwright E2E tests using real browser WebRTC data channels  |
| `dist/`                | Built ES modules, `.d.ts` declarations, and `playground.html` |

Run the test suite:

```sh
npm ci
npx playwright install chromium
npm test
```

To use an already-installed Google Chrome instead of downloading Chromium, run `MESHPOST_CHROME_CHANNEL=chrome npm test`.

For full limits, wire protocol details, edge cases, and the security model, read [docs/behavior.md](docs/behavior.md).
