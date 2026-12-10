// Peer views, pure rules and the viewer's delivery (docs/adr/0002 §3). The end-to-end path over a
// real Room (sender acceptance, per-link overrides, re-apply on swaps and restarts) is in
// camera.test.mjs; the real encoder effect in tests/lib/camera-views.spec.mjs.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createViewReceiver,
  fullView,
  quantiseView,
  viewCodec,
  viewEncoding,
  viewScale
} from '../../dist/video-views.js'
import { renderedFrameSize } from '../../dist/camera-controller.js'

const enc = (v) => viewCodec.encode(v)
const raw = (o) => new TextEncoder().encode(JSON.stringify(o))

describe('quantiseView', () => {
  it('rounds each edge up to its bucket, whatever the orientation', () => {
    assert.deepEqual(quantiseView(320, 180), [320, 180])
    assert.deepEqual(quantiseView(300, 170), [320, 180])
    assert.deepEqual(quantiseView(181, 321), [640, 360], 'portrait: long/short')
    assert.deepEqual(quantiseView(1300, 700), [1920, 720])
    assert.deepEqual(quantiseView(4000, 2000), [fullView, fullView])
  })

  it('grows at once and shrinks only clearly below a bucket (no flapping at an edge)', () => {
    let q = quantiseView(1280, 720)
    assert.deepEqual(q, [1280, 720])
    q = quantiseView(1200, 700, q)
    assert.deepEqual(q, [1280, 720], 'a little smaller: same bucket')
    q = quantiseView(950, 535, q)
    assert.deepEqual(q, [1280, 720], 'just under the smaller bucket: not yet')
    q = quantiseView(800, 450, q)
    assert.deepEqual(q, [960, 540], 'clearly below 960×540 × 0.85')
    q = quantiseView(970, 545, q)
    assert.deepEqual(q, [1280, 720], 'growing past the bucket: at once')
  })
})

describe('viewScale / viewEncoding', () => {
  const hd = { width: 1280, height: 720 }
  it('floors to a level: exact ratios hit their level (received ≥ rendered)', () => {
    assert.equal(viewScale(hd, [320, 180]), 4)
    assert.equal(viewScale(hd, [640, 360]), 2)
    assert.equal(viewScale({ width: 1920, height: 1080 }, [640, 360]), 3)
    assert.equal(viewScale(hd, [960, 540]), 1)
    assert.equal(viewScale(hd, [fullView, fullView]), 1)
  })
  it('compares long to long: a portrait source in a landscape-sized view', () => {
    assert.equal(viewScale({ width: 720, height: 1280 }, [320, 180]), 4)
  })
  it('never under-sends when the capture size is unknown', () => {
    assert.equal(viewScale({}, [320, 180]), 1)
  })
  it('scales the bitrate by the pixel ratio with a floor; hidden pauses; unset clears', () => {
    assert.deepEqual(viewEncoding([320, 180], hd, 2_500_000), {
      scaleResolutionDownBy: 4,
      maxBitrate: 156_250
    })
    assert.deepEqual(viewEncoding([320, 180], { width: 1920, height: 1080 }, 800_000), {
      scaleResolutionDownBy: 6,
      maxBitrate: 150_000
    })
    assert.equal(viewEncoding([1280, 720], hd, 2_500_000), null)
    assert.deepEqual(viewEncoding('hidden', hd, 2_500_000), { active: false })
    assert.equal(viewEncoding('unset', hd, 2_500_000), null)
  })
})

describe('viewCodec', () => {
  it('round-trips and accepts only exact buckets, known keys and small frames', () => {
    const m = { tag: 'camera', id: 's1', view: [640, 360] }
    assert.deepEqual(viewCodec.decode(enc(m)), m)
    assert.deepEqual(viewCodec.decode(enc({ ...m, view: 'hidden' })).view, 'hidden')
    assert.deepEqual(viewCodec.decode(enc({ ...m, view: 'unset' })).view, 'unset')
    const bad = [
      { v: 1, tag: 'camera', id: 's1', view: [641, 360] },
      { v: 1, tag: 'camera', id: 's1', view: [640, 360, 1] },
      { v: 2, tag: 'camera', id: 's1', view: 'hidden' },
      { v: 1, tag: 'camera', id: 's1', view: 'hidden', x: 1 },
      { v: 1, tag: '', id: 's1', view: 'hidden' },
      { v: 1, tag: 'camera', id: 'x'.repeat(129), view: 'hidden' },
      { v: 1, tag: 'camera', id: 's1', view: null },
      [1, 2]
    ]
    for (const b of bad) assert.throws(() => viewCodec.decode(raw(b)), JSON.stringify(b))
    assert.throws(() => viewCodec.decode(new Uint8Array(257).fill(32)), RangeError)
  })
})

describe('renderedFrameSize', () => {
  const frame = { width: 1280, height: 720 }
  it('follows object-fit', () => {
    assert.deepEqual(renderedFrameSize({ width: 320, height: 320 }, frame, 'contain'), {
      width: 320,
      height: 180
    })
    assert.deepEqual(renderedFrameSize({ width: 320, height: 320 }, frame, 'cover'), {
      width: 320 * (16 / 9),
      height: 320
    })
    assert.deepEqual(renderedFrameSize({ width: 320, height: 320 }, frame, 'fill'), {
      width: 320,
      height: 320
    })
    // Never the received size itself (it is what the sender already sends: no way back up).
    assert.deepEqual(
      renderedFrameSize({ width: 3000, height: 3000 }, { width: 640, height: 360 }, 'none'),
      {
        width: 3000,
        height: 3000 * (9 / 16)
      }
    )
    assert.deepEqual(
      renderedFrameSize({ width: 1280, height: 720 }, { width: 640, height: 360 }, 'scale-down'),
      { width: 1280, height: 720 }
    )
  })
  it('a portrait frame covering a landscape tile is rendered at its full width', () => {
    const size = renderedFrameSize(
      { width: 640, height: 360 },
      { width: 720, height: 1280 },
      'cover'
    )
    assert.equal(Math.round(size.width), 640)
    assert.ok(size.height > 1100)
  })
  it('nothing rendered: null; no frame yet: the box', () => {
    assert.equal(renderedFrameSize({ width: 0, height: 100 }, frame, 'contain'), null)
    assert.deepEqual(renderedFrameSize({ width: 200, height: 100 }, null, 'cover'), {
      width: 200,
      height: 100
    })
  })
})

describe('view receiver delivery', () => {
  function stub(statuses) {
    const sent = []
    let drain = () => {}
    let leave = () => {}
    const room = {
      peers: ['p'],
      signalingState: 'open',
      onDrain: (fn) => ((drain = fn), () => {}),
      onPeerLeave: (fn) => ((leave = fn), () => {})
    }
    const channel = {
      send(message, { to }) {
        const status = statuses.shift() ?? 'accepted'
        sent.push({ ...message, status })
        return new Map([[to, status]])
      },
      onMessage: () => () => {}
    }
    let ids = ['s1']
    const receiver = createViewReceiver({
      room,
      channel,
      tag: 'camera',
      streamIds: () => ids
    })
    return {
      receiver,
      sent,
      drain: (...a) => drain(...a),
      leave: (...a) => leave(...a),
      setIds: (next) => (ids = next)
    }
  }

  it('aggregates tiles of one peer: largest wins, hidden only when all are, unsized ignored', () => {
    const t = stub([])
    const thumb = t.receiver.handle('p')
    const spot = t.receiver.handle('p')
    assert.equal(t.sent.length, 0, 'no tile sized: no hint')
    thumb.setDevicePixels({ width: 160, height: 90 })
    assert.deepEqual(t.sent.at(-1).view, [320, 180], 'the unsized spotlight does not count')
    return new Promise((r) => setTimeout(r, 300)).then(() => {
      spot.setDevicePixels({ width: 1280, height: 720 })
      assert.deepEqual(t.sent.at(-1).view, [1280, 720])
      return new Promise((r) => setTimeout(r, 300)).then(() => {
        spot.setDevicePixels(null)
        assert.deepEqual(t.sent.at(-1).view, [320, 180], 'the thumbnail remains')
        return new Promise((r) => setTimeout(r, 300)).then(() => {
          thumb.setDevicePixels(null)
          assert.equal(t.sent.at(-1).view, 'hidden')
          return new Promise((r) => setTimeout(r, 300)).then(() => {
            thumb.release()
            spot.release()
            assert.equal(t.sent.at(-1).view, 'unset', 'no tile: the preset again')
            t.receiver.close()
          })
        })
      })
    })
  })

  it('a tile not yet sized keeps the link from being hidden (fail open)', () => {
    const t = stub([])
    const old = t.receiver.handle('p')
    old.setDevicePixels(null)
    assert.equal(t.sent.at(-1).view, 'hidden')
    return new Promise((r) => setTimeout(r, 300)).then(() => {
      t.receiver.handle('p') // a new tile shows the video, not sized yet
      old.setDevicePixels(null) // any later update re-aggregates
      return new Promise((r) => setTimeout(r, 300)).then(() => {
        assert.equal(t.sent.at(-1).view, 'unset')
        t.receiver.close()
      })
    })
  })

  it('a withdrawal that meets a busy channel at close is re-sent on drain, then stops', () => {
    const t = stub([undefined, 'busy'])
    t.receiver.handle('p').setDevicePixels(null)
    t.receiver.close()
    assert.equal(t.sent.at(-1).status, 'busy')
    t.drain('p', 'reliable')
    assert.deepEqual(
      t.sent.map((m) => [m.view, m.status]),
      [
        ['hidden', 'accepted'],
        ['unset', 'busy'],
        ['unset', 'accepted']
      ]
    )
    t.drain('p', 'reliable')
    assert.equal(t.sent.length, 3, 'nothing more after it went through')
  })

  it('closing the viewer withdraws what it asked for', () => {
    const t = stub([])
    t.receiver.handle('p').setDevicePixels(null)
    assert.equal(t.sent.at(-1).view, 'hidden')
    t.receiver.close()
    assert.equal(t.sent.at(-1).view, 'unset')
    assert.equal(t.sent.length, 2)
  })

  it('throttles to a leading send and one trailing send with the latest view', async () => {
    const t = stub([])
    const h = t.receiver.handle('p')
    h.setDevicePixels({ width: 1280, height: 720 })
    h.setDevicePixels({ width: 300, height: 170 })
    h.setDevicePixels({ width: 600, height: 340 })
    assert.equal(t.sent.length, 1)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(t.sent.length, 2)
    assert.deepEqual(t.sent[1].view, [640, 360])
    t.receiver.close()
  })

  it("a 'busy' send is resent when the reliable channel drains", () => {
    const t = stub(['busy'])
    const h = t.receiver.handle('p')
    h.setDevicePixels(null)
    assert.equal(t.sent[0].status, 'busy')
    t.drain('p', 'unreliable')
    assert.equal(t.sent.length, 1)
    t.drain('p', 'reliable')
    assert.equal(t.sent.length, 2)
    assert.equal(t.sent[1].view, 'hidden')
    t.drain('p', 'reliable')
    assert.equal(t.sent.length, 2, 'nothing left to resend')
    t.receiver.close()
  })

  it('resends to a new stream of the peer and after a rebuilt link, without the app acting', () => {
    const t = stub([])
    const h = t.receiver.handle('p')
    h.setDevicePixels(null)
    assert.equal(t.sent.length, 1)
    t.setIds(['s2'])
    t.receiver.streamsChanged('p')
    assert.deepEqual(
      t.sent.map((m) => m.id),
      ['s1', 's2']
    )
    t.leave('p')
    t.receiver.streamsChanged('p')
    assert.deepEqual(
      t.sent.map((m) => m.id),
      ['s1', 's2', 's2']
    )
    t.receiver.close()
  })
})
