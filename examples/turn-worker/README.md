# Meshpost TURN Credential Broker (Cloudflare Worker)

This zero-dependency Cloudflare Worker issues short-lived WebRTC TURN credentials to authorized Meshpost clients.

It acts **only** as a lightweight credential broker at room-join time — **no WebRTC traffic ever passes through the Worker itself**.

---

## How it works

### Architecture overview

```mermaid
flowchart LR
  subgraph Client["User Browser (Meshpost Playground)"]
    App["Meshpost App<br/>(room + turnConfig)"]
  end

  subgraph CF["Cloudflare Edge (Free Workers Plan)"]
    Worker["TURN Broker Worker<br/>Checks Origin + ACCESS_KEY<br/>Holds provider API secrets"]
  end

  subgraph Provider["TURN Provider (Metered or Cloudflare Realtime)"]
    API["Provider REST API<br/>Generates temporary creds<br/>(or local HMAC for coturn)"]
    Relay["TURN Relay Server<br/>UDP / TCP / TLS"]
  end

  Peer["Remote Browser<br/>(Peer B)"]

  App -- "1. POST + Bearer ACCESS_KEY<br/>(once on room join)" --> Worker
  Worker -- "2. Fetch temp creds<br/>(provider API key stays here)" --> API
  API -- "3. Short-lived iceServers" --> Worker
  Worker -- "4. { iceServers }" --> App

  App <-- "5a. Direct WebRTC P2P<br/>(preferred, 0 bytes via TURN)" --> Peer
  App <-- "5b. Fallback via TURN<br/>(DTLS end-to-end encrypted)" --> Relay
  Relay <-- "DTLS encrypted" --> Peer
```

**Key takeaway:**

- **Direct P2P first:** WebRTC always tries a direct peer-to-peer connection (LAN / STUN) first. When direct P2P works, **0 bytes** go through the TURN server.
- **Encrypted fallback:** Only when firewalls or strict NATs block direct P2P does WebRTC fall back to the TURN relay. All data remains end-to-end encrypted by WebRTC (SCTP over DTLS for data channels; SRTP with DTLS-SRTP keys for audio/video) — the TURN provider cannot read your messages, files, or audio/video streams.
- **Worker stays out of the data path:** The Worker handles one tiny JSON request when you join a room, then does nothing during the session.

---

### Connection & authentication sequence

```mermaid
sequenceDiagram
  autonumber
  actor User as Browser (Playground)
  participant Worker as Cloudflare Worker
  participant Provider as Metered / CF Realtime API
  participant TURN as TURN Relay Server
  participant Peer as Remote Peer

  User->>Worker: OPTIONS / (CORS preflight + Origin)
  Worker-->>User: 204 No Content (if Origin in ALLOWED_ORIGINS)

  User->>Worker: POST / (Origin + Authorization: Bearer ACCESS_KEY)
  Note over Worker: Check Origin allowlist<br/>Compare SHA-256(token) vs SHA-256(ACCESS_KEY)<br/>with crypto.subtle.timingSafeEqual

  alt Invalid Origin or ACCESS_KEY
    Worker-->>User: 403 / 401 JSON error
  else Authorized
    Worker->>Provider: Request temporary ICE credentials (with secret API token)
    Provider-->>Worker: Temporary TURN username + credential (TTL)
    Worker-->>User: 200 { iceServers: [...] } (Cache-Control: no-store)
  end

  User->>Peer: Exchange SDP via signaling (MQTT / Nostr / WS)
  alt Direct NAT traversal succeeds
    User<<->>Peer: Direct P2P WebRTC DataChannel (0 bytes via TURN)
  else Strict NAT / Firewall blocks direct path
    User<<->>TURN: Encrypted DTLS packets (UDP/TCP/TLS)
    TURN<<->>Peer: Forward encrypted DTLS packets
  end
```

---

## HTTP API contract

The Meshpost playground's **TURN broker URL** field expects an **HTTPS credential broker (resolver)** — not a raw `turn:` server URL. You can use this Cloudflare Worker or implement the same contract on any backend (Node.js, Go, Python, etc.):

- **Preflight:** `OPTIONS <broker-url>` with `Origin` → `204 No Content` with `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: Authorization`.
- **Request:** `POST <broker-url>` with `Origin` and (when **Access key** is non-empty) `Authorization: Bearer <ACCESS_KEY>`.
- **Success (`200 OK`):** `Content-Type: application/json`, `Cache-Control: no-store`, `Access-Control-Allow-Origin: <origin>`:

  ```json
  {
    "iceServers": [
      {
        "urls": ["turn:example.com:3478?transport=udp"],
        "username": "1738495023:a1b2c3d4",
        "credential": "base64-hmac-or-token"
      }
    ]
  }
  ```

  Each entry in `iceServers` accepts `urls` as a string or array of strings (`stun:`, `stuns:`, `turn:`, or `turns:`; up to 16 entries) plus optional string `username` and `credential`.

- **Errors:** `401` (invalid access key), `403` (disallowed origin), `405` (wrong method), `500` (misconfigured), `502` (upstream provider error). Return `Access-Control-Allow-Origin` on `401`/`5xx` responses for allowed origins so browsers can display the error status instead of an opaque CORS failure.

---

## Security model (how your TURN quota is protected)

Keep the **four distinct secrets** separate — they protect different boundaries and should never be reused across roles:

1. **Room `password` (128-bit room secret):** Protects room access, encrypted signaling, and `PeerLink` DTLS-bound mutual authentication between participants. Never sent to the TURN broker or TURN relay.
2. **`ACCESS_KEY` (Worker Bearer token):** Authorizes clients to request short-lived TURN credentials from this Worker (`POST /` with `Authorization: Bearer <ACCESS_KEY>`), verified in constant time. **Important:** When included in a `#c=` Playground invite link, anyone who receives that link retains the `ACCESS_KEY` and can request new TURN credentials **even after leaving the room**, until you rotate `ACCESS_KEY` via `npx wrangler secret put ACCESS_KEY`.
3. **Provider secret (`METERED_API_KEY`, `CF_TURN_API_TOKEN`, or `COTURN_SECRET`):** Stored exclusively in Cloudflare Worker Secrets (and `turnserver.conf` for self-hosted `coturn`). Never sent to browsers or embedded in invite links.
4. **Short-lived TURN credentials (`username` / `credential`):** Issued dynamically per join with bounded lifetime (`TURN_TTL_SECONDS`, default `3600` s) and `Cache-Control: no-store`.

| Layer                       | Where it lives                                    | What it protects against & limits                                                                                                                                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Provider API secret**     | Cloudflare Worker Secret only (`wrangler secret`) | Never sent to browsers or committed to Git. Even someone with your invite link cannot call Metered or Cloudflare directly or mint arbitrary `coturn` credentials.                                                                                                                                                                                                    |
| **`ALLOWED_ORIGINS`**       | `wrangler.jsonc` `vars`                           | Stops third-party websites from calling your Worker from users' browsers (fail-closed if unset). **Note:** CORS `Origin` is enforced by browsers only — non-browser scripts (`curl`, custom clients) can spoof `Origin`, so `ALLOWED_ORIGINS` is **not** authentication for non-browser callers; `ACCESS_KEY` (and optional WAF rate limiting) is what gates access. |
| **`ACCESS_KEY`**            | Cloudflare Worker Secret + `Advanced` UI / `#c=`  | Stops unauthorized callers from requesting TURN creds. Verified in constant time; rotate it (`wrangler secret put ACCESS_KEY`) to revoke old `#c=` invite links.                                                                                                                                                                                                     |
| **Short-lived TURN creds**  | Returned in memory to `RTCPeerConnection`         | Credentials expire automatically (`TURN_TTL_SECONDS`, default `3600`s) and are never cached (`Cache-Control: no-store`).                                                                                                                                                                                                                                             |
| **Compact `#c=` invites**   | URL fragment (`#...`), cleared after join         | Fragments are never sent to web servers or `Referer` headers, and `history.replaceState` clears them from the address bar, though links can still leak via chat logs or clipboard.                                                                                                                                                                                   |
| **WebRTC DTLS & DTLS-SRTP** | Built into browsers                               | End-to-end encrypts Meshpost data channels (SCTP over DTLS) and audio/video media (SRTP with DTLS-SRTP keys) so the TURN relay only sees encrypted packets (though it still observes client IP addresses, timing, and volume).                                                                                                                                       |

---

## What accounts and credentials you need

You need **two** things: a free **Cloudflare Workers** account (to host this broker) and **one TURN provider** (Metered, Cloudflare Realtime TURN, or self-hosted `coturn`).

### Service 1: Cloudflare Workers (required for hosting the broker)

1. Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com) (Workers Free Plan: 100,000 requests/day, no credit card required).
2. During deploy, `npx wrangler login` opens your browser to authorize the CLI.
3. After `npx wrangler deploy`, Wrangler prints your Worker URL, for example:
   `https://meshpost-turn-broker.<your-subdomain>.workers.dev`

### Service 2: Choose ONE TURN provider

#### Option A — Metered Open Relay (20 GB/month free, no credit card, port 443)

Best if you want **zero billing setup** and **port 443 TLS** (bypasses strict office/hotel firewalls):

1. Sign up for a free account at [metered.ca](https://www.metered.ca/tools/openrelay/) and open [dashboard.metered.ca](https://dashboard.metered.ca).
2. Create an app (or select the default app). Note its **subdomain** (for example, if your app domain is `my-app.metered.live`, your `METERED_APP` value is `my-app`).
3. Open **Developers → API Keys** and copy your **API Key** (`METERED_API_KEY`).

#### Option B — Cloudflare Realtime TURN (1 TB/month free, global Anycast)

Best if you want **1,000 GB/month free** on Cloudflare's global Anycast network (Cloudflare requires a payment method on file to activate Realtime, though the first 1 TB/month is $0):

1. Open [dash.cloudflare.com](https://dash.cloudflare.com) → **Realtime → TURN**.
2. Click **Create TURN key** and give it a name (e.g. `meshpost`).
3. Copy the **TURN Key ID** (`CF_TURN_KEY_ID`) and **API Token** (`CF_TURN_API_TOKEN`).

#### Option C — Self-hosted `coturn` (HMAC-SHA1, $0, zero external calls)

Best if you run your own `coturn` server (on a VPS, Raspberry Pi, or a **Keenetic Titan** router via Entware):

- The Worker signs time-limited `HMAC-SHA1` credentials (`<expiry>:<random>`) locally in `< 1 ms` with **zero outbound network requests** to your server.
- Configure `COTURN_URLS` (comma-separated `turn:`/`turns:` URLs; no need to duplicate `stun:` since Meshpost already includes default STUN servers) and `COTURN_SECRET` (matching `static-auth-secret` in `turnserver.conf`).
- See the full security-hardened setup guide for home routers: **[Keenetic Titan `coturn` Guide](./keenetic-titan.md)**.

---

## Configuration reference

| Variable / Secret   | Where to set          | Required              | Description                                                                                          |
| ------------------- | --------------------- | --------------------- | ---------------------------------------------------------------------------------------------------- |
| `ALLOWED_ORIGINS`   | `wrangler.jsonc`      | Yes                   | Comma-separated allowed browser origins (no trailing slash), e.g. `https://dimchansky.github.io`     |
| `TURN_TTL_SECONDS`  | `wrangler.jsonc`      | No (`3600` default)   | Credential lifetime in seconds for Cloudflare TURN and `coturn` (clamped to `60`–`86400`)            |
| `ACCESS_KEY`        | `wrangler secret put` | Yes                   | Shared secret you choose (e.g. generate with `openssl rand -base64 24`)                              |
| `METERED_APP`       | `wrangler secret put` | Option A (Metered)    | Metered app subdomain only (e.g. `my-app` from `my-app.metered.live`)                                |
| `METERED_API_KEY`   | `wrangler secret put` | Option A (Metered)    | Metered API key from Dashboard → Developers → API Keys                                               |
| `CF_TURN_KEY_ID`    | `wrangler secret put` | Option B (Cloudflare) | Cloudflare Realtime TURN Key ID                                                                      |
| `CF_TURN_API_TOKEN` | `wrangler secret put` | Option B (Cloudflare) | Cloudflare Realtime TURN Key API Token                                                               |
| `COTURN_URLS`       | `wrangler secret put` | Option C (`coturn`)   | Comma-separated `turn:`/`turns:` URLs (up to 8; e.g. `turn:myhome.keenetic.link:3478?transport=udp`) |
| `COTURN_SECRET`     | `wrangler secret put` | Option C (`coturn`)   | Shared `static-auth-secret` from `turnserver.conf` for local HMAC-SHA1 signing                       |

> **Provider priority:** Cloudflare Realtime TURN → Metered → Self-hosted `coturn`. You can switch providers later by updating secrets without changing your Worker URL or playground code.

---

## Deploy step by step

1. Sign in to Cloudflare from `examples/turn-worker/`:

   ```sh
   cd examples/turn-worker
   npx wrangler login
   ```

2. Review `ALLOWED_ORIGINS` in [wrangler.jsonc](./wrangler.jsonc). Add your playground origin(s), comma-separated with no trailing slashes (for example, `https://dimchansky.github.io,http://127.0.0.1:4173` if you also test locally).

3. Deploy the Worker first (Wrangler requires the Worker to exist before setting secrets; until secrets are configured, it fails closed with `500`):

   ```sh
   npx wrangler deploy
   ```

4. Set your shared access key (generate a strong random string):

   ```sh
   npx wrangler secret put ACCESS_KEY
   ```

5. Set the secrets for **one** provider:
   - **Option A — Metered:**

     ```sh
     npx wrangler secret put METERED_APP
     npx wrangler secret put METERED_API_KEY
     ```

   - **Option B — Cloudflare Realtime TURN:**

     ```sh
     npx wrangler secret put CF_TURN_KEY_ID
     npx wrangler secret put CF_TURN_API_TOKEN
     ```

   - **Option C — Self-hosted `coturn` (see [Keenetic Titan Guide](./keenetic-titan.md)):**

     ```sh
     npx wrangler secret put COTURN_URLS
     npx wrangler secret put COTURN_SECRET
     ```

---

## Use it in the Meshpost Playground

1. Open the playground (for example, `https://dimchansky.github.io/meshpost/`).
2. Expand **Advanced (Privacy, TURN & WebSocket)**.
3. Paste your deployed Worker URL (`https://meshpost-turn-broker.<your-subdomain>.workers.dev`) into **TURN broker URL**.
4. Paste your `ACCESS_KEY` into **Access key**.
5. Optionally check **Remember TURN settings on this device** so new rooms you create reuse your TURN settings automatically.
6. Click **Join room**.
   - A **`TURN`** badge appears next to the room title once credentials are loaded.
   - Click **Copy invite link** or **Share** to invite a friend — the compact `#c=...` link carries the TURN URL and access key so they connect in one tap without manual setup.
   - Tap any connected peer's pill in **In this room:** to see whether WebRTC chose **`Direct P2P`** or **`Relayed (TURN)`**.

---

## Operational notes

- **Revoking access:** Run `npx wrangler secret put ACCESS_KEY` with a new secret. Every old `#c=` invite link containing the previous key immediately stops receiving new TURN credentials (`401`).
- **Never commit secrets:** Keep `ACCESS_KEY`, `METERED_API_KEY`, `CF_TURN_API_TOKEN`, and `COTURN_SECRET` exclusively in `wrangler secret put` — never in `wrangler.jsonc`.
- **`file://` limitation:** Local HTML files opened via `file://` send `Origin: null` and cannot call a CORS-protected Worker. Host the playground over `https://` (such as GitHub Pages) or `http://localhost` / `http://127.0.0.1`.
