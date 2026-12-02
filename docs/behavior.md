# Room behavior and wire protocol

## Membership and lifetime

- Each call to `joinRoom(name, options)` creates a fresh random UUID for this endpoint. A reload is a new participant. Names contain 1–64 ASCII letters, digits, hyphens or underscores.
- Joining returns synchronously and starts discovery. `room.peers` is a snapshot of remote session IDs for which both data channels have opened locally. Listen to `onPeerJoin` and `onPeerLeave` for subsequent transitions. Subscriptions return unsubscribe functions. Existing members are available through the snapshot.
- A healthy room of N endpoints has N(N−1)/2 peer connections. Any participant can join first. There is no host election, forwarding or persistence. In manual mode every pair must be introduced explicitly.
- The roster is advisory. Removing an ID stops discovery-driven retries for that ID while an established link continues to carry packets. A restored adapter can advertise the current roster to fill in missing links.
- A failed or closed link is removed. A transient RTC disconnected state has an eight-second grace period after the browser reports it. Browser failure detection adds its own delay. An application's movement or presence timeout can be much shorter.
- `leave()` is idempotent. Local sending stops immediately. The room attempts a departure notice and allows the reliable channel up to 750 ms to close before destroying its connection. Closing a tab abruptly can skip this notice. Unrelated pairs continue operating during detection.
- The default establishment deadline is 35 seconds per attempt. `handshakeTimeoutMs` adjusts it, particularly for hand-carried signaling. Missing links retry with backoff while a peer is advertised and discovery is online. The demo gives manual exchanges three minutes per attempt.

## Sending

`room.send(bytes, { to?, delivery? })` accepts a `Uint8Array`. Without a target it snapshots the currently ready peers and attempts one independent send to each. No local echo occurs. An empty room produces an empty result map. A unicast to oneself or an unknown ID produces an unavailable result.

| Result for a recipient | Meaning                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `accepted`             | The browser accepted the packet into this channel's local send buffer.                    |
| `busy`                 | Adding the packet would exceed the channel budget, or the browser reported a full buffer. |
| `unavailable`          | There is no usable channel for this target, or it closed during the send.                 |
| `too-large`            | The packet exceeds 16,384 bytes or the smaller negotiated SCTP limit.                     |

Both channels preserve application message boundaries. Empty packets are valid. Meshpost keeps no application send queue. The per-recipient high-water marks are 64 KiB for unreliable and 256 KiB for reliable. Reliable delivery orders accepted messages within a live channel. A session break can lose outstanding messages. A return value never certifies that a remote application processed the packet.

Broadcast is a sequence of point-to-point sends. It has no atomicity or shared ordering across recipients or delivery modes. There is no history or automatic replay for new participants. Calling send after leaving throws. An invalid delivery mode or non-byte payload also throws.

The application owns the byte format. For full state snapshots, include a per-sender sequence and discard stale arrivals at the receiver. Reset application bookkeeping on peer leave. The demo does this for pointer coordinates. Commands that must survive a reconnect need application IDs, acknowledgements and a retry policy.

## WebRTC protocol, version 1

The endpoint with the lexicographically smaller session ID creates the SDP offer. It assigns increasing attempt numbers within that session. Responses must match the current attempt; callbacks from replaced links cannot tear down the new link. Each side waits for ICE gathering to finish before publishing one complete SDP. An adapter therefore does not have to buffer trickled ICE candidates. Waiting for full ICE gathering can increase setup time.

Each endpoint creates these negotiated SCTP data channels on one RTCPeerConnection:

| Stream ID | Label                   | Configuration                     |
| --------: | ----------------------- | --------------------------------- |
|         0 | `meshpost/1/unreliable` | unordered, maxRetransmits = 0     |
|         1 | `meshpost/1/reliable`   | ordered, default full reliability |

Application messages are binary on both streams. No library header is added. A reliable text message containing `meshpost/1/leave` is a departure notice. Other text messages are ignored. Messages observed before both channels open are buffered up to 64 packets and 256 KiB per peer. Exceeding either limit closes the incomplete link. Packet listeners run after the peer join event.

## Discovery adapters

A `Signaling` factory receives the room name, local session ID and three callbacks, then returns `send(to, signal)` and `close()`. Start callbacks asynchronously after the factory returns. Report online before publishing a roster, deliver a roster containing the sender before its first signal, and isolate rooms. The status subscription reports future state changes. Read `signalingState` for the current state.

| Signal                             | Purpose                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `{ kind: 'need', previous }`       | The answering endpoint requests an offer. The previous attempt identifies a known failed link, if any. |
| `{ kind: 'offer', attempt, sdp }`  | The designated offerer publishes its complete description.                                             |
| `{ kind: 'answer', attempt, sdp }` | The other endpoint answers the named attempt.                                                          |

`tabSignaling()` uses a versioned BroadcastChannel, periodic presence every five seconds and a 30-second discovery lease. It handles background timer throttling through renewed announcements. `manualSignaling(outgoing)` exposes a contact card, incoming-text validation, an outgoing-text callback and `forget(peerId)` to stop discovery attempts for an old contact. For local tabs, the receiver adds a low-priority loopback candidate for each UDP mDNS host candidate. The original candidate is preserved. This allows co-located browsers to connect even when multicast DNS fails. Manual exchange only applies this hint when explicitly created with the option `{ sameDevice: true }`. Each manual envelope carries the version, room and sender. Offers, answers and requests also carry the intended recipient. Manual setup text must reach the intended person through a trusted channel.

A signaling adapter introduces peers and carries negotiation messages. A temporary outage must preserve healthy data channels. A WebSocket or hosted directory can implement this interface without changing the packet protocol. Shared state, automatic admission of unknown devices, durable identity, authorization and game rules are application concerns.
