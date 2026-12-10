// Pure text helpers for the call dock and participant tiles (unit-tested; no DOM, no signals).
import type { CameraStatus } from '@dimchansky/meshpost/camera'
import type { PeerStats } from '@dimchansky/meshpost/room'
import type { MicStatus } from '@dimchansky/meshpost/voice'
import { formatBytes } from './format'
import type { PresencePayload } from './payloads'

export type PingResult = { rttMs: number; clockOffsetMs: number } | { error: true }

/** Visible label (state-ish verb, like a phone call screen) and the accessible action. */
export function micLabel(status: MicStatus): { text: string; action: string } {
  switch (status) {
    case 'live':
      return { text: 'Mute', action: 'Mute microphone (M)' }
    case 'muted':
      return { text: 'Unmute', action: 'Unmute microphone (M)' }
    case 'requesting':
      return { text: 'Starting…', action: 'Starting microphone' }
    default:
      return { text: 'Mic off', action: 'Turn on microphone (M)' }
  }
}

/** Camera button: short label under it and the action it performs. */
export function cameraLabel(
  status: CameraStatus,
  switching: boolean
): { text: string; action: string } {
  if (status === 'requesting') return { text: 'Starting…', action: 'Starting camera' }
  if (status === 'live') {
    return switching
      ? { text: 'Switching…', action: 'Turn off camera (V)' }
      : { text: 'Camera', action: 'Turn off camera (V)' }
  }
  return { text: 'Camera', action: 'Turn on camera (V)' }
}

/** One or two letters for an avatar; grapheme-safe for astral characters. */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  const first = [...(parts[0] ?? '?')][0] ?? '?'
  const last = parts.length > 1 ? ([...parts[parts.length - 1]!][0] ?? '') : ''
  return (first + last).toUpperCase()
}

/** Compact tile meta: round-trip time and whether the path is relayed. */
export function tileMeta(stats: PeerStats | undefined): string {
  if (!stats) return ''
  return [stats.rttMs !== null ? `${stats.rttMs} ms` : '', stats.route === 'relay' ? 'relay' : '']
    .filter(Boolean)
    .join(' · ')
}

/** Facts shown in a peer's card, in reading order. */
export function peerFacts(input: {
  stats: PeerStats | undefined
  joinMs: number | undefined
  presence: PresencePayload | undefined
  ping: PingResult | undefined
}): string[] {
  const { stats, joinMs, presence, ping } = input
  const facts: string[] = []
  if (!stats) {
    facts.push(joinMs !== undefined ? `Connected in ${joinMs} ms` : 'Measuring connection…')
  } else {
    facts.push(
      stats.route === 'direct'
        ? 'Direct P2P'
        : stats.route === 'relay'
          ? 'Relayed (TURN)'
          : 'Connected'
    )
    if (stats.rttMs !== null) facts.push(`${stats.rttMs} ms`)
    if (joinMs !== undefined) facts.push(`Joined in ${joinMs} ms`)
    facts.push(
      `Sent ${formatBytes(stats.bytesSent)}`,
      `Received ${formatBytes(stats.bytesReceived)}`
    )
  }
  if (presence) {
    facts.push(
      presence.tool === 'eraser' ? 'Tool: Eraser' : `Tool: Brush ${presence.color.toUpperCase()}`
    )
  }
  if (ping) {
    if ('error' in ping) facts.push('Ping failed — check connection and retry')
    else {
      const sign = ping.clockOffsetMs >= 0 ? '+' : ''
      facts.push(`RPC ping ${ping.rttMs} ms (clock Δ ${sign}${ping.clockOffsetMs} ms)`)
    }
  }
  return facts
}

/** Clock offset of the peer from one ping round trip (NTP-style midpoint estimate). */
export function pingOutcome(
  sentAt: number,
  receivedAt: number,
  serverNow: number
): {
  rttMs: number
  clockOffsetMs: number
} {
  const rttMs = Math.max(0, receivedAt - sentAt)
  return { rttMs, clockOffsetMs: Math.round(serverNow - (sentAt + rttMs / 2)) }
}
