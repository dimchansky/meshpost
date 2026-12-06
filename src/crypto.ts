import { namespaceHash } from './signaling.js'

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

const base64UrlPattern = /^[A-Za-z0-9_-]+$/

export interface DerivedSignalingKeys {
  readonly aeadKey: CryptoKey
  readonly privateId: string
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

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

/**
 * Derive an AES-256-GCM signaling key and a domain-separated 128-bit hex `privateId`
 * from a shared password using a single 256-bit PBKDF2-HMAC-SHA256 pass (100,000 iterations)
 * followed by RFC 5869 HKDF-SHA256 expansion.
 */
export async function deriveSignalingKeys(
  password: string,
  baseScope: string,
  insecureMessage = 'Password encryption requires a secure context (crypto.subtle)'
): Promise<DerivedSignalingKeys> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error(insecureMessage)
  const salt = encoder.encode('meshpost/1/' + namespaceHash(baseScope))
  const pbkdf2Key = await subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits'
  ])
  const masterBits = await subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
    pbkdf2Key,
    256
  )
  const hkdfKey = await subtle.importKey('raw', masterBits, 'HKDF', false, [
    'deriveKey',
    'deriveBits'
  ])
  const emptySalt = new Uint8Array(0)
  const [aeadKey, topicBits] = await Promise.all([
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: emptySalt, info: encoder.encode('meshpost/1/aead') },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    ),
    subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: emptySalt, info: encoder.encode('meshpost/1/topic') },
      hkdfKey,
      128
    )
  ])
  return {
    aeadKey,
    privateId: bytesToHex(new Uint8Array(topicBits))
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
      plain.buffer instanceof ArrayBuffer
        ? new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength)
        : Uint8Array.from(plain)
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
  if (!plain) return null
  try {
    const parsed: unknown = JSON.parse(decoder.decode(plain))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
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

export function createReplayGuard(): ReplayGuard {
  const seenMids = new Map<string, number>()

  const recordMid = (scopedMid: string, now = Date.now()): boolean => {
    const prev = seenMids.get(scopedMid)
    if (prev !== undefined && now - prev < midTtlMs) return false
    if (seenMids.size >= maxSeenMids) {
      for (const [key, at] of seenMids) {
        if (now - at >= midTtlMs || seenMids.size >= maxSeenMids) {
          seenMids.delete(key)
          if (seenMids.size < maxSeenMids) break
        }
      }
    }
    seenMids.delete(scopedMid)
    seenMids.set(scopedMid, now)
    return true
  }

  return {
    recordMid,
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
      if (Math.abs(now - data.ts) > replayWindowMs) return 'clock-skew'
      return recordMid(from + ':' + data.mid, now) ? 'ok' : 'replay'
    },
    prune(now = Date.now()) {
      for (const [mid, at] of seenMids) {
        if (now - at >= midTtlMs) seenMids.delete(mid)
      }
    }
  }
}
