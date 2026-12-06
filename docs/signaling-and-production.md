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
import { joinRoom } from '@dimchansky/meshpost/room'
import { publicSignaling } from '@dimchansky/meshpost/public'

const room = joinRoom('match-42', {
  password: 'shared-secret-passphrase',
  signaling: publicSignaling({
    // Optional: 1..8 fast-path WS relays; rejected/unreachable URLs close silently with zero reconnect storm
    wsUrls: ['wss://meshpost-ws-relay.example.workers.dev/ws'],
    // Hide room topic/tag correlation on shared relays (requires room password)
    privateTopic: true,
    // Observe individual transport health ('ws' | 'mqtt' | 'nostr' | 'tabs')
    onTransportChange(event) {
      // event: { transport, url?, state, reason? }
      console.log(event.transport, event.state, event.reason ?? '')
    }
  })
})
```

### Understanding `onTransportChange` and `reason`

- `publicSignaling()` suppresses per-transport `'signaling-error'` as long as any sibling transport is `'online'` or `'connecting'` (for example, corporate Wi-Fi blocking MQTT ports while port-443 Nostr or `wsUrls` connects).
- Per the **WHATWG WebSocket specification**, browsers intentionally hide HTTP upgrade status codes (such as `403` origin rejections) and TLS handshake details behind opaque close code `1006`. Client-side handshake timeouts (`'WebSocket signaling handshake timed out'`) and non-`1006` numeric close codes (such as `1013` try-again-later) are surfaced in `event.reason`.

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

### Password encryption & `privateTopic`

When `joinRoom(name, { password })` is set:

- `mqttSignaling()`, `nostrSignaling()`, and `wsSignaling()` (unless `encrypt: false` for plain HTTP LAN testing) derive keys via `PBKDF2-HMAC-SHA256` (`100,000` iterations) + `HKDF-SHA256` and end-to-end encrypt every signaling envelope with `AES-256-GCM`, bound with transport/room/recipient AAD and `±60 s` replay protection.
- By default (`privateTopic: false`), a peer entering the wrong password still lands on the same hashed room topic and receives an immediate `'decrypt-failed'` event via `room.onError()`.
- With `privateTopic: true`, the MQTT topic, Nostr `#t` tag, and WS room key are derived cryptographically from `password`, hiding room activity on shared relays (wrong passwords silently land in an empty room instead of emitting `'decrypt-failed'`).

---

## 4. Offline manual exchange (`manualSignaling`)

For zero-network environments, `manualSignaling(onOutgoing)` produces JSON envelopes that two users exchange over any trusted text/QR channel:

```ts
import { joinRoom } from '@dimchansky/meshpost/room'
import { manualSignaling } from '@dimchansky/meshpost/manual'

const manual = manualSignaling((toPeerId, replyJson) => {
  console.log(`Send this reply to ${toPeerId}:`, replyJson)
})

const room = joinRoom('offline-room', {
  password: 'optional-passphrase',
  signaling: manual.signaling
})

// 1. Peer A copies manual.contact() and sends it to Peer B.
// 2. Peer B calls manual.accept(peerAContact), triggering onOutgoing with an offer/reply JSON.
// 3. Peer A calls manual.accept(peerBReply), completing the WebRTC handshake.
```

---

## 5. NAT traversal, TURN, and edge workers

Meshpost uses Cloudflare and Google public STUN servers (`defaultIceServers`) automatically, which connect most peers directly. For symmetric NATs and strict corporate/mobile firewalls, provide short-lived TURN credentials via `fetchTurnCredentials()` and `turnConfig`:

```ts
import { joinRoom } from '@dimchansky/meshpost/room'
import { fetchTurnCredentials } from '@dimchansky/meshpost/turn'
import { publicSignaling } from '@dimchansky/meshpost/public'

const turnConfig = await fetchTurnCredentials('https://turn.example.workers.dev', {
  accessKey: 'shared-access-key',
  timeoutMs: 5_000
})

const room = joinRoom('team-call', {
  password: 'secret',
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
  import { joinRoom } from '@dimchansky/meshpost/room'
  import { publicSignaling } from '@dimchansky/meshpost/public'
  import { createCodecChannel, textCodec } from '@dimchansky/meshpost/channel'

  const room = joinRoom('lobby', { password: 'secret', signaling: publicSignaling() })
  const chat = createCodecChannel(room, 'chat', textCodec, { delivery: 'reliable' })
</script>
```

See the complete runnable file in [examples/minimal-chat.html](../examples/minimal-chat.html).

### Headless Node.js 22+, Bun, and Deno

Inject a userland `RTCPeerConnection` (such as `werift` or `@roamhq/wrtc`) — and optionally a custom `WebSocket` constructor — without mutating `globalThis`:

```ts
import { RTCPeerConnection } from 'werift'
import { joinRoom } from '@dimchansky/meshpost/room'
import { wsSignaling } from '@dimchansky/meshpost/ws'

const room = joinRoom('game-1', {
  password: 'secret',
  RTCPeerConnection,
  signaling: wsSignaling('wss://relay.example/ws') // Node 22+, Bun & Deno include global WebSocket
})
```

See the complete runnable bot with `createIdentity({ extractable: false })`, chat echo, and RPC `ping` in [examples/headless-bot.mjs](../examples/headless-bot.mjs).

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

Store room credentials in the URL **hash** (`#c=...`), never in query parameters (`?pass=...`), because URL fragments are never sent to HTTP servers or recorded in server access logs. See `encodeInvite()` / `decodeInvite()` in [examples/playground/session.js](../examples/playground/session.js) for a ready-to-copy base64url JSON helper.

### Page reload (`F5`) & `bfcache`

- Do **not** call `room.leave()` on `pagehide` — `joinRoom()` already hooks `pagehide` to send a best-effort goodbye and persist a one-time Lamport reclaim preimage to `sessionStorage` so refreshing the tab immediately evicts the old ghost session.
- If your page supports restoring from browser `bfcache` (`window.addEventListener('pageshow', (e) => { if (e.persisted) reconnect() })`), re-create the room when `e.persisted` is `true` because WebRTC peer connections are closed when a page enters `bfcache`.

### Reading departing peer state in `onPeerLeave`

Because `room.onPeerLeave` invokes listeners in registration order, always register your `room.onPeerLeave(...)` callback **before** calling `createPeerState(room, ...)` if you want to read `peerState.get(peerId)` for the departing peer. Alternatively, inspect `prev` inside `peerState.onChange((peerId, _next, prev, reason) => { if (reason === 'leave') ... })`.

---

## See also

- [Guide](./guide.md) — progressive walkthrough of rooms, channels, state, RPC, blobs, and identity
- [API Reference](./api.md) — complete signatures and option defaults across all 17 subpaths
- [Behavior & Security Spec](./behavior.md) — wire protocol, cryptographic details, limits, and edge cases
