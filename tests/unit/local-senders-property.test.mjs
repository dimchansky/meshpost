// Randomized slot-planner property test for LocalSenders: random publication changes (new,
// remove, same-kind replace, reorder, insert, drop, kind change, re-tag, move between streams,
// coalesced pairs), sometimes converged first while the link is not ready. After each settle:
// every desired track has exactly one live sender on its own stream, no extras, tags match, a
// lone same-kind replace swaps in place and moves nothing else, and a reorder moves nothing.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createLocalSenders } from '../../dist/local-senders.js'

async function runSeed(initialSeed, runs) {
  let seed = initialSeed
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  let tid = 0
  const T = (kind) => ({ id: 't' + tid++, kind, readyState: 'live' })
  const kinds = ['audio', 'video']
  const failures = []
  const fail = (m, ctx) => failures.push(`${m} ${ctx ?? ''}`)
  for (let run = 0; run < runs; run++) {
    const all = []
    let inFlight = false
    const port = {
      senderState: (s) => (inFlight || s.negotiatedSend ? 'draining' : 'idle'),
      async reuseSender(s, t, st, previousStreamId) {
        if (port.senderState(s) !== 'idle' || s.track !== null) fail('reused a busy sender')
        if (s.stream.id !== previousStreamId) fail('wrong previous stream id')
        await null
        s.track = t
        s.stream = st
        return true
      },
      addTrack(t, s) {
        if (all.some((x) => x.track === t)) throw new Error('addTrack: track already has a sender')
        const snd = {
          kind: t.kind,
          track: t,
          stream: s,
          negotiatedSend: false,
          async replaceTrack(n) {
            if (n && this.track && n.kind !== this.track.kind) throw new TypeError('kind')
            await null
            this.track = n
          }
        }
        all.push(snd)
        return snd
      },
      removeTrack(s) {
        s.track = null
      }
    }
    const streams = [{ id: 's0' }, { id: 's1' }, { id: 's2' }]
    let desired = new Map()
    const ls = createLocalSenders({ port, getDesiredMedia: () => desired })
    const pub = (st, tag, tracks) => {
      desired = new Map(desired).set(st, Object.freeze({ tag, tracks: Object.freeze(tracks) }))
    }
    const live = () => all.filter((s) => s.track)
    const peak = { audio: 0, video: 0 }
    const notePeak = () => {
      for (const kind of kinds) {
        let n = 0
        for (const { tracks } of desired.values()) n += tracks.filter((t) => t.kind === kind).length
        peak[kind] = Math.max(peak[kind], n)
      }
    }
    const settle = async () => {
      for (let i = 0; i < 6; i++) {
        const r = await ls.converge({ canAdd: () => true, isClosed: () => false })
        if (r !== 'converged') {
          fail('result ' + r)
          return
        }
        // One offer/answer round trip (PeerLink): ends ride on the offer, the retag gate opens
        // when its answer is applied.
        const offered = ls.offerSent()
        inFlight = true
        for (const s of all) s.negotiatedSend = s.track !== null
        inFlight = false
        const answered = ls.answerApplied()
        if (!offered.resync && !answered.resync) return
      }
      fail('no settle')
    }
    const check = (label) => {
      const l = live()
      const seen = new Set()
      for (const s of l) {
        if (seen.has(s.track)) fail('dup sender ' + label)
        seen.add(s.track)
      }
      let n = 0
      for (const [st, { tracks }] of desired) {
        for (const t of tracks) {
          const s = l.find((x) => x.track === t)
          if (!s || s.stream !== st) fail('missing ' + label, t.id)
          n++
        }
      }
      if (l.length !== n) fail('extra senders ' + label, l.length + ' vs ' + n)
      // Detached senders are reused: a kind never has more senders (m-sections) than its peak
      // number of published tracks.
      for (const kind of kinds) {
        const made = all.filter((s) => (s.kind ?? s.track?.kind) === kind).length
        if (made > peak[kind]) fail(`${kind} senders ${made} > peak ${peak[kind]} ` + label)
      }
      const tags = ls.streamTags() ?? {}
      for (const [st, { tag }] of desired)
        if (tag !== undefined && tags[st.id] !== tag) fail('tag ' + label)
    }
    for (let step = 0; step < 25; step++) {
      const op = pick([
        'new',
        'remove',
        'replace',
        'reorder',
        'insert',
        'drop',
        'kind',
        'retag',
        'move',
        'batch'
      ])
      const before = new Map(live().map((s) => [s.track, s]))
      const ops =
        op === 'batch'
          ? [
              pick(['remove', 'replace', 'reorder', 'kind', 'move']),
              pick(['new', 'replace', 'insert', 'drop'])
            ]
          : [op]
      let replaced = null
      for (const o of ops) {
        const pubd = [...desired.keys()]
        const st = pick(streams)
        const cur = desired.get(st)
        if (o === 'new' && !cur)
          pub(
            st,
            pick([undefined, 'a', 'b']),
            Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => T(pick(kinds)))
          )
        else if (o === 'remove' && pubd.length) {
          desired = new Map(desired)
          desired.delete(pick(pubd))
        } else if (o === 'replace' && cur) {
          const i = Math.floor(rnd() * cur.tracks.length)
          const nt = T(cur.tracks[i].kind)
          if (ops.length === 1) replaced = [cur.tracks[i], nt]
          pub(
            st,
            cur.tag,
            cur.tracks.map((t, j) => (j === i ? nt : t))
          )
        } else if (o === 'reorder' && cur) {
          const tr = [...cur.tracks].sort(() => rnd() - 0.5)
          pub(st, cur.tag, tr)
        } else if (o === 'insert' && cur) {
          const tr = [...cur.tracks]
          tr.splice(Math.floor(rnd() * (tr.length + 1)), 0, T(pick(kinds)))
          pub(st, cur.tag, tr)
        } else if (o === 'drop' && cur && cur.tracks.length > 1) {
          const tr = [...cur.tracks]
          tr.splice(Math.floor(rnd() * tr.length), 1)
          pub(st, cur.tag, tr)
        } else if (o === 'kind' && cur) {
          const i = Math.floor(rnd() * cur.tracks.length)
          pub(
            st,
            cur.tag,
            cur.tracks.map((t, j) => (j === i ? T(t.kind === 'audio' ? 'video' : 'audio') : t))
          )
        } else if (o === 'retag' && cur)
          pub(
            st,
            pick([undefined, 'a', 'b', 'c']),
            [...cur.tracks].sort(() => rnd() - 0.5)
          )
        else if (o === 'move' && cur && cur.tracks.length > 1) {
          const other = pick(streams.filter((s) => s !== st))
          const oc = desired.get(other)
          const i = Math.floor(rnd() * cur.tracks.length)
          const t = cur.tracks[i]
          pub(
            st,
            cur.tag,
            cur.tracks.filter((_, j) => j !== i)
          )
          pub(other, oc?.tag ?? 'm', [...(oc?.tracks ?? []), t])
        }
      }
      notePeak()
      // Sometimes converge with canAdd=false first, and sometimes mutate mid-converge.
      if (rnd() < 0.3) {
        const r = await ls.converge({ canAdd: () => false, isClosed: () => false })
        if (r !== 'converged') fail('canAdd=false ' + r)
        // Idempotent: converging the same snapshot again changes nothing.
        const calls = all.map((s) => [s.track, s.stream])
        if ((await ls.converge({ canAdd: () => false, isClosed: () => false })) !== 'converged')
          fail('second converge')
        if (all.some((s, i) => s.track !== calls[i][0] || s.stream !== calls[i][1]))
          fail('second converge changed senders')
        // nothing undesired may flow
        for (const s of live()) {
          const d = desired.get(s.stream)
          if (!d || !d.tracks.includes(s.track)) fail('undesired flows while !canAdd', s.track.id)
        }
      }
      const reorderOnly = op === 'reorder'
      await settle()
      check(op + '@' + run + '/' + step)
      const after = new Map(live().map((s) => [s.track, s]))
      if (replaced) {
        for (const [t, s] of before)
          if (t !== replaced[0] && after.get(t) !== s) fail('replace moved a track', op)
        if (after.get(replaced[1]) !== before.get(replaced[0]))
          fail('replaced slot not swapped in place')
      }
      if (reorderOnly)
        for (const [t, s] of before) if (after.has(t) && after.get(t) !== s) fail('reorder moved')
    }
  }
  return failures
}

describe('LocalSenders slot planner (randomized)', () => {
  for (const seed of [1, 2, 3, 42, 1337]) {
    it(`converges every random publication sequence exactly (seed ${seed})`, async () => {
      const failures = await runSeed(seed, 300)
      assert.deepEqual(failures.slice(0, 5), [])
    })
  }
})
