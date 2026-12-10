# Voice & Media

Meshpost provides a headless P2P voice chat controller (`createVoice`), a headless camera controller with per-link video quality (`createCamera`), tree-shakeable device helpers (`listAudioInputs`, `onAudioInputsChange`, `listVideoInputs`, `onVideoInputsChange`), and low-level `MediaStream` primitives (`addStream`, `replaceStreamTrack`, `removeStream`) for screen sharing or custom media.

---

## 1. Quick start with `createVoice()`

`createVoice()` handles microphone capture, instant soft-mute (`track.enabled`) vs hardware release (`track.stop()`), hidden remote `<audio autoplay>` playback, speaking detection, iOS Safari `audioSession` restoration, and browser Autoplay Policy unlocking.

```ts
import { createVoice } from '@dimchansky/meshpost/voice'

const voice = createVoice(room, {
  volume: 1,
  speakingDetection: true
})

voice.onChange((snap) => {
  // snap: VoiceSnapshot
  // { micStatus, micError, micStopReason, deviceId, autoplayBlocked, deafened, volume,
  //   selfSpeaking, remotePeers, speakingPeers, mutedPeers, peerVolumes }
  micBtn.textContent =
    snap.micStatus === 'live'
      ? 'Mute'
      : snap.micStatus === 'muted'
        ? 'Unmute'
        : snap.micStatus === 'requesting'
          ? 'Starting…'
          : 'Join Voice'

  autoplayBanner.hidden = !snap.autoplayBlocked
})

micBtn.addEventListener('click', () => voice.toggleMic())
stopBtn.addEventListener('click', () => voice.stopMic())
autoplayBanner.addEventListener('click', () => voice.unlockAudio())
```

`voice.close()` runs automatically when `room.leave()` is called — you do not need to close it manually unless you tear down voice while staying in the room.

`onChange()` is **asynchronous and coalesced**: listeners run on a microtask after the change with a snapshot of the committed state at that moment, so several changes made in one task produce one call and a listener never sees a half-applied transition. Changes made inside a listener are delivered as a follow-up call on the next macrotask (later listeners of the same call still receive the earlier snapshot). Nothing is delivered after `close()`. `voice.getSnapshot()` and the `voice.*` properties are always synchronous and current; `getSnapshot()` returns the same object (and the same arrays) until something changes, so it works directly with React's `useSyncExternalStore(voice.onChange, voice.getSnapshot)`.

---

## 2. Three-state microphone lifecycle

| Action                                                      | Transition                                     | WebRTC impact                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice.toggleMic()` (first call) or `voice.startMic()`      | `'off' \| 'error'` → `'requesting'` → `'live'` | Acquires mic via `getUserMedia` and calls `room.addStream(stream, { tag: 'voice' })`. Concurrent calls while `'requesting'` coalesce.                                                                                                                                                             |
| `voice.toggleMic()` (when live) or `voice.setMuted(true)`   | `'live'` → `'muted'`                           | Sets `track.enabled = false` (**zero renegotiation**, instant toggle).                                                                                                                                                                                                                            |
| `voice.toggleMic()` (when muted) or `voice.setMuted(false)` | `'muted'` → `'live'`                           | Sets `track.enabled = true` (**zero renegotiation**).                                                                                                                                                                                                                                             |
| `voice.stopMic()`                                           | any → `'off'`                                  | Synchronously calls `track.stop()` on every acquired track (active or still being swapped in) so the OS microphone indicator turns off, unpublishes the stream (`room.removeStream`, applied per link asynchronously), and abandons any pending `getUserMedia` (its track is stopped on arrival). |

If capture fails, `micStatus` becomes `'error'` and `micError` contains `{ code, message }` where `code` is `'permission-denied' | 'not-found' | 'in-use' | 'insecure-context' | 'room-closed' | 'unknown'`.

Mute and start semantics:

- `setMuted()` always records the mute intent, including while `'requesting'` or mid-switch: the new track starts with `track.enabled` set accordingly, so `setMuted(true)` during the permission prompt keeps the mic silent once it goes live (status `'muted'`). An in-flight `switchDevice()` replacement track is muted or unmuted immediately as well.
- `startMic()` means "I want to be live": it clears the mute intent (unmuting a `'muted'` mic or a pending request). `toggleMic()` while `'requesting'` changes nothing and returns the pending request.
- In plain `'off'` / `'error'`, `setMuted()` has no lasting effect: the next `startMic()` starts unmuted. `stopMic()` also resets the mute intent.
- `stopMic()` (or a superseding `switchDevice()`) abandons a pending `getUserMedia()`: a track that arrives late is stopped immediately and never published.
- If the hardware track ends (device unplugged, permission revoked), `micStatus` becomes `'off'` with `micStopReason: 'ended'`, unless a `switchDevice()` is pending (see [section 4](#4-microphone-device-picker--hot-switching)).

---

## 3. Autoplay Policy & iOS Safari unlocking

Browsers often block remote `<audio autoplay>` playback until the user interacts with the page.

- With `autoUnlock: true` (default), `createVoice()` attaches lock-free `{ capture: true }` gesture listeners (`pointerdown`, `pointerup`, `touchend`, `click`, `keydown`) plus `visibilitychange` to resume the shared `AudioContext` and retry `audio.play()` automatically.
- Whenever any remote `<audio>` element rejects playback with `NotAllowedError`, `snap.autoplayBlocked` becomes `true`. Show a clickable banner wired to `voice.unlockAudio()` as a clear fallback.
- On iOS Safari (where `navigator.audioSession` exists), `createVoice()` switches `audioSession.type` to `'play-and-record'` while the mic is active and restores the previous mode across all exit paths (`stopMic`, errors, `close`, `room.leave`).

---

## 4. Microphone device picker & hot-switching

Use the tree-shakeable `listAudioInputs()` and `onAudioInputsChange()` helpers to populate a `<select>` both before and during a call, and hot-swap live microphones via `voice.switchDevice()` (using `room.replaceStreamTrack()` with zero SDP renegotiation while the current stream stays published).

```ts
import {
  createVoice,
  listAudioInputs,
  onAudioInputsChange,
  type AudioInputDevice
} from '@dimchansky/meshpost/voice'

const savedDeviceId = localStorage.getItem('preferred-mic') || null

const voice = createVoice(room, {
  deviceId: savedDeviceId,
  // If the saved USB headset was unplugged before joining, silently fall back to
  // the system default on initial startMic()/toggleMic() with no 'error' flash.
  fallbackToDefaultOnNotFound: true
})

function renderMicSelect(devices: readonly AudioInputDevice[]) {
  micSelect.replaceChildren(new Option('Default microphone', ''))
  for (const [i, d] of devices.entries()) {
    micSelect.add(new Option(d.label || `Microphone ${i + 1}`, d.deviceId))
  }
  micSelect.value = voice.deviceId ?? ''
}

// { immediate: true } delivers the initial list through the same race-safe epoch guard
// as 'devicechange' events — no manual initial enumerateDevices() race needed.
const ac = new AbortController()
onAudioInputsChange(renderMicSelect, { immediate: true, signal: ac.signal })

// Browsers hide device labels until microphone permission is granted once;
// refresh labels once on the first transition to 'live'.
let prevMicStatus = voice.micStatus
const offLabelRefresh = voice.onChange(
  (snap) => {
    const enteredLive = prevMicStatus !== 'live' && snap.micStatus === 'live'
    prevMicStatus = snap.micStatus
    if (enteredLive) {
      offLabelRefresh()
      void listAudioInputs().then(renderMicSelect)
    }
  },
  { signal: ac.signal }
)

let switchSeq = 0

micSelect.addEventListener('change', async () => {
  const seq = ++switchSeq
  const nextId = micSelect.value || null
  // When 'live' or 'muted', swaps the active track via room.replaceStreamTrack() without SDP renegotiation.
  // When 'off' or 'error', only pre-selects voice.deviceId for the next startMic() (clearing micError and micStopReason).
  await voice.switchDevice(nextId)
  // Ignore superseded change events so an earlier switch settling later never overwrites a newer choice.
  if (seq !== switchSeq) return
  if (
    voice.micError ||
    voice.micStopReason !== null ||
    (nextId !== null && voice.deviceId !== nextId)
  ) {
    // Switch did not apply (error, hardware mic ended, or superseded) — restore the
    // selector to voice.deviceId (note that micStatus may be 'error' or 'off' with no active mic)
    // and do not overwrite the saved preference.
    micSelect.value = voice.deviceId ?? ''
    return
  }
  localStorage.setItem('preferred-mic', nextId ?? '')
})
```

Key details:

- `listAudioInputs()` safely returns `[]` on non-DOM runtimes or if `enumerateDevices()` rejects, filters to `kind === 'audioinput'` entries with non-empty `deviceId`, deduplicates by `deviceId`, and trims labels (if you render a separate `"Default microphone"` option in your UI, you can filter the synthetic `'default'` alias (and `'communications'` on Windows), as [examples/playground/src/state/voice.ts](../examples/playground/src/state/voice.ts) does for `'default'`).
- `fallbackToDefaultOnNotFound: true` applies **only** to initial mic acquisition (`startMic()` / `toggleMic()`). An explicit live `switchDevice(brokenId)` still reports `'not-found'` so your UI can inform the user.
- Calling `voice.switchDevice(nextId)` while `micStatus === 'requesting'` abandons the pending `getUserMedia()` (its late track is stopped and never published) and starts requesting `nextId`. The superseded `startMic()` / `toggleMic()` / `switchDevice()` promise resolves with the final settled status, not necessarily `'off'`.
- A failed live switch (for example `'not-found'`) keeps the current device live and sets `micError`. If the room refuses the swap (for example, the new track already ended), the current device also stays.
- If the active track ends while a switch is pending, `micStatus` becomes `'requesting'` and the new device is published as a fresh stream via `room.addStream()` (in-band SDP renegotiation; peers see `onPeerStreamEnd` for the old stream and `onPeerStream` for the new one).
- In `'off'` / `'error'`, `switchDevice()` only pre-selects the device for the next `startMic()`.
- To restore the system default microphone, call `voice.switchDevice(null)` or `voice.switchDevice()`.

---

## 5. Per-peer audio mixer

Control master volume, global deafen, and per-peer volume/mute independently:

```ts
// Master volume (0..1, clamped) and global deafen
voice.setVolume(0.8)
voice.setDeafened(false)

// Per-peer volume (0..1, multiplied by master voice.volume)
voice.setPeerVolume(peerId, 0.4)
console.log(voice.getPeerVolume(peerId)) // 0.4
console.log(voice.peerVolumes) // sparse map of peers !== 1, e.g. { [peerId]: 0.4 }

// Per-peer local mute (independent of deafened; speakingPeers still updates)
voice.setPeerMuted(peerId, true)
console.log(voice.isPeerMuted(peerId)) // true
```

---

## 6. Camera video with `createCamera()`

`createCamera()` is the camera counterpart of `createVoice()`: capture, publishing, device and front/back switching, quality presets, the list of remote cameras, and per-link quality driven by how large each viewer shows your video. It is video only; the microphone stays with `createVoice()`.

```ts
import { attachVideo, createCamera, observeVideoView } from '@dimchansky/meshpost/camera'

const camera = createCamera(room, { quality: '720p' })

camera.onChange((snap) => {
  // snap: CameraSnapshot
  // { status, error, stopReason, switching, interrupted, deviceId, facingMode, quality,
  //   settings, localStream, remote }
  cameraBtn.textContent = snap.status === 'live' ? 'Stop camera' : 'Start camera'
  renderPreview(snap.localStream, snap.facingMode)
  renderTiles(snap.remote)
})

// getUserMedia() runs synchronously inside the call: call it from the click handler.
cameraBtn.addEventListener('click', () => camera.toggleCamera())
```

Like `voice`, `camera.close()` runs on `room.leave()`, `onChange()` is asynchronous and coalesced, and `getSnapshot()` is synchronous and stable (React: `useSyncExternalStore(camera.onChange, camera.getSnapshot)`). A peer without a camera uses `createCamera()` too: it lists remote cameras and sends views without capturing anything until `startCamera()`.

### Showing local and remote video

```ts
function renderPreview(stream: MediaStream | null, facing: 'user' | 'environment' | null) {
  if (!stream) return void (preview.srcObject = null)
  attachVideo(preview, stream) // muted, playsInline, autoplay, play()
  // Mirror the selfie view; never the back camera. Desktop cameras report no facing (null).
  preview.style.transform = facing === 'environment' ? '' : 'scaleX(-1)'
}

// One tile per remote camera.
function mountTile(peerId: string, stream: MediaStream) {
  const video = document.createElement('video')
  video.style.objectFit = 'cover'
  const detach = attachVideo(video, stream)
  const view = camera.viewPeer(peerId) // this tile's view of that peer's camera
  const stopObserving = observeVideoView(view, video)
  tiles.append(video)
  return () => {
    stopObserving()
    view.release()
    detach()
    video.remove()
  }
}
```

`snap.localStream` is a new `MediaStream` object whenever the track changes (switch, flip, quality); re-attach it. For a remote peer the stream stays the same object across those changes (the track is swapped in place), and a new stream arrives only when the camera restarts.

### Lifecycle

| Call                                          | Transition                                     | Notes                                                                                                                                                                                                      |
| --------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startCamera()` / `toggleCamera()` when off   | `'off' \| 'error'` → `'requesting'` → `'live'` | Captures video only and publishes it with `{ tag: 'camera' }`. Concurrent calls coalesce; a superseded call resolves with the final status.                                                                |
| `stopCamera()` / `toggleCamera()` when active | any → `'off'` (`stopReason: 'stopped'`)        | Synchronous: unpublishes, stops the track (the camera light goes out), and abandons a pending `getUserMedia()` (its late track is stopped). There is no soft mute: a camera is either sending or released. |
| The track ends (unplugged, revoked)           | `'live'` → `'off'` (`stopReason: 'ended'`)     | Peers see `onPeerStreamEnd`; `error` is cleared.                                                                                                                                                           |

`error.code` is `'permission-denied' | 'not-found' | 'in-use' | 'insecure-context' | 'room-closed' | 'unknown'`. `error` may be set while `'live'`: a failed switch keeps the previous camera and says why. `interrupted` is `true` while the OS or browser mutes the track (an app in the background on a phone): peers see a frozen frame until it unmutes.

### Devices, flip and quality

```ts
import { onVideoInputsChange, type CameraQuality } from '@dimchansky/meshpost/camera'

// Before camera permission most browsers list no cameras (or one without a label); the list is
// delivered again when it changes, so keep the UI in this callback.
onVideoInputsChange(
  (devices) => {
    renderCameraSelect(devices)
    flipBtn.hidden = devices.length < 2
  },
  { immediate: true, signal }
)

cameraSelect.addEventListener('change', () => camera.switchDevice(cameraSelect.value || null))
flipBtn.addEventListener('click', () => camera.flip())
qualitySelect.addEventListener('change', () =>
  camera.setQuality(qualitySelect.value as CameraQuality)
)
```

- `switchDevice(id)` opens the new camera first and swaps it in without renegotiation, so peers keep the same stream. If the new camera cannot open while the current one is open (phones), it stops the current one and tries again. A failure keeps the current camera live and sets `error`; if the current camera had already been stopped, the previous one is reopened. Off: it only preselects the device.
- `flip()` switches between the front and back camera (`facingMode: { exact }`), stopping the current one first because phones rarely open two. Where cameras report no facing (desktops), or no camera faces the other way, it moves to the next camera. While live with fewer than two cameras it does nothing and sets no error. While off it only preselects the other facing (clearing a preselected device) for the next start.
- `fallbackToDefaultOnNotFound: true` lets a start from off fall back to the default camera when the saved `deviceId` (the one passed to `createCamera()`) is gone. A device chosen with `switchDevice()`, live or while off, never falls back: it fails with `'not-found'`.
- While the camera is reopened, `switching` is `true` and `localStream` is `null`; peers see the last frame for that moment (at most 10 s, after which the camera is unpublished with an error).

| `quality`        | Capture (ideal)   | Highest bitrate per link |
| ---------------- | ----------------- | ------------------------ |
| `'360p'`         | 640×360           | 800 kbps                 |
| `'720p'` default | 1280×720          | 2.5 Mbps                 |
| `'1080p'`        | 1920×1080         | 4.5 Mbps                 |
| `'auto'`         | same as `'1080p'` | 4.5 Mbps                 |

The ceiling never exceeds what the camera actually captures (`'1080p'` on a 720p webcam uses the 720p ceiling), and every link always has an explicit ceiling. `setQuality()` reopens the same camera at the new size, which stops it for a moment: browsers cannot reopen an open camera at a larger size.

### Per-link quality from peer views

In a mesh you encode your camera once per peer. Each viewer tells you how large it shows your video, and the link to that viewer sends no more than that:

- A small tile lowers only that viewer's link (`scaleResolutionDownBy`, and the bitrate by the same pixel ratio, down to 150 kbps). A hidden tile (`view.set(null)`, `display: none`, a zero-sized element) stops frames on that link. A large tile returns to the preset; a view can never raise a link above it.
- `observeVideoView(view, video)` keeps the view current from the element's size, `object-fit`, the frame's aspect and the device pixel ratio. Call `view.set({ width, height } | null)` yourself for anything else (CSS pixels of the whole rendered frame; transforms are not seen).
- A peer shown in several tiles (a thumbnail and a large view) gets the largest; it is hidden only when every tile is. With no tile, or none sized yet, it sends its preset. Release a tile's view when the tile goes; closing the camera controller withdraws all of its views.
- Views are coarse (a few size buckets) and sent at most every 250 ms per peer; the sender applies them at most every 250 ms per peer.
- **Not a privacy control.** A hidden tile saves bandwidth; it does not stop that peer from being able to receive your camera. Views reveal to the sender a coarse size tier and whether you show their video at all.
- **Checking it:** `room.getMediaStats(peerId).video` reports, per video stream on that link, the frame size and bytes actually sent and received and the encoding the library applied (`active`, `maxBitrate`, `scaleResolutionDownBy`); diff two samples for a bitrate. A sender that rejects its parameters is reported as `'encoding-failed'` (the link stays up).

### Sending to one peer

`createCamera(room, { to: peerId })` sends the camera to that peer only, with the same identity binding as `createVoice({ to })`: it is sent once that peer has joined (`'live'` does not mean sent), and only that peer's views are accepted. Remote cameras from all peers are still listed.

---

## 7. Custom `MediaStream`s (screen sharing & custom media)

For screen sharing, custom video, or custom Web Audio pipelines, use the room's low-level media API directly (`createCamera()` covers the camera). Pass a distinct `tag` (e.g. `'screen'`) so receivers can tell streams apart. Do not reuse `createCamera()`'s `streamTag` (`'camera'` by default): such a stream is listed in every peer's `camera.remote` and receives peer views. `createVoice()` plays only streams tagged with its `streamTag` (`'voice'` by default), so never tag screen-share or camera audio `'voice'`.

```ts
// Broadcast screen share to all connected and future peers (or pass { to: peerId, tag: 'screen' })
const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
room.addStream(screenStream, { tag: 'screen' })

// The browser's "Stop sharing" button ends the tracks: Room unpublishes them by itself (peers get
// onPeerStreamEnd), so only reset your own UI. The same applies to an unplugged camera.
screenStream.getVideoTracks()[0]?.addEventListener('ended', () => showShareButton())

// Receive tagged remote streams (fires strictly after onPeerJoin)
room.onPeerStream((peerId, stream, meta) => {
  if (meta.tag !== 'screen') return
  const video = document.createElement('video')
  video.srcObject = stream
  video.autoplay = true
  video.playsInline = true
  screenContainer.append(video)
})

room.onPeerStreamEnd((peerId, stream, meta) => {
  if (meta.tag === 'screen') {
    // Detach only: never stop() remote tracks. A later stream from the same peer may arrive on
    // the same receiver track (Meshpost reuses freed m-sections).
    removeVideoFor(peerId, stream)
  }
})

// Hot-swap a track (e.g. switch camera) with zero SDP renegotiation
async function swapVideoTrack(stream: MediaStream, newTrack: MediaStreamTrack) {
  const [oldTrack] = stream.getVideoTracks()
  if (!oldTrack) return
  await room.replaceStreamTrack(stream, oldTrack, newTrack)
  // Room publishes its own snapshot and never edits `stream`; update your local preview yourself
  // (this also keeps the next swap's oldTrack in sync with the published snapshot).
  stream.removeTrack(oldTrack)
  stream.addTrack(newTrack)
  oldTrack.stop() // room.replaceStreamTrack() never stops oldTrack for you
}

// Stop sharing (for a targeted addStream(screenStream, { to: peerId }), call
// room.removeStream(screenStream, { to: peerId }) to clear that targeted registration too)
room.removeStream(screenStream)
for (const track of screenStream.getTracks()) track.stop() // room.removeStream() never stops local tracks
```

A published track that the browser ends (`'ended'`: "Stop sharing", an unplugged camera, a revoked permission) is unpublished automatically: it leaves its stream (peers see the remote track removed), or the whole stream ends for peers if it was its last track. To recover a dropped slot, call `room.replaceStreamTrack(stream, endedTrack, newTrack)` while the stream is still published (it then rejects with `oldTrack ended and its stream was unpublished` once the last track ended; publish a new stream instead). `track.stop()` fires no `'ended'`, so after stopping a track yourself call `removeStream()` (or `replaceStreamTrack()`); `addStream()` throws `Cannot publish an ended track`.

`room.addStream()` snapshots the stream's tracks on its first call; tracks you add to the `MediaStream` later are not sent. `addStream()` / `removeStream()` apply asynchronously on each peer link, and `replaceStreamTrack()` resolves once every link has converged (a link that cannot converge is dropped with `'media-error'` and reconnected). See [behavior.md](./behavior.md#media-streams-addstream-removestream-replacestreamtrack) for the full contract.

`createVoice()` plays only remote streams tagged with its `streamTag` (`'voice'`; its own microphone streams are tagged so since v0.4.0). If your app publishes its own untagged microphone streams with `room.addStream()`, tag them (`{ tag: 'voice' }`) or pass `strictStreamTag: false`; even then an untagged stream carrying video (a camera with its microphone) is never played as voice.

---

## 8. Security model for voice & media

- **End-to-end transport encryption:** WebRTC encrypts all audio and video streams with **DTLS-SRTP** and all `RTCDataChannel` traffic with **DTLS** directly between peers. A TURN relay forwards only encrypted DTLS/SRTP packets and cannot decrypt voice, video, or messages.
- **Mandatory mutual authentication before any media flows:** In a password-protected room (`joinRoom(name, { password })`), every new `PeerLink` must complete DTLS-fingerprint-bound `HMAC-SHA256` challenge-response authentication (`meshpost/2/auth-init` + `meshpost/2/auth-proof`) before any local `MediaStream` track is attached (`0-RTT` media is disabled). Even if signaling is unencrypted or compromised, an unauthenticated peer receives zero audio/video SDP descriptions and zero RTP packets (assuming a standard RFC 8122-compliant WebRTC stack that verifies remote DTLS certificates against SDP; see [SECURITY.md](../SECURITY.md)).
- **Open rooms:** Rooms created without `password` perform no shared-secret authentication; anyone who joins can send and receive media streams.
- **What DTLS-SRTP does not protect against:**
  - An **authorized participant** (anyone who knows the room password) can receive and record broadcast audio/video streams. If your app restricts media to specific `createIdentity()` `userId`s, pass `{ to: peerId }` to `room.addStream()` after checking `room.peerUserId(peerId)`: the target must be a joined peer (otherwise `addStream()` returns `false`), stays bound to that `userId` across transient reconnects, and ends when the peer leaves for good (`createVoice({ to })` re-publishes on each join of its target, but only while it has the `userId` the microphone was first sent to: a different identity under that peer ID never receives it).
  - `privateTopic: true` reduces topic-name correlation on relays but does **not** hide the existence of network traffic, IP addresses, or call timing.
  - No additional application-layer media encryption (such as Insertable Streams / SFrame) is layered on top of DTLS-SRTP; the browser, OS, device hardware, and executing JavaScript remain part of the trusted computing base (TCB).

### Microphone capture vs. transmission states

| State / API call                                                                         | Hardware mic capturing?         | Sending over WebRTC?                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Live** (`startMic()` / `setMuted(false)`)                                              | Yes (OS indicator on)           | Yes (live audio RTP)                                   | Active voice transmission.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Soft-muted** (`setMuted(true)` / `toggleMic()`)                                        | **Yes** (OS indicator stays on) | Silence frames (`track.enabled = false`)               | Instant toggle with zero SDP renegotiation; hardware remains open.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Detached** (`room.removeStream(stream)` / `room.removeStream(stream, { to: peerId })`) | Depends on caller               | **No** (once all registrations for a peer are cleared) | Removes RTP senders (asynchronously, on each link's queue) once neither a broadcast nor a targeted registration keeps `stream` active for that peer; use `track.enabled = false` or `track.stop()` to cut media instantly. `room.removeStream(stream)` clears only the broadcast registration; if the stream was also published with `addStream(stream, { to: peerId })`, that peer keeps receiving until `room.removeStream(stream, { to: peerId })` is called too. Does **not** call `track.stop()`. |
| **Released** (`voice.stopMic()` / `voice.close()`)                                       | **No** (OS indicator off)       | **No**                                                 | Detaches stream **and** calls `track.stop()`, releasing hardware access.                                                                                                                                                                                                                                                                                                                                                                                                                               |

### Camera capture vs. transmission states

| State                                                  | Camera capturing?         | Sending video?                               | Notes                                                                                                                                                                                                          |
| ------------------------------------------------------ | ------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Live** (`startCamera()`)                             | Yes (camera light on)     | Yes, to every joined peer (or the `to` peer) | Per link, at most the preset, lowered by that viewer's view.                                                                                                                                                   |
| **A viewer hides your tile** (`view.set(null)`)        | Yes                       | No frames on that link                       | Bandwidth control only: the link stays negotiated and resumes when the view changes (at that view's level) or the viewer's controller closes (at the preset); any peer that sends no view receives the preset. |
| **Switching** (`switchDevice` / `flip` / `setQuality`) | Old or new camera         | Yes (a frozen last frame while reopening)    | At most 10 s, then the camera is unpublished with an error.                                                                                                                                                    |
| **Off** (`stopCamera()` / `close()` / track ended)     | **No** (camera light off) | **No**                                       | Unpublished and the track stopped. There is no soft-muted camera state.                                                                                                                                        |

See [SECURITY.md](../SECURITY.md) for the complete threat model.

---

## See also

- [Guide](./guide.md) — core rooms, channels, state, RPC, blobs, and identity
- [API Reference](./api.md#dimchanskymeshpostvoice) — exact `Voice`, `VoiceOptions`, and voice snapshot fields; [camera](./api.md#dimchanskymeshpostcamera) — `Camera`, `CameraOptions`, `CameraSnapshot`, `PeerView`
- [ADR-0002](./adr/0002-camera-video.md) — camera and per-link video quality design, with measured browser behaviour
- [Security Policy](../SECURITY.md) — threat model, guarantees, and limitations
- [examples/playground/src/state/voice.ts](../examples/playground/src/state/voice.ts) — complete working voice controller (the call dock UI is in `src/ui/CallDock.tsx`)
- [examples/playground/src/state/camera.ts](../examples/playground/src/state/camera.ts) and [stats.ts](../examples/playground/src/state/stats.ts) — camera controller and per-link Connection stats (`room.getMediaStats()`); tiles with peer views are in `src/ui/People.tsx` and the stage in `src/ui/Stage.tsx`
