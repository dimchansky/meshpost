import { propagateRoomCrypto } from './crypto.js'
import { createErrorThrottle } from './presence.js'
import { validateCommonSignalingOptions } from './relay-core.js'
import {
  observeSignaling,
  type Discovery,
  type IceCandidatePayload,
  type Signal,
  type Signaling,
  type SignalingErrorCode,
  type SignalingSession,
  type SignalingState
} from './signaling.js'
import { tabSignaling } from './tabs.js'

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

function childCanReach(child: ChildState, peerId: string): boolean {
  if (!child.peers.has(peerId) || !child.session) return false
  if (typeof child.session.canReach === 'function') {
    return child.session.canReach(peerId)
  }
  return child.state === 'online'
}

function createCompositeSession(
  discovery: Discovery,
  list: readonly Signaling[],
  primaryIndex: number | null
): SignalingSession {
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
  const emitThrottledError = createErrorThrottle((code, message) => {
    if (initializing) {
      buffered.push({ kind: 'error', code, message })
      return
    }
    discovery.error?.(code, message)
  })

  const computeAggregateState = (): SignalingState => {
    if (primaryIndex !== null) {
      return children[primaryIndex]!.state
    }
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
      for (const id of child.peers) {
        if (child.session ? childCanReach(child, id) : child.state === 'online') {
          union.add(id)
        }
      }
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

  const makeChildDiscovery = (index: number, child: ChildState): Discovery => {
    const childDiscovery: Discovery = {
      appId: discovery.appId,
      room: discovery.room,
      self: discovery.self,
      ...(discovery.password !== undefined ? { password: discovery.password } : {}),
      status(next, reason) {
        if (closed || next === child.state) return
        child.state = next
        if (next === 'closed' || next === 'offline') {
          for (const id of [...child.peers]) {
            if (next === 'closed' || !childCanReach(child, id)) child.peers.delete(id)
          }
        }
        syncRoster()
        if (primaryIndex === null || index === primaryIndex) {
          syncState(reason)
        }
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
        if (code === 'decrypt-failed' || code === 'clock-skew') {
          emitThrottledError(code, message)
          return
        }
        if (primaryIndex !== null && index !== primaryIndex) return
        if (initializing) {
          buffered.push({ kind: 'error', code, message })
          return
        }
        discovery.error?.(code, message)
      }
    }
    propagateRoomCrypto(childDiscovery, discovery)
    return childDiscovery
  }

  try {
    for (let i = 0; i < list.length; i++) {
      const child = children[i]!
      const adapter = list[i]!
      child.session = adapter(makeChildDiscovery(i, child))
      if (child.peers.size > 0) rosterDirty = true
    }
  } catch (error) {
    closed = true
    closeAll()
    throw error
  }

  initializing = false
  if (!closed) {
    const nextState = computeAggregateState()
    aggState = nextState
    if (nextState !== 'connecting') discovery.status(nextState, lastReason)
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
    canReach(peerId: string) {
      if (closed) return false
      for (const child of children) {
        if (childCanReach(child, peerId)) return true
      }
      return false
    },
    send(to: string, signal: Signal) {
      if (closed) return false
      let accepted = false
      for (const child of children) {
        if (childCanReach(child, to) && child.session) {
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

/**
 * Combine multiple signaling adapters into one composite adapter.
 * Merges peer rosters across all children, routes signals to reachable children that advertise the target peer,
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
  return (discovery: Discovery) => createCompositeSession(discovery, list, null)
}

function canUseLocalTabs(): boolean {
  if (typeof BroadcastChannel !== 'function') return false
  if (typeof location !== 'undefined') {
    if (location.protocol === 'file:' || location.origin === 'null') return false
  }
  return true
}

export interface WithLocalTabsOptions {
  /**
   * Optional observer invoked whenever the internal same-browser `tabSignaling()` adapter
   * changes `SignalingState` (skipped when `BroadcastChannel` is unavailable or blocked).
   */
  onTabsState?: (state: SignalingState, reason?: string) => void
  /**
   * Forwarded to the internal `tabSignaling()` adapter (`true` by default when `password` is set;
   * pass `false` explicitly to keep a room-name-derived `BroadcastChannel` name while keeping
   * AES-256-GCM encryption mandatory).
   */
  privateTopic?: boolean
}

/**
 * Decorate a network signaling adapter (`mqttSignaling()`, `wsSignaling()`, etc.) with instant
 * same-browser `BroadcastChannel` discovery (`tabSignaling()`).
 *
 * - Exposes `primary`'s `SignalingState` and errors for `room.signalingState` / `room.onSignalingChange`
 *   (avoiding a permanently `'online'` indicator when network connectivity is lost).
 * - Still connects same-browser tabs locally even while `primary` is `'connecting'` or `'offline'`.
 * - Safely falls back to `primary` alone when `BroadcastChannel` is unavailable, on `file:` / opaque
 *   origins, or if `new BroadcastChannel(...)` throws `SecurityError`.
 */
export function withLocalTabs(primary: Signaling, options?: WithLocalTabsOptions): Signaling {
  if (typeof primary !== 'function') {
    throw new TypeError('Expected a signaling adapter function')
  }
  if (
    options !== undefined &&
    (!options || typeof options !== 'object' || Array.isArray(options))
  ) {
    throw new TypeError('Invalid withLocalTabs options')
  }
  if (options !== undefined) {
    validateCommonSignalingOptions(options as Record<string, unknown>)
  }
  const onTabsState = options?.onTabsState
  const privateTopic = options?.privateTopic
  if (onTabsState !== undefined && typeof onTabsState !== 'function') {
    throw new TypeError('Expected onTabsState to be a function')
  }
  return (discovery: Discovery) => {
    if (!canUseLocalTabs()) return primary(discovery)

    // Probe BroadcastChannel construction before starting anything so a synchronous SecurityError
    // falls back cleanly to `primary(discovery)` without creating duplicate sessions.
    try {
      const probe = new BroadcastChannel('meshpost/probe')
      probe.close()
    } catch {
      return primary(discovery)
    }

    const baseTabs = tabSignaling(privateTopic !== undefined ? { privateTopic } : undefined)
    const tabs = onTabsState ? observeSignaling(baseTabs, onTabsState) : baseTabs
    return createCompositeSession(discovery, [tabs, primary], 1)
  }
}
