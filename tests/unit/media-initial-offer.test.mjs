// 0-RTT initial offers stay within signaling limits (open rooms, initial offerer).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  countMediaSections,
  FakeMediaStream,
  makeFakeTrack,
  waitFor
} from './helpers/fake-webrtc.mjs'
import { events, pair } from './helpers/room-pair.mjs'

const videoStream = (id, n) =>
  new FakeMediaStream(
    id,
    Array.from({ length: n }, (_, i) => makeFakeTrack(`${id}-v${i}`, 'video'))
  )
const offersFrom = (bus, from) =>
  bus.sentSignals.filter((s) => s.from === from && s.signal.kind === 'offer')

describe('0-RTT initial offer budget', () => {
  it('many published video tracks: the first offer stays small, the rest arrives in-band', async () => {
    const p = await pair('zrtt-many', {
      password: null,
      aOffers: true,
      busOpts: { maxSignalChars: 32 * 1024 },
      beforeJoin: (A) => {
        for (let i = 0; i < 4; i++) A.addStream(videoStream(`zm${i}`, 4))
      }
    })
    try {
      await waitFor(() => events(p.log, 'B', 'stream').length === 4, 5000)
      const [first] = offersFrom(p.bus, p.A.id)
      assert.equal(first.dropped, undefined)
      assert.ok(JSON.stringify(first.signal).length <= 32 * 1024)
      assert.ok((countMediaSections(first.signal.sdp).video ?? 0) <= 2)
      const received = events(p.log, 'B', 'stream').map((e) => e.sid)
      assert.deepEqual(new Set(received), new Set(['zm0', 'zm1', 'zm2', 'zm3']))
    } finally {
      p.close()
    }
  })

  it('a small stream still rides the initial offer', async () => {
    const p = await pair('zrtt-small', {
      password: null,
      aOffers: true,
      beforeJoin: (A) => A.addStream(new FakeMediaStream('zs', [makeFakeTrack('zs-a', 'audio')]))
    })
    try {
      const [first] = offersFrom(p.bus, p.A.id)
      assert.equal(countMediaSections(first.signal.sdp).audio, 1)
      await waitFor(() => events(p.log, 'B', 'stream').length === 1, 2000)
    } finally {
      p.close()
    }
  })

  it('an offer a relay drops silently is retried without 0-RTT media', async () => {
    const p = await pair('zrtt-relay-drop', {
      password: null,
      aOffers: true,
      hubOpts: { sdpSectionBytes: { video: 12_000 } },
      busOpts: { maxSignalChars: 20_000 },
      roomOpts: { A: { handshakeTimeoutMs: 800 }, B: { handshakeTimeoutMs: 800 } },
      connect: false,
      beforeJoin: (A) => {
        A.addStream(videoStream('zd0', 1))
        A.addStream(videoStream('zd1', 1))
      }
    })
    try {
      await waitFor(() => events(p.log, 'B', 'stream').length === 2, 15_000)
      const offers = offersFrom(p.bus, p.A.id)
      assert.equal(offers[0].dropped, true, 'the 0-RTT offer was too large for the relay')
      const delivered = offers.find((o) => !o.dropped)
      assert.equal(countMediaSections(delivered.signal.sdp).video ?? 0, 0, 'retry carries no media')
    } finally {
      p.close()
    }
  })

  it('an offer over the signal SDP limit is never sent; the retry carries no media', async () => {
    const p = await pair('zrtt-local-cap', {
      password: null,
      aOffers: true,
      hubOpts: { sdpSectionBytes: { video: 40_000 } },
      connect: false,
      beforeJoin: (A) => {
        A.addStream(videoStream('zc0', 1))
        A.addStream(videoStream('zc1', 1))
      }
    })
    try {
      await waitFor(() => events(p.log, 'B', 'stream').length === 2, 15_000)
      for (const { signal } of p.bus.sentSignals) {
        if (signal.sdp !== undefined && signal.kind !== 'ice') {
          assert.ok(signal.sdp.length <= 64 * 1024, `${signal.kind} within the limit`)
        }
      }
    } finally {
      p.close()
    }
  })
})
