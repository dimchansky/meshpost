# Changelog

All notable security and API changes to `@dimchansky/meshpost` are documented here.

## [0.8.0] — Unreleased

### Security Architecture & Guarantees

- **Mandatory `PeerLink` mutual challenge-response authentication:** Every WebRTC link in a password-protected room (`joinRoom(name, { password })`) now completes a two-step `meshpost/2/auth-init` + `meshpost/2/auth-proof` (`HMAC-SHA256`) exchange over ordered stream `1`, bound to both peers' pinned DTLS certificate fingerprints and fresh 128-bit CSPRNG nonces, before `hello`, application packets, replicated state, RPC payloads, blobs, `F5` reclaim preimages, identity frames, or `MediaStream` tracks are sent.
- **Zero pre-auth media & atomic stream mutations:** 0-RTT initial `addTrack()` before offer creation is disabled in password-protected rooms; active streams are attached and renegotiated in-band strictly after `authVerified && helloVerified`. `addStream()` ignores 0-track `MediaStream`s without registering them for future joiners and rolls back partial failures (e.g. `InvalidAccessError` on a duplicate track or multi-peer broadcast) across all affected `RTCPeerConnection`s. `removeStream()` immediately detaches attached senders even before `ready` in open rooms when no other registration keeps that stream active for the peer. `replaceStreamTrack()` serializes replacements per stream, rejects stale `oldTrack` references, verifies actual active senders across all current peers (including publications added, removed, or re-added while in flight), rolls back all live senders holding `newTrack` on failure, and halts unintended `newTrack` transmission via `pc.removeTrack()` (closing the affected `PeerLink` if `removeTrack()` also fails on a live connection) with an `AggregateError` (note: frames already transmitted during an in-flight `replaceTrack()` cannot be recalled retroactively). `createVoice()` synchronizes `setMuted()` immediately across both the active local microphone track and any in-flight replacement microphone track during `switchDevice()`.
- **Single-pass `RoomCrypto` derivation (`meshpost/2`):** A single `PBKDF2-HMAC-SHA256` pass (`100,000` iterations, canonical length-prefixed salt) derives a non-extractable `HKDF-SHA256` master key once per `joinRoom()` call (no global password cache; cleared on `room.leave()`), expanding into domain-separated keys for `peer-auth`, `mqtt`, `nostr`, `ws`, `tabs`, `manual`, and `reclaim-scope`.
- **All five built-in signaling adapters encrypted:** Added `AES-256-GCM` encryption, transport/room/recipient AAD, bounded `ReplayGuard` (`2,048` entries + `256`-sender eviction watermark), and anti-downgrade plaintext rejection to `tabSignaling` and `manualSignaling` v2 (`15 min` freshness window), matching `wsSignaling`, `mqttSignaling`, and `nostrSignaling`.
- **Default `privateTopic: true` for password-protected rooms:** Derived opaque HKDF topic/tag/room keys are now enabled by default whenever `password` is set (opt out with `privateTopic: false` for `'decrypt-failed'` wrong-password diagnostics).
- **Cryptographically isolated `F5` session reclaim keys:** `sessionStorage` reclaim entries are isolated per `(appId, room, password)` via HKDF `meshpost/2/reclaim-scope` (`meshpost/2/reclaim/p:<scopeId>`) vs. open rooms (`meshpost/2/reclaim/open:<appId>:<room>`), and never transmitted pre-auth.
- **Bounded `Room` & `manualSignaling` resource quotas:** Separated `ready` (`maxPeers`) and `pending` (`min(maxPeers, 32)`) budgets with silent-pending preemption, overflow caps (`256` / `512`), and bounded `manualSignaling` encrypt (`128`), `accept()` (`64`), and known-contact (`256`) caps.
- **Headless WebRTC (`ArrayBufferView` & RFC 8122 requirement):** `PeerLink` now handles `ArrayBufferView` (`Buffer` / `Uint8Array`) binary DataChannel frames safely both pre-auth (rejected) and post-auth (delivered). **Important:** Protected rooms and DTLS-bound `PeerIdentity` verification require an RFC 8122-compliant WebRTC stack that verifies remote DTLS certificates against SDP `a=fingerprint:` in both DTLS roles. Browser engines in Linux CI (Chromium, Firefox, Playwright WebKit) and Node.js 22 with pinned **`werift@0.29.3`** (`npm install --save-exact werift@0.29.3`) are experimentally verified in CI; `werift@0.22.2` has a confirmed RFC 8122 defect, and other `werift` versions are excluded from support without individual verification (see [SECURITY.md](./SECURITY.md)).

### Added

- `generateRoomSecret(): string` exported from `@dimchansky/meshpost` and `@dimchansky/meshpost/room` (generates a 128-bit / 22-char base64url random room secret).
- Comprehensive [SECURITY.md](./SECURITY.md) threat model, preconditions, residual risks, and browser storage inventory.
- Hardened examples & verification tooling: `#hash`-only `examples/minimal-chat.html` with separated protected/open join actions, fail-closed `examples/headless-bot.mjs` CLI (exact `werift@0.29.3` in protected mode, automatic `PeerIdentity` disable for unverified `werift` in `--open` mode, finite bot-to-bot greeting exchange, `--password-stdin`, `--password-file`, `--generate-secret`, `--open`, zero secret/path echo on error), Playground 15-minute manual card `#refreshContact` + auto-refresh, reproducible `scripts/test-werift.mjs` (strict `PASS`/`FAIL`/`INCONCLUSIVE` RFC 8122 probe requiring exact `errorDetail === 'fingerprint-failure'`, observable active MitM splicing tests, and official `headless-bot.mjs` + two-bot E2E in CI), and live `coturn` TURN relay E2E test (`tests/turn-e2e.mjs`) in CI.

### Breaking Changes (Upgrading from `v0.7.x`)

- **Wire-incompatible password-protected rooms:** `v0.8.0` uses `meshpost/2` key derivation, mandatory `PeerLink` auth, encrypted `tabSignaling`, and async `manualSignaling` v2. Upgrade all room participants together.
- **Removed insecure/redundant options (now throw `TypeError`):**
  - `wsSignaling(url, { encrypt })` and `optionalWsSignaling(url, { encrypt })`
  - `publicSignaling({ wsEncrypt })`
  - `mqttSignaling({ password })` and `nostrSignaling({ password })` — pass `password` exclusively via `joinRoom(name, { password, signaling })`.
- **Changed default:** `privateTopic` now defaults to `true` when `password` is set (`false` in open rooms).
- **Async `manualSignaling` API:** `manual.contact()` and `manual.accept(text)` now return `Promise<string>` and `Promise<void>`.
- **Fail-closed `crypto.subtle` requirement:** Password-protected rooms throw `Error` when `crypto.subtle` is unavailable, across all signaling adapters including custom adapters.
