import { describe, expect, it } from 'vitest'
import {
  badgeText,
  fileDeliveryMeta,
  pastedImageName,
  retain,
  roomErrorText,
  sendPercent,
  textDeliveryMeta,
  type ChatItem
} from '../src/lib/chatModel'

const m = (...e: [string, string][]) => new Map(e) as never

describe('chat model', () => {
  it('describes text delivery to everyone and privately', () => {
    expect(textDeliveryMeta(m(), null)).toBe('No peers yet')
    expect(textDeliveryMeta(m(['a', 'accepted'], ['b', 'accepted']), null)).toBe('Delivered')
    expect(textDeliveryMeta(m(['a', 'accepted'], ['b', 'busy']), null)).toBe('Delivered to 1/2')
    expect(textDeliveryMeta(m(['a', 'unavailable']), null)).toBe('Not delivered')
    expect(textDeliveryMeta(m(['a', 'accepted']), 'Bob')).toBe('Private to Bob')
    expect(textDeliveryMeta(m(['a', 'busy']), 'Bob')).toBe('Private to Bob (not delivered)')
  })

  it('describes file delivery with size', () => {
    expect(fileDeliveryMeta(m(), null, 2048)).toBe('No peers yet · 2.0 KiB')
    expect(fileDeliveryMeta(m(['a', 'sent'], ['b', 'sent']), null, 10)).toBe('Sent · 10 B')
    expect(fileDeliveryMeta(m(['a', 'sent'], ['b', 'aborted']), null, 10)).toBe('1/2 sent · 10 B')
    expect(fileDeliveryMeta(m(['a', 'sent']), 'Bob', 10)).toBe('Private to Bob · 10 B')
    expect(fileDeliveryMeta(m(['a', 'aborted']), 'Bob', 10)).toBe('Private to Bob (not delivered)')
  })

  it('retains the newest items and evicts oldest files past the byte budget', () => {
    const sys = (id: number): ChatItem => ({ kind: 'system', id, text: 's', error: false })
    const file = (id: number, bytes: number): ChatItem => ({
      kind: 'message',
      id,
      from: 'a',
      author: 'A',
      mine: false,
      direct: false,
      meta: '',
      file: { name: 'f', type: 'image/png', preview: true, url: 'blob:' + id, bytes }
    })
    const r1 = retain([sys(1), sys(2), sys(3)], 2, 100)
    expect(r1.kept.map((i) => i.id)).toEqual([2, 3])
    expect(r1.evicted.map((i) => i.id)).toEqual([1])
    const r2 = retain([file(1, 60), sys(2), file(3, 60), file(4, 30)], 10, 100)
    expect(r2.kept.map((i) => i.id)).toEqual([2, 3, 4])
    expect(r2.evicted.map((i) => i.id)).toEqual([1])
    const r3 = retain([file(1, 60), file(2, 60)], 1, 100)
    expect(r3.kept.map((i) => i.id)).toEqual([2])
  })

  it('formats Telegram-style badges', () => {
    expect(badgeText(0)).toBe('')
    expect(badgeText(7)).toBe('7')
    expect(badgeText(100)).toBe('99+')
  })

  it('computes multi-recipient send progress', () => {
    expect(sendPercent(new Map(), 100, 2)).toBe(0)
    expect(sendPercent(new Map([['a', 100]]), 100, 2)).toBe(50)
    expect(
      sendPercent(
        new Map([
          ['a', 100],
          ['b', 100]
        ]),
        100,
        1
      )
    ).toBe(100)
    expect(sendPercent(new Map(), 0, 1)).toBe(100)
  })

  it('words room errors and ignores the rest', () => {
    const e = (code: string, message = 'msg') => ({ code, message }) as never
    expect(roomErrorText(e('room-full'), 'x', false)).toMatch(/Room is full/)
    expect(roomErrorText(e('ice-failed'), 'Bob', false)).toMatch(
      /Direct connection to Bob failed.*TURN/
    )
    expect(roomErrorText(e('ice-failed'), 'Bob', true)).toMatch(/Could not connect to Bob/)
    expect(roomErrorText(e('auth-failed', 'bad auth'), 'x', false)).toBe('bad auth')
    expect(roomErrorText(e('decrypt-failed'), 'x', false)).toMatch(/password/)
    expect(roomErrorText(e('clock-skew'), 'x', false)).toMatch(/clock skew/)
    expect(roomErrorText(e('something-else'), 'x', false)).toBeNull()
  })

  it('names pasted images safely', () => {
    expect(pastedImageName('image/png')).toBe('pasted-image.png')
    expect(pastedImageName('image/svg+xml')).toBe('pasted-image.svgxml')
    expect(pastedImageName('')).toBe('pasted-image.png')
  })
})
