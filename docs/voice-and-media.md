# Voice & Media

Meshpost provides a headless P2P voice chat controller (`createVoice`), tree-shakeable microphone device helpers (`listAudioInputs`, `onAudioInputsChange`), and low-level `MediaStream` primitives (`addStream`, `replaceStreamTrack`, `removeStream`) for video or screen sharing.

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
  // { micStatus, micError, deviceId, autoplayBlocked, deafened, volume,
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

`voice.close()` runs automatically when `room.leave()` is called — you do not need to close it manually unless you tear down voice while staying in the room. Multiple synchronous state mutations triggered inside an `onChange()` callback may coalesce into a single subsequent snapshot containing the latest state.

---

## 2. Three-state microphone lifecycle

| Action                                                      | Transition                                     | WebRTC impact                                                                                                                                 |
| ----------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice.toggleMic()` (first call) or `voice.startMic()`      | `'off' \| 'error'` → `'requesting'` → `'live'` | Acquires mic via `getUserMedia` and calls `room.addStream(stream, { tag: 'voice' })`. Concurrent calls while `'requesting'` coalesce.         |
| `voice.toggleMic()` (when live) or `voice.setMuted(true)`   | `'live'` → `'muted'`                           | Sets `track.enabled = false` (**zero renegotiation**, instant toggle).                                                                        |
| `voice.toggleMic()` (when muted) or `voice.setMuted(false)` | `'muted'` → `'live'`                           | Sets `track.enabled = true` (**zero renegotiation**).                                                                                         |
| `voice.stopMic()`                                           | any → `'off'`                                  | Detaches stream (`room.removeStream`), cancels any pending `getUserMedia`, and calls `track.stop()` so the OS microphone indicator turns off. |

If capture fails, `micStatus` becomes `'error'` and `micError` contains `{ code, message }` where `code` is `'permission-denied' | 'not-found' | 'in-use' | 'insecure-context' | 'room-closed' | 'unknown'`.

In plain `'off'` / `'error'` states with no pending `switchDevice()`, `voice.setMuted()` is a no-op. If the previous microphone track ends while an in-flight `switchDevice()` is still awaiting a replacement track, `voice.setMuted(true/false)` remembers the latest mute state and applies `track.enabled` before `room.addStream()` publishes the replacement.

---

## 3. Autoplay Policy & iOS Safari unlocking

Browsers often block remote `<audio autoplay>` playback until the user interacts with the page.

- With `autoUnlock: true` (default), `createVoice()` attaches lock-free `{ capture: true }` gesture listeners (`pointerdown`, `pointerup`, `touchend`, `click`, `keydown`) plus `visibilitychange` to resume the shared `AudioContext` and retry `audio.play()` automatically.
- Whenever any remote `<audio>` element rejects playback with `NotAllowedError`, `snap.autoplayBlocked` becomes `true`. Show a clickable banner wired to `voice.unlockAudio()` as a clear fallback.
- On iOS Safari (where `navigator.audioSession` exists), `createVoice()` switches `audioSession.type` to `'play-and-record'` while the mic is active and restores the previous mode across all exit paths (`stopMic`, errors, `close`, `room.leave`).

---

## 4. Microphone device picker & hot-switching

Use the tree-shakeable `listAudioInputs()` and `onAudioInputsChange()` helpers to populate a `<select>` both before and during a call, and hot-swap live microphones via `voice.switchDevice()` (using `room.replaceStreamTrack()` with zero SDP renegotiation while the current stream remains attached; if the previous stream was already detached after its track ended mid-switch, recovery re-publishes via `room.addStream()` with in-band SDP renegotiation for connected peers).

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
  // When 'live' or 'muted', swaps the active track via room.replaceStreamTrack() without SDP renegotiation
  // (or re-publishes via room.addStream() with in-band SDP renegotiation if the prior stream already ended).
  // When 'off', updates voice.deviceId immediately (cancelling any earlier in-flight switch and clearing micStopReason).
  await voice.switchDevice(nextId)
  // Ignore superseded change events so an earlier switch settling later never overwrites a newer choice.
  if (seq !== switchSeq) return
  if (
    voice.micError ||
    voice.micStopReason !== null ||
    (nextId !== null && voice.deviceId !== nextId)
  ) {
    // Switch did not apply (error, hardware mic ended mid-switch, or cancelled) — restore the
    // selector to voice.deviceId (note that micStatus may be 'error' or 'off' with no active mic)
    // and do not overwrite the saved preference.
    micSelect.value = voice.deviceId ?? ''
    return
  }
  localStorage.setItem('preferred-mic', nextId ?? '')
})
```

Key details:

- `listAudioInputs()` safely returns `[]` on non-DOM runtimes or if `enumerateDevices()` rejects, filters to `kind === 'audioinput'` entries with non-empty `deviceId`, deduplicates by `deviceId`, and trims labels (if you render a separate `"Default microphone"` option in your UI, you can filter synthetic `'default'` / `'communications'` aliases when real hardware devices are present, as in [examples/playground/voice.js](../examples/playground/voice.js)).
- `fallbackToDefaultOnNotFound: true` applies **only** to initial mic acquisition (`startMic()` / `toggleMic()`). An explicit live `switchDevice(brokenId)` still reports `'not-found'` so your UI can inform the user.
- Calling `voice.switchDevice(nextId)` while `micStatus === 'requesting'` supersedes the in-flight acquisition and starts requesting `nextId`; the promise returned by the superseded `startMic()` / `toggleMic()` call may resolve to `'off'` even after the replacement device becomes `'live'`.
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

## 6. Custom `MediaStream`s (video & screen sharing)

For camera video, screen sharing, or custom Web Audio pipelines, use the room's low-level media API directly. Always pass a distinct `tag` (e.g. `'screen'` or `'camera'`) so `createVoice()` (which defaults to `streamTag: 'voice'`) does not attach your screen-share audio as a voice peer!

```ts
// Broadcast screen share to all connected and future peers (or pass { to: peerId, tag: 'screen' })
const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
room.addStream(screenStream, { tag: 'screen' })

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
    removeVideoFor(peerId, stream)
  }
})

// Hot-swap a track (e.g. switch camera) with zero SDP renegotiation
async function swapVideoTrack(stream: MediaStream, newTrack: MediaStreamTrack) {
  const [oldTrack] = stream.getVideoTracks()
  if (!oldTrack) return
  await room.replaceStreamTrack(stream, oldTrack, newTrack)
  oldTrack.stop() // room.replaceStreamTrack() never stops oldTrack for you
}

// Stop sharing (for a targeted addStream(screenStream, { to: peerId }), call
// room.removeStream(screenStream, { to: peerId }) to clear that targeted registration too)
room.removeStream(screenStream)
for (const track of screenStream.getTracks()) track.stop() // room.removeStream() never stops local tracks
```

If your app mixes untagged legacy streams with `createVoice()`, set `strictStreamTag: true` on `createVoice()` so only streams explicitly tagged with `streamTag` (`'voice'`) are played by the voice controller.

---

## 7. Security model for voice & media

- **End-to-end transport encryption:** WebRTC encrypts all audio and video streams with **DTLS-SRTP** and all `RTCDataChannel` traffic with **DTLS** directly between peers. A TURN relay forwards only encrypted DTLS/SRTP packets and cannot decrypt voice, video, or messages.
- **Mandatory mutual authentication before any media flows:** In a password-protected room (`joinRoom(name, { password })`), every new `PeerLink` must complete DTLS-fingerprint-bound `HMAC-SHA256` challenge-response authentication (`meshpost/2/auth-init` + `meshpost/2/auth-proof`) before any local `MediaStream` track is attached (`0-RTT` media is disabled). Even if signaling is unencrypted or compromised, an unauthenticated peer receives zero audio/video SDP descriptions and zero RTP packets (assuming a standard RFC 8122-compliant WebRTC stack that verifies remote DTLS certificates against SDP; see [SECURITY.md](../SECURITY.md)).
- **Open rooms:** Rooms created without `password` perform no shared-secret authentication; anyone who joins can send and receive media streams.
- **What DTLS-SRTP does not protect against:**
  - An **authorized participant** (anyone who knows the room password) can receive and record broadcast audio/video streams. If your app restricts media to specific `createIdentity()` `userId`s, pass `{ to: peerId }` to `room.addStream()` after checking `room.peerUserId(peerId)`.
  - `privateTopic: true` reduces topic-name correlation on relays but does **not** hide the existence of network traffic, IP addresses, or call timing.
  - No additional application-layer media encryption (such as Insertable Streams / SFrame) is layered on top of DTLS-SRTP; the browser, OS, device hardware, and executing JavaScript remain part of the trusted computing base (TCB).

### Microphone capture vs. transmission states

| State / API call                                                                         | Hardware mic capturing?         | Sending over WebRTC?                                   | Notes                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Live** (`startMic()` / `setMuted(false)`)                                              | Yes (OS indicator on)           | Yes (live audio RTP)                                   | Active voice transmission.                                                                                                                                                                                                                                                                                                                                                                |
| **Soft-muted** (`setMuted(true)` / `toggleMic()`)                                        | **Yes** (OS indicator stays on) | Silence frames (`track.enabled = false`)               | Instant toggle with zero SDP renegotiation; hardware remains open.                                                                                                                                                                                                                                                                                                                        |
| **Detached** (`room.removeStream(stream)` / `room.removeStream(stream, { to: peerId })`) | Depends on caller               | **No** (once all registrations for a peer are cleared) | Removes RTP senders once neither a broadcast nor a targeted registration keeps `stream` active for that peer. `room.removeStream(stream)` clears only the broadcast registration; if the stream was also published with `addStream(stream, { to: peerId })`, that peer keeps receiving until `room.removeStream(stream, { to: peerId })` is called too. Does **not** call `track.stop()`. |
| **Released** (`voice.stopMic()` / `voice.close()`)                                       | **No** (OS indicator off)       | **No**                                                 | Detaches stream **and** calls `track.stop()`, releasing hardware access.                                                                                                                                                                                                                                                                                                                  |

See [SECURITY.md](../SECURITY.md) for the complete threat model.

---

## See also

- [Guide](./guide.md) — core rooms, channels, state, RPC, blobs, and identity
- [API Reference](./api.md#dimchanskymeshpostvoice) — exact `Voice`, `VoiceOptions`, and `VoiceSnapshot` types
- [Security Policy](../SECURITY.md) — threat model, guarantees, and limitations
- [examples/playground/voice.js](../examples/playground/voice.js) — complete working voice UI controller
