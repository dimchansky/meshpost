# Meshpost

[![CI](https://github.com/dimchansky/meshpost/actions/workflows/ci.yml/badge.svg)](https://github.com/dimchansky/meshpost/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40dimchansky%2Fmeshpost)](https://www.npmjs.com/package/@dimchansky/meshpost)

**Live demo:** [dimchansky.github.io/meshpost](https://dimchansky.github.io/meshpost/) — open on two devices or browser tabs to test direct peer-to-peer cursors and chat.

Meshpost connects peers directly over WebRTC to exchange binary packets, typed messages, RPC calls, per-peer state, large files, and voice/media with **no central backend for app traffic**.

- **Direct peer-to-peer:** Browsers (and headless Node.js / Bun / Deno peers) connect directly to each other with no host election or central data relay.
- **Two delivery modes + batteries included:** Fast unreliable or ordered reliable packets, plus tree-shakeable typed codecs (`createCodecChannel`), request-response RPC (`createRpc`), per-peer state sync (`createPeerState`), chunked transfers (`createBlobChannel`), headless P2P voice (`createVoice`), and DTLS-bound `ECDSA P-256` identity (`createIdentity`).
- **Flexible E2E-encrypted discovery:** Built-in MQTT, port-443 Nostr (`kind: 25050`), WebSocket (with a ready-to-deploy Cloudflare Durable Object Worker), `BroadcastChannel`, and offline copy-paste signaling — connected peers keep talking even if discovery goes offline.
- **Zero runtime dependencies:** Pure TypeScript ES modules with granular `@dimchansky/meshpost/*` subpath exports (`importmap`-ready).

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
   import { joinRoom, publicSignaling } from '@dimchansky/meshpost'

   const encoder = new TextEncoder()
   const decoder = new TextDecoder()

   // Join a room. Browsers with the same appId and room name connect automatically
   // over local tabs + public MQTT + port-443 Nostr relays (plus optional wsUrls).
   const room = joinRoom('lobby', {
     appId: 'my-chat-app',
     signaling: publicSignaling()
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

   // Explicitly leave when your UI unmounts or the user clicks "Leave".
   // (Tab closes and F5 page reloads are handled automatically by Meshpost.)
   function leaveChat() {
     stop()
     room.leave()
   }
   ```

3. Use `createChannel` (or typed `createCodecChannel` with `jsonCodec` / `textCodec`) when your app has multiple message types so modules do not collide:

   ```ts
   import { createChannel, createCodecChannel, textCodec } from '@dimchansky/meshpost'

   const cursors = createChannel(room, 'cursor', { delivery: 'unreliable' })
   const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })

   cursors.onPacket((from, bytes) => updateCursor(from, bytes))
   chat.onMessage((from, text) => showChat(from, text))

   // Broadcast a cursor update to everyone.
   cursors.send(cursorBytes)

   // Send a reliable message to one specific peer and inspect the synchronous SendResult.
   const status = chat.send('hello', { to: peerId }).get(peerId)
   ```

## Choose a signaling adapter

Browsers need a signaling adapter only to find each other and start the connection. After that, data travels directly between browsers.

| Adapter                           | Best for                                                                              | Server needed?      |
| --------------------------------- | ------------------------------------------------------------------------------------- | ------------------- |
| `publicSignaling(options?)`       | All-in-one preset: local tabs + MQTT + port-443 Nostr + optional fast `wsUrls`        | No (optional WS)    |
| `mqttSignaling(options?)`         | Different browsers, devices, and networks out of the box                              | No (public relays)  |
| `nostrSignaling(options?)`        | Corporate/school Wi-Fi blocking MQTT ports (runs over port-443 `wss://`)              | No (public relays)  |
| `wsSignaling(url, options?)`      | Production apps with a primary WebSocket relay (see `examples/ws-worker/`)            | Your WS / CF Worker |
| `optionalWsSignaling(url, opts?)` | Opportunistic WS fast-path inside `combineSignaling` (silent fallback if unreachable) | Optional WS         |
| `tabSignaling()`                  | Multiple tabs in the same browser profile (works offline)                             | No                  |
| `manualSignaling(outgoing)`       | Completely offline browsers (no network needed) by copying and pasting text           | No                  |
| `withLocalTabs(primary)`          | Instant same-browser tabs + remote MQTT/Nostr/WS with accurate network state          | Same as `primary`   |
| `combineSignaling(...list)`       | Composing multiple network adapters (e.g. `mqttSignaling` + `nostrSignaling`)         | Depends on list     |
| Custom `Signaling`                | Custom transports (such as Server-Sent Events or an existing backend channel)         | Your server         |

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

> **Password note:** Pass `password: 'secret'` to `joinRoom()` so only peers with the same password can join the room. With `mqttSignaling()`, `nostrSignaling()`, and `wsSignaling()` (by default), this also end-to-end encrypts setup messages with `AES-256-GCM` so relays only see opaque ciphertexts. Browsers expose Web Crypto (`crypto.subtle`) only on `https://` pages or `http://localhost` (`127.0.0.1`), so using `password` with `mqttSignaling()`, `nostrSignaling()`, or default `wsSignaling()` on `file://` or plain `http://<lan-ip>` throws an error (pass `{ encrypt: false }` to `wsSignaling()` only for plaintext HTTP LAN testing; `tabSignaling()` and `manualSignaling()` work everywhere). Pass `{ privateTopic: true }` to `mqttSignaling()`, `nostrSignaling()`, or `wsSignaling()` when you also want to derive the relay topic/tag/room key cryptographically from `password` (disabling `'decrypt-failed'` wrong-password hints).

## Public API reference

### `joinRoom(name, options)`

Creates a room, assigns a random peer ID (`room.id`), and immediately starts looking for other peers.

- `name`: Room name. Must match `^[a-zA-Z0-9_-]{1,64}$`.
- Throws an error immediately if `name`, `appId`, `password`, timeouts, `maxPeers`, or `rtcConfig` are invalid.

| `RoomOptions` field     | Type                           | Default                        | Purpose                                                                                                          |
| ----------------------- | ------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `signaling`             | `Signaling`                    | _(required)_                   | Adapter that helps browsers find each other and start direct connections.                                        |
| `appId`                 | `string`                       | `'meshpost'`                   | Keeps your app's rooms separate from other apps on the same relay (`[a-zA-Z0-9._-]{1,64}`).                      |
| `password`              | `string`                       | `undefined`                    | Optional shared password. Isolates rooms and end-to-end encrypts setup messages on MQTT, Nostr, & WebSocket.     |
| `turnConfig`            | `readonly RTCIceServer[]`      | `[]`                           | Extra TURN (or STUN) servers appended to `rtcConfig.iceServers` (or `defaultIceServers` when omitted).           |
| `rtcConfig`             | `RTCConfiguration`             | `defaultIceServers`            | Custom WebRTC config. Keeps `defaultIceServers` unless you set `iceServers` (pass `{ iceServers: [] }` offline). |
| `handshakeTimeoutMs`    | `number`                       | `35_000`                       | Max time to wait per connection attempt before retrying.                                                         |
| `iceGatheringTimeoutMs` | `number`                       | `2_500`                        | Max time to wait for network addresses before starting a connection.                                             |
| `maxPeers`              | `number`                       | `32`                           | Maximum simultaneous peer connections.                                                                           |
| `identity`              | `PeerIdentity`                 | `undefined`                    | Optional persistent WebCrypto `ECDSA P-256` identity proven to peers over each WebRTC link (`room.peerUserId`).  |
| `RTCPeerConnection`     | `RTCPeerConnectionConstructor` | `globalThis.RTCPeerConnection` | Optional custom `RTCPeerConnection` constructor for headless runtimes (Node.js, Bun, Deno) or tests.             |

### `Room`

| Member                                                | Description                                                                                                                                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `room.id`                                             | Your peer ID (`string`). A page reload creates a new peer ID (and automatically reclaims any stale ghost session from the same tab).                                                                                            |
| `room.userId`                                         | Your verified 22-char `userId` (`string`) when `options.identity` was passed, or `null` if anonymous.                                                                                                                           |
| `room.peers`                                          | Current list of connected peer IDs (returns a fresh copy each time).                                                                                                                                                            |
| `room.signalingState`                                 | Current adapter state: `'connecting' \| 'online' \| 'offline' \| 'closed'`.                                                                                                                                                     |
| `room.peerUserId(peerId)`                             | Returns the cryptographically verified `userId` (`string`) of a connected peer (already verified before `onPeerJoin` fires), or `null` if anonymous or disconnected.                                                            |
| `room.send(bytes, options?: SendOptions)`             | Sends a `Uint8Array`. `options` accepts `{ to?: string, delivery?: Delivery }` (`Delivery` is `'unreliable' \| 'reliable'`, default `'unreliable'`). Returns `ReadonlyMap<string, SendResult>`.                                 |
| `room.getStats(peerId)`                               | Returns `Promise<PeerStats \| null>` with ping, route, byte counts, and send buffer sizes (`null` if not connected).                                                                                                            |
| `room.onPacket(fn, options?: ListenOptions)`          | Runs when a packet arrives (`(from, bytes, delivery) => ...`). Returns an unsubscribe function.                                                                                                                                 |
| `room.onDrain(fn, options?: ListenOptions)`           | Runs when a full send buffer has space again (`(peerId, delivery) => ...`, after `send()` returned `'busy'`). Returns unsubscribe.                                                                                              |
| `room.onPeerJoin(fn, options?: ListenOptions)`        | Runs when a peer finishes connecting and verifying its handshake (`(peerId) => ...`). Returns unsubscribe.                                                                                                                      |
| `room.onPeerLeave(fn, options?: ListenOptions)`       | Runs when a connected peer disconnects (`(peerId) => ...`). Returns unsubscribe.                                                                                                                                                |
| `room.onSignalingChange(fn, options?: ListenOptions)` | Runs on future `signalingState` changes (`(state, reason?) => ...`). Returns unsubscribe.                                                                                                                                       |
| `room.onError(fn, options?: ListenOptions)`           | Runs on structured room or signaling errors (`(error: RoomError) => ...`, codes `'room-full' \| 'ice-failed' \| 'media-error' \| 'auth-failed' \| 'decrypt-failed' \| 'clock-skew' \| 'signaling-error'`). Returns unsubscribe. |
| `room.addStream(stream, toOrOptions?)`                | Attaches a local `MediaStream` to all connected/future peers, or selectively via `peerId` or `AddStreamOptions` (`{ to?: string, tag?: string }`).                                                                              |
| `room.removeStream(stream, toOrOptions?)`             | Detaches a previously added local `MediaStream` from all peers, or from one peer (`peerId` or `RemoveStreamOptions` `{ to?: string }`).                                                                                         |
| `room.replaceStreamTrack(stream, oldTrack, newTrack)` | Hot-swaps a track inside an attached `MediaStream` via `RTCRtpSender.replaceTrack()` with zero WebRTC SDP renegotiation (`Promise<void>`).                                                                                      |
| `room.onPeerStream(fn, options?: ListenOptions)`      | Runs when a remote peer adds a `MediaStream` (`(peerId, stream, meta: PeerStreamMeta) => ...`, where `meta` has `{ tag?: string }`). Fires strictly after `onPeerJoin`. Returns unsubscribe.                                    |
| `room.onPeerStreamEnd(fn, options?: ListenOptions)`   | Runs when a remote peer removes a `MediaStream` or disconnects (`(peerId, stream, meta: PeerStreamMeta) => ...`). Returns unsubscribe.                                                                                          |
| `room.leave()`                                        | Leaves the room, tells peers you left, and closes all connections. Safe to call more than once.                                                                                                                                 |

All `on*` methods (on `Room`, `Channel`, `CodecChannel`, `PeerState`, `BlobChannel`, `Voice`, plus `rpc.handle()`) optionally accept `ListenOptions` (`{ once?: boolean, signal?: AbortSignal }`) to auto-unsubscribe after the first invocation or when an `AbortSignal` aborts. Meshpost multiplexes all subscriptions sharing the same `AbortSignal` onto a single native `'abort'` listener (avoiding Node.js `MaxListenersExceededWarning`). Note that `room.leave()` automatically unsubscribes all room/module listeners and rejects pending `rpc.call()` promises with `RpcError('closed')`, so a shared `AbortSignal` is only needed for earlier teardown while the room stays open.

`room.onError` emits a `RoomError` object: `{ code: RoomErrorCode, message: string, peerId?: string }`.

### Verifiable peer identity (`createIdentityStore` / `createIdentity`)

Zero-dependency persistent peer identity powered by native WebCrypto `ECDSA P-256` (`SHA-256`), with **DTLS certificate fingerprint channel binding** so signatures cannot be MitM-relayed or replayed across rooms, apps, or connections (even on unencrypted signaling relays):

- `createIdentityStore({ key, storage? }): IdentityStore` — race-safe persistent identity manager (`load()`, `rotate()`, `clear()`) backed by `localStorage` by default (safely degrading to ephemeral in-memory caching on `SecurityError`/non-DOM runtimes, coalescing concurrent `load()` calls, self-healing corrupt storage, and preventing `load()` vs `rotate()` races via a monotonic epoch). _(Security note: `localStorage` stores an extractable JWK readable by same-origin scripts; for stronger XSS isolation, use `createIdentity({ extractable: false })` with IndexedDB.)_
- Low-level primitives: `createIdentity(options?: CreateIdentityOptions)`, `exportIdentity(identity)`, `importIdentity(data, options?)`, and `isSerializedIdentity(value)`.
- Exported identity types: `PeerIdentity`, `SerializedIdentity`, `CreateIdentityOptions`, `IdentityStorage`, `IdentityStoreOptions`, `IdentityStore`.

```ts
import { createIdentityStore, joinRoom } from '@dimchansky/meshpost'

const identityStore = createIdentityStore({ key: 'my-app:identity' })
const identity = await identityStore.load()

const room = joinRoom('lobby', { signaling, identity })
console.log('My verified userId:', room.userId)

room.onPeerJoin((peerId) => {
  // Already verified over WebRTC with DTLS channel binding before onPeerJoin fires!
  console.log('Peer joined:', peerId, 'verified userId:', room.peerUserId(peerId))
})
```

### `createVoice(room, options?: VoiceOptions)`

Headless P2P voice chat controller built on top of `room.addStream()` / `room.onPeerStream()`:

- Plays incoming peer audio streams automatically via hidden `<audio autoplay playsinline>` elements (hydrating any streams already active when `createVoice(room)` is called, up to `4` streams per peer).
- Manages local microphone capture with instant soft-mute (`track.enabled`, zero WebRTC renegotiation) vs full hardware release (`stopMic()`), plus automatic cleanup when `room.leave()` runs.
- Tracks speaking peers (`speakingPeers`) and local mic activity (`selfSpeaking`) via a shared lazy `AudioContext` + `AnalyserNode` (routed through a `GainNode(0)` sink for WebKit/iOS Safari compatibility).
- Handles browser Autoplay Policy & iOS Safari quirks out of the box (lock-free `{ capture: true }` gesture unlocking on `pointerdown`/`pointerup`/`touchend`/`click`/`keydown`, iOS `'interrupted'` `AudioContext` recovery, `visibilitychange` foreground resume, and 6-path `navigator.audioSession` `'play-and-record'` save/restore).

| `VoiceOptions` field          | Type                            | Default                                                                     | Purpose                                                                                                                 |
| ----------------------------- | ------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `volume`                      | `number`                        | `1`                                                                         | Initial playback volume (`0` to `1`) for incoming peer audio.                                                           |
| `deafened`                    | `boolean`                       | `false`                                                                     | Start with incoming peer audio muted locally (`audio.muted = true`).                                                    |
| `deviceId`                    | `string \| null`                | `null`                                                                      | Preferred microphone `deviceId` (`null` / `''` for system default). Preserves `defaultAudioConstraints`.                |
| `fallbackToDefaultOnNotFound` | `boolean`                       | `false`                                                                     | On initial mic start (`toggleMic` / `startMic`), auto-retry with system default if `deviceId` fails with `'not-found'`. |
| `audioConstraints`            | `MediaTrackConstraints \| true` | `{ echoCancellation: true, noiseSuppression: true, autoGainControl: true }` | Audio track constraints passed to `getUserMedia`.                                                                       |
| `autoUnlock`                  | `boolean`                       | `true`                                                                      | Attach global `{ capture: true }` gesture & `visibilitychange` listeners to unlock blocked playback.                    |
| `speakingDetection`           | `boolean`                       | `true`                                                                      | Enable shared lazy `AudioContext` + `AnalyserNode` speaking detection.                                                  |
| `speakingThreshold`           | `number`                        | `0.03`                                                                      | RMS amplitude threshold (`0` to `1`) for `selfSpeaking` and `speakingPeers`.                                            |
| `speakingIntervalMs`          | `number`                        | `180`                                                                       | Polling interval in milliseconds (`50` to `60_000`) for speaking detection.                                             |
| `to`                          | `string`                        | `undefined`                                                                 | Scope outgoing microphone audio to a single target peer ID (incoming audio from all peers plays).                       |
| `streamTag`                   | `string`                        | `'voice'`                                                                   | Stream tag attached to outgoing mic streams and matched on incoming streams (`[a-zA-Z0-9._-]{1,32}`).                   |
| `strictStreamTag`             | `boolean`                       | `false`                                                                     | When `true`, also ignore untagged (`meta.tag === undefined`) incoming audio streams.                                    |

| `Voice` member                                | Description                                                                                                                                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice.micStatus`                             | Current `MicStatus`: `'off' \| 'requesting' \| 'live' \| 'muted' \| 'error'`.                                                                                                                                 |
| `voice.micError`                              | `MicError \| null` (`{ code: MicErrorCode, message: string }`; codes: `'permission-denied' \| 'not-found' \| 'in-use' \| 'insecure-context' \| 'room-closed' \| 'unknown'`).                                  |
| `voice.deviceId`                              | Active or selected microphone `deviceId` (`string`), or `null` for system default.                                                                                                                            |
| `voice.autoplayBlocked`                       | `true` while any incoming `<audio>` element was blocked by browser Autoplay Policy and awaits a user gesture.                                                                                                 |
| `voice.deafened`                              | Whether incoming peer audio is muted locally.                                                                                                                                                                 |
| `voice.volume`                                | Current master incoming playback volume (`0` to `1`).                                                                                                                                                         |
| `voice.selfSpeaking`                          | `true` when local microphone is `'live'` and exceeds `speakingThreshold`.                                                                                                                                     |
| `voice.remotePeers`                           | Snapshot array of peer IDs currently sending voice audio.                                                                                                                                                     |
| `voice.speakingPeers`                         | Snapshot array of remote peer IDs whose incoming audio currently exceeds `speakingThreshold` (independent of `deafened` / `mutedPeers`; filter locally if your UI hides speaking indicators for muted peers). |
| `voice.mutedPeers`                            | Snapshot array of remote peer IDs locally muted via `voice.setPeerMuted(peerId, true)`.                                                                                                                       |
| `voice.peerVolumes`                           | Sparse read-only map (`Readonly<Record<string, number>>`) of overridden per-peer playback volumes (`!== 1`; omitted peers default to `1`).                                                                    |
| `voice.getSnapshot()`                         | Returns an immutable `VoiceSnapshot` object with all 11 state fields above (`Voice extends VoiceSnapshot`).                                                                                                   |
| `voice.toggleMic()`                           | Acquires mic on first call (`'off' \| 'error'` → `'requesting'` → `'live'`), or toggles soft-mute (`'live'` ↔ `'muted'`). Coalesces concurrent `'requesting'` calls.                                         |
| `voice.startMic()`                            | Acquires mic if inactive, or unmutes if `'muted'`. Coalesces concurrent `'requesting'` calls; resolves to `'off'` if closed.                                                                                  |
| `voice.setMuted(muted)`                       | Soft-mutes (`true`) or unmutes (`false`) an already-acquired mic (`'live' \| 'muted'`). No-op otherwise.                                                                                                      |
| `voice.stopMic()`                             | Detaches stream from room (`removeStream`), cancels any pending `getUserMedia`, and stops hardware tracks (`track.stop()`).                                                                                   |
| `voice.switchDevice(deviceId?)`               | Selects or hot-swaps microphone device (`string \| null \| undefined`) via `room.replaceStreamTrack()` with zero WebRTC SDP renegotiation (`Promise<MicStatus>`).                                             |
| `voice.setVolume(volume)`                     | Sets master incoming playback volume (`0` to `1`, clamped; throws `RangeError` if non-finite).                                                                                                                |
| `voice.setPeerVolume(peerId, volume)`         | Sets local playback volume (`0` to `1`, clamped, scaled by master `voice.volume`) for one peer.                                                                                                               |
| `voice.getPeerVolume(peerId)`                 | Returns configured local playback volume (`0` to `1`, default `1`) for `peerId`.                                                                                                                              |
| `voice.setDeafened(deafened)`                 | Mutes (`true`) or unmutes (`false`) incoming remote `<audio>` elements locally (unmuting also calls `unlockAudio()`).                                                                                         |
| `voice.setPeerMuted(peerId, muted)`           | Locally mutes (`true`) or unmutes (`false`) incoming audio from one peer (independent of `deafened`).                                                                                                         |
| `voice.isPeerMuted(peerId)`                   | Returns whether `peerId` is locally muted via `setPeerMuted()`.                                                                                                                                               |
| `voice.unlockAudio()`                         | Synchronously retries `AudioContext.resume()` and `audio.play()` on paused remote streams (e.g. from a custom unlock banner click).                                                                           |
| `voice.onChange(fn, options?: ListenOptions)` | Subscribes to `VoiceSnapshot` changes (`(snapshot: VoiceSnapshot) => ...`). Returns unsubscribe.                                                                                                              |
| `voice.close()`                               | Releases mic tracks, removes hidden `<audio>` elements, closes `AudioContext`, restores `audioSession`, and detaches all listeners (runs automatically on `room.leave()`).                                    |

Exported voice helpers & types: `listAudioInputs()`, `onAudioInputsChange(fn, options?: ListenOptions)`, `AudioInputDevice`, `Voice`, `VoiceOptions`, `VoiceSnapshot`, `MicStatus`, `MicError`, `MicErrorCode`.

```ts
import { createVoice } from '@dimchansky/meshpost'

const voice = createVoice(room)

// Synchronous state inspection (e.g. exit Pointer Lock in 3D games only before first permission prompt)
if (voice.micStatus === 'off' || voice.micStatus === 'error') {
  document.exitPointerLock?.()
}
await voice.toggleMic() // 1st call: getUserMedia + addStream ('live'); next calls: soft-mute ('muted' <-> 'live')

voice.onChange((snap) => {
  // snap: { micStatus, micError, deviceId, autoplayBlocked, deafened, volume, selfSpeaking, remotePeers, speakingPeers, mutedPeers, peerVolumes }
  if (snap.autoplayBlocked) showUnlockBanner()
})

voice.setVolume(0.8)
voice.setDeafened(false)
voice.stopMic() // Release microphone hardware while staying in the room (voice.close() runs automatically on room.leave())
```

#### Low-level `MediaStream` API (`addStream` / `onPeerStream`)

For custom video, screen sharing, or bespoke audio pipelines, use the low-level `Room` methods directly:

```ts
const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
room.addStream(screen, { tag: 'screen' }) // Tagged so createVoice() will not hijack screen audio!

room.onPeerStream((peerId, stream, meta) => {
  if (meta.tag === 'screen') {
    videoEl.srcObject = stream
  }
})
room.onPeerStreamEnd((peerId, stream, meta) =>
  console.log('Stream ended:', peerId, stream.id, meta.tag)
)

// Hot-swap a track (e.g. camera/mic switch) with zero WebRTC SDP renegotiation:
await room.replaceStreamTrack(screen, oldVideoTrack, newVideoTrack)
oldVideoTrack.stop()

// Later: detach from room and stop local tracks yourself.
room.removeStream(screen)
for (const track of screen.getTracks()) track.stop()
```

> **Note:** `removeStream()` and `replaceStreamTrack()` do not stop local `MediaStreamTrack`s (call `track.stop()` when done, or use `createVoice()`), and streams with 0 tracks or tracks added manually to a `MediaStream` _without_ `replaceStreamTrack()` are not renegotiated automatically.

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

Creates a named message stream (such as `'chat'` or `'cursor'`) on your existing room connections, dispatched in `O(1)` time through a single shared per-`Room` router. Each channel only receives packets sent to its own name and delivery mode.

- `name`: 1–64 UTF-8 bytes. Uses `1 + nameBytes.length` bytes of the 16,384-byte packet limit.
- `options` (`ChannelOptions`): `{ delivery?: Delivery }`. Defaults to `'unreliable'`.
- Returns a `Channel` with `{ name, delivery, send(bytes, options?: ChannelSendOptions), onPacket((from, bytes) => ..., options?: ListenOptions) }` (`ChannelSendOptions` is `{ to?: string }`).

### `createCodecChannel(room, name, codec, options?: ChannelOptions)`

Creates a typed logical channel using a synchronous `Codec<T>` (`{ encode(value: T): Uint8Array, decode(bytes: Uint8Array): T }`), **preserving synchronous `ReadonlyMap<string, SendResult>` backpressure** on `send()` while automatically ignoring malformed incoming frames (without consuming `{ once: true }` subscriptions).

- Built-in codecs:
  - `jsonCodec<T>(validate?)` — UTF-8 JSON serializer/deserializer. Pass a TypeScript type guard (`(v): v is ChatMsg => ...`) to validate untrusted peer input and infer `Codec<ChatMsg>` automatically.
  - `textCodec` — Strict UTF-8 string codec (`Codec<string>`).
  - `binaryCodec` — Zero-copy `Uint8Array` identity codec (`Codec<Uint8Array>`).
- Returns a `CodecChannel<T>` with `{ name, delivery, send(value, options?: ChannelSendOptions), onMessage((from, value) => ..., options?: ListenOptions) }`.

```ts
import { createCodecChannel, jsonCodec } from '@dimchansky/meshpost'

interface ChatMsg {
  text: string
}

const isChatMsg = (v: unknown): v is ChatMsg =>
  Boolean(v) && typeof v === 'object' && typeof (v as ChatMsg).text === 'string'

const chat = createCodecChannel(room, 'chat', jsonCodec(isChatMsg), { delivery: 'reliable' })
chat.onMessage((from, msg) => console.log(from, msg.text))
chat.send({ text: 'hello!' })
```

### `createRpc<Req, Res>(room, name, options?: RpcOptions<Req, Res>)`

Creates a lightweight reliable request-response RPC endpoint over `createChannel(room, name, { delivery: 'reliable' })` with automatic correlation IDs, `timeoutMs`, `AbortSignal`, `onPeerLeave` disconnect rejection, anti-spoofing peer verification, and immediate structured `RpcError` codes (`'timeout' | 'aborted' | 'disconnected' | 'unavailable' | 'busy' | 'too-large' | 'unhandled' | 'remote-error' | 'closed'`).

- `options` (`RpcOptions<Req, Res>`): `{ timeoutMs?, requestCodec?, responseCodec?, maxPendingCalls?, maxConcurrentPerPeer? }` (defaults: `10_000` ms timeout, `jsonCodec()`, `256` max pending calls, `16` max concurrent incoming requests per peer).
- Returns an `RpcEndpoint<Req, Res>` with `{ name, call(peerId, request, options?: RpcCallOptions), handle((from, request) => response | Promise<response>, options?: ListenOptions), close() }` (`RpcCallOptions` is `{ timeoutMs?: number, signal?: AbortSignal }`; exported error types: `RpcError`, `RpcErrorCode`).

```ts
import { createRpc } from '@dimchansky/meshpost'

const ping = createRpc<{ sentAt: number }, { serverNow: number }>(room, 'ping', {
  timeoutMs: 5_000
})

ping.handle(() => ({ serverNow: Date.now() }))

const { serverNow } = await ping.call(peerId, { sentAt: Date.now() })
```

### `createPeerState<T>(room, name, options?: PeerStateOptions<T>)`

Creates a single-writer per-peer state synchronization store (zero CRDT bloat): each peer owns its own slot (`set(value)` / `clear()`), while remote peers' latest states are automatically ordered via RFC 1982 `u32` sequence numbers, **hydrated reliably on `onPeerJoin`** (even when live updates use `delivery: 'unreliable'`), cleaned up on `onPeerLeave`, and coalesced in `O(1)` memory on `room.onDrain` when send buffers are `'busy'`.

- `options` (`PeerStateOptions<T>`): `{ delivery?: Delivery, codec?: Codec<T>, initial?: T, coalesce?: boolean }` (defaults: `delivery: 'reliable'`, `codec: jsonCodec()`, `coalesce: true`).
- Returns a `PeerState<T>` with `{ name, delivery, getSelf(), get(peerId), getAll(), set(value), clear(), onChange((peerId, next, prev, reason: PeerStateChangeReason) => ..., options?: ListenOptions), close() }` where `reason` is `'set' | 'clear' | 'leave'`.

```ts
import { createPeerState } from '@dimchansky/meshpost'

const cursors = createPeerState<{ x: number; y: number }>(room, 'cursor', {
  delivery: 'unreliable',
  coalesce: true
})

cursors.onChange((peerId, pos) => {
  if (!pos)
    removeCursor(peerId) // Peer left or called clear()
  else renderCursor(peerId, pos.x, pos.y)
})

cursors.set({ x: 0.5, y: 0.25 })
```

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

- `publicSignaling({ wsUrls?, mqtt?, nostr?, localTabs?, wsEncrypt?, privateTopic?, appId?, wsHandshakeTimeoutMs?, handshakeTimeoutMs?, WebSocket?, onTransportChange? })` — Ready-made URL-agnostic composite adapter combining `mqttSignaling()` + port-443 `nostrSignaling()`, wrapped in `withLocalTabs(...)` (defaults: `mqtt: true`, `nostr: true`, `localTabs: true`, `wsEncrypt: true`, `privateTopic: false`, `wsHandshakeTimeoutMs: 4_000`, `handshakeTimeoutMs: 10_000`), plus zero or more app-supplied opportunistic WebSocket relays (`wsUrls?: string | readonly string[]`, max `8` unique URLs). Any unreachable or `403`-rejected `wsUrls` entry closes silently without reconnect storms while public relays carry the room. Pass `onTransportChange?: (event: PublicTransportEvent) => void` to observe per-transport (`'ws' | 'mqtt' | 'nostr' | 'tabs'`) lifecycle transitions (`state`, optional `url` for `'ws'`, and optional `reason`); note that per the WHATWG WebSocket spec, browsers hide HTTP `403`/TLS failure details behind opaque close code `1006`, while client-side handshake timeouts and non-`1006` close codes appear in `reason`.
- `mqttSignaling({ urls?, appId?, password?, privateTopic?, handshakeTimeoutMs?, WebSocket? })` — Connects browsers across different devices and networks using built-in public MQTT relay servers (`defaultMqttRelays`), with optional `AES-256-GCM` E2E encryption, `privateTopic` topic hiding, and optional custom `WebSocket` constructor injection.
- `nostrSignaling({ urls?, appId?, password?, privateTopic?, handshakeTimeoutMs?, WebSocket? })` — Zero-server signaling over public **port-443** NIP-01 Nostr relays (`defaultNostrRelays`) using ephemeral `kind: 25050` events (never persisted by relays), pure-TS BIP-340 Schnorr signatures (0 dependencies, tree-shakeable), optional `AES-256-GCM` E2E encryption + `privateTopic` tag hiding, and optional custom `WebSocket` constructor injection.
- `wsSignaling(url, { reconnect?, handshakeTimeoutMs?, pingIntervalMs?, encrypt?, privateTopic?, WebSocket? })` — Connects browsers through your own WebSocket (`ws://` / `wss://`) signaling server (defaults: `reconnect: true`, `handshakeTimeoutMs: 10_000`, `pingIntervalMs: 25_000`, `encrypt: true`, `privateTopic: false`). Automatically appends `?room=<roomKey>` for stateless per-room sharding and E2E-encrypts signaling (`box` envelopes) when `password` is set. See [examples/ws-worker/](examples/ws-worker/README.md) for a ready-to-deploy Cloudflare Worker + Durable Object (WebSocket Hibernation) relay, or [examples/serve.mjs](examples/serve.mjs) for Node.js.
- `optionalWsSignaling(url, { handshakeTimeoutMs?, pingIntervalMs?, encrypt?, privateTopic?, WebSocket? })` — Opportunistic `wsSignaling` wrapper (`reconnect: false`, `4,000` ms default handshake timeout) that transitions cleanly to `'closed'` (forwarding the close/timeout `reason`) and suppresses `'signaling-error'` if unreachable while preserving `'decrypt-failed'` and `'clock-skew'` diagnostics.
- `withLocalTabs(primary)` — Decorates a network signaling adapter (`mqttSignaling()`, `wsSignaling()`, etc.) with instant same-browser `BroadcastChannel` discovery (`tabSignaling()`) while **preserving `primary`'s `SignalingState`** for `room.signalingState` / `room.onSignalingChange` (avoiding a stuck `'online'` state when internet connectivity drops, while still connecting local tabs offline). Safely falls back to `primary` on `file:` / opaque origins or when `BroadcastChannel` is unavailable.
- `combineSignaling(...adapters)` — Combines multiple `Signaling` adapters, merging peer rosters and keeping discovery online as long as any child adapter is online (e.g. `combineSignaling(wsSignaling('wss://primary.example/ws'), mqttSignaling())`).
- `tabSignaling()` — Connects tabs open to the same site (same protocol, domain, and port) in the same browser. Works offline with no server.
- `manualSignaling(outgoing)` — Connects completely offline browsers by copying and pasting text. Returns `{ signaling, contact(), accept(text), forget(peerId) }`.
- `defaultIceServers` — Built-in Cloudflare and Google public servers (STUN) that help browsers find their public network address.
- Custom adapter types and helpers: `Signaling`, `Discovery`, `SignalingSession`, `SignalingState`, `SignalingErrorCode`, `Signal`, `IceCandidatePayload`, `RoomError`, `RoomErrorCode`, `ListenOptions`, `ManualSignaling`, `PublicSignalingOptions`, `PublicTransportKind`, `PublicTransportEvent`, `MqttSignalingOptions`, `NostrSignalingOptions`, `WsSignalingOptions`, `OptionalWsSignalingOptions`, `RTCPeerConnectionConstructor`, `WebSocketConstructor`, `defaultMqttRelays`, `defaultNostrRelays`, `isSignal`, `isUuid`, and `withLoopbackFallback` (adds a local `127.0.0.1` fallback for same-machine connections).

## Connecting through strict firewalls (TURN)

- Most home, mobile, and same-computer connections work out of the box using Meshpost's built-in public STUN servers (`defaultIceServers`) and local-device fallback.
- Strict corporate firewalls and restrictive routers block direct connections. For those networks, add a TURN relay server (a server that forwards traffic when a direct link fails).
- Add your TURN credentials directly or fetch short-lived credentials from Meshpost's reference Cloudflare Worker ([examples/turn-worker/](examples/turn-worker/README.md)) using `fetchTurnCredentials(url, options?: FetchTurnOptions)` (`options`: `{ accessKey?, signal?, timeoutMs? }`; `5,000` ms default timeout, `timeoutMs: 0` disables timeout, `redirect: 'error'`, `64 KiB` response cap):

```ts
import { fetchTurnCredentials, joinRoom, mqttSignaling, withLocalTabs } from '@dimchansky/meshpost'

const turnConfig = await fetchTurnCredentials('https://your-turn.workers.dev', {
  accessKey: 'shared-key'
})

const room = joinRoom('lobby', {
  appId: 'my-app',
  signaling: withLocalTabs(mqttSignaling()),
  turnConfig
})
```

### Subpath exports & bundler-free `<script type="importmap">`

Every feature module is available as a dedicated subpath export (`@dimchansky/meshpost/room`, `/channel`, `/rpc`, `/state`, `/blob`, `/voice`, `/turn`, `/identity`, `/public`, `/mqtt`, `/nostr`, `/ws`, `/tabs`, `/manual`, `/combine`, `/signaling`) so bundler-free `<script type="importmap">` apps only download the modules they actually import:

```html
<script type="importmap">
  {
    "imports": {
      "@dimchansky/meshpost/room": "https://cdn.jsdelivr.net/npm/@dimchansky/meshpost/dist/room.js",
      "@dimchansky/meshpost/nostr": "https://cdn.jsdelivr.net/npm/@dimchansky/meshpost/dist/nostr.js",
      "@dimchansky/meshpost/channel": "https://cdn.jsdelivr.net/npm/@dimchansky/meshpost/dist/channel.js"
    }
  }
</script>
<script type="module">
  import { joinRoom } from '@dimchansky/meshpost/room'
  import { nostrSignaling } from '@dimchansky/meshpost/nostr'
  import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'

  const room = joinRoom('lobby', { password: 'secret', signaling: nostrSignaling() })
  const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
</script>
```

### Headless peers (Node.js 22+, Bun, Deno)

Inject a userland `RTCPeerConnection` implementation (such as `werift` or `@roamhq/wrtc`) — and optionally a custom `WebSocket` constructor — without mutating `globalThis`:

```ts
import { RTCPeerConnection } from 'werift'
import { joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'

const botRoom = joinRoom('game-1', {
  password: 'secret',
  RTCPeerConnection,
  signaling: wsSignaling('wss://relay.example/ws') // Node 22+, Bun, & Deno provide global WebSocket (or pass { WebSocket })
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

- By default, `dist/playground.html` combines `mqttSignaling()` and port-443 `nostrSignaling()` when opened via `file://` or hosted on a public `https://` origin (wrapped in `withLocalTabs(...)` on HTTP/HTTPS).
- For completely offline copy-paste exchange with zero network requests, open `dist/playground.html#mode=manual` (or click **Offline mode** on the join screen).
- When hosted on `localhost` or a LAN host without the demo's local `/ws` relay server, it automatically falls back to `tabSignaling()` (same-browser tabs only).

### Read the example code

All `@dimchansky/meshpost` usage in the playground is intentionally concentrated in **one file** so you can learn the full API in one place:

- [examples/playground/mesh.js](examples/playground/mesh.js) — **Start here.** Single facade using `@dimchansky/meshpost/*` subpath imports to wire `joinRoom()`, `createIdentityStore()`, signaling adapters (`publicSignaling({ onTransportChange })`, `withLocalTabs`, `wsSignaling`, `manualSignaling`), `fetchTurnCredentials()`, `createPeerState()` (`presence`, `cursor`), `createChannel()` (`ripple`, `draw`), `createCodecChannel()` + `jsonCodec()` (`chat`, `direct`), `createRpc()` (`ping`), `createBlobChannel()` (`draw-snap`, `file`), `createVoice()` + `listAudioInputs()` / `onAudioInputsChange()`, `ListenOptions` (`{ signal }`), `room.onError()`, and `room.getStats()`.
- [examples/playground/relay.js](examples/playground/relay.js) — `autoSignaling()` composing `tabSignaling()` and `optionalWsSignaling()` with per-transport status reporting and a silent fallback to `tabSignaling()` on plain static localhost servers.
- [examples/playground/codec.js](examples/playground/codec.js) — Pure binary codecs (`cursorCodec`, canvas strokes, file metadata envelopes) and payload type guards.
- [examples/playground/canvas.js](examples/playground/canvas.js) — Collaborative 2D drawing canvas and remote cursor/ripple overlays.
- [examples/playground/voice.js](examples/playground/voice.js) — Thin DOM binding connecting microphone buttons, persistent pre-join/live mic selector (`listAudioInputs`, `onAudioInputsChange`, `switchDevice`, `fallbackToDefaultOnNotFound`), per-peer volume/mute controls, autoplay banner, and `KeyM` to `createVoice()`.
- [examples/playground/session.js](examples/playground/session.js) — Compact `#c=` invite URLs and `sessionStorage` auto-rejoin.
- [examples/playground/app.js](examples/playground/app.js) — Thin UI controller connecting DOM controls to `mesh.js` and the helper modules.
- [examples/playground/index.html](examples/playground/index.html) — Minimal HTML markup for the playground.
- [examples/ws-worker/](examples/ws-worker/README.md) — Ready-to-deploy Cloudflare Worker + Durable Object (WebSocket Hibernation) signaling server for `wsSignaling()` with per-room sharding and zero-wake keepalives.
- [examples/turn-worker/](examples/turn-worker/README.md) — Ready-to-deploy Cloudflare Worker template that issues short-lived TURN credentials (supporting Metered Open Relay, Cloudflare Realtime TURN, and self-hosted `coturn`) behind an `Origin` allowlist and shared access key.

## Project layout and tests

| Path                    | Purpose                                                                           |
| ----------------------- | --------------------------------------------------------------------------------- |
| `src/`                  | Core room lifecycle, channels, state, RPC, voice, and signaling adapters          |
| `examples/playground/`  | Interactive demo source                                                           |
| `examples/ws-worker/`   | Optional Cloudflare Worker + Durable Object (Hibernation) relay for `wsSignaling` |
| `examples/turn-worker/` | Optional Cloudflare Worker credential broker for Metered, CF TURN, or `coturn`    |
| `examples/build.mjs`    | Bundles the playground into one portable HTML file                                |
| `examples/serve.mjs`    | Local dev server with WebSocket (`/ws`) and SSE signaling relays                  |
| `tests/`                | Playwright E2E tests using real browser WebRTC data channels                      |
| `dist/`                 | Built ES modules, `.d.ts` declarations, and `playground.html`                     |

Run the test suite:

```sh
npm ci
npx playwright install chromium
npm test
```

To use an already-installed Google Chrome instead of downloading Chromium, run `MESHPOST_CHROME_CHANNEL=chrome npm test`.

For full limits, wire protocol details, edge cases, and the security model, read [docs/behavior.md](docs/behavior.md).

## Runtime support

- Runs in modern browsers (Chrome, Firefox, Safari) with WebRTC `RTCDataChannel`, `WebSocket`, and `BroadcastChannel`, as well as headless runtimes (Node.js 22+, Bun, Deno) when passing `RTCPeerConnection` (and optional `WebSocket`) constructors.
- `mqttSignaling()`, `nostrSignaling()`, and `wsSignaling()` (unless `encrypt: false`) with `password` — as well as `createIdentity()` — use Web Crypto (`crypto.subtle`), which in browsers requires `https://` or `http://localhost` (`127.0.0.1`).

## License

MIT — see [LICENSE](LICENSE).
