import { describe, expect, it } from 'vitest'
import {
  compareStamps,
  createClock,
  createOutbox,
  createSeen,
  maxLamportJump,
  historyIndex,
  isLamport,
  isMessageId,
  newMessageId,
  type Stamp
} from '../src/lib/chatHistory'

describe('chat history', () => {
  it('makes unique, valid message ids', () => {
    const ids = new Set(Array.from({ length: 200 }, newMessageId))
    expect(ids.size).toBe(200)
    for (const id of ids) expect(isMessageId(id)).toBe(true)
    expect(isMessageId('short')).toBe(false)
    expect(isMessageId('a'.repeat(16) + '/')).toBe(false)
    expect(isLamport(0)).toBe(true)
    expect(isLamport(-1) || isLamport(1.5) || isLamport(2 ** 53) || isLamport('1')).toBe(false)
  })

  it('Lamport clock: ticks past everything observed, never goes back', () => {
    const c = createClock()
    expect(c.tick()).toBe(1)
    c.observe(10)
    c.observe(4)
    expect(c.tick()).toBe(11)
    c.observe(Number.MAX_SAFE_INTEGER)
    expect(c.tick()).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('orders by time, then author, then id', () => {
    const s = (lc: number, from: string, id: string): Stamp => ({ lc, from, id })
    const sorted = [s(2, 'a', 'x'), s(1, 'b', 'x'), s(1, 'a', 'y'), s(1, 'a', 'x')].sort(
      compareStamps
    )
    expect(sorted).toEqual([s(1, 'a', 'x'), s(1, 'a', 'y'), s(1, 'b', 'x'), s(2, 'a', 'x')])
  })

  it('places history before the first later message and above the system lines before it', () => {
    const at = (lc: number) => ({ lc, from: 'p', id: 'i' + lc })
    const feed = [{ stamp: at(1) }, {}, { stamp: at(5) }, {}]
    const of = (x: { stamp?: Stamp }) => x.stamp
    expect(historyIndex(feed, of, at(3))).toBe(1)
    expect(historyIndex(feed, of, at(0))).toBe(0)
    expect(historyIndex(feed, of, at(9))).toBe(3) // above the trailing "… joined"
    expect(historyIndex([{}, {}], of, at(2))).toBe(0) // only join lines so far
  })

  it('outbox keeps the newest messages and drops the oldest files past the byte limit', () => {
    const box = createOutbox(3, 10)
    const file = (id: string, n: number) => ({
      id,
      lc: 0,
      file: { name: id, type: 'x', data: new Uint8Array(n) }
    })
    box.add({ id: 't1', lc: 1, text: 'a' })
    box.add(file('f1', 6))
    box.add(file('f2', 6)) // 12 bytes > 10: f1 goes
    expect(box.entries().map((e) => e.id)).toEqual(['t1', 'f2'])
    box.add({ id: 't2', lc: 2, text: 'b' })
    box.add({ id: 't3', lc: 3, text: 'c' }) // 4 > 3 items: t1 goes
    expect(box.entries().map((e) => e.id)).toEqual(['f2', 't2', 't3'])
    box.clear()
    expect(box.entries()).toEqual([])
  })

  it('clock rejects implausible jumps', () => {
    const c = createClock()
    c.observe(5)
    expect(c.plausible(5 + maxLamportJump)).toBe(true)
    expect(c.plausible(6 + maxLamportJump)).toBe(false)
  })

  it('seen ids are bounded per peer, newest kept', () => {
    const seen = createSeen(3)
    for (const id of ['a', 'b', 'c', 'd']) seen.add('p', id)
    expect(seen.has('p', 'a')).toBe(false)
    expect(seen.has('p', 'd') && !seen.has('q', 'd')).toBe(true)
    expect(seen.newest('p', 2)).toEqual(['c', 'd'])
    seen.clear()
    expect(seen.newest('p')).toEqual([])
  })
})
