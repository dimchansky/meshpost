// Camera e2e peer fixture: the harness page with the library, a password room on tabSignaling,
// a createCamera() instance, and probes. getUserMedia is canvas-backed unless realCamera is set.
import { harness } from './env.mjs'
import { library } from './library.mjs'

/** A page in `room` with a camera on a canvas-backed getUserMedia (or the real one). */
export async function cameraPeer(
  context,
  room,
  { roomPassword = 'camera-e2e-room-secret', realCamera = false } = {}
) {
  const page = await context.newPage()
  await page.goto(harness)
  await page.addScriptTag({ content: library })
  await page.evaluate(
    ([roomName, roomPassword, realCamera]) => {
      window.pcs = []
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Native {
        constructor(config) {
          super(config)
          pcs.push(this)
        }
      }
      window.captured = []
      if (!realCamera) {
        // A moving canvas stands in for a camera (sized by the requested ideal).
        const fake = async (constraints) => {
          const v = constraints.video ?? {}
          const canvas = document.createElement('canvas')
          canvas.width = v.width?.ideal ?? 640
          canvas.height = v.height?.ideal ?? 360
          const ctx = canvas.getContext('2d')
          let f = 0
          const timer = setInterval(() => {
            f++
            ctx.fillStyle = `hsl(${(f * 13) % 360},80%,50%)`
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            ctx.fillStyle = '#fff'
            ctx.fillRect((f * 9) % canvas.width, (f * 5) % canvas.height, 40, 40)
          }, 40)
          const stream = canvas.captureStream(25)
          const track = stream.getVideoTracks()[0]
          const stop = track.stop.bind(track)
          track.stop = () => {
            clearInterval(timer)
            stop()
          }
          captured.push(track)
          return stream
        }
        // On the prototype: WebKit ignores an own property on navigator.mediaDevices.
        Object.defineProperty(MediaDevices.prototype, 'getUserMedia', {
          configurable: true,
          value: fake
        })
      }
      window.errors = []
      window.room = Meshpost.joinRoom(roomName, {
        appId: 'meshpost-camera-e2e',
        password: roomPassword,
        signaling: Meshpost.tabSignaling(),
        rtcConfig: { iceServers: [] }
      })
      room.onError((e) => errors.push(e.code))
      window.camera = Meshpost.createCamera(room)
      window.remoteVideo = () =>
        camera.getSnapshot().remote.map((r) => ({
          peerId: r.peerId,
          id: r.stream.id,
          video: r.stream.getVideoTracks().length
        }))
      /** Video RTP bytes this page has received on all its connections. */
      window.videoBytesIn = async () => {
        let bytes = 0
        for (const pc of pcs) {
          if (pc.connectionState === 'closed') continue
          for (const r of (await pc.getStats()).values()) {
            if (r.type === 'inbound-rtp' && r.kind === 'video') bytes += r.bytesReceived ?? 0
          }
        }
        return bytes
      }
    },
    [room, roomPassword, realCamera]
  )
  return page
}
