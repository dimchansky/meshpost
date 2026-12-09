// RemoteStreams through its interface: no WebRTC, no renegotiation.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRemoteStreams } from '../../dist/remote-streams.js'

let seq = 0
function track(kind = 'audio') {
  return { id: `t${++seq}`, kind, readyState: 'live' }
}
function stream(id) {
  const listeners = new Set()
  return {
    id,
    addEventListener: (type, fn) => type === 'removetrack' && listeners.add(fn),
    removeEventListener: (type, fn) => type === 'removetrack' && listeners.delete(fn),
    fireRemoveTrack: () => [...listeners].forEach((fn) => fn()),
    listenerCount: () => listeners.size
  }
}

function setup() {
  const events = []
  let closed = false
  const rs = createRemoteStreams({
    onStream: (s, meta) => events.push(['start', s.id, meta.tag]),
    onStreamEnd: (s, meta) => events.push(['end', s.id, meta.tag]),
    isClosed: () => closed
  })
  return { rs, events, close: () => (closed = true) }
}

describe('RemoteStreams', () => {
  it('buffers streams before ready and announces them after, with the final hello tags', () => {
    const { rs, events } = setup()
    const s = stream('s1')
    rs.trackArrived(track(), s)
    assert.deepEqual(events, [])
    assert.deepEqual(rs.list(), [])
    rs.mergeTags([['s1', 'voice']])
    rs.markReady()
    assert.deepEqual(
      rs.list().map(([st, m]) => [st.id, m.tag]),
      [['s1', 'voice']]
    )
    assert.deepEqual(events, [], 'announced only by flushEarly(), after onReady()')
    rs.flushEarly()
    assert.deepEqual(events, [['start', 's1', 'voice']])
  })

  it('a second track of the same stream joins it silently', () => {
    const { rs, events } = setup()
    rs.markReady()
    const s = stream('s1')
    rs.trackArrived(track(), s)
    rs.trackArrived(track('video'), s)
    assert.deepEqual(events, [['start', 's1', undefined]])
  })

  it('supersedes a stream on a new MediaStream object, a new tag, or a replaced track', () => {
    const { rs, events } = setup()
    rs.markReady()
    const s = stream('s1')
    const t1 = track()
    rs.trackArrived(t1, s)
    // New tag announced by renegotiation.
    rs.replaceTags([['s1', 'screen']])
    rs.trackArrived(track(), s)
    // Replaced track after removetrack.
    s.fireRemoveTrack()
    rs.trackArrived(track(), s)
    // Same id, new MediaStream object.
    rs.trackArrived(track(), stream('s1'))
    assert.deepEqual(events, [
      ['start', 's1', undefined],
      ['end', 's1', undefined],
      ['start', 's1', 'screen'],
      ['end', 's1', 'screen'],
      ['start', 's1', 'screen'],
      ['end', 's1', 'screen'],
      ['start', 's1', 'screen']
    ])
    assert.equal(s.listenerCount(), 0, 'superseded records detach their removetrack listener')
  })

  it('treats an ended old track as replaced', () => {
    const { rs, events } = setup()
    rs.markReady()
    const s = stream('s1')
    const t1 = track()
    rs.trackArrived(t1, s)
    t1.readyState = 'ended'
    rs.trackArrived(track(), s)
    assert.equal(events.filter((e) => e[0] === 'end').length, 1)
  })

  it('ends streams on stream-end only once ready, and forgets their tag', () => {
    const { rs, events } = setup()
    const s = stream('s1')
    rs.mergeTags([['s1', 'voice']])
    rs.trackArrived(track(), s)
    rs.streamEnded('s1')
    rs.markReady()
    rs.flushEarly()
    rs.streamEnded('s1')
    assert.deepEqual(events, [
      ['start', 's1', 'voice'],
      ['end', 's1', 'voice']
    ])
    rs.trackArrived(track(), stream('s1'))
    assert.deepEqual(events.at(-1), ['start', 's1', undefined])
  })

  it('caps streams per peer and keeps tags of live streams when evicting', () => {
    const { rs, events } = setup()
    rs.markReady()
    for (let i = 0; i < 40; i++) rs.trackArrived(track(), stream(`s${i}`))
    assert.equal(events.length, 32)
    // 64-tag cap: tags of streams we have survive eviction.
    rs.replaceTags([['s0', 'live']])
    rs.mergeTags(Array.from({ length: 80 }, (_, i) => [`x${i}`, 'tag']))
    rs.trackArrived(track(), stream('s0'))
    assert.deepEqual(events.at(-1), ['start', 's0', 'live'])
  })

  it('clear() returns announced streams only after ready and detaches listeners', () => {
    const early = setup()
    const s = stream('s1')
    early.rs.trackArrived(track(), s)
    assert.deepEqual(early.rs.clear(), [])
    assert.equal(s.listenerCount(), 0)
    const live = setup()
    live.rs.markReady()
    live.rs.trackArrived(track(), stream('s2'))
    assert.deepEqual(
      live.rs.clear().map(([st]) => st.id),
      ['s2']
    )
    assert.deepEqual(live.rs.list(), [])
  })

  it('stops announcing early streams once the link closes inside a listener', () => {
    const events = []
    let closed = false
    const rs = createRemoteStreams({
      onStream: (st) => {
        events.push(st.id)
        closed = true
      },
      onStreamEnd: () => {},
      isClosed: () => closed
    })
    rs.trackArrived(track(), stream('a'))
    rs.trackArrived(track(), stream('b'))
    rs.markReady()
    rs.flushEarly()
    assert.deepEqual(events, ['a'])
  })

  it('supersedes before ready: only the newest stream object is announced, once', () => {
    const { rs, events } = setup()
    const s1 = stream('s1')
    rs.trackArrived(track(), s1)
    const s1b = stream('s1')
    rs.trackArrived(track(), s1b)
    s1b.fireRemoveTrack()
    const s1c = stream('s1')
    rs.trackArrived(track(), s1c)
    rs.markReady()
    rs.flushEarly()
    assert.deepEqual(events, [['start', 's1', undefined]])
    assert.equal(rs.list()[0][0], s1c)
  })

  it('does not announce the replacement if the link closes inside onStreamEnd', () => {
    const events = []
    let closed = false
    const rs = createRemoteStreams({
      onStream: (st) => events.push(['start', st.id]),
      onStreamEnd: (st) => {
        events.push(['end', st.id])
        closed = true
      },
      isClosed: () => closed
    })
    rs.markReady()
    rs.trackArrived(track(), stream('s1'))
    rs.trackArrived(track(), stream('s1'))
    assert.deepEqual(events, [
      ['start', 's1'],
      ['end', 's1']
    ])
  })

  it('announces only the latest record when onStreamEnd re-enters with another supersede', () => {
    const events = []
    let rs
    let reentered = false
    const latest = stream('s1')
    rs = createRemoteStreams({
      onStream: (st) => events.push(['start', st === latest ? 'latest' : 'stale']),
      onStreamEnd: () => {
        events.push(['end'])
        if (!reentered) {
          reentered = true
          rs.trackArrived(track(), latest)
        }
      },
      isClosed: () => false
    })
    rs.markReady()
    rs.trackArrived(track(), stream('s1'))
    rs.trackArrived(track(), stream('s1'))
    assert.deepEqual(events.filter((e) => e[0] === 'start').at(-1), ['start', 'latest'])
    assert.ok(!events.slice(1).some((e) => e[1] === 'stale'), 'superseded record never announced')
  })

  it('replaceTags(null) forgets all tags; a known track never supersedes', () => {
    const { rs, events } = setup()
    rs.markReady()
    rs.replaceTags([['s1', 'voice']])
    rs.replaceTags(null)
    const s = stream('s1')
    const t = track()
    rs.trackArrived(t, s)
    s.fireRemoveTrack()
    rs.trackArrived(t, s)
    assert.deepEqual(events, [['start', 's1', undefined]])
  })

  it('ignores streams past the cap but still supersedes existing ones at the cap', () => {
    const { rs, events } = setup()
    rs.markReady()
    for (let i = 0; i < 33; i++) rs.trackArrived(track(), stream(`s${i}`))
    assert.equal(rs.list().length, 32)
    assert.ok(!rs.list().some(([st]) => st.id === 's32'))
    rs.trackArrived(track(), stream('s0'))
    assert.deepEqual(events.slice(-2), [
      ['end', 's0', undefined],
      ['start', 's0', undefined]
    ])
  })

  it('clear() also drops the pre-ready buffer', () => {
    const { rs, events } = setup()
    rs.trackArrived(track(), stream('s1'))
    rs.clear()
    rs.markReady()
    rs.flushEarly()
    assert.deepEqual(events, [])
  })
})
