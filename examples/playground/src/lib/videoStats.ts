// Pure helpers for the Video stats panel: bitrates from two getVideoStats() samples, and the
// text of each line. No DOM, no signals (unit-tested in test/video-stats.test.ts).
import type { CameraSnapshot, ViewSize } from '@dimchansky/meshpost/camera'
import type { VideoReceiveStats, VideoSendStats } from '@dimchansky/meshpost/room'

export interface Sample {
  readonly bytes: number
  readonly timestamp: number
}

/**
 * Bits per second between two samples of one stream, or null when it cannot be told: no
 * previous sample, time not moving forward, or a counter that went back (a rebuilt link).
 */
export function bitrate(prev: Sample | undefined, next: Sample): number | null {
  if (!prev) return null
  const ms = next.timestamp - prev.timestamp
  const bytes = next.bytes - prev.bytes
  if (!(ms > 0) || bytes < 0) return null
  return (bytes * 8 * 1000) / ms
}

export function formatBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`
  return `${Math.round(bps / 1000)} kbps`
}

const frame = (width: number | null, height: number | null): string =>
  width !== null && height !== null ? `${width}×${height}` : '—'

const fps = (value: number | null): string | null =>
  value === null ? null : `${Math.round(value)} fps`

/** What I send to one peer. */
export function sentLine(stats: VideoSendStats, bps: number | null): string {
  const enc = stats.encoding
  if (enc && !enc.active) return '↑ paused: they are not showing you'
  const parts = [`↑ ${frame(stats.width, stats.height)}`]
  const rate = fps(stats.framesPerSecond)
  if (rate) parts.push(rate)
  const scale = enc?.scaleResolutionDownBy ?? 1
  if (scale !== 1) parts.push(`scale 1/${scale}`)
  const max = enc ? formatBitrate(enc.maxBitrate) : null
  if (bps !== null) parts.push(max ? `${formatBitrate(bps)} of ${max}` : formatBitrate(bps))
  else if (max) parts.push(`max ${max}`)
  if (stats.qualityLimitationReason && stats.qualityLimitationReason !== 'none') {
    parts.push(`limited by ${stats.qualityLimitationReason}`)
  }
  return parts.join(' · ')
}

/** What I receive from one peer. */
export function receivedLine(stats: VideoReceiveStats, bps: number | null): string {
  const parts = [`↓ ${frame(stats.width, stats.height)}`]
  const rate = fps(stats.framesPerSecond)
  if (rate) parts.push(rate)
  if (bps !== null) parts.push(formatBitrate(bps))
  return parts.join(' · ')
}

/** How large I show one peer (the largest of my tiles), in device pixels. */
export function viewLine(size: ViewSize | null | undefined): string {
  if (size === undefined) return 'Your view: no tile'
  if (size === null) return 'Your view: hidden'
  return `Your view: ${Math.round(size.width)}×${Math.round(size.height)} px`
}

/** My own camera. */
export function selfLine(snap: CameraSnapshot): string {
  if (snap.status !== 'live') {
    return snap.status === 'error' && snap.error
      ? `Camera: ${snap.error.code}`
      : `Camera: ${snap.status}`
  }
  const parts = [`Camera ${snap.quality}`]
  if (snap.settings) {
    parts.push(`${snap.settings.width}×${snap.settings.height}`)
    parts.push(`${Math.round(snap.settings.frameRate)} fps`)
  }
  if (snap.facingMode) parts.push(snap.facingMode === 'user' ? 'front' : 'back')
  if (snap.switching) parts.push('switching')
  if (snap.interrupted) parts.push('interrupted')
  if (snap.error) parts.push(`error: ${snap.error.code}`)
  return parts.join(' · ')
}
