# Meshpost

[![CI](https://github.com/dimchansky/meshpost/actions/workflows/ci.yml/badge.svg)](https://github.com/dimchansky/meshpost/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40dimchansky%2Fmeshpost)](https://www.npmjs.com/package/@dimchansky/meshpost)

**Live demo:** [dimchansky.github.io/meshpost](https://dimchansky.github.io/meshpost/) — open on two devices or browser tabs to test direct peer-to-peer chat, canvas, file sharing, voice, and camera video.

Meshpost connects peers directly over WebRTC to exchange binary packets, typed messages, RPC calls, per-peer state, large files, and voice/media with **no central backend for app traffic**.

- **Direct peer-to-peer:** Modern browsers (and headless Node.js 22+ peers via injected `RTCPeerConnection`) connect directly with no host election or central data relay.
- **Batteries included:** Reliable and unreliable data channels, typed codecs (`createCodecChannel`), request-response RPC (`createRpc`), replicated per-peer state (`createPeerState`), chunked transfers (`createBlobChannel`), headless P2P voice (`createVoice`), headless camera video with per-link quality (`createCamera`), and DTLS-bound `ECDSA P-256` identity (`createIdentity`).
- **Flexible E2E-encrypted discovery & mutual peer auth:** Out-of-the-box `publicSignaling()` (public MQTT + port-443 Nostr + local tabs + optional fast-path WebSocket relays), plus standalone WebSocket, `BroadcastChannel`, and offline copy-paste adapters. When `password` is set, every built-in adapter encrypts signaling end-to-end with `AES-256-GCM` (`privateTopic: true` by default) and `PeerLink` enforces mandatory DTLS-bound mutual challenge-response authentication before any data or media flows. Connected peers keep talking even if signaling goes offline.
- **Zero runtime dependencies:** Pure TypeScript ES modules (`"sideEffects": false`) with granular `@dimchansky/meshpost/*` subpath exports (`importmap`-ready).

## Install

```sh
npm install @dimchansky/meshpost
```

Using zero-build browsers (`<script type="importmap">`) or headless Node.js / Bun / Deno? See [Signaling & Production](https://github.com/dimchansky/meshpost/blob/main/docs/signaling-and-production.md#7-bundler-free-browsers--headless-runtimes), [minimal-chat.html](https://github.com/dimchansky/meshpost/blob/main/examples/minimal-chat.html), and [headless-bot.mjs](https://github.com/dimchansky/meshpost/blob/main/examples/headless-bot.mjs).

## Quick start

```ts
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { publicSignaling } from '@dimchansky/meshpost/public'
import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'

// Generate a random 128-bit room secret once and share it out-of-band (or via a URL #hash)
const secret = generateRoomSecret()

const room = joinRoom('team-standup', {
  password: secret,
  signaling: publicSignaling()
})

const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })

room.onPeerJoin((peerId) => console.log('Joined:', peerId))
room.onPeerLeave((peerId) => console.log('Left:', peerId))
chat.onMessage((from, text) => console.log(from, text))

// Broadcast to all connected peers, or pass { to: peerId } for a direct message
chat.send('Hello mesh!')
```

- `publicSignaling()` discovers peers across tabs (instant `BroadcastChannel`) and across devices over public MQTT + port-443 Nostr relays.
- Setting `password` encrypts signaling end-to-end with `AES-256-GCM` (`privateTopic: true` by default) **and** requires mandatory mutual DTLS-bound authentication inside WebRTC (`PeerLink`) before any data, state, reclaim token, or media track is sent.
- Call `room.leave()` on explicit exit; tab closes and `F5` reload ghost-session reclaim are handled automatically.

## Batteries included

Every module is tree-shakeable via its own `@dimchansky/meshpost/*` subpath (or imported from `@dimchansky/meshpost`):

| Capability              | Entry point                                                                                              | Highlights                                                                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rooms & binary packets  | `@dimchansky/meshpost/room`                                                                              | `joinRoom()`, `generateRoomSecret()`, `'unreliable'` / `'reliable'` delivery, `onDrain` backpressure, `getStats()`, `addStream()` / `replaceStreamTrack()`                                                 |
| Named & typed channels  | `@dimchansky/meshpost/channel`                                                                           | `createChannel()`, `createCodecChannel()`, `textCodec`, `jsonCodec(guard)`, `binaryCodec`, `O(1)` routing                                                                                                  |
| Replicated peer state   | `@dimchansky/meshpost/state`                                                                             | `createPeerState()` with RFC 1982 `u32` ordering, auto-hydration on join, `onDrain` coalescing, `reason: 'set' \| 'clear' \| 'leave'`                                                                      |
| Request-response RPC    | `@dimchansky/meshpost/rpc`                                                                               | `createRpc()`, `RpcError`, timeouts, `AbortSignal`, disconnect cancellation, peer-scoped anti-spoofing                                                                                                     |
| Large files & blobs     | `@dimchansky/meshpost/blob`                                                                              | `createBlobChannel()` for payloads >16 KiB with per-peer `onDrain` pacing, progress, and bounded receive RAM                                                                                               |
| Voice chat & mic picker | `@dimchansky/meshpost/voice`                                                                             | `createVoice()`, soft-mute vs stop, speaking detection, autoplay unlock, `listAudioInputs()`, `onAudioInputsChange({ immediate })`, `switchDevice()`, per-peer mixer                                       |
| Camera video            | `@dimchansky/meshpost/camera`                                                                            | `createCamera()`, quality presets, `switchDevice()`, `flip()`, remote camera list, per-link quality from peer views (`viewPeer()`, `observeVideoView()`), `attachVideo()`                                  |
| Verifiable identity     | `@dimchansky/meshpost/identity`                                                                          | `createIdentity()`, `createIdentityStore()` (`load`, `rotate`, `current`), DTLS-bound `room.peerUserId(peerId)`                                                                                            |
| TURN credentials        | `@dimchansky/meshpost/turn`                                                                              | `fetchTurnCredentials()` for short-lived TURN servers behind symmetric NATs                                                                                                                                |
| Signaling & composition | `@dimchansky/meshpost/public` (+ `/ws`, `/mqtt`, `/nostr`, `/tabs`, `/manual`, `/combine`, `/signaling`) | `publicSignaling()`, `wsSignaling()`, `optionalWsSignaling()`, `mqttSignaling()`, `nostrSignaling()`, `tabSignaling()`, `manualSignaling()`, `combineSignaling()`, `withLocalTabs()`, `observeSignaling()` |

## Signaling at a glance

| Adapter                                   | Best for                          | Notes                                                                                                                                   |
| ----------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `publicSignaling(opts?)`                  | Default internet & multi-tab apps | Combines MQTT + port-443 Nostr + `withLocalTabs`, optional fast-path `wsUrls`, and `onTransportChange`                                  |
| `wsSignaling(url, opts?)`                 | Your own fast WebSocket relay     | Full Trickle ICE, instant roster, E2E-encrypted with `password` (`privateTopic: true` by default)                                       |
| `mqttSignaling(opts?)`                    | Zero-backend public/custom MQTT   | Parallel multi-broker redundancy over WebSocket; works even from `file://` (open rooms)                                                 |
| `nostrSignaling(opts?)`                   | Firewall-friendly port-443 relays | Ephemeral NIP-01 `kind: 25050` events over `wss://:443` (never stored by relays)                                                        |
| `tabSignaling(opts?)` / `withLocalTabs()` | Same-browser tabs                 | Zero-network `BroadcastChannel` discovery (`AES-256-GCM` encrypted with `password`; `withLocalTabs` preserves network `signalingState`) |
| `manualSignaling(onOut)`                  | Air-gapped / offline setups       | Async copy-paste JSON contact cards & replies (`AES-256-GCM` `v: 2` with `password`), zero network requests                             |

When `password` is set via `joinRoom(name, { password })`, Meshpost derives per-purpose keys once per room via `PBKDF2-HMAC-SHA256` (`100,000` iterations) + `HKDF-SHA256`: `PeerLink` runs mandatory mutual `HMAC-SHA256` challenge-response authentication bound to both peers' DTLS fingerprints and fresh 128-bit nonces before sending `hello`, application data, or media tracks (disabling 0-RTT media), and all five built-in signaling adapters (`ws`, `mqtt`, `nostr`, `tabs`, `manual`) encrypt envelopes with `AES-256-GCM` + replay protection. `privateTopic` defaults to `true` when `password` is set to hide the publicly computable `(appId, room)` topic/tag on shared relays (making casual room discovery harder, though not preventing IP, timing, or metadata correlation; see [SECURITY.md](https://github.com/dimchansky/meshpost/blob/main/SECURITY.md)). Pass `privateTopic: false` explicitly if you want `'decrypt-failed'` wrong-password diagnostics.

## Documentation

- [Guide](https://github.com/dimchansky/meshpost/blob/main/docs/guide.md) — progressive walkthrough from 15-line chat to custom binary codecs, backpressure, state, RPC, blobs, identity, and teardown
- [Voice & Media](https://github.com/dimchansky/meshpost/blob/main/docs/voice-and-media.md) — `createVoice()`, mic switching, autoplay unlock, per-peer mixer, `createCamera()` with per-link quality from peer views, and custom screen `MediaStream`s
- [Signaling & Production](https://github.com/dimchansky/meshpost/blob/main/docs/signaling-and-production.md) — `publicSignaling()`, `observeSignaling()`, TURN, Cloudflare Workers, custom SSE adapter, `importmap`, headless Node/Bun/Deno, and production recipes
- [API Reference](https://github.com/dimchansky/meshpost/blob/main/docs/api.md) — complete exports, signatures, and option defaults across all 18 subpaths
- [Behavior & Security Spec](https://github.com/dimchansky/meshpost/blob/main/docs/behavior.md) — wire protocol, invariants, limits, and security specification
- [Security Policy](https://github.com/dimchansky/meshpost/blob/main/SECURITY.md) — threat model, preconditions, guarantees, residual risks, storage inventory, and `v0.7` → `v0.8` upgrade notes
- [Changelog](https://github.com/dimchansky/meshpost/blob/main/CHANGELOG.md) — `v0.8.0` security summary, breaking changes, and headless compatibility notes

## Examples & edge templates

- [examples/minimal-chat.html](https://github.com/dimchansky/meshpost/blob/main/examples/minimal-chat.html) — zero-build single-file P2P chat using `<script type="importmap">`
- [examples/headless-bot.mjs](https://github.com/dimchansky/meshpost/blob/main/examples/headless-bot.mjs) — Headless Node.js 22+ peer with pinned `werift@0.29.3`, Verified ID, chat echo, and RPC `ping`
- [examples/playground/](https://github.com/dimchansky/meshpost/blob/main/examples/playground/README.md) — full interactive playground (start with [src/lib/mesh.ts](https://github.com/dimchansky/meshpost/blob/main/examples/playground/src/lib/mesh.ts))
- [examples/ws-worker/](https://github.com/dimchansky/meshpost/blob/main/examples/ws-worker/README.md) — ready-to-deploy Cloudflare Worker + Durable Object (WebSocket Hibernation) signaling relay
- [examples/turn-worker/](https://github.com/dimchansky/meshpost/blob/main/examples/turn-worker/README.md) — ready-to-deploy Cloudflare Worker short-lived TURN credential broker

## Local playground & tests

```sh
npm ci
npm run demo:tabs   # Local dev server (playground at / and minimal chat at /minimal-chat.html)
npm run demo        # Build standalone dist/playground.html (works via file://)
npm test            # Run Playwright E2E suite (real browser WebRTC)
```

To use an already-installed Google Chrome instead of downloading Chromium, run `MESHPOST_CHROME_CHANNEL=chrome npm test`.

## Runtime support

- **Experimentally verified protected configurations (CI):** Modern browser engines tested in Linux CI (**Chromium**, **Firefox**, and **Playwright WebKit**; standalone macOS/iOS **Safari** shares WebKit's WebRTC engine but is not run separately in Linux CI) with WebRTC `RTCDataChannel`, `WebSocket`, and `BroadcastChannel`, plus headless **Node.js 22** with pinned **`werift@0.29.3`** (`npm install --save-exact werift@0.29.3`, verified in CI via `scripts/test-werift.mjs --with-browser --require-rfc8122`; werift advertises a `64 KiB` SCTP message limit, so a link with a werift peer caps in-band media renegotiation at that size instead of `256 KiB`). Other ES-module runtimes such as Bun and Deno are potentially compatible when supplied with an RFC 8122-verified `RTCPeerConnection` (not tested in CI).
- **Web Crypto & RFC 8122 requirements:**
  - `createIdentity()` and password-protected rooms (`joinRoom(name, { password })`) require Web Crypto (`crypto.subtle`, available in secure contexts: `https://`, `http://localhost`, `http://127.0.0.1`, or Node.js; `file://` availability is browser-dependent).
  - Password-protected rooms (`PeerLink` mutual authentication) and DTLS-bound `PeerIdentity` verification additionally require an underlying WebRTC stack that enforces RFC 8122 DTLS certificate fingerprint verification in both DTLS roles (native browser engines and CI-verified `werift@0.29.3`; `werift@0.22.2` has a confirmed RFC 8122 defect, and other `werift` versions are excluded from support without individual verification — see [SECURITY.md](https://github.com/dimchansky/meshpost/blob/main/SECURITY.md)).
  - Open rooms (without `password`) also work over plain HTTP or `file://`.

## License

MIT — see [LICENSE](https://github.com/dimchansky/meshpost/blob/main/LICENSE).
