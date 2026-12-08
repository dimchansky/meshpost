// Peer admission policy for `Room`: which advertised peers get a connection slot, when to (re)dial
// them, and when to report `room-full`. Pure state machine: events go in through the methods,
// decisions come out as return values; `Room` executes them (creates/closes `PeerLink`s, owns the
// timers, fires events). Time and randomness are injected, so every rule is unit-testable.

/** @internal */
export type AdmissionDecision =
  /** Start an outgoing connection attempt (we are the offerer: lower peer ID). */
  | { readonly type: 'connect'; readonly id: string }
  /** Ask the peer to offer (we are the answerer: higher peer ID). */
  | { readonly type: 'send-need'; readonly id: string }
  /** Call `retryFired(id)` after `delayMs`. */
  | { readonly type: 'schedule-retry'; readonly id: string; readonly delayMs: number }
  | { readonly type: 'cancel-retry'; readonly id: string }
  /** Silently close the (never joined) link, if any, and forget all per-peer connection state. */
  | { readonly type: 'evict'; readonly id: string }
  /** Forget per-peer connection state (the peer has no link). */
  | { readonly type: 'forget'; readonly id: string }
  | {
      readonly type: 'report'
      readonly id: string
      readonly code: 'room-full' | 'ice-failed' | 'auth-failed'
      readonly message: string
    }

/** @internal */
export interface AdmissionConfig {
  readonly self: string
  readonly maxPeers: number
  readonly maxPendingPeers: number
  readonly maxOverflow: number
  readonly maxRejectedFull: number
  /** Whether signaling can currently reach the peer (dialing is pointless otherwise). */
  readonly canReach: (id: string) => boolean
  /** Peer IDs replaced by an `F5` session reclaim never get a slot again. */
  readonly isSuperseded: (id: string) => boolean
  readonly now: () => number
  readonly random: () => number
}

/** @internal */
export interface LinkDropInfo {
  readonly shouldRetry: boolean
  /** The peer announced it is leaving: it stops being advertised until the next roster. */
  readonly remoteLeave?: boolean
  /** Set by link-initiated drops: whether the drop was a media failure (feeds the flap backoff). */
  readonly mediaFailure?: boolean
  readonly error?: { readonly code: 'ice-failed' | 'auth-failed'; readonly message: string }
}

/** @internal */
export interface Admission {
  /** Peer is admitted and advertised (signals from it may be acted on). */
  isActive(id: string): boolean
  isReady(id: string): boolean
  /** After repeated media failures, remote re-dials are ignored until our own retry fires. */
  inMediaBackoff(id: string): boolean
  /** Advertised peer IDs from signaling (`self` and superseded IDs already removed). */
  roster(present: ReadonlySet<string>): AdmissionDecision[]
  /** A valid signal arrived: may admit a peer parked in overflow. */
  signalReceived(id: string): AdmissionDecision[]
  /** The peer asked us to offer and we have no link to it. */
  needReceived(id: string): AdmissionDecision[]
  /** (Re)dial now if allowed (no link, no pending retry, reachable). */
  dial(id: string): AdmissionDecision[]
  /** Gate for creating a link (outgoing or for an incoming offer). */
  linkStarting(id: string): { readonly allowed: boolean; readonly decisions: AdmissionDecision[] }
  /** Creating the link threw. */
  linkFailed(id: string): AdmissionDecision[]
  /** The link finished its handshake. `join: false` means it must be closed (room full). */
  linkReady(id: string): { readonly join: boolean; readonly decisions: AdmissionDecision[] }
  linkDropped(id: string, info: LinkDropInfo): AdmissionDecision[]
  retryFired(id: string): AdmissionDecision[]
  /** The peer was replaced by a session reclaim: stop advertising it, never retry. */
  superseded(id: string): AdmissionDecision[]
  reachabilityLost(): AdmissionDecision[]
  /** Signaling is back online: redial every advertised peer without a link. */
  resume(): AdmissionDecision[]
}

interface Member {
  readonly id: string
  readonly addedAt: number
  advertised: boolean
  receivedSignal: boolean
  link: 'none' | 'pending' | 'ready'
  failures: number
  retryPending: boolean
  readyAt: number
  /** Consecutive media-failure drops that each happened soon after ready. */
  mediaFailures: number
  mediaBackoffUntil: number
  iceFailedReported: boolean
  authFailedReported: boolean
}

const maxBackoffMs = 8000
const baseBackoffMs = 350
// A link that fails media within this window after ready, this many times in a row, is failing
// deterministically: its backoff keeps growing and remote re-dials are ignored meanwhile.
const mediaFlapWindowMs = 10_000
const mediaFlapThreshold = 3

const backoffBase = (failures: number) =>
  Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(failures, 5))

/** @internal */
export function createAdmission(config: AdmissionConfig): Admission {
  const { self, maxPeers, maxPendingPeers, canReach, isSuperseded, now, random } = config
  const members = new Map<string, Member>()
  /** Advertised peers waiting for a slot (oldest first, bounded). */
  const overflow = new Set<string>()
  /** Peers already reported as `room-full` (dedupe, bounded). */
  const rejectedFull = new Set<string>()

  const addMember = (id: string, receivedSignal: boolean): Member => {
    const member: Member = {
      id,
      addedAt: now(),
      advertised: true,
      receivedSignal,
      link: 'none',
      failures: 0,
      retryPending: false,
      readyAt: 0,
      mediaFailures: 0,
      mediaBackoffUntil: 0,
      iceFailedReported: false,
      authFailedReported: false
    }
    members.set(id, member)
    return member
  }

  const counts = () => {
    let ready = 0
    let pending = 0
    for (const m of members.values()) {
      if (m.link === 'ready') ready++
      else pending++
    }
    return { ready, pending }
  }

  const pushBounded = (set: Set<string>, id: string, cap: number) => {
    set.delete(id)
    if (set.size >= cap) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(id)
  }

  const markRejectedFull = (id: string): boolean => {
    if (rejectedFull.has(id)) return false
    pushBounded(rejectedFull, id, config.maxRejectedFull)
    return true
  }

  const roomFull = (id: string): AdmissionDecision => ({
    type: 'report',
    id,
    code: 'room-full',
    message: 'Room reached maxPeers limit'
  })

  const cancelRetry = (m: Member, out: AdmissionDecision[]) => {
    if (!m.retryPending) return
    m.retryPending = false
    out.push({ type: 'cancel-retry', id: m.id })
  }

  const scheduleRetry = (m: Member, out: AdmissionDecision[]) => {
    if (!m.advertised || m.retryPending || m.link !== 'none' || !canReach(m.id)) return
    const delayMs = Math.round(backoffBase(m.failures++) * (0.75 + random() * 0.5))
    m.retryPending = true
    out.push({ type: 'schedule-retry', id: m.id, delayMs })
  }

  const dial = (m: Member, out: AdmissionDecision[]) => {
    if (!m.advertised || m.link !== 'none' || m.retryPending || !canReach(m.id)) return
    if (self < m.id) {
      out.push({ type: 'connect', id: m.id })
    } else {
      out.push({ type: 'send-need', id: m.id })
      scheduleRetry(m, out)
    }
  }

  /** Remove a non-ready member, parking it in overflow while it is still advertised. */
  const evict = (m: Member, out: AdmissionDecision[]) => {
    cancelRetry(m, out)
    members.delete(m.id)
    out.push({ type: 'evict', id: m.id })
    if (m.advertised) pushBounded(overflow, m.id, config.maxOverflow)
  }

  // Silent (never signalled) pending peers go first, then failing ones, then (optionally) any;
  // within a class the one with most failures, then the oldest.
  const findEvictable = (allowAnyPending: boolean, excludeId?: string): Member | undefined => {
    let best: Member | undefined
    let bestRank = 3
    for (const m of members.values()) {
      if (m.link === 'ready' || m.id === excludeId) continue
      const rank = !m.receivedSignal ? 0 : m.failures > 0 ? 1 : allowAnyPending ? 2 : 3
      if (rank === 3) continue
      if (
        !best ||
        rank < bestRank ||
        (rank === bestRank &&
          (m.failures > best.failures ||
            (m.failures === best.failures && m.addedAt < best.addedAt)))
      ) {
        best = m
        bestRank = rank
      }
    }
    return best
  }

  const enforcePendingQuota = (out: AdmissionDecision[], excludeId?: string) => {
    while (counts().pending > maxPendingPeers) {
      const victim = findEvictable(true, excludeId) ?? findEvictable(true)
      if (!victim) break
      evict(victim, out)
    }
  }

  const promoteFromOverflow = (out: AdmissionDecision[]) => {
    if (overflow.size === 0) return
    let { ready, pending } = counts()
    for (const id of [...overflow]) {
      // Promote no more peers than there are free ready slots, so promotion itself cannot
      // overshoot maxPeers and bounce the losers back with another 'room-full'.
      if (pending >= maxPendingPeers || ready + pending >= maxPeers) break
      overflow.delete(id)
      if (id === self || members.has(id) || isSuperseded(id)) continue
      pending++
      dial(addMember(id, false), out)
    }
  }

  const isMediaFlapping = (m: Member) => m.mediaFailures >= mediaFlapThreshold

  const get = (id: string) => members.get(id)

  return {
    isActive: (id) => get(id)?.advertised === true,
    isReady: (id) => get(id)?.link === 'ready',
    inMediaBackoff(id) {
      const m = get(id)
      return m !== undefined && now() < m.mediaBackoffUntil
    },

    roster(present) {
      const out: AdmissionDecision[] = []
      for (const id of [...overflow]) if (!present.has(id) || members.has(id)) overflow.delete(id)
      for (const id of [...rejectedFull]) {
        if (!present.has(id)) rejectedFull.delete(id)
      }
      for (const m of [...members.values()]) {
        m.advertised = present.has(m.id)
        if (m.advertised) continue
        cancelRetry(m, out)
        if (m.link === 'none') {
          members.delete(m.id)
          out.push({ type: 'forget', id: m.id })
        }
      }
      let { ready, pending } = counts()
      const newlyRejected: string[] = []
      for (const id of present) {
        if (id === self) continue
        let m = get(id)
        if (!m) {
          if (ready >= maxPeers || pending >= maxPendingPeers) {
            // Only a full room is 'room-full'; a full pending quota just makes the peer wait
            // (it is admitted when a slot frees or when it signals and preempts a silent one).
            if (ready < maxPeers) pushBounded(overflow, id, config.maxOverflow)
            else if (markRejectedFull(id)) newlyRejected.push(id)
            continue
          }
          overflow.delete(id)
          m = addMember(id, false)
          pending++
        }
        dial(m, out)
      }
      for (const id of newlyRejected) out.push(roomFull(id))
      return out
    },

    signalReceived(id) {
      const out: AdmissionDecision[] = []
      let m = get(id)
      if (!m && overflow.has(id) && id !== self && !isSuperseded(id) && counts().ready < maxPeers) {
        // A waiting peer that is actively signalling may preempt a silent or failing pending one.
        if (counts().pending >= maxPendingPeers) {
          const victim = findEvictable(false)
          if (victim) evict(victim, out)
        }
        if (counts().pending < maxPendingPeers) {
          overflow.delete(id)
          m = addMember(id, true)
        }
      }
      if (m?.advertised) m.receivedSignal = true
      return out
    },

    needReceived(id) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      if (!m?.advertised || m.link !== 'none' || now() < m.mediaBackoffUntil) return out
      cancelRetry(m, out)
      dial(m, out)
      return out
    },

    dial(id) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      if (m) dial(m, out)
      return out
    },

    linkStarting(id) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      // Members are only admitted within the pending quota, so an admitted member always fits.
      if (!m?.advertised) return { allowed: false, decisions: out }
      cancelRetry(m, out)
      m.link = 'pending'
      return { allowed: true, decisions: out }
    },

    linkFailed(id) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      if (!m) return out
      m.link = 'none'
      scheduleRetry(m, out)
      return out
    },

    linkReady(id) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      if (!m) {
        out.push({ type: 'evict', id })
        return { join: false, decisions: out }
      }
      if (counts().ready >= maxPeers) {
        // Never joined: park it in overflow so it is promoted when a slot frees. Unlike the roster
        // path, queue even while ready-full: promotion is the only way back for this peer.
        cancelRetry(m, out)
        members.delete(id)
        out.push({ type: 'evict', id })
        if (m.advertised) {
          pushBounded(overflow, id, config.maxOverflow)
          if (markRejectedFull(id)) out.push(roomFull(id))
        }
        return { join: false, decisions: out }
      }
      m.link = 'ready'
      // Joined: a later room-full for this peer is news again.
      rejectedFull.delete(id)
      // A link that keeps failing media right after the handshake keeps its backoff growing.
      if (!isMediaFlapping(m)) m.failures = 0
      m.readyAt = now()
      m.iceFailedReported = false
      m.authFailedReported = false
      // The room just became full: peers still waiting for a slot now learn it is full.
      if (counts().ready >= maxPeers) {
        for (const id of overflow) if (markRejectedFull(id)) out.push(roomFull(id))
      }
      return { join: true, decisions: out }
    },

    linkDropped(id, info) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      if (!m) return out
      const wasReady = m.link === 'ready'
      m.link = 'none'
      if (info.remoteLeave) m.advertised = false
      if (info.mediaFailure !== undefined) {
        if (!info.mediaFailure) m.mediaFailures = 0
        else if (wasReady && now() - m.readyAt < mediaFlapWindowMs) m.mediaFailures++
        else m.mediaFailures = 1
        // Ignore the remote's immediate re-dials for (at least) the minimum jittered delay of our
        // own retry, which then reconnects; the window always expires, so it cannot lock out.
        m.mediaBackoffUntil = isMediaFlapping(m) ? now() + 0.75 * backoffBase(m.failures) : 0
      }
      if (!m.advertised) {
        members.delete(id)
        out.push({ type: 'forget', id })
      }
      // A ready peer going back to pending must never push the pending count above the quota.
      if (wasReady && m.advertised) enforcePendingQuota(out, id)
      if (!wasReady && m.advertised && !m.receivedSignal && overflow.size > 0) {
        // Rotate silent, unresponsive pending peers out while others wait in overflow.
        evict(m, out)
        promoteFromOverflow(out)
      } else if (info.shouldRetry && members.has(id)) {
        scheduleRetry(m, out)
      }
      if (!m.advertised || wasReady) promoteFromOverflow(out)
      if (!wasReady && info.error) {
        const flag = info.error.code === 'ice-failed' ? 'iceFailedReported' : 'authFailedReported'
        if (!m[flag]) {
          m[flag] = true
          out.push({ type: 'report', id, code: info.error.code, message: info.error.message })
        }
      }
      return out
    },

    retryFired(id) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      if (!m) return out
      m.retryPending = false
      dial(m, out)
      return out
    },

    superseded(id) {
      const out: AdmissionDecision[] = []
      const m = get(id)
      if (!m) return out
      m.advertised = false
      cancelRetry(m, out)
      return out
    },

    reachabilityLost() {
      const out: AdmissionDecision[] = []
      for (const m of members.values()) if (!canReach(m.id)) cancelRetry(m, out)
      return out
    },

    resume() {
      const out: AdmissionDecision[] = []
      for (const m of members.values()) {
        if (m.advertised && m.link === 'none' && !m.retryPending) {
          m.failures = 0
          dial(m, out)
        }
      }
      return out
    }
  }
}
