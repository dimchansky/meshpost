import type { Discovery } from './signaling.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const replayWindowMs = 60_000
export const midTtlMs = replayWindowMs * 2
export const maxMidLength = 64
export const maxSeenMids = 2048
export const errorCooldownMs = 15_000
export const minBoxBytes = 28
export const minBoxChars = 38
export const maxBoxChars = 96 * 1024
export const maxBoxBytes = 72 * 1024
export const pbkdf2Iterations = 100_000
export const insecurePasswordMessage =
  'Password protection requires a secure context (crypto.subtle)'

const base64UrlPattern = /^[A-Za-z0-9_-]+$/

export type SignalingCryptoTransport = 'mqtt' | 'nostr' | 'ws' | 'tabs'

export interface DerivedSignalingKeys {
  readonly aeadKey: CryptoKey
  readonly privateId: string
}

export interface PeerAuthTranscriptParams {
  readonly appId: string
  readonly room: string
  readonly proverId: string
  readonly verifierId: string
  readonly proverFp: string
  readonly verifierFp: string
  readonly proverNonce: Uint8Array
  readonly verifierNonce: Uint8Array
}

export interface RoomCrypto {
  readonly appId: string
  readonly room: string
  readonly isDisposed: () => boolean
  derivePeerAuthKey(): Promise<CryptoKey>
  deriveTransportKeys(transport: SignalingCryptoTransport): Promise<DerivedSignalingKeys>
  deriveManualKey(): Promise<CryptoKey>
  deriveReclaimScope(): Promise<string>
  dispose(): void
}

export type ReplayCheckResult = 'ok' | 'clock-skew' | 'replay' | 'invalid'

export interface ReplayGuard {
  recordMid(scopedMid: string, now?: number): boolean
  checkAuthenticated(
    from: string,
    data: { readonly mid?: unknown; readonly ts?: unknown },
    now?: number
  ): ReplayCheckResult
  prune(now?: number): void
}

export interface ReplayGuardOptions {
  readonly windowMs?: number
  readonly ttlMs?: number
  readonly maxSeen?: number
}

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes)
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

/**
 * Unambiguous canonical binary transcript encoding:
 * `utf8(domain) || 0x00 || [ u32BE(field.byteLength) || field ]*`.
 */
export function encodeCanonicalTranscript(
  domain: string,
  fields: readonly (string | Uint8Array)[]
): Uint8Array {
  const domainBytes = encoder.encode(domain)
  const encodedFields = fields.map((f) => (typeof f === 'string' ? encoder.encode(f) : f))
  let total = domainBytes.byteLength + 1
  for (const f of encodedFields) {
    total += 4 + f.byteLength
  }
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  out.set(domainBytes, 0)
  let offset = domainBytes.byteLength
  out[offset++] = 0
  for (const f of encodedFields) {
    view.setUint32(offset, f.byteLength, false)
    offset += 4
    out.set(f, offset)
    offset += f.byteLength
  }
  return out
}

export function buildPbkdf2Salt(appId: string, room: string): Uint8Array {
  return encodeCanonicalTranscript('meshpost/2/salt', [appId, room])
}

export function buildPeerAuthTranscript(params: PeerAuthTranscriptParams): Uint8Array {
  return encodeCanonicalTranscript('meshpost/2/peer-auth', [
    params.appId,
    params.room,
    params.proverId,
    params.verifierId,
    params.proverFp,
    params.verifierFp,
    params.proverNonce,
    params.verifierNonce
  ])
}

/**
 * Create a per-room cryptographic context derived once via a single 256-bit PBKDF2-HMAC-SHA256
 * pass (`100,000` iterations) and expanded lazily via RFC 5869 HKDF-SHA256 into independent,
 * non-extractable keys and 128-bit topic IDs for each transport and `PeerLink` mutual auth.
 */
export function createRoomCrypto(
  password: string,
  appId: string,
  room: string,
  insecureMessage = insecurePasswordMessage
): RoomCrypto {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error(insecureMessage)

  let disposed = false
  const emptySalt = new Uint8Array(0)
  const salt = buildPbkdf2Salt(appId, room)

  let masterHkdfPromise: Promise<CryptoKey> | null = (async () => {
    const pbkdf2Key = await subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
      'deriveBits'
    ])
    const masterBits = await subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: toBufferSource(salt),
        iterations: pbkdf2Iterations,
        hash: 'SHA-256'
      },
      pbkdf2Key,
      256
    )
    if (disposed) throw new Error('Room crypto context is closed')
    return subtle.importKey('raw', masterBits, 'HKDF', false, ['deriveKey', 'deriveBits'])
  })()
  // Prevent unhandled rejection noise if the room closes before any consumer awaits derivation.
  void masterHkdfPromise.catch(() => {})

  let peerAuthPromise: Promise<CryptoKey> | null = null
  let manualKeyPromise: Promise<CryptoKey> | null = null
  let reclaimScopePromise: Promise<string> | null = null
  const transportPromises = new Map<SignalingCryptoTransport, Promise<DerivedSignalingKeys>>()

  const requireMaster = async (): Promise<CryptoKey> => {
    if (disposed || !masterHkdfPromise) throw new Error('Room crypto context is closed')
    const key = await masterHkdfPromise
    if (disposed) throw new Error('Room crypto context is closed')
    return key
  }

  return {
    appId,
    room,
    isDisposed: () => disposed,
    derivePeerAuthKey() {
      if (disposed) return Promise.reject(new Error('Room crypto context is closed'))
      if (!peerAuthPromise) {
        peerAuthPromise = (async () => {
          const hkdfKey = await requireMaster()
          const key = await subtle.deriveKey(
            {
              name: 'HKDF',
              hash: 'SHA-256',
              salt: emptySalt,
              info: encoder.encode('meshpost/2/peer-auth')
            },
            hkdfKey,
            { name: 'HMAC', hash: 'SHA-256', length: 256 },
            false,
            ['sign', 'verify']
          )
          if (disposed) throw new Error('Room crypto context is closed')
          return key
        })()
        void peerAuthPromise.catch(() => {})
      }
      return peerAuthPromise
    },
    deriveTransportKeys(transport) {
      if (disposed) return Promise.reject(new Error('Room crypto context is closed'))
      let pending = transportPromises.get(transport)
      if (!pending) {
        pending = (async () => {
          const hkdfKey = await requireMaster()
          const [aeadKey, topicBits] = await Promise.all([
            subtle.deriveKey(
              {
                name: 'HKDF',
                hash: 'SHA-256',
                salt: emptySalt,
                info: encoder.encode(`meshpost/2/${transport}/aead`)
              },
              hkdfKey,
              { name: 'AES-GCM', length: 256 },
              false,
              ['encrypt', 'decrypt']
            ),
            subtle.deriveBits(
              {
                name: 'HKDF',
                hash: 'SHA-256',
                salt: emptySalt,
                info: encoder.encode(`meshpost/2/${transport}/topic`)
              },
              hkdfKey,
              128
            )
          ])
          if (disposed) throw new Error('Room crypto context is closed')
          return {
            aeadKey,
            privateId: bytesToHex(new Uint8Array(topicBits))
          }
        })()
        void pending.catch(() => {})
        transportPromises.set(transport, pending)
      }
      return pending
    },
    deriveManualKey() {
      if (disposed) return Promise.reject(new Error('Room crypto context is closed'))
      if (!manualKeyPromise) {
        manualKeyPromise = (async () => {
          const hkdfKey = await requireMaster()
          const key = await subtle.deriveKey(
            {
              name: 'HKDF',
              hash: 'SHA-256',
              salt: emptySalt,
              info: encoder.encode('meshpost/2/manual/aead')
            },
            hkdfKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
          )
          if (disposed) throw new Error('Room crypto context is closed')
          return key
        })()
        void manualKeyPromise.catch(() => {})
      }
      return manualKeyPromise
    },
    deriveReclaimScope() {
      if (disposed) return Promise.reject(new Error('Room crypto context is closed'))
      if (!reclaimScopePromise) {
        reclaimScopePromise = (async () => {
          const hkdfKey = await requireMaster()
          const bits = await subtle.deriveBits(
            {
              name: 'HKDF',
              hash: 'SHA-256',
              salt: emptySalt,
              info: encoder.encode('meshpost/2/reclaim-scope')
            },
            hkdfKey,
            128
          )
          if (disposed) throw new Error('Room crypto context is closed')
          return bytesToHex(new Uint8Array(bits))
        })()
        void reclaimScopePromise.catch(() => {})
      }
      return reclaimScopePromise
    },
    dispose() {
      if (disposed) return
      disposed = true
      masterHkdfPromise = null
      peerAuthPromise = null
      manualKeyPromise = null
      reclaimScopePromise = null
      transportPromises.clear()
    }
  }
}

/**
 * Room-wide crypto context carried on the root `Discovery` under an enumerable symbol key, so that
 * adapter wrappers which copy the object (`{ ...discovery }`) keep sharing the single PBKDF2 pass
 * derived by `joinRoom()`.
 */
const roomCryptoKey = Symbol('meshpost.roomCrypto')

interface SharedRoomCrypto {
  /** Facade without `dispose()`: only `joinRoom()` may dispose the shared context. */
  readonly context: RoomCrypto
  readonly password: string
}

type DiscoveryWithCrypto = Discovery & { readonly [roomCryptoKey]?: SharedRoomCrypto }

/** @internal */
export function attachRoomCrypto(discovery: Discovery, roomCrypto: RoomCrypto): void {
  if (discovery.password === undefined) return
  const context: RoomCrypto = Object.freeze({
    appId: roomCrypto.appId,
    room: roomCrypto.room,
    isDisposed: roomCrypto.isDisposed,
    derivePeerAuthKey: () => roomCrypto.derivePeerAuthKey(),
    deriveTransportKeys: (transport: SignalingCryptoTransport) =>
      roomCrypto.deriveTransportKeys(transport),
    deriveManualKey: () => roomCrypto.deriveManualKey(),
    deriveReclaimScope: () => roomCrypto.deriveReclaimScope(),
    dispose() {}
  })
  const shared: SharedRoomCrypto = Object.freeze({ context, password: discovery.password })
  defineShared(discovery, shared)
}

function defineShared(discovery: Discovery, shared: SharedRoomCrypto): void {
  try {
    Object.defineProperty(discovery, roomCryptoKey, { value: shared, enumerable: true })
  } catch {
    // Frozen/non-extensible wrapper object: its adapters derive a private context instead.
  }
}

/** @internal */
export function propagateRoomCrypto(child: Discovery, parent: Discovery): void {
  const existing = (parent as DiscoveryWithCrypto)[roomCryptoKey]
  if (existing && !(child as DiscoveryWithCrypto)[roomCryptoKey]) defineShared(child, existing)
}

/** @internal */
export interface RoomCryptoLease {
  readonly roomCrypto: RoomCrypto | undefined
  /** Dispose the context if this lease created it; the shared room context is left to `joinRoom()`. */
  release(): void
}

/**
 * Reuse the room's shared crypto context, or derive a private one (custom adapters, or an adapter
 * `appId` override that changes the key-derivation salt) that the caller must `release()` on close.
 *
 * @internal
 */
export function acquireRoomCrypto(
  discovery: Discovery,
  effectiveAppId?: string,
  insecureMessage = insecurePasswordMessage
): RoomCryptoLease {
  if (discovery.password === undefined) return { roomCrypto: undefined, release() {} }
  const appId = effectiveAppId ?? discovery.appId
  const shared = (discovery as DiscoveryWithCrypto)[roomCryptoKey]
  if (
    shared &&
    shared.password === discovery.password &&
    shared.context.appId === appId &&
    shared.context.room === discovery.room
  ) {
    return { roomCrypto: shared.context, release() {} }
  }
  const owned = createRoomCrypto(discovery.password, appId, discovery.room, insecureMessage)
  return { roomCrypto: owned, release: () => owned.dispose() }
}

/**
 * Convenience helper for direct key derivation (primarily for standalone transport use & tests).
 */
export async function deriveSignalingKeys(
  password: string,
  appId: string,
  room: string,
  transport: SignalingCryptoTransport,
  insecureMessage = insecurePasswordMessage
): Promise<DerivedSignalingKeys> {
  const rc = createRoomCrypto(password, appId, room, insecureMessage)
  try {
    return await rc.deriveTransportKeys(transport)
  } finally {
    rc.dispose()
  }
}

export async function signPeerAuthMac(
  key: CryptoKey,
  params: PeerAuthTranscriptParams
): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error(insecurePasswordMessage)
  const transcript = buildPeerAuthTranscript(params)
  const mac = new Uint8Array(await subtle.sign('HMAC', key, toBufferSource(transcript)))
  return toBase64Url(mac)
}

export async function verifyPeerAuthMac(
  key: CryptoKey,
  macBytes: Uint8Array,
  params: PeerAuthTranscriptParams
): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || macBytes.byteLength !== 32) return false
  try {
    const transcript = buildPeerAuthTranscript(params)
    return await subtle.verify('HMAC', key, toBufferSource(macBytes), toBufferSource(transcript))
  } catch {
    return false
  }
}

export async function sealPayload(
  key: CryptoKey,
  plain: Uint8Array,
  aad: string
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
      key,
      toBufferSource(plain)
    )
  )
  const out = new Uint8Array(12 + cipher.byteLength)
  out.set(iv, 0)
  out.set(cipher, 12)
  return out
}

export async function openPayload(
  key: CryptoKey,
  boxed: Uint8Array,
  aad: string
): Promise<Uint8Array | null> {
  if (boxed.byteLength < minBoxBytes) return null
  try {
    const iv = Uint8Array.from(boxed.subarray(0, 12))
    const cipher = Uint8Array.from(boxed.subarray(12))
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
        key,
        cipher
      )
    )
  } catch {
    return null
  }
}

export async function sealEnvelope(
  key: CryptoKey,
  envelope: object,
  aad: string
): Promise<Uint8Array> {
  return sealPayload(key, encoder.encode(JSON.stringify(envelope)), aad)
}

export async function openEnvelope(
  key: CryptoKey,
  boxed: Uint8Array,
  aad: string
): Promise<Record<string, unknown> | null> {
  const plain = await openPayload(key, boxed, aad)
  return plain ? parseJsonObject(decoder.decode(plain)) : null
}

/** @internal Parse `text` as a JSON object (not an array); null if it is anything else. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** @internal */
export function decodeBase64UrlBytes(value: string): Uint8Array | null {
  if (value.length % 4 === 1 || !base64UrlPattern.test(value)) return null
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const binary = atob(padded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

export function fromBase64Url(value: unknown, maxChars = maxBoxChars): Uint8Array | null {
  if (typeof value !== 'string' || value.length < minBoxChars || value.length > maxChars) {
    return null
  }
  const out = decodeBase64UrlBytes(value)
  return out && out.byteLength >= minBoxBytes ? out : null
}

const maxEvictedWatermarks = 256

export function createReplayGuard(options: ReplayGuardOptions = {}): ReplayGuard {
  const windowMs = options.windowMs ?? replayWindowMs
  const ttlMs = options.ttlMs ?? Math.max(midTtlMs, windowMs * 2)
  const maxSeen = options.maxSeen ?? maxSeenMids
  const seenMids = new Map<string, { at: number; from?: string; ts?: number }>()
  // Bounded per-sender watermark updated only when an unexpired entry is evicted due to maxSeen.
  const evictedWatermarks = new Map<string, number>()

  const bumpWatermark = (from: string, ts: number) => {
    const prev = evictedWatermarks.get(from)
    const next = prev === undefined ? ts : Math.max(prev, ts)
    if (evictedWatermarks.has(from)) {
      evictedWatermarks.delete(from)
    } else if (evictedWatermarks.size >= maxEvictedWatermarks) {
      const oldest = evictedWatermarks.keys().next().value
      if (oldest !== undefined) evictedWatermarks.delete(oldest)
    }
    evictedWatermarks.set(from, next)
  }

  const recordEntry = (scopedMid: string, now: number, from?: string, ts?: number): boolean => {
    const prev = seenMids.get(scopedMid)
    if (prev !== undefined && now - prev.at < ttlMs) return false
    if (seenMids.size >= maxSeen) {
      // First evict all naturally expired entries without advancing watermarks.
      for (const [key, entry] of seenMids) {
        if (now - entry.at >= ttlMs) seenMids.delete(key)
        else break
      }
      // If still at capacity, evict the oldest active entry and record its per-sender watermark.
      while (seenMids.size >= maxSeen) {
        const oldest = seenMids.entries().next().value
        if (!oldest) break
        const [key, entry] = oldest
        seenMids.delete(key)
        if (entry.from !== undefined && entry.ts !== undefined && now - entry.at < ttlMs) {
          bumpWatermark(entry.from, entry.ts)
        }
      }
    }
    seenMids.delete(scopedMid)
    seenMids.set(
      scopedMid,
      from !== undefined && ts !== undefined ? { at: now, from, ts } : { at: now }
    )
    return true
  }

  return {
    recordMid(scopedMid: string, now = Date.now()): boolean {
      return recordEntry(scopedMid, now)
    },
    checkAuthenticated(from, data, now = Date.now()): ReplayCheckResult {
      if (
        typeof data.mid !== 'string' ||
        data.mid.length === 0 ||
        data.mid.length > maxMidLength ||
        typeof data.ts !== 'number' ||
        !Number.isFinite(data.ts)
      ) {
        return 'invalid'
      }
      if (Math.abs(now - data.ts) > windowMs) return 'clock-skew'
      const watermark = evictedWatermarks.get(from)
      if (watermark !== undefined && data.ts < watermark) return 'replay'
      return recordEntry(from + ':' + data.mid, now, from, data.ts) ? 'ok' : 'replay'
    },
    prune(now = Date.now()) {
      for (const [mid, entry] of seenMids) {
        if (now - entry.at >= ttlMs) seenMids.delete(mid)
      }
      const cutoff = now - windowMs
      for (const [from, watermark] of evictedWatermarks) {
        if (watermark < cutoff) evictedWatermarks.delete(from)
      }
    }
  }
}
