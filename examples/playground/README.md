# Meshpost Playground

A real multi-peer call app built on `@dimchansky/meshpost`. Everyone in a room shares an infinite canvas, with a call dock, participant tiles and a chat that folds away. It covers:

- encrypted P2P chat, private messages and file sharing, with clickable links (made only for hosts that are exactly what they look like);
- chat history for newcomers: each person present sends their own room-wide messages and files (never private ones);
- deleting your messages, one or all, for everyone who got them (and from the history newcomers get);
- collaborative drawing with live cursors, synced undo/redo, and an eraser that rubs out ink or removes your whole strokes;
- voice with a microphone chooser and per-person volume;
- camera video on the participant tiles (front/back flip, camera and quality choice), each link sent no larger than the viewer shows it;
- a stage that shows people large: tap anyone to put them in focus (with their volume, mute and private-message controls), or show everyone in an even grid (`G`);
- a Connection stats panel: per peer the route, ping, data, audio and video each way, RPC ping and verified device IDs;
- signaling transport status;
- an offline mode that exchanges text codes, with no server at all.

**Live demo:** [https://dimchansky.github.io/meshpost/](https://dimchansky.github.io/meshpost/)

The library itself has no dependencies. The playground is an ordinary app: Vite, TypeScript and Preact with signals. It builds into **one self-contained HTML file**, `dist/playground.html`, which you can open straight from disk.

## Running locally

### Local server (recommended)

```sh
npm ci
npm run demo:tabs
```

Open the printed URL (for example `http://127.0.0.1:4173`) and press **Join room**. A new room comes with a random 128-bit password, and its private topic is on.

- **Another tab:** open the same URL. Tabs in one browser find each other over `BroadcastChannel`, and over the server's `/ws`.
- **Another browser or device:** open the room details (the link button next to the room name), then **Copy invite link** and open that link there.
- **Your LAN:** run `HOST=0.0.0.0 npm run demo:tabs`. A plain `http://192.168.…` address is not a secure context, so Web Crypto is missing there and password-protected rooms are refused. Put HTTPS in front, or use an open room (empty password).
- Stopping the server does not drop connections that are already peer-to-peer.
- The same server serves the zero-build example at `/minimal-chat.html`.

While working on the UI, `npm run dev:playground` starts the Vite dev server (port 5173) with hot reload. It reads the library from `../../src` directly and forwards `/ws` to `node examples/serve.mjs` on port 4173: run that alongside, or only same-browser tabs will find each other.

### Standalone file (no server)

```sh
npm run demo
```

Open `dist/playground.html` directly (`file://`) in two browsers.

- By default it finds peers through `publicSignaling()`: public MQTT brokers (WebSocket ports 8084, 8884, 8081) and Nostr relays (port 443). On `dimchansky.github.io` it also uses the hosted WebSocket relay as a fast path, falling back quietly when that relay refuses.
- `#relay=wss://…` points it at one relay you choose: an MQTT broker, or a Nostr relay when the transport in Advanced is set to Nostr.
- **Offline mode** on the join screen (or `#mode=manual`) exchanges text codes by hand and makes zero network requests.
- Password-protected rooms and device identities need Web Crypto (`crypto.subtle`). On `file://` that depends on the browser, so prefer `https://` or `http://localhost`. When Web Crypto is missing, the app refuses to join a protected room instead of joining it unprotected.

## Architecture (where to read the code)

`src/lib` is logic without UI or signals, unit-tested in `test/`. Most of it is pure; `relay.ts`, `clipboard.ts` and `storage.ts` wrap browser APIs. `src/state` holds the stores, which own the room and expose it to the UI as signals. `src/ui` holds the components. To learn the library API, start with `lib/mesh.ts`.

| Path                                                                              | Responsibility                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [src/lib/mesh.ts](./src/lib/mesh.ts)                                              | **Start here.** One facade: `joinRoom()`, peer state (presence, cursor), codec channels (draw, chat, private messages), `createRpc()` (ping), blob channels (canvas snapshot, files), `createVoice()`, `createCamera()` (peer views), `room.getMediaStats()`, leave. |
| [src/lib/relay.ts](./src/lib/relay.ts)                                            | Signaling choice: `chooseRoute()` (pure: manual, custom WebSocket, single relay, public pool, local dev), then `pickSignaling()` builds it, with transport events.                                                                                                   |
| [src/lib/session.ts](./src/lib/session.ts)                                        | `normalizeRoomConfig()`, compact `#c=` invites, strict relay URL validation, the tab's saved session.                                                                                                                                                                |
| [src/lib/joinForm.ts](./src/lib/joinForm.ts)                                      | The join form as a pure model: filling it from an invite, saved session or defaults; validation; building the join request; the invite link.                                                                                                                         |
| [src/lib/canvas/](./src/lib/canvas/)                                              | The infinite canvas: wire codecs (world coordinates), the stroke document (Lamport order, undo/redo, snapshot merge, caps), the whole-stroke hit test, the collaboration engine, the renderer and viewport math.                                                     |
| [src/lib/payloads.ts](./src/lib/payloads.ts)                                      | Validators for application payloads, and the file envelope.                                                                                                                                                                                                          |
| [src/lib/chatHistory.ts](./src/lib/chatHistory.ts)                                | Chat history for newcomers: message ids, the Lamport clock, history placement, the bounded outbox of my room-wide messages, and what each peer has already seen.                                                                                                     |
| [src/lib/links.ts](./src/lib/links.ts)                                            | Link detection in chat text (`linkify`, `safeHref`): linear, and strict about hosts that could look like something else.                                                                                                                                             |
| `src/lib/*Text.ts`, `chatModel.ts`, `transports.ts`, `stats.ts`, `stageLayout.ts` | Wording and small reducers: call text, delivery state, unread badge, transport badge and tooltip, offline-mode messages, bitrates, loss and Connection stats lines, the stage grid fit.                                                                              |
| [src/state/room.ts](./src/state/room.ts)                                          | Room lifecycle: owns the `MeshSession`. Stores register start hooks scoped to an `AbortSignal`, so every store resets on leave.                                                                                                                                      |
| [src/state/join.ts](./src/state/join.ts)                                          | The join flow: TURN fetch, device identity, cancel, auto-rejoin after a reload or bfcache restore, invite decoding.                                                                                                                                                  |
| `src/state/voice.ts`, `chat.ts`, `people.ts`, `manual.ts`                         | Mic state machine and devices, chat feed, history and deletion, unread count, join timing, ping and rename, offline code exchange.                                                                                                                                   |
| `src/state/camera.ts`, `stats.ts`, `stage.ts`                                     | Camera on/off, device, quality and flip, remote cameras; the Connection stats panel (polls `room.getStats()` and `room.getMediaStats()` while shown) and the size each tile reports; the stage (grid or one person in focus).                                        |
| [src/canvas/stage.ts](./src/canvas/stage.ts)                                      | The imperative canvas stage: DPR-aware raster, pointer, wheel and pinch input, pan and zoom, brush ring, remote cursors.                                                                                                                                             |
| [src/ui/](./src/ui/)                                                              | Preact components: join screen, room bar and details, canvas toolbar and zoom, participant tiles with video, the stage, Connection stats panel, call dock with mic, camera and People menus, chat sheet, offline panel, shortcuts.                                   |
| [src/styles/](./src/styles/)                                                      | Design tokens (dark glass chrome in both themes; the canvas follows the theme) and per-area styles. The design system is described in [DESIGN.md](./DESIGN.md), the product in [PRODUCT.md](./PRODUCT.md).                                                           |

Tests: `npm run test:playground` runs the unit tests and `npm run typecheck:playground` checks the types. The browser tests are in `tests/playground/` and run with Playwright, under `npm test`.

## Related examples

- [../minimal-chat.html](../minimal-chat.html): zero-build single-file P2P chat using `<script type="importmap">`.
- [../headless-bot.mjs](../headless-bot.mjs): a headless Node.js 22+ peer with `werift`, a verified ID, chat echo and RPC `ping`.
- [../ws-worker/README.md](../ws-worker/README.md): a Cloudflare Worker + Durable Object WebSocket signaling relay.
- [../turn-worker/README.md](../turn-worker/README.md): a Cloudflare Worker that issues short-lived TURN credentials.
- [../../README.md](../../README.md) · [../../SECURITY.md](../../SECURITY.md) · [../../docs/guide.md](../../docs/guide.md) · [../../docs/voice-and-media.md](../../docs/voice-and-media.md) · [../../docs/signaling-and-production.md](../../docs/signaling-and-production.md)
