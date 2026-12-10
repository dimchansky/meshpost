# API Reference

`@dimchansky/meshpost` is a zero-dependency ESM package with `"sideEffects": false`. Import from granular subpaths for optimal tree-shaking, or from the root barrel `@dimchansky/meshpost` for convenience.

## Package entry points

| Subpath                          | Purpose                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------- |
| `@dimchansky/meshpost`           | Root barrel re-exporting all public symbols and types                                               |
| `@dimchansky/meshpost/room`      | `joinRoom`, `generateRoomSecret`, `defaultIceServers`, core `Room` types                            |
| `@dimchansky/meshpost/channel`   | `createChannel`, `createCodecChannel`, `binaryCodec`, `textCodec`, `jsonCodec`                      |
| `@dimchansky/meshpost/state`     | `createPeerState` (replicated per-peer state with auto-hydration & drain coalescing)                |
| `@dimchansky/meshpost/rpc`       | `createRpc`, `RpcError` (typed request-response RPC)                                                |
| `@dimchansky/meshpost/blob`      | `createBlobChannel` (chunked reliable binary transfers >16 KiB)                                     |
| `@dimchansky/meshpost/voice`     | `createVoice`, `listAudioInputs`, `onAudioInputsChange`                                             |
| `@dimchansky/meshpost/camera`    | `createCamera`, `attachVideo`, `observeVideoView`, `listVideoInputs`, `onVideoInputsChange`         |
| `@dimchansky/meshpost/identity`  | `createIdentity`, `createIdentityStore`, `exportIdentity`, `importIdentity`, `isSerializedIdentity` |
| `@dimchansky/meshpost/turn`      | `fetchTurnCredentials`                                                                              |
| `@dimchansky/meshpost/public`    | `publicSignaling` (out-of-the-box WS + MQTT + Nostr + LocalTabs pool)                               |
| `@dimchansky/meshpost/ws`        | `wsSignaling`, `optionalWsSignaling`                                                                |
| `@dimchansky/meshpost/mqtt`      | `mqttSignaling`, `defaultMqttRelays`                                                                |
| `@dimchansky/meshpost/nostr`     | `nostrSignaling`, `defaultNostrRelays`                                                              |
| `@dimchansky/meshpost/tabs`      | `tabSignaling`                                                                                      |
| `@dimchansky/meshpost/manual`    | `manualSignaling`                                                                                   |
| `@dimchansky/meshpost/combine`   | `combineSignaling`, `withLocalTabs`                                                                 |
| `@dimchansky/meshpost/signaling` | `observeSignaling`, `isUuid`, `isSignal`, `withLoopbackFallback`, adapter types                     |

---

## `@dimchansky/meshpost/room`

- `joinRoom(name: string, options: RoomOptions): Room` — Joins a room and starts peer discovery immediately.
- `generateRoomSecret(): string` — Generates a cryptographically random 128-bit room secret encoded as 22 base64url characters (`crypto.getRandomValues(new Uint8Array(16))`).
- `defaultIceServers: readonly RTCIceServer[]` — Built-in Cloudflare and Google public STUN servers.

### `RoomOptions`

| Option                  | Type                           | Default                        | Notes                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------- | ------------------------------ | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `signaling`             | `Signaling`                    | **required**                   | Signaling adapter factory                                                                                                                                                                                                                                                                                                                                                                                    |
| `appId`                 | `string`                       | `'meshpost'`                   | Application namespace isolating rooms across apps                                                                                                                                                                                                                                                                                                                                                            |
| `password`              | `string`                       | —                              | Optional non-empty shared secret enabling mandatory DTLS-bound `PeerLink` mutual `HMAC-SHA256` auth & `AES-256-GCM` signaling (`privateTopic: true` default); requires `crypto.subtle` and an RFC 8122-compliant WebRTC stack (prefer `generateRoomSecret()`)                                                                                                                                                |
| `rtcConfig`             | `RTCConfiguration`             | —                              | Custom WebRTC config; keeps `defaultIceServers` unless `iceServers` is set                                                                                                                                                                                                                                                                                                                                   |
| `turnConfig`            | `readonly RTCIceServer[]`      | —                              | Extra TURN/STUN servers appended to `rtcConfig.iceServers` or `defaultIceServers`                                                                                                                                                                                                                                                                                                                            |
| `handshakeTimeoutMs`    | `number`                       | `35000`                        | Max ms per connection attempt before retrying                                                                                                                                                                                                                                                                                                                                                                |
| `iceGatheringTimeoutMs` | `number`                       | `2500`                         | Soft cap ms for ICE gathering on non-trickle adapters                                                                                                                                                                                                                                                                                                                                                        |
| `maxPeers`              | `number`                       | `32`                           | Maximum simultaneous established (`ready`) peer connections (unauthenticated `pending` links have a separate `min(maxPeers, 32)` budget)                                                                                                                                                                                                                                                                     |
| `identity`              | `PeerIdentity`                 | —                              | Optional WebCrypto ECDSA P-256 identity proven over each DTLS link                                                                                                                                                                                                                                                                                                                                           |
| `RTCPeerConnection`     | `RTCPeerConnectionConstructor` | `globalThis.RTCPeerConnection` | Custom constructor for headless runtimes (e.g. Node.js 22+) or tests; protected rooms and DTLS-bound `identity` verification require RFC 8122 DTLS certificate fingerprint verification in both DTLS roles (native browser WebRTC engines — where CI verifies `PeerLink` fingerprint binding — and pinned `werift@0.29.3`, where CI runs the 2-role × 4-case certificate-mismatch matrix; see `SECURITY.md`) |

### `Room`

- Properties: `id: string`, `userId: string | null`, `peers: readonly string[]`, `signalingState: SignalingState`.
- Identity: `peerUserId(peerId: string): string | null`.
- Data: `send(bytes: Uint8Array, options?: SendOptions): ReadonlyMap<string, SendResult>`, `onPacket(fn, options?)`, `onDrain(fn, options?)`.
  - `Delivery = 'unreliable' | 'reliable'` (default `'unreliable'`).
  - `SendResult = 'accepted' | 'unavailable' | 'busy' | 'too-large'`.
- Lifecycle & diagnostics: `onPeerJoin(fn, options?)`, `onPeerLeave(fn, options?)`, `onSignalingChange(fn, options?)`, `onError(fn, options?)`, `getStats(peerId): Promise<PeerStats | null>`, `getMediaStats(peerId): Promise<PeerMediaStats | null>`, `leave(): void`.
  - `RoomErrorCode = 'room-full' | 'ice-failed' | 'media-error' | 'encoding-failed' | 'auth-failed' | SignalingErrorCode`.
  - `PeerStats = { rttMs: number | null, route: 'direct' | 'relay' | 'unknown', bytesSent: number, bytesReceived: number, bufferedUnreliable: number, bufferedReliable: number }`.
  - `PeerMediaStats = { audio: { sent: readonly AudioSendStats[], received: readonly AudioReceiveStats[] }, video: { sent: readonly VideoSendStats[], received: readonly VideoReceiveStats[] } }`, one entry per media stream on the link. Audio entries extend `AudioStreamStats = { streamId, tag: string | null, timestamp }`; `AudioSendStats` adds `bytesSent`, `packetsSent`; `AudioReceiveStats` adds `bytesReceived`, `packetsReceived`, `packetsLost`, `jitterMs: number | null`. Video entries extend `VideoStreamStats = { streamId, tag: string | null, width: number | null, height: number | null, framesPerSecond: number | null, timestamp }`; `VideoSendStats` adds `bytesSent`, `qualityLimitationReason: 'none' | 'cpu' | 'bandwidth' | 'other' | null` and `encoding: VideoEncodingStats | null` (`{ active, maxBitrate, scaleResolutionDownBy }`, the parameters the library last applied; `null`: browser default); `VideoReceiveStats` adds `bytesReceived`.
- Media streams: `addStream(stream, toOrOptions?: string | AddStreamOptions): boolean` (targets must be joined peers; identity-bound, see behavior.md), `removeStream(stream, toOrOptions?: string | RemoveStreamOptions)`, `replaceStreamTrack(stream, oldTrack, newTrack): Promise<void>`, `onPeerStream(fn, options?)`, `onPeerStreamEnd(fn, options?)`.
  - `AddStreamOptions = { to?: string, tag?: string }` (`tag`: `1..32` chars `[a-zA-Z0-9._-]`).
  - `PeerStreamMeta = { readonly tag?: string }`.
  - `addStream()` snapshots the stream's tracks on its first call and never mutates the caller's `MediaStream`; `addStream()` / `removeStream()` apply asynchronously per link. `replaceStreamTrack()` swaps the track in that snapshot and resolves once every link has converged or been dropped (`'media-error'`); it rejects only for invalid arguments or room state, never because a peer failed. See [behavior.md](./behavior.md#media-streams-addstream-removestream-replacestreamtrack).
- `ListenOptions = { once?: boolean, signal?: AbortSignal }` — supported on every `on*` method across the library.

---

## `@dimchansky/meshpost/channel`

- `createChannel(room: Room, name: string, options?: ChannelOptions): Channel`
  - Multiplexes a named channel (`1..64` UTF-8 bytes) over the room's existing data channels in `O(1)` dispatch time.
  - `ChannelOptions = { delivery?: Delivery }` (default `'unreliable'`).
  - `Channel`: `name`, `delivery`, `maxPayloadBytes` (`16384 - 1 - utf8(name).length`), `send(bytes, options?: { to?: string }): ReadonlyMap<string, SendResult>`, `onPacket(fn, options?)`.
- `createCodecChannel<T>(room: Room, name: string, codec: Codec<T>, options?: ChannelOptions): CodecChannel<T>`
  - `Codec<T> = { encode(value: T): Uint8Array, decode(bytes: Uint8Array): T }`.
  - `CodecChannel<T>`: `name`, `delivery`, `maxPayloadBytes`, `send(value, options?: { to?: string }): ReadonlyMap<string, SendResult>`, `onMessage(fn, options?)`. Malformed frames are dropped without consuming `{ once: true }`.
- Built-in codecs:
  - `binaryCodec: Codec<Uint8Array>` (zero-copy identity)
  - `textCodec: Codec<string>` (strict UTF-8)
  - `jsonCodec<T>(validate?: ((value: unknown) => value is T) | ((value: unknown) => boolean)): Codec<T>`

---

## `@dimchansky/meshpost/state`

- `createPeerState<T = unknown>(room: Room, name: string, options?: PeerStateOptions<T>): PeerState<T>`
  - Options: `delivery?: Delivery` (default `'reliable'`), `codec?: Codec<T>` (default `jsonCodec()`), `initial?: T`, `coalesce?: boolean` (default `true`).
  - Methods: `getSelf()`, `get(peerId)`, `getAll()`, `set(value)`, `clear()`, `onChange(fn: (peerId, next, prev, reason: PeerStateChangeReason) => void, options?)`, `close()`.
  - `PeerStateChangeReason = 'set' | 'clear' | 'leave'`.
  - Closes automatically on `room.leave()`.

---

## `@dimchansky/meshpost/rpc`

- `createRpc<Req = unknown, Res = unknown>(room: Room, name: string, options?: RpcOptions<Req, Res>): RpcEndpoint<Req, Res>`
  - Options: `timeoutMs` (default `10000`), `requestCodec` (default `jsonCodec()`), `responseCodec` (default `jsonCodec()`), `maxPendingCalls` (default `256`, `1..4096`), `maxConcurrentPerPeer` (default `16`, `1..256`).
  - Methods: `call(peerId, request, options?: { timeoutMs?: number, signal?: AbortSignal }): Promise<Res>`, `handle(fn, options?: ListenOptions): () => void` (at most one active handler per endpoint), `close()`.
- `class RpcError extends Error` — Properties: `code: RpcErrorCode`, `peerId: string`.
  - `RpcErrorCode = 'timeout' | 'aborted' | 'disconnected' | 'unavailable' | 'busy' | 'too-large' | 'unhandled' | 'remote-error' | 'closed'`.
  - Closes automatically on `room.leave()`.

---

## `@dimchansky/meshpost/blob`

- `createBlobChannel(room: Room, name: string, options?: BlobChannelOptions): BlobChannel`
  - Options: `maxReceiveBytes` (default `4194304` = `4 MiB`), `chunkSize` (default `15360`), `receiveTimeoutMs` (default `30000`), `maxConcurrentPerPeer` (default `4`).
  - Methods:
    - `send(bytes: Uint8Array, options?: { to?: string, onProgress?: (peerId, sentBytes, totalBytes) => void, signal?: AbortSignal }): Promise<ReadonlyMap<string, BlobSendStatus>>` (`'sent' | 'aborted' | 'unavailable' | 'too-large'`).
    - `onBlob(fn: (from, bytes) => void, options?)`
    - `onProgress(fn: (from, progress: BlobProgress) => void, options?)`
    - `close()` (also runs automatically on `room.leave()`).

---

## `@dimchansky/meshpost/voice`

- `createVoice(room: Room, options?: VoiceOptions): Voice`
  - Options: `volume` (`1`), `deafened` (`false`), `deviceId` (`null`), `fallbackToDefaultOnNotFound` (`false`), `audioConstraints` (`{ echoCancellation: true, noiseSuppression: true, autoGainControl: true }`), `autoUnlock` (`true`), `speakingDetection` (`true`), `speakingThreshold` (`0.03`), `speakingIntervalMs` (`180`), `to`, `streamTag` (`'voice'`), `strictStreamTag` (`true`).
  - Snapshot fields (also exposed directly as readonly properties on `Voice`): `micStatus: MicStatus`, `micError: MicError | null`, `micStopReason: MicStopReason | null`, `deviceId: string | null`, `autoplayBlocked: boolean`, `deafened: boolean`, `volume: number`, `selfSpeaking: boolean`, `remotePeers: readonly string[]`, `speakingPeers: readonly string[]`, `mutedPeers: readonly string[]`, `peerVolumes: Readonly<Record<string, number>>`.
  - Methods: `getSnapshot()`, `toggleMic()`, `startMic()`, `setMuted(muted)`, `stopMic()`, `switchDevice(deviceId?)`, `setVolume(volume)`, `setPeerVolume(peerId, volume)`, `getPeerVolume(peerId)`, `setDeafened(deafened)`, `setPeerMuted(peerId, muted)`, `isPeerMuted(peerId)`, `unlockAudio()`, `onChange(fn, options?)`, `close()` (also runs automatically on `room.leave()`).
  - `onChange` is asynchronous and coalesced (microtask after the change, snapshot of the committed state; changes made inside a listener arrive as a follow-up call on the next macrotask; nothing after `close()`). `getSnapshot()` is synchronous and current, and returns the same object (and the same array/record fields) until something changes, so it can back React's `useSyncExternalStore` directly; listeners receive that object.
  - `MicStatus = 'off' | 'requesting' | 'live' | 'muted' | 'error'`.
  - `MicStopReason = 'stopped' | 'ended'` (`'stopped'` after local `stopMic()`/`close()`, `'ended'` after unexpected hardware `track.onended`, `null` before first stop or while active/errored).
  - `MicErrorCode = 'permission-denied' | 'not-found' | 'in-use' | 'insecure-context' | 'room-closed' | 'unknown'`.
- `listAudioInputs(): Promise<readonly AudioInputDevice[]>` — Safe cross-runtime audio input enumeration (`{ deviceId, label, groupId }`).
- `onAudioInputsChange(fn: (devices: readonly AudioInputDevice[]) => void, options?: AudioInputsChangeOptions): () => void`
  - `AudioInputsChangeOptions` extends `ListenOptions` with `immediate?: boolean` (default `false`).

---

## `@dimchansky/meshpost/camera`

- `createCamera(room: Room, options?: CameraOptions): Camera`
  - Options: `quality` (`'720p'`), `deviceId` (`null`), `facingMode` (`'user' | 'environment'`, a preference; not together with `deviceId`), `fallbackToDefaultOnNotFound` (`false`), `streamTag` (`'camera'`), `to` (one peer: sent once it has joined, identity-bound; only its views are accepted).
  - `CameraSnapshot`: `status: CameraStatus`, `error: CameraError | null` (may be set while `'live'` after a failed switch), `stopReason: CameraStopReason | null`, `switching: boolean`, `interrupted: boolean` (track muted by the OS/browser), `deviceId: string | null`, `facingMode: CameraFacing | null`, `quality: CameraQuality`, `settings: CameraSettings | null` (`{ width, height, frameRate }`), `localStream: MediaStream | null` (a new object whenever the track changes), `remote: readonly RemoteCamera[]` (`{ peerId, stream }`).
  - Methods: `getSnapshot()`, `startCamera()`, `stopCamera()`, `toggleCamera()`, `switchDevice(deviceId?)`, `flip()`, `setQuality(quality)`, `viewPeer(peerId): PeerView`, `onChange(fn, options?)`, `close()` (also runs automatically on `room.leave()`).
  - `startCamera()` calls `getUserMedia()` synchronously (call it from a user gesture); commands coalesce and a superseded call resolves with the final status. `onChange` / `getSnapshot()` behave as for `createVoice()` (coalesced, stable snapshot for `useSyncExternalStore`).
  - `CameraStatus = 'off' | 'requesting' | 'live' | 'error'`.
  - `CameraQuality = 'auto' | '360p' | '720p' | '1080p'` (capture `640×360` / `1280×720` / `1920×1080`, `'auto'` currently the same as `'1080p'`; per-link ceiling `0.8` / `2.5` / `4.5 Mbps`, capped by the captured size).
  - `CameraStopReason = 'stopped' | 'ended'`.
  - `CameraError = { code: CameraErrorCode, message: string }`.
  - `CameraErrorCode = 'permission-denied' | 'not-found' | 'in-use' | 'insecure-context' | 'room-closed' | 'unknown'`.
  - `PeerView = { set(size: ViewSize | null): void, release(): void }` — one per tile showing that peer's camera. `ViewSize = { width, height }` in CSS pixels of the whole rendered frame (the library multiplies by `devicePixelRatio`); `null`: not displayed. Tiles of one peer aggregate (largest; hidden only when every sized tile is hidden; unsized tiles never hide; none sized: the sender's preset).
- `observeVideoView(view: PeerView, video: HTMLVideoElement): () => void` — keeps `view` set from the element's size, `object-fit`, the frame's aspect and the device pixel ratio (`display: none` or zero size: not displayed). Returns a function that stops observing (it does not release the view).
- `attachVideo(video: HTMLVideoElement, stream: MediaStream, options?: AttachVideoOptions): () => void` — sets `muted` (`AttachVideoOptions.muted`, default `true`), `playsInline`, `autoplay`, `srcObject`, calls `play()` (rejections ignored), and returns `detach()`, which clears `srcObject` only if it still holds `stream`.
- `listVideoInputs(): Promise<readonly VideoInputDevice[]>` — `{ deviceId, label, groupId }`, same rules as `listAudioInputs()`.
- `onVideoInputsChange(fn, options?: VideoInputsChangeOptions): () => void` — `VideoInputsChangeOptions` extends `ListenOptions` with `immediate?: boolean`.

---

## `@dimchansky/meshpost/identity`

- `createIdentity(options?: { extractable?: boolean }): Promise<PeerIdentity>` (`extractable` defaults to `true`).
  - `PeerIdentity = { readonly userId: string, readonly publicKey: string }`.
- `exportIdentity(identity: PeerIdentity): Promise<SerializedIdentity>`
- `importIdentity(data: unknown, options?: { extractable?: boolean }): Promise<PeerIdentity>` (cryptographically verifies `(x, y)` against `d`).
- `isSerializedIdentity(value: unknown): value is SerializedIdentity`
- `createIdentityStore(options: { key: string, storage?: IdentityStorage | null }): IdentityStore`
  - `IdentityStore`: `readonly current: PeerIdentity | null`, `load(): Promise<PeerIdentity>`, `rotate(): Promise<PeerIdentity>`, `clear(): void`.

---

## `@dimchansky/meshpost/turn`

- `fetchTurnCredentials(url: string, options?: FetchTurnOptions): Promise<RTCIceServer[]>`
  - `FetchTurnOptions = { accessKey?: string, signal?: AbortSignal, timeoutMs?: number }` (`timeoutMs` defaults to `5000`; pass `0` to disable).

---

## `@dimchansky/meshpost/public`

- `publicSignaling(options?: PublicSignalingOptions): Signaling`
  - Options: `wsUrls?: string | readonly string[]` (0..8 unique `ws:`/`wss:` URLs), `mqtt?: boolean | readonly string[]` (`true`), `nostr?: boolean | readonly string[]` (`true`), `localTabs?: boolean` (`true`), `privateTopic?: boolean` (`true` when `password` is set, `false` otherwise), `appId?: string`, `wsHandshakeTimeoutMs?: number` (`4000`), `handshakeTimeoutMs?: number` (`10000`), `WebSocket?: WebSocketConstructor`, `onTransportChange?: (event: PublicTransportEvent) => void`.
  - `PublicTransportKind = 'ws' | 'mqtt' | 'nostr' | 'tabs'`.
  - `PublicTransportEvent = { readonly transport: PublicTransportKind, readonly url?: string, readonly state: SignalingState, readonly reason?: string }`.

---

## `@dimchansky/meshpost/ws`

- `wsSignaling(url: string, options?: WsSignalingOptions): Signaling`
  - Options: `reconnect` (`true`), `handshakeTimeoutMs` (`10000`), `pingIntervalMs` (`25000`), `privateTopic` (`true` when `password` is set, `false` otherwise), `WebSocket`.
- `optionalWsSignaling(url: string, options?: OptionalWsSignalingOptions): Signaling`
  - Opportunistic single-shot WS adapter (`reconnect: false`, `handshakeTimeoutMs: 4000` default, suppresses `'signaling-error'`).

---

## `@dimchansky/meshpost/mqtt`

- `mqttSignaling(options?: MqttSignalingOptions): Signaling`
  - Options: `urls` (`defaultMqttRelays`), `appId`, `privateTopic` (`true` when `password` is set, `false` otherwise), `handshakeTimeoutMs` (`10000`), `WebSocket`. Pass room password exclusively via `joinRoom(name, { password })`.
- `defaultMqttRelays: readonly string[]`

---

## `@dimchansky/meshpost/nostr`

- `nostrSignaling(options?: NostrSignalingOptions): Signaling`
  - Options: `urls` (`defaultNostrRelays`), `appId`, `privateTopic` (`true` when `password` is set, `false` otherwise), `handshakeTimeoutMs` (`10000`), `WebSocket`. Pass room password exclusively via `joinRoom(name, { password })`.
- `defaultNostrRelays: readonly string[]`

---

## `@dimchansky/meshpost/tabs`

- `tabSignaling(options?: TabSignalingOptions): Signaling` — Same-origin `BroadcastChannel` signaling (zero network; `AES-256-GCM` encrypted with replay protection when `password` is set).
  - `TabSignalingOptions = { privateTopic?: boolean }` (`true` when `password` is set, `false` otherwise).

---

## `@dimchansky/meshpost/manual`

- `manualSignaling(outgoing: (to: string, text: string) => void): ManualSignaling`
  - `ManualSignaling = { readonly signaling: Signaling, contact(): Promise<string>, accept(text: string): Promise<void>, forget(peerId: string): void }`.
  - Emits `v: 2` `AES-256-GCM` encrypted envelopes (`15 min` freshness window) when `password` is set, and `v: 1` plaintext envelopes in open rooms.

---

## `@dimchansky/meshpost/combine`

- `combineSignaling(...adapters: readonly Signaling[]): Signaling`
- `withLocalTabs(primary: Signaling, options?: WithLocalTabsOptions): Signaling`
  - `WithLocalTabsOptions = { onTabsState?: (state: SignalingState, reason?: string) => void, privateTopic?: boolean }`.

---

## `@dimchansky/meshpost/signaling`

- `observeSignaling(adapter: Signaling, onChange: (state: SignalingState, reason?: string) => void): Signaling`
- `isUuid(value: unknown): value is string`
- `isSignal(value: unknown): value is Signal`
- `withLoopbackFallback<T extends Signal>(signal: T): T`
- Types: `Signaling`, `Discovery`, `SignalingSession`, `SignalingState`, `SignalingErrorCode`, `Signal`, `IceCandidatePayload`, `WebSocketConstructor`.

---

## See also

- [Guide](./guide.md) — step-by-step usage examples
- [Voice & Media](./voice-and-media.md) — voice and custom `MediaStream` guide
- [Signaling & Production](./signaling-and-production.md) — signaling recipes, TURN, edge workers, and headless peers
- [Behavior & Security Spec](./behavior.md) — protocol details, invariants, limits, and security model
- [Security Policy](../SECURITY.md) — threat model, guarantees, residual risks, storage inventory, and migration notes
