import type {
  Discovery,
  IceCandidatePayload,
  Signal,
  Signaling,
  SignalingErrorCode,
  SignalingSession,
  SignalingState
} from './signaling.js'

const maxSeenIcePeers = 256
const maxSeenIceAttemptsPerPeer = 4
const maxSeenIceKeysPerAttempt = 64

function iceCandidateKey(item: IceCandidatePayload): string {
  return item.candidate + '\0' + (item.sdpMid ?? '') + '\0' + (item.sdpMLineIndex ?? '')
}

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
    const seenIce = new Map<string, Map<number, Set<string>>>()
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

    const dedupeIceSignal = (from: string, signal: Signal): Signal | null => {
      if (signal.kind !== 'ice') return signal
      let byAttempt = seenIce.get(from)
      if (!byAttempt) {
        if (seenIce.size >= maxSeenIcePeers) {
          const oldestPeer = seenIce.keys().next().value
          if (oldestPeer !== undefined) seenIce.delete(oldestPeer)
        }
        byAttempt = new Map()
      }
      // Refresh peer LRU order on hit/insert.
      seenIce.delete(from)
      seenIce.set(from, byAttempt)

      let keys = byAttempt.get(signal.attempt)
      if (!keys) {
        if (byAttempt.size >= maxSeenIceAttemptsPerPeer) {
          const oldestAttempt = byAttempt.keys().next().value
          if (oldestAttempt !== undefined) byAttempt.delete(oldestAttempt)
        }
        keys = new Set<string>()
      }
      // Refresh attempt LRU order so active legitimate attempts stay hot.
      byAttempt.delete(signal.attempt)
      byAttempt.set(signal.attempt, keys)

      const fresh: IceCandidatePayload[] = []
      for (const item of signal.candidates) {
        const key = iceCandidateKey(item)
        if (keys.has(key)) continue
        if (keys.size < maxSeenIceKeysPerAttempt) keys.add(key)
        fresh.push(item)
      }
      return fresh.length > 0 ? { ...signal, candidates: fresh } : null
    }

    const closeAll = () => {
      seenIce.clear()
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
            const deduped = dedupeIceSignal(from, signal)
            if (!deduped) return
            if (initializing) {
              buffered.push({ kind: 'receive', from, signal: deduped })
              return
            }
            discovery.receive(from, deduped)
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

    const trickle = children.every((child) => child.session?.trickle === true)

    return {
      trickle,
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
