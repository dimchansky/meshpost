import { toBase64Url, type RoomCrypto } from './crypto.js'
import { decodeCanonicalBase64Url, sha256Base64Url } from './identity.js'
import { isUuid } from './signaling.js'

const reclaimTtlMs = 60_000
const maxSupersededPeers = 128

/** @internal */
export function computeReclaimCommit(id: string, secret: string): Promise<string | null> {
  return sha256Base64Url(`meshpost/1/reclaim:${id}:${secret}`)
}

/** @internal */
export function buildOpenReclaimStorageKey(appId: string, roomName: string): string {
  return `meshpost/2/reclaim/open:${appId}:${roomName}`
}

/** @internal */
export function buildProtectedReclaimStorageKey(scopeId: string): string {
  return `meshpost/2/reclaim/p:${scopeId}`
}

/** @internal A reload's pending reclaim: the old peer id and its secret. */
export interface ReclaimCandidate {
  readonly id: string
  readonly secret: string
}

/** @internal */
export interface SessionReclaim {
  readonly localCommitPromise: Promise<string | null>
  getPendingReclaim(): Promise<ReclaimCandidate | null>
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
  readonly roomCrypto: RoomCrypto | undefined
  readonly isStopped: () => boolean
  readonly sendUnloadLeaveNotices: () => void
}): SessionReclaim {
  const { appId, roomName, self, roomCrypto, isStopped, sendUnloadLeaveNotices } = params
  const supersededPeers = new Set<string>()
  let storageKey: string | null = roomCrypto ? null : buildOpenReclaimStorageKey(appId, roomName)
  let cleanedUp = false

  let pendingReclaim: { id: string; secret: string; ts: number } | null = null

  const consumePendingFromStorage = (key: string) => {
    try {
      const raw = globalThis.sessionStorage?.getItem(key)
      if (raw) {
        globalThis.sessionStorage?.removeItem(key)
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
  }

  let scopeReadyPromise: Promise<void>
  if (roomCrypto) {
    // Isolate protected-room reclaim tokens under an HKDF-derived scope ID (never raw password,
    // never shared with open rooms, different passwords, or incompatible protocol versions).
    scopeReadyPromise = roomCrypto
      .deriveReclaimScope()
      .then((scopeId) => {
        if (cleanedUp || isStopped()) return
        storageKey = buildProtectedReclaimStorageKey(scopeId)
        consumePendingFromStorage(storageKey)
      })
      .catch(() => {})
  } else {
    consumePendingFromStorage(storageKey!)
    scopeReadyPromise = Promise.resolve()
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
    if (isStopped() || cleanedUp) return
    if (!event.persisted) sendUnloadLeaveNotices()
    // Fail-closed: if a protected room's derived storageKey is not ready yet, never fall back to an open key.
    if (localSecret && storageKey !== null) {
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
    if (isStopped() || cleanedUp || storageKey === null) return
    try {
      globalThis.sessionStorage?.removeItem(storageKey)
    } catch {
      // Ignore storage errors.
    }
  }

  let attached = false

  return {
    localCommitPromise,
    async getPendingReclaim() {
      await scopeReadyPromise
      if (cleanedUp || isStopped() || !pendingReclaim) return null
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
      cleanedUp = true
      pendingReclaim = null
      if (hasWindowEvents && attached) {
        attached = false
        window.removeEventListener('pagehide', onPageHide)
        window.removeEventListener('pageshow', onPageShow)
      }
      if (storageKey !== null) {
        try {
          globalThis.sessionStorage?.removeItem(storageKey)
        } catch {
          // Ignore storage errors.
        }
      }
      supersededPeers.clear()
    }
  }
}
