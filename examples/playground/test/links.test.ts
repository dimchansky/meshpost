import { describe, expect, it } from 'vitest'
import { linkify, safeHref } from '../src/lib/links'

const links = (text: string) =>
  linkify(text)
    .filter((p) => p.kind === 'link')
    .map((p) => (p.kind === 'link' ? [p.text, p.href] : null))

describe('linkify', () => {
  it('keeps the text intact and finds http(s) and www links', () => {
    const text = 'see https://example.com/a?b=1#c and www.example.org, ok'
    const parts = linkify(text)
    expect(parts.map((p) => p.text).join('')).toBe(text)
    expect(links(text)).toEqual([
      ['https://example.com/a?b=1#c', 'https://example.com/a?b=1#c'],
      ['www.example.org', 'https://www.example.org/']
    ])
  })

  it('trims sentence punctuation and unbalanced brackets', () => {
    expect(links('Look: https://example.com/x.')).toEqual([
      ['https://example.com/x', 'https://example.com/x']
    ])
    expect(links('(see https://example.com/x)')).toEqual([
      ['https://example.com/x', 'https://example.com/x']
    ])
    expect(links('wiki https://en.wikipedia.org/wiki/Foo_(bar)!')).toEqual([
      ['https://en.wikipedia.org/wiki/Foo_(bar)', 'https://en.wikipedia.org/wiki/Foo_(bar)']
    ])
  })

  it('never links other schemes', () => {
    for (const text of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com',
      'vbscript:msgbox',
      'xhttps://example.com',
      'mailto:a@example.com'
    ]) {
      expect(links(text), text).toEqual([])
    }
  })

  it('does not link addresses with credentials or no real host', () => {
    expect(links('https://user:pass@example.com/')).toEqual([])
    expect(links('https://example.com@evil.example/')).toEqual([])
    expect(links('https://intranet/')).toEqual([])
    expect(links('http://')).toEqual([])
  })

  it('links only when the typed host is the host that opens', () => {
    for (const text of [
      'https://аpple.com', // Cyrillic а: a homograph
      'https://пример.рф/', // any non-ASCII host stays text
      'https://google.com\u2044login.evil.com', // fraction slash
      'https://google\u3002com.evil.com', // ideographic full stop
      'https://goo\u200bgle.com', // zero-width space
      'http://2130706433/', // numeric IP shorthand
      'http://0x7f.1/',
      'https://@evil.com',
      'https://:@evil.com',
      'www..com',
      'https://a..b',
      'www.x'
    ]) {
      expect(links(text), text).toEqual([])
    }
    // a non-ASCII path is fine: the host is what matters
    expect(links('https://example.com/путь')).toEqual([
      ['https://example.com/путь', 'https://example.com/%D0%BF%D1%83%D1%82%D1%8C']
    ])
    expect(links('http://127.0.0.1:4173/x')).toEqual([
      ['http://127.0.0.1:4173/x', 'http://127.0.0.1:4173/x']
    ])
  })

  it('never links an address with bidi controls, before or inside it', () => {
    expect(links('\u202ehttps://evil.com/moc.elgoog//:sptth')).toEqual([]) // RLO right before
    expect(links('https://evil.com/\u202emoc.elgoog//:sptth')).toEqual([])
    expect(links('https://evil\u2066.com/')).toEqual([])
  })

  it('does not link the tail of a longer word or host', () => {
    expect(links('foo.www.evil.com')).toEqual([])
    expect(links('good.com.https://evil.com')).toEqual([])
    expect(links('x-https://evil.com')).toEqual([])
    expect(links('(https://example.com)')).toEqual([
      ['https://example.com', 'https://example.com/']
    ])
  })

  it('keeps underscores and tildes at the end of a path', () => {
    expect(links('https://x.com/foo_')).toEqual([['https://x.com/foo_', 'https://x.com/foo_']])
  })

  it('stays fast on hostile input (linear)', () => {
    const inputs = [
      'https://a.com/' + ')'.repeat(3980),
      'https://a.com/' + '.)'.repeat(1990),
      'https://a.com/' + '.)]}'.repeat(995),
      'https://a.com/' + '.'.repeat(3980) + 'x',
      ('https://a.com/ ' + 'www.b.com ').repeat(150)
    ]
    const t0 = performance.now()
    for (let i = 0; i < 50; i++) for (const s of inputs) linkify(s)
    expect(performance.now() - t0).toBeLessThan(250)
  })

  it('stops at quotes and angle brackets', () => {
    expect(links('"https://example.com/a"<b>')).toEqual([
      ['https://example.com/a', 'https://example.com/a']
    ])
  })

  it('rejects overlong addresses', () => {
    expect(safeHref('https://example.com/' + 'a'.repeat(3000))).toBeNull()
  })
})
