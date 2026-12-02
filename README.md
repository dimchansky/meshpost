# Meshpost

Meshpost connects a small room of browsers in a WebRTC full mesh. Send a binary packet to everyone or address one peer. Each pair has an ordered reliable channel and an unordered channel with zero retransmissions. Once connected, two participants can keep talking after the first participant leaves or discovery goes offline.

The client is TypeScript, exports ES modules and has no runtime dependencies. The browser supplies ICE, DTLS and SCTP. Node.js is used to build the example and run tests.

## Try it with just two browsers

From the repository root, using Node.js 22+ and npm:

```sh
npm ci
npm run demo
```

Open **dist/playground.html** directly in Chrome. The HTML contains its CSS, JavaScript and library. You can copy that one file to a second computer. No server starts, and the default ICE configuration contacts no third-party service.

1. Open the file in two browser profiles or on two computers on the same LAN. Enter the **same room name**, choose **Manual exchange**, then **Join room** on both. When using two profiles on one machine, check **Both browsers are on this device** before joining.
2. Copy **Your contact** from A into **Incoming contact or reply** on B and click **Apply connection text**.
3. Copy B's **Reply to send** to A and apply it. Continue alternating the newest replies until both show **Connected peers: 1**. Copy the whole JSON field. A short introduction may precede the longer SDP offer and answer. Each attempt in this demo allows three minutes.
4. Move the pointer in the field and send a chat message. Pointer positions use unreliable packets. Chat uses the reliable channel. The local chat counter reports how many channels accepted a send.
5. For a third independent browser, connect all three pairs: A–B, A–C and B–C. Choose the matching **Outgoing recipient** when exchanging replies. Close A, then send another chat message from B to C.

A room name selects a namespace. A link to the page alone cannot introduce two independent devices in manual mode. Exchange the connection text privately with the intended peer. It contains connection addresses and a DTLS fingerprint.

**Across the internet:** Open **ICE servers** before joining. Supply a JSON array of ICE servers you control or are authorized to use. For example, the shape of one TURN entry is `[{"urls":"turns:turn.example.org:5349","username":"user","credential":"temporary-password"}]`. Use actual credentials issued for your service. STUN helps discover a direct route. Some pairs require TURN to relay traffic for the duration of their connection. A successful same-machine test does not establish internet reachability.

## Automatic discovery in local tabs

```sh
npm run demo:tabs
```

Open the printed loopback address, choose **Local tabs**, join, and click **Open another participant**. Join the same room in that tab. A third tab works the same way. All tabs must share the origin and browser storage partition. The optional development HTTP server serves only the HTML. BroadcastChannel exchanges introductions and SDP; data packets travel over WebRTC. To use your existing static host, serve the same generated HTML over HTTPS.

If a room stays empty, confirm the room and discovery mode match and inspect the ICE options. Some environments block multicast DNS or local network access, and independent browser profiles have separate BroadcastChannels. In Chrome, `chrome://webrtc-internals` shows connection state and candidate pairs. For disconnected routes, retry with working ICE servers. Manual setup codes can expire: exchange the newest reply for the correct recipient.

## Use the library

Run `npm run build` and import from the generated ES module. Inside a consuming project that installs this repository as a local package, use `@dimchansky/meshpost` as the module specifier.

```ts
import { joinRoom, tabSignaling } from './dist/index.js'

const room = joinRoom('arena', { signaling: tabSignaling() })

room.onPeerJoin((id) => console.log('Connected', id))
room.onPeerLeave((id) => console.log('Disconnected', id))
const unsubscribe = room.onPacket((from, bytes, delivery) => {
  console.log(from, delivery, bytes.byteLength)
})

function publishSnapshot(snapshot: Uint8Array) {
  return room.send(snapshot)
}

function sendCommand(to: string, command: Uint8Array) {
  return room.send(command, { to, delivery: 'reliable' }).get(to)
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

The packet limit is **16 KiB**. A send returns a per-recipient result immediately. Applications decide whether to skip a snapshot, retry a reliable command, or wait for an application-level acknowledgement. [Room behavior and wire protocol](docs/behavior.md)

## Project layout

| Path                   | Purpose                                                          |
| ---------------------- | ---------------------------------------------------------------- |
| `src/`                 | Room lifecycle, data channels and replaceable signaling adapters |
| `examples/playground/` | Interactive demo source                                          |
| `examples/build.mjs`   | Bundles the playground into one portable HTML file               |
| `examples/serve.mjs`   | Optional loopback-only static file server for local tabs         |
| `tests/`               | Browser behavior tests against real WebRTC data channels         |
| `dist/`                | Generated ES modules, declarations and optional standalone demo  |

## Run the tests

```sh
npm ci
npx playwright install chromium
npm test
```

To use an installed Google Chrome instead, run `MESHPOST_CHROME_CHANNEL=chrome npm test`. The suite starts a temporary static fixture for the local-tab cases. The manual test opens the HTML as a file in independent browser profiles, exchanges connection text and checks that no HTTP or WebSocket requests occur. The suite uses ordinary Chromium WebRTC settings and no TURN server.
