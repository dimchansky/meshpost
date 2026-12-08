# Meshpost Domain Glossary

Concise reference to Meshpost's core architectural concepts, module boundaries, and internal invariants.

## Core Transport & Mesh

- **Room (`src/room.ts`)**: Public full-mesh coordinator created by `joinRoom()`. Wires signaling, `Admission` decisions and `PeerLink`s together, fans out broadcasts/media, and exposes lifecycle/diagnostic hooks. Delegates per-peer WebRTC state to `PeerLink`.
- **Admission (`src/room-admission.ts`, internal)**: Pure peer-membership policy behind `Room`: owns the advertised peer set, the overflow queue (where rejected or rotated peers are parked), the room-full dedupe set, pending/ready quotas and eviction, and retry backoff (including the media-failure flap backoff). Events come in as method calls (roster, signal received, need received, link starting/failed/ready/dropped, retry fired, superseded, reachability lost/resume); decisions come out (`connect`, `send-need`, `schedule-retry`, `cancel-retry`, `evict`, `forget`, `report` for `room-full` / `ice-failed` / `auth-failed`). Clock and randomness are injected; `Room` owns the timers and `PeerLink`s and keeps signal acceptance (attempt baselines, early ICE).
- **PeerLink (`src/peer-link.ts`, internal)**: Deep per-connection owner of one `RTCPeerConnection` and its two pre-negotiated SCTP data channels (stream `0` unreliable, stream `1` reliable). Owns SDP/ICE signaling, Trickle ICE batching, handshake/gathering/disconnect/leave timers, the `'meshpost/1/hello:'` DTLS-bound identity handshake, session reclaim verification, early-packet/early-stream buffering, in-band Perfect Negotiation media renegotiation, and graceful `'meshpost/1/leave'` teardown.
- **LinkHandshake (`src/link-handshake.ts`, internal)**: Per-link authentication state machine behind `PeerLink` for the `meshpost/2/auth-init` → `meshpost/2/auth-proof` → `meshpost/1/hello:` exchange. The local and remote directions each have one phase value (instead of ten booleans); the module owns frame parsing/building, nonces, DTLS fingerprint pinning (`pinned`, `verifyFingerprints()`), and the verified `userId` / reclaim match. Async crypto goes through an injectable port and every step re-checks that the handshake is still running after each await. It reports frames through `send`, `auth-failed` or plain drops through `onFail`, and completion through `onComplete`. Wire format is unchanged. `PeerLink` keeps SDP/ICE, timers, early buffers, media and the effects of becoming ready.
- **SessionReclaim (`src/room-reclaim.ts`, internal)**: Same-tab `F5` reload recovery helper. Generates a 128-bit Lamport preimage commitment (`SHA-256("meshpost/1/reclaim:" + self + ":" + secret)`), persists it to `sessionStorage` strictly on `pagehide` (preventing tab-duplication races), and verifies incoming reclaim proofs so remote peers immediately evict superseded ghost links.
- **PeerStats (`src/room-stats.ts`, internal)**: Pure parser translating WebRTC `RTCStatsReport` snapshots into `{ rttMs, route, bytesSent, bytesReceived, bufferedUnreliable, bufferedReliable }`.
- **RoomInternals (`src/room.ts`, internal)**: Private `WeakMap<Room, RoomInternals>` seam (exposed via `isRoomClosed`, `onRoomClose`, `bindRoomLifecycle`, `getRoomRemoteStreams`) allowing Meshpost's own protocol helpers (`channel`, `state`, `rpc`, `blob`, `voice`) to synchronize shutdown and enumerate active remote streams without adding breaking methods to the public `Room` interface. See [ADR-0001](./docs/adr/0001-room-internals-and-channel-budget.md).

## Signaling & Discovery

- **Signaling / SignalingSession (`src/signaling.ts`)**: Minimal transport contract (`Discovery -> SignalingSession`) decoupling peer discovery and SDP/ICE delivery from WebRTC mesh management. Supports both non-trickle complete SDP and opt-in `trickle: true`.
- **PresenceTracker (`src/presence.ts`, internal)**: Zero-crypto peer roster lease table (`30 s` TTL, `256` peer cap) and independent `15 s` error-rate throttle shared across `tabs`, `mqtt`, and `nostr` without pulling WebCrypto into lightweight entry points.
- **SignalCipher (`src/signal-cipher.ts`, internal)**: Single home of signaling encryption in password-protected rooms: the AAD scheme (`encodeSignalingAad` over a structured `SignalingScope` per transport: `mqtt` topic, `nostr` tag, `tabs` channel/recipient, `ws` room key/sender/recipient, `manual` app/room), transport key resolution, per-sender message ids and authenticated replay/clock checks. Used by `RelayEnvelope` and `wsSignaling()`; `manualSignaling()` uses its AAD encoding (its replay window and user-facing errors are its own).
- **RelayEnvelope (`src/relay-core.ts`, internal)**: Relay framing over `SignalCipher` for `mqttSignaling()`, `nostrSignaling()` and `tabSignaling()`: JSON relay messages sealed per scope, plaintext mid dedupe for open rooms, replay guard (`±60 s` clock window, `120 s` MID TTL, `2,048` cap), bounded decrypt queue (`64` in-flight), encrypted `bye`, plus the multi-relay WebSocket pool (`createRelayPool`).
- **PublicSignaling (`src/public.ts`)**: Batteries-included signaling pool combining optional WebSocket relay(s), public MQTT brokers, public Nostr relays, and same-origin `BroadcastChannel` tabs via `combineSignaling()`.

## Identity & Cryptography

- **PeerIdentity / IdentityStore (`src/identity.ts`)**: Application-level WebCrypto `ECDSA P-256` identity whose 22-char base64url `userId` is bound to both peers' DTLS certificate fingerprints inside `'meshpost/1/hello:'` before `onPeerJoin` fires. `IdentityStore` manages persistent storage (`localStorage` or custom backend) with load coalescing and rotation.
- **Crypto / BIP-340 (`src/crypto.ts`, `src/bip340.ts`, internal)**: Zero-dependency WebCrypto `AES-256-GCM` + `PBKDF2` + `HKDF` helpers and pure-TypeScript `secp256k1` BIP-340 Schnorr signatures (used solely by `nostrSignaling()`).

## Application Protocols (Built Over `Room`)

- **Channel & CodecChannel (`src/channel.ts`)**: Named logical sub-channels (`[len, ...utf8(name), ...payload]`) multiplexed over `Room`'s two SCTP data channels via a lazy `WeakMap<Room, ChannelRouter>` with `O(1)` dispatch. Exposes `maxPayloadBytes` (`16,384 - 1 - utf8(name).length`) as the single source of truth for framing budgets.
- **PeerState (`src/state.ts`)**: Single-writer per-peer replicated state store with RFC 1982 `u32` ordering, automatic reliable hydration on `onPeerJoin`, `onDrain` backpressure coalescing, and `'set' | 'clear' | 'leave'` change reasons.
- **RpcEndpoint (`src/rpc.ts`)**: Reliable request-response RPC with `u32` correlation IDs bound to target `peerId` (anti-spoofing), `timeoutMs`, `AbortSignal`, concurrency caps, and structured `RpcError` codes.
- **BlobChannel (`src/blob.ts`)**: Chunked reliable binary transfer helper (`START` / `DATA` / `ABORT`) for payloads larger than 16 KiB, with per-recipient `onDrain` pacing and bounded receive buffers.

## Voice & Media

- **Voice (`src/voice.ts`)**: Headless voice chat facade coordinating `LocalMic` and `RemoteAudio` over `Room`'s in-band media API (`addStream` / `removeStream` / `replaceStreamTrack` / `onPeerStream` / `onPeerStreamEnd`).
- **LocalMic (`src/voice-mic.ts`, internal)**: Owns `getUserMedia` capture, `micStatus` state machine, instant soft-mute (`track.enabled`), hardware release, `switchDevice()` hot-swap via `replaceStreamTrack()`, `NotFoundError` fallback, and iOS `navigator.audioSession` restoration.
- **RemoteAudio (`src/voice-remote.ts`, internal)**: Owns hidden `<audio>` playback elements, browser Autoplay Policy gesture unlock, master & per-peer volume/mute mixer (128-entry LRU), and lazy `AudioContext` speaking-activity metering.
