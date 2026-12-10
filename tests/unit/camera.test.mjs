// createCamera (docs/adr/0002 §2) over a real Room on the spec-faithful fake WebRTC hub, with a
// scripted getUserMedia: the intent loop, device / facing / quality changes with their fallbacks,
// ended / mute, the encoding ceiling each link gets, and what a peer's camera sees as `remote`.
// Room is real on purpose: a one-track publication is removed when its track ends, which a mock
// would hide (a mid-switch `ended` must republish fresh).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom } from '../../dist/room.js'
import {
  attachVideo,
  cameraMaxBitrate,
  classifyCameraError,
  createCameraWith
} from '../../dist/camera-controller.js'
import {
  FakeLocalTrack,
  FakeMediaStream,
  createFakeWebRtcHub,
  createMemoryBus,
  waitFor
} from './helpers/fake-webrtc.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const domError = (name) => Object.assign(new Error(name), { name })

// ---------------------------------------------------------------------------------------------
// Fake cameras
// ---------------------------------------------------------------------------------------------

let seq = 0
class CameraTrack extends FakeLocalTrack {
  constructor(settings) {
    super(`cam-${++seq}`, 'video')
    this._settings = settings
  }
  getSettings() {
    return { ...this._settings }
  }
  _mute(muted) {
    this.muted = muted
    this._dispatch(muted ? 'mute' : 'unmute')
  }
}

const devices = {
  front: { deviceId: 'front', facingMode: 'user', maxWidth: 1280, maxHeight: 720 },
  back: { deviceId: 'back', facingMode: 'environment', maxWidth: 1920, maxHeight: 1080 },
  desk: { deviceId: 'desk', facingMode: '', maxWidth: 1920, maxHeight: 1080 }
}

/**
 * A scripted getUserMedia. `plan(constraints, call)` may return an Error (rejected), 'hang' (never
 * settles), a Promise, or undefined (default capture). Default capture picks the device by
 * deviceId / facingMode (exact or ideal) and sizes to min(ideal, device max).
 */
function createMedia({ cameras = [devices.front, devices.back], plan } = {}) {
  const calls = []
  const tracks = []
  const pick = (c) => {
    const id = c.deviceId?.exact ?? c.deviceId?.ideal
    const facing = c.facingMode?.exact ?? c.facingMode?.ideal
    if (c.deviceId?.exact) return cameras.find((d) => d.deviceId === id)
    if (c.facingMode?.exact) return cameras.find((d) => d.facingMode === facing)
    return (
      cameras.find((d) => d.deviceId === id) ??
      cameras.find((d) => d.facingMode === facing) ??
      cameras[0]
    )
  }
  const capture = (c) => {
    const device = pick(c)
    if (!device) return Promise.reject(domError('OverconstrainedError'))
    const track = new CameraTrack({
      deviceId: device.deviceId,
      facingMode: device.facingMode,
      width: Math.min(c.width?.ideal ?? 640, device.maxWidth),
      height: Math.min(c.height?.ideal ?? 480, device.maxHeight),
      frameRate: 30
    })
    tracks.push(track)
    return Promise.resolve(new FakeMediaStream([track]))
  }
  const media = {
    calls,
    tracks,
    getUserMedia(constraints) {
      assert.equal(constraints.audio, false, 'the camera never captures audio')
      const call = calls.push(constraints.video)
      const planned = plan?.(constraints.video, call)
      if (planned instanceof Error) return Promise.reject(planned)
      if (planned === 'hang') return new Promise(() => {})
      if (planned) return planned
      return capture(constraints.video)
    },
    capture: (c) => capture(c),
    createStream: (list) => new FakeMediaStream(list),
    listVideoInputs: async () =>
      cameras.map((d) => ({ deviceId: d.deviceId, label: d.deviceId, groupId: '' }))
  }
  return media
}

const liveTracks = (media) => media.tracks.filter((t) => t.readyState === 'live')

// ---------------------------------------------------------------------------------------------
// Mesh
// ---------------------------------------------------------------------------------------------

function trackingPc(hub, list) {
  return class TrackingPC extends hub.FakeRTCPeerConnection {
    constructor(cfg) {
      super(cfg)
      list.push(this)
    }
  }
}

async function createMesh(count = 2, { password } = {}) {
  const hub = createFakeWebRtcHub()
  const bus = createMemoryBus()
  const name = `camera-${++seq}`
  const peers = []
  const join = () => {
    const pcs = []
    const room = joinRoom(name, {
      signaling: bus.signaling(),
      RTCPeerConnection: trackingPc(hub, pcs),
      ...(password ? { password } : {})
    })
    const errors = []
    room.onError((e) => errors.push(e))
    const peer = { room, pcs, errors }
    peers.push(peer)
    return peer
  }
  for (let i = 0; i < count; i++) join()
  const allConnected = () => peers.every((p) => p.room.peers.length === peers.length - 1)
  await waitFor(allConnected, 5000)
  return {
    hub,
    peers,
    join,
    pcBetween(from, to) {
      return from.pcs.find(
        (pc) => pc.connectionState !== 'closed' && to.pcs.includes(hub.peerOf(pc))
      )
    },
    /** The parameters in force on `from`'s video sender towards `to`. */
    encodingTo(from, to) {
      const sender = this.pcBetween(from, to)
        ?.getSenders()
        .find((s) => s.track?.kind === 'video')
      return sender?._encoding
    },
    /** The sending track `to` currently receives from `from`'s camera. */
    receivedFrom(to, from, camera) {
      const entry = camera.getSnapshot().remote.find((r) => r.peerId === from.room.id)
      return entry?.stream.getVideoTracks()[0]?._source
    },
    close() {
      for (const p of peers) p.room.leave()
    }
  }
}

/** A mesh where peer 0 has a camera on `media`, and peer 1 a receive-only camera. */
async function setup(options = {}, media = createMedia(options.media), internal) {
  const mesh = await createMesh(options.count ?? 2, options.mesh)
  const [a, b] = mesh.peers
  const camera = createCameraWith(a.room, options.camera, media, internal)
  const viewer = createCameraWith(b.room, undefined, createMedia())
  return { mesh, a, b, camera, viewer, media }
}

// ---------------------------------------------------------------------------------------------

describe('createCamera', () => {
  it('starts, publishes video only with the preset ceiling, and a peer sees it as remote', async () => {
    const t = await setup()
    try {
      const pending = t.camera.startCamera()
      // getUserMedia runs synchronously inside the call (a gesture is needed for capture).
      assert.equal(t.media.calls.length, 1)
      assert.equal(t.camera.getSnapshot().status, 'requesting')
      assert.equal(await pending, 'live')
      const snap = t.camera.getSnapshot()
      assert.equal(snap.status, 'live')
      assert.equal(snap.deviceId, 'front')
      assert.equal(snap.facingMode, 'user')
      assert.equal(snap.quality, '720p')
      assert.deepEqual(snap.settings, { width: 1280, height: 720, frameRate: 30 })
      assert.deepEqual(snap.localStream.getTracks(), [t.media.tracks[0]])
      assert.equal(t.media.tracks[0].contentHint, 'motion')
      assert.deepEqual(t.media.calls[0].width, { ideal: 1280 })
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === t.media.tracks[0])
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 2_500_000)
      assert.equal(t.viewer.getSnapshot().remote.length, 1)
      assert.equal(t.viewer.getSnapshot().status, 'off', 'the viewer captured nothing')
      assert.deepEqual(t.a.errors, [])
    } finally {
      t.mesh.close()
    }
  })

  it('stopCamera releases the device, unpublishes, and a late getUserMedia result is discarded', async () => {
    let release
    const t = await setup({
      media: {
        plan: (c, call) =>
          call === 2
            ? new Promise((resolve) => {
                release = resolve
              })
            : undefined
      }
    })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      t.camera.stopCamera()
      const snap = t.camera.getSnapshot()
      assert.equal(snap.status, 'off')
      assert.equal(snap.stopReason, 'stopped')
      assert.equal(snap.localStream, null)
      assert.equal(liveTracks(t.media).length, 0)
      await waitFor(() => t.viewer.getSnapshot().remote.length === 0)
      // Start again, stop while getUserMedia is pending: the late track is stopped, never sent.
      const pending = t.camera.startCamera()
      t.camera.stopCamera()
      assert.equal(await pending, 'off')
      const late = await t.media.capture({})
      release(late)
      await sleep(20)
      assert.equal(late.getTracks()[0].readyState, 'ended')
      assert.equal(t.camera.getSnapshot().status, 'off')
      await sleep(100)
      assert.equal(t.viewer.getSnapshot().remote.length, 0)
    } finally {
      t.mesh.close()
    }
  })

  it('maps capture errors and reports them as the error state', async () => {
    for (const [name, code] of [
      ['NotAllowedError', 'permission-denied'],
      ['NotFoundError', 'not-found'],
      ['OverconstrainedError', 'not-found'],
      ['NotReadableError', 'in-use'],
      ['AbortError', 'in-use'],
      ['SecurityError', 'insecure-context'],
      ['TypeError', 'unknown']
    ]) {
      assert.equal(classifyCameraError(domError(name)).code, code, name)
    }
    const t = await setup({ media: { plan: () => domError('NotAllowedError') } })
    try {
      assert.equal(await t.camera.startCamera(), 'error')
      assert.equal(t.camera.getSnapshot().error.code, 'permission-denied')
      // No getUserMedia at all (insecure context).
      const bare = createCameraWith(
        t.a.room,
        { streamTag: 'cam2' },
        {
          ...createMedia(),
          getUserMedia: undefined
        }
      )
      assert.equal(await bare.startCamera(), 'error')
      assert.equal(bare.getSnapshot().error.code, 'insecure-context')
    } finally {
      t.mesh.close()
    }
  })

  it('falls back to the default camera for a missing saved device, never for a switchDevice choice', async () => {
    const t = await setup({ camera: { deviceId: 'gone', fallbackToDefaultOnNotFound: true } })
    try {
      assert.equal(await t.camera.startCamera(), 'live')
      assert.equal(t.camera.getSnapshot().deviceId, 'front')
      assert.equal(t.camera.getSnapshot().error, null)
      // An explicit switch to a missing device does not fall back: it keeps the live camera.
      assert.equal(await t.camera.switchDevice('gone'), 'live')
      assert.equal(t.camera.getSnapshot().error.code, 'not-found')
      assert.equal(t.camera.getSnapshot().deviceId, 'front')
      // A missing device preselected while off does not fall back either.
      t.camera.stopCamera()
      assert.equal(await t.camera.switchDevice('also-gone'), 'off')
      assert.equal(await t.camera.startCamera(), 'error')
      assert.equal(t.camera.getSnapshot().error.code, 'not-found')
      // The saved device still falls back on a later start.
      assert.equal(await t.camera.switchDevice('gone'), 'off')
      assert.equal(await t.camera.startCamera(), 'live')
      assert.equal(t.camera.getSnapshot().deviceId, 'front')
    } finally {
      t.mesh.close()
    }
  })

  it('switchDevice opens the new camera first, swaps it in place, and keeps the stream for peers', async () => {
    let oldStillLive
    const t = await setup({
      media: {
        plan: (c, call) => {
          if (call === 2) oldStillLive = t.media.tracks[0].readyState === 'live'
        }
      }
    })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      const remoteBefore = t.viewer.getSnapshot().remote[0].stream
      const previewBefore = t.camera.getSnapshot().localStream
      assert.equal(await t.camera.switchDevice('back'), 'live')
      assert.equal(
        oldStillLive,
        true,
        'open-first: the old camera was live while the new one opened'
      )
      assert.deepEqual(t.media.calls[1].deviceId, { exact: 'back' })
      const snap = t.camera.getSnapshot()
      assert.equal(snap.deviceId, 'back')
      assert.equal(snap.facingMode, 'environment')
      assert.notEqual(snap.localStream, previewBefore, 'a new preview stream per track')
      assert.equal(t.media.tracks[0].readyState, 'ended')
      assert.equal(liveTracks(t.media).length, 1)
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === t.media.tracks[1])
      assert.equal(t.viewer.getSnapshot().remote[0].stream, remoteBefore, 'no renegotiated stream')
      assert.deepEqual(t.a.errors, [])
    } finally {
      t.mesh.close()
    }
  })

  it('a failed switch keeps the current camera live and reports why', async () => {
    const t = await setup({
      media: { plan: (c, call) => (call === 2 ? domError('NotAllowedError') : undefined) }
    })
    try {
      await t.camera.startCamera()
      assert.equal(await t.camera.switchDevice('back'), 'live')
      const snap = t.camera.getSnapshot()
      assert.equal(snap.error.code, 'permission-denied')
      assert.equal(snap.deviceId, 'front')
      assert.equal(t.media.tracks[0].readyState, 'live')
      // The intent went back to the live device: nothing retries on its own.
      await sleep(50)
      assert.equal(t.media.calls.length, 2)
    } finally {
      t.mesh.close()
    }
  })

  for (const busy of ['NotReadableError', 'AbortError']) {
    it(`a camera that cannot open while another is open (${busy}) is retried after stopping the current one`, async () => {
      const t = await setup({
        media: {
          plan: (c, call) =>
            call === 2 && t.media.tracks[0].readyState === 'live' ? domError(busy) : undefined
        }
      })
      try {
        await t.camera.startCamera()
        assert.equal(await t.camera.switchDevice('back'), 'live')
        assert.equal(t.media.calls.length, 3)
        assert.equal(t.camera.getSnapshot().deviceId, 'back')
        assert.equal(t.camera.getSnapshot().error, null)
        await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === t.media.tracks[1])
      } finally {
        t.mesh.close()
      }
    })
  }

  it('setQuality reopens the same camera stop-first and writes the new ceiling', async () => {
    let oldStopped
    const t = await setup({
      media: {
        cameras: [devices.back],
        plan: (c, call) => {
          if (call === 2) oldStopped = t.media.tracks[0].readyState === 'ended'
        }
      }
    })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 2_500_000)
      assert.equal(await t.camera.setQuality('360p'), 'live')
      assert.equal(oldStopped, true, 'the same camera is reopened only after it was stopped')
      assert.deepEqual(t.media.calls[1].width, { ideal: 640 })
      assert.equal(t.camera.getSnapshot().quality, '360p')
      assert.deepEqual(t.camera.getSnapshot().settings, { width: 640, height: 360, frameRate: 30 })
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 800_000)
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === t.media.tracks[1])
      // Up again: 1080p on a 1080p camera.
      assert.equal(await t.camera.setQuality('1080p'), 'live')
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 4_500_000)
      // Off: setQuality only preselects.
      t.camera.stopCamera()
      assert.equal(await t.camera.setQuality('360p'), 'off')
      assert.equal(t.media.calls.length, 3)
      assert.equal(t.camera.getSnapshot().quality, '360p')
    } finally {
      t.mesh.close()
    }
  })

  it('the ceiling never exceeds what the camera actually captures', () => {
    assert.equal(cameraMaxBitrate('1080p', { width: 1280, height: 720 }), 2_500_000)
    assert.equal(cameraMaxBitrate('auto', { width: 1920, height: 1080 }), 4_500_000)
    assert.equal(cameraMaxBitrate('auto', { width: 640, height: 480 }), 800_000)
    assert.equal(cameraMaxBitrate('720p', { width: 1080, height: 1920 }), 2_500_000, 'portrait')
    assert.equal(cameraMaxBitrate('360p', { width: 1920, height: 1080 }), 800_000)
    assert.equal(cameraMaxBitrate('720p', {}), 2_500_000, 'unknown size: the preset')
  })

  it('a failed reopen after the old camera stopped goes back to the previous one', async () => {
    const t = await setup({
      media: { plan: (c, call) => (call === 2 ? domError('NotReadableError') : undefined) }
    })
    try {
      await t.camera.startCamera()
      assert.equal(await t.camera.setQuality('360p'), 'live')
      const snap = t.camera.getSnapshot()
      assert.equal(snap.quality, '720p', 'back to what was live')
      assert.equal(snap.error.code, 'in-use', 'and why the change failed')
      assert.equal(t.media.calls.length, 3)
      assert.deepEqual(t.media.calls[2].width, { ideal: 1280 })
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === t.media.tracks[1])
    } finally {
      t.mesh.close()
    }
  })

  it('when neither the new nor the previous camera opens, the camera is unpublished', async () => {
    const t = await setup({
      media: { plan: (c, call) => (call >= 2 ? domError('NotReadableError') : undefined) }
    })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      assert.equal(await t.camera.setQuality('360p'), 'error')
      assert.equal(t.camera.getSnapshot().error.code, 'in-use')
      assert.equal(t.camera.getSnapshot().localStream, null)
      assert.equal(liveTracks(t.media).length, 0)
      // Peers never keep a frozen frame from a stopped track.
      await waitFor(() => t.viewer.getSnapshot().remote.length === 0)
    } finally {
      t.mesh.close()
    }
  })

  it('a reopen that never returns is bounded: the camera is unpublished', async () => {
    const t = await setup(
      { media: { plan: (c, call) => (call >= 2 ? 'hang' : undefined) } },
      undefined,
      { restartTimeoutMs: 100 }
    )
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      const started = Date.now()
      const pending = t.camera.setQuality('360p')
      await sleep(10)
      const mid = t.camera.getSnapshot()
      assert.equal(mid.status, 'live')
      assert.equal(mid.switching, true)
      assert.equal(mid.localStream, null, 'no preview of a stopped track')
      assert.equal(await pending, 'error')
      // One deadline for the whole frozen gap: the reopen of the previous camera does not get
      // a fresh one.
      assert.ok(Date.now() - started < 190, `gap bounded once (${Date.now() - started} ms)`)
      assert.equal(t.media.calls.length, 2, 'no reopen once the deadline has passed')
      assert.match(t.camera.getSnapshot().error.message, /did not restart/)
      await waitFor(() => t.viewer.getSnapshot().remote.length === 0)
    } finally {
      t.mesh.close()
    }
  })

  it('flip: front ↔ back stop-first; untouched with a single camera; next device on desktops', async () => {
    let oldStopped
    const t = await setup({
      media: {
        plan: (c, call) => {
          if (call === 2) oldStopped = t.media.tracks[0].readyState === 'ended'
        }
      }
    })
    try {
      await t.camera.startCamera()
      assert.equal(await t.camera.flip(), 'live')
      assert.equal(oldStopped, true)
      assert.deepEqual(t.media.calls[1].facingMode, { exact: 'environment' })
      assert.equal(t.camera.getSnapshot().facingMode, 'environment')
      assert.equal(await t.camera.flip(), 'live')
      assert.equal(t.camera.getSnapshot().facingMode, 'user')
    } finally {
      t.mesh.close()
    }
    const single = await setup({ media: { cameras: [devices.front] } })
    try {
      await single.camera.startCamera()
      assert.equal(await single.camera.flip(), 'live')
      assert.equal(single.media.calls.length, 1, 'nothing reopened')
      assert.equal(single.camera.getSnapshot().error, null)
      assert.equal(single.media.tracks[0].readyState, 'live')
    } finally {
      single.mesh.close()
    }
    const desk = await setup({
      media: { cameras: [devices.desk, { ...devices.desk, deviceId: 'desk2' }] }
    })
    try {
      await desk.camera.startCamera()
      assert.equal(desk.camera.getSnapshot().facingMode, null, "'' is not a facing")
      assert.equal(await desk.camera.flip(), 'live')
      assert.deepEqual(desk.media.calls[1].deviceId, { exact: 'desk2' })
      assert.equal(desk.camera.getSnapshot().deviceId, 'desk2')
    } finally {
      desk.mesh.close()
    }
  })

  it('a track that ends on its own turns the camera off and unpublishes it', async () => {
    const t = await setup()
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      t.media.tracks[0]._end()
      const snap = t.camera.getSnapshot()
      assert.equal(snap.status, 'off')
      assert.equal(snap.stopReason, 'ended')
      await waitFor(() => t.viewer.getSnapshot().remote.length === 0)
    } finally {
      t.mesh.close()
    }
  })

  it('the old track ending mid-switch (as phones do) publishes the new camera fresh', async () => {
    const t = await setup({
      camera: { quality: '360p' },
      media: {
        plan: (c, call) => {
          if (call !== 2) return undefined
          // Opening the other camera ends the current one, and the room drops its publication.
          t.media.tracks[0]._end()
          return sleep(50).then(() => t.media.capture(c))
        }
      }
    })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      assert.equal(await t.camera.switchDevice('back'), 'live')
      const snap = t.camera.getSnapshot()
      assert.equal(snap.deviceId, 'back')
      assert.equal(snap.error, null)
      assert.equal(snap.stopReason, null)
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === t.media.tracks[1])
      // The fresh publication gets the preset ceiling again (the library default would be 2.5M).
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 800_000)
      assert.equal(t.viewer.getSnapshot().remote.length, 1)
      assert.deepEqual(
        t.a.errors.filter((e) => e.code !== 'encoding-failed'),
        []
      )
    } finally {
      t.mesh.close()
    }
  })

  // The old track ends inside the change (phones; an unplugged camera). Room drops the one-track
  // publication. Every way out of the change must leave a published camera or an honest error.
  const endsMidSwitch = (outcome) => (c, call) => {
    if (call !== 2) return outcome(c, call)
    t_.media.tracks[0]._end()
    return sleep(20).then(() => Promise.reject(domError('NotReadableError')))
  }
  let t_
  it('old track ended mid-switch, new camera fails: the previous camera is reopened and published', async () => {
    const t = (t_ = await setup({ media: { plan: endsMidSwitch(() => undefined) } }))
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      assert.equal(await t.camera.switchDevice('back'), 'live')
      const snap = t.camera.getSnapshot()
      assert.equal(snap.deviceId, 'front')
      assert.equal(snap.error.code, 'in-use')
      assert.equal(snap.switching, false)
      assert.notEqual(snap.localStream, null)
      assert.equal(t.media.calls.length, 3)
      assert.equal(liveTracks(t.media).length, 1)
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === t.media.tracks[1])
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 2_500_000)
    } finally {
      t.mesh.close()
    }
  })

  it('old track ended mid-switch, nothing opens: unpublished with an error (no zombie live)', async () => {
    const t = (t_ = await setup({
      media: {
        plan: endsMidSwitch((c, call) => (call > 2 ? domError('NotReadableError') : undefined))
      }
    }))
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      assert.equal(await t.camera.switchDevice('back'), 'error')
      assert.equal(t.camera.getSnapshot().localStream, null)
      assert.equal(liveTracks(t.media).length, 0)
      await waitFor(() => t.viewer.getSnapshot().remote.length === 0)
      // And it starts again normally.
      t.media.calls.length = 0
    } finally {
      t.mesh.close()
    }
  })

  it('old track ended mid-switch, then switched back: the original camera is reopened', async () => {
    let release
    const t = await setup({
      media: {
        plan: (c, call) => {
          if (call !== 2) return undefined
          t.media.tracks[0]._end()
          return new Promise((r) => (release = r)).then(() => t.media.capture(c))
        }
      }
    })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      const toBack = t.camera.switchDevice('back')
      await sleep(5)
      const back = t.camera.switchDevice('front')
      release()
      assert.equal(await back, 'live')
      assert.equal(await toBack, 'live')
      const snap = t.camera.getSnapshot()
      assert.equal(snap.deviceId, 'front')
      assert.equal(snap.switching, false)
      const live = liveTracks(t.media)
      assert.equal(live.length, 1)
      assert.equal(live[0].getSettings().deviceId, 'front')
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === live[0])
    } finally {
      t.mesh.close()
    }
  })

  it('commands during the frozen gap: stop releases everything; a new quality wins', async () => {
    let release
    const t = await setup({
      media: {
        plan: (c, call) =>
          call === 2 ? new Promise((r) => (release = r)).then(() => t.media.capture(c)) : undefined
      }
    })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      const pending = t.camera.setQuality('360p')
      await sleep(5)
      assert.equal(t.camera.getSnapshot().switching, true)
      assert.equal(await t.camera.setQuality('1080p'), 'live')
      assert.equal(t.camera.getSnapshot().quality, '1080p')
      assert.deepEqual(t.media.calls.at(-1).width, { ideal: 1920 })
      await t.camera.stopCamera()
      release()
      assert.equal(await pending, 'live', 'settled with the 1080p camera that superseded it')
      await sleep(10)
      assert.equal(liveTracks(t.media).length, 0, 'the late 360p track is stopped on arrival')
      await waitFor(() => t.viewer.getSnapshot().remote.length === 0)
    } finally {
      t.mesh.close()
    }
  })

  it('the old track ending inside an open-first switch that never returns is still bounded', async () => {
    const t = await setup(
      {
        media: {
          plan: (c, call) => {
            if (call !== 2) return undefined
            t.media.tracks[0]._end()
            return 'hang'
          }
        }
      },
      undefined,
      { restartTimeoutMs: 100 }
    )
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      const started = Date.now()
      assert.equal(await t.camera.switchDevice('back'), 'error')
      assert.ok(Date.now() - started < 190, `bounded (${Date.now() - started} ms)`)
      assert.equal(t.media.calls.length, 2, 'no reopen past the deadline')
      assert.equal(t.camera.getSnapshot().localStream, null)
      assert.match(t.camera.getSnapshot().error.message, /did not restart/)
    } finally {
      t.mesh.close()
    }
  })

  it('a revert during the swap, then the old track ending, reports the end and no bogus error', async () => {
    let release
    const t = await setup()
    try {
      await t.camera.startCamera()
      await waitFor(() => t.viewer.getSnapshot().remote.length === 1)
      const room = t.a.room
      const replace = room.replaceStreamTrack.bind(room)
      room.replaceStreamTrack = async (...args) => {
        await new Promise((r) => (release = r))
        return replace(...args)
      }
      const toBack = t.camera.switchDevice('back')
      await waitFor(() => release)
      t.camera.switchDevice(null)
      t.media.tracks[0]._end()
      release()
      assert.equal(await toBack, 'off')
      const snap = t.camera.getSnapshot()
      assert.equal(snap.stopReason, 'ended')
      assert.equal(snap.error, null)
      assert.equal(liveTracks(t.media).length, 0)
    } finally {
      t.mesh.close()
    }
  })

  it('a quality change writes its ceiling once, with the swap', async () => {
    const t = await setup({ camera: { quality: '360p' } })
    try {
      await t.camera.startCamera()
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 800_000)
      const sender = t.mesh
        .pcBetween(t.a, t.b)
        .getSenders()
        .find((x) => x.track?.kind === 'video')
      const log = []
      const set = sender.setParameters.bind(sender)
      sender.setParameters = (p) => {
        log.push(p.encodings[0].maxBitrate)
        return set(p)
      }
      const replace = sender.replaceTrack.bind(sender)
      sender.replaceTrack = (track) => {
        log.push('replace')
        return replace(track)
      }
      assert.equal(await t.camera.setQuality('1080p'), 'live')
      await sleep(100)
      // The front camera captures 1280×720 at most: 1080p is capped by what it captures.
      assert.deepEqual(log, ['replace', 2_500_000])
    } finally {
      t.mesh.close()
    }
  })

  it('flip falls back to the next camera when no camera faces the other way', async () => {
    const t = await setup({ media: { cameras: [devices.front, devices.desk] } })
    try {
      await t.camera.startCamera()
      assert.equal(await t.camera.flip(), 'live')
      assert.deepEqual(t.media.calls[1].facingMode, { exact: 'environment' })
      assert.equal(t.camera.getSnapshot().deviceId, 'desk')
      assert.equal(t.camera.getSnapshot().error, null)
      assert.equal(liveTracks(t.media).length, 1)
    } finally {
      t.mesh.close()
    }
  })

  it('the room closing while the camera opens leaves nothing running', async () => {
    let release
    const t = await setup({
      media: {
        plan: (c) => new Promise((r) => (release = r)).then(() => t.media.capture(c))
      }
    })
    try {
      const pending = t.camera.startCamera()
      t.a.room.leave()
      release()
      assert.equal(await pending, 'off')
      await sleep(10)
      assert.equal(liveTracks(t.media).length, 0)
      assert.equal(t.camera.getSnapshot().status, 'off')
    } finally {
      t.mesh.close()
    }
  })

  it('an ended camera is not reported with an earlier switch error', async () => {
    const t = await setup({
      media: { plan: (c, call) => (call === 2 ? domError('NotFoundError') : undefined) }
    })
    try {
      await t.camera.startCamera()
      await t.camera.switchDevice('nope')
      assert.equal(t.camera.getSnapshot().error.code, 'not-found')
      t.media.tracks[0]._end()
      const snap = t.camera.getSnapshot()
      assert.equal(snap.status, 'off')
      assert.equal(snap.stopReason, 'ended')
      assert.equal(snap.error, null)
    } finally {
      t.mesh.close()
    }
  })

  it('mute marks the camera interrupted (frozen frames), unmute clears it', async () => {
    const t = await setup()
    try {
      await t.camera.startCamera()
      const seen = []
      t.camera.onChange((s) => seen.push(s.interrupted))
      t.media.tracks[0]._mute(true)
      await sleep(0)
      assert.equal(t.camera.getSnapshot().interrupted, true)
      t.media.tracks[0]._mute(false)
      await sleep(0)
      assert.equal(t.camera.getSnapshot().interrupted, false)
      assert.deepEqual(seen, [true, false])
    } finally {
      t.mesh.close()
    }
  })

  it('overlapping commands settle to the last intent with one live track', async () => {
    const t = await setup({ media: { plan: (c) => sleep(20).then(() => t.media.capture(c)) } })
    try {
      const first = t.camera.startCamera()
      t.camera.switchDevice('back')
      t.camera.setQuality('360p')
      t.camera.stopCamera()
      const last = t.camera.startCamera()
      t.camera.switchDevice('front')
      assert.equal(await last, 'live')
      assert.equal(await first, 'live', 'a superseded call settles with the final status')
      await sleep(100)
      const snap = t.camera.getSnapshot()
      assert.equal(snap.deviceId, 'front')
      assert.equal(snap.quality, '360p')
      assert.equal(liveTracks(t.media).length, 1)
      await waitFor(() => t.mesh.receivedFrom(t.b, t.a, t.viewer) === liveTracks(t.media)[0])
    } finally {
      t.mesh.close()
    }
  })

  it('snapshots are stable until something changes; onChange is coalesced', async () => {
    const t = await setup()
    try {
      const s0 = t.camera.getSnapshot()
      assert.equal(t.camera.getSnapshot(), s0)
      let calls = 0
      t.camera.onChange(() => calls++)
      await t.camera.startCamera()
      await sleep(0)
      const s1 = t.camera.getSnapshot()
      assert.notEqual(s1, s0)
      assert.equal(t.camera.getSnapshot(), s1)
      assert.equal(Object.isFrozen(s1), true)
      assert.ok(calls >= 1 && calls <= 3)
    } finally {
      t.mesh.close()
    }
  })

  it('a targeted camera reaches only its peer', async () => {
    const mesh = await createMesh(3)
    try {
      const [a, b, c] = mesh.peers
      const media = createMedia()
      const camera = createCameraWith(a.room, { to: b.room.id }, media)
      const atB = createCameraWith(b.room, undefined, createMedia())
      const atC = createCameraWith(c.room, undefined, createMedia())
      await camera.startCamera()
      await waitFor(() => atB.getSnapshot().remote.length === 1)
      await waitFor(() => mesh.encodingTo(a, b)?.maxBitrate === 2_500_000)
      await sleep(100)
      assert.equal(atC.getSnapshot().remote.length, 0)
      assert.equal(await camera.switchDevice('back'), 'live')
      await waitFor(() => mesh.receivedFrom(b, a, atB) === media.tracks[1])
      assert.equal(atC.getSnapshot().remote.length, 0)
    } finally {
      mesh.close()
    }
  })

  it('validates options and closes with the room', async () => {
    const t = await setup()
    try {
      const make = (o) => createCameraWith(t.a.room, o, createMedia())
      assert.throws(() => make({ quality: '4k' }), TypeError)
      assert.throws(() => make({ deviceId: 'x', facingMode: 'user' }), TypeError)
      assert.throws(() => make({ facingMode: 'left' }), TypeError)
      assert.throws(() => make({ streamTag: 'bad tag!' }), TypeError)
      assert.throws(() => make({ to: 5 }), TypeError)
      assert.throws(() => make({ fallbackToDefaultOnNotFound: 'yes' }), TypeError)
      assert.throws(() => createCameraWith({}, undefined, createMedia()), TypeError)
      await assert.rejects(async () => t.camera.setQuality('8k'), TypeError)
      await t.camera.startCamera()
      t.a.room.leave()
      assert.equal(t.camera.getSnapshot().status, 'off')
      assert.equal(liveTracks(t.media).length, 0)
      assert.equal(await t.camera.startCamera(), 'off')
    } finally {
      t.mesh.close()
    }
  })
})

describe('attachVideo', () => {
  it('sets the mobile-safe flags, plays, and detaches only its own stream', async () => {
    let played = 0
    const el = {
      srcObject: null,
      muted: false,
      playsInline: false,
      autoplay: false,
      play() {
        played++
        return Promise.reject(new Error('autoplay refused'))
      }
    }
    const s1 = new FakeMediaStream([])
    const detach = attachVideo(el, s1)
    assert.equal(el.srcObject, s1)
    assert.equal(el.muted, true)
    assert.equal(el.playsInline, true)
    assert.equal(el.autoplay, true)
    assert.equal(played, 1)
    const s2 = new FakeMediaStream([])
    attachVideo(el, s2, { muted: false })
    assert.equal(el.muted, false)
    detach()
    assert.equal(el.srcObject, s2, 'a stale detach leaves the newer stream')
    assert.throws(() => attachVideo({}, s1), TypeError)
  })
})

describe('peer views', () => {
  const settle = () => sleep(300) // past the 250 ms view interval
  async function trio(cameraOptions = {}, media = createMedia()) {
    const mesh = await createMesh(3)
    const [a, b, c] = mesh.peers
    const camera = createCameraWith(a.room, cameraOptions, media)
    const atB = createCameraWith(b.room, undefined, createMedia())
    const atC = createCameraWith(c.room, undefined, createMedia())
    await camera.startCamera()
    await waitFor(
      () => atB.getSnapshot().remote.length === 1 && atC.getSnapshot().remote.length === 1
    )
    await waitFor(() => mesh.encodingTo(a, b)?.maxBitrate === 2_500_000)
    return { mesh, a, b, c, camera, atB, atC, media }
  }

  it('a small tile lowers only that viewer’s link; hidden pauses it; releasing restores it', async () => {
    const t = await trio()
    try {
      const view = t.atB.viewPeer(t.a.room.id)
      view.set({ width: 320, height: 180 })
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy === 4)
      assert.equal(t.mesh.encodingTo(t.a, t.b).maxBitrate, 156_250)
      assert.equal(t.mesh.encodingTo(t.a, t.c).scaleResolutionDownBy ?? 1, 1, 'C untouched')
      assert.equal(t.mesh.encodingTo(t.a, t.c).maxBitrate, 2_500_000)
      await settle()
      view.set(null)
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.active === false)
      assert.notEqual(t.mesh.encodingTo(t.a, t.c).active, false)
      await settle()
      view.release()
      await waitFor(
        () =>
          t.mesh.encodingTo(t.a, t.b)?.active !== false &&
          (t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy ?? 1) === 1 &&
          t.mesh.encodingTo(t.a, t.b)?.maxBitrate === 2_500_000
      )
    } finally {
      t.mesh.close()
    }
  })

  it('a camera change keeps the views and recomputes them against the new capture size', async () => {
    const t = await trio({ quality: '1080p' })
    try {
      t.atB.viewPeer(t.a.room.id).set({ width: 320, height: 180 })
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy === 4) // 1280×720
      assert.equal(await t.camera.switchDevice('back'), 'live') // 1920×1080
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy === 6)
      assert.equal(t.mesh.encodingTo(t.a, t.b).maxBitrate, 150_000)
    } finally {
      t.mesh.close()
    }
  })

  it('a restarted camera starts every link at the preset and viewers re-send by themselves', async () => {
    const t = await trio()
    try {
      t.atB.viewPeer(t.a.room.id).set(null)
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.active === false)
      t.camera.stopCamera()
      await waitFor(() => t.atB.getSnapshot().remote.length === 0)
      assert.equal(await t.camera.startCamera(), 'live')
      await waitFor(() => t.atB.getSnapshot().remote.length === 1)
      // The tile is still hidden: B re-sends for the new stream.
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.active === false)
      assert.notEqual(t.mesh.encodingTo(t.a, t.c)?.active, false)
    } finally {
      t.mesh.close()
    }
  })

  it('a recreated viewer (e.g. React StrictMode) is not ignored', async () => {
    const t = await trio()
    try {
      t.atB.viewPeer(t.a.room.id).set({ width: 320, height: 180 })
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy === 4)
      t.atB.close()
      const again = createCameraWith(t.b.room, undefined, createMedia())
      await settle()
      again.viewPeer(t.a.room.id).set({ width: 640, height: 360 })
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy === 2)
    } finally {
      t.mesh.close()
    }
  })

  it('views for another stream, another tag, or to a targeted camera from others are ignored', async () => {
    const mesh = await createMesh(3)
    try {
      const [a, b, c] = mesh.peers
      const camera = createCameraWith(a.room, { to: b.room.id }, createMedia())
      const atB = createCameraWith(b.room, undefined, createMedia())
      await camera.startCamera()
      await waitFor(() => atB.getSnapshot().remote.length === 1)
      await waitFor(() => mesh.encodingTo(a, b)?.maxBitrate === 2_500_000)
      const streamId = atB.getSnapshot().remote[0].stream.id
      const { createViewChannel } = await import('../../dist/video-views.js')
      const fromC = createViewChannel(c.room)
      const fromB = createViewChannel(b.room)
      fromC.send({ tag: 'camera', id: streamId, view: 'hidden' }, { to: a.room.id })
      fromB.send({ tag: 'screen', id: streamId, view: 'hidden' }, { to: a.room.id })
      fromB.send({ tag: 'camera', id: 'other', view: 'hidden' }, { to: a.room.id })
      await sleep(100)
      assert.notEqual(mesh.encodingTo(a, b)?.active, false)
      fromB.send({ tag: 'camera', id: streamId, view: 'hidden' }, { to: a.room.id })
      await waitFor(() => mesh.encodingTo(a, b)?.active === false) // the real one applies
    } finally {
      mesh.close()
    }
  })

  it('a closed viewer does not leave its link hidden', async () => {
    const t = await trio()
    try {
      t.atB.viewPeer(t.a.room.id).set(null)
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.active === false)
      t.atB.close()
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.active !== false)
    } finally {
      t.mesh.close()
    }
  })

  it('views apply at most once per interval per peer; the latest wins', async () => {
    const t = await trio()
    try {
      const { createViewChannel } = await import('../../dist/video-views.js')
      const raw = createViewChannel(t.b.room)
      const id = t.atB.getSnapshot().remote[0].stream.id
      raw.send({ tag: 'camera', id, view: [320, 180] }, { to: t.a.room.id })
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy === 4)
      const applied = Date.now()
      raw.send({ tag: 'camera', id, view: [960, 540] }, { to: t.a.room.id })
      raw.send({ tag: 'camera', id, view: [640, 360] }, { to: t.a.room.id })
      await sleep(120)
      assert.equal(t.mesh.encodingTo(t.a, t.b).scaleResolutionDownBy, 4, 'held back')
      await waitFor(() => t.mesh.encodingTo(t.a, t.b)?.scaleResolutionDownBy === 2)
      assert.ok(Date.now() - applied >= 240, 'not before the interval')
    } finally {
      t.mesh.close()
    }
  })
})
