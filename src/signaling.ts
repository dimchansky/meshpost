/** Discovery supplies session IDs. Only the two endpoints interpret the signal payload. */
export type Signal =
  | { kind: 'need'; previous: number | null }
  | { kind: 'offer' | 'answer'; attempt: number; sdp: string }

export type SignalingState = 'connecting' | 'online' | 'offline' | 'closed'

export interface Discovery {
  appId: string
  room: string
  self: string
  password?: string
  roster(ids: string[]): void
  receive(from: string, signal: Signal): void
  status(state: SignalingState, reason?: string): void
}

export interface SignalingSession {
  send(to: string, signal: Signal): boolean
  close(): void
}

export type Signaling = (discovery: Discovery) => SignalingSession

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value)
}

/** Deterministic 64-bit hex hash (works even in non-secure contexts such as file://). */
export function namespaceHash(input: string): string {
  let h1 = 0xdeadbeef ^ input.length
  let h2 = 0x41c6ce57 ^ input.length
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
}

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
export function withLoopbackFallback<T extends Signal>(signal: T): T {
  if (signal.kind === 'need') return signal
  const eol = signal.sdp.includes('\r\n') ? '\r\n' : '\n'
  let index = 0
  const lines: string[] = []
  for (const line of signal.sdp.split(eol)) {
    lines.push(line)
    const match = /^a=candidate:\S+ (\d+) udp \d+ [a-z0-9.-]+\.local (\d+) typ host(?: |$)/i.exec(
      line
    )
    if (match)
      lines.push(`a=candidate:mp${++index} ${match[1]} udp 1 127.0.0.1 ${match[2]} typ host`)
  }
  return index ? { ...signal, sdp: lines.join(eol) } : signal
}
