// Remote stream tag metadata shared by the handshake (hello `st`) and in-band renegotiation.

/** @internal */
export const streamTagPattern = /^[a-zA-Z0-9._-]{1,32}$/
/** @internal */
export const maxRemoteStreamsPerPeer = 32

/** @internal */
export function parseIncomingStreamTags(raw: unknown): Array<[string, string]> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > maxRemoteStreamsPerPeer) return null
  const out: Array<[string, string]> = []
  for (const [id, tag] of entries) {
    if (
      id.length === 0 ||
      id.length > 128 ||
      id === '__proto__' ||
      id === 'constructor' ||
      id === 'prototype' ||
      typeof tag !== 'string' ||
      !streamTagPattern.test(tag)
    ) {
      return null
    }
    out.push([id, tag])
  }
  return out
}
