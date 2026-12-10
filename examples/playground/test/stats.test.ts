// Connection stats panel: rates from two samples, line text, and the per-peer view size that
// trackView() records (the library's rule: largest shown size; hidden only when every handle is
// sized and hidden; an unsized handle with none shown is no hint).
import { describe, expect, it } from 'vitest'
import type { CameraSnapshot, PeerView } from '@dimchansky/meshpost/camera'
import type { VideoSendStats } from '@dimchansky/meshpost/room'
import {
  audioReceivedLine,
  audioSentLine,
  bitrate,
  connectionLine,
  dataLine,
  formatBitrate,
  lossRate,
  micLine,
  pingLine,
  receivedLine,
  selfLine,
  sentLine,
  viewLine
} from '../src/lib/stats'

const { trackView, viewSizes } = await import('../src/state/stats')

const link = (o: Partial<Record<string, unknown>> = {}) =>
  ({
    rttMs: 12,
    route: 'direct',
    bytesSent: 2048,
    bytesReceived: 10,
    bufferedUnreliable: 0,
    bufferedReliable: 0,
    ...o
  }) as never

const sent = (over: Partial<VideoSendStats> = {}): VideoSendStats => ({
  streamId: 's1',
  tag: 'camera',
  width: 320,
  height: 180,
  framesPerSecond: 24.6,
  timestamp: 0,
  bytesSent: 0,
  qualityLimitationReason: 'none',
  encoding: { active: true, maxBitrate: 156_000, scaleResolutionDownBy: 4 },
  ...over
})

describe('stats: bitrate', () => {
  it('needs a previous sample, forward time and a growing counter', () => {
    expect(bitrate(undefined, { bytes: 10, timestamp: 1 })).toBeNull()
    expect(bitrate({ bytes: 0, timestamp: 1000 }, { bytes: 10, timestamp: 1000 })).toBeNull()
    expect(bitrate({ bytes: 0, timestamp: 2000 }, { bytes: 10, timestamp: 1000 })).toBeNull()
    expect(bitrate({ bytes: 100, timestamp: 0 }, { bytes: 50, timestamp: 1000 })).toBeNull()
    expect(bitrate({ bytes: 0, timestamp: 0 }, { bytes: 25_000, timestamp: 2000 })).toBe(100_000)
  })

  it('formats kbps and Mbps', () => {
    expect(formatBitrate(78_400)).toBe('78 kbps')
    expect(formatBitrate(2_450_000)).toBe('2.5 Mbps')
  })
})

describe('stats: video lines', () => {
  it('describes what I send, paused when the peer does not show me', () => {
    expect(sentLine(sent(), 78_000)).toBe(
      'Video ↑ 320×180 · 25 fps · scale 1/4 · 78 kbps of 156 kbps'
    )
    expect(
      sentLine(
        sent({
          encoding: { active: true, maxBitrate: 2_500_000, scaleResolutionDownBy: 1 },
          qualityLimitationReason: 'bandwidth'
        }),
        null
      )
    ).toBe('Video ↑ 320×180 · 25 fps · max 2.5 Mbps · limited by bandwidth')
    expect(sentLine(sent({ encoding: null, width: null, height: null }), 5000)).toBe(
      'Video ↑ — · 25 fps · 5 kbps'
    )
    expect(
      sentLine(sent({ encoding: { active: false, maxBitrate: 1, scaleResolutionDownBy: 1 } }), 1)
    ).toBe('Video ↑ paused: they are not showing you')
  })

  it('describes what I receive and how large I show it', () => {
    expect(
      receivedLine(
        {
          streamId: 'r',
          tag: null,
          width: 640,
          height: 360,
          framesPerSecond: null,
          timestamp: 0,
          bytesReceived: 0
        },
        null
      )
    ).toBe('Video ↓ 640×360')
    expect(viewLine(undefined)).toBe('Your view: no tile')
    expect(viewLine(null)).toBe('Your view: hidden')
    expect(viewLine({ width: 455.6, height: 256.2 })).toBe('Your view: 456×256 px')
  })

  it('describes my camera', () => {
    const base = {
      status: 'off',
      error: null,
      stopReason: null,
      switching: false,
      interrupted: false,
      deviceId: null,
      facingMode: null,
      quality: '720p',
      settings: null,
      localStream: null,
      remote: []
    } as unknown as CameraSnapshot
    expect(selfLine(base)).toBe('Camera: off')
    expect(
      selfLine({
        ...base,
        status: 'error',
        error: { code: 'permission-denied', message: 'x' }
      } as unknown as CameraSnapshot)
    ).toBe('Camera: permission-denied')
    expect(
      selfLine({
        ...base,
        status: 'live',
        facingMode: 'environment',
        interrupted: true,
        settings: { width: 1280, height: 720, frameRate: 29.97 }
      } as unknown as CameraSnapshot)
    ).toBe('Camera 720p · 1280×720 · 30 fps · back · interrupted')
  })
})

describe('stats: tracked views', () => {
  const inner = (): PeerView & { calls: unknown[] } => {
    const calls: unknown[] = []
    return { calls, set: (s) => void calls.push(s), release: () => void calls.push('release') }
  }

  it('passes calls through and keeps the largest size per peer', () => {
    const a = inner()
    const b = inner()
    const tile = trackView('p1', a)
    const spot = trackView('p1', b)
    expect(viewSizes.value.has('p1')).toBe(false)
    tile.set(null)
    // the stage tile is not sized yet: it never hides the link
    expect(viewSizes.value.has('p1')).toBe(false)
    spot.set({ width: 1280, height: 720 })
    tile.set({ width: 228, height: 128 })
    expect(viewSizes.value.get('p1')).toEqual({ width: 1280, height: 720 })
    spot.release()
    expect(viewSizes.value.get('p1')).toEqual({ width: 228, height: 128 })
    tile.set(null)
    expect(viewSizes.value.get('p1')).toBeNull()
    tile.release()
    tile.release()
    expect(viewSizes.value.has('p1')).toBe(false)
    expect(a.calls).toEqual([null, { width: 228, height: 128 }, null, 'release', 'release'])
    expect(b.calls).toEqual([{ width: 1280, height: 720 }, 'release'])
  })
})

describe('connection stats: link, data, audio, ping', () => {
  it('describes the link while measuring, then route, round trip and join time', () => {
    expect(connectionLine(undefined, undefined)).toBe('Measuring connection…')
    expect(connectionLine(undefined, 40)).toBe('Connected in 40 ms')
    expect(connectionLine(link(), 40)).toBe('Direct P2P · 12 ms · joined in 40 ms')
    expect(connectionLine(link({ route: 'relay', rttMs: null }), undefined)).toBe('Relayed (TURN)')
    expect(connectionLine(link({ route: 'unknown' }), undefined)).toBe('Connected · 12 ms')
    expect(dataLine(link())).toBe('Data ↑ 2.0 KiB ↓ 10 B')
  })

  it('loss needs a previous sample, packets since and growing counters', () => {
    expect(lossRate(undefined, { received: 10, lost: 0 })).toBeNull()
    expect(lossRate({ received: 10, lost: 1 }, { received: 10, lost: 1 })).toBeNull()
    expect(lossRate({ received: 10, lost: 5 }, { received: 5, lost: 5 })).toBeNull()
    expect(lossRate({ received: 0, lost: 0 }, { received: 99, lost: 1 })).toBe(0.01)
  })

  it('audio lines show bitrate, recent loss and jitter', () => {
    expect(audioSentLine(null)).toBe('Audio ↑ …')
    expect(audioSentLine(32_000)).toBe('Audio ↑ 32 kbps')
    expect(audioReceivedLine(31_000, 0.005, 4)).toBe('Audio ↓ 31 kbps · loss 0.5% · jitter 4 ms')
    expect(audioReceivedLine(31_000, 0, null)).toBe('Audio ↓ 31 kbps · loss 0%')
    expect(audioReceivedLine(null, 0.25, 12)).toBe('Audio ↓ … · loss 25% · jitter 12 ms')
  })

  it('ping and microphone lines', () => {
    expect(pingLine({ rttMs: 8, clockOffsetMs: -3 })).toBe('RPC ping 8 ms · clock Δ -3 ms')
    expect(pingLine({ rttMs: 1, clockOffsetMs: 0 })).toBe('RPC ping 1 ms · clock Δ +0 ms')
    expect(pingLine({ error: true })).toBe('Ping failed: check the connection and retry')
    expect(micLine('muted')).toBe('Microphone: muted')
  })
})
