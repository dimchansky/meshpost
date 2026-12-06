import { isSignal, type Discovery, type Signal, type SignalingErrorCode } from './signaling.js'

const maxSeenPeers = 256
const leaseTtlMs = 30_000
const defaultErrorCooldownMs = 15_000

/** @internal */
export interface RelayMessage {
  type: 'hello' | 'heartbeat' | 'present' | 'bye' | 'signal'
  from: string
  to?: string
  mid?: string
  ts?: number
  signal?: Signal
}

/** @internal */
export function createErrorThrottle(
  emit: (code: SignalingErrorCode, message?: string) => void,
  cooldownMs = defaultErrorCooldownMs
): (code: SignalingErrorCode, message?: string) => void {
  const lastAt = new Map<SignalingErrorCode, number>()
  return (code, message) => {
    const now = Date.now()
    const prev = lastAt.get(code) ?? -Infinity
    if (now - prev >= cooldownMs) {
      lastAt.set(code, now)
      emit(code, message)
    }
  }
}

/** @internal */
export interface PresenceTracker {
  touch(id: string): boolean
  dispatch(data: Partial<RelayMessage>): void
  prune(now?: number): void
}

/** @internal */
export function createPresenceTracker(
  discovery: Discovery,
  sendPresent: (to: string) => void
): PresenceTracker {
  const seen = new Map<string, number>()
  const roster = () => discovery.roster([...seen.keys()])

  const touch = (id: string) => {
    const known = seen.has(id)
    if (!known && seen.size >= maxSeenPeers) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.delete(id)
    seen.set(id, Date.now())
    if (!known) roster()
    return known
  }

  return {
    touch,
    dispatch(data) {
      const from = data.from!
      switch (data.type) {
        case 'hello':
          touch(from)
          sendPresent(from)
          break
        case 'heartbeat':
          if (!touch(from)) sendPresent(from)
          break
        case 'present':
          touch(from)
          break
        case 'bye':
          if (seen.delete(from)) roster()
          break
        case 'signal':
          if (isSignal(data.signal)) {
            touch(from)
            discovery.receive(from, data.signal)
          }
          break
      }
    },
    prune(now = Date.now()) {
      let changed = false
      for (const [id, last] of seen) {
        if (now - last > leaseTtlMs) {
          seen.delete(id)
          changed = true
        }
      }
      if (changed) roster()
    }
  }
}
