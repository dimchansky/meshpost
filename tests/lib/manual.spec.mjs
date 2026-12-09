import { test, expect } from '@playwright/test'
import { manualSignaling, withLoopbackFallback } from '../../dist/index.js'

test('withLoopbackFallback appends low-priority loopback candidates for .local hosts only', () => {
  const host = 'a=candidate:host 1 udp 100 peer.local 54123 typ host'
  const relay = 'a=candidate:relay 1 udp 90 192.0.2.1 43123 typ relay'
  for (const eol of ['\r\n', '\n']) {
    const sdp = [host, relay, ''].join(eol)
    const out = withLoopbackFallback({ kind: 'offer', attempt: 1, sdp })
    expect(out.kind).toBe('offer')
    if (out.kind !== 'offer') throw new Error('Expected offer')
    expect(out.sdp).toContain(host)
    expect(out.sdp).toContain(relay)
    expect(out.sdp).toContain('a=candidate:mp1 1 udp 1 127.0.0.1 54123 typ host')
    expect(out.sdp).not.toContain('127.0.0.1 43123')
    expect(out.sdp.includes('\r\n')).toBe(eol === '\r\n')
  }
  const need = { kind: 'need', previous: null }
  expect(withLoopbackFallback(need)).toBe(need)
})

test('manualSignaling validates envelopes, suppresses spurious need on direct offer, and deduplicates need retries', async () => {
  const local = '12345678-0000-4000-9000-000000000002'
  const remote = '12345678-0000-4000-9000-000000000001'
  const sdp = 'a=candidate:host 1 udp 100 peer.local 54123 typ host\r\n'
  const envelope = {
    v: 1,
    app: 'my-app',
    room: 'demo',
    from: remote,
    to: local,
    signal: { kind: 'offer', attempt: 1, sdp }
  }

  const emitted = []
  const manual = manualSignaling((to, text) => emitted.push([to, text]))
  const signals = []
  const rosters = []
  let session
  session = manual.signaling({
    appId: 'my-app',
    room: 'demo',
    self: local,
    roster: (ids) => {
      rosters.push(ids)
      // Simulate room.ts immediately issuing a `need` when learning about a smaller-ID peer.
      for (const id of ids) {
        session.send(id, { kind: 'need', previous: null })
      }
    },
    status: () => {},
    receive: (_from, signal) => signals.push(signal)
  })

  // Misaddressed, wrong-app, or wrong-room signals are rejected before modifying roster.
  await expect(manual.accept(JSON.stringify({ ...envelope, to: remote }))).rejects.toThrow()
  await expect(manual.accept(JSON.stringify({ ...envelope, app: 'other-app' }))).rejects.toThrow()
  await expect(manual.accept(JSON.stringify({ ...envelope, room: 'other' }))).rejects.toThrow()
  await expect(manual.accept(JSON.stringify({ ...envelope, from: local }))).rejects.toThrow()
  await expect(manual.accept('x'.repeat(128 * 1024 + 1))).rejects.toThrow()
  expect(rosters).toEqual([])

  // Accepting an offer directly from an unknown peer must NOT emit a spurious `need`.
  await manual.accept(JSON.stringify(envelope))
  expect(rosters).toEqual([[remote]])
  expect(signals).toEqual([{ kind: 'offer', attempt: 1, sdp }])
  expect(emitted).toEqual([])

  // Repeated identical `need` retries are deduplicated; changing `previous` or sending an answer resets dedup.
  expect(session.send(remote, { kind: 'need', previous: null })).toBe(true)
  expect(session.send(remote, { kind: 'need', previous: null })).toBe(true)
  expect(emitted).toHaveLength(1)

  expect(session.send(remote, { kind: 'need', previous: 1 })).toBe(true)
  expect(session.send(remote, { kind: 'need', previous: 1 })).toBe(true)
  expect(emitted).toHaveLength(2)

  expect(session.send(remote, { kind: 'answer', attempt: 1, sdp })).toBe(true)
  expect(emitted).toHaveLength(3)

  manual.forget(remote)
  expect(rosters).toEqual([[remote], []])
  session.close()
  await expect(manual.contact()).rejects.toThrow()
})
