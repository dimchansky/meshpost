# Meshpost Interactive Playground

The interactive playground showcases every feature of `@dimchansky/meshpost` in a real multi-peer web app: encrypted P2P chat & direct messages, large file sharing, collaborative 2D canvas with live cursors & ripples, WebRTC voice chat with mic device switching and per-peer mixer, RPC ping, cryptographic Verified IDs, signaling transport badges, and offline manual SDP exchange.

**Live demo:** [https://dimchansky.github.io/meshpost/](https://dimchansky.github.io/meshpost/)

## Running locally

### Option 1: Local dev server (recommended)

```sh
npm ci
npm run demo:tabs
```

Open the printed URL (for example `http://127.0.0.1:4173`) and click **Join room**. New rooms pre-fill a random 128-bit password (`privateTopic: true` by default).

- To join from another tab, click **New tab**.
- To join from **another browser** (Safari, Firefox) or another device, click **Copy invite link** and open that URL there (or enter the same room name and password).
- To test from another device on your LAN, run `HOST=0.0.0.0 npm run demo:tabs`.
- Stopping the server does **not** disconnect active peer-to-peer WebRTC links.
- The local server also serves the zero-build minimal chat example at `http://127.0.0.1:4173/minimal-chat.html`.

### Option 2: Standalone single HTML file (zero server)

```sh
npm run demo
```

Open `dist/playground.html` directly in two browsers (`file://`). Web Crypto `crypto.subtle` availability on `file://` is browser-dependent and cannot be relied on across browsers, so use `https://` or `http://localhost` for password-protected rooms and `createIdentity()`. Where `crypto.subtle` is available, each new tab pre-fills its own random 128-bit password — so to connect two peers in a protected room, share the invite link (**Copy invite link**) or enter **both** the same room name **and** the same password; for an open room (no shared-secret authentication), enter the same room name with an empty password on both sides.

- By default, `dist/playground.html` uses `publicSignaling()` (public MQTT + port-443 Nostr relays, plus `withLocalTabs` on HTTP/HTTPS, plus the optional hosted Cloudflare WS fast-path on `dimchansky.github.io`).
- For completely offline copy-paste exchange with zero network requests, open `dist/playground.html#mode=manual` (or click **Offline mode** on the join screen).
- When served statically on `localhost` or a LAN host without `/ws`, it falls back cleanly to `tabSignaling()` (same-browser tabs only).

## Architecture (where to read the code)

All `@dimchansky/meshpost` integration is intentionally kept clean and modular so you can study the library API without wading through DOM code:

| File                                                  | Responsibility                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [mesh.js](./mesh.js)                                  | **Start here.** Single textbook facade wiring `joinRoom()`, `createPeerState()` (`presence`, `cursor`), `createCodecChannel()` (`ripple`, `draw` with `Channel.maxPayloadBytes`, `chat`, `direct`), `createRpc()` (`ping`), `createBlobChannel()` (`draw-snap`, `file`), `createVoice()` (`fallbackToDefaultOnNotFound`), and `room.leave()`.                            |
| [relay.js](./relay.js)                                | Signaling setup (`pickSignaling`) using `publicSignaling({ onTransportChange })`, `optionalWsSignaling`, `withLocalTabs({ onTabsState })`, `manualSignaling`, and `observeSignaling`.                                                                                                                                                                                    |
| [voice.js](./voice.js)                                | Thin DOM binding for `createVoice()`: mic toggle/stop, persistent pre-join & live mic selector (`listAudioInputs`, `onAudioInputsChange({ immediate: true })`, `switchDevice`), hardware disconnect notices (`micStopReason`), autoplay unlock banner, and `KeyM` shortcut.                                                                                              |
| [codec.js](./codec.js)                                | Pure binary codecs (`cursorCodec`, `drawCodec`, bounded stroke snapshots, file envelopes) and payload type guards.                                                                                                                                                                                                                                                       |
| [canvas-model.js](./canvas-model.js)                  | Pure zero-DOM collaborative stroke engine: Lamport z-ordering, per-peer & global eviction caps, local undo/redo, snapshot-vs-live merge, and incremental render planning.                                                                                                                                                                                                |
| [session.js](./session.js)                            | Canonical `normalizeRoomConfig()`, compact `#c=` invite URLs, strict relay URL validation (`validateRelayUrl`), safe storage wrapper, and `sessionStorage` auto-rejoin.                                                                                                                                                                                                  |
| [app.js](./app.js)                                    | Thin top-level UI coordinator connecting `.session-bar` (status, badges, live `#transportBadge`, **Mesh Inspector** toggle, `?` shortcuts popover) and the setup, peers, chat, voice, and canvas controllers to `mesh.js`.                                                                                                                                               |
| [setup.js](./setup.js)                                | Join form (`readJoinRequest`, in-place mode toggle, focused `#c=` invite guest card), invite/session hydration, `Leave room` safety confirmation, cryptographic identity preview/rotation (`createIdentityStore` + `identityStore.current`), and collapsible offline manual SDP copy-paste UI with explicit `Refresh` (`#refreshContact`) for 15-minute protected cards. |
| [peers.js](./peers.js)                                | Peer pills with disclosure carets & SVG audio indicators, `summarizeTransports()`, stats polling, RPC ping, structured metric chips, per-peer audio mixer & details inspector, and inline rename.                                                                                                                                                                        |
| [chat.js](./chat.js)                                  | Chronological message list, empty state, offline-safe DM targeting with 1-click recovery, P2P file upload / drag-and-drop / paste, multi-transfer progress bar, 32 MiB ObjectURL budget, and image lightbox.                                                                                                                                                             |
| [canvas.js](./canvas.js)                              | Canvas 2D renderer, compact studio toolbar (anchored color palette popover & `⋯` export/clear menu), undoable `Clear mine`, explicit `Clear all` confirmation, brush ring, rate-limited ripples, 120Hz-safe cursor throttle, and HiDPI PNG export over `canvas-model.js`.                                                                                                |
| [icons.js](./icons.js)                                | Minimal 12–18px `stroke="currentColor"` inline SVG icon helpers shared across peer pills and toolbars.                                                                                                                                                                                                                                                                   |
| [index.html](./index.html) & [style.css](./style.css) | Accessible responsive markup, WCAG AA light/dark theme tokens, and 44px mobile touch targets.                                                                                                                                                                                                                                                                            |

## Related examples

- [../minimal-chat.html](../minimal-chat.html) — Zero-build single-file P2P chat (~45 lines of JS) using `<script type="importmap">`
- [../headless-bot.mjs](../headless-bot.mjs) — Headless Node.js 22+ peer with `werift`, Verified ID, chat echo, and RPC `ping`
- [../ws-worker/README.md](../ws-worker/README.md) — Cloudflare Worker + Durable Object WebSocket signaling relay
- [../turn-worker/README.md](../turn-worker/README.md) — Cloudflare Worker short-lived TURN credential broker
- [../../README.md](../../README.md) · [../../SECURITY.md](../../SECURITY.md) · [../../docs/guide.md](../../docs/guide.md) · [../../docs/voice-and-media.md](../../docs/voice-and-media.md) · [../../docs/signaling-and-production.md](../../docs/signaling-and-production.md) · [../../docs/api.md](../../docs/api.md) · [../../docs/behavior.md](../../docs/behavior.md)
