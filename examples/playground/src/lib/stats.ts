// Pure helpers for the Connection stats panel: rates from two getMediaStats() samples, and the
// text of each line. No DOM, no signals (unit-tested in test/stats.test.ts).
import type { CameraSnapshot, ViewSize } from '@dimchansky/meshpost/camera'
import type { PeerStats, VideoReceiveStats, VideoSendStats } from '@dimchansky/meshpost/room'
import type { MicStatus } from '@dimchansky/meshpost/voice'
import type { PingResult } from './callText'
import { formatBytes } from './format'

export interface Sample {
  readonly bytes: number
  readonly timestamp: number
}

export interface PacketSample {
  readonly received: number
  readonly lost: number
}

/**
 * Share of packets lost between two samples (0..1), or null when it cannot be told: no previous
 * sample, nothing expected since, or a counter that went back.
 */
export function lossRate(prev: PacketSample | undefined, next: PacketSample): number | null {
  if (!prev) return null
  const received = next.received - prev.received
  const lost = next.lost - prev.lost
  if (received < 0 || lost < 0 || received + lost === 0) return null
  return lost / (received + lost)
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

/** The link itself: route, round trip and how long joining took. */
export function connectionLine(stats: PeerStats | undefined, joinMs: number | undefined): string {
  if (!stats) return joinMs !== undefined ? `Connected in ${joinMs} ms` : 'Measuring connection…'
  const parts = [
    stats.route === 'direct'
      ? 'Direct P2P'
      : stats.route === 'relay'
        ? 'Relayed (TURN)'
        : 'Connected'
  ]
  if (stats.rttMs !== null) parts.push(`${stats.rttMs} ms`)
  if (joinMs !== undefined) parts.push(`joined in ${joinMs} ms`)
  return parts.join(' · ')
}

/** App data on the data channels (chat, drawing, files, cursors). */
export function dataLine(stats: PeerStats): string {
  return `Data ↑ ${formatBytes(stats.bytesSent)} ↓ ${formatBytes(stats.bytesReceived)}`
}

/** My microphone as sent to one peer. */
export function audioSentLine(bps: number | null): string {
  return `Audio ↑ ${bps === null ? '…' : formatBitrate(bps)}`
}

/** One peer's microphone as received here. */
export function audioReceivedLine(
  bps: number | null,
  loss: number | null,
  jitterMs: number | null
): string {
  const parts = [`Audio ↓ ${bps === null ? '…' : formatBitrate(bps)}`]
  if (loss !== null) parts.push(`loss ${(loss * 100).toFixed(loss > 0 && loss < 0.1 ? 1 : 0)}%`)
  if (jitterMs !== null) parts.push(`jitter ${jitterMs} ms`)
  return parts.join(' · ')
}

/** The last RPC ping to one peer. */
export function pingLine(ping: PingResult): string {
  if ('error' in ping) return 'Ping failed: check the connection and retry'
  const sign = ping.clockOffsetMs >= 0 ? '+' : ''
  return `RPC ping ${ping.rttMs} ms · clock Δ ${sign}${ping.clockOffsetMs} ms`
}

/** My microphone. */
export function micLine(status: MicStatus): string {
  return `Microphone: ${status}`
}

/** What I send to one peer. */
export function sentLine(stats: VideoSendStats, bps: number | null): string {
  const enc = stats.encoding
  if (enc && !enc.active) return 'Video ↑ paused: they are not showing you'
  const parts = [`Video ↑ ${frame(stats.width, stats.height)}`]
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
  const parts = [`Video ↓ ${frame(stats.width, stats.height)}`]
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
