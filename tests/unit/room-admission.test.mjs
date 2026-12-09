// Peer admission policy, tested through its interface: events in, decisions out. No WebRTC,
// no signaling, no real timers — the clock and randomness are injected.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createAdmission } from '../../dist/room-admission.js'

const SELF = '50000000-0000-4000-8000-000000000000'
const lower = (n) => `1${String(n).padStart(7, '0')}-0000-4000-8000-000000000000` // we answer
const higher = (n) => `9${String(n).padStart(7, '0')}-0000-4000-8000-000000000000` // we offer

function setup(overrides = {}) {
  const clock = { t: 1_000_000 }
  const reachable = { value: true }
  const superseded = new Set()
  const admission = createAdmission({
    self: SELF,
    maxPeers: 2,
    maxPendingPeers: 2,
    maxOverflow: 256,
    maxRejectedFull: 512,
    canReach: () => reachable.value,
    isSuperseded: (id) => superseded.has(id),
    now: () => clock.t,
    random: () => 0.5,
    ...overrides
  })
  return { admission, clock, reachable, superseded }
}

const types = (decisions) => decisions.map((d) => `${d.type}:${d.id}`)
const pick = (decisions, type) => decisions.filter((d) => d.type === type)

/** Connect `id` through the full link lifecycle and return the decisions of linkReady. */
function connect(admission, id) {
  const gate = admission.linkStarting(id)
  assert.equal(gate.allowed, true, `link to ${id} must be allowed`)
  return admission.linkReady(id)
}

describe('Admission: dialing and roster', () => {
  it('offers to higher IDs and asks lower IDs to offer (with a fallback retry)', () => {
    const { admission } = setup()
    const out = admission.roster(new Set([higher(1), lower(1)]))
    assert.deepEqual(types(out), [
      `connect:${higher(1)}`,
      `send-need:${lower(1)}`,
      `schedule-retry:${lower(1)}`
    ])
  })

  it('reports room-full once per peer while it stays advertised, and never dials it', () => {
    const { admission } = setup()
    admission.roster(new Set([higher(1), higher(2)]))
    connect(admission, higher(1))
    connect(admission, higher(2))
    const roster = new Set([higher(1), higher(2), higher(3)])
    const first = admission.roster(roster)
    assert.deepEqual(types(first), [`report:${higher(3)}`])
    assert.equal(first[0].code, 'room-full')
    assert.deepEqual(admission.roster(roster), [])
    // Leaving the roster clears the dedupe: a later return reports again.
    admission.roster(new Set([higher(1), higher(2)]))
    assert.deepEqual(types(admission.roster(roster)), [`report:${higher(3)}`])
  })

  it('forgets peers that leave the roster without a link and cancels their retry', () => {
    const { admission } = setup()
    admission.roster(new Set([lower(1)]))
    const out = admission.roster(new Set())
    assert.deepEqual(types(out), [`cancel-retry:${lower(1)}`, `forget:${lower(1)}`])
    assert.equal(admission.isActive(lower(1)), false)
  })

  it('does not dial unreachable peers and redials them (with fresh backoff) on resume', () => {
    const { admission, reachable } = setup()
    reachable.value = false
    assert.deepEqual(admission.roster(new Set([higher(1)])), [])
    reachable.value = true
    assert.deepEqual(types(admission.resume()), [`connect:${higher(1)}`])
  })
})

describe('Admission: quotas and overflow', () => {
  it('rejects a link that becomes ready while full, parks it, and promotes it when a slot frees', () => {
    const { admission } = setup({ maxPeers: 2, maxPendingPeers: 2 })
    admission.roster(new Set([higher(1)]))
    connect(admission, higher(1))
    admission.roster(new Set([higher(1), higher(2), higher(3)]))
    assert.equal(admission.linkStarting(higher(2)).allowed, true)
    assert.equal(admission.linkStarting(higher(3)).allowed, true)
    assert.equal(admission.linkReady(higher(2)).join, true)
    const rejected = admission.linkReady(higher(3))
    assert.equal(rejected.join, false)
    assert.deepEqual(types(rejected.decisions), [`evict:${higher(3)}`, `report:${higher(3)}`])
    assert.equal(admission.isActive(higher(3)), false)
    // A ready peer drops: the parked peer is promoted (exactly one, matching the free slot).
    const out = admission.linkDropped(higher(1), { shouldRetry: false, remoteLeave: true })
    assert.deepEqual(
      pick(out, 'connect').map((d) => d.id),
      [higher(3)]
    )
  })

  it('lets a signalling overflow peer preempt a silent pending one, but never a signalled healthy one', () => {
    const { admission } = setup({ maxPeers: 4, maxPendingPeers: 2 })
    admission.roster(new Set([higher(1), higher(2), higher(3)]))
    assert.equal(admission.isActive(higher(3)), false, 'third pending peer waits in overflow')
    const out = admission.signalReceived(higher(3))
    assert.deepEqual(types(out), [`evict:${higher(1)}`])
    assert.equal(admission.isActive(higher(3)), true)
    // Now both pending peers have signalled and are healthy: nobody can be preempted.
    admission.signalReceived(higher(2))
    admission.roster(new Set([higher(2), higher(3), higher(4), higher(1)]))
    assert.deepEqual(admission.signalReceived(higher(4)), [])
    assert.equal(admission.isActive(higher(4)), false)
  })

  it('never evicts a ready peer to make room, even one that never signalled', () => {
    const { admission } = setup({ maxPeers: 4, maxPendingPeers: 1 })
    admission.roster(new Set([higher(1)]))
    connect(admission, higher(1)) // ready, never sent us a signal
    admission.roster(new Set([higher(1), higher(2), higher(3)]))
    assert.equal(admission.isActive(higher(3)), false)
    const out = admission.signalReceived(higher(3))
    assert.deepEqual(types(out), [`evict:${higher(2)}`])
    assert.equal(admission.isReady(higher(1)), true)
  })

  it('admits members only within the pending quota (every admitted member may start a link)', () => {
    const { admission } = setup({ maxPeers: 4, maxPendingPeers: 2 })
    admission.roster(new Set([higher(1), higher(2), higher(3), higher(4)]))
    const allowed = [1, 2, 3, 4].filter((n) => admission.linkStarting(higher(n)).allowed)
    assert.deepEqual(allowed, [1, 2])
  })

  it('rotates a silent pending peer into overflow when its link fails while others wait', () => {
    const { admission } = setup({ maxPeers: 4, maxPendingPeers: 1 })
    admission.roster(new Set([higher(1), higher(2)]))
    admission.linkStarting(higher(1))
    const out = admission.linkDropped(higher(1), { shouldRetry: true })
    assert.deepEqual(types(out), [`evict:${higher(1)}`, `connect:${higher(2)}`])
  })

  it('keeps the pending count within quota when a ready peer falls back to pending', () => {
    const { admission } = setup({ maxPeers: 4, maxPendingPeers: 1 })
    admission.roster(new Set([higher(1)]))
    connect(admission, higher(1))
    admission.roster(new Set([higher(1), higher(2)]))
    admission.linkStarting(higher(2))
    const out = admission.linkDropped(higher(1), { shouldRetry: true })
    assert.deepEqual(pick(out, 'evict').length, 1, 'one pending peer must be evicted')
  })
})

describe('Admission: retry backoff', () => {
  it('doubles from 350 ms with ±25 % jitter up to 8 s, and resets on ready', () => {
    let r = 0.5
    const { admission } = setup({ random: () => r })
    admission.roster(new Set([higher(1)]))
    const delays = []
    for (let i = 0; i < 7; i++) {
      admission.linkStarting(higher(1))
      delays.push(
        pick(admission.linkDropped(higher(1), { shouldRetry: true }), 'schedule-retry')[0].delayMs
      )
      admission.retryFired(higher(1))
    }
    assert.deepEqual(delays, [350, 700, 1400, 2800, 5600, 8000, 8000])
    r = 0
    admission.linkStarting(higher(1))
    admission.linkReady(higher(1))
    const [retry] = pick(admission.linkDropped(higher(1), { shouldRetry: true }), 'schedule-retry')
    assert.equal(retry.delayMs, Math.round(350 * 0.75), 'failures reset after a successful link')
  })

  it('reports ice-failed / auth-failed once per peer until it connects', () => {
    const { admission } = setup()
    admission.roster(new Set([higher(1)]))
    const fail = () => {
      admission.linkStarting(higher(1))
      const out = admission.linkDropped(higher(1), {
        shouldRetry: true,
        error: { code: 'ice-failed', message: 'x' }
      })
      admission.retryFired(higher(1))
      return pick(out, 'report').length
    }
    assert.equal(fail(), 1)
    assert.equal(fail(), 0)
    connect(admission, higher(1))
    admission.linkDropped(higher(1), { shouldRetry: true })
    admission.retryFired(higher(1))
    assert.equal(fail(), 1)
  })

  it('backs off deterministic media failures and ignores remote re-dials only within a bounded window', () => {
    const { admission, clock } = setup()
    admission.roster(new Set([lower(1)]))
    const flap = () => {
      admission.retryFired(lower(1))
      admission.linkStarting(lower(1))
      admission.linkReady(lower(1))
      clock.t += 100
      return admission.linkDropped(lower(1), { shouldRetry: true, mediaFailure: true })
    }
    flap()
    flap()
    assert.equal(admission.inMediaBackoff(lower(1)), false, 'two failures are not yet a pattern')
    const third = pick(flap(), 'schedule-retry')[0]
    assert.equal(admission.inMediaBackoff(lower(1)), true)
    assert.deepEqual(admission.needReceived(lower(1)), [], 'remote re-dial ignored')
    // The window never outlasts our own retry: by the time it fires, re-dials are accepted again.
    clock.t += third.delayMs
    assert.equal(admission.inMediaBackoff(lower(1)), false)
    // Backoff keeps growing across flaps instead of resetting on each ready.
    const fourth = pick(flap(), 'schedule-retry')[0]
    assert.ok(fourth.delayMs > third.delayMs)
    // A healthy drop clears the pattern.
    admission.retryFired(lower(1))
    admission.linkStarting(lower(1))
    admission.linkReady(lower(1))
    admission.linkDropped(lower(1), { shouldRetry: true, mediaFailure: false })
    assert.equal(admission.inMediaBackoff(lower(1)), false)
  })

  it('never retries a superseded peer and forgets it once its link is gone', () => {
    const { admission } = setup()
    admission.roster(new Set([higher(1)]))
    connect(admission, higher(1))
    admission.superseded(higher(1))
    const out = admission.linkDropped(higher(1), { shouldRetry: false })
    assert.deepEqual(types(out), [`forget:${higher(1)}`])
  })
})

describe('Admission: precise rules', () => {
  it('resume() redials with a fresh (base) backoff', () => {
    const { admission, reachable } = setup()
    admission.roster(new Set([lower(1)]))
    for (let i = 0; i < 4; i++) admission.retryFired(lower(1)) // failures grow: 350, 700, ...
    reachable.value = false
    admission.reachabilityLost()
    reachable.value = true
    const [retry] = pick(admission.resume(), 'schedule-retry')
    assert.equal(retry.delayMs, 350)
  })

  it('a need from the peer cancels our pending retry and connects immediately', () => {
    const { admission } = setup()
    admission.roster(new Set([higher(1)]))
    admission.linkStarting(higher(1))
    admission.linkDropped(higher(1), { shouldRetry: true })
    assert.deepEqual(types(admission.needReceived(higher(1))), [
      `cancel-retry:${higher(1)}`,
      `connect:${higher(1)}`
    ])
  })

  it('superseded() cancels a pending retry', () => {
    const { admission } = setup()
    admission.roster(new Set([lower(1)]))
    assert.deepEqual(types(admission.superseded(lower(1))), [`cancel-retry:${lower(1)}`])
  })

  it('promotes exactly as many parked peers as there are free ready slots', () => {
    const { admission } = setup({ maxPeers: 3, maxPendingPeers: 3 })
    admission.roster(new Set([higher(1), higher(2)]))
    connect(admission, higher(1))
    connect(admission, higher(2))
    admission.roster(new Set([higher(1), higher(2), higher(3), higher(4), higher(5)]))
    for (const n of [3, 4, 5]) admission.linkStarting(higher(n))
    assert.equal(admission.linkReady(higher(3)).join, true)
    assert.equal(admission.linkReady(higher(4)).join, false)
    assert.equal(admission.linkReady(higher(5)).join, false)
    const out = admission.linkDropped(higher(1), { shouldRetry: false, remoteLeave: true })
    assert.deepEqual(
      pick(out, 'connect').map((d) => d.id),
      [higher(4)]
    )
  })

  it('re-arms auth-failed reporting after a successful connection', () => {
    const { admission } = setup()
    admission.roster(new Set([higher(1)]))
    const fail = () => {
      admission.linkStarting(higher(1))
      const out = admission.linkDropped(higher(1), {
        shouldRetry: true,
        error: { code: 'auth-failed', message: 'x' }
      })
      admission.retryFired(higher(1))
      return pick(out, 'report').length
    }
    assert.equal(fail(), 1)
    assert.equal(fail(), 0)
    connect(admission, higher(1))
    admission.linkDropped(higher(1), { shouldRetry: true })
    admission.retryFired(higher(1))
    assert.equal(fail(), 1)
  })

  it('does not count media failures of links that never became ready as flapping', () => {
    const { admission, clock } = setup()
    admission.roster(new Set([lower(1)]))
    admission.linkStarting(lower(1))
    admission.linkReady(lower(1))
    admission.linkDropped(lower(1), { shouldRetry: true })
    clock.t += 100 // still within the flap window of that ready
    for (let i = 0; i < 4; i++) {
      admission.retryFired(lower(1))
      admission.linkStarting(lower(1))
      admission.linkDropped(lower(1), { shouldRetry: true, mediaFailure: true })
    }
    assert.equal(admission.inMediaBackoff(lower(1)), false)
  })

  it('evicts the silent pending peer with the most failures first', () => {
    const { admission } = setup({ maxPeers: 4, maxPendingPeers: 2 })
    admission.roster(new Set([higher(1), higher(2)]))
    admission.linkStarting(higher(2))
    admission.linkDropped(higher(2), { shouldRetry: true }) // higher(2): 1 failure, retry pending
    admission.roster(new Set([higher(1), higher(2), higher(3)]))
    assert.deepEqual(
      pick(admission.signalReceived(higher(3)), 'evict').map((d) => d.id),
      [higher(2)]
    )
  })
})

// ---------------------------------------------------------------------------------------------
// Randomized invariants: a model Room executes decisions; random events interleave.

function prng(seed) {
  let x = seed >>> 0 || 1
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 0x1_0000_0000
  }
}

function runSchedule(seed) {
  const rand = prng(seed)
  const maxPeers = 1 + Math.floor(rand() * 4)
  const maxPendingPeers = 1 + Math.floor(rand() * maxPeers)
  const clock = { t: 0 }
  const reach = { value: true }
  const admission = createAdmission({
    self: SELF,
    maxPeers,
    maxPendingPeers,
    maxOverflow: 4,
    maxRejectedFull: 8,
    canReach: () => reach.value,
    isSuperseded: (id) => superseded.has(id),
    now: () => clock.t,
    random: rand
  })
  const superseded = new Set()
  const universe = Array.from({ length: 8 }, (_, i) => (i % 2 ? higher(i) : lower(i)))
  const links = new Map() // id -> 'pending' | 'ready'
  const retries = new Set()
  const known = new Set() // ids Room holds per-peer state for
  const reported = []
  let roster = new Set()

  const run = (decisions) => {
    for (const d of decisions) {
      switch (d.type) {
        case 'connect': {
          assert.ok(!links.has(d.id), `connect ${d.id} while a link exists`)
          assert.ok(!retries.has(d.id), `connect ${d.id} while a retry is pending`)
          const gate = admission.linkStarting(d.id)
          run(gate.decisions)
          if (gate.allowed) {
            links.set(d.id, 'pending')
            known.add(d.id)
          }
          break
        }
        case 'send-need':
          assert.ok(!links.has(d.id))
          known.add(d.id)
          break
        case 'schedule-retry':
          assert.ok(!links.has(d.id), `retry scheduled for ${d.id} with a live link`)
          assert.ok(!retries.has(d.id), `duplicate retry for ${d.id}`)
          assert.ok(d.delayMs > 0 && d.delayMs <= 10_000)
          retries.add(d.id)
          known.add(d.id)
          break
        case 'cancel-retry':
          retries.delete(d.id)
          break
        case 'evict':
          assert.notEqual(links.get(d.id), 'ready', `evicted ready peer ${d.id}`)
          links.delete(d.id)
          retries.delete(d.id)
          known.delete(d.id)
          break
        case 'forget':
          assert.ok(!links.has(d.id), `forgot ${d.id} with a live link`)
          retries.delete(d.id)
          known.delete(d.id)
          break
        case 'report':
          reported.push(d)
          break
      }
    }
  }

  const check = () => {
    const ready = [...links.values()].filter((s) => s === 'ready').length
    const pending = [...links.values()].filter((s) => s === 'pending').length
    assert.ok(ready <= maxPeers, `ready ${ready} > maxPeers ${maxPeers}`)
    assert.ok(pending <= maxPendingPeers, `pending links ${pending} > ${maxPendingPeers}`)
    for (const id of universe) {
      assert.equal(admission.isReady(id), links.get(id) === 'ready', `ready view of ${id}`)
      // Liveness: an advertised, reachable, admitted peer without a link always has a way back.
      if (admission.isActive(id) && reach.value && !links.has(id) && id < SELF) {
        assert.ok(retries.has(id), `${id} is stranded without a retry`)
      }
    }
    for (const id of retries) assert.ok(known.has(id), `retry for unknown ${id}`)
  }

  for (let step = 0; step < 300; step++) {
    const r = rand()
    const id = universe[Math.floor(rand() * universe.length)]
    if (r < 0.12) {
      roster = new Set(universe.filter((x) => !superseded.has(x) && rand() < 0.7))
      run(admission.roster(roster))
    } else if (r < 0.3 && links.get(id) === 'pending') {
      const verdict = admission.linkReady(id)
      if (verdict.join) links.set(id, 'ready')
      run(verdict.decisions)
    } else if (r < 0.48 && links.has(id)) {
      links.delete(id)
      // Link-initiated drops retry unless the peer announced it is leaving.
      const remoteLeave = rand() < 0.1
      const info = { shouldRetry: !remoteLeave, mediaFailure: rand() < 0.3, remoteLeave }
      if (rand() < 0.2)
        info.error = { code: rand() < 0.5 ? 'ice-failed' : 'auth-failed', message: 'x' }
      run(admission.linkDropped(id, info))
    } else if (r < 0.62 && retries.has(id)) {
      retries.delete(id)
      run(admission.retryFired(id))
    } else if (r < 0.72) {
      // A signal from a higher ID is a `need` (we offer); from a lower ID it is an offer we
      // answer, which starts a link right away.
      run(admission.signalReceived(id))
      if (admission.isActive(id) && !links.has(id)) {
        if (id > SELF) run(admission.needReceived(id))
        else if (!admission.inMediaBackoff(id)) {
          const gate = admission.linkStarting(id)
          run(gate.decisions)
          if (gate.allowed) {
            links.set(id, 'pending')
            known.add(id)
          }
        }
      }
    } else if (r < 0.74 && admission.isActive(id)) {
      superseded.add(id)
      run(admission.superseded(id))
      if (links.has(id)) {
        links.delete(id)
        run(admission.linkDropped(id, { shouldRetry: false }))
      }
    } else if (r < 0.78) {
      reach.value = !reach.value
      run(reach.value ? admission.resume() : admission.reachabilityLost())
    } else if (r < 0.85 && admission.isActive(id) && id < SELF && !admission.inMediaBackoff(id)) {
      // Incoming offer from a lower ID (we answer it); it replaces any existing link.
      if (links.has(id)) {
        links.delete(id)
        run(admission.linkDropped(id, { shouldRetry: false }))
      }
      const gate = admission.linkStarting(id)
      run(gate.decisions)
      if (gate.allowed) {
        links.set(id, 'pending')
        known.add(id)
      }
    }
    clock.t += Math.floor(rand() * 3000)
    check()
  }
}

describe('Admission invariants (randomized)', () => {
  for (let seed = 1; seed <= 150; seed++) {
    it(`never exceeds quotas, dials linked peers, or evicts ready peers (seed ${seed})`, () => {
      runSchedule(seed)
    })
  }
})

describe('Admission: room-full means a full room', () => {
  it('does not report room-full for a full pending quota, but reports waiting peers once the room fills', () => {
    const { admission } = setup({ maxPeers: 2, maxPendingPeers: 1 })
    admission.roster(new Set([higher(1), higher(2)]))
    assert.equal(admission.isActive(higher(2)), false, 'waits for a pending slot')
    admission.linkStarting(higher(1))
    const first = admission.linkReady(higher(1))
    assert.deepEqual(pick(first.decisions, 'report'), [], 'one ready of two: not full')
    // higher(2) is promoted into the freed pending slot by the next drop/roster; simulate it
    // signalling and becoming ready, then a third peer arrives.
    admission.signalReceived(higher(2))
    admission.linkStarting(higher(2))
    admission.roster(new Set([higher(1), higher(2), higher(3)]))
    const full = admission.linkReady(higher(2))
    assert.equal(full.join, true)
    assert.deepEqual(
      pick(full.decisions, 'report').map((d) => [d.code, d.id]),
      [['room-full', higher(3)]]
    )
  })

  it('reports room-full at most once while the peer stays in the roster', () => {
    const { admission } = setup({ maxPeers: 1, maxPendingPeers: 1 })
    admission.roster(new Set([higher(1)]))
    connect(admission, higher(1))
    const first = admission.roster(new Set([higher(1), higher(2), higher(3)]))
    assert.deepEqual(
      pick(first, 'report')
        .map((d) => d.id)
        .sort(),
      [higher(2), higher(3)].sort()
    )
    // The connected peer leaves; the next roster re-admits the waiting peers (one pending slot:
    // one dials, one waits). Both are still in the roster since their room-full.
    admission.linkDropped(higher(1), { shouldRetry: false, remoteLeave: true })
    const readmit = admission.roster(new Set([higher(2), higher(3)]))
    assert.equal(pick(readmit, 'connect').length, 1)
    assert.deepEqual(pick(readmit, 'report'), [])
    // The dialled peer connects and fills the room: the one still waiting is not told again.
    const dialled = pick(readmit, 'connect')[0].id
    const waiting = dialled === higher(2) ? higher(3) : higher(2)
    admission.linkStarting(dialled)
    const full = admission.linkReady(dialled)
    assert.equal(full.join, true)
    assert.deepEqual(pick(full.decisions, 'report'), [], 'no second room-full while in the roster')
    // After leaving and returning to the roster, room-full is news again.
    admission.roster(new Set([dialled]))
    const back = admission.roster(new Set([dialled, waiting]))
    assert.deepEqual(
      pick(back, 'report').map((d) => d.id),
      [waiting]
    )
  })
})
