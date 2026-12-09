// Find web links in chat text. Pure; unit-tested.
//
// Chat text comes from other people, so a link is made only when what is shown is exactly where
// it goes:
// - only http(s) links, written as `http://…`, `https://…` or `www.…` (www → https); any other
//   scheme (javascript:, data:, file:, …) stays plain text;
// - the host as typed must equal the host the browser will open (lower-cased): look-alike
//   letters (IDN homographs), Unicode dots and slashes, numeric IP shorthands and hidden
//   characters all fail this and stay plain text; so do credentials (`user:pass@host`);
// - bidi control characters anywhere in the address: plain text (they can reorder what is seen);
// - the link text is the address itself; rendering isolates it left-to-right, opens a new tab
//   with rel="noopener noreferrer nofollow" and sends no referrer.
// Everything is linear in the input length: message text is attacker-controlled.

export type TextPart = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string }

const maxUrlLength = 2048
const candidate = /(?:https?:\/\/|www\.)[^\s<>"'`]+/gi
/** Characters that may end a sentence after a link. */
const sentencePunct = new Set(['.', ',', ';', ':', '!', '?', "'", '"'])
const closers: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
// Bidi embeddings, overrides, isolates and marks (ALM, LRM, RLM, LRE..RLO, LRI..PDI).
const bidiControl = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/
/** What may precede a link: start, space, or opening punctuation (not part of a longer word). */
const boundaryBefore = /[\s([{<"'«“‘]/

/** Drop sentence punctuation and unbalanced closing brackets from the end. Linear. */
function trimEnd(raw: string): string {
  const open: Record<string, number> = { '(': 0, '[': 0, '{': 0 }
  const close: Record<string, number> = { ')': 0, ']': 0, '}': 0 }
  for (const c of raw) {
    if (c in open) open[c]!++
    else if (c in close) close[c]!++
  }
  let end = raw.length
  while (end > 0) {
    const c = raw[end - 1]!
    if (sentencePunct.has(c)) {
      end--
      continue
    }
    const o = closers[c]
    if (o && open[o]! < close[c]!) {
      close[c]!--
      end--
      continue
    }
    break
  }
  return raw.slice(0, end)
}

/** The host exactly as typed (between the scheme or "www." start and the first / ? # or port). */
function typedHost(text: string): string {
  const rest = text.replace(/^https?:\/\//i, '')
  const authority = rest.split(/[/?#]/, 1)[0]!
  return authority.replace(/:\d*$/, '').toLowerCase()
}

/** The safe href for a matched address, or null when it must stay plain text. */
export function safeHref(text: string): string | null {
  if (text.length > maxUrlLength || bidiControl.test(text)) return null
  const withScheme = /^www\./i.test(text) ? 'https://' + text : text
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = typedHost(text)
  // Typed host must be what opens: rejects userinfo (@), IDN look-alikes, Unicode separators,
  // numeric IP shorthands and anything the parser rewrites.
  if (!host || host !== url.hostname || host.includes('@')) return null
  const labels = host.split('.')
  const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  const tld = labels[labels.length - 1]!
  const named = labels.length >= 2 && labels.every((l) => l !== '') && /^[a-z]{2,}$/.test(tld)
  if (host !== 'localhost' && !ipv4 && !named) return null
  return url.href
}

/** Split text into plain runs and links, in order. Joining every part's text gives the input. */
export function linkify(text: string): TextPart[] {
  const parts: TextPart[] = []
  let last = 0
  for (const m of text.matchAll(candidate)) {
    const start = m.index
    if (start > 0 && !boundaryBefore.test(text[start - 1]!)) continue // inside a longer word
    if (m[0].length > maxUrlLength + 16) continue // never worth trimming
    const raw = trimEnd(m[0])
    const href = raw ? safeHref(raw) : null
    if (!href) continue
    if (start > last) parts.push({ kind: 'text', text: text.slice(last, start) })
    parts.push({ kind: 'link', text: raw, href })
    last = start + raw.length
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) })
  return parts
}
