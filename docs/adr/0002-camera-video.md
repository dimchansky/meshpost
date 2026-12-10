# ADR-0002: Camera Video (`createCamera`) and Per-Link Video Quality

- **Status:** Accepted (implemented in stages 0–5; §0 holds the measured browser behaviour)
- **Date:** 2026-12-10

## Context

`Room` already carries video. It has:

- `addStream(stream, { tag })`, `removeStream()`, `replaceStreamTrack()` (hot swap without renegotiation);
- `onPeerStream` / `onPeerStreamEnd`;
- automatic unpublishing of a track the browser ends.

Before this ADR, applications did camera and screen sharing by hand on top of it (as [voice-and-media.md §7](../voice-and-media.md#7-custom-mediastreams-screen-sharing--custom-media) still shows for custom media). What an application still has to write itself, and easily gets wrong:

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

### 0. Measured browser behaviour (Stage 0)

Measured on 2026-12-10 with two manual spikes in `tests/spike/`. They assert nothing and only log a report per engine.

- `encoding2.spike.mjs` runs each behaviour on a fresh pair of loopback `RTCPeerConnection`s. Rates are taken over a 2–4 s window after a 12 s ramp-up, with an uncapped control. Its source is a high-motion 1280×720 `canvas.captureStream()`.
- `encoding.spike.mjs` runs the first pass: many behaviours on one sender, so later steps inherit earlier state. It is used here only for the rows marked ¹.

The engines are Chrome 158 (system install), Playwright 1.56.1 Firefox 142 and Playwright 1.56.1 WebKit 26.0, all on macOS. Playwright WebKit stands in for Safari; real Safari, and iOS Safari above all, is checked by hand once the camera works end to end. To run:

```sh
MESHPOST_CHROME_CHANNEL=chrome npx playwright test -c tests/spike/playwright.config.mjs --browser=chromium
npx playwright test -c tests/spike/playwright.config.mjs --browser=firefox
npx playwright test -c tests/spike/playwright.config.mjs --browser=webkit
```

| Behaviour                                                                                   | Chrome                                       | Firefox                    | WebKit                                                                                 |
| ------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------- |
| Sustained rate with **no `maxBitrate`** (control)                                           | 597 kbps, 320×180                            | 2611 kbps, 960×540         | 1615 kbps, 640×360                                                                     |
| `maxBitrate` 300k / 1.5M                                                                    | 300 / 1504 kbps                              | 297 / 1516 kbps            | 282 / 1425 kbps                                                                        |
| `maxBitrate` **20M**                                                                        | **11.2 Mbps, 1280×720**                      | 2.45 Mbps (as the control) | **9.3 Mbps, 1280×720**                                                                 |
| A deleted `maxBitrate`                                                                      | cleared (604 kbps)                           | cleared (468 kbps)         | **kept at 300k**                                                                       |
| `scaleResolutionDownBy: 2` after ramp-up                                                    | 160×90 (≤ half)                              | 480×270 (half of 960×540)  | 160×90 (≤ half)                                                                        |
| `active: false`, then `true`                                                                | 0 kbps, then resumes at the earlier size     | same                       | same                                                                                   |
| Answerer: `addTrack()` onto an offered transceiver, before `createAnswer()`                 | `encodings[0]` exists; set works and is kept | same                       | **`encodings` is empty**: nothing can be set until the answer is applied               |
| `setParameters()` in `have-local-offer` / `have-remote-offer`                               | works                                        | works                      | works                                                                                  |
| … then rollback                                                                             | parameters are kept (not rolled back)        | kept                       | kept                                                                                   |
| Reuse exactly as `reuseSender()` does it, from a sender left at `active: false`, scale 4    | **keeps both: sends nothing**                | same                       | same                                                                                   |
| `addTrack()` taking over a never-sent transceiver whose sender had `active: false`, scale 4 | **takes over, keeps both: sends nothing**    | same                       | same                                                                                   |
| ¹ Replacing `encodings` with new objects                                                    | accepted                                     | accepted                   | rejects (`InvalidModificationError`), probably because of the read-only `rid` / `ssrc` |
| ¹ Two overlapping `setParameters()`                                                         | **second rejects** (`InvalidStateError`)     | both apply                 | both apply                                                                             |
| ¹ Kept across `replaceTrack()` and renegotiation in either direction                        | kept                                         | kept                       | kept                                                                                   |
| ¹ A task between `getParameters()` and `setParameters()`                                    | accepted                                     | accepted                   | accepted                                                                               |
| ¹ `scaleResolutionDownBy` read back                                                         | exact (1.5)                                  | exact                      | exact                                                                                  |
| ¹ `maxFramerate: 10`                                                                        | 10 fps                                       | 10 fps                     | about 25–30 fps (not enforced), never cleared                                          |

What follows for §1:

- **`maxBitrate`, `scaleResolutionDownBy` and `active` take real effect in all three engines.** Rates and frame sizes were measured, not read back. Bandwidth adaptation can only make frames _smaller_ than `source / scale`, so tests assert `≤`.
- **An explicit `maxBitrate` is not neutral.** In Chrome and WebKit an explicit ceiling _raises_ what a link uses: 20M gave 9–11 Mbps at full 720p, where the control used 0.6–1.6 Mbps. Firefox did not go past its own default. So "no cap" written as a huge value would multiply upload per link in a mesh. Every preset therefore writes a **sane explicit ceiling**; there is no "uncapped" value at all. This also avoids WebKit's deleted-field bug.
- **Parameters stick to the sender through every operation measured.** That covers `replaceTrack()`, renegotiation, rollback, reuse, and `addTrack()` taking over an idle transceiver. A reused or taken-over sender sends **nothing** if the last writer left `active: false`. Writing the complete encoding on attach, reuse and takeover is therefore required for correctness.
- **WebKit has no encodings on an answerer's sender until the answer is applied.** Applying must wait for a non-empty `encodings` and retry after negotiation.
- **Chrome rejects overlapping calls.** Applies are serialized per sender.
- **Encodings can be set right after `addTrack()` on the offerer, before any offer**, and they survive negotiation. Stage 1's e2e (`tests/lib/video-encoding.spec.mjs`) checks that an open-room link whose video was paused before the link existed sends not one video byte until it is allowed.
- **Reopening the same camera at a larger size while it is open does not work in Chrome** (Stage 2, `tests/spike/same-device.mjs`, fake capture devices). A second `getUserMedia()` asking for 1920×1080 on a camera open at 640×360 got 640×480, and stayed there after the first track was stopped; opened alone it got 1920×1080. Firefox's fake device opened independently (1920×1080). So a quality change on the same camera stops the current track first.
- **Not measured:** ICE restart (expected to keep parameters, like renegotiation), a stopped transceiver (expected to reject; it is classified as dead and not reported, which unit tests cover), and `setParameters()` racing `replaceTrack()` on one sender (avoided by design: per-sender serialization, and a replaced sender is rewritten). The library performs no ICE restart today (a failed link is rebuilt), so none of these is on a path it takes.

### 1. Room: per-link video encodings (internal)

- **Per-link encodings are not public** (per ADR-0001): they sit behind `RoomInternals`, like `getRoomRemoteStreams`. (Stage 5 later added the read-only `room.getVideoStats()` for diagnostics, since generalized to `room.getMediaStats()` with audio.)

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
  - the lowest `maxBitrate` that either sets, else the library default ceiling;
  - the highest `scaleResolutionDownBy`;
  - `active` only when both are active.

  Overrides exist only for joined peers. They are cleared when the peer leaves and when the stream is removed, and are bounded by the roster.
  - Each call **replaces** that default or that override as a whole (a new default without `maxBitrate` drops the previous one); `null` clears it.
  - "Leaves" means every `onPeerLeave`, including a link that dropped and is rebuilt (ICE failure, a media failure). The caller re-applies its overrides in `onPeerJoin`. Until then, and in an open room on a 0-RTT link, the link runs with the default. A per-link `active: false` is therefore a bandwidth control, **not a privacy control**: every joined peer may receive the stream at the default encoding.

- **Validation:**
  - `maxBitrate` is a finite integer in `[30_000, 20_000_000]`;
  - `scaleResolutionDownBy` is in `[1, 16]`;
  - anything else is a `TypeError`.

  Audio senders are never touched.

- **Applying.** One internal helper, `applyEncoding(sender, encoding)`, is the only place that calls `setParameters()`. It **owns a promise chain per sender** (per-link state, bounded by the m-section limit and dropped with the link), so every caller is serialized whatever path it comes from: the media queue, the 0-RTT attach in PeerLink's constructor path, or a view change. Being on the media queue alone is not enough.
  - `getParameters()` → write the **complete** encoding into the returned `encodings[0]` **in place** → `setParameters()`.
    - Mutating in place is required because WebKit rejects new objects.
    - `getParameters()` and `setParameters()` run in one task; the spec allows the `transactionId` to expire.
    - Every field is always written, never deleted:
      - `maxBitrate` gets the preset's ceiling, or the view-scaled value. A sender the library has written and whose new stream asks for nothing (a reused sender) gets the neutral encoding with the library default ceiling `defaultVideoMaxBitrate` (2.5 Mbps, the 720p preset's). A sender the library never wrote (plain `addStream()` video) keeps the browser default;
      - `scaleResolutionDownBy` defaults to 1;
      - `active` defaults to `true`.

      Once written, an encoding never loses its ceiling (§0: a huge ceiling raises usage, and WebKit never clears a deleted one).

  - If `encodings` is empty (WebKit's answerer before the answer, §0), nothing is written yet. The sender stays pending and is applied after the next negotiation completes.
  - Encodings are applied when a sender is attached, reused or taken over by `addTrack()`, and when the desired encoding changes. §0 shows that otherwise a reused sender keeps the last writer's `active: false` and sends nothing. Example: a screen share reusing an m-section that the camera left hidden.
  - **Desired values are compared with a per-sender record of what was last applied successfully** (per link, like the chains), not with a `getParameters()` read-back. A read-back cannot tell an applied value from a stale one that WebKit kept after a delete, nor from a value an in-flight call is about to replace. The record is dropped on detach.
  - Encoding-only passes do not count toward the sender pass limit. One media sync runs at most a few of them (`maxEncodingPassesPerSync`) and then yields: the remaining work is queued behind whatever waits on the RTC queue (offers, answers, renegotiation), so a stream of encoding changes can neither fail convergence nor starve signaling.
  - Encodings stay **out of `DesiredStream`**. `LocalSenders` compares the desired streams by identity; a per-peer object rebuilt each pass would break that comparison and its pass bound. Encodings are compared by value in a separate step. "Encoding differs from applied" counts as pending work, so a change made during an `await` is picked up by the next pass.

- **Failures are not fatal, and never silently sticky.** Encoding is about quality, not confidentiality, so failing closed buys nothing: a rejection does **not** drop the link, and data channels and audio keep working.
  - The sender is marked **failed**, not applied, so the record never claims a value the sender does not run.
  - It is retried on the next natural event: an answer applied, `replaceTrack()`, reuse, or a change of the desired encoding.
  - If the failed write was turning sending back on (`active: false` → `true`), it is retried with a bounded backoff (one try and three retries after 250, 500 and 1000 ms; it stops if the link closes). If still stuck, the link's media fails as `'media-error'` with that reason (link dropped and retried), because a camera that peers can never see again is a correctness failure, not a quality one.
  - The link reports `onError('encoding-failed')` once per link (a new code), unless the transceiver is dead (a peer leaving), which is not an error.
  - `'media-error'` otherwise stays reserved for sender add, remove and replace.

- **0-RTT (open rooms).** The encoding is applied right after `addTrack()` in `attachInitial`, through `applyEncoding`, so it is serialized against every later apply. Per §0 the offerer can set it before any offer and it survives negotiation. Stage 1's e2e checks that the first frames are capped.
- **Not simulcast.** Simulcast lets an SFU forward different layers to different receivers. In a mesh every receiver already has its own sender, so a per-link `scaleResolutionDownBy` gives the same result with one encode per link.
- **Not included:** `degradationPreference` and `maxFramerate`. The camera does not need them. WebKit does not enforce `maxFramerate` and never clears it (§0). The effect of `degradationPreference` was not measured. `track.contentHint` (`'motion'` for the camera, `'detail'` for a screen) is the portable lever.

### 2. `createCamera(room, options)`

```ts
type CameraStatus = 'off' | 'requesting' | 'live' | 'error'
type CameraQuality = 'auto' | '360p' | '720p' | '1080p'

const camera = createCamera(room, {
  quality: '720p', // default
  deviceId: saved ?? null, // or facingMode: 'user' | 'environment'
  fallbackToDefaultOnNotFound: true,
  streamTag: 'camera', // default
  to: peerId, // optional, same rules as createVoice({ to })
})

await camera.startCamera() // 'requesting' → 'live' | 'error'
camera.stopCamera() // unpublish + track.stop(): the OS indicator goes out
await camera.toggleCamera()
await camera.switchDevice(deviceId)
await camera.flip() // front ↔ back (or the next camera); with one camera nothing changes
await camera.setQuality('720p')
await listVideoInputs() // module functions, like listAudioInputs()
onVideoInputsChange(fn, { immediate, signal })

camera.viewPeer(peerId) // Stage 3 (§3): a tile's view of that peer's camera
camera.getSnapshot(): CameraSnapshot
camera.onChange(fn, { signal })
camera.close()

const detach = attachVideo(videoEl, stream, { muted }) // muted (default), playsInline, autoplay, play(); detach() clears srcObject
```

```ts
interface CameraSnapshot {
  readonly status: CameraStatus
  readonly error: CameraError | null // may be set while 'live' (e.g. a failed switch)
  readonly stopReason: 'stopped' | 'ended' | null
  readonly switching: boolean // a device, facing or quality change is in progress while live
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

  | Preset           | Capture (ideal)                         | `maxBitrate` ceiling per link |
  | ---------------- | --------------------------------------- | ----------------------------- |
  | `360p`           | 640×360 @ 30                            | 800 kbps                      |
  | `720p` (default) | 1280×720 @ 30                           | 2.5 Mbps                      |
  | `1080p`          | 1920×1080 @ 30                          | 4.5 Mbps                      |
  | `auto`           | the best the camera offers, up to 1080p | the ceiling of that size      |
  - Every preset is a ceiling. Below it, each link's congestion control picks the rate its path carries, so every preset adapts down on a weak channel. `auto` only chooses the capture size from the camera.
  - The default is `720p`, not `auto`, because in a mesh the ceiling is paid once per receiver.
  - The ceilings are close to libwebrtc's own defaults for those sizes. §0 shows that a far higher explicit value makes Chrome and WebKit use it.
  - The numbers are internal constants, tuned in e2e.
  - The written ceiling is the lower of the preset's and the one for the size actually captured (by its short edge), so `1080p` on a 720p webcam does not pay 4.5 Mbps per link for 720p video.
  - `setQuality()` uses **one path**: acquire a new track with the new constraints, then `replaceStreamTrack()`, the same as `switchDevice()`. There is no `applyConstraints()`: it does not reject for `ideal`, it behaves unevenly on iOS, and it would bypass Room's convergence. It stops the current track first, because the same camera cannot be reopened at a larger size while it is open (§0).

- **No uplink budget.** Each link's congestion control lowers that link when its path cannot carry the load, and the user picks the ceiling. Links do not coordinate, so they compete on a thin uplink. If measurements show calls of four or more people starving, a budget can be added inside `createCamera` without changing the API.
- **Device switching.**
  - `switchDevice()` opens the new device first. On `NotReadableError`, or Firefox's `AbortError` (the device cannot be opened twice), it stops the old track and retries.
  - `flip()` uses `facingMode: { exact }` when the live track reports a facing, and then stops first, because phones rarely open both cameras. If no camera faces the other way (a laptop camera that reports a facing beside a USB one), it cycles to the next camera in `listVideoInputs()`, as it does when no facing is reported (desktops, open-first). With fewer than two cameras it changes nothing and sets no error: an app hides the button by the device count.
  - If acquiring fails while the old track still runs, the old one stays live and `error` is set. If it fails after the old track was stopped, the helper reopens the previous request (and keeps `error`). If that fails too, it unpublishes and sets `'error'`, so peers never see a frozen frame from a stopped track: `track.stop()` fires no `ended`.
  - Between stopping the old track and the new one arriving, peers see the last frame. That window is bounded (10 s in all, the reopen of the previous camera included); past it the camera is unpublished with an error. `switching` is `true` and `localStream` is `null` meanwhile.
  - If the old track ends on its own during a change (a phone ending the old camera as the new one opens; an unplugged camera), Room removes the one-track publication. The change then runs like a stop-first one: the new track is published fresh, with its ceiling; if it fails, the previous camera is reopened; if that fails too, the camera is off with an error. It is never left `'live'` with nothing published.
  - A fresh publication loses per-peer state; the core reports every (re)publish so Stage 3 can re-apply per-peer ceilings.
  - Labels and ids need a granted permission, as for the microphone.
- **Preview mirroring** is the app's choice. Mirror the preview unless `facingMode === 'environment'`. Desktop cameras report no `facingMode` (`null`).

### 3. Peer views (viewer-driven per-link quality)

- **API.** A tile asks for a handle and keeps it while it exists:

  ```ts
  const view = camera.viewPeer(peerId) // one per tile; works without starting your own camera
  view.set({ width, height } | null) // CSS px the whole frame is rendered at; null: not displayed
  view.release() // the tile is gone
  const stop = observeVideoView(view, videoEl) // keeps view.set() current for a <video>
  ```

  - A **view** is the size the _whole frame_ is rendered at, in device pixels (`set()` multiplies by `devicePixelRatio`). With `object-fit: cover` that is larger than the element; `observeVideoView()` computes it from the content box, `object-fit` and the frame's **aspect** (never its received size, which is what the sender already sends: a view built from it could never ask for more, so `none` and `scale-down` count as `contain`). It follows element resizes, frame-size changes and device-pixel-ratio changes; CSS transforms are not seen. A zero-sized or `display: none` element counts as not displayed. Because the view has the frame's aspect, comparing long edge to long edge is exact whatever the orientation (a portrait phone in a landscape tile).
  - **Several tiles of one peer** aggregate: the largest wins; hidden only when every tile is sized and hidden; a tile not yet sized does not pick the size but keeps the link from being hidden; with no sized tile there is no hint and the sender uses its preset. Handles survive a rebuilt link: the app owns them until `release()`. Closing the camera controller withdraws its views (`'unset'`; one that meets a busy channel is re-sent when it drains, until the peer leaves), so a closed viewer leaves no link hidden or small.

- **Messages.** The viewer sends `{ v: 1, tag, id, view }` to that peer only, over the reliable codec channel `meshpost/video-view`. `view` is `[long, short]`, `'hidden'` or `'unset'`.
  - Edges are quantised on the viewer, rounded **up**: short ∈ {180, 360, 540, 720, 1080}, long ∈ {320, 640, 960, 1280, 1920}, else 8192 ("full"). Hysteresis is on the viewer: growing switches at once, shrinking only when the size is below 0.85 × the smaller bucket, so a tile resized around an edge does not flap.
  - The viewer sends at once, then at most every 250 ms per peer (the latest value). A send that returns `'busy'` (the reliable channel is shared with app traffic) is re-sent on `onDrain`. Every new stream of that peer with our tag gets the current view, so a restarted camera or a rebuilt link needs nothing from the app.
  - No sequence numbers: the channel is ordered, and Room drops packets of an old link. A recreated viewer (React StrictMode) is therefore never "stale".
  - The channel is authenticated; in protected rooms it runs only after mutual auth. The stream tag and id let a future screen share be viewed independently of the camera.
- **Sender rule.** Stateless, against the **current** `getSettings()` of the running track:
  - factor = `min(srcLong / viewLong, srcShort / viewShort)`, floored to {1, 1.5, 2, 3, 4, 6, 8}: the receiver gets at least the rendered size. Unknown capture size → 1.
  - `maxBitrate` = `max(150 kbps, ceiling / factor²)`, where the ceiling is Stage 2's (preset, capped by the captured size), for every preset including `auto`.
  - `'hidden'` → `active: false`; factor 1 or `'unset'` → no override (the link runs on the stream default).
  - Recomputed whenever the running track changes (switch, flip, quality: same stream, views kept; a fresh publication after an ended track also goes through a new track, which re-writes the overrides Room dropped). While the camera is between tracks, views are kept and applied to the next track. During an open-first swap the new track briefly runs under the old track's override until it becomes the running track.
- **Safety.**
  - A view can only **lower** its own link: Room merges the override with the default most-restrictively.
  - Accepted only from a joined peer, for our tag and our current stream id (a targeted camera: only from its peer); decoding is strict (≤ 256 bytes, exact keys, bucket members only).
  - Applied at most once per 250 ms per peer (the latest wins), so a flapping viewer costs at most 4 reconfigurations per second on its own link. State and timers are one per joined peer, cleared when the peer leaves or the stream changes.
- **No sticky "hidden" state.** Views belong to a stream id. A new camera stream starts every link at the preset, and viewers re-send for it. So a viewer whose tile was removed cannot freeze a restarted camera at `active: false`.
- **Privacy.** Views reveal to the sender a coarse size tier and whether the viewer shows them at all (hidden or enlarged). They are quantised so they reveal no exact size or `devicePixelRatio`. This leak is listed in SECURITY.md.

### 4. Internal shape, ready for screen sharing

- `src/camera-controller.ts` is the facade; `src/camera.ts` is the public entry (`@dimchansky/meshpost/camera`) that re-exports it.
- A source-independent core (`src/video-capture.ts`: status and intent loop, publish/unpublish, `ended` / `mute` handling, encoding ceilings) sits beside it, with peer views in `src/video-views.ts`. Both are internal (listed in GLOSSARY.md).
  - The source calls its capture API synchronously from `start()`: `getDisplayMedia()` needs the user's gesture.
  - It manages one video track per published stream. A screen share that carries audio will generalise it (ending the share when its video ends, dropping only audio when audio ends).
- `listVideoInputs()` / `onVideoInputsChange()` share `src/media-inputs.ts` with the microphone's device listing.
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
  - new: `createCamera`, `attachVideo`, `observeVideoView`, `listVideoInputs`, `onVideoInputsChange` and the camera types;
  - `Room` gains the error code `'encoding-failed'` and the read-only `getVideoStats()` (with `PeerVideoStats`, `VideoStreamStats`, `VideoSendStats`, `VideoReceiveStats`, `VideoEncodingStats`; later replaced by `getMediaStats()` / `PeerMediaStats`, which adds audio); encodings stay internal;
  - `GLOSSARY.md` gains _Camera_ and _Peer view_.
- **Internal:**
  - `RoomInternals` gains per-link encodings;
  - `LocalSenders` gains an encoding step with an applied-record.
- **Security:**
  - The camera is published only through `addStream`, so it is never sent before mutual auth in protected rooms.
  - E2e checks the fail-closed rule. On WebKit, Linux CI sends no video RTP, so there it can prove only the absence of video.
  - Views can only reduce what a link sends. The tile-tier leak is documented.
- **Tests:**
  - **Unit:** fake `getUserMedia`, tracks and senders cover the intent loop, errors, presets, switch and flip fallbacks, `ended` / `mute`, view clamping, quantising and coalescing, the applied-record, and non-fatal encoding failures.
  - **Encoding and view e2e:** use `canvas.captureStream()` instead of `getUserMedia`, so they run on Chromium **and Firefox**. They assert the real effect through `getStats` `outbound-rtp` (`frameWidth`, `bytesSent` stalling under `active: false`), not through `getParameters()`. The Firefox CI job gains this spec.
  - **Lifecycle e2e:** on every engine with `getUserMedia()` replaced by a canvas stream (`tests/lib/camera.spec.mjs`, also the fail-closed check), and on Chromium's fake camera for the real capture path (`tests/lib/camera-device.spec.mjs`).
- **Limits:** voice, camera and a future screen with audio come to 4 of the 16 tracks allowed per peer (`maxTracksPerPeer`).

## Implementation stages

Each stage ends with: critic review, fixes, the full local suite, commit, push, and green CI.

0. **Browser spike** (§0): done. Results are recorded, and §1 is adjusted to them.
1. **Room encodings, internal** (§1): validation, the applied-record, write-complete on attach/reuse/replace, non-fatal failures, unit tests and Chromium + Firefox `getStats` e2e.
2. **`createCamera` without views** (§2): the intent loop, errors, presets, devices, switch and flip with fallbacks, `interrupted`, `remote`, `attachVideo`, plus fail-closed e2e on all browsers.
3. **Peer views** (§3): the channel, quantising, clamping, coalescing, per-stream state, e2e.
4. **Docs:** `voice-and-media.md`, `api.md`, `SECURITY.md` (the view leak), `GLOSSARY.md`, `CHANGELOG.md`.
5. **Playground and video stats:** `room.getVideoStats()` (now `room.getMediaStats()`); in the playground, the camera button and menu, video in tiles with peer views, a spotlight, and a Video stats panel for checking per-link quality by hand.
