# ADR-0002: Camera Video (`createCamera`) and Per-Link Video Quality

- **Status:** Proposed (Stage 0 browser spike pending; it may revise §1)
- **Date:** 2026-12-10

## Context

`Room` already carries video. It has:

- `addStream(stream, { tag })`, `removeStream()`, `replaceStreamTrack()` (hot swap without renegotiation);
- `onPeerStream` / `onPeerStreamEnd`;
- automatic unpublishing of a track the browser ends.

[voice-and-media.md §6](../voice-and-media.md) shows camera and screen sharing done by hand on top of it. What an application still has to write itself, and easily gets wrong:

1. **A camera lifecycle.**
   - Capture with `getUserMedia`, including its errors.
   - Release the device so the OS indicator goes out.
   - Choose a device, hot-switch it, flip front/back on phones.
   - React to an unplugged camera or a camera taken by another app.
   - Collect the peers' camera streams.

   `createVoice()` does all of this for the microphone. Nothing does it for the camera.

2. **Video quality control.** The library never calls `RTCRtpSender.setParameters()`, so every video sender runs at the browser's default ceiling. In a full mesh each peer encodes and sends its camera once per receiver.
   - Each link already has its own congestion control: one `RTCPeerConnection` per peer, each adapting to its own path.
   - What is missing is (a) a user-chosen ceiling, and (b) sending only what the receiver displays. A small tile does not need 720p, and a hidden tile needs nothing.

Screen sharing comes later. It differs from the camera in its source:

- it captures with `getDisplayMedia` and needs a user gesture;
- it has no device list;
- the browser's "Stop sharing" button ends it;
- it may carry audio;
- it favours sharp text (`contentHint: 'detail'`).

Transport and per-link quality are shared with the camera.

## Decision

### 0. A browser capability spike comes first

Several `setParameters()` behaviours decide the failure semantics below. Measure them before building on them, in Chromium and Firefox in CI and in Safari by hand:

- calling it before negotiation completes;
- whether parameters survive `replaceTrack`, an inbound renegotiation, and sender reuse;
- support for `encodings[].active`, `scaleResolutionDownBy` and `maxBitrate`;
- how faithfully `getParameters()` reads values back.

Record the results in this ADR.

### 1. Room: per-link video encodings (internal)

- **The public `Room` interface does not change** (per ADR-0001). Encodings sit behind `RoomInternals`, like `getRoomRemoteStreams`:

  ```ts
  /** @internal */
  interface VideoEncoding {
    maxBitrate?: number // bits per second
    scaleResolutionDownBy?: number // ≥ 1
    active?: boolean // false: keep the sender negotiated, send no frames
  }
  setRoomStreamEncoding(room, stream, encoding) // default for every link
  setRoomStreamEncoding(room, stream, encoding, { to }) // per-link override
  ```

  These become public only if a second user needs them, for example an app publishing its own video.

- **Effective encoding** is the most restrictive of the default and the override:
  - the lowest `maxBitrate`;
  - the highest `scaleResolutionDownBy`;
  - `active` only when both are active.

  Overrides exist only for joined peers. They are cleared when the peer leaves and when the stream is removed, and are bounded by the roster.

- **Validation:**
  - `maxBitrate` is a finite integer in `[30_000, 20_000_000]`;
  - `scaleResolutionDownBy` is in `[1, 16]`;
  - anything else is a `TypeError`.

  Audio senders are never touched.

- **Applying, on each PeerLink's serialized media queue:**
  - `getParameters()` → write the **complete** encoding → `setParameters()`.
    - These run synchronously in one task, because an `await` in between invalidates the `transactionId`.
    - Each `setParameters()` is awaited before the next one.
    - Absent fields are deleted. `scaleResolutionDownBy` defaults to 1 and `active` to `true`, so a reused sender never keeps the last stream's values. Example: a screen share reusing an m-section that the camera left at `active: false`.
  - Encodings are applied when a sender is attached, reused or replaced, before its direction turns `send`. They are also re-applied when the desired encoding changes.
  - **Desired values are compared with a per-sender record of what was last applied** (`WeakMap<RTCRtpSender, AppliedEncoding>`), never with a `getParameters()` read-back. Browsers normalise values, so a read-back would re-plan forever. The record is dropped on detach.
  - Encodings stay **out of `DesiredStream`**. `LocalSenders` compares the desired streams by identity; a per-peer object rebuilt each pass would break that comparison and its pass bound. Encodings are compared by value in a separate step. "Encoding differs from applied" counts as pending work, so a change made during an `await` is picked up by the next pass.
- **Failures are not fatal.** Encoding is about quality, not confidentiality, so failing closed buys nothing. A rejection does **not** drop the link: data channels and audio keep working. Instead:
  1. the link reports `onError('encoding-unsupported')` once (a new code);
  2. it drops the offending field from a per-link capability set;
  3. it retries without that field.

  `'media-error'` stays reserved for sender add, remove and replace.

- **0-RTT (open rooms).** Video attached to the initial offer runs at browser defaults until the first encoding pass after the link is up. This is harmless and documented. Whether `addTransceiver(track, { sendEncodings })` is reliable enough to set the encoding earlier is a Stage 0 question.
- **Not simulcast.** Simulcast lets an SFU forward different layers to different receivers. In a mesh every receiver already has its own sender, so a per-link `scaleResolutionDownBy` gives the same result with one encode per link.
- **Not included:** `degradationPreference` and `maxFramerate`. The camera does not need them, browser support is uneven, and `track.contentHint` (`'motion'` for the camera, `'detail'` for a screen) is the portable lever.

### 2. `createCamera(room, options)`

```ts
type CameraStatus = 'off' | 'requesting' | 'live' | 'error'
type CameraQuality = 'auto' | '360p' | '720p' | '1080p'

const camera = createCamera(room, {
  quality: 'auto', // default
  deviceId: saved ?? null, // or facingMode: 'user' | 'environment'
  fallbackToDefaultOnNotFound: true,
  streamTag: 'camera', // default
  to: peerId, // optional, same rules as createVoice({ to })
})

await camera.startCamera() // 'requesting' → 'live' | 'error'
camera.stopCamera() // unpublish + track.stop(): the OS indicator goes out
await camera.toggleCamera()
await camera.switchDevice(deviceId)
await camera.flip() // front ↔ back; rejects with one camera, camera stays live
await camera.setQuality('720p')
await camera.listVideoInputs()
camera.onVideoInputsChange(fn, { signal })

camera.setPeerView(peerId, { width, height } | null) // what I display of that peer's camera
camera.getSnapshot(): CameraSnapshot
camera.onChange(fn, { signal })
camera.close()

const detach = attachVideo(videoEl, stream) // muted, playsInline, autoplay, play(); detach() clears srcObject
```

```ts
interface CameraSnapshot {
  readonly status: CameraStatus
  readonly error: CameraError | null // may be set while 'live' (e.g. a failed switch)
  readonly stopReason: 'stopped' | 'ended' | null
  readonly interrupted: boolean // track muted by the OS/browser: frames frozen
  readonly deviceId: string | null
  readonly facingMode: 'user' | 'environment' | null
  readonly quality: CameraQuality
  readonly settings: { width: number; height: number; frameRate: number } | null
  readonly localStream: MediaStream | null // my capture; new identity on every track swap
  readonly remote: readonly { peerId: string; stream: MediaStream }[]
}
```

- **Two states.**
  - The camera has no soft mute. A disabled video track keeps the device and its indicator on while peers see black.
  - `stopCamera()` always releases the hardware.
  - The camera sends video only; the microphone stays with `createVoice()`.
- **Receive side.** `createCamera` is also what a peer _without_ a camera uses to get `remote` and to send views. Nothing is captured until `startCamera()`.
- **Concurrency.** Voice's contract applies: commands record intent, and one loop acquires. A failed live switch keeps the old device live and sets `error`. Overlapping `startCamera` / `stopCamera` / `switchDevice` / `flip` / `setQuality` calls settle to the last intent.
- **Track `mute` / `unmute`** (iOS backgrounding, a camera taken by another app) sets `interrupted`. The UI can then show a frozen frame as paused. The track is not stopped.
- **Quality presets** are user-facing ceilings:

  | Preset  | Capture (ideal) | `maxBitrate`                                 |
  | ------- | --------------- | -------------------------------------------- |
  | `360p`  | 640×360 @ 30    | 600 kbps                                     |
  | `720p`  | 1280×720 @ 30   | 1.5 Mbps                                     |
  | `1080p` | 1920×1080 @ 30  | 3 Mbps                                       |
  | `auto`  | 1280×720 @ 30   | none; each link's congestion control decides |
  - The numbers are internal constants, tuned in e2e.
  - `setQuality()` uses **one path**: acquire a new track with the new constraints, then `replaceStreamTrack()`, the same as `switchDevice()`. There is no `applyConstraints()`: it does not reject for `ideal`, it behaves unevenly on iOS, and it would bypass Room's convergence.

- **No uplink budget.** Each link's congestion control lowers that link when its path cannot carry the load, and the user picks the ceiling. Links do not coordinate, so they compete on a thin uplink. If measurements show calls of four or more people starving, a budget can be added inside `createCamera` without changing the API.
- **Device switching.**
  - `switchDevice()` opens the new device first. On `NotReadableError` (the device cannot be opened twice) it stops the old track and retries.
  - `flip()` always stops first, because phones rarely open both cameras.
  - If acquiring fails, the helper reopens the previous device. If that fails too, it unpublishes and sets `'error'`, so peers never see a frozen frame from a stopped track: `track.stop()` fires no `ended`.
  - Labels and ids need a granted permission, as for the microphone.
- **Preview mirroring** is the app's choice. Mirror the preview unless `facingMode === 'environment'`. Desktop cameras report no `facingMode` (`null`).

### 3. Peer views (viewer-driven per-link quality)

- **Messages.** A viewer sends `{ streamTag, stream id, seq, width, height } | null` to the sender over the helper's codec channel `meshpost/video-view`.
  - `width` and `height` are quantised on the viewer: the long and short edges in device pixels are rounded up to a few buckets (180, 360, 540, 720, 1080, then "full").
  - The channel is reliable and authenticated. In protected rooms it runs only after mutual auth.
  - The stream tag and stream id let a future screen share be viewed independently of the camera, for example a camera thumbnail next to a fullscreen screen.
- **Sender rule.** For each link it computes the **cover-fit** factor against the _current_ `getSettings()`, comparing long edge to long edge and short edge to short edge, so phone rotation does not matter:
  - the factor is `min(srcLong / viewLong, srcShort / viewShort)`, never below 1;
  - it is quantised to {1, 1.5, 2, 3, 4, 6, 8} with hysteresis, so an encoder reconfiguration (often a keyframe) happens only on a real change;
  - `null` maps to `active: false`.

  With a bitrate preset, `maxBitrate` scales by the same pixel ratio, with a floor. Under `auto` only the resolution scales.

- **Safety.**
  - A view can only **lower** its own link; the preset stays the upper bound. Values outside `[16, 8192]`, a stale `seq`, or an unknown stream are dropped.
  - Views are coalesced: only the latest per peer and stream is applied, at most once per 250 ms. So a flapping viewer costs at most 4 reconfigurations per second on its own link.
  - State is one entry per joined peer and stream, cleared when the peer leaves.
- **No sticky "hidden" state.** Views belong to a stream id. A new camera stream starts every link at the preset, and viewers re-send their view on `onPeerStream`. So a viewer whose tile was removed cannot freeze a restarted camera at `active: false`.
- **Privacy.** Views reveal to the sender a coarse tile tier and whether the viewer shows them at all (hidden or enlarged). They are quantised so they reveal no exact size or `devicePixelRatio`. This leak is listed in SECURITY.md.

### 4. Internal shape, ready for screen sharing

- `src/camera.ts` is the facade.
- A source-independent core (status and intent loop, publish/unpublish, `ended` / `mute` handling, presets, views) sits beside it. It is internal and not in GLOSSARY.md until `createScreenShare()` becomes its second user.
- The camera supplies the acquire step (`getUserMedia`, `contentHint: 'motion'`).
- Screen sharing will supply `getDisplayMedia` and `contentHint: 'detail'`.

## Alternatives considered

- **Uplink budget.** Rejected for now (see §2). Browsers expose no reliable uplink estimate, and per-link congestion control plus a ceiling covers the common case.
- **Simulcast.** Rejected: there is no SFU to pick layers (see §1).
- **Soft-off camera (`track.enabled = false`).** Rejected: the indicator stays on and peers see black.
- **Public `room.setStreamEncoding()`.** Rejected for now, per ADR-0001. One user (the camera helper) is a hypothetical seam.
- **`applyConstraints()` for quality changes.** Rejected: it does not reject for `ideal`, it is uneven across browsers, and it bypasses convergence.
- **A failed `setParameters()` drops the link.** Rejected: one unsupported field would loop reconnects and cut messaging.
- **Library-rendered `<video>` elements.** Rejected: placement is the app's UI. `attachVideo` covers the browser quirks.
- **View hints inside PeerLink's media control frames.** Rejected: those frames are about SDP convergence. A helper channel is equally authenticated and leaves `PeerLink` unchanged.

## Consequences

- **Public API:**
  - new: `createCamera`, `attachVideo` and the camera types;
  - `Room` gains one error code, `'encoding-unsupported'`; its interface is otherwise unchanged;
  - `GLOSSARY.md` gains _Camera_ and _Peer view_.
- **Internal:**
  - `RoomInternals` gains per-link encodings;
  - `LocalSenders` gains an encoding step with an applied-record.
- **Security:**
  - The camera is published only through `addStream`, so it is never sent before mutual auth in protected rooms.
  - E2e checks the fail-closed rule. On WebKit, Linux CI sends no video RTP, so there it can prove only the absence of video.
  - Views can only reduce what a link sends. The tile-tier leak is documented.
- **Tests:**
  - **Unit:** fake `getUserMedia`, tracks and senders cover the intent loop, errors, presets, switch and flip fallbacks, `ended` / `mute`, view clamping, quantising and coalescing, the applied-record, and the capability set.
  - **Encoding and view e2e:** use `canvas.captureStream()` instead of `getUserMedia`, so they run on Chromium **and Firefox**. They assert the real effect through `getStats` `outbound-rtp` (`frameWidth`, `bytesSent` stalling under `active: false`), not through `getParameters()`. The Firefox CI job gains this spec.
  - **Lifecycle e2e:** Chromium's fake camera.
- **Limits:** voice, camera and a future screen with audio come to 4 of the 16 tracks allowed per peer (`maxTracksPerPeer`).

## Implementation stages

Each stage ends with: critic review, fixes, the full local suite, commit, push, and green CI.

0. **Browser spike** (§0). Results go into this ADR, and §1's semantics are adjusted to them.
1. **Room encodings, internal** (§1): validation, the applied-record, write-complete on attach/reuse/replace, non-fatal failures, unit tests and Chromium + Firefox `getStats` e2e.
2. **`createCamera` without views** (§2): the intent loop, errors, presets, devices, switch and flip with fallbacks, `interrupted`, `remote`, `attachVideo`, plus fail-closed e2e on all browsers.
3. **Peer views** (§3): the channel, quantising, clamping, coalescing, per-stream state, e2e.
4. **Docs:** `voice-and-media.md`, `api.md`, `SECURITY.md` (the view leak), `GLOSSARY.md`, `CHANGELOG.md`.

The playground (video in tiles, enlarging to part of the screen or to fullscreen) is a separate branch after this one.
