import {
  isSignal,
  isUuid,
  namespaceHash,
  type Discovery,
  type Signal,
  type Signaling
} from './signaling.js'

interface Envelope {
  v: 1
  app: string
  room: string
  from: string
  auth?: string
  to?: string
  signal?: Signal
}

export interface ManualSignaling {
  /** Pass this adapter into `joinRoom(name, { signaling: manual.signaling })`. */
  readonly signaling: Signaling
  /** Return your contact card JSON to share with another peer. */
  contact(): string
  /** Apply an incoming contact card or reply JSON from another peer. */
  accept(text: string): void
  /** Stop requesting new attempts for this contact. Existing data channels stay open. */
  forget(peerId: string): void
}

function authTag(d: Discovery): string | undefined {
  return d.password !== undefined
    ? namespaceHash(d.appId + ':' + d.room + ':' + d.password)
    : undefined
}

/** One instance per room. Users carry the generated text between trusted browsers. */
export function manualSignaling(outgoing: (to: string, text: string) => void): ManualSignaling {
  let active: Discovery | undefined
  let suppressNeedFor: string | undefined
  const known = new Set<string>()
  const lastNeed = new Map<string, string>()
  const encode = (d: Discovery, fields: Partial<Envelope>) => {
    const auth = authTag(d)
    return JSON.stringify({
      v: 1,
      app: d.appId,
      room: d.room,
      from: d.self,
      ...(auth !== undefined ? { auth } : {}),
      ...fields
    })
  }

  const signaling: Signaling = (d) => {
    if (active) throw new Error('Manual adapter already in use')
    active = d
    queueMicrotask(() => {
      if (active === d) d.status('online')
    })
    return {
      send(to, signal) {
        if (active !== d) return false
        const text = encode(d, { to, signal })
        if (signal.kind === 'need') {
          if (suppressNeedFor === to || lastNeed.get(to) === text) return true
          lastNeed.set(to, text)
        } else {
          lastNeed.delete(to)
        }
        outgoing(to, text)
        return true
      },
      close() {
        if (active !== d) return
        active = undefined
        suppressNeedFor = undefined
        known.clear()
        lastNeed.clear()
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
      if (text.length > 128 * 1024) throw new RangeError('Connection text is too large')
      const msg = JSON.parse(text) as Partial<Envelope> | null
      if (
        !msg ||
        msg.v !== 1 ||
        msg.app !== d.appId ||
        msg.room !== d.room ||
        msg.auth !== authTag(d) ||
        !isUuid(msg.from) ||
        msg.from === d.self
      )
        throw new Error('Wrong room, app, password, or sender')
      if (msg.signal !== undefined || msg.to !== undefined) {
        if (msg.to !== d.self || !isSignal(msg.signal))
          throw new Error('Invalid or misaddressed signal')
      }
      if (!known.has(msg.from)) {
        known.add(msg.from)
        if (msg.signal?.kind === 'offer') {
          suppressNeedFor = msg.from
          try {
            d.roster([...known])
          } finally {
            suppressNeedFor = undefined
          }
        } else {
          d.roster([...known])
        }
      }
      if (msg.signal) d.receive(msg.from, msg.signal)
    },
    /** Stop requesting new attempts for this contact. Existing data channels stay open. */
    forget(peer: string): void {
      lastNeed.delete(peer)
      if (known.delete(peer)) active?.roster([...known])
    }
  }
}
