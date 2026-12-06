# Room behavior and wire protocol

This document specifies limits, lifecycle rules, wire formats, and security boundaries for Meshpost v1.

## Limits and timeouts

| Parameter                    | Default / Limit                          | Notes                                                                                                       |
| ---------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Max packet size              | `16,384` bytes (16 KiB)                  | Or the smaller peer SCTP `maxMessageSize`.                                                                  |
| `createChannel` payload max  | `16,384 - (1 + nameBytes.length)` bytes  | `name` must be `1–64` UTF-8 bytes.                                                                          |
| Send buffer limit            | `64 KiB` unreliable / `256 KiB` reliable | Per peer and per data channel. Exceeding returns `'busy'`.                                                  |
| `onDrain` threshold          | `32 KiB` unreliable / `128 KiB` reliable | Fires when `bufferedAmount` drops to half the data channel limit.                                           |
| `maxPeers`                   | `32`                                     | Simultaneous peer connections per room.                                                                     |
| `handshakeTimeoutMs`         | `35,000` ms (`180,000` ms manual demo)   | Deadline per connection attempt before retry.                                                               |
| `iceGatheringTimeoutMs`      | `2,500` ms (up to `10,000` ms with TURN) | Max wait for ICE candidates before publishing SDP (default capped at `handshakeTimeoutMs / 2`).             |
| Disconnect grace period      | `8,000` ms                               | Wait time for transient `disconnected` state before dropping.                                               |
| Leave flush grace            | `750` ms                                 | Max wait for `meshpost/1/leave` to flush on `room.leave()`.                                                 |
| Early-packet buffer          | `64` packets or `256 KiB` per peer       | Holds packets arriving before both data channels open.                                                      |
| Discovery lease              | `30,000` ms (`5,000` ms heartbeat)       | Peers send a heartbeat every 5,000 ms and expire from the roster after 30,000 ms of silence.                |
| MQTT / Nostr handshake       | `10,000` ms                              | Deadline for MQTT `CONNACK -> SUBACK` or Nostr `REQ -> EOSE` per relay.                                     |
| Signaling replay / MID TTL   | `±60,000` ms / `120,000` ms              | Anti-replay window for password-encrypted MQTT, Nostr, & WS signaling (`mid` max `64` chars, `2,048` cap).  |
| WS handshake / ping / queues | `10,000` ms / `25,000` ms / `128` / `64` | `wsSignaling()` open deadline, keepalive ping interval, and max pending async encrypt/decrypt queue depths. |
| In-band `rtc:` queue / cap   | `16` pending / `32` remote streams       | Max queued incoming `'meshpost/1/rtc:'` frames and max tracked remote `MediaStream`s per peer.              |
| `createVoice` remote cap     | `4` audio streams per peer               | Max concurrent incoming audio streams played/metered per peer (`180` ms meter default).                     |
| `createRpc` defaults / caps  | `10,000` ms / `256` / `16` / `256` B     | Default call timeout, max pending outgoing calls, max concurrent per peer, max error UTF-8 bytes.           |
| `fetchTurnCredentials` caps  | `5,000` ms / `64 KiB` / `16` servers     | Default request timeout, max JSON response body, and max sanitized `RTCIceServer` entries.                  |
| `hello` / `F5` reclaim caps  | `4,096` B / `60,000` ms / `128` peers    | Max `'meshpost/1/hello:'` frame size, same-tab reload preimage TTL, and superseded ghost-peer FIFO cap.     |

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

### Roster and retries

- Meshpost uses the signaling roster only to start new connections. Removing a peer ID stops future retries, but does not close an already-open link.
- Meshpost retries missing connections with increasing random delays (`350 ms` to `8 s` base delay with `±25%` jitter) while the peer remains in the roster and signaling is `'online'`.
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

| Code                | When emitted                                                                                                  | Anti-spam rule                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `'room-full'`       | An advertised remote peer cannot be tracked because `peers.size >= maxPeers`. Includes `peerId`.              | Emitted at most once per peer ID while that peer stays in the roster.                              |
| `'ice-failed'`      | A non-ready link fails (`connectionState === 'failed'`) or hits `handshakeTimeoutMs`. Includes `peerId`.      | Emitted at most once per peer until it connects (`ready`) or leaves the roster.                    |
| `'media-error'`     | In-band WebRTC media renegotiation fails on a live link. Includes `peerId`. Healthy data channels stay open.  | Emitted per failed renegotiation operation.                                                        |
| `'auth-failed'`     | A remote peer sends a malformed `'meshpost/1/hello:'` frame or fails DTLS-bound `ECDSA P-256` verification.   | Emitted at most once per peer until it connects (`ready`) or leaves the roster; link is dropped.   |
| `'decrypt-failed'`  | A password-protected signaling adapter fails to decrypt an incoming frame (or rejects plaintext downgrade).   | Rate-limited independently to once every `15,000` ms per signaling session.                        |
| `'clock-skew'`      | A valid AEAD-authenticated signaling message falls outside the `±60,000` ms anti-replay clock window.         | Rate-limited independently to once every `15,000` ms per signaling session.                        |
| `'signaling-error'` | A signaling adapter reports a transport-level failure (e.g. all MQTT/Nostr relays or WS disconnected/failed). | Emitted once per offline transition in `mqttSignaling()`, `nostrSignaling()`, and `wsSignaling()`. |

Note: when `privateTopic` is `false` (default), `mqttSignaling()`, `nostrSignaling()`, and `wsSignaling()` derive their room topic/tag/key from `namespaceHash(appId + ':' + room)` so peers entering a wrong password receive a `'decrypt-failed'` diagnostic; setting `privateTopic: true` derives the topic/tag/room key via HKDF from `password` instead, hiding room activity on shared relays at the cost of disabling `'decrypt-failed'` wrong-password detection.

### Synchronous errors

- `joinRoom()` throws `TypeError` for invalid `name` (`^[a-zA-Z0-9_-]{1,64}$`), invalid `appId` (`^[a-zA-Z0-9._-]{1,64}$`), empty `password`, an invalid/forged `identity` (`PeerIdentity`), or a non-function `RTCPeerConnection` option, and throws `Error` if `RTCPeerConnection` is unavailable on `globalThis` and not provided via `options.RTCPeerConnection`.
- `createIdentity()`, `exportIdentity()`, and `importIdentity()` reject with `Error` when `crypto.subtle` is unavailable, `exportIdentity()` rejects with `Error` when `extractable: false`, `importIdentity()` rejects with `TypeError` on invalid shape (`!isSerializedIdentity`) or `Error` if `(x, y)` fails a challenge signature check against `d`. `createIdentityStore()` throws `TypeError` for an invalid `key` (`1..256` chars) or `storage` backend; `load()` / `rotate()` reject with `Error` when `crypto.subtle` is unavailable (without removing any stored entry).
- `joinRoom()` throws `RangeError` for invalid timeouts or `maxPeers`, throws browser errors immediately if `rtcConfig` is malformed, and throws `Error` if `mqttSignaling()`, `nostrSignaling()`, or default `wsSignaling()` (`encrypt: true`) is used with `password` without `crypto.subtle`.
- `room.send()` throws `Error` after `leave()`, and `TypeError` for non-`Uint8Array` payloads or invalid `delivery`.
- `room.addStream()` throws `Error` after `leave()`, and `TypeError` for non-`MediaStream` arguments, invalid `AddStreamOptions`, or invalid `tag` (`^[a-zA-Z0-9._-]{1,32}$`). `room.replaceStreamTrack()` rejects with `Error` if the room is closed or the stream is not attached, and `TypeError` for invalid or mismatched-`kind` tracks.
- `createChannel()` throws `TypeError` for an invalid `room`, empty `name`, invalid `delivery`, or non-function `onPacket` listener, and `RangeError` if the UTF-8 name exceeds 64 bytes.
- `createCodecChannel()` throws `TypeError` for an invalid `codec`, non-`Uint8Array` `encode()` return, or non-function `onMessage` listener; `jsonCodec()` throws `TypeError` for a non-function `validate` or unserializable value (`undefined`).
- `createRpc()` throws `TypeError` for an invalid `room`, `requestCodec`, `responseCodec`, or `handle` callback, `Error` if a second active `handle()` is registered on the same `RpcEndpoint`, and `RangeError` for out-of-range `timeoutMs`, `maxPendingCalls`, or `maxConcurrentPerPeer`. `rpc.call()` rejects with `TypeError`/`RangeError` for invalid `peerId`/`timeoutMs`, or with `RpcError`.
- `createPeerState()` throws `TypeError` for an invalid `room`, `delivery`, `coalesce`, `codec`, `undefined` state value, or non-function `onChange` listener; `RangeError` if `initial` or `set(value)` encodes past the 16 KiB packet limit; and `Error` when calling `set()` or `clear()` after `close()` or `room.leave()`.
- `createBlobChannel()` throws `TypeError` for an invalid `room`, and `RangeError` for invalid `maxReceiveBytes`, `chunkSize`, `receiveTimeoutMs`, or `maxConcurrentPerPeer`. `blobChannel.send()` rejects with `Error` when closed and `TypeError` for non-`Uint8Array` payloads.
- `wsSignaling()` and `optionalWsSignaling()` throw `TypeError` for non-`ws:`/`wss:` URLs, non-boolean `encrypt`/`privateTopic`, `privateTopic: true` without `password`, or a non-function `WebSocket` option; `Error` if `privateTopic: true` is combined with `encrypt: false` or if `WebSocket` is unavailable at session startup; and `RangeError` for invalid `handshakeTimeoutMs` or `pingIntervalMs`.
- `publicSignaling()` throws `TypeError` for invalid options, non-`ws:`/`wss:` or empty-string `wsUrls`, non-boolean `localTabs`/`wsEncrypt`/`privateTopic`, invalid `mqtt`/`nostr`/`appId`, a non-function `WebSocket` option, or a non-function `onTransportChange` callback; and `RangeError` when both `mqtt: false` and `nostr: false`, when `mqtt`/`nostr` is an empty array, when `wsUrls` exceeds `8` unique (`64` raw) entries, or when `wsHandshakeTimeoutMs` / `handshakeTimeoutMs` is out of range.
- `combineSignaling()` throws `RangeError` when given 0 adapters and `TypeError` if any argument is not a function; `withLocalTabs()` throws `TypeError` if `primary` is not a function or `options` / `options.onTabsState` is invalid.
- `mqttSignaling()` throws `RangeError` for empty `urls` or invalid `handshakeTimeoutMs`, `TypeError` for an empty `password`, non-boolean `privateTopic`, `privateTopic: true` without `password`, or a non-function `WebSocket` option, and `Error` if `WebSocket` is unavailable at session startup.
- `nostrSignaling()` throws `RangeError` for empty `urls` or invalid `handshakeTimeoutMs`, `TypeError` for non-`ws:`/`wss:` `urls`, invalid `appId`, empty `password`, non-boolean `privateTopic`, `privateTopic: true` without `password`, or a non-function `WebSocket` option, and `Error` if `WebSocket` is unavailable at session startup.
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

### Framing and early packets

- Application messages on both channels are raw binary `ArrayBuffer` frames. `room.send()` adds no library header.
- Immediately once stream `0` and stream `1` both open (and before `onPeerJoin` fires), each endpoint sends exactly one `'meshpost/1/hello:'` JSON frame (`<= 4,096` bytes, `{ v: 1, rc?, st?, reclaim?, id? }`) on stream `1`. _(Wire-protocol upgrade note: v0.4 requires both endpoints to complete the `'meshpost/1/hello:'` exchange before promoting a link to `ready`, so v0.4 and v0.3 peers do not interoperate — upgrade room participants together.)_ Optional `st` maps 0-RTT initial `stream.id -> tag` (`[a-zA-Z0-9._-]{1,32}`) before `earlyStreams` flush. When `options.identity` is set, `id` carries `{ pub, sig }` where `sig` is an IEEE P1363 `ECDSA P-256` (`SHA-256`) signature over the length-prefixed transcript `"meshpost/1/id-sig\0" || appId || room || signerId || verifierId || signerDtlsFp || verifierDtlsFp`. Both SDP descriptions must contain exactly one unique `sha-256`/`sha-384`/`sha-512` `a=fingerprint:` value (blocking RFC 8122 §5 multi-fingerprint signaling MitM). A second `'meshpost/1/hello:'` frame on an open link immediately closes the link.
- A text message `'meshpost/1/leave'` on stream `1` signals graceful departure.
- Text messages prefixed with `'meshpost/1/rtc:'` (max `64 KiB`, max `16` pending incoming frames per link) on stream `1` carry in-band JSON control frames for media renegotiation (`{ kind: 'offer' | 'answer', sdp, tags? }` and `{ kind: 'stream-end', id }`). Optional `tags` maps attached `stream.id -> tag` on both offers and answers (preserving tags across Perfect Negotiation glare rollbacks, stored in a `64`-entry `Map` that pins active remote stream IDs). Other text messages are ignored.
- Mid-session `addStream()` / `removeStream()` renegotiation runs entirely in-band over stream `1` using Perfect Negotiation (deterministic polite role `self > peerId`, serialized per link alongside `stream-end`), reusing the existing BUNDLE ICE/DTLS transport without exchanging new Trickle ICE candidates. `replaceStreamTrack(stream, oldTrack, newTrack)` swaps active `RTCRtpSender` tracks directly via `replaceTrack()` with zero SDP renegotiation (and updates `stream` in place for future joiners without stopping `oldTrack`). Voice/media works even when the signaling server is offline or with `manualSignaling()`.
- Active local streams on the initial offerer (`self < peerId`) are attached before initial `createOffer()` for 0-RTT media setup; remote streams received before `link.ready` are buffered and fire via `onPeerStream(peerId, stream, meta)` strictly after `onPeerJoin` (once per `stream.id`, capped at `32` remote streams per peer). On disconnect, `onPeerStreamEnd(peerId, stream, meta)` fires for active remote streams before `onPeerLeave`.
- `addStream()` ignores streams with 0 tracks and does not observe tracks added manually to a `MediaStream` without `replaceStreamTrack()`; `removeStream()` and `replaceStreamTrack()` never call `track.stop()`.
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
- Live `set(value)` uses `options.delivery` (`'reliable'` default or `'unreliable'`), while `options.initial`, `onPeerJoin` hydration, and `clear()` always transmit on the `'reliable'` channel for `name`. Both channels feed a single per-peer RFC 1982 `u32` sequence table (`lastSeqByPeer`), updated only after `codec.decode` succeeds (`!== undefined`), so out-of-order unreliable packets or racing hydration frames never regress state or resurrect cleared state.
- When `coalesce` is `true` (default), `createPeerState` retains only the single latest encoded frame (`O(1)` memory) and flushes `'busy'` peers on `room.onDrain` (keeping `dirtyReliable` independent of unreliable `'accepted'` returns so UDP loss cannot drop pending reliable hydrations). `onChange(peerId, next, prev, reason)` passes `reason` (`'set' | 'clear' | 'leave'`) so apps can distinguish explicit `clear()` from `onPeerLeave` without relying on listener registration order; disconnecting peers (`onPeerLeave`) are automatically removed and emit `onChange(peerId, undefined, prev, 'leave')`.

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

### `tabSignaling()`

- Uses a `BroadcastChannel` scoped to `namespaceHash(appId:room[:password])`.
- Sends `hello` on join, `heartbeat` every 5 s (`O(N)` steady-state traffic), and expires peers after 30 s.
- Validates sender UUIDs and caps tracked peers at `256`.

### `mqttSignaling(options?)`

- Zero-dependency MQTT 3.1.1 client over WebSocket connecting to `urls` (default `defaultMqttRelays`) in parallel.
- Waits for `CONNACK` and `SUBACK` within `handshakeTimeoutMs` (`10 s`), monitors `PINGRESP` every 20 s, and caps incoming buffers at `128 KiB`.
- Splits traffic across two topics: `${roomTopic}` for presence (`hello`, `heartbeat`, `bye`) and `${roomTopic}/${peerId}` for targeted `present` and `signal` messages (`roomTopic` is `'meshpost/1/' + namespaceHash(appId:room)` by default, or `'meshpost/1/p/' + privateId` after key derivation when `privateTopic: true`).
- Deduplicates messages across brokers using `${from}:${mid}` with a `120 s` TTL (and reuses one startup `mid` for initial `hello`), caps pending async `AES-256-GCM` decrypts at `64`, and emits rate-limited `'clock-skew'` for valid AEAD frames outside `±60 s` without polluting `seenMids` or the peer roster.
- Transitions to `'offline'` if all brokers fail on startup or disconnect later, then reconnects with jittered backoff.

### `nostrSignaling(options?)`

- Zero-dependency NIP-01 client over port-443 WebSocket relays connecting to `urls` (default `defaultNostrRelays`) in parallel, signing ephemeral `kind: 25050` events (never persisted by relays) with pure-TS BIP-340 Schnorr (`secp256k1`) and lazy SHA-256 (`sideEffects: false` tree-shakeable).
- Subscribes via `["REQ", subId, { kinds: [25050], "#t": [roomTag, inboxTag], since }]` (`roomTag` is `'mp1_' + namespaceHash(appId:room)` by default, or `'mp1_p_' + privateId` after key derivation when `privateTopic: true`), completes handshake on `["EOSE", subId]` within `handshakeTimeoutMs` (`10 s`), refreshes idle subscriptions every `25 s`, and sends `bye` + `["CLOSE", subId]` on `close()`.
- Filters self-echoes (`pubkey`) and `created_at` (`±120 s`), verifies `ev.id` SHA-256 commitments, runs hardware `AES-256-GCM` decryption (`'meshpost/1/nostr:' + targetTag` AAD, capped at `64` pending decrypts) _before_ `BigInt` `verifySchnorr` when `password` is set (or caps `verifySchnorr` at `64`/s in plaintext mode), and records `seenEventIds` (`2,048` cap) strictly after verification.

### `wsSignaling(url, options?)`

- Zero-dependency JSON-over-WebSocket signaling adapter (`ws://` or `wss://`), automatically appending `?room=<roomKey>` (unless `room` is already in the query string) so edge runtimes such as [examples/ws-worker/](../examples/ws-worker/README.md) can shard one Durable Object per room.
- When `password` is set and `encrypt` is `true` (default), encrypts signaling envelopes (`{ mid, ts, signal }`) end-to-end with `AES-256-GCM` as base64url `{ type: 'signal', to, box }`, bound via AAD `'meshpost/1/ws:' + roomKey + ':' + from + ':' + to` (`roomKey` is `namespaceHash(appId:room)` by default, or `'p_' + privateId` when `privateTopic: true`). Plaintext `{ signal }` frames arriving in encrypted mode are rejected (anti-downgrade) and trigger rate-limited `'decrypt-failed'`; valid AEAD frames outside `±60 s` trigger rate-limited `'clock-skew'`.
- Serializes incoming `roster` and encrypted `signal` frames in wire order with bounded queues (`128` outgoing encrypt / `64` incoming signal decrypt) and only registers peers in `knownPeers` after AEAD + replay + `isSignal` verification pass.
- When `password` is omitted or `encrypt: false` (for plain HTTP LAN testing without `crypto.subtle`), isolates rooms via `roomKey = namespaceHash(appId:room[:password])` and sends `{ type: 'signal', to, signal }`.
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

### `withLocalTabs(primary)`

- Composes `tabSignaling()` with `primary`, publishing the union roster and deduplicating Trickle ICE across both transports while forwarding **only `primary`'s `SignalingState` and `error` events** to the room.
- Exposes `SignalingSession.canReach(peerId)` so same-browser tabs still negotiate and connect even while `primary` (and `room.signalingState`) is `'connecting'` or `'offline'` (including when nested inside `combineSignaling()`).
- Delegates directly to `primary` without error when `BroadcastChannel` is undefined, on `file:` or opaque (`origin === 'null'`) origins, or if `new BroadcastChannel(...)` throws `SecurityError`.

### `createVoice(room, options?)` and `fetchTurnCredentials(url, options?)`

- **Stream tagging & playback:** `createVoice(room, options?)` tags outgoing mic streams with `streamTag` (`'voice'` default) and attaches hidden `<audio autoplay>` elements for up to `4` matching remote audio streams per peer (`meta.tag === streamTag`, plus untagged streams when `strictStreamTag` is `false`; hydrating any streams already active on `room` at construction).
- **Microphone lifecycle & hot-swap:** Coalesces concurrent `startMic()`/`toggleMic()` calls, cancels pending `getUserMedia` via `micEpoch`/`switchEpoch` on `stopMic()`/`close()`, supports optional initial `deviceId` with `fallbackToDefaultOnNotFound` (silent single-epoch fallback to system default only on initial mic acquisition, never on live `switchDevice`), and hot-swaps input devices via serialized `switchDevice(deviceId?)` + `room.replaceStreamTrack()` with zero SDP renegotiation.
- **Per-peer mixer:** Supports per-peer volume (`setPeerVolume`, scaled by master `volume`, exposed as immutable sparse `peerVolumes`, `128`-peer LRU cap) and per-peer mute (`setPeerMuted`, independent of `deafened`, `128`-peer LRU cap).
- **Browser audio compatibility:** Saves/restores `navigator.audioSession.type` (`'play-and-record'`) across all exit paths, routes `AnalyserNode` through a zero-gain `GainNode` to `destination` for WebKit pull-graph compatibility, unlocks blocked audio via lock-free `{ capture: true }` gestures + `visibilitychange`, and closes automatically on `room.leave()` without redundant `removeStream()` renegotiation.
- **Device discovery helpers:** Separate tree-shakeable `listAudioInputs()` and `onAudioInputsChange(cb, options?)` enumerate and watch `audioinput` devices with non-empty `deviceId` (deduplicated by `deviceId`, labels trimmed, returning an empty frozen array if unavailable or rejected). `AudioInputsChangeOptions` extends `ListenOptions` with `immediate?: boolean` to deliver the initial device list through the same monotonic epoch guard as `'devicechange'` events.
- **`fetchTurnCredentials(url, options?)`:** Validates `https://` (or `http://localhost` / `127.0.0.1` / `[::1]`) without embedded credentials, sends `POST` with `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'`, enforces `timeoutMs` (`5,000` ms default) and a `64 KiB` streaming body limit, and returns `1..16` sanitized `RTCIceServer` entries (`^(stuns?|turns?):[^\s]+$`).

### `manualSignaling(outgoing)`

- Produces JSON envelopes with `{ v: 1, app, room, from, auth?, to?, signal? }`.
- `auth` is a hash tag derived from `(appId, room, password)` when `password` is set; the raw password is never included.
- Does not emit a `need` signal when you accept an `offer` directly, and ignores duplicate `need` retries.
- Provides `contact()`, `accept(text)` (max `128 KiB`), and `forget(peerId)`.

## Security model

- **In-transit data:** WebRTC DTLS encrypts all data channel traffic end-to-end between connected peers.
- **Signaling integrity:** SDP contains the DTLS certificate fingerprint. An attacker who can modify signaling messages can intercept and alter the handshake (MitM).
- **Public MQTT / Nostr without `password`:** Anyone on a public relay can observe room topics/tags or tamper with unencrypted SDP. Use `password` or a trusted signaling server whenever confidentiality or authenticity matters.
- **Password-encrypted signaling (`mqttSignaling`, `nostrSignaling`, & `wsSignaling`):** When `password` is set, `mqttSignaling()`, `nostrSignaling()`, and `wsSignaling()` (unless `encrypt: false` is explicitly set for plain HTTP LAN testing) derive a 256-bit master secret via a single `PBKDF2-HMAC-SHA256` pass (`100,000` iterations, salt `'meshpost/1/' + namespaceHash(appId:room)`) and expand it via RFC 5869 `HKDF-SHA256` into an `AES-256-GCM` key (`info: 'meshpost/1/aead'`) and a 128-bit `privateId` (`info: 'meshpost/1/topic'`). _(Note: adding HKDF domain separation updates the password wire derivation from v0.2/v0.3 `mqttSignaling`.)_ Every message is authenticated with transport/room/recipient AAD, rejects timestamps outside `±60 s` (emitting `'clock-skew'`), and tracks seen `mid`s for `120 s`. Setting `privateTopic: true` derives the MQTT topic, Nostr `#t` tag, or WS room key from `privateId` so outsiders on shared relays cannot correlate activity to `(appId, room)`. Browser Web Crypto (`crypto.subtle`) requires `https://` or `http://localhost`.
- **Verifiable peer identity & `F5` session reclaim (`createIdentity`, `createIdentityStore`, & `'meshpost/1/hello:'`):** Optional `PeerIdentity` proves ownership of a 128-bit `userId` (`SHA-256("meshpost/1/userid:" || rawUncompressedP256PubKey)[0..16]`) via a WebCrypto `ECDSA P-256` (`SHA-256`) signature bound to `(appId, room, signerId, verifierId, signerDtlsFp, verifierDtlsFp)` — rejecting weak hashes and multi-fingerprint SDP injections (RFC 8122 §5) so even an active MitM on unencrypted signaling cannot relay or replay `id.sig`. `createIdentityStore({ key, storage? })` manages race-safe persistence (`load()`, `rotate()`, `clear()`, and synchronous `current` getter) with a `1,024`-char read cap, cryptographic self-verification on import, corrupt-entry self-healing, and `SecurityError` in-memory fallback. Same-tab `F5` ghost-session eviction requires presenting the 128-bit preimage matching the prior link's `SHA-256` commitment (`reclaimCommit`, saved to `sessionStorage` only on `pagehide`), preventing third-party peers from spoof-dropping live connections.
- **Chunked transfers (`createBlobChannel`):** Default worst-case receive memory is `maxConcurrentPerPeer × maxReceiveBytes` (`16 MiB/peer`, up to `512 MiB` across `32` peers), and `receiveTimeoutMs` resets on each `DATA` chunk. Apps facing untrusted peers should tune these bounds accordingly.
- **Manual signaling:** Exchange connection text only over a trusted channel with the intended peer.
- **Application concerns:** Authorization, shared state semantics, and game rules belong in the application layer.
