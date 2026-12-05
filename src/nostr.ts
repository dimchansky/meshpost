import {
  createReplayGuard,
  deriveSignalingKeys,
  errorCooldownMs,
  fromBase64Url,
  maxMidLength,
  openPayload,
  sealPayload,
  toBase64Url
} from './crypto.js'
import {
  isSignal,
  isUuid,
  namespaceHash,
  type Discovery,
  type Signal,
  type Signaling,
  type WebSocketConstructor
} from './signaling.js'

/** Built-in public port-443 Nostr WebSocket relays used by default. */
export const defaultNostrRelays: readonly string[] = Object.freeze([
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net'
])

export interface NostrSignalingOptions {
  /** Nostr relay URLs (`wss://` or `ws://`) to connect to in parallel for redundancy. @default defaultNostrRelays */
  urls?: readonly string[]
  /** Application namespace mixed into the hashed room tag. */
  appId?: string
  /** Optional shared password to encrypt signaling payloads with AES-256-GCM (requires secure context). */
  password?: string
  /**
   * Derive the Nostr room tag cryptographically from `password` so room activity is hidden from outsiders
   * (disables `'decrypt-failed'` detection when a peer enters the wrong password).
   * @default false
   */
  privateTopic?: boolean
  /** Maximum time in milliseconds to wait for WebSocket open -> REQ -> EOSE per relay. @default 10000 */
  handshakeTimeoutMs?: number
  /** Optional custom `WebSocket` constructor for headless runtimes or custom transports. */
  WebSocket?: WebSocketConstructor
}

const wsOpen = 1
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const ephemeralKind = 25050
const maxFrameChars = 128 * 1024
const maxContentChars = 96 * 1024
const maxSeenPeers = 256
const maxSeenEventIds = 2048
const maxDecryptQueueDepth = 64
const maxSchnorrVerifiesPerSec = 64
const maxCreatedAtSkewSec = 120
const defaultHandshakeTimeoutMs = 10_000
const keepaliveIntervalMs = 25_000
const appIdPattern = /^[a-zA-Z0-9._-]{1,64}$/
const hex64Pattern = /^[0-9a-f]{64}$/
const hex128Pattern = /^[0-9a-f]{128}$/

// =============================================================================
// Pure-TS Zero-Dependency SHA-256 & BIP-340 Schnorr (secp256k1)
// Lazily initialized so bundlers drop 100% of this module when unused.
// =============================================================================

const secpP = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
const secpN = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const secpGx = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n
const secpGy = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n
const sqrtExp = (secpP + 1n) >> 2n

let cachedSha256K: Uint32Array | undefined
let cachedTagHashes:
  | { readonly aux: Uint8Array; readonly nonce: Uint8Array; readonly challenge: Uint8Array }
  | undefined

function getSha256K(): Uint32Array {
  cachedSha256K ??= new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ])
  return cachedSha256K
}

/** @internal */
export function sha256(data: Uint8Array): Uint8Array {
  const K = getSha256K()
  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const len = data.byteLength
  const paddedLen = (len + 9 + 63) & ~63
  const padded = new Uint8Array(paddedLen)
  padded.set(data)
  padded[len] = 0x80
  const dv = new DataView(padded.buffer)
  dv.setUint32(paddedLen - 8, Math.floor(len / 0x20000000) >>> 0, false)
  dv.setUint32(paddedLen - 4, (len << 3) >>> 0, false)

  const w = new Uint32Array(64)
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!
      const w2 = w[i - 2]!
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  const out = new Uint8Array(32)
  const outDv = new DataView(out.buffer)
  outDv.setUint32(0, h0, false)
  outDv.setUint32(4, h1, false)
  outDv.setUint32(8, h2, false)
  outDv.setUint32(12, h3, false)
  outDv.setUint32(16, h4, false)
  outDv.setUint32(20, h5, false)
  outDv.setUint32(24, h6, false)
  outDv.setUint32(28, h7, false)
  return out
}

function getTagHashes() {
  if (!cachedTagHashes) {
    cachedTagHashes = {
      aux: sha256(encoder.encode('BIP0340/aux')),
      nonce: sha256(encoder.encode('BIP0340/nonce')),
      challenge: sha256(encoder.encode('BIP0340/challenge'))
    }
  }
  return cachedTagHashes
}

function taggedHash(tagHash: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  let total = 64
  for (const p of parts) total += p.byteLength
  const buf = new Uint8Array(total)
  buf.set(tagHash, 0)
  buf.set(tagHash, 32)
  let off = 64
  for (const p of parts) {
    buf.set(p, off)
    off += p.byteLength
  }
  return sha256(buf)
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0')
  return out
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length >>> 1)
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let res = 0n
  for (let i = 0; i < bytes.length; i++) res = (res << 8n) | BigInt(bytes[i]!)
  return res
}

function bigIntTo32Bytes(num: bigint): Uint8Array {
  const out = new Uint8Array(32)
  let n = num
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn)
    n >>= 8n
  }
  return out
}

function modP(a: bigint): bigint {
  const r = a % secpP
  return r >= 0n ? r : r + secpP
}

function modN(a: bigint): bigint {
  const r = a % secpN
  return r >= 0n ? r : r + secpN
}

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let res = 1n
  let b = ((base % m) + m) % m
  let e = exp
  while (e > 0n) {
    if ((e & 1n) === 1n) res = (res * b) % m
    b = (b * b) % m
    e >>= 1n
  }
  return res
}

function modInvP(a: bigint): bigint {
  let t = 0n
  let newT = 1n
  let r = secpP
  let newR = modP(a)
  while (newR !== 0n) {
    const q = r / newR
    const tmpT = t - q * newT
    t = newT
    newT = tmpT
    const tmpR = r - q * newR
    r = newR
    newR = tmpR
  }
  return t < 0n ? t + secpP : t
}

interface JacPoint {
  readonly x: bigint
  readonly y: bigint
  readonly z: bigint
}

const jacInfinity: JacPoint = { x: 0n, y: 1n, z: 0n }
const jacG: JacPoint = { x: secpGx, y: secpGy, z: 1n }

function pointDouble(p: JacPoint): JacPoint {
  if (p.z === 0n || p.y === 0n) return jacInfinity
  const y2 = modP(p.y * p.y)
  const s = modP(4n * p.x * y2)
  const m = modP(3n * modP(p.x * p.x))
  const x3 = modP(m * m - 2n * s)
  const y3 = modP(m * (s - x3) - 8n * modP(y2 * y2))
  const z3 = modP(2n * modP(p.y * p.z))
  return { x: x3, y: y3, z: z3 }
}

function pointAdd(p: JacPoint, q: JacPoint): JacPoint {
  if (p.z === 0n) return q
  if (q.z === 0n) return p
  const z1z1 = modP(p.z * p.z)
  const z2z2 = modP(q.z * q.z)
  const u1 = modP(p.x * z2z2)
  const u2 = modP(q.x * z1z1)
  const s1 = modP(p.y * modP(q.z * z2z2))
  const s2 = modP(q.y * modP(p.z * z1z1))
  if (u1 === u2) {
    return s1 !== s2 ? jacInfinity : pointDouble(p)
  }
  const h = modP(u2 - u1)
  const r = modP(s2 - s1)
  const h2 = modP(h * h)
  const h3 = modP(h * h2)
  const u1h2 = modP(u1 * h2)
  const x3 = modP(r * r - h3 - 2n * u1h2)
  const y3 = modP(r * (u1h2 - x3) - modP(s1 * h3))
  const z3 = modP(h * modP(p.z * q.z))
  return { x: x3, y: y3, z: z3 }
}

function pointMul(base: JacPoint, scalar: bigint): JacPoint {
  let res = jacInfinity
  let addend = base
  let k = scalar
  while (k > 0n) {
    if ((k & 1n) === 1n) res = pointAdd(res, addend)
    addend = pointDouble(addend)
    k >>= 1n
  }
  return res
}

function toAffine(p: JacPoint): { readonly x: bigint; readonly y: bigint } | null {
  if (p.z === 0n) return null
  const invZ = modInvP(p.z)
  const invZ2 = modP(invZ * invZ)
  const invZ3 = modP(invZ2 * invZ)
  return { x: modP(p.x * invZ2), y: modP(p.y * invZ3) }
}

/** @internal */
export function schnorrPublicKey(secretKey32: Uint8Array): Uint8Array {
  if (secretKey32.byteLength !== 32) throw new RangeError('Expected 32-byte secret key')
  const d0 = bytesToBigInt(secretKey32)
  if (d0 <= 0n || d0 >= secpN) throw new RangeError('Secret key out of range')
  const p = toAffine(pointMul(jacG, d0))
  if (!p) throw new Error('Invalid point')
  return bigIntTo32Bytes(p.x)
}

/** @internal */
export function schnorrSign(
  msg32: Uint8Array,
  secretKey32: Uint8Array,
  auxRand32: Uint8Array = crypto.getRandomValues(new Uint8Array(32))
): Uint8Array {
  if (msg32.byteLength !== 32 || secretKey32.byteLength !== 32 || auxRand32.byteLength !== 32) {
    throw new RangeError('Expected 32-byte inputs for BIP-340 schnorrSign')
  }
  const d0 = bytesToBigInt(secretKey32)
  if (d0 <= 0n || d0 >= secpN) throw new RangeError('Secret key out of range')
  const p = toAffine(pointMul(jacG, d0))
  if (!p) throw new Error('Invalid public point')
  const d = (p.y & 1n) === 0n ? d0 : secpN - d0
  const pkBytes = bigIntTo32Bytes(p.x)
  const dBytes = bigIntTo32Bytes(d)
  const tags = getTagHashes()

  let aux = auxRand32
  for (let attempt = 0; attempt < 8; attempt++) {
    const tHash = taggedHash(tags.aux, aux)
    const t = new Uint8Array(32)
    for (let i = 0; i < 32; i++) t[i] = dBytes[i]! ^ tHash[i]!
    const rand = taggedHash(tags.nonce, t, pkBytes, msg32)
    const k0 = bytesToBigInt(rand) % secpN
    if (k0 === 0n) {
      aux = crypto.getRandomValues(new Uint8Array(32))
      continue
    }
    const rPoint = toAffine(pointMul(jacG, k0))
    if (!rPoint) {
      aux = crypto.getRandomValues(new Uint8Array(32))
      continue
    }
    const k = (rPoint.y & 1n) === 0n ? k0 : secpN - k0
    const rBytes = bigIntTo32Bytes(rPoint.x)
    const e = bytesToBigInt(taggedHash(tags.challenge, rBytes, pkBytes, msg32)) % secpN
    const s = modN(k + modN(e * d))
    const sig = new Uint8Array(64)
    sig.set(rBytes, 0)
    sig.set(bigIntTo32Bytes(s), 32)
    return sig
  }
  throw new Error('Failed to derive non-zero BIP-340 nonce')
}

/** @internal */
export function verifySchnorr(sig64: Uint8Array, msg32: Uint8Array, pubkey32: Uint8Array): boolean {
  if (sig64.byteLength !== 64 || msg32.byteLength !== 32 || pubkey32.byteLength !== 32) {
    return false
  }
  const px = bytesToBigInt(pubkey32)
  if (px >= secpP) return false
  const r = bytesToBigInt(sig64.subarray(0, 32))
  if (r >= secpP) return false
  const s = bytesToBigInt(sig64.subarray(32, 64))
  if (s >= secpN) return false

  const c = modP(modP(px * modP(px * px)) + 7n)
  let py = modPow(c, sqrtExp, secpP)
  if (modP(py * py) !== c) return false
  if ((py & 1n) === 1n) py = secpP - py

  const tags = getTagHashes()
  const e =
    bytesToBigInt(taggedHash(tags.challenge, sig64.subarray(0, 32), pubkey32, msg32)) % secpN
  const sG = pointMul(jacG, s)
  const negE = e === 0n ? 0n : secpN - e
  const negEP = pointMul({ x: px, y: py, z: 1n }, negE)
  const rPoint = toAffine(pointAdd(sG, negEP))
  if (!rPoint || (rPoint.y & 1n) === 1n) return false
  return rPoint.x === r
}

function generateSessionKeypair(): {
  readonly secretKey: Uint8Array
  readonly pubkeyHex: string
} {
  for (;;) {
    const sk = crypto.getRandomValues(new Uint8Array(32))
    const d0 = bytesToBigInt(sk)
    if (d0 > 0n && d0 < secpN) {
      return { secretKey: sk, pubkeyHex: bytesToHex(schnorrPublicKey(sk)) }
    }
  }
}

interface NostrEvent {
  readonly id: string
  readonly pubkey: string
  readonly created_at: number
  readonly kind: number
  readonly tags: ReadonlyArray<readonly string[]>
  readonly content: string
  readonly sig: string
}

/** @internal */
export function createSignedNostrEvent(
  secretKey: Uint8Array,
  pubkeyHex: string,
  kind: number,
  tags: ReadonlyArray<readonly string[]>,
  content: string,
  createdAt = Math.floor(Date.now() / 1000)
): NostrEvent {
  const commitment = JSON.stringify([0, pubkeyHex, createdAt, kind, tags, content])
  const idBytes = sha256(encoder.encode(commitment))
  const sigBytes = schnorrSign(idBytes, secretKey)
  return {
    id: bytesToHex(idBytes),
    pubkey: pubkeyHex,
    created_at: createdAt,
    kind,
    tags,
    content,
    sig: bytesToHex(sigBytes)
  }
}

interface NostrPayload {
  type: 'hello' | 'heartbeat' | 'present' | 'bye' | 'signal'
  from: string
  to?: string
  mid?: string
  ts?: number
  signal?: Signal
}

function normalizeWsUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new TypeError('Invalid Nostr relay URL')
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new TypeError('Nostr relay URL must use ws: or wss:')
  }
  return parsed.toString()
}

function extractMatchingTags(rawTags: unknown): string | null {
  if (!Array.isArray(rawTags) || rawTags.length === 0 || rawTags.length > 8) return null
  let foundTag: string | null = null
  for (const item of rawTags) {
    if (!Array.isArray(item) || item.length === 0 || item.length > 4) return null
    for (const elem of item) {
      if (typeof elem !== 'string' || elem.length > 256) return null
    }
    if (item[0] === 't' && typeof item[1] === 'string' && foundTag === null) {
      foundTag = item[1]
    }
  }
  return foundTag
}

/**
 * Zero-backend port-443 signaling over public (or custom) NIP-01 Nostr relays.
 * Uses ephemeral events (`kind: 25050` — never persisted to disk by relays), pure-TS BIP-340 Schnorr
 * signatures, multi-relay redundancy, and `AES-256-GCM` E2E encryption when `password` is provided.
 */
export function nostrSignaling(options: NostrSignalingOptions = {}): Signaling {
  const rawUrls = [...(options.urls ?? defaultNostrRelays)]
  if (rawUrls.length === 0) throw new RangeError('At least one Nostr relay URL is required')
  const urls = rawUrls.map(normalizeWsUrl)
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? defaultHandshakeTimeoutMs
  if (
    !Number.isSafeInteger(handshakeTimeoutMs) ||
    handshakeTimeoutMs <= 0 ||
    handshakeTimeoutMs > 2_147_483_647
  ) {
    throw new RangeError('Invalid Nostr handshake timeout')
  }
  if (
    options.appId !== undefined &&
    (typeof options.appId !== 'string' || !appIdPattern.test(options.appId))
  ) {
    throw new TypeError('Invalid appId')
  }
  if (
    options.password !== undefined &&
    (typeof options.password !== 'string' || options.password.length === 0)
  ) {
    throw new TypeError('Invalid password')
  }
  if (options.privateTopic !== undefined && typeof options.privateTopic !== 'boolean') {
    throw new TypeError('Invalid privateTopic option')
  }
  if (options.WebSocket !== undefined && typeof options.WebSocket !== 'function') {
    throw new TypeError('Invalid WebSocket constructor')
  }

  return (discovery: Discovery) => {
    const WsCtor: WebSocketConstructor | undefined = options.WebSocket ?? globalThis.WebSocket
    if (typeof WsCtor !== 'function') {
      throw new Error('WebSocket is not available in this runtime; pass options.WebSocket')
    }
    const appId = options.appId ?? discovery.appId
    const password = options.password ?? discovery.password
    const privateTopic = options.privateTopic ?? false
    if (privateTopic && password === undefined) {
      throw new TypeError('privateTopic requires a room password')
    }
    if (password !== undefined) {
      if (typeof password !== 'string' || password.length === 0) {
        throw new TypeError('Invalid password')
      }
      if (!globalThis.crypto?.subtle) {
        throw new Error('Password encryption requires a secure context (crypto.subtle)')
      }
    }

    const { secretKey, pubkeyHex } = generateSessionKeypair()
    const baseScope = appId + ':' + discovery.room
    let roomTag = privateTopic ? '' : 'mp1_' + namespaceHash(baseScope)
    let inboxTag = privateTopic ? '' : roomTag + ':' + discovery.self
    const initialHelloMid = discovery.self.slice(0, 8) + ':h0'

    const seen = new Map<string, number>()
    const seenEventIds = new Map<string, number>()
    const inFlightEventIds = new Set<string>()
    const replayGuard = createReplayGuard()
    const readySockets = new Set<WebSocket>()
    const allSockets = new Set<WebSocket>()
    const subIdsBySocket = new Map<WebSocket, string>()
    const reconnectTimers = new Set<ReturnType<typeof setTimeout>>()

    let closed = false
    let reportedOnline = false
    let reportedOffline = false
    let initialPending = urls.length
    let msgSeq = 0
    let pendingDecryptCount = 0
    let verifyWindowStart = 0
    let verifyCount = 0
    let lastDecryptErrorAt = -Infinity
    let lastClockSkewErrorAt = -Infinity
    let resolvedKey: CryptoKey | undefined
    const keysPromise =
      password !== undefined ? deriveSignalingKeys(password, baseScope) : undefined

    const recordEventId = (eventId: string, now = Date.now()) => {
      if (seenEventIds.size >= maxSeenEventIds) {
        const oldest = seenEventIds.keys().next().value
        if (oldest !== undefined) seenEventIds.delete(oldest)
      }
      seenEventIds.delete(eventId)
      seenEventIds.set(eventId, now)
    }

    const emitDecryptFailed = () => {
      const now = Date.now()
      if (now - lastDecryptErrorAt >= errorCooldownMs) {
        lastDecryptErrorAt = now
        discovery.error?.('decrypt-failed', 'Failed to decrypt Nostr signaling message')
      }
    }

    const emitClockSkew = () => {
      const now = Date.now()
      if (now - lastClockSkewErrorAt >= errorCooldownMs) {
        lastClockSkewErrorAt = now
        discovery.error?.(
          'clock-skew',
          'Nostr signaling message rejected due to system clock skew (>60s)'
        )
      }
    }

    const roster = () => discovery.roster([...seen.keys()])
    const touch = (id: string) => {
      const known = seen.has(id)
      if (!known && seen.size >= maxSeenPeers) {
        const oldest = seen.keys().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      seen.delete(id)
      seen.set(id, Date.now())
      if (!known) roster()
      return known
    }

    const updateStatus = () => {
      if (closed) return
      const online = readySockets.size > 0
      if (online && !reportedOnline) {
        reportedOnline = true
        reportedOffline = false
        discovery.status('online')
      } else if (!online && (reportedOnline || (initialPending === 0 && !reportedOffline))) {
        reportedOnline = false
        reportedOffline = true
        const reason = 'All Nostr relays disconnected'
        discovery.status('offline', reason)
        discovery.error?.('signaling-error', reason)
      }
    }

    const publishEvent = async (
      body: Omit<NostrPayload, 'from' | 'mid' | 'ts'>,
      targetSockets?: Iterable<WebSocket>,
      fixedMid?: string
    ) => {
      if (closed || !roomTag) return
      const targetTag = body.to ? roomTag + ':' + body.to : roomTag
      const mid = fixedMid ?? discovery.self.slice(0, 8) + ':' + ++msgSeq
      const plainJson = JSON.stringify({ ...body, from: discovery.self, mid, ts: Date.now() })
      let content: string
      try {
        const key = resolvedKey ?? (keysPromise ? (await keysPromise).aeadKey : undefined)
        if (key) {
          const boxed = await sealPayload(
            key,
            encoder.encode(plainJson),
            'meshpost/1/nostr:' + targetTag
          )
          content = toBase64Url(boxed)
        } else {
          content = plainJson
        }
      } catch {
        return
      }
      if (closed) return
      const event = createSignedNostrEvent(
        secretKey,
        pubkeyHex,
        ephemeralKind,
        [['t', targetTag]],
        content
      )
      const frame = JSON.stringify(['EVENT', event])
      for (const ws of targetSockets ?? readySockets) {
        if (ws.readyState === wsOpen) {
          try {
            ws.send(frame)
          } catch {
            // Socket closing; reconnect loop handles recovery.
          }
        }
      }
    }

    const dispatchVerifiedData = (data: Partial<NostrPayload>) => {
      switch (data.type) {
        case 'hello':
          touch(data.from!)
          void publishEvent({ type: 'present', to: data.from! })
          break
        case 'heartbeat':
          if (!touch(data.from!)) void publishEvent({ type: 'present', to: data.from! })
          break
        case 'present':
          touch(data.from!)
          break
        case 'bye':
          if (seen.delete(data.from!)) roster()
          break
        case 'signal':
          if (isSignal(data.signal)) {
            touch(data.from!)
            discovery.receive(data.from!, data.signal)
          }
          break
      }
    }

    const handleIncomingEvent = (rawEv: unknown) => {
      if (closed || !roomTag || !rawEv || typeof rawEv !== 'object') return
      const ev = rawEv as Record<string, unknown>
      if (
        ev.kind !== ephemeralKind ||
        typeof ev.id !== 'string' ||
        !hex64Pattern.test(ev.id) ||
        typeof ev.pubkey !== 'string' ||
        !hex64Pattern.test(ev.pubkey) ||
        ev.pubkey === pubkeyHex ||
        typeof ev.sig !== 'string' ||
        !hex128Pattern.test(ev.sig) ||
        typeof ev.created_at !== 'number' ||
        !Number.isSafeInteger(ev.created_at) ||
        Math.abs(Math.floor(Date.now() / 1000) - ev.created_at) > maxCreatedAtSkewSec ||
        typeof ev.content !== 'string' ||
        ev.content.length === 0 ||
        ev.content.length > maxContentChars
      ) {
        return
      }

      const tTag = extractMatchingTags(ev.tags)
      if (tTag !== roomTag && tTag !== inboxTag) return
      if (seenEventIds.has(ev.id) || inFlightEventIds.has(ev.id)) return

      const commitment = JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])
      const idBytes = sha256(encoder.encode(commitment))
      if (bytesToHex(idBytes) !== ev.id) return

      const eventId = ev.id
      const sigHex = ev.sig
      const peerPubkeyHex = ev.pubkey
      const content = ev.content

      if (keysPromise) {
        const boxed = fromBase64Url(content)
        if (!boxed) {
          emitDecryptFailed()
          return
        }
        if (pendingDecryptCount >= maxDecryptQueueDepth) return
        pendingDecryptCount++
        inFlightEventIds.add(eventId)
        void (async () => {
          try {
            const key = resolvedKey ?? (await keysPromise).aeadKey
            if (closed || seenEventIds.has(eventId)) return
            const plain = await openPayload(key, boxed, 'meshpost/1/nostr:' + tTag)
            if (closed) return
            if (!plain) {
              emitDecryptFailed()
              return
            }
            if (!verifySchnorr(hexToBytes(sigHex), idBytes, hexToBytes(peerPubkeyHex))) return
            recordEventId(eventId)

            let data: Partial<NostrPayload> | null = null
            try {
              data = JSON.parse(decoder.decode(plain)) as Partial<NostrPayload> | null
            } catch {
              return
            }
            if (!data || !isUuid(data.from) || data.from === discovery.self) return
            if (data.to !== undefined && data.to !== discovery.self) return
            const check = replayGuard.checkAuthenticated(data.from, data)
            if (check === 'clock-skew') {
              emitClockSkew()
              return
            }
            if (check !== 'ok') return
            dispatchVerifiedData(data)
          } catch {
            // Ignore unexpected errors.
          } finally {
            inFlightEventIds.delete(eventId)
            pendingDecryptCount--
          }
        })()
        return
      }

      const now = Date.now()
      if (now - verifyWindowStart >= 1_000) {
        verifyWindowStart = now
        verifyCount = 0
      }
      if (verifyCount >= maxSchnorrVerifiesPerSec) return
      verifyCount++
      if (!verifySchnorr(hexToBytes(sigHex), idBytes, hexToBytes(peerPubkeyHex))) return
      recordEventId(eventId, now)

      let data: Partial<NostrPayload> | null = null
      try {
        data = JSON.parse(content) as Partial<NostrPayload> | null
      } catch {
        return
      }
      if (!data || !isUuid(data.from) || data.from === discovery.self) return
      if (data.to !== undefined && data.to !== discovery.self) return
      if (
        data.mid !== undefined &&
        (typeof data.mid !== 'string' || data.mid.length === 0 || data.mid.length > maxMidLength)
      ) {
        return
      }
      if (typeof data.mid === 'string' && !replayGuard.recordMid(data.from + ':' + data.mid, now)) {
        return
      }
      dispatchVerifiedData(data)
    }

    const connectRelay = (url: string, attempt = 0, isInitial = true) => {
      if (closed || !roomTag) return
      let settledInitial = !isInitial
      const settleInitial = () => {
        if (!settledInitial) {
          settledInitial = true
          initialPending = Math.max(0, initialPending - 1)
        }
      }

      let ws: WebSocket
      try {
        ws = new WsCtor(url)
      } catch {
        settleInitial()
        updateStatus()
        return
      }

      allSockets.add(ws)
      const subId =
        'mp-' + discovery.self.slice(0, 8) + '-' + Math.random().toString(36).slice(2, 6)
      subIdsBySocket.set(ws, subId)
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined
      let keepaliveTimer: ReturnType<typeof setInterval> | undefined
      let subscribed = false
      let awaitingKeepalive = false
      let lastFrameAt = Date.now()

      const abortSocket = () => {
        try {
          ws.close()
        } catch {
          // Ignore close errors.
        }
      }

      const sendJson = (payload: unknown): boolean => {
        if (ws.readyState !== wsOpen) return false
        try {
          ws.send(JSON.stringify(payload))
          return true
        } catch {
          abortSocket()
          return false
        }
      }

      handshakeTimer = setTimeout(() => {
        if (!subscribed) abortSocket()
      }, handshakeTimeoutMs)

      const cleanup = () => {
        if (handshakeTimer) clearTimeout(handshakeTimer)
        if (keepaliveTimer) clearInterval(keepaliveTimer)
        allSockets.delete(ws)
        subIdsBySocket.delete(ws)
        const wasReady = readySockets.delete(ws)
        settleInitial()
        if (wasReady || initialPending === 0) updateStatus()
        if (!closed) {
          const base = Math.min(15_000, 1_000 * 2 ** Math.min(attempt, 4))
          const delay = Math.round(base * (0.75 + Math.random() * 0.5))
          const timer = setTimeout(() => {
            reconnectTimers.delete(timer)
            connectRelay(url, attempt + 1, false)
          }, delay)
          reconnectTimers.add(timer)
        }
      }

      ws.onopen = () => {
        if (closed) {
          abortSocket()
          return
        }
        lastFrameAt = Date.now()
        sendJson([
          'REQ',
          subId,
          {
            kinds: [ephemeralKind],
            '#t': [roomTag, inboxTag],
            since: Math.floor(Date.now() / 1000) - 60
          }
        ])
      }

      ws.onmessage = ({ data }) => {
        if (closed || typeof data !== 'string' || data.length > maxFrameChars) return
        lastFrameAt = Date.now()
        awaitingKeepalive = false
        let msg: unknown
        try {
          msg = JSON.parse(data)
        } catch {
          return
        }
        if (!Array.isArray(msg) || typeof msg[0] !== 'string') return

        const kind = msg[0]
        if (kind === 'EOSE' && msg[1] === subId) {
          if (!subscribed) {
            subscribed = true
            if (handshakeTimer) clearTimeout(handshakeTimer)
            handshakeTimer = undefined
            attempt = 0
            settleInitial()
            readySockets.add(ws)
            updateStatus()
            void publishEvent({ type: 'hello' }, [ws], isInitial ? initialHelloMid : undefined)
            keepaliveTimer = setInterval(() => {
              if (ws.readyState !== wsOpen) return
              if (awaitingKeepalive) {
                abortSocket()
                return
              }
              if (Date.now() - lastFrameAt >= keepaliveIntervalMs) {
                awaitingKeepalive = true
                sendJson([
                  'REQ',
                  subId,
                  {
                    kinds: [ephemeralKind],
                    '#t': [roomTag, inboxTag],
                    since: Math.floor(Date.now() / 1000)
                  }
                ])
              }
            }, keepaliveIntervalMs)
          }
        } else if (kind === 'EVENT' && msg[1] === subId) {
          if (subscribed) handleIncomingEvent(msg[2])
        } else if (kind === 'CLOSED' && msg[1] === subId) {
          abortSocket()
        }
      }

      ws.onerror = abortSocket
      ws.onclose = cleanup
    }

    const leaseTimer = setInterval(() => {
      if (closed) return
      const now = Date.now()
      let changed = false
      for (const [id, last] of seen) {
        if (now - last > 30_000) {
          seen.delete(id)
          changed = true
        }
      }
      if (changed) roster()
      for (const [evId, at] of seenEventIds) {
        if (now - at >= 120_000) seenEventIds.delete(evId)
      }
      replayGuard.prune(now)
      if (readySockets.size > 0) void publishEvent({ type: 'heartbeat' })
    }, 5_000)

    if (keysPromise && privateTopic) {
      void keysPromise
        .then((keys) => {
          if (closed) return
          roomTag = 'mp1_p_' + keys.privateId
          inboxTag = roomTag + ':' + discovery.self
          resolvedKey = keys.aeadKey
          for (const url of urls) connectRelay(url)
        })
        .catch(() => {
          if (closed) return
          initialPending = 0
          updateStatus()
        })
    } else {
      if (keysPromise) {
        void keysPromise
          .then((keys) => {
            resolvedKey = keys.aeadKey
          })
          .catch(() => {
            if (closed) return
            initialPending = 0
            for (const ws of [...allSockets]) {
              try {
                ws.close()
              } catch {
                // Ignore close errors.
              }
            }
            updateStatus()
          })
      }
      queueMicrotask(() => {
        if (closed) return
        for (const url of urls) connectRelay(url)
      })
    }

    return {
      trickle: true,
      send(to, signal) {
        if (closed || readySockets.size === 0) return false
        void publishEvent({ type: 'signal', to, signal })
        return true
      },
      close() {
        if (closed) return
        closed = true
        clearInterval(leaseTimer)
        for (const timer of reconnectTimers) clearTimeout(timer)
        reconnectTimers.clear()
        const socketsToClose = [...allSockets]
        const readyToNotify = [...readySockets]
        const subMapSnapshot = new Map(subIdsBySocket)
        allSockets.clear()
        readySockets.clear()
        subIdsBySocket.clear()

        const shutdownSocket = (ws: WebSocket, byeFrame?: string) => {
          try {
            if (ws.readyState === wsOpen) {
              if (byeFrame) ws.send(byeFrame)
              const subId = subMapSnapshot.get(ws)
              if (subId) ws.send(JSON.stringify(['CLOSE', subId]))
            }
            ws.close()
          } catch {
            // Ignore shutdown errors.
          }
        }

        const byePlainJson = JSON.stringify({
          type: 'bye',
          from: discovery.self,
          mid: discovery.self.slice(0, 8) + ':' + ++msgSeq,
          ts: Date.now()
        })

        if (!keysPromise && roomTag) {
          const byeEv = createSignedNostrEvent(
            secretKey,
            pubkeyHex,
            ephemeralKind,
            [['t', roomTag]],
            byePlainJson
          )
          const byeFrame = JSON.stringify(['EVENT', byeEv])
          for (const ws of socketsToClose) {
            shutdownSocket(ws, readyToNotify.includes(ws) ? byeFrame : undefined)
          }
        } else if (resolvedKey && roomTag && readyToNotify.length > 0) {
          const nonReady = socketsToClose.filter((ws) => !readyToNotify.includes(ws))
          for (const ws of nonReady) shutdownSocket(ws)
          const fallbackTimer = setTimeout(() => {
            for (const ws of readyToNotify) shutdownSocket(ws)
          }, 250)
          void sealPayload(resolvedKey, encoder.encode(byePlainJson), 'meshpost/1/nostr:' + roomTag)
            .then((boxed) => {
              clearTimeout(fallbackTimer)
              const byeEv = createSignedNostrEvent(
                secretKey,
                pubkeyHex,
                ephemeralKind,
                [['t', roomTag]],
                toBase64Url(boxed)
              )
              const byeFrame = JSON.stringify(['EVENT', byeEv])
              for (const ws of readyToNotify) shutdownSocket(ws, byeFrame)
            })
            .catch(() => {
              clearTimeout(fallbackTimer)
              for (const ws of readyToNotify) shutdownSocket(ws)
            })
        } else {
          for (const ws of socketsToClose) shutdownSocket(ws)
        }
      }
    }
  }
}
