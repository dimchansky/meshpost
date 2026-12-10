// Pure text helpers for the call dock and participant tiles (unit-tested; no DOM, no signals).
import type { CameraStatus } from '@dimchansky/meshpost/camera'
import type { MicStatus } from '@dimchansky/meshpost/voice'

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
