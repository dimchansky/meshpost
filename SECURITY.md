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

Version `0.8.0` introduced mandatory peer-to-peer password authentication (`PeerLink` challenge-response), `meshpost/2` HKDF key separation, default `privateTopic: true` for password-protected rooms, and encrypted `tabSignaling` / `manualSignaling` v2. Users relying on password-protected rooms should upgrade to `0.8.0` or newer (wire-incompatible with `0.7.x` password rooms).

---

## Security Architecture (v0.8.0)

Meshpost is a peer-to-peer WebRTC library with no central authorization server or application data relay.

### Core Invariant for Password-Protected Rooms

When `joinRoom(name, { password })` is called with a non-empty `password`:

> No remote peer that has not cryptographically proven knowledge of the room password over the active WebRTC DTLS connection receives application packets, replicated state, RPC payloads, blobs, `F5` reclaim secrets, identity frames, or `MediaStream` (audio/video) tracks — regardless of which signaling adapter is used.

### Mechanisms

1. **Per-room `RoomCrypto` derivation (`meshpost/2`):**
   - A single `PBKDF2-HMAC-SHA256` pass (`100,000` iterations) with a canonical length-prefixed binary salt (`"meshpost/2/salt" || u32be(len) || appId || u32be(len) || room`) derives a non-extractable `HKDF-SHA256` master key once per `joinRoom()` call (no global password cache; references are cleared on `room.leave()`).
   - Independent domain-separated subkeys and 128-bit topic identifiers are derived via `HKDF-SHA256`:
     - `meshpost/2/peer-auth` (HMAC-SHA256 key for `PeerLink` mutual authentication)
     - `meshpost/2/{mqtt,nostr,ws,tabs}/aead` (`AES-256-GCM` signaling keys)
     - `meshpost/2/{mqtt,nostr,ws,tabs}/topic` (128-bit opaque `privateId` tokens)
     - `meshpost/2/manual/aead` (`AES-256-GCM` key for offline manual v2 envelopes)

2. **Mandatory `PeerLink` Mutual Challenge-Response Authentication:**
   - On every WebRTC connection in a password-protected room, once both data channels open, both peers execute an explicit two-phase handshake on ordered stream `1`:
     1. **`meshpost/2/auth-init`:** Each side sends a fresh 128-bit CSPRNG nonce (`crypto.getRandomValues(new Uint8Array(16))`).
     2. **`meshpost/2/auth-proof`:** Once both nonces are known, each side sends an `HMAC-SHA256` proof over a canonical length-prefixed binary transcript binding `"meshpost/2/peer-auth"`, `appId`, `room`, `proverId`, `verifierId`, `proverDtlsFp`, `verifierDtlsFp`, `proverNonce`, and `verifierNonce`, verified via native WebCrypto `subtle.verify('HMAC', ...)`.
   - `meshpost/1/hello:` (carrying `reclaim`, `id`, and stream tags), `onPeerJoin`, and all application packets are withheld until mutual authentication succeeds.
   - **Zero pre-auth media:** 0-RTT initial `addTrack()` before offer creation is disabled in password-protected rooms. Local `MediaStream` tracks are attached and renegotiated in-band strictly after `authVerified && helloVerified`.
   - **DTLS fingerprint pinning:** Both local and remote `a=fingerprint:` values (single unique `sha-256`/`sha-384`/`sha-512` fingerprint per SDP, blocking RFC 8122 §5 multi-fingerprint injections) are pinned at initial setup and re-verified on every subsequent in-band `meshpost/1/rtc:` offer/answer renegotiation.
   - Legacy `v0.7` `hello` frames without auth, premature `rtc:` / binary frames, incoming tracks before auth, reflected nonces/MACs, and invalid proofs immediately tear down the link and emit `'auth-failed'`.

3. **Authenticated & Encrypted Built-in Signaling:**
   - All five built-in adapters — `wsSignaling`, `mqttSignaling`, `nostrSignaling`, `tabSignaling`, and `manualSignaling` — encrypt signaling envelopes end-to-end with `AES-256-GCM`, transport/room/recipient AAD, timestamp + `mid` replay protection (`±60 s` for live transports, `15 min` for `manualSignaling` v2), and strict anti-downgrade rejection of plaintext frames.
   - **`privateTopic: true` by default** whenever `password` is set: MQTT topics, Nostr `#t` tags, WS `?room=` keys, and `BroadcastChannel` names are derived from the per-transport HKDF `privateId` rather than a public hash of `(appId, room)`. Callers may explicitly opt out with `privateTopic: false` when they prefer immediate `'decrypt-failed'` wrong-password diagnostics over topic privacy.
   - **Fail-closed API surface:** Password-protected rooms require `crypto.subtle` (a secure context: `https://`, `http://localhost`, `http://127.0.0.1`, or Node.js/Bun/Deno). Insecure downgrade options (`encrypt: false` on `wsSignaling`, `wsEncrypt: false` on `publicSignaling`, and adapter-level `password` on `mqttSignaling`/`nostrSignaling`) are removed and rejected with `TypeError` at runtime.

4. **Signaling Resilience Against Fake-Roster Flooding:**
   - `Room` separates established (`ready <= maxPeers`) and unauthenticated (`pending <= min(maxPeers, 32)`) peer budgets, caps overflowed roster entries, and lets peers sending valid incoming signals (`offer`/`need`) preempt silent unauthenticated pending slots. An untrusted WebSocket relay cannot lock out legitimate peers merely by advertising bogus UUIDs.

---

## Threat Model

### Mitigated Threats (Password-Protected Rooms)

| Threat                                                                                     | Protection                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Untrusted / malicious signaling server** (public MQTT, public Nostr, untrusted WS relay) | Cannot read encrypted SDP/ICE payloads, forge signaling envelopes, impersonate a room participant, intercept DTLS via MitM (blocked by DTLS-fingerprint-bound `PeerLink` auth), receive pre-auth audio/video/data, or permanently exhaust `maxPeers` with passive fake-roster UUIDs. |
| **Untrusted TURN relay**                                                                   | Carries only end-to-end DTLS/SRTP ciphertext; cannot decrypt application data or media.                                                                                                                                                                                              |
| **Active network MitM on signaling or WebRTC**                                             | Blocked by DTLS-SRTP + mandatory DTLS-fingerprint-bound `PeerLink` HMAC-SHA256 proof (and optional DTLS-bound `ECDSA P-256` `PeerIdentity`).                                                                                                                                         |
| **Plaintext or buggy custom signaling adapter**                                            | `PeerLink` still enforces mutual cryptographic proof of the room password before admitting the peer or transmitting any application data or media.                                                                                                                                   |
| **Unintended `BroadcastChannel` cross-talk**                                               | `tabSignaling` encrypts and authenticates frames with a dedicated `tabs/aead` subkey, channel+recipient AAD, replay guard, and anti-downgrade rejection.                                                                                                                             |

### Out of Scope & Residual Risks

Meshpost does **not** protect against the following threats; applications should plan around them explicitly:

- **Compromised client / XSS / malicious browser extensions:** Same-origin JavaScript has full access to page memory, `sessionStorage`, `localStorage`, URL fragments, WebRTC streams, and DOM state. `BroadcastChannel` encryption does not isolate against XSS inside the same origin.
- **Weak human-chosen passwords (offline brute-force):** `PBKDF2-HMAC-SHA256` with `100,000` iterations is chosen for broad WebCrypto support and reasonable join latency in browsers (WebCrypto does not provide Argon2id or scrypt). An attacker who captures an encrypted signaling frame on a public relay (or initiates a single `PeerLink` auth exchange) can attempt offline dictionary/brute-force attacks against low-entropy passwords. **Recommendation:** use randomly generated secrets with at least **128 bits of entropy** (for example, 16 random bytes encoded as 22 base64url characters, as used by the Playground) or high-entropy passphrases (5+ random Diceware words).
- **Leaked invite links or shared passwords:** Anyone with the room password is an authorized peer. Storing credentials in the URL fragment (`#c=...`) prevents them from being sent in HTTP request paths, but fragments can still be exposed via browser history, chat logs, clipboard managers, or screen sharing.
- **Authorized malicious participants:** Meshpost is a flat peer-to-peer mesh without central accounts, roles, or revocation. Any peer who knows the room password can join, send arbitrary valid application messages/media, or claim any display name. Use `createIdentity()` + application-level `userId` allowlists where persistent sender attribution is required, and tune `maxPeers` / `maxReceiveBytes` / codec validation for untrusted participants.
- **Network metadata & traffic analysis:** WebRTC ICE reveals IP addresses (local/reflexive or TURN relay) to connected peers, and signaling/STUN/TURN servers and ISPs observe IP addresses, timestamps, packet sizes, and active peer counts. Even with `privateTopic: true`, a relay still observes that a group of clients communicates on an opaque derived topic ID.
- **Volumetric Denial of Service (DoS):** Resource caps (`maxPeers`, `pending` quotas, frame size caps, replay caches) bound memory amplification, but public relays or network adversaries can still disrupt connectivity or saturate bandwidth.
- **Open rooms (without `password`):** Intentionally provide no room access control or signaling confidentiality. Anyone knowing `(appId, room)` can join, and an active signaling MitM can intercept links unless verified out-of-band via `PeerIdentity`.

---

## Browser Storage & Secret Lifecycle

| Storage / Scope                              | Key / Purpose                                                                                                     | Written By                           | Sensitivity & Lifetime                                                                                                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In-memory `RoomCrypto`                       | Derived non-extractable HKDF / AES-256-GCM / HMAC-SHA256 keys                                                     | `joinRoom()`                         | Scoped to one `Room` instance (no global cache); cleared on `room.leave()`.                                                                                                                                               |
| `sessionStorage`                             | `meshpost/1/reclaim:<appId>:<room>` (`{ id, secret, ts }`)                                                        | `joinRoom()` on `pagehide` only      | One-time 128-bit `F5` reload reclaim preimage; 60 s TTL; deleted immediately on read or `room.leave()`. Never sent before `PeerLink` auth in password rooms.                                                              |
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
