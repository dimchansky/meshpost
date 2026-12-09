// Signaling encryption for password-protected rooms (see GLOSSARY.md, SignalCipher): the single
// home of the AAD scheme for every adapter, plus transport key resolution, message ids and
// authenticated replay checks for the relay adapters and wsSignaling(). manualSignaling() keeps
// its own replay window and user-facing errors.

import {
  openEnvelope,
  openPayload,
  sealEnvelope,
  sealPayload,
  type ReplayCheckResult,
  type ReplayGuard
} from './crypto.js'

/**
 * Where a sealed signaling message is bound. The AAD binds it to that transport, room channel and,
 * for directed transports, the sender/recipient pair, so it cannot be replayed elsewhere.
 * Encodings are wire format: do not change them.
 *
 * @internal
 */
export type SignalingScope =
  | { readonly transport: 'mqtt'; readonly topic: string }
  | { readonly transport: 'nostr'; readonly tag: string }
  | { readonly transport: 'tabs'; readonly channel: string; readonly to?: string }
  | {
      readonly transport: 'ws'
      readonly roomKey: string
      readonly from: string
      readonly to: string
    }
  | { readonly transport: 'manual'; readonly appId: string; readonly room: string }

/** @internal */
export function encodeSignalingAad(scope: SignalingScope): string {
  switch (scope.transport) {
    case 'mqtt':
      return 'meshpost/2/mqtt:' + scope.topic
    case 'nostr':
      return 'meshpost/2/nostr:' + scope.tag
    case 'tabs':
      return 'meshpost/2/tabs:' + scope.channel + (scope.to ? ':' + scope.to : '')
    case 'ws':
      return 'meshpost/2/ws:' + scope.roomKey + ':' + scope.from + ':' + scope.to
    case 'manual':
      return `meshpost/2/manual:${scope.appId.length}:${scope.appId}:${scope.room.length}:${scope.room}`
  }
}

/** @internal */
export interface SignalCipher {
  /** Short-circuit key lookups once derivation has finished. */
  setResolvedKey(key: CryptoKey): void
  getKey(): Promise<CryptoKey | undefined>
  /** Per-sender message id (`<self prefix>:<seq>`), checked by the receiver's replay guard. */
  nextMid(): string
  /** The already-derived key, if any (synchronous; used to seal a final `bye`). */
  readonly resolvedKey: CryptoKey | undefined
  sealBytes(key: CryptoKey, plain: Uint8Array, scope: SignalingScope): Promise<Uint8Array>
  openBytes(key: CryptoKey, boxed: Uint8Array, scope: SignalingScope): Promise<Uint8Array | null>
  sealObject(key: CryptoKey, value: object, scope: SignalingScope): Promise<Uint8Array>
  openObject(
    key: CryptoKey,
    boxed: Uint8Array,
    scope: SignalingScope
  ): Promise<Record<string, unknown> | null>
  /** Authenticated replay/clock check; `'clock-skew'` is reported through `onClockSkew`. */
  checkReplay(
    from: string,
    data: { readonly mid?: unknown; readonly ts?: unknown },
    now?: number
  ): ReplayCheckResult
  prune(now?: number): void
}

/** @internal */
export function createSignalCipher(options: {
  readonly self: string
  /** Derived AEAD key; undefined in open rooms. */
  readonly keyPromise: Promise<CryptoKey> | undefined
  readonly replayGuard: ReplayGuard
  readonly onClockSkew?: () => void
}): SignalCipher {
  const { self, keyPromise, replayGuard } = options
  let resolvedKey: CryptoKey | undefined
  let seq = 0
  return {
    setResolvedKey(key) {
      resolvedKey = key
    },
    async getKey() {
      return resolvedKey ?? (keyPromise ? await keyPromise : undefined)
    },
    get resolvedKey() {
      return resolvedKey
    },
    nextMid: () => self.slice(0, 8) + ':' + ++seq,
    sealBytes: (key, plain, scope) => sealPayload(key, plain, encodeSignalingAad(scope)),
    openBytes: (key, boxed, scope) => openPayload(key, boxed, encodeSignalingAad(scope)),
    sealObject: (key, value, scope) => sealEnvelope(key, value, encodeSignalingAad(scope)),
    openObject: (key, boxed, scope) => openEnvelope(key, boxed, encodeSignalingAad(scope)),
    checkReplay(from, data, now) {
      const result = replayGuard.checkAuthenticated(from, data, now)
      if (result === 'clock-skew') options.onClockSkew?.()
      return result
    },
    prune: (now) => replayGuard.prune(now)
  }
}
