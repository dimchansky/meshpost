/** Discovery supplies session IDs. Only the two endpoints interpret the signal payload. */
export type Signal =
  | { kind: 'need'; previous: number | null }
  | { kind: 'offer' | 'answer'; attempt: number; sdp: string }

export type SignalingState = 'connecting' | 'online' | 'offline' | 'closed'

export interface Discovery {
  room: string
  self: string
  roster(ids: string[]): void
  receive(from: string, signal: Signal): void
  status(state: SignalingState, reason?: string): void
}

export interface SignalingSession {
  send(to: string, signal: Signal): boolean
  close(): void
}

export type Signaling = (discovery: Discovery) => SignalingSession

export function isSignal(value: unknown): value is Signal {
  if (!value || typeof value !== 'object') return false
  if (!('kind' in value)) return false
  if (value.kind === 'need') {
    return (
      'previous' in value &&
      (value.previous === null ||
        (typeof value.previous === 'number' &&
          Number.isSafeInteger(value.previous) &&
          value.previous > 0))
    )
  }
  return (
    (value.kind === 'offer' || value.kind === 'answer') &&
    'attempt' in value &&
    typeof value.attempt === 'number' &&
    Number.isSafeInteger(value.attempt) &&
    value.attempt > 0 &&
    'sdp' in value &&
    typeof value.sdp === 'string'
  )
}

/** Add a fallback for co-located endpoints when multicast DNS is unavailable.
 * Preserve the original candidate and its priority. Never transmit this local hint.
 */
export function withLoopbackFallback(signal: Signal): Signal {
  if (signal.kind === 'need') return signal
  let index = 0
  const lines: string[] = []
  for (const line of signal.sdp.split('\r\n')) {
    lines.push(line)
    const match = /^a=candidate:\S+ (\d+) udp \d+ [a-z0-9.-]+\.local (\d+) typ host(?: |$)/i.exec(
      line
    )
    if (match)
      lines.push(`a=candidate:mp${++index} ${match[1]} udp 1 127.0.0.1 ${match[2]} typ host`)
  }
  return index ? { ...signal, sdp: lines.join('\r\n') } : signal
}
