// Storage that never throws (private mode, sandboxed iframes, file:// quirks).
// Every key the playground persists is listed here and in SECURITY.md.

export const storageKeys = {
  /** sessionStorage: normalized RoomConfig (incl. password) for F5 auto-rejoin. */
  session: 'meshpost-session',
  /** localStorage: device identity, owned by createIdentityStore. */
  identity: 'meshpost-identity',
  name: 'meshpost-name',
  theme: 'meshpost-theme',
  /** Eraser mode: 'strokes' erases whole own strokes; absent = erase the ink under it. */
  eraser: 'meshpost-eraser',
  micDevice: 'meshpost-mic-device',
  cameraDevice: 'meshpost-camera-device',
  /** '360p' | '720p' | '1080p' | 'auto'; anything else is ignored. */
  cameraQuality: 'meshpost-camera-quality',
  /** '1' while the Video stats panel is shown. */
  videoStats: 'meshpost-video-stats',
  turn: 'meshpost-turn'
} as const

export interface SafeStorage {
  get(key: string): string | null
  set(key: string, value: string): void
  remove(key: string): void
}

function safeStorage(getStore: () => Storage): SafeStorage {
  return {
    get(key) {
      try {
        return getStore().getItem(key)
      } catch {
        return null
      }
    },
    set(key, value) {
      try {
        getStore().setItem(key, value)
      } catch {
        // Ignore storage errors on restricted origins.
      }
    },
    remove(key) {
      try {
        getStore().removeItem(key)
      } catch {
        // Ignore storage errors on restricted origins.
      }
    }
  }
}

export const safeLocal = safeStorage(() => globalThis.localStorage)
export const safeSession = safeStorage(() => globalThis.sessionStorage)
