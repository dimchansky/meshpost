# Signaling & Production

Meshpost separates **signaling** (peer discovery + WebRTC SDP/ICE exchange) from **data transport** (direct P2P DTLS-encrypted WebRTC). Once peers connect, signaling can go offline without dropping active links.

---

## 1. Choosing a signaling adapter

| Scenario                                              | Recommended adapter                        | Why                                                                                          |
| ----------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Zero-backend internet app (default)                   | `publicSignaling()`                        | Combines public MQTT + port-443 Nostr + `withLocalTabs` out of the box                       |
| Production app with fast edge relay + public fallback | `publicSignaling({ wsUrls: 'wss://...' })` | Instant roster via your WS relay; silently falls back to MQTT/Nostr if WS is blocked or down |
| Dedicated private WS backend only                     | `withLocalTabs(wsSignaling('wss://...'))`  | Lowest latency, full Trickle ICE, zero public relay traffic                                  |
| Firewall-friendly zero-backend (port 443 only)        | `withLocalTabs(nostrSignaling())`          | Runs strictly over `wss://` port 443 ephemeral events (`kind: 25050`)                        |
| Same-browser multi-tab only (zero network)            | `tabSignaling()`                           | Instant `BroadcastChannel` discovery, zero network requests                                  |
| Completely offline / air-gapped                       | `manualSignaling(onOutgoing)`              | Copy-paste JSON contact cards & replies over any chat/QR channel                             |

---

## 2. `publicSignaling()` — out-of-the-box composite pool

`publicSignaling()` runs zero or more opportunistic WebSocket relays (`wsUrls`), public MQTT brokers (`mqtt`), and port-443 Nostr relays (`nostr`) in parallel inside a single redundant pool, wrapped in `withLocalTabs()` by default (`localTabs: true`).

```ts
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { publicSignaling } from '@dimchansky/meshpost/public'

const roomSecret = generateRoomSecret() // 128-bit random secret shared out-of-band

const room = joinRoom('match-42', {
  password: roomSecret,
  signaling: publicSignaling({
    // Optional: 1..8 fast-path WS relays; rejected/unreachable URLs close silently with zero reconnect storm
    wsUrls: ['wss://meshpost-ws-relay.example.workers.dev/ws'],
    // privateTopic defaults to true when password is set; set false explicitly if you want 'decrypt-failed' on wrong password
    // Observe individual transport health ('ws' | 'mqtt' | 'nostr' | 'tabs')
    onTransportChange(event) {
      // event: { transport, url?, state, reason? }
      console.log(event.transport, event.state, event.reason ?? '')
    }
  })
})
```

### Understanding `onTransportChange` and `reason`

- `publicSignaling()` suppresses per-transport `'signaling-error'` as long as any network transport (`wsUrls`, MQTT, Nostr) is `'online'` or `'connecting'` (for example, corporate Wi-Fi blocking MQTT ports while port-443 Nostr or `wsUrls` connects); the local `'tabs'` transport does not count.
- Per the **WHATWG WebSocket specification**, browsers intentionally hide HTTP upgrade status codes (such as `403` origin rejections) and TLS handshake details behind opaque close code `1006`. Client-side handshake timeouts (`'WebSocket signaling handshake timed out'`) and close codes other than `1000`, `1005` and `1006` (such as `1013` try-again-later) are surfaced in `event.reason`. Opportunistic `wsUrls` relays report this with state `'closed'` (they do not reconnect).

---

## 3. Observing & composing adapters

### `observeSignaling(adapter, onChange)`

Wrap any `Signaling` adapter (including custom adapters, `wsSignaling()`, or `tabSignaling()`) to observe its per-session `SignalingState` (`'connecting' | 'online' | 'offline' | 'closed'`) without changing `Room` behavior:

```ts
import { observeSignaling } from '@dimchansky/meshpost/signaling'
import { optionalWsSignaling } from '@dimchansky/meshpost/ws'
import { combineSignaling, withLocalTabs } from '@dimchansky/meshpost/combine'
import { nostrSignaling } from '@dimchansky/meshpost/nostr'

const observedWs = observeSignaling(
  optionalWsSignaling('wss://relay.example/ws'),
  (state, reason) => {
    console.log('Custom WS:', state, reason ?? '')
  }
)

const observedNostr = observeSignaling(nostrSignaling(), (state) => {
  console.log('Nostr:', state)
})

const signaling = withLocalTabs(combineSignaling(observedWs, observedNostr))
```

- `observeSignaling()` deduplicates consecutive identical states, isolates callback errors via `reportError`, and preserves `trickle` and `canReach` on the underlying `SignalingSession`.
- `withLocalTabs(primary)` keeps `room.signalingState` tied to `primary` (so losing Wi-Fi still reports `'offline'`), while `canReach(peerId)` still lets same-browser tabs connect immediately.
- `combineSignaling(...adapters)` merges rosters, routes signals to every reachable child advertising a peer, deduplicates Trickle ICE candidates across children, and throttles cross-transport `'decrypt-failed'` / `'clock-skew'` errors.

### Password authentication, signaling encryption & `privateTopic`

When `joinRoom(name, { password })` is set (requires `crypto.subtle`):

- Meshpost derives a single per-room `RoomCrypto` context via `PBKDF2-HMAC-SHA256` (`100,000` iterations) + `HKDF-SHA256` and enforces **mandatory mutual `PeerLink` challenge-response authentication** (`HMAC-SHA256` over DTLS fingerprints + fresh 128-bit nonces) before any `hello`, application packet, or `MediaStream` track is sent (0-RTT media is disabled in password-protected rooms).
- All five built-in signaling adapters (`wsSignaling`, `mqttSignaling`, `nostrSignaling`, `tabSignaling`, and `manualSignaling`) encrypt envelopes end-to-end with independent HKDF-derived `AES-256-GCM` keys, transport/room AAD (plus the recipient for `ws`, `mqtt`, `nostr` and directed `tabs` messages; `manual` seals the recipient inside the envelope), replay protection (`±60 s` for live adapters, `15 min` for `manualSignaling` v2), and anti-downgrade plaintext rejection.
- **`privateTopic` defaults to `true`** whenever `password` is set: MQTT topics, Nostr `#t` tags, WS `?room=` keys, and `BroadcastChannel` names are derived cryptographically from `password` so shared relays cannot compute the topic from `(appId, room)` alone (making direct topic-name discovery infeasible, though not preventing IP, timing, or cross-transport peer UUID metadata correlation; see [SECURITY.md](../SECURITY.md)). Pass `privateTopic: false` explicitly if you want peers entering a wrong password to land on the same hashed topic and receive `'decrypt-failed'` via `room.onError()`.
- **Password strength:** Because `PBKDF2-HMAC-SHA256` (`100,000` iterations) is subject to offline brute-force if an adversary captures a public relay message, prefer **cryptographically random 128-bit room secrets** via `generateRoomSecret()` (16 random bytes encoded as 22 base64url characters, as generated by default in the Playground) rather than short human passwords. See [SECURITY.md](../SECURITY.md) for full threat model and forward-secrecy notes.

---

## 4. Offline manual exchange (`manualSignaling`)

For zero-network environments, `manualSignaling(onOutgoing)` produces JSON envelopes that two users exchange over any text/QR channel. When `password` is set, cards are encrypted with `AES-256-GCM` (`v: 2`, `15 min` freshness window, anti-downgrade rejecting `v: 1`), and `PeerLink` also authenticates the WebRTC link:

```ts
import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
import { manualSignaling } from '@dimchansky/meshpost/manual'

const manual = manualSignaling((toPeerId, replyJson) => {
  console.log(`Send this reply to ${toPeerId}:`, replyJson)
})

const room = joinRoom('offline-room', {
  password: roomSecret, // e.g. generated once via generateRoomSecret() and shared out-of-band
  signaling: manual.signaling
})

// 1. Peer A generates a fresh contact card and sends it to Peer B (within 15 min for protected rooms):
const myCard = await manual.contact()
// 2. Peer B calls await manual.accept(peerAContact).
//    - If Peer B is the deterministic offerer (peerB.id < peerA.id), onOutgoing fires with an SDP offer
//      (1 round-trip after the contact card: B -> A offer, A -> B answer).
//    - If Peer A is the offerer (peerA.id < peerB.id), onOutgoing fires with a `need` request first
//      (B -> A need, A -> B offer, B -> A answer).
// 3. Each side pastes the other's latest outgoing JSON into await manual.accept(...) until connected.
//    If more than 15 minutes pass before a protected contact card is accepted, call await manual.contact() again.
```

---

## 5. NAT traversal, TURN, and edge workers

Meshpost uses Cloudflare and Google public STUN servers (`defaultIceServers`) automatically, which connect most peers directly. For symmetric NATs and strict corporate/mobile firewalls, provide short-lived TURN credentials via `fetchTurnCredentials()` and `turnConfig`:

```ts
import { joinRoom } from '@dimchansky/meshpost/room'
import { fetchTurnCredentials } from '@dimchansky/meshpost/turn'
import { publicSignaling } from '@dimchansky/meshpost/public'

const turnConfig = await fetchTurnCredentials('https://turn.example.workers.dev', {
  accessKey: turnAccessKey, // TURN broker ACCESS_KEY (distinct from room password)
  timeoutMs: 5_000
})

const room = joinRoom('team-call', {
  password: roomSecret, // 128-bit room secret from generateRoomSecret()
  turnConfig, // appended to defaultIceServers (or rtcConfig.iceServers)
  signaling: publicSignaling()
})
```

Ready-to-deploy Cloudflare Worker templates included in this repo:

- [examples/ws-worker/README.md](../examples/ws-worker/README.md) — Cloudflare Worker + Durable Object (WebSocket Hibernation) signaling server for `wsSignaling()` / `publicSignaling({ wsUrls })`, with per-room sharding (`?room=<key>`), `Origin` allowlist, rate limits, and zero-wake keepalives.
- [examples/turn-worker/README.md](../examples/turn-worker/README.md) — Cloudflare Worker short-lived TURN credential broker supporting Metered Open Relay, Cloudflare Realtime TURN, and self-hosted `coturn` behind an `Origin` allowlist and Bearer `ACCESS_KEY`.

---

## 6. Writing a custom `Signaling` adapter

A `Signaling` adapter is a single function `(discovery: Discovery) => SignalingSession`. Below is a complete SSE + `POST /signal` adapter matching [examples/serve.mjs](../examples/serve.mjs) (`/events` and `/signal`):

```ts
import {
  isSignal,
  isUuid,
  withLoopbackFallback,
  type Signaling
} from '@dimchansky/meshpost/signaling'

export function sseSignaling(baseUrl = ''): Signaling {
  return (discovery) => {
    let closed = false
    const params = new URLSearchParams({ room: discovery.room, id: discovery.self })
    const events = new EventSource(`${baseUrl}/events?${params}`)

    discovery.status('connecting')

    events.addEventListener('open', () => {
      if (!closed) discovery.status('online')
    })

    events.addEventListener('roster', (ev) => {
      if (closed) return
      try {
        const ids = JSON.parse((ev as MessageEvent<string>).data)
        if (Array.isArray(ids)) {
          discovery.roster(ids.filter((id): id is string => isUuid(id) && id !== discovery.self))
        }
      } catch {}
    })

    events.addEventListener('signal', (ev) => {
      if (closed) return
      try {
        const msg = JSON.parse((ev as MessageEvent<string>).data)
        if (msg && isUuid(msg.from) && isSignal(msg.signal)) {
          discovery.receive(msg.from, withLoopbackFallback(msg.signal))
        }
      } catch {}
    })

    events.addEventListener('error', () => {
      if (!closed) {
        discovery.status('offline', 'SSE signaling disconnected')
        discovery.error?.('signaling-error', 'SSE signaling disconnected')
      }
    })

    return {
      trickle: true,
      send(to, signal) {
        if (closed || events.readyState !== EventSource.OPEN) return false
        void fetch(`${baseUrl}/signal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ room: discovery.room, from: discovery.self, to, signal })
        }).catch(() => {})
        return true
      },
      close() {
        if (closed) return
        closed = true
        events.close()
        discovery.status('closed')
      }
    }
  }
}
```

Use `withLoopbackFallback(signal)` on incoming SDP/ICE signals when peers may be co-located on the same machine behind `.local` mDNS candidates. Never transmit the augmented signal back over the wire.

> **Security note for custom adapters:** Keep the three encryption layers and trust boundary distinct:
>
> - **Transport TLS (`wss://` / `https://`)** protects signaling in transit from network observers between client and server, **not** from the signaling server itself.
> - **Application-layer E2E signaling encryption** (used by all five built-in adapters) hides SDP/ICE from an untrusted signaling server.
> - **WebRTC DTLS / DTLS-SRTP + mandatory `PeerLink` auth:** Even if a custom signaling adapter sends plaintext SDP/ICE over an untrusted server, setting `password` on `joinRoom()` still enforces mandatory `PeerLink` mutual authentication over DTLS before any application data, reclaim token, or media track is transmitted. Note that a custom `Signaling` adapter executes inside your application's trusted code boundary and receives `Discovery` (including `password`), so this defends against an accidentally unencrypted custom transport or an untrusted remote relay, **not** against intentionally malicious local adapter code.

---

## 7. Bundler-free browsers & headless runtimes

### Zero-build `<script type="importmap">`

Every subpath is shipped as standard ESM with `"sideEffects": false`, so browsers download only the subpaths you import:

```html
<script type="importmap">
  {
    "imports": {
      "@dimchansky/meshpost/room": "https://esm.sh/@dimchansky/meshpost/room",
      "@dimchansky/meshpost/public": "https://esm.sh/@dimchansky/meshpost/public",
      "@dimchansky/meshpost/channel": "https://esm.sh/@dimchansky/meshpost/channel"
    }
  }
</script>
<script type="module">
  import { generateRoomSecret, joinRoom } from '@dimchansky/meshpost/room'
  import { publicSignaling } from '@dimchansky/meshpost/public'
  import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'

  // Read secret from URL #hash or generate a fresh 128-bit secret (never pass in ?query params)
  const hash = new URLSearchParams(location.hash.slice(1))
  const rawSecret = hash.get('secret')
  if (rawSecret !== null && rawSecret.trim().length === 0) {
    throw new Error('Invalid empty or whitespace-only #secret')
  }
  const secret = rawSecret ?? generateRoomSecret()

  const room = joinRoom('lobby', { password: secret, signaling: publicSignaling() })
  const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
</script>
```

See the complete runnable file in [examples/minimal-chat.html](../examples/minimal-chat.html).

### Headless Node.js 22 (and potentially compatible runtimes)

Inject an RFC 8122-verified userland `RTCPeerConnection` — specifically pinned **`werift@0.29.3`** (installed with `--save-exact` so `package.json` keeps the exact version; experimentally verified on Node.js 22 in CI) — and optionally a custom `WebSocket` constructor, without mutating `globalThis`. werift advertises a `64 KiB` SCTP max-message-size, so a link with a werift peer caps in-band media renegotiation frames at `64 KiB` instead of `256 KiB`; application packets (`16 KiB`) are unaffected:

```ts
// npm install @dimchansky/meshpost && npm install --save-exact werift@0.29.3
import { RTCPeerConnection } from 'werift'
import { joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'

// Fail closed: never pass a possibly-undefined env var when a protected room is expected.
const roomSecret = process.env.MESHPOST_ROOM_SECRET
if (!roomSecret || roomSecret.trim().length === 0) {
  throw new Error(
    'Set MESHPOST_ROOM_SECRET to a non-empty room secret (e.g. from generateRoomSecret())'
  )
}

const room = joinRoom('game-1', {
  password: roomSecret,
  RTCPeerConnection,
  signaling: wsSignaling('wss://relay.example/ws') // Node.js 22+ includes global WebSocket
})
```

See the complete runnable bot with `--password-stdin` / `--password-file` / `--generate-secret` / `--open`, strict exact `werift@0.29.3` enforcement in protected mode (and automatic disabling of DTLS-bound `PeerIdentity` in `--open` mode when an unverified `werift` version is installed), finite bot-to-bot greeting exchange, chat echo, and RPC `ping` in [examples/headless-bot.mjs](../examples/headless-bot.mjs).

> **Headless DTLS verification (RFC 8122) & runtime scope:** `PeerLink` authentication and DTLS-bound `PeerIdentity` verification bind their cryptographic proofs to the `a=fingerprint:` negotiated in SDP, relying on the WebRTC stack to verify the remote DTLS certificate against SDP in **both** DTLS client and server roles.
>
> - **Experimentally verified protected configurations (CI):** Browser engines tested in Linux CI (**Chromium**, **Firefox**, and **Playwright WebKit** — standalone macOS/iOS Safari is not run separately in Linux CI) for `PeerLink` DTLS-fingerprint binding E2E, and **Node.js 22** with pinned **`werift@0.29.3`** (`PASS` across 2 positive DTLS role controls and all 4 tampered offer/answer & client/server cases requiring exact structured `errorDetail === 'fingerprint-failure'` on the verifying peer, plus active MitM rejection in both `spoof-both` and `honest-fp` modes and official `headless-bot.mjs` E2E).
> - **Potentially compatible runtimes:** Bun and Deno support standard ESM and Web Crypto and are potentially compatible when supplied with an RFC 8122-verified `RTCPeerConnection`, but are **not** tested in CI.
> - **Confirmed defective vs. other unverified `werift` versions:** `werift@0.22.2` has an **experimentally confirmed RFC 8122 defect** (vulnerable to active MitM between two unpatched headless peers when signaling SDP can be modified). All other `werift` versions — including other older releases, prereleases such as `0.29.3-alpha.1`, and newer releases (`0.29.4+`, `0.29.4-rc.1`, etc.) — are **excluded from support without individual verification**.
>
> Reproduce the full `werift` security suite (strict 3-state `PASS` / `FAIL` / `INCONCLUSIVE` RFC 8122 probe, active MitM splicing test, and official `headless-bot.mjs` + Chromium E2E) with:
>
> ```sh
> node scripts/test-werift.mjs --with-browser --require-rfc8122
> ```
>
> Under `--require-rfc8122`, both `FAIL` and `INCONCLUSIVE` exit non-zero. Functional interoperability and verified RFC 8122 enforcement are distinct properties — always verify any other `werift` release (`WERIFT_VERSION=<ver>`) or third-party `RTCPeerConnection` stack before using it in protected rooms.

---

## 8. Production recipes

### Strict validation of user-supplied / invite WS relay URLs

If your app accepts custom relay URLs via invite links (like `#c=` in the Playground), always validate the URL before passing it to `wsSignaling()` or `publicSignaling({ wsUrls })`:

```ts
export function validateRelayUrl(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return null
  }
  if (parsed.username || parsed.password || parsed.hash) return null
  const isLocal =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]'
  if (parsed.protocol === 'wss:') return parsed.toString()
  if (parsed.protocol === 'ws:' && isLocal) return parsed.toString()
  return null
}
```

### Compact `#c=` invite URLs

Store room credentials in the URL **hash** (`#c=...`), never in query parameters (`?pass=...`), because URL fragments are never sent to HTTP servers or recorded in server access logs. See `encodeInvite()` / `decodeInvite()` in [examples/playground/src/lib/session.ts](../examples/playground/src/lib/session.ts) for a ready-to-copy base64url JSON helper.

### Page reload (`F5`) & `bfcache`

- Do **not** call `room.leave()` on `pagehide` — `joinRoom()` already hooks `pagehide` to send a best-effort goodbye and persist a one-time Lamport reclaim preimage to `sessionStorage` so refreshing the tab immediately evicts the old ghost session.
- If your page supports restoring from browser `bfcache` (`window.addEventListener('pageshow', (e) => { if (e.persisted) reconnect() })`), re-create the room when `e.persisted` is `true` because WebRTC peer connections are closed when a page enters `bfcache`.

### Reading departing peer state in `onPeerLeave`

Because `room.onPeerLeave` invokes listeners in registration order, always register your `room.onPeerLeave(...)` callback **before** calling `createPeerState(room, ...)` if you want to read `peerState.get(peerId)` for the departing peer. Alternatively, inspect `prev` inside `peerState.onChange((peerId, _next, prev, reason) => { if (reason === 'leave') ... })`.

---

## See also

- [Guide](./guide.md) — progressive walkthrough of rooms, channels, state, RPC, blobs, and identity
- [API Reference](./api.md) — complete signatures and option defaults across all 18 subpaths
- [Behavior & Security Spec](./behavior.md) — wire protocol, cryptographic details, limits, and edge cases
- [Security Policy](../SECURITY.md) — threat model, guarantees, residual risks, and `v0.7` → `v0.8` migration notes
