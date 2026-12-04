import type {
  Discovery,
  Signal,
  Signaling,
  SignalingErrorCode,
  SignalingSession,
  SignalingState
} from './signaling.js'

interface ChildState {
  state: SignalingState
  peers: Set<string>
  session?: SignalingSession
}

type BufferedEvent =
  | { kind: 'receive'; from: string; signal: Signal }
  | { kind: 'error'; code: SignalingErrorCode; message: string | undefined }

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

/**
 * Combine multiple signaling adapters into one composite adapter.
 * Merges peer rosters across all children, routes signals to online children that advertise the target peer,
 * and stays `'online'` as long as at least one child adapter is `'online'`.
 */
export function combineSignaling(...adapters: readonly Signaling[]): Signaling {
  if (adapters.length === 0) throw new RangeError('At least one signaling adapter is required')
  for (const adapter of adapters) {
    if (typeof adapter !== 'function') {
      throw new TypeError('All signaling adapters must be functions')
    }
  }
  if (adapters.length === 1) return adapters[0]!

  const list = [...adapters]

  return (discovery: Discovery) => {
    const children: ChildState[] = list.map(() => ({
      state: 'connecting',
      peers: new Set<string>()
    }))
    const buffered: BufferedEvent[] = []
    let initializing = true
    let closed = false
    let aggState: SignalingState = 'connecting'
    let lastReason: string | undefined
    let publishedRoster = new Set<string>()
    let rosterDirty = false

    const computeAggregateState = (): SignalingState => {
      let hasConnecting = false
      let hasOffline = false
      for (const child of children) {
        if (child.state === 'online') return 'online'
        if (child.state === 'connecting') hasConnecting = true
        else if (child.state === 'offline') hasOffline = true
      }
      if (hasConnecting) return 'connecting'
      if (hasOffline) return 'offline'
      return 'closed'
    }

    const syncState = (reason?: string) => {
      if (closed) return
      const next = computeAggregateState()
      if (next === aggState) return
      aggState = next
      lastReason = reason
      if (!initializing) discovery.status(next, reason)
    }

    const computeUnion = (): Set<string> => {
      const union = new Set<string>()
      for (const child of children) {
        for (const id of child.peers) union.add(id)
      }
      return union
    }

    const syncRoster = () => {
      if (closed) return
      if (initializing) {
        rosterDirty = true
        return
      }
      const union = computeUnion()
      if (setsEqual(union, publishedRoster)) return
      publishedRoster = union
      discovery.roster([...union])
    }

    const closeAll = () => {
      for (const child of children) {
        try {
          child.session?.close()
        } catch {
          // Ensure one failing child close does not leak sibling sessions.
        }
        delete child.session
      }
    }

    try {
      for (let i = 0; i < list.length; i++) {
        const child = children[i]!
        const adapter = list[i]!
        child.session = adapter({
          appId: discovery.appId,
          room: discovery.room,
          self: discovery.self,
          ...(discovery.password !== undefined ? { password: discovery.password } : {}),
          status(next, reason) {
            if (closed || next === child.state) return
            child.state = next
            if (next === 'offline' || next === 'closed') {
              if (child.peers.size > 0) {
                child.peers.clear()
                syncRoster()
              }
            }
            syncState(reason)
          },
          roster(ids) {
            if (closed) return
            child.peers = new Set(ids)
            syncRoster()
          },
          receive(from, signal) {
            if (closed) return
            if (!child.peers.has(from)) {
              child.peers.add(from)
              syncRoster()
            }
            if (initializing) {
              buffered.push({ kind: 'receive', from, signal })
              return
            }
            discovery.receive(from, signal)
          },
          error(code, message) {
            if (closed) return
            if (initializing) {
              buffered.push({ kind: 'error', code, message })
              return
            }
            discovery.error?.(code, message)
          }
        })
      }
    } catch (error) {
      closed = true
      closeAll()
      throw error
    }

    initializing = false
    if (!closed) {
      if (aggState !== 'connecting') discovery.status(aggState, lastReason)
      if (rosterDirty) {
        rosterDirty = false
        const union = computeUnion()
        if (union.size > 0) {
          publishedRoster = union
          discovery.roster([...union])
        }
      }
      for (const ev of buffered) {
        if (closed) break
        if (ev.kind === 'receive') discovery.receive(ev.from, ev.signal)
        else discovery.error?.(ev.code, ev.message)
      }
      buffered.length = 0
    }

    return {
      send(to: string, signal: Signal) {
        if (closed) return false
        let accepted = false
        for (const child of children) {
          if (child.state === 'online' && child.peers.has(to) && child.session) {
            if (child.session.send(to, signal)) accepted = true
          }
        }
        return accepted
      },
      close() {
        if (closed) return
        closed = true
        closeAll()
      }
    }
  }
}
