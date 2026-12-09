// Guards for the fake WebRTC hub itself: its descriptions must stay about as large as Chrome's,
// otherwise the library's size limits (in-band control cap, signaling sdp cap) are never reached
// by unit tests; and its local tracks must follow mediacapture-main's ended semantics.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { joinRoom } from '../../dist/room.js'
import { extractUniqueDtlsFingerprint } from '../../dist/identity.js'
import {
  countMediaSections,
  createFakeWebRtcHub,
  createMemoryBus,
  makeFakeStream,
  makeFakeTrack,
  rtcFrameLength,
  waitFor
} from './helpers/fake-webrtc.mjs'

const rtcPrefix = 'meshpost/1/rtc:'
const maxRtcControlChars = 64 * 1024

/** Byte size of each m-section of an SDP, keyed by mid. */
function sectionSizes(sdp) {
  const sizes = []
  let current = null
  for (const line of sdp.split('\r\n')) {
    if (line.startsWith('m=')) {
      current = { kind: line.slice(2).split(' ')[0], bytes: 0, mid: null }
      sizes.push(current)
    }
    if (!current || line === '') continue
    current.bytes += line.length + 2
    if (line.startsWith('a=mid:')) current.mid = line.slice(6)
  }
  return sizes
}

async function offerWith(hub, kinds) {
  const pc = new hub.FakeRTCPeerConnection()
  pc.createDataChannel('x', { negotiated: true, id: 0 })
  for (const [i, kind] of kinds.entries()) {
    pc.addTrack(makeFakeTrack(`t${i}`, kind), makeFakeStream(`s${i}`, kind))
  }
  return { pc, offer: await pc.createOffer() }
}

describe('fake WebRTC hub: Chrome-sized SDP', () => {
  it('live audio/video sections are about as large as Chrome emits', async () => {
    const hub = createFakeWebRtcHub()
    const { offer } = await offerWith(hub, ['audio', 'video'])
    const sizes = sectionSizes(offer.sdp)
    const audio = sizes.find((s) => s.kind === 'audio').bytes
    const video = sizes.find((s) => s.kind === 'video').bytes
    const app = sizes.find((s) => s.kind === 'application').bytes
    assert.ok(audio >= 1000 && audio <= 1600, `audio section ${audio} B`)
    assert.ok(video >= 4200 && video <= 5600, `video section ${video} B`)
    assert.ok(app >= 200 && app <= 500, `application section ${app} B`)
    assert.deepEqual(countMediaSections(offer.sdp), {
      audio: 1,
      video: 1,
      application: 1,
      active: 2,
      inactive: 0,
      rejected: 0,
      total: 3
    })
  })

  it('the legacy tiny layout stays available (sdpSectionBytes: false)', async () => {
    const hub = createFakeWebRtcHub({ sdpSectionBytes: false })
    const { offer } = await offerWith(hub, ['audio', 'video'])
    assert.ok(offer.sdp.length < 600, `tiny offer ${offer.sdp.length} B`)
  })

  it('every section repeats one DTLS fingerprint, and the library still extracts it', async () => {
    const hub = createFakeWebRtcHub()
    const { pc, offer } = await offerWith(hub, ['audio', 'video', 'video'])
    const sizes = sectionSizes(offer.sdp)
    const perSection = offer.sdp.split('\r\nm=').slice(1)
    assert.equal(perSection.length, sizes.length)
    for (const section of perSection) {
      assert.equal(section.match(/a=fingerprint:/g)?.length, 1, section.slice(0, 40))
    }
    assert.equal(extractUniqueDtlsFingerprint(offer.sdp), `sha-256 ${pc._fp.toUpperCase()}`)
  })

  it('the in-band offer frame crosses the 64 KiB control cap at a dozen-odd video sections', async () => {
    const hub = createFakeWebRtcHub()
    let first = null
    for (let k = 1; k <= 30; k++) {
      const { offer } = await offerWith(hub, Array(k).fill('video'))
      if (rtcFrameLength(rtcPrefix, 'offer', offer.sdp) > maxRtcControlChars) {
        first = k
        break
      }
    }
    // Chrome: ~4-5.5 KB per video m-section -> the cap is hit somewhere around 12-15 sections.
    assert.ok(
      first !== null && first >= 11 && first <= 16,
      `cap crossed at ${first} video sections`
    )
  })

  it('a section whose sender was removed keeps its full size (the m-section is not recycled)', async () => {
    const hub = createFakeWebRtcHub()
    const a = new hub.FakeRTCPeerConnection()
    const b = new hub.FakeRTCPeerConnection()
    const sender = a.addTrack(makeFakeTrack('v', 'video'), makeFakeStream('sv', 'video'))
    const offer = await a.createOffer()
    await a.setLocalDescription(offer)
    await b.setRemoteDescription(offer)
    const answer = await b.createAnswer()
    await b.setLocalDescription(answer)
    await a.setRemoteDescription(answer)
    a.removeTrack(sender)
    const reoffer = await a.createOffer()
    const video = sectionSizes(reoffer.sdp).find((s) => s.kind === 'video')
    assert.ok(video.bytes >= 4200, `removed-sender section ${video.bytes} B`)
    // removeTrack() only drops "send": the section stays (recvonly here), full-size, never reused
    // by a later addTrack() because its sender has sent.
    assert.match(reoffer.sdp, /a=recvonly/)
    assert.equal(countMediaSections(reoffer.sdp).video, 1)
  })

  it('rtcFrameLength matches the frame a real Room puts on the wire', async () => {
    let captured = null
    const hub = createFakeWebRtcHub({
      onWireMessage(_label, payload) {
        if (!captured && typeof payload === 'string' && payload.startsWith(rtcPrefix)) {
          const msg = JSON.parse(payload.slice(rtcPrefix.length))
          if (msg.kind === 'offer') captured = { payload, msg }
        }
        return undefined
      }
    })
    const bus = createMemoryBus()
    const opts = { RTCPeerConnection: hub.FakeRTCPeerConnection, signaling: bus.signaling() }
    const a = joinRoom('fake-frame', { ...opts, password: 'pw' })
    const b = joinRoom('fake-frame', { ...opts, password: 'pw' })
    try {
      await waitFor(() => a.peers.length === 1 && b.peers.length === 1, 5000)
      a.addStream(makeFakeStream('cam', 'video'), { tag: 'camera' })
      await waitFor(() => captured !== null, 5000)
      const { kind, sdp, ...extra } = captured.msg
      assert.equal(rtcFrameLength(rtcPrefix, kind, sdp, extra), captured.payload.length)
      assert.ok(captured.payload.length > 4000, `frame ${captured.payload.length} chars`)
    } finally {
      a.leave()
      b.leave()
    }
  })
})

describe('fake WebRTC hub: local tracks', () => {
  it('stop() ends silently; a user-agent end fires ended once', () => {
    const t = makeFakeTrack('t', 'video')
    let fired = 0
    t.addEventListener('ended', () => fired++)
    t.stop()
    assert.equal(t.readyState, 'ended')
    assert.equal(fired, 0)
    const u = makeFakeTrack('u', 'video')
    u.addEventListener('ended', () => fired++)
    u._end()
    u._end()
    assert.equal(u.readyState, 'ended')
    assert.equal(fired, 1)
  })
})
