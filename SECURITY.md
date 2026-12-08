# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in `@dimchansky/meshpost`, please report it privately via [GitHub Security Advisories](https://github.com/dimchansky/meshpost/security/advisories/new) instead of opening a public issue.

Please include:

- A description of the issue and the affected version(s)
- Reproduction steps, proof-of-concept code, or a failing test case
- The security property violated and any suggested remediation

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.8.x` | Yes       |
| `< 0.8` | No        |

Version `0.8.0` introduced mandatory peer-to-peer password authentication (`PeerLink` challenge-response), `meshpost/2` HKDF key separation, default `privateTopic: true` for password-protected rooms, isolated `reclaim` storage keys, and encrypted `tabSignaling` / `manualSignaling` v2. Users relying on password-protected rooms should upgrade to `0.8.0` or newer (wire-incompatible with `0.7.x` password rooms).

---

## Security Architecture (v0.8.0)

Meshpost is a peer-to-peer WebRTC library with no central authorization server or application data relay.

### Core Invariant for Password-Protected Rooms

When `joinRoom(name, { password })` is called with a non-empty `password`:

> No remote peer that has not cryptographically proven knowledge of the room password over the active WebRTC DTLS connection receives application packets, replicated state, RPC payloads, blobs, `F5` reclaim secrets, identity frames, or `MediaStream` (audio/video) tracks — regardless of which signaling adapter is used.

#### Preconditions Required for This Invariant

Meshpost provides the confidentiality and authentication guarantees above **under the following explicit preconditions** (part of the trusted computing base and threat model):

- **Correct underlying WebRTC stack:** Proper DTLS (for SCTP `RTCDataChannel`s) and DTLS-SRTP (for audio/video media) implementation.
- **Mandatory RFC 8122 DTLS certificate verification:** The underlying `RTCPeerConnection` MUST verify that the remote peer's DTLS handshake certificate matches the `a=fingerprint:` negotiated in SDP in **both** DTLS client and server roles. Without this check, DTLS fingerprint pinning in `PeerLink` and `PeerIdentity` cannot bind proofs to the active DTLS transport.
- **Trusted application execution environment:** No compromised device, XSS, malicious browser extension, or intentionally malicious local code (including custom signaling adapters executing inside the app).
- **Strong, uncompromised room secret:** A high-entropy shared secret (recommended: 128-bit random secret from `generateRoomSecret()`) that has not leaked to unauthorized parties.

### Mechanisms

1. **Per-room `RoomCrypto` derivation (`meshpost/2`):**
   - A single `PBKDF2-HMAC-SHA256` pass (`100,000` iterations) with a canonical length-prefixed binary salt (`"meshpost/2/salt" || 0x00 || u32be(len) || appId || u32be(len) || room`) derives a non-extractable `HKDF-SHA256` master key once per `joinRoom()` call (no global password cache; references are cleared on `room.leave()`).
   - Independent domain-separated subkeys and 128-bit identifiers are derived via `HKDF-SHA256`:
     - `meshpost/2/peer-auth` (`HMAC-SHA256` key for `PeerLink` mutual authentication)
     - `meshpost/2/{mqtt,nostr,ws,tabs}/aead` (`AES-256-GCM` signaling keys)
     - `meshpost/2/{mqtt,nostr,ws,tabs}/topic` (128-bit opaque `privateId` tokens)
     - `meshpost/2/manual/aead` (`AES-256-GCM` key for offline manual v2 envelopes)
     - `meshpost/2/reclaim-scope` (128-bit opaque scope ID isolating `F5` reclaim storage per `(appId, room, password)`)

2. **Mandatory `PeerLink` Mutual Challenge-Response Authentication:**
   - On every WebRTC connection in a password-protected room, once both data channels open, both peers execute an explicit two-phase handshake on ordered stream `1`:
     1. **`meshpost/2/auth-init`:** Each side sends a fresh 128-bit CSPRNG nonce (`crypto.getRandomValues(new Uint8Array(16))`).
     2. **`meshpost/2/auth-proof`:** Once both nonces are known, each side sends an `HMAC-SHA256` proof over a canonical length-prefixed binary transcript binding `"meshpost/2/peer-auth"`, `appId`, `room`, `proverId`, `verifierId`, `proverDtlsFp`, `verifierDtlsFp`, `proverNonce`, and `verifierNonce`, verified via native WebCrypto `subtle.verify('HMAC', ...)`.
   - `meshpost/1/hello:` (carrying `reclaim`, `id`, and stream tags), `onPeerJoin`, and all application packets are withheld until mutual authentication succeeds.
   - **Zero pre-auth media:** 0-RTT initial `addTrack()` before offer creation is disabled in password-protected rooms. Local media senders are only converged, and in-band `rtc:` control frames only sent, once the link has completed mutual authentication and `hello` verification; published `MediaStream` tracks are then attached and renegotiated in-band.
   - **Fail-closed media publication:** `Room` owns a snapshot of every published stream's tracks and never mutates the caller's `MediaStream`. Each link applies all sender changes (`addTrack` / `removeTrack` / `replaceTrack`) and in-band renegotiation on one serialized queue and converges to that snapshot; any failure (including an offer/answer that cannot be created or applied, so an authenticated peer sending malformed SDP only causes its own link to be dropped and retried), or no convergence within a bounded number of passes, emits `'media-error'` and drops the link (it is retried). Once a sync settles (for example, when `room.replaceStreamTrack()` resolves), no open link sends a track that is in neither the snapshot as of that call nor a later one. Frames already sent cannot be recalled; `removeStream()` applies asynchronously, so use `track.enabled = false` or `track.stop()` to cut media instantly.
   - **DTLS fingerprint pinning:** Both local and remote `a=fingerprint:` values (single unique `sha-256`/`sha-384`/`sha-512` fingerprint per SDP, blocking RFC 8122 §5 multi-fingerprint injections) are pinned at initial setup and re-verified before `hello`, before `ready`, and on every subsequent in-band `meshpost/1/rtc:` offer/answer renegotiation.
   - Legacy `v0.7` `hello` frames without auth, premature `rtc:` / binary frames, incoming tracks before auth, reflected nonces/MACs, and invalid proofs immediately tear down the link and emit `'auth-failed'`.

3. **Authenticated & Encrypted Built-in Signaling:**
   - All five built-in adapters — `wsSignaling`, `mqttSignaling`, `nostrSignaling`, `tabSignaling`, and `manualSignaling` — encrypt signaling envelopes end-to-end with `AES-256-GCM`, transport/room/recipient AAD, bounded replay protection, and strict anti-downgrade rejection of plaintext frames.
   - **`privateTopic: true` by default** whenever `password` is set: MQTT topics, Nostr `#t` tags, WS `?room=` keys, and `BroadcastChannel` names are derived from the per-transport HKDF `privateId` rather than a public hash of `(appId, room)`. Callers may explicitly opt out with `privateTopic: false` when they prefer immediate `'decrypt-failed'` wrong-password diagnostics over topic privacy.
   - **Fail-closed API surface:** Password-protected rooms require `crypto.subtle` (a secure context: `https://`, `http://localhost`, `http://127.0.0.1`, or Node.js/Bun/Deno). Insecure downgrade options (`encrypt: false` on `wsSignaling`, `wsEncrypt: false` on `publicSignaling`, and adapter-level `password` on `mqttSignaling`/`nostrSignaling`) are removed and rejected with `TypeError` at runtime.

4. **Bounded Resource Quotas in `Room`:**
   - `Room` separates established (`readyCount <= maxPeers`) and unauthenticated (`pendingCount <= min(maxPeers, 32)`) peer budgets, caps overflowed roster entries (`256`) and `room-full` deduplication (`512`), enforces `pendingCount <= maxPendingPeers` even when `ready` peers disconnect, and allows peers sending valid incoming signals (`offer`/`need`) to preempt silent pending slots.
   - This bounds `RTCPeerConnection` and memory consumption and provides practical resilience against passive fake-roster UUID noise, **not** guaranteed availability against an actively malicious signaling relay (see Out of Scope below).

---

## Threat Model

### Mitigated Threats (Password-Protected Rooms)

| Threat                                                                            | Protection                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Untrusted / malicious signaling server** (public MQTT, public Nostr, custom WS) | Cannot read encrypted SDP/ICE payloads, forge signaling envelopes, impersonate a room participant, intercept DTLS via MitM (blocked by DTLS-fingerprint-bound `PeerLink` auth), receive pre-auth audio/video/data, or cause unbounded `RTCPeerConnection`/memory growth via passive fake-roster UUIDs.                                                                                                                    |
| **Untrusted TURN relay**                                                          | Carries only end-to-end encrypted WebRTC traffic (SCTP over DTLS for data channels; SRTP with DTLS-SRTP keys for audio/video); cannot decrypt application data or media.                                                                                                                                                                                                                                                  |
| **Active network MitM on signaling or WebRTC**                                    | Blocked by WebRTC DTLS / DTLS-SRTP + mandatory DTLS-fingerprint-bound `PeerLink` HMAC-SHA256 proof (and optional DTLS-bound `ECDSA P-256` `PeerIdentity`).                                                                                                                                                                                                                                                                |
| **Accidentally plaintext or buggy custom signaling adapter**                      | Even if a custom adapter sends plaintext SDP/ICE over an untrusted server, `PeerLink` still enforces mutual cryptographic proof of the room password before admitting the peer or transmitting any application data, reclaim secret, or media. _(Note: a custom adapter executes inside trusted app code and receives `Discovery.password`, so this does not defend against intentionally malicious local adapter code.)_ |
| **Unintended `BroadcastChannel` cross-talk**                                      | `tabSignaling` encrypts and authenticates frames with a dedicated `tabs/aead` subkey, channel+recipient AAD, replay guard, and anti-downgrade rejection.                                                                                                                                                                                                                                                                  |

### Out of Scope, Limitations & Residual Risks

Meshpost does **not** protect against the following threats; applications should account for them explicitly:

- **Weak human-chosen passwords (offline brute-force):** `PBKDF2-HMAC-SHA256` with `100,000` iterations is a latency tradeoff for browser and mobile room joins (WebCrypto allows higher PBKDF2 iteration counts, though it does not provide memory-hard KDFs such as Argon2id or scrypt). An attacker who captures an encrypted signaling envelope on a public relay — or initiates a single `PeerLink` auth exchange — can perform offline brute-force or dictionary attacks against low-entropy passwords. **Recommendation:** use **cryptographically random 128-bit room secrets** (16 random bytes encoded as 22 base64url characters, as generated by default in the Playground). Human-memorable passphrases require substantially more length to approach 128 bits (for example, ~10 random words from the 7,776-word EFF Diceware list ≈ 129 bits; a 5-word passphrase provides only ~64.6 bits and is not equivalent to a 128-bit secret).
- **Forward secrecy limitations:**
  - **WebRTC media & data channels:** WebRTC negotiates ephemeral per-session ECDHE keys via DTLS (for SCTP data channels) and DTLS-SRTP (for audio/video media), so passive recordings of completed sessions cannot be decrypted retroactively merely by later compromising the room password.
  - **Signaling envelopes (no forward secrecy):** All built-in encrypted signaling adapters derive static `AES-256-GCM` keys deterministically from the room password (`PBKDF2` + `HKDF`). If an adversary records encrypted signaling envelopes and later obtains the room password, past signaling payloads (SDP, ICE candidates, peer UUIDs, timestamps) can be decrypted retroactively. In addition, an adversary who learns the password _during_ an active session can join as an authorized peer or attempt active attacks against new connections.
- **Bounded signaling replay protection:** `ReplayGuard` enforces a time window (`±60 s` for live transports; `15 min` for `manualSignaling` v2) and tracks up to `2,048` recently seen message IDs (`ttlMs = 120 s` / `30 min`). On capacity overflow, naturally expired entries are evicted first; if active entries must be evicted, a bounded (`256`-sender) per-sender timestamp watermark rejects older messages (`ts < watermark`) as `'replay'`. Messages sharing the exact evicted millisecond (`ts === watermark`) or floods from more than `256` distinct _authorized_ senders can exceed the bounded cache. Note carefully what an outsider (or malicious relay) without the room password **can** and **cannot** do:
  - **Cannot** forge new AEAD ciphertexts or alter sender/recipient/room/timestamp fields (authenticated by `AES-256-GCM` + AAD).
  - **Can** capture and re-transmit a previously observed valid ciphertext emitted by an authorized peer while it remains within the time window (`±60 s`, or `15 min` for `manualSignaling` v2). Within a healthy cache, duplicates are dropped by `ReplayGuard` (until cache eviction or receiver restart). If a valid captured message is re-delivered past `ReplayGuard` (e.g. after receiver restart within `±60 s` or cache eviction):
    - Replayed `hello` / `heartbeat` / `present` frames can transiently refresh an already-known roster entry.
    - Replayed `bye` frames remove the peer from the signaling roster (pausing future retries) without closing an already-open WebRTC link.
    - Replayed `need` frames whose `previous === link.attempt` **can drop an active WebRTC link** on the offerer and trigger a reconnect (an intentional availability trade-off to preserve fast one-sided disconnect recovery in `src/room.ts`).
    - Replayed `offer` frames with a higher `attempt` (within `baseline + 1024`) **can replace an active WebRTC link** on the answerer.
    - Replayed `manualSignaling` v2 envelopes are rejected for `30 min` by `ReplayGuard` and rejected by the `15 min` freshness window afterward.
  - **Zero confidentiality or authentication bypass:** even when a replayed signaling frame disrupts availability and triggers a new connection, it **cannot** bypass `PeerLink` mutual authentication — every new `PeerLink` requires fresh 128-bit nonces and a new DTLS-fingerprint-bound `HMAC-SHA256` proof before any `hello`, application data, media, or `reclaim` secret is transmitted.
- **Availability / Denial of Service (DoS) by a malicious relay:** Resource quotas (`ready`/`pending` budgets, overflow roster and `room-full` deduplication caps) cap local `RTCPeerConnection` and memory usage and resist passive fake-roster noise, but cannot guarantee availability if a malicious signaling server drops legitimate signals, floods >256 fake UUIDs continuously, or actively sends fake signaling frames. For high-availability deployments, operate a trusted WebSocket relay with rate limiting and origin checks.
- **Compromised client / XSS / malicious browser extensions:** Same-origin JavaScript has full access to page memory, `sessionStorage`, `localStorage`, URL fragments, WebRTC streams, and DOM state. `BroadcastChannel` encryption does not isolate against XSS executing inside the same origin.
- **Leaked invite links or shared passwords:** Anyone with the room password is an authorized peer. Storing credentials in the URL fragment (`#c=...`) prevents them from being sent in HTTP request paths, but fragments can still leak via browser history, chat logs, clipboard managers, or screen sharing.
- **Authorized malicious participants (PSK vs. `createIdentity()` vs. application-level ACL):** Meshpost is a flat peer-to-peer mesh without central accounts, roles, or revocation. Keep these three layers distinct:
  1. **Room `password` (shared PSK):** Proves membership in the room. Any peer who knows the password can join, receive broadcast application data and broadcast media streams (`room.send()`, `room.addStream()` without `{ to }`), send arbitrary valid messages/media, and claim any display name.
  2. **`createIdentity()` / `room.peerUserId(peerId)`:** Proves cryptographic ownership of a persistent `ECDSA P-256` keypair bound to the DTLS link. It gives reliable sender attribution, **not** room admission control by itself.
  3. **Application-level allowlists (`userId` ACL):** If an app checks `allowedUsers.has(room.peerUserId(peerId))`, it must also restrict **outgoing** data and media to explicitly targeted peers (`{ to: peerId }`) via `room.send()`, `createChannel()`, `createCodecChannel()`, `createRpc()`, `createBlobChannel()`, or `room.addStream(stream, { to })`. **Important limitation of `createPeerState()`:** `createPeerState()` automatically replicates and hydrates state to **every** connected room participant and has **no** per-recipient filtering; never store confidential subset-only data in `createPeerState()` (use an explicitly targeted channel, `createRpc()`, or a separate room with its own secret). Tune `maxPeers` / `maxReceiveBytes` / codec validation whenever room peers are not fully trusted.
- **Network metadata & traffic analysis (`privateTopic` limits):** WebRTC ICE reveals IP addresses (local/reflexive or TURN relay) to connected peers, and signaling/STUN/TURN servers and ISPs observe IP addresses, timestamps, packet sizes, and active peer counts. Even with `privateTopic: true`, a relay still observes that a group of clients communicates on an opaque derived topic ID; furthermore, when `publicSignaling()` or `combineSignaling()` runs multiple transports in parallel, the same session `room.id` (UUID) is used across transports, so an observer who controls or correlates multiple relays (or observes timing, packet sizes, and client IPs) can correlate sessions across transports despite independent HKDF topic IDs.
- **Custom / headless `RTCPeerConnection` implementations (critical RFC 8122 requirement):** DTLS fingerprint pinning in `PeerLink` and `PeerIdentity` relies on the underlying WebRTC stack enforcing RFC 8122 — i.e. verifying that the peer's DTLS handshake certificate matches the `a=fingerprint:` negotiated in SDP in both DTLS client and server roles. Keep the verified properties and environments distinct:
  - **Officially supported protected configurations (verified properties per environment):**
    - **Modern browsers (Chromium, Firefox, Playwright WebKit in CI):**
      - _WebRTC RFC 8122 enforcement:_ provided by the native browser WebRTC engine (Chromium / Firefox / WebKit; note that Linux CI executes **Playwright WebKit**, not standalone macOS/iOS **Safari**).
      - _What our browser CI MitM test verifies:_ `tests/security-e2e.spec.mjs` (run in Chromium, Firefox, and Playwright WebKit) establishes two real DTLS legs with 4 distinct certificates and relays live `auth-init` / `auth-proof` frames, verifying **Meshpost's `PeerLink` DTLS-fingerprint HMAC binding** (`auth-failed`, zero media/data leakage, and mathematical confirmation that the proof validates for the attacker leg and fails for the direct peer pair). It tests Meshpost's fingerprint binding rather than re-testing the browser's own RFC 8122 certificate verifier across tampered SDP roles.
    - **Headless Node.js 22 with pinned `werift@0.29.3` (`npm install --save-exact werift@0.29.3`):**
      - _What our headless CI suite verifies:_ `node scripts/test-werift.mjs --with-browser --require-rfc8122` runs the **2-control × 4-negative RFC 8122 certificate-verification matrix** across verified `server`/`client` and `client`/`server` DTLS roles (requiring exact structured `errorDetail === 'fingerprint-failure'` on the expected verifying peer — generic errors or missing events are classified `INCONCLUSIVE` and fail CI), **plus** active MitM splicing in both `spoof-both` (verifying `werift`'s RFC 8122 rejection after ICE connection with explicit `fingerprint-failure` on both honest peers) and `honest-fp` (verifying `PeerLink` DTLS-fingerprint binding), **plus** official `examples/headless-bot.mjs` E2E (including two-bot finite exchange and Chromium interop).
      - Bun and Deno are potentially compatible when supplied with an RFC 8122-verified WebRTC stack, but are **not** tested in CI.
    - **`@roamhq/wrtc@0.10.0` (native libwebrtc):** Also failed DTLS in all four tampered-fingerprint cases during benchmarking, but crashed with SIGSEGV (exit 139) during process teardown on macOS/Node 22; not used in official examples.
  - **Confirmed defective vs. other unverified `werift` versions:**
    - **Confirmed RFC 8122 defect (`werift@0.22.2`):** Experimental testing proved that `werift@0.22.2` does **not** verify remote DTLS certificates against SDP `a=fingerprint:` (`dtls.js` checks only that `a=fingerprint:` is non-empty and leaves `certificateRequest` commented out). In a live active-MitM test over plaintext/compromised signaling where the attacker can rewrite SDP/ICE, an attacker without the room secret spliced both DTLS legs between two `werift@0.22.2` peers while preserving SDP fingerprints, passed `PeerLink` mutual auth, and decrypted application messages in plaintext. In a mixed `Chrome <-> werift@0.22.2` active-MitM test, Chrome's RFC 8122 enforcement forced an SDP fingerprint mismatch on the browser leg so `PeerLink` HMAC verification still failed (`auth-failed`, zero data leaked); note also that Meshpost's default E2E-encrypted built-in signaling blocks unauthenticated SDP modification in transit by an untrusted relay. Nonetheless, `werift@0.22.2` violates the core RFC 8122 precondition and is **unsupported for protected rooms and DTLS-bound `PeerIdentity`**.
    - **Other unverified `werift` versions (older releases, prereleases such as `0.29.3-alpha.1`, and newer releases `0.29.4+`):** Excluded from support for protected rooms and DTLS-bound `PeerIdentity` unless individually verified with `WERIFT_VERSION=<ver> node scripts/test-werift.mjs --require-rfc8122`. In `examples/headless-bot.mjs`, non-`0.29.3` versions are refused in protected mode and have `PeerIdentity` disabled in `--open` mode.
  - **Verification rule for third-party stacks:** Functional interoperability and verified RFC 8122 enforcement are distinct properties. Before injecting any other `RTCPeerConnection` into a protected room, verify two positive DTLS role controls + explicit ICE connectivity + exact structured `fingerprint-failure` on the expected verifying peer for both tampered offer and tampered answer across both DTLS roles (e.g. `node scripts/test-werift.mjs --require-rfc8122`, which distinguishes `PASS`, `FAIL`, and `INCONCLUSIVE`).
- **Open rooms (without `password`):** Intentionally provide no room access control or signaling confidentiality. Anyone knowing `(appId, room)` can join, and an active signaling MitM can intercept links unless verified out-of-band via `PeerIdentity`.

---

## Browser Storage & Secret Lifecycle

| Storage / Scope                              | Key / Purpose                                                                                                     | Written By                           | Sensitivity & Lifetime                                                                                                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In-memory `RoomCrypto`                       | Derived non-extractable HKDF / AES-256-GCM / HMAC-SHA256 keys                                                     | `joinRoom()`                         | Scoped to one `Room` instance (no global cache); cleared on `room.leave()`.                                                                                                                                               |
| `sessionStorage` (protected room)            | `meshpost/2/reclaim/p:<hkdfScopeId>` (`{ id, secret, ts }`)                                                       | `joinRoom()` on `pagehide` only      | One-time 128-bit `F5` reload reclaim preimage isolated per `(appId, room, password)` via HKDF `meshpost/2/reclaim-scope` (never contains raw password); 60 s TTL; deleted on read or `room.leave()`; never sent pre-auth. |
| `sessionStorage` (open room)                 | `meshpost/2/reclaim/open:<appId>:<room>` (`{ id, secret, ts }`)                                                   | `joinRoom()` on `pagehide` only      | One-time 128-bit `F5` reload reclaim preimage for open rooms; strictly isolated from protected rooms and `v0.7` keys; 60 s TTL; deleted on read or `room.leave()`.                                                        |
| `localStorage` (optional)                    | App-chosen `key`                                                                                                  | `createIdentityStore({ key })`       | Extractable `ECDSA P-256` JWK for persistent `userId`. Apps requiring non-extractable keys should use `createIdentity({ extractable: false })` in memory or IndexedDB.                                                    |
| Playground `sessionStorage` / `localStorage` | `meshpost-session` (`sessionStorage`), `meshpost-name` / `meshpost-mic-device` / `meshpost-turn` (`localStorage`) | `examples/playground/` only          | Playground demo stores active room config (including password) in tab-scoped `sessionStorage` for `F5` rejoin, and display name/mic/optional remembered TURN/identity in `localStorage`. Not written by the core library. |
| `BroadcastChannel`                           | `meshpost/2/tabs/p/<privateId>` (or `meshpost/1/<hash>` when `privateTopic: false` / open)                        | `tabSignaling()` / `withLocalTabs()` | Scoped by the browser to the exact Web Origin (`scheme + host + port`); encrypted with `AES-256-GCM` when `password` is set.                                                                                              |

---

## Upgrading from `v0.7.x` to `v0.8.0`

- **Wire protocol:** Password-protected rooms in `v0.8.0` use `meshpost/2` key derivation, mandatory `PeerLink` `auth-init`/`auth-proof`, encrypted `tabSignaling`, and async `manualSignaling` v2. Upgrade all room participants together.
- **Removed options (now throw `TypeError`):**
  - `wsSignaling(url, { encrypt })` and `optionalWsSignaling(url, { encrypt })`
  - `publicSignaling({ wsEncrypt })`
  - `mqttSignaling({ password })` and `nostrSignaling({ password })` — pass `password` exclusively via `joinRoom(name, { password, signaling })`.
- **Changed defaults:** `privateTopic` now defaults to `true` when `password` is set (and `false` for open rooms). Pass `privateTopic: false` explicitly if you rely on `'decrypt-failed'` diagnostics on wrong password.
- **Async `manualSignaling`:** `manual.contact()` and `manual.accept(text)` now return `Promise<string>` and `Promise<void>`.
