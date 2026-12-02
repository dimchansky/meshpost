import { test, expect } from '@playwright/test'
import { manualSignaling } from '../dist/index.js'

test('only an explicitly co-located manual peer gets a loopback candidate', () => {
  const local = '12345678-0000-4000-9000-000000000001'
  const remote = '12345678-0000-4000-9000-000000000002'
  const host = 'a=candidate:host 1 udp 100 peer.local 54123 typ host'
  const relay = 'a=candidate:relay 1 udp 90 192.0.2.1 43123 typ relay'
  const sdp = [host, relay, ''].join('\r\n')
  const envelope = {
    v: 1,
    room: 'demo',
    from: remote,
    to: local,
    signal: { kind: 'offer', attempt: 1, sdp }
  }
  for (const sameDevice of [false, true]) {
    const manual = manualSignaling(() => {}, { sameDevice })
    const signals = [],
      rosters = []
    const session = manual.signaling({
      room: 'demo',
      self: local,
      roster: (ids) => rosters.push(ids),
      status: () => {},
      receive: (_from, signal) => signals.push(signal)
    })
    expect(() => manual.accept(JSON.stringify({ ...envelope, to: remote }))).toThrow()
    expect(rosters).toEqual([])
    manual.accept(JSON.stringify(envelope))
    const result = signals[0].sdp
    expect(result).toContain(host)
    expect(result).toContain(relay)
    if (sameDevice) {
      expect(result).toContain('127.0.0.1 54123 typ host')
      expect(result).not.toContain('127.0.0.1 43123')
    } else expect(result).toBe(sdp)
    manual.forget(remote)
    expect(rosters).toEqual([[remote], []])
    session.close()
    expect(() => manual.contact()).toThrow()
  }
})
