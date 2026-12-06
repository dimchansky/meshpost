import { toBase64Url } from './crypto.js'
import { decodeCanonicalBase64Url, sha256Base64Url } from './identity.js'
import { isUuid } from './signaling.js'

const reclaimTtlMs = 60_000
const maxSupersededPeers = 128

/** @internal */
export function computeReclaimCommit(id: string, secret: string): Promise<string | null> {
  return sha256Base64Url(`meshpost/1/reclaim:${id}:${secret}`)
}

/** @internal */
export interface SessionReclaim {
  readonly localCommitPromise: Promise<string | null>
  getPendingReclaim(): { readonly id: string; readonly secret: string } | null
  isSuperseded(id: string): boolean
  markSuperseded(id: string): void
  attachWindowListeners(): void
  cleanup(): void
}

/** @internal */
export function createSessionReclaim(params: {
  readonly appId: string
  readonly roomName: string
  readonly self: string
  readonly isStopped: () => boolean
  readonly sendUnloadLeaveNotices: () => void
}): SessionReclaim {
  const { appId, roomName, self, isStopped, sendUnloadLeaveNotices } = params
  const supersededPeers = new Set<string>()
  const storageKey = `meshpost/1/reclaim:${appId}:${roomName}`

  let pendingReclaim: { id: string; secret: string; ts: number } | null = null
  try {
    const raw = globalThis.sessionStorage?.getItem(storageKey)
    if (raw) {
      globalThis.sessionStorage?.removeItem(storageKey)
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if (
          typeof rec.id === 'string' &&
          isUuid(rec.id) &&
          rec.id !== self &&
          decodeCanonicalBase64Url(rec.secret, 22, 16) !== null &&
          typeof rec.ts === 'number' &&
          Number.isFinite(rec.ts) &&
          Math.abs(Date.now() - rec.ts) <= reclaimTtlMs
        ) {
          pendingReclaim = { id: rec.id, secret: rec.secret as string, ts: rec.ts }
        }
      }
    }
  } catch {
    // Ignore storage restrictions on opaque origins or non-browser runtimes.
  }

  const localSecret = globalThis.crypto?.subtle
    ? toBase64Url(crypto.getRandomValues(new Uint8Array(16)))
    : null
  const localCommitPromise = localSecret
    ? computeReclaimCommit(self, localSecret)
    : Promise.resolve(null)

  const hasWindowEvents =
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function' &&
    typeof window.removeEventListener === 'function'

  const onPageHide = (event: PageTransitionEvent) => {
    if (isStopped()) return
    if (!event.persisted) sendUnloadLeaveNotices()
    if (localSecret) {
      try {
        globalThis.sessionStorage?.setItem(
          storageKey,
          JSON.stringify({ id: self, secret: localSecret, ts: Date.now() })
        )
      } catch {
        // Ignore storage quota or security errors.
      }
    }
  }

  const onPageShow = () => {
    if (isStopped()) return
    try {
      globalThis.sessionStorage?.removeItem(storageKey)
    } catch {
      // Ignore storage errors.
    }
  }

  let attached = false

  return {
    localCommitPromise,
    getPendingReclaim() {
      if (!pendingReclaim) return null
      if (Math.abs(Date.now() - pendingReclaim.ts) <= reclaimTtlMs) {
        return { id: pendingReclaim.id, secret: pendingReclaim.secret }
      }
      pendingReclaim = null
      return null
    },
    isSuperseded: (id) => supersededPeers.has(id),
    markSuperseded(id) {
      supersededPeers.delete(id)
      supersededPeers.add(id)
      if (supersededPeers.size > maxSupersededPeers) {
        const oldest = supersededPeers.values().next().value
        if (oldest !== undefined) supersededPeers.delete(oldest)
      }
    },
    attachWindowListeners() {
      if (hasWindowEvents && !attached) {
        attached = true
        window.addEventListener('pagehide', onPageHide)
        window.addEventListener('pageshow', onPageShow)
      }
    },
    cleanup() {
      if (hasWindowEvents && attached) {
        attached = false
        window.removeEventListener('pagehide', onPageHide)
        window.removeEventListener('pageshow', onPageShow)
      }
      try {
        globalThis.sessionStorage?.removeItem(storageKey)
      } catch {
        // Ignore storage errors.
      }
      supersededPeers.clear()
    }
  }
}
