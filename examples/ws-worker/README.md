# Meshpost WebSocket Signaling Relay (Cloudflare Worker + Durable Object)

This zero-dependency Cloudflare Worker + **Durable Object (WebSocket Hibernation)** provides a production-ready, globally sharded signaling server (`wss://`) for `wsSignaling()`.

It handles **only** initial room discovery and WebRTC SDP/ICE setup frames — **application data, files, and voice never pass through the Worker**, and when a room `password` is set, signaling payloads arrive as opaque `AES-256-GCM` ciphertexts (`box`).

---

## Architecture & Why WebSocket Hibernation Costs Near $0

```mermaid
flowchart LR
  PeerA["Browser A<br/>wsSignaling(wss://.../ws)"]
  PeerB["Browser B<br/>wsSignaling(wss://.../ws)"]

  subgraph CF["Cloudflare Edge"]
    Edge["Stateless Worker<br/>Checks ALLOWED_ORIGINS + ?room="]
    DO["SignalingRoom Durable Object<br/>(1 instance per hashed roomKey)<br/>WebSocket Hibernation"]
  end

  PeerA -- "1. WSS Upgrade (?room=roomKey)" --> Edge
  PeerB -- "1. WSS Upgrade (?room=roomKey)" --> Edge
  Edge -- "getByName(roomKey)" --> DO
  DO -- "2. Roster & E2E encrypted box" --> PeerA
  DO -- "2. Roster & E2E encrypted box" --> PeerB
  PeerA <-- "3. Direct WebRTC P2P DataChannel / Media" --> PeerB
```

- **Per-room horizontal sharding (`getByName(room)`):** `wsSignaling()` automatically appends `?room=<roomKey>` (`namespaceHash(appId:room)` in open rooms or when `privateTopic: false`, and HKDF `'p2_' + privateId` by default when `password` is set) to the WebSocket URL, so every room gets its own isolated `SignalingRoom` Durable Object with zero global bottleneck.
- **WebSocket Hibernation (`acceptWebSocket` + `serializeAttachment`):** Once peers finish their ~200 ms WebRTC handshake, the Durable Object **hibernates out of memory** while keeping WebSocket connections open.
- **Zero-wake keepalives (`setWebSocketAutoResponse`):** `wsSignaling()`'s 25-second `{"type":"ping"}` frames are answered with `{"type":"pong"}` directly by Cloudflare's edge runtime **without waking the Durable Object**.
- **Built-in DoS & abuse bounds:** Each room caps membership at `64` sockets (evicting stale unjoined sockets after `10s`), enforces strict SDP/ICE/`box` schemas, and applies a hibernation-safe per-socket token bucket (`400` initial join burst, `10` frames/s refill → `1008 Rate limit exceeded`) with zero SQLite storage reads/writes.

> **Security note on `ALLOWED_ORIGINS`:** Browsers enforce `Origin` strictly, preventing other websites from using your relay. Non-browser scripts (`curl`, custom clients) can spoof `Origin` headers; on `Workers Free` your bill is hard-capped at `$0`, while high-traffic `Workers Paid` deployments can additionally configure `ACCESS_TOKEN` or attach a custom domain with Cloudflare WAF Rate Limiting.

---

## Configuration Reference

| Variable / Secret | Where to set          | Required | Description                                                                                      |
| ----------------- | --------------------- | -------- | ------------------------------------------------------------------------------------------------ |
| `ALLOWED_ORIGINS` | `wrangler.jsonc`      | Yes      | Comma-separated allowed browser origins (no trailing slash), e.g. `https://dimchansky.github.io` |
| `ACCESS_TOKEN`    | `wrangler secret put` | No       | Optional shared token checked in constant time against `?token=<ACCESS_TOKEN>` on the WS URL     |

---

## Deploy in 3 Commands

1. Sign in to Cloudflare from `examples/ws-worker/`:

   ```sh
   cd examples/ws-worker
   npx wrangler login
   ```

2. Edit `ALLOWED_ORIGINS` in [wrangler.jsonc](./wrangler.jsonc) to list your app origin(s) (for example `https://your-app.example,http://127.0.0.1:4173`).

3. Deploy:

   ```sh
   npx wrangler deploy
   ```

   _(Optional)_ Require a shared token on WebSocket URLs (`wss://meshpost-ws-relay.<subdomain>.workers.dev/ws?token=...`):

   ```sh
   npx wrangler secret put ACCESS_TOKEN
   ```

---

## Use with `@dimchansky/meshpost` or the Playground

```ts
import { generateRoomSecret, joinRoom, publicSignaling } from '@dimchansky/meshpost'

const roomSecret = generateRoomSecret() // 128-bit random room secret shared with peers

const room = joinRoom('lobby', {
  appId: 'my-app',
  password: roomSecret, // E2E-encrypts SDP/ICE with AES-256-GCM (Worker sees opaque `box`)
  signaling: publicSignaling({
    // Pass 1 or more fast WS relays; automatically falls back to built-in MQTT + port-443 Nostr if unreachable:
    wsUrls: ['wss://meshpost-ws-relay.<your-subdomain>.workers.dev/ws']
    // privateTopic defaults to true when password is set (derives opaque per-transport HKDF topic IDs so relays cannot compute them from (appId, room); does not prevent IP/timing/UUID correlation — see SECURITY.md)
  })
})
```

In the **Meshpost Playground**, expand **Advanced**, paste `wss://meshpost-ws-relay.<your-subdomain>.workers.dev/ws` into **Signaling WebSocket URL**, and click **Join room** — the compact `#c=...` invite URL automatically shares the `ws` URL with invited participants.
