// Pure text helpers shared by the UI and the wire layer (no DOM).

export const encoder = new TextEncoder()
export const decoder = new TextDecoder()

/** Display names: collapse whitespace, trim, at most 24 characters. */
export function sanitizeName(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 24) : ''
}

/** File names from peers: no control, slash, bidi-override or zero-width characters; at most 128 chars. */
export function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== 'string') return 'file'
  const clean = raw
    .replace(/[\x00-\x1f\x7f/\\\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '_')
    .trim()
    .slice(0, 128)
  return clean || 'file'
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
}

/** First `n` characters of an id, for compact labels. */
export function shortId(id: string, n = 8): string {
  return id.slice(0, n)
}
