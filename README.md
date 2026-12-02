# Meshpost

Meshpost connects a small room of browsers in a WebRTC full mesh. Send a binary packet to everyone or address one peer. Each pair has an ordered reliable channel and an unordered channel with zero retransmissions. Once connected, two participants can keep talking after the first participant leaves or discovery goes offline.

The client is TypeScript, exports ES modules and has no runtime dependencies. The browser supplies ICE, DTLS and SCTP. Node.js is used to build the example and run tests.

## Quick start (any two browsers)

From the repository root, using Node.js 22+ and npm:

```sh
npm ci
npm run demo:tabs
```

Open the printed address (for example `http://127.0.0.1:4173`) in two tabs or in **two different browsers** (e.g. Chrome and Safari/Firefox, or an incognito window), enter the **same room name**, and click **Join room**.

- Discovery works automatically across tabs, profiles, and different browsers.
- Application packets (pointers and chat messages) travel peer-to-peer over WebRTC — stopping the dev server does not disconnect existing peers.
- Public STUN servers (`defaultIceServers`) and automatic local loopback fallback are built in, so no ICE configuration or device checkboxes are required.
- To test from another device on the same LAN, start with `HOST=0.0.0.0 npm run demo:tabs` and open your machine's LAN address.

## Standalone single-file HTML (zero server)

```sh
npm run demo
```

Open **dist/playground.html** directly in two tabs, in **two different browsers** (e.g. Chrome and Safari/Firefox), or on **two different computers** (`file://`). Enter the **same room name** and click **Join room** on both.

- By default, `dist/playground.html` uses `mqttSignaling()` over public MQTT-over-WebSocket relays for zero-backend discovery, then switches to direct peer-to-peer WebRTC data channels.
- Once connected, stopping discovery or closing the first participant does not disrupt other connected pairs.
- For completely offline / air-gapped manual code exchange with zero network requests, open `dist/playground.html#mode=manual`.

If you host `dist/playground.html` on any plain static HTTPS server (without `/events`), it falls back cleanly to `BroadcastChannel` discovery for same-browser tabs, or you can pass `#relay=wss://...` / `#mode=manual`.

## Use the library

Run `npm run build` and import from the generated ES module. Inside a consuming project that installs this repository as a local package, use `@dimchansky/meshpost` as the module specifier.

```ts
import { createChannel, joinRoom, mqttSignaling } from './dist/index.js'

const room = joinRoom('arena', {
  appId: 'my-game',
  password: 'optional-shared-secret',
  signaling: mqttSignaling()
})

room.onPeerJoin((id) => console.log('Connected', id))
room.onPeerLeave((id) => console.log('Disconnected', id))

// Optional: multiplex named logical channels over the room's reliable/unreliable links
const snapshots = createChannel(room, 'snapshot', { delivery: 'unreliable' })
const commands = createChannel(room, 'command', { delivery: 'reliable' })

const unsubscribe = commands.onPacket((from, bytes) => {
  console.log('Command from', from, bytes.byteLength)
})

function publishSnapshot(snapshot: Uint8Array) {
  return snapshots.send(snapshot)
}

function sendCommand(to: string, command: Uint8Array) {
  return commands.send(command, { to }).get(to)
}

// During application teardown:
window.addEventListener(
  'pagehide',
  () => {
    unsubscribe()
    room.leave()
  },
  { once: true }
)
```

By default, `joinRoom()` uses `defaultIceServers` (Cloudflare and Google public STUN) with a soft ICE gathering cap (`iceGatheringTimeoutMs`, default 2.5 s) so offline or unreachable STUN servers never stall connections. For production deployments behind strict symmetric NATs or corporate firewalls, append your TURN servers via `turnConfig: [...]` or override `rtcConfig: { iceServers: [...] }`.

Zero-backend signaling across different browsers and networks is also built in via `mqttSignaling({ urls?, appId?, password? })`, which connects to multiple public MQTT-over-WebSocket brokers (`defaultMqttRelays`) in parallel with optional AES-256-GCM handshake encryption.

The packet limit is **16 KiB**. A send returns a per-recipient result immediately, and `room.onDrain` notifies when a buffered channel drops below its low-water mark. Applications decide whether to skip a snapshot, retry a reliable command, or wait for an application-level acknowledgement. [Room behavior and wire protocol](docs/behavior.md)

## Project layout

| Path                   | Purpose                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `src/`                 | Room lifecycle, data channels and replaceable signaling adapters |
| `examples/playground/` | Interactive demo source                                          |
| `examples/build.mjs`   | Bundles the playground into one portable HTML file               |
| `examples/serve.mjs`   | Zero-dependency local dev server with SSE signaling relay        |
| `tests/`               | Browser behavior tests against real WebRTC data channels         |
| `dist/`                | Generated ES modules, declarations and optional standalone demo  |

## Run the tests

```sh
npm ci
npx playwright install chromium
npm test
```

To use an installed Google Chrome instead, run `MESHPOST_CHROME_CHANNEL=chrome npm test`. The suite tests real WebRTC data channels across tabs, isolated browser profiles, signaling outages, lost offers/answers, unreachable STUN servers, and standalone `file://` manual exchange with zero HTTP/WebSocket requests.
