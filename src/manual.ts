import {
  isSignal,
  withLoopbackFallback,
  type Discovery,
  type Signal,
  type Signaling
} from './signaling.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface Envelope {
  v: 1
  room: string
  from: string
  to?: string
  signal?: Signal
}

/** One instance per room. Users carry the generated text between trusted browsers. */
export function manualSignaling(
  outgoing: (to: string, text: string) => void,
  options: { sameDevice?: boolean } = {}
) {
  let active: Discovery | undefined
  const known = new Set<string>()
  const encode = (d: Discovery, fields: Partial<Envelope>) =>
    JSON.stringify({ v: 1, room: d.room, from: d.self, ...fields })

  const signaling: Signaling = (d) => {
    if (active) throw new Error('Manual adapter already in use')
    active = d
    queueMicrotask(() => {
      if (active === d) d.status('online')
    })
    return {
      send(to, signal) {
        if (active !== d) return false
        outgoing(to, encode(d, { to, signal }))
        return true
      },
      close() {
        active = undefined
        known.clear()
      }
    }
  }

  return {
    signaling,
    contact(): string {
      if (!active) throw new Error('Join a room first')
      return encode(active, {})
    },
    accept(text: string): void {
      const d = active
      if (!d) throw new Error('Join a room first')
      if (text.length > 128 * 1024) throw new Error('Connection text is too large')
      const msg = JSON.parse(text) as Partial<Envelope> | null
      if (
        !msg ||
        msg.v !== 1 ||
        msg.room !== d.room ||
        typeof msg.from !== 'string' ||
        !uuid.test(msg.from) ||
        msg.from === d.self
      )
        throw new Error('Wrong room or sender')
      if (msg.signal !== undefined || msg.to !== undefined) {
        if (msg.to !== d.self || !isSignal(msg.signal))
          throw new Error('Invalid or misaddressed signal')
      }
      if (!known.has(msg.from)) {
        known.add(msg.from)
        d.roster([...known])
      }
      if (msg.signal)
        d.receive(msg.from, options.sameDevice ? withLoopbackFallback(msg.signal) : msg.signal)
    },
    /** Stop requesting new attempts for this contact. Existing data channels stay open. */
    forget(peer: string): void {
      if (known.delete(peer)) active?.roster([...known])
    }
  }
}
