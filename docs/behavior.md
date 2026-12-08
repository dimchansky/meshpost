# Room behavior and wire protocol

This document specifies limits, lifecycle rules, wire formats, and security boundaries for Meshpost (`v0.8` / `meshpost/2` password rooms).

## Limits and timeouts

| Parameter                    | Default / Limit                                          | Notes                                                                                                                                                        |
| ---------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Max packet size              | `16,384` bytes (16 KiB)                                  | Or the smaller peer SCTP `maxMessageSize`.                                                                                                                   |
| `createChannel` payload max  | `16,384 - (1 + nameBytes.length)` bytes                  | `name` must be `1–64` UTF-8 bytes.                                                                                                                           |
| Send buffer limit            | `64 KiB` unreliable / `256 KiB` reliable                 | Per peer and per data channel. Exceeding returns `'busy'`.                                                                                                   |
| `onDrain` threshold          | `32 KiB` unreliable / `128 KiB` reliable                 | Fires when `bufferedAmount` drops to half the data channel limit.                                                                                            |
| `maxPeers`                   | `32` (`ready`) / `min(maxPeers, 32)` (`pending`)         | Separate budgets for established `ready` peers vs unauthenticated `pending` links (overflow roster cap `256`).                                               |
| `handshakeTimeoutMs`         | `35,000` ms (`180,000` ms manual demo)                   | Deadline per connection attempt before retry.                                                                                                                |
| `iceGatheringTimeoutMs`      | `2,500` ms (up to `10,000` ms with TURN)                 | Max wait for ICE candidates before publishing SDP (default capped at `handshakeTimeoutMs / 2`).                                                              |
| Disconnect grace period      | `8,000` ms                                               | Wait time for transient `disconnected` state before dropping.                                                                                                |
| Leave flush grace            | `750` ms                                                 | Max wait for `meshpost/1/leave` to flush on `room.leave()`.                                                                                                  |
| Early-packet buffer          | `64` packets or `256 KiB` per peer                       | Holds packets arriving before both data channels open.                                                                                                       |
| Discovery lease              | `30,000` ms (`5,000` ms heartbeat)                       | Peers send a heartbeat every 5,000 ms and expire from the roster after 30,000 ms of silence.                                                                 |
| MQTT / Nostr handshake       | `10,000` ms                                              | Deadline for MQTT `CONNACK -> SUBACK` or Nostr `REQ -> EOSE` per relay.                                                                                      |
| Signaling replay / MID TTL   | `±60,000` ms / `120,000` ms (`15 min` manual v2)         | Anti-replay window for password-encrypted MQTT, Nostr, WS, & Tabs signaling (`mid` max `64` chars, `2,048` cap).                                             |
| WS handshake / ping / queues | `10,000` ms / `25,000` ms / `128` / `64`                 | `wsSignaling()` open deadline, keepalive ping interval, and max pending async encrypt/decrypt queue depths.                                                  |
| In-band `rtc:` queue / cap   | `16` pending / `32` remote streams                       | Max queued incoming `'meshpost/1/rtc:'` frames and max tracked remote `MediaStream`s per peer.                                                               |
| `createVoice` remote cap     | `4` audio streams per peer                               | Max concurrent incoming audio streams played/metered per peer (`180` ms meter default).                                                                      |
| `createRpc` defaults / caps  | `10,000` ms / `256` / `16` / `256` B                     | Default call timeout, max pending outgoing calls, max concurrent per peer, max error UTF-8 bytes.                                                            |
| `fetchTurnCredentials` caps  | `5,000` ms / `64 KiB` / `16` servers                     | Default request timeout, max JSON response body, and max sanitized `RTCIceServer` entries.                                                                   |
| `auth` / `hello` / `F5` caps | `256` B / `4,096` B / `60,000` ms / `128` peers          | Max `meshpost/2/auth-*` size, max `'meshpost/1/hello:'` size, reload preimage TTL, and superseded ghost-peer FIFO cap.                                       |
| `manualSignaling` caps       | `131,072` chars / `128` send / `64` accept / `256` peers | Max `accept()` JS string length, max pending async `send()` encrypts (`contact()` encrypts on demand), max concurrent `accept()` calls, and max known peers. |

## Room lifecycle

### Identity and membership

- `joinRoom(name, options)` generates a fresh random peer ID (UUID v4, exposed as `room.id`). A page reload creates a new peer ID.
- When `options.identity` (`PeerIdentity` from `createIdentity()` / `importIdentity()`) is supplied, `room.userId` exposes the local 22-char base64url `userId` (`SHA-256("meshpost/1/userid:" || rawUncompressedP256PubKey)[0..16]`), and `room.peerUserId(peerId)` returns each connected remote peer's cryptographically verified `userId` (verified synchronously before `onPeerJoin` fires, or `null` if anonymous/disconnected).
- In browser tabs with `crypto.subtle`, `joinRoom()` automatically commits a 128-bit one-time Lamport preimage (`SHA-256("meshpost/1/reclaim:" + self + ":" + secret)`) in its WebRTC `hello` frame and writes `{ id, secret, ts }` to `sessionStorage` **only on `pagehide`** (so duplicating a live tab never clones the secret), alongside a best-effort `meshpost/1/leave` notice when `!event.persisted`. When a reloaded tab (`F5`) reconnects within `60 s`, remote peers verify the preimage, drop the superseded ghost connection (`onPeerLeave(oldId)` fires strictly before `onPeerJoin(newId)`), and ignore `oldId` in future roster snapshots (`128`-entry FIFO cap) without waiting `8,000 ms` `disconnectGrace`.
- `joinRoom()` returns synchronously and starts discovery immediately.
- `room.peers` returns a snapshot array of remote peer IDs whose unreliable and reliable channels have opened and completed the `'meshpost/1/hello:'` handshake.
- Subscribe to `onPeerJoin` and `onPeerLeave` for future changes. Each subscription (`onPacket`, `onDrain`, `onPeerJoin`, `onPeerLeave`, `onSignalingChange`, `onError`, `onPeerStream`, `onPeerStreamEnd`, `channel.onPacket`, `codecChannel.onMessage`, `peerState.onChange`, `rpc.handle`, `blobChannel.onBlob`, `blobChannel.onProgress`, `voice.onChange`, and `onAudioInputsChange`) returns an idempotent unsubscribe function and optionally accepts `ListenOptions` (`{ once?: boolean, signal?: AbortSignal }`).
- Subscribing with an already-aborted `signal` (or after `room.leave()`) is a no-op. Unsubscribing, firing a `once` listener, or calling `room.leave()` detaches any registered `'abort'` listener from `signal`. On `channel.onPacket`, `once` unsubscribes only after a packet matches both delivery mode and channel name; on `codecChannel.onMessage` and `rpc.handle`, `once` unsubscribes only after `codec.decode` succeeds.
- A room of `N` peers forms up to `N(N - 1) / 2` direct connections (bounded per peer by `maxPeers`).
- There is no host election, packet forwarding, or history replay. Any peer can join first.

### Roster, quotas, and retries

- Meshpost uses the signaling roster only to start new connections. Removing a peer ID stops future retries, but does not close an already-open link.
- `Room` separates established (`readyCount <= maxPeers`) and unauthenticated (`pendingCount <= min(maxPeers, 32)`) peer budgets, caps overflowed advertised peer IDs at `256` and `room-full` deduplication at `512`, and enforces `pendingCount <= maxPendingPeers` even when `ready` peers disconnect. When `pendingCount` is full and a peer in overflow sends a valid incoming signal (`offer` or `need`), `Room` preempts a silent pending link (one that has never produced a signal). This bounds local `RTCPeerConnection` and memory usage and provides practical resilience against passive fake-roster noise, though it cannot guarantee availability against an actively malicious signaling relay.
- Meshpost retries missing connections with increasing random delays (`350 ms` to `8 s` base delay with `±25%` jitter) while the peer remains in the roster and signaling is `'online'`.
- `onPeerLeave` (and `onPeerStreamEnd` for its streams) fires only for a peer whose `onPeerJoin` fired. If a pending link finishes the handshake after `ready` peers already reached `maxPeers`, `Room` closes it without `onPeerJoin`/`onPeerLeave`, emits `'room-full'`, and parks the peer in overflow until a slot frees. The rejected side may briefly observe `onPeerJoin` followed by `onPeerLeave` for the full room, after which it retries with backoff until admitted; while the full room ignores those retries, the rejected side may report one `'ice-failed'` (handshake timeout) for that peer.
- When `signalingState` transitions back to `'online'`, Meshpost automatically resumes discovery for all advertised peers without an active link.

### Disconnects and `leave()`

- A `failed` or `closed` connection drops immediately.
- A transient `disconnected` state waits `8,000` ms before dropping.
- Calling `room.leave()` more than once has no extra effect.
- Local `room.send()` throws immediately after `leave()` starts. `room.getStats()` returns `Promise<null>` instead of throwing.
- `room.signalingState` changes to `'closed'` before `onPeerLeave` callbacks run.
- `onSignalingChange` emits `'closed'` at most once.
- Meshpost attempts to send `meshpost/1/leave` over the reliable channel and waits up to `750` ms before closing the `RTCPeerConnection`.
- Abruptly closing a tab can skip the departure notice. Other peer pairs keep working normally.

### Structured errors (`room.onError`)

`room.onError((error) => ...)` emits `RoomError` objects (`{ code, message, peerId? }`) with built-in anti-spam guarantees:

| Code                | When emitted                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Anti-spam rule                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `'room-full'`       | An advertised remote peer cannot be admitted because established `ready` peers reached `maxPeers`. Includes `peerId`.                                                                                                                                                                                                                                                                                                                                                | Emitted at most once per peer ID while that peer stays in the roster.                              |
| `'ice-failed'`      | A non-ready link fails (`connectionState === 'failed'`) or hits `handshakeTimeoutMs`. Includes `peerId`.                                                                                                                                                                                                                                                                                                                                                             | Emitted at most once per peer until it connects (`ready`) or leaves the roster.                    |
| `'media-error'`     | A link cannot bring its local RTP senders in line with the published streams (a throwing `addTrack()` / `removeTrack()` / `replaceTrack()`, `removeTrack()` leaving a track attached, or no convergence within a bounded number of passes): the link is dropped and `Room` reconnects it. A failed in-band renegotiation (an offer/answer that cannot be created, sent or applied, or an offer left unanswered for 15 s) is treated the same way. Includes `peerId`. | Emitted per failed operation.                                                                      |
| `'auth-failed'`     | A remote peer fails mandatory `PeerLink` password challenge-response (`meshpost/2/auth-*`), sends premature data/media/legacy `hello`, swaps DTLS fingerprints during `rtc:` renegotiation, or fails `ECDSA P-256` identity verification.                                                                                                                                                                                                                            | Emitted at most once per peer until it connects (`ready`) or leaves the roster; link is dropped.   |
| `'decrypt-failed'`  | A password-protected signaling adapter fails to decrypt an incoming frame (or rejects plaintext downgrade).                                                                                                                                                                                                                                                                                                                                                          | Rate-limited independently to once every `15,000` ms per signaling session.                        |
| `'clock-skew'`      | A valid AEAD-authenticated signaling message falls outside the `±60,000` ms anti-replay clock window.                                                                                                                                                                                                                                                                                                                                                                | Rate-limited independently to once every `15,000` ms per signaling session.                        |
| `'signaling-error'` | A signaling adapter reports a transport-level failure (e.g. all MQTT/Nostr relays or WS disconnected/failed).                                                                                                                                                                                                                                                                                                                                                        | Emitted once per offline transition in `mqttSignaling()`, `nostrSignaling()`, and `wsSignaling()`. |

Note: when `password` is set, `privateTopic` defaults to `true` across `wsSignaling()`, `mqttSignaling()`, `nostrSignaling()`, `tabSignaling()`, `withLocalTabs()`, and `publicSignaling()`, deriving opaque room topics/tags/keys via HKDF from `password` so shared relays cannot compute the topic from `(appId, room)` alone (though IP, timing, and cross-transport peer UUID metadata correlation remains possible; see [SECURITY.md](../SECURITY.md)). Passing `privateTopic: false` explicitly derives the topic/tag/key from `namespaceHash(appId + ':' + room)` instead so peers entering a wrong password receive a `'decrypt-failed'` diagnostic.

### Synchronous errors

- `joinRoom()` throws `TypeError` for invalid `name` (`^[a-zA-Z0-9_-]{1,64}$`), invalid `appId` (`^[a-zA-Z0-9._-]{1,64}$`), empty `password`, an invalid/forged `identity` (`PeerIdentity`), or a non-function `RTCPeerConnection` option, and throws `Error` if `RTCPeerConnection` is unavailable on `globalThis` and not provided via `options.RTCPeerConnection`.
- `createIdentity()`, `exportIdentity()`, and `importIdentity()` reject with `Error` when `crypto.subtle` is unavailable, `exportIdentity()` rejects with `Error` when `extractable: false`, `importIdentity()` rejects with `TypeError` on invalid shape (`!isSerializedIdentity`) or `Error` if `(x, y)` fails a challenge signature check against `d`. `createIdentityStore()` throws `TypeError` for an invalid `key` (`1..256` chars) or `storage` backend; `load()` / `rotate()` reject with `Error` when `crypto.subtle` is unavailable (without removing any stored entry).
- `joinRoom()` throws `RangeError` for invalid timeouts or `maxPeers`, throws browser errors immediately if `rtcConfig` is malformed, and throws `Error` if `password` is set without `crypto.subtle` (fail-closed across all signaling adapters, including custom adapters).
- `room.send()` throws `Error` after `leave()`, and `TypeError` for non-`Uint8Array` payloads or invalid `delivery`.
- `room.addStream()` throws `Error` after `leave()`, when a track of the stream is already published in another stream, or when the stream is already published with a different `tag`; and `TypeError` for non-`MediaStream` arguments, non-track items, invalid `AddStreamOptions`, or invalid `tag` (`^[a-zA-Z0-9._-]{1,32}$`). `room.replaceStreamTrack()` rejects with `Error` if the room is closed, the stream is not published, `oldTrack` is not in the stream's published snapshot, `newTrack` has ended, or `newTrack` is already published (in any stream), and with `TypeError` for non-track arguments or a `kind` mismatch. It never rejects because a peer failed (see [Media streams](#media-streams-addstream-removestream-replacestreamtrack)).
- `createChannel()` throws `TypeError` for an invalid `room`, empty `name`, invalid `delivery`, or non-function `onPacket` listener, and `RangeError` if the UTF-8 name exceeds 64 bytes.
- `createCodecChannel()` throws `TypeError` for an invalid `codec`, non-`Uint8Array` `encode()` return, or non-function `onMessage` listener; `jsonCodec()` throws `TypeError` for a non-function `validate` or unserializable value (`undefined`).
- `createRpc()` throws `TypeError` for an invalid `room`, `requestCodec`, `responseCodec`, or `handle` callback, `Error` if a second active `handle()` is registered on the same `RpcEndpoint`, and `RangeError` for out-of-range `timeoutMs`, `maxPendingCalls`, or `maxConcurrentPerPeer`. `rpc.call()` rejects with `TypeError`/`RangeError` for invalid `peerId`/`timeoutMs`, or with `RpcError`.
- `createPeerState()` throws `TypeError` for an invalid `room`, `delivery`, `coalesce`, `codec`, `undefined` state value, or non-function `onChange` listener; `RangeError` if `initial` or `set(value)` encodes past the 16 KiB packet limit; and `Error` when calling `set()` or `clear()` after `close()` or `room.leave()`.
- `createBlobChannel()` throws `TypeError` for an invalid `room`, and `RangeError` for invalid `maxReceiveBytes`, `chunkSize`, `receiveTimeoutMs`, or `maxConcurrentPerPeer`. `blobChannel.send()` rejects with `Error` when closed and `TypeError` for non-`Uint8Array` payloads.
- `wsSignaling()` and `optionalWsSignaling()` throw `TypeError` for non-`ws:`/`wss:` URLs, the removed `encrypt` option, non-boolean `privateTopic`, `privateTopic: true` without `password`, or a non-function `WebSocket` option; `Error` if `WebSocket` is unavailable at session startup; and `RangeError` for invalid `handshakeTimeoutMs` or `pingIntervalMs`.
- `publicSignaling()` throws `TypeError` for invalid options, the removed `wsEncrypt` option, non-`ws:`/`wss:` or empty-string `wsUrls`, non-boolean `localTabs`/`privateTopic`, invalid `mqtt`/`nostr`/`appId`, a non-function `WebSocket` option, or a non-function `onTransportChange` callback; and `RangeError` when both `mqtt: false` and `nostr: false`, when `mqtt`/`nostr` is an empty array, when `wsUrls` exceeds `8` unique (`64` raw) entries, or when `wsHandshakeTimeoutMs` / `handshakeTimeoutMs` is out of range.
- `combineSignaling()` throws `RangeError` when given 0 adapters and `TypeError` if any argument is not a function; `withLocalTabs()` throws `TypeError` if `primary` is not a function or `options` / `options.onTabsState` / `options.privateTopic` is invalid.
- `mqttSignaling()` throws `RangeError` for empty `urls` or invalid `handshakeTimeoutMs`, `TypeError` for the removed `password` option, non-boolean `privateTopic`, `privateTopic: true` without `password`, or a non-function `WebSocket` option, and `Error` if `WebSocket` is unavailable at session startup.
- `nostrSignaling()` throws `RangeError` for empty `urls` or invalid `handshakeTimeoutMs`, `TypeError` for non-`ws:`/`wss:` `urls`, invalid `appId`, the removed `password` option, non-boolean `privateTopic`, `privateTopic: true` without `password`, or a non-function `WebSocket` option, and `Error` if `WebSocket` is unavailable at session startup.
- `tabSignaling()` throws `TypeError` for invalid `options`, non-boolean `privateTopic`, or `privateTopic: true` without `password`.
- `createVoice()` throws `TypeError` for invalid `room`, `deviceId`, `fallbackToDefaultOnNotFound`, `audioConstraints`, `to`, `streamTag`, or `strictStreamTag`, and `RangeError` for out-of-range `volume`, `speakingThreshold`, or `speakingIntervalMs`. `onAudioInputsChange()` throws `TypeError` for a non-function listener or a non-boolean `immediate` option. `voice.setVolume()` and `voice.setPeerVolume()` throw `RangeError` for non-finite numbers; `voice.setPeerVolume()` and `voice.setPeerMuted()` throw `TypeError` for invalid `peerId` strings (`1..128` chars); `voice.switchDevice()` rejects with `TypeError` for whitespace-only/non-string `deviceId` values.
- `fetchTurnCredentials()` rejects with `TypeError` for invalid URLs, disallowed protocols, embedded URL credentials, or invalid `accessKey`, and `RangeError` for invalid `timeoutMs`.

## Sending and receiving

`room.send(bytes, { to?, delivery? })` takes a `Uint8Array` and defaults to `delivery: 'unreliable'`.

- Without `to`, Meshpost snapshots `room.peers` and attempts one independent send per peer.
- No local echo occurs. An empty room returns an empty map.
- Unicast to yourself or an unknown peer ID returns `'unavailable'`.

| `SendResult`  | Meaning                                                                            |
| ------------- | ---------------------------------------------------------------------------------- |
| `accepted`    | The browser accepted the packet into the channel send buffer.                      |
| `busy`        | Adding the packet would exceed the channel budget, or the browser buffer is full.  |
| `unavailable` | No open channel exists for this peer, or the channel closed during send.           |
| `too-large`   | The packet exceeds `16,384` bytes or the smaller negotiated SCTP `maxMessageSize`. |

### Delivery guarantees and backpressure

- Both channels preserve message boundaries. Empty (`0`-byte) packets are valid.
- Meshpost keeps no internal send queue. Check the returned `SendResult` map.
- Subscribe to `room.onDrain(peerId, delivery)` to resume sending after `'busy'`.
- Reliable delivery preserves order only within one live channel. A disconnect can drop unacknowledged packets.
- Broadcast sends one independent packet to each peer. A send can succeed for one peer and fail for another, and peers can receive packets in different orders.
- A return value of `'accepted'` never proves that the remote app processed the packet.

### Connection stats (`room.getStats(peerId)`)

- Returns `Promise<PeerStats | null>` for a connected remote peer, or `null` if the peer is unknown, not ready, disconnected while awaiting stats, or the room is closed.
- `rttMs` is the active ICE candidate pair's `currentRoundTripTime` rounded to whole milliseconds (`>= 0`), or `null` if unavailable.
- `route` is `'relay'` if either the local or remote active candidate is a TURN `'relay'`, `'direct'` if both candidate types are known and neither is `'relay'`, and `'unknown'` otherwise.
- `bytesSent` and `bytesReceived` sum WebRTC `data-channel` application payload counters across stream `0` and stream `1` (for the current connection; monotonic across ICE path switches, reset on reconnect).
- `bufferedUnreliable` and `bufferedReliable` report each channel's `bufferedAmount` read after `pc.getStats()` resolves.

### Media streams (`addStream`, `removeStream`, `replaceStreamTrack`)

- **`Room` owns publications.** `addStream(stream, toOrOptions?)` registers a publication keyed by the caller's `MediaStream` handle (its `id` becomes the remote stream ID) and snapshots `stream.getTracks()` on the first call. Later calls with another target (`to` or broadcast) reuse that snapshot. Tracks added to or removed from the caller's `MediaStream` afterwards are **not** picked up: use `replaceStreamTrack()`, or remove every registration and call `addStream()` again. `Room` never mutates the caller's `MediaStream`.
- `addStream()` ignores streams with 0 tracks (nothing is registered for future peers) and throws if any track is already published in another stream. While a stream has any registration (broadcast or targeted), its `tag` is fixed: a different explicit `tag` throws `Error` before changing room state, and omitting `tag` reuses the active one. Remove every registration first to republish under another tag.
- `removeStream(stream)` clears only the broadcast registration, and `removeStream(stream, { to })` only that targeted one. The publication (snapshot and tag) is forgotten once no registration remains. Unknown streams and calls after `leave()` are ignored.
- `replaceStreamTrack(stream, oldTrack, newTrack)` validates its arguments (see [Synchronous errors](#synchronous-errors)), swaps `oldTrack` for `newTrack` in the snapshot synchronously, and resolves once every link has converged or been dropped. `oldTrack === newTrack` is a no-op. A stale `oldTrack` (for example, one already swapped out by an earlier call) rejects, so concurrent swaps never publish two sources. A failing peer never makes it reject, and nothing is rolled back. The caller's `MediaStream` is left unchanged: update your own preview stream if it should show `newTrack`.
- **Per-link convergence.** Each link runs its media mutations (`addTrack`, `removeTrack`, `replaceTrack`) and every in-band SDP renegotiation offer/answer on one serialized queue (the initial handshake offer/answer runs before it) and converges its RTP senders to the snapshot published for that peer. Same-kind swaps use `RTCRtpSender.replaceTrack()` without renegotiation; added or removed tracks renegotiate in-band, and a stream that is no longer published sends `stream-end` to the peer. Changes made while a pass is in flight are picked up by the next pass.
- **Fail-closed.** A throwing `addTrack()` / `removeTrack()` / `replaceTrack()`, a `removeTrack()` that leaves the track on its sender, a failed in-band renegotiation (including an offer that cannot be sent or stays unanswered for 15 s), or no convergence within a bounded number of passes emits `'media-error'` and drops the link; `Room` reconnects it while the peer stays in the roster, and after three consecutive media failures each within 10 s of the link becoming ready it keeps its retry backoff growing (ignoring the peer's immediate re-dials) so a deterministic failure cannot cause rapid join/leave churn. Guarantee: once a sync settles (for example, when `replaceStreamTrack()` resolves), no open link sends a track that is in neither the snapshot as of that call nor a later one (an overlapping later change may still be converging). Frames sent before that point cannot be recalled.
- **Timing.** `addStream()` and `removeStream()` return immediately and apply asynchronously on each link's queue. To cut audio or video instantly, set `track.enabled = false` (sends silence or black frames) or call `track.stop()`. In password-protected rooms, a link that has not finished authentication carries no media; it attaches the then-current snapshot when it becomes ready, so `replaceStreamTrack()` does not wait for it.
- `removeStream()` and `replaceStreamTrack()` never call `track.stop()`; stopping `oldTrack` and removed tracks is up to the caller. `leave()` clears all publications.

### Application patterns

- **State snapshots (unreliable):** Include a per-sender sequence number and discard stale packets. Reset state on `onPeerLeave`.
- **Critical commands (reliable):** Add application message IDs, acknowledgements, and retries if commands must survive reconnects.

## Wire protocol (v1)

### Negotiation (avoiding simultaneous offers / glare)

- When two peers discover each other at the same time, only the peer with the lexicographically smaller UUID creates the SDP offer.
- The offerer assigns strictly increasing `attempt` numbers starting from a random 28-bit positive integer (valid range `1..2^31 - 1`).
- Stale offers, stale answers, invalid SDPs, extreme attempt jumps (`> 1024` above a known baseline), and callbacks from replaced links cannot poison `previous` or close a newer link.
- Duplicate `answer` delivery is ignored once the first `answer` for an attempt is applied.

### ICE gathering, opt-in Trickle ICE, and loopback fallback

- Adapters can opt in to **Trickle ICE** by setting `trickle: true` on their returned `SignalingSession` (enabled by default in `tabSignaling()`, `wsSignaling()`, `mqttSignaling()`, `nostrSignaling()`, `withLocalTabs(primary)` when `primary` sets `trickle: true`, and in `combineSignaling()` when every child session sets `trickle: true`).
- When `trickle` is `true`, Meshpost publishes `offer` and `answer` immediately after `setLocalDescription()` without waiting for `iceGatheringTimeoutMs`, batches outgoing ICE candidates over a `50 ms` window (up to `16` per batch, capped at `64` per link), and buffers incoming candidates that arrive before `setRemoteDescription()` resolves (including early candidates arriving before the `offer` on the answerer).
- When `trickle` is omitted or `false` (such as `manualSignaling()` or simple custom adapters), each side waits to publish one complete SDP (no trickle ICE required). Publication occurs when `iceGatheringState` reaches `'complete'` or when `iceGatheringTimeoutMs` elapses, whichever comes first.
- In non-trickle mode, when you configure TURN servers (or `iceTransportPolicy: 'relay'`) and omit `iceGatheringTimeoutMs`, Meshpost waits up to `min(10,000 ms, handshakeTimeoutMs / 2)` for the first `relay` or public (`srflx`) candidate.
- By default, `defaultIceServers` provides public Cloudflare and Google STUN servers. Override with `rtcConfig.iceServers` or extend with `turnConfig`.
- To help two browsers on the same machine connect when mDNS `.local` names fail to resolve, Meshpost adds a low-priority (priority `1`) `127.0.0.1` candidate for each remote UDP `.local` candidate in both SDP (`offer`/`answer`) and Trickle ICE (`ice`) signals (unless `iceTransportPolicy` is `'relay'`).
- Original candidates stay intact, and Meshpost never sends this local fallback over signaling.

### SCTP data channels

Each `RTCPeerConnection` creates two pre-negotiated channels with `protocol` set to `appId`:

| Stream ID | Label                   | Configuration                       |
| --------: | ----------------------- | ----------------------------------- |
|         0 | `meshpost/1/unreliable` | `ordered: false, maxRetransmits: 0` |
|         1 | `meshpost/1/reliable`   | `ordered: true` (full reliability)  |

### Framing, mutual auth (`meshpost/2`), and early packets

- Application messages on both channels are raw binary `ArrayBuffer` frames. `room.send()` adds no library header.
- **Phase 1 — Mandatory `PeerLink` mutual authentication (password-protected rooms only):** Once stream `0` and stream `1` both open, both endpoints execute an explicit two-step challenge-response on ordered stream `1` before any `'meshpost/1/hello:'`, application data, or media track is sent:
  1. Each peer sends `'meshpost/2/auth-init:{"v":2,"n":"<22-char base64url 16-byte CSPRNG nonce>"}'` (max `256` bytes).
  2. Once both nonces are present, each peer sends `'meshpost/2/auth-proof:{"v":2,"mac":"<43-char base64url HMAC-SHA256>"}'` over the canonical length-prefixed binary transcript `("meshpost/2/peer-auth", appId, room, proverId, verifierId, proverDtlsFp, verifierDtlsFp, proverNonce, verifierNonce)` using the HKDF-derived `peer-auth` key and verified with WebCrypto `subtle.verify('HMAC', ...)`.
  3. Receiving a legacy `'meshpost/1/hello:'` before `auth-proof`, premature `'meshpost/1/rtc:'` or binary frames, duplicate/reflected `auth-*` frames, incoming `ontrack` media before authentication succeeds, or a failing MAC immediately closes the link and emits `'auth-failed'`. A 1-slot buffer holds an ordered `'meshpost/1/hello:'` arriving right behind a valid `'meshpost/2/auth-proof:'` while async `subtle.verify` is in flight. _(Wire-protocol upgrade note: v0.8 password-protected rooms are wire-incompatible with v0.7 — upgrade all participants together.)_
- **Phase 2 — `'meshpost/1/hello:'`:** Immediately after open (in open rooms) or strictly after it has sent its own `auth-proof` and verified the peer's (in password-protected rooms), each endpoint sends exactly one `'meshpost/1/hello:'` JSON frame (`<= 4,096` bytes, `{ v: 1, rc?, st?, reclaim?, id? }`) on stream `1`. Optional `st` maps 0-RTT initial `stream.id -> tag` (`[a-zA-Z0-9._-]{1,32}`) in open rooms. When `options.identity` is set, `id` carries `{ pub, sig }` where `sig` is an IEEE P1363 `ECDSA P-256` (`SHA-256`) signature over the length-prefixed transcript `"meshpost/1/id-sig\0" || appId || room || signerId || verifierId || signerDtlsFp || verifierDtlsFp`. Both SDP descriptions must contain exactly one unique `sha-256`/`sha-384`/`sha-512` `a=fingerprint:` value (blocking RFC 8122 §5 multi-fingerprint signaling MitM), and both local and remote fingerprints are pinned and re-verified on every subsequent in-band `'meshpost/1/rtc:'` offer/answer renegotiation. A second `'meshpost/1/hello:'` frame on an open link immediately closes the link.
- A text message `'meshpost/1/leave'` on stream `1` signals graceful departure.
- Text messages prefixed with `'meshpost/1/rtc:'` (max `64 KiB`, max `16` pending incoming frames per link) on stream `1` carry in-band JSON control frames for media renegotiation (`{ kind: 'offer' | 'answer', sdp, tags? }` and `{ kind: 'stream-end', id }`). Optional `tags` maps attached `stream.id -> tag` on both offers and answers (preserving tags across Perfect Negotiation glare rollbacks, stored in a `64`-entry `Map` that pins active remote stream IDs). Other text messages are ignored.
- Mid-session media changes renegotiate entirely in-band over stream `1` using Perfect Negotiation (deterministic polite role `self > peerId`, serialized per link alongside `stream-end`), reusing the existing BUNDLE ICE/DTLS transport without exchanging new Trickle ICE candidates. Voice/media works even when the signaling server is offline or with `manualSignaling()`.
- **Media attachment timing & re-publication:** In **open rooms** (no `password`), the initial offerer (`self < peerId`) attaches the currently published streams before its initial `createOffer()` (0-RTT media); before the link is ready, it only removes or same-kind-swaps those senders, and new streams are added once the link is ready. The answerer attaches its streams after the link is ready. In **password-protected rooms**, 0-RTT media is **disabled** — no local track is attached before mutual authentication and `hello` verification complete, and published streams are then attached and negotiated in-band via `'meshpost/1/rtc:'`. Remote streams received before the link is ready (open rooms only) are buffered and fire via `onPeerStream(peerId, stream, meta)` strictly after `onPeerJoin` (capped at `32` concurrent remote streams per peer). A multi-track stream (`audio` + `video` tracks arriving on the same `MediaStream` instance with unchanged `meta.tag`) emits `onPeerStream` once. It is announced on its first track: later tracks join the same `MediaStream` (listen for its `addtrack` event if you need a particular kind). `createVoice()` does this for audio, so a stream whose video track arrives first still plays its audio. When a sender removes and re-publishes a stream with the same `stream.id` (whether after `stream-end` or back-to-back in a single renegotiation), and the receiver receives a new `MediaStream` instance, replaced tracks, or an updated `meta.tag`, Meshpost emits `onPeerStreamEnd(peerId, previousStream, previousMeta)` followed by `onPeerStream(peerId, nextStream, nextMeta)` with the current `meta.tag` so apps binding `element.srcObject = stream` in `onPeerStream` and cleaning up in `onPeerStreamEnd` continue playback seamlessly. On disconnect, `onPeerStreamEnd(peerId, stream, meta)` fires for active remote streams before `onPeerLeave`.
- See [Media streams](#media-streams-addstream-removestream-replacestreamtrack) for the publication model.
- Incoming binary packets larger than `16,384` bytes are ignored on stream `0` and close the link on stream `1`.
- Packets arriving before both channels open are buffered up to `64` packets and `256 KiB` per peer.
- Exceeding the early buffer drops excess unreliable packets or closes the incomplete link on a reliable packet.
- Buffered packets fire strictly after `onPeerJoin`.

### Logical channels (`createChannel` & `createCodecChannel`)

- `createChannel(room, name, { delivery })` frames packets as `[nameLen (1 byte), ...utf8(name), ...payload]` and exposes `maxPayloadBytes` (`16,384 - 1 - nameLen`) so callers and higher-level helpers do not hardcode framing overhead.
- `nameLen` is `1–64` bytes. A lazy per-`Room` `WeakMap` router attaches a single shared `room.onPacket` listener while at least one channel subscriber is active, decodes `name` once with strict UTF-8 (`fatal: true`), dispatches in `O(1)` time to matching subscribers (isolating each callback with `try/catch` + `reportError`), and passes a zero-copy `subarray` view of the original `Uint8Array`.
- `createCodecChannel(room, name, codec, options?)` wraps `createChannel` with synchronous `codec.encode(value)` on `send()` (preserving synchronous `ReadonlyMap<string, SendResult>`) and guarded `codec.decode(bytes)` on `onMessage` (dropping malformed frames without consuming `{ once: true }`).

### Request-response RPC (`createRpc`)

- `createRpc(room, name, options?)` layers reliable request-response over `createChannel(room, name, { delivery: 'reliable' })` with a 5-byte header `[opcode (u8), reqId (u32 BE)]`:
  - `0x01` `REQ`: `[0x01, reqId, ...requestCodec.encode(req)]`
  - `0x02` `RES_OK`: `[0x02, reqId, ...responseCodec.encode(res)]`
  - `0x03` `RES_ERR`: `[0x03, reqId, errKind (u8), ...utf8(message <= 256 B)]` (`1 = 'unhandled'`, `2 = 'remote-error'`, `3 = 'too-large'`, `4 = 'busy'`).
- Pending calls bind `reqId` to the target `peerId` (ignoring spoofed responses from third peers) and reject immediately on `onPeerLeave` (`'disconnected'`), `AbortSignal` (`'aborted'`), `timeoutMs` (`'timeout'`), `close()` / `room.leave()` (`'closed'`), send failure (`'unavailable' | 'busy' | 'too-large'`), or invalid `RES_OK` decode (`'remote-error'`).
- Incoming `REQ` enforces `!handler` (`'unhandled'`) and `maxConcurrentPerPeer` (`16` default, `'busy'`) before decoding, replies `'remote-error'` on malformed `REQ` without consuming `{ once: true }`, sanitizes/truncates error messages to `256` UTF-8 bytes without stack traces, and suppresses stale replies if the requester disconnected while an async handler was running.

### Per-peer state sync (`createPeerState`)

- `createPeerState(room, name, options?)` frames state updates with a 5-byte header `[opcode (u8), seq (u32 BE)]`:
  - `0x01` `SET`: `[0x01, seq, ...codec.encode(value)]`
  - `0x02` `CLEAR`: `[0x02, seq]` (exact 5 bytes).
- Live `set(value)` uses `options.delivery` (`'reliable'` default or `'unreliable'`), while `options.initial`, `onPeerJoin` hydration, and `clear()` always transmit on the `'reliable'` channel for `name`. Both channels feed a single per-peer RFC 1982 `u32` sequence table, updated only after `codec.decode` succeeds (`!== undefined`), so out-of-order unreliable packets or racing hydration frames never regress state or resurrect cleared state.
- When `coalesce` is `true` (default), `createPeerState` retains only the single latest encoded frame (`O(1)` memory) and flushes `'busy'` peers on `room.onDrain` (tracking pending reliable hydrations separately from unreliable `'accepted'` returns so UDP loss cannot drop them). `onChange(peerId, next, prev, reason)` passes `reason` (`'set' | 'clear' | 'leave'`) so apps can distinguish explicit `clear()` from `onPeerLeave` without relying on listener registration order; disconnecting peers (`onPeerLeave`) are automatically removed and emit `onChange(peerId, undefined, prev, 'leave')`.

### Chunked transfers (`createBlobChannel`)

- `createBlobChannel(room, name, options?)` layers chunked transfers strictly on top of `createChannel(room, name, { delivery: 'reliable' })` and `room.onDrain` without changing core `Room` packet limits.
- Wire opcodes inside the logical channel:
  - `0x01` `START`: `[0x01, transferId (u32 BE), totalBytes (u32 BE), ...chunk0]` (blobs `<= chunkSize`, including `0`-byte blobs, complete in one packet).
  - `0x02` `DATA`: `[0x02, transferId (u32 BE), ...chunkN]` (non-empty ordered payload chunks).
  - `0x03` `ABORT`: `[0x03, transferId (u32 BE)]` (sent best-effort on sender `AbortSignal` cancellation, `blobChannel.close()`, or mid-transfer `'too-large'`).
- Senders pace every recipient independently (`channel.send(frame, { to: peerId })`) using `room.onDrain` so one slow peer never stalls another during broadcast.
- Receivers reject `START` frames exceeding `maxReceiveBytes` (`4 MiB` default) or `maxConcurrentPerPeer` (`4` default) without allocating, accumulate incoming bytes into a growable `Uint8Array` clamped to `totalBytes` (preventing upfront memory-amplification DoS while avoiding per-chunk object overhead), and enforce a per-transfer frame cap (`Math.ceil(totalBytes / 256) + 64`) against 1-byte chunk floods. `receiveTimeoutMs` (`30 s` default) is an inactivity timeout reset on each `DATA` chunk; incomplete transfers are also discarded on `ABORT`, `onPeerLeave`, or `close()`.
- Automatically closes on `room.leave()` via the internal room-close hook (never closing prematurely when a signaling adapter reports `'closed'` while active WebRTC links stay open; falls back to `onSignalingChange('closed')` only for duck-typed mock `Room` objects).

## Signaling adapters

### Custom `Signaling` contract

- A `Signaling` factory receives `Discovery` (`appId`, `room`, `self`, optional `password`, `roster`, `receive`, `status`, optional `error`) and returns a `SignalingSession` (`{ trickle?, canReach?(peerId), send(to, signal), close() }`).
- `send(to, signal)` must return `boolean` (`true` when accepted for delivery; returning `false` drops the pending link).
- Report `status('online')` before publishing a roster.
- Deliver a roster containing a sender before calling `receive(from, signal)`.
- Isolate rooms by `(appId, room)` (and `password` if used).
- `observeSignaling(adapter, onChange)` decorates any `Signaling` adapter to observe per-session `SignalingState` transitions without modifying `Room` or `Discovery`, deduplicating consecutive identical states, isolating callback exceptions via `reportError`, and preserving `trickle` and `canReach` on the wrapped `SignalingSession`.

| `Signal`                               | Purpose                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `{ kind: 'need', previous }`           | Answerer requests an offer. Matching `previous` starts a new attempt; otherwise pending offer resends. |
| `{ kind: 'offer', attempt, sdp }`      | Offerer publishes its SDP offer (complete in non-trickle mode, immediate in trickle mode).             |
| `{ kind: 'answer', attempt, sdp }`     | Answerer replies to the named attempt.                                                                 |
| `{ kind: 'ice', attempt, candidates }` | Batched Trickle ICE candidates (`1..32` `IceCandidatePayload` items) for the named attempt.            |

### `tabSignaling(options?)`

- Uses a `BroadcastChannel` scoped to `'meshpost/2/tabs/p/' + privateId` when `password` is set and `privateTopic` is `true` (default), or `'meshpost/1/' + namespaceHash(appId:room)` when `privateTopic: false` or in open rooms.
- When `password` is set, encrypts every frame (`{ v: 1, to?, box: Uint8Array }`) using the `tabs/aead` `AES-256-GCM` subkey, AAD `'meshpost/2/tabs:' + channelName + (to ? ':' + to : '')`, and `±60 s` / `120 s` replay protection (`2,048`-entry replay cache). Rejects plaintext frames in encrypted mode (anti-downgrade) and emits rate-limited `'decrypt-failed'` / `'clock-skew'`.
- Sends `hello` on join, `heartbeat` every 5 s (`O(N)` steady-state traffic), best-effort `bye` on `close()`, validates sender UUIDs, and caps tracked peers at `256`.

### `mqttSignaling(options?)`

- Zero-dependency MQTT 3.1.1 client over WebSocket connecting to `urls` (default `defaultMqttRelays`) in parallel.
- Waits for `CONNACK` and `SUBACK` within `handshakeTimeoutMs` (`10 s`), monitors `PINGRESP` every 20 s, and caps incoming buffers at `128 KiB`.
- Splits traffic across two topics: `${roomTopic}` for presence (`hello`, `heartbeat`, `bye`) and `${roomTopic}/${peerId}` for targeted `present` and `signal` messages (`roomTopic` is `'meshpost/2/p/' + privateId` by default when `password` is set, or `'meshpost/1/' + namespaceHash(appId:room)` when `privateTopic: false` or in open rooms).
- Deduplicates messages across brokers using `${from}:${mid}` with a `120 s` TTL (and reuses one startup `mid` for initial `hello`), caps pending async `AES-256-GCM` decrypts at `64`, and emits rate-limited `'clock-skew'` for valid AEAD frames outside `±60 s` without polluting the deduplication cache or the peer roster.
- Transitions to `'offline'` if all brokers fail on startup or disconnect later, then reconnects with jittered backoff.

### `nostrSignaling(options?)`

- Zero-dependency NIP-01 client over port-443 WebSocket relays connecting to `urls` (default `defaultNostrRelays`) in parallel, signing ephemeral `kind: 25050` events (never persisted by relays) with pure-TS BIP-340 Schnorr (`secp256k1`) and lazy SHA-256 (`sideEffects: false` tree-shakeable).
- Subscribes via `["REQ", subId, { kinds: [25050], "#t": [roomTag, inboxTag], since }]` (`roomTag` is `'mp2_p_' + privateId` by default when `password` is set, or `'mp1_' + namespaceHash(appId:room)` when `privateTopic: false` or in open rooms), completes handshake on `["EOSE", subId]` within `handshakeTimeoutMs` (`10 s`), refreshes idle subscriptions every `25 s`, and sends `bye` + `["CLOSE", subId]` on `close()`.
- Filters self-echoes (`pubkey`) and `created_at` (`±120 s`), verifies `ev.id` SHA-256 commitments, runs hardware `AES-256-GCM` decryption (`'meshpost/2/nostr:' + targetTag` AAD, capped at `64` pending decrypts) _before_ `BigInt` `verifySchnorr` when `password` is set (or caps `verifySchnorr` at `64`/s in plaintext mode), and records `seenEventIds` (`2,048` cap) strictly after verification.

### `wsSignaling(url, options?)`

- Zero-dependency JSON-over-WebSocket signaling adapter (`ws://` or `wss://`), automatically appending `?room=<roomKey>` (unless `room` is already in the query string) so edge runtimes such as [examples/ws-worker/](../examples/ws-worker/README.md) can shard one Durable Object per room.
- When `password` is set, unconditionally encrypts signaling envelopes (`{ mid, ts, signal }`) end-to-end with `AES-256-GCM` (`ws/aead` subkey) as base64url `{ type: 'signal', to, box }`, bound via AAD `'meshpost/2/ws:' + roomKey + ':' + from + ':' + to` (`roomKey` is `'p2_' + privateId` by default when `privateTopic` is `true`, or `namespaceHash(appId:room)` when `privateTopic: false`). Plaintext `{ signal }` or malformed `{ box }` frames arriving in encrypted mode are rejected (anti-downgrade) and trigger rate-limited `'decrypt-failed'`; valid AEAD frames outside `±60 s` trigger rate-limited `'clock-skew'`.
- Serializes incoming `roster` and encrypted `signal` frames in wire order with bounded queues (`128` outgoing encrypt / `64` incoming signal decrypt) and only registers peers in `knownPeers` after AEAD + replay + `isSignal` verification pass.
- When `password` is omitted (open rooms), isolates rooms via `roomKey = namespaceHash(appId:room)` and sends `{ type: 'signal', to, signal }`.
- Client sends `{ type: 'join', room, id }` on open (within `handshakeTimeoutMs`, `10,000` ms default), `{ type: 'signal', to, signal | box }` for peer signaling, `{ type: 'ping' }` every `pingIntervalMs` (`25,000` ms default), and `{ type: 'leave' }` on close.
- Server sends `{ type: 'roster', peers: string[] }` (validated UUIDs, capped at `256`), `{ type: 'signal', from, signal | box }`, and `{ type: 'pong' }`. Incoming frames larger than `128 KiB` are ignored.
- Tracks `awaitingPong`: if no `{ type: 'pong' }` (or other valid server message) arrives before the next ping interval, the socket is closed to trigger reconnect.
- Reconnects with jittered exponential backoff (`500 ms` to `10 s`, `±25%` jitter) when `reconnect` is `true` (default), emitting `'offline'` and `'signaling-error'` once per offline transition. Distinguishes client-side handshake timeouts (`'WebSocket signaling handshake timed out'`) and non-standard numeric WebSocket close codes (`code !== 1000 && code !== 1005 && code !== 1006`) in `reason` without interpolating untrusted remote `CloseEvent.reason` strings.
- `optionalWsSignaling(url, options?)` wraps `wsSignaling` with `reconnect: false` and a `4,000 ms` default `handshakeTimeoutMs`, forwarding `'online'` while healthy and transitioning cleanly to `'closed'` (forwarding `reason`, closing the underlying session, and suppressing `'signaling-error'`) on any non-`'online'` transition while still forwarding `'decrypt-failed'` and `'clock-skew'`.

### `publicSignaling(options?)`

- Flattens zero or more `optionalWsSignaling(url, ...)` children (`wsUrls?: string | readonly string[]`, validated `ws:`/`wss:`, deduplicated, capped at `8` unique URLs and `64` raw entries) together with `mqttSignaling()` (`mqtt: true` default) and `nostrSignaling()` (`nostr: true` default) into a single `combineSignaling(...)` instance, wrapped in `withLocalTabs(...)` when `localTabs` is `true` (default).
- Treats enabled transports as a single redundant pool: suppresses per-transport `'signaling-error'` while any sibling transport is `'online'` or `'connecting'` (e.g. when corporate Wi-Fi blocks MQTT ports while port-443 Nostr or `wsUrls` succeeds) and emits `'signaling-error'` once per aggregate `'offline'` transition, while forwarding `'decrypt-failed'` and `'clock-skew'`.
- Optional `onTransportChange?: (event: PublicTransportEvent) => void` observes per-transport (`'ws' | 'mqtt' | 'nostr' | 'tabs'`) state transitions with frozen events (`{ transport, url?, state, reason? }`), deduplicating repeated states, isolating callback errors via `reportError`, preserving child `trickle` and `canReach` capabilities, and omitting `'tabs'` events when `BroadcastChannel` is unavailable. Note: per the WHATWG WebSocket specification, browsers hide HTTP status codes (`403`, etc.) and TLS errors behind close code `1006`; client-side handshake timeouts and non-`1006` close codes appear in `reason`.
- Requires at least one persistent public relay transport (`mqtt !== false || nostr !== false`).

### `combineSignaling(...adapters)`

- Composes one or more `Signaling` adapters into a single adapter (returning the single adapter directly when given one).
- Pre-initializes all child states as `'connecting'` and buffers synchronous startup callbacks until every child factory returns without throwing (closing already-started children if any factory throws).
- Aggregate `SignalingState` is `'online'` if any child is `'online'`, `'connecting'` if none is `'online'` and any is `'connecting'`, `'offline'` if none is `'online'`/`'connecting'` and any is `'offline'`, and `'closed'` when all children are `'closed'`.
- Maintains per-child peer sets, publishes their union to `Discovery.roster`, clears unreachable entries when a child goes `'offline'`/`'closed'` (preserving already-open WebRTC links and any peers still reachable via nested `canReach`), routes `send(to, signal)` to every reachable child advertising `to`, and forwards child `error` reports (throttling `'decrypt-failed'` and `'clock-skew'` across children to at most one event per `15 s` each).
- Advertises `trickle: true` only when every child session advertises `trickle === true`, and deduplicates incoming `{ kind: 'ice' }` candidates per `(from, attempt)` across child adapters.

### `withLocalTabs(primary, options?)`

- Composes `tabSignaling({ privateTopic })` with `primary`, publishing the union roster and deduplicating Trickle ICE across both transports while keeping `SignalingState` and `'signaling-error'` tied to `primary` (forwarding `'decrypt-failed'` and `'clock-skew'` from `tabs` as well, throttled independently).
- Exposes `SignalingSession.canReach(peerId)` so same-browser tabs still negotiate and connect even while `primary` (and `room.signalingState`) is `'connecting'` or `'offline'` (including when nested inside `combineSignaling()`).
- Delegates directly to `primary` without error when `BroadcastChannel` is undefined, on `file:` or opaque (`origin === 'null'`) origins, or if `new BroadcastChannel(...)` throws `SecurityError`.

### `createVoice(room, options?)` and `fetchTurnCredentials(url, options?)`

- **Stream tagging & playback:** `createVoice(room, options?)` tags outgoing mic streams with `streamTag` (`'voice'` default) and attaches hidden `<audio autoplay>` elements for up to `4` matching remote audio streams per peer (`meta.tag === streamTag`, plus untagged streams when `strictStreamTag` is `false`; hydrating any streams already active on `room` at construction).
- **Microphone lifecycle & hot-swap:** See [Voice & Media](./voice-and-media.md#2-three-state-microphone-lifecycle) for the full contract. Commands (`startMic`, `stopMic`, `setMuted`, `switchDevice`) only record what the caller wants; one internal loop acquires and publishes the matching track, so concurrent `startMic()`/`toggleMic()` calls coalesce and `setMuted()` is never lost (it is applied to the track when it arrives, including while `'requesting'` or mid-switch). `stopMic()`/`close()` release hardware synchronously and abandon any pending `getUserMedia()` (a late track is stopped on arrival and never published). Optional initial `deviceId` with `fallbackToDefaultOnNotFound` retries once with the system default on initial acquisition only, never on live `switchDevice()`. A live `switchDevice()` swaps the track via `room.replaceStreamTrack()` with zero SDP renegotiation; if the active track ends while the switch is pending, the new device is published fresh via `room.addStream()` (in-band renegotiation). A failed live switch keeps the current device live and sets `micError`.
- **Per-peer mixer:** Supports per-peer volume (`setPeerVolume`, scaled by master `volume`, exposed as immutable sparse `peerVolumes`, `128`-peer LRU cap) and per-peer mute (`setPeerMuted`, independent of `deafened`, `128`-peer LRU cap).
- **Browser audio compatibility:** Saves/restores `navigator.audioSession.type` (`'play-and-record'`) across all exit paths, routes `AnalyserNode` through a zero-gain `GainNode` to `destination` for WebKit pull-graph compatibility, unlocks blocked audio via lock-free `{ capture: true }` gestures + `visibilitychange`, and closes automatically on `room.leave()` without redundant `removeStream()` renegotiation.
- **Device discovery helpers:** Separate tree-shakeable `listAudioInputs()` and `onAudioInputsChange(cb, options?)` enumerate and watch `audioinput` devices with non-empty `deviceId` (deduplicated by `deviceId`, labels trimmed, returning an empty frozen array if unavailable or rejected). `AudioInputsChangeOptions` extends `ListenOptions` with `immediate?: boolean` to deliver the initial device list through the same monotonic epoch guard as `'devicechange'` events.
- **`fetchTurnCredentials(url, options?)`:** Validates `https://` (or `http://localhost` / `127.0.0.1` / `[::1]`) without embedded credentials, sends `POST` with `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'`, enforces `timeoutMs` (`5,000` ms default) and a `64 KiB` streaming body limit, and returns `1..16` sanitized `RTCIceServer` entries (`^(stuns?|turns?):[^\s]+$`).

### `manualSignaling(outgoing)`

- In open rooms, produces plaintext JSON envelopes `{ v: 1, app, room, from, to?, signal? }`.
- In password-protected rooms, produces `v: 2` encrypted JSON envelopes `{ v: 2, box }` (`AES-256-GCM` with `manual/aead` subkey, length-prefixed AAD `'meshpost/2/manual:' + appId.length + ':' + appId + ':' + room.length + ':' + room`, `15 min` freshness window, `2,048`-entry replay cache with `30 min` TTL, zero static `auth` tags, and strict anti-downgrade rejection of `v: 1` envelopes).
- Caps pending async `send()` encryptions at `128` (`contact()` encrypts directly on demand), concurrent `accept()` calls at `64`, and tracked remote peers at `256`. Does not emit a `need` signal when you accept an `offer` directly, tracks whether a `need` signal was actually sent separately from whether one is still pending, so queue overflow, async encryption errors, or open-mode `outgoing()` exceptions never suppress future retries, and binds async operations to the signaling session that started them so stale promises never emit after `close()` or into a later session.
- Provides async `contact(): Promise<string>`, async `accept(text): Promise<void>` (max `131,072` JavaScript characters / UTF-16 code units), and `forget(peerId)`. In password-protected rooms, generate a fresh `contact()` card if more than 15 minutes pass before the peer accepts it.

## Security model

See [SECURITY.md](../SECURITY.md) for the complete threat model, residual risks, and browser storage inventory. Key invariants:

- **In-transit data & media:** WebRTC encrypts `RTCDataChannel` traffic via SCTP over DTLS and audio/video media via SRTP with keys negotiated through DTLS-SRTP end-to-end between connected peers.
- **Mandatory `PeerLink` mutual authentication (`password` rooms):** Regardless of signaling adapter, every WebRTC link in a password-protected room must complete DTLS-fingerprint-bound `HMAC-SHA256` challenge-response (`meshpost/2/auth-init` + `meshpost/2/auth-proof` with fresh 128-bit nonces) before `hello`, application packets, reclaim secrets, identity proofs, or `MediaStream` tracks are exchanged (0-RTT media is disabled). Both local and remote DTLS fingerprints are pinned and re-checked on every in-band `rtc:` renegotiation. _(Precondition: the underlying WebRTC stack must enforce RFC 8122 DTLS certificate fingerprint verification against SDP in both DTLS roles — provided by native browser WebRTC engines, where CI tests `PeerLink` DTLS-fingerprint binding across two real DTLS legs, and explicitly verified across both DTLS roles and 4 certificate-mismatch cases in CI for pinned `werift@0.29.3`; see [SECURITY.md](../SECURITY.md).)_
- **Single-pass `RoomCrypto` derivation (`meshpost/2`):** A single `PBKDF2-HMAC-SHA256` (`100,000` iterations, canonical length-prefixed binary salt) derives a non-extractable `HKDF-SHA256` master key once per `joinRoom()` call (no global cache; cleared on `leave()`; built-in adapters and wrappers that spread the `Discovery` share it, while an adapter or wrapper that changes `appId`, `room` or `password`, or builds a new `Discovery` object, derives a separate context that is disposed when that adapter closes), expanding into independent `peer-auth`, `mqtt/{aead,topic}`, `nostr/{aead,topic}`, `ws/{aead,topic}`, `tabs/{aead,topic}`, `manual/aead`, and `reclaim-scope` subkeys/identifiers.
- **All five built-in signaling adapters encrypted (`privateTopic: true` by default):** `wsSignaling`, `mqttSignaling`, `nostrSignaling`, `tabSignaling`, and `manualSignaling` encrypt envelopes with `AES-256-GCM`, transport/room/recipient AAD, bounded replay protection (`2,048` entries + bounded `256`-sender eviction watermark), and anti-downgrade plaintext rejection. Signaling keys are statically derived from the room password (no forward secrecy for recorded signaling envelopes; see [SECURITY.md](../SECURITY.md)). Browser Web Crypto (`crypto.subtle`) requires a secure context (`https://`, `http://localhost`, or `http://127.0.0.1`; `file://` support for `crypto.subtle` is browser-dependent and cannot be relied on across browsers).
- **Verifiable peer identity & isolated `F5` session reclaim (`createIdentity`, `createIdentityStore`, & `'meshpost/1/hello:'`):** Optional `PeerIdentity` proves ownership of a 128-bit `userId` (`SHA-256("meshpost/1/userid:" || rawUncompressedP256PubKey)[0..16]`) via a WebCrypto `ECDSA P-256` (`SHA-256`) signature bound to `(appId, room, signerId, verifierId, signerDtlsFp, verifierDtlsFp)` — rejecting weak hashes and multi-fingerprint SDP injections (RFC 8122 §5). `createIdentityStore({ key, storage? })` manages race-safe persistence (`load()`, `rotate()`, `clear()`, and synchronous `current` getter) with a `1,024`-char read cap, cryptographic self-verification on import, corrupt-entry self-healing, and `SecurityError` in-memory fallback. Same-tab `F5` ghost-session eviction requires presenting the 128-bit preimage matching the prior link's `SHA-256` reclaim commitment (saved to `sessionStorage` only on `pagehide` under cryptographically isolated keys `meshpost/2/reclaim/p:<hkdfScopeId>` for protected rooms or `meshpost/2/reclaim/open:<appId>:<room>` for open rooms, and sent strictly after `PeerLink` auth in password rooms).
- **Chunked transfers (`createBlobChannel`):** Default worst-case receive memory is `maxConcurrentPerPeer × maxReceiveBytes` (`16 MiB/peer`, up to `512 MiB` across `32` peers), and `receiveTimeoutMs` resets on each `DATA` chunk. Apps facing untrusted peers should tune these bounds accordingly.
- **Open rooms (without `password`):** Intentionally provide no room access control or signaling encryption; anyone on a public relay can observe topics/tags or intercept SDP unless `password` (or `identity` + app-level verification) is used.
- **Application concerns:** Authorization, shared state semantics, and game rules belong in the application layer.
