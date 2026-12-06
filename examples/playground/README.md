# Meshpost Interactive Playground

The interactive playground showcases every feature of `@dimchansky/meshpost` in a real multi-peer web app: encrypted P2P chat & direct messages, large file sharing, collaborative 2D canvas with live cursors & ripples, WebRTC voice chat with mic device switching and per-peer mixer, RPC ping, cryptographic Verified IDs, signaling transport badges, and offline manual SDP exchange.

**Live demo:** [https://dimchansky.github.io/meshpost/](https://dimchansky.github.io/meshpost/)

## Running locally

### Option 1: Local dev server (recommended)

```sh
npm ci
npm run demo:tabs
```

Open the printed URL (for example `http://127.0.0.1:4173`) and click **Join room**. New rooms pre-fill a strong random password automatically.

- To join from another tab, click **Open another participant**.
- To join from **another browser** (Safari, Firefox) or another device, click **Copy invite link** and open that URL there (or enter the same room name and password).
- To test from another device on your LAN, run `HOST=0.0.0.0 npm run demo:tabs`.
- Stopping the server does **not** disconnect active peer-to-peer WebRTC links.
- The local server also serves the zero-build minimal chat example at `http://127.0.0.1:4173/minimal-chat.html`.

### Option 2: Standalone single HTML file (zero server)

```sh
npm run demo
```

Open `dist/playground.html` directly in two browsers (`file://`), enter the same room name and password, and click **Join room**.

- By default, `dist/playground.html` uses `publicSignaling()` (public MQTT + port-443 Nostr relays, plus `withLocalTabs` on HTTP/HTTPS, plus the optional hosted Cloudflare WS fast-path on `dimchansky.github.io`).
- For completely offline copy-paste exchange with zero network requests, open `dist/playground.html#mode=manual` (or click **Offline mode** on the join screen).
- When served statically on `localhost` or a LAN host without `/ws`, it falls back cleanly to `tabSignaling()` (same-browser tabs only).

## Architecture (where to read the code)

All `@dimchansky/meshpost` integration is intentionally kept clean and modular so you can study the library API without wading through DOM code:

| File                                                  | Responsibility                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [mesh.js](./mesh.js)                                  | **Start here.** Single textbook facade wiring `joinRoom()`, `createPeerState()` (`presence`, `cursor`), `createChannel()` (`ripple`, `draw`), `createCodecChannel()` (`chat`, `direct`), `createRpc()` (`ping`), `createBlobChannel()` (`draw-snap`, `file`), `createVoice()`, `room.onError()`, `room.getStats()`, and `room.leave()`. |
| [relay.js](./relay.js)                                | Signaling setup (`pickSignaling`, `autoSignaling`) using `publicSignaling({ onTransportChange })`, `optionalWsSignaling`, `withLocalTabs`, `manualSignaling`, and `observeSignaling`.                                                                                                                                                   |
| [voice.js](./voice.js)                                | Thin DOM binding for `createVoice()`: mic toggle/stop, persistent pre-join & live mic selector (`listAudioInputs`, `onAudioInputsChange({ immediate: true })`, `switchDevice`, `fallbackToDefaultOnNotFound`), per-peer volume/mute, autoplay unlock banner, and `KeyM` shortcut.                                                       |
| [codec.js](./codec.js)                                | Pure binary codecs (`cursorCodec`, canvas strokes, file envelopes) and payload type guards.                                                                                                                                                                                                                                             |
| [session.js](./session.js)                            | Compact `#c=` invite URLs, strict relay URL validation (`validateRelayUrl`), safe storage wrapper, and `sessionStorage` auto-rejoin.                                                                                                                                                                                                    |
| [app.js](./app.js)                                    | Thin top-level UI coordinator connecting the setup, peers, chat, voice, and canvas controllers to `mesh.js`.                                                                                                                                                                                                                            |
| [setup.js](./setup.js)                                | Join form, invite/session hydration, cryptographic identity preview/rotation (`createIdentityStore` + `identityStore.current`), and offline manual SDP copy-paste UI.                                                                                                                                                                   |
| [peers.js](./peers.js)                                | Peer pills, speaking indicators, live transport badge (`#transportBadge`), stats polling, RPC ping, peer details inspector, and inline rename.                                                                                                                                                                                          |
| [chat.js](./chat.js)                                  | Message list, P2P file upload / drag-and-drop / paste, transfer progress bar, ObjectURL cleanup, and image/media lightbox.                                                                                                                                                                                                              |
| [canvas.js](./canvas.js)                              | Collaborative 2D drawing canvas, undo/redo, custom brush/eraser, and remote cursor/ripple overlays.                                                                                                                                                                                                                                     |
| [index.html](./index.html) & [style.css](./style.css) | Minimal responsive markup and light/dark theme styling.                                                                                                                                                                                                                                                                                 |

## Related examples

- [../minimal-chat.html](../minimal-chat.html) — Zero-build single-file P2P chat (~45 lines of JS) using `<script type="importmap">`
- [../headless-bot.mjs](../headless-bot.mjs) — Headless Node.js 22+ peer with `werift`, Verified ID, chat echo, and RPC `ping`
- [../ws-worker/README.md](../ws-worker/README.md) — Cloudflare Worker + Durable Object WebSocket signaling relay
- [../turn-worker/README.md](../turn-worker/README.md) — Cloudflare Worker short-lived TURN credential broker
- [../../README.md](../../README.md) · [../../docs/guide.md](../../docs/guide.md) · [../../docs/voice-and-media.md](../../docs/voice-and-media.md) · [../../docs/signaling-and-production.md](../../docs/signaling-and-production.md) · [../../docs/api.md](../../docs/api.md) · [../../docs/behavior.md](../../docs/behavior.md)
