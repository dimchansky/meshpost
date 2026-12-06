// =============================================================================
// Pure-TS Zero-Dependency SHA-256 & BIP-340 Schnorr (secp256k1)
// Lazily initialized so bundlers drop 100% of this module when unused.
// =============================================================================

const encoder = new TextEncoder()

const secpP = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
const secpN = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const secpGx = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n
const secpGy = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n
const sqrtExp = (secpP + 1n) >> 2n

/** @internal */
export const hex64Pattern = /^[0-9a-f]{64}$/
/** @internal */
export const hex128Pattern = /^[0-9a-f]{128}$/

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

/** @internal */
export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0')
  return out
}

/** @internal */
export function hexToBytes(hex: string): Uint8Array {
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

/** @internal */
export function generateSessionKeypair(): {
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
