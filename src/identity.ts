import { toBase64Url } from './crypto.js'

const encoder = new TextEncoder()
const base64UrlPattern = /^[A-Za-z0-9_-]+$/
const userIdDomainPrefix = encoder.encode('meshpost/1/userid:')
const dtlsFingerprintLinePattern =
  /^a=fingerprint:(sha-256|sha-384|sha-512)\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2})+)\s*$/i

const expectedFingerprintHexLength: Record<string, number> = {
  'sha-256': 32 * 3 - 1,
  'sha-384': 48 * 3 - 1,
  'sha-512': 64 * 3 - 1
}

export interface CreateIdentityOptions {
  /**
   * Whether the private ECDSA key can be exported via `exportIdentity()`.
   * Pass `false` when using non-extractable session or process identities.
   * @default true
   */
  extractable?: boolean
}

export interface PeerIdentity {
  /**
   * Deterministic 22-character base64url identifier (`[A-Za-z0-9_-]{22}`):
   * the first 128 bits (16 bytes) of `SHA-256("meshpost/1/userid:" || rawUncompressedPublicKey65B)`.
   */
  readonly userId: string
  /**
   * Base64url-encoded 65-byte uncompressed P-256 public key (`0x04 || X(32B) || Y(32B)`, 87 chars).
   */
  readonly publicKey: string
}

export interface SerializedIdentity {
  readonly v: 1
  readonly crv: 'P-256'
  /** 32-byte canonical base64url X coordinate (43 chars). */
  readonly x: string
  /** 32-byte canonical base64url Y coordinate (43 chars). */
  readonly y: string
  /** 32-byte canonical base64url private scalar (43 chars). */
  readonly d: string
}

interface IdentityInternals {
  readonly privateKey: CryptoKey
  readonly extractable: boolean
}

const identityInternals = new WeakMap<PeerIdentity, IdentityInternals>()

/** @internal */
export function decodeCanonicalBase64Url(
  value: unknown,
  expectedChars: number,
  expectedBytes: number
): Uint8Array | null {
  if (
    typeof value !== 'string' ||
    value.length !== expectedChars ||
    !base64UrlPattern.test(value)
  ) {
    return null
  }
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const binary = atob(padded)
    if (binary.length !== expectedBytes) return null
    const out = new Uint8Array(expectedBytes)
    for (let i = 0; i < expectedBytes; i++) out[i] = binary.charCodeAt(i)
    return toBase64Url(out) === value ? out : null
  } catch {
    return null
  }
}

async function deriveUserIdFromRawPublicKey(
  subtle: SubtleCrypto,
  rawPub: Uint8Array
): Promise<string> {
  const input = new Uint8Array(userIdDomainPrefix.byteLength + rawPub.byteLength)
  input.set(userIdDomainPrefix, 0)
  input.set(rawPub, userIdDomainPrefix.byteLength)
  const digest = new Uint8Array(await subtle.digest('SHA-256', input))
  return toBase64Url(digest.subarray(0, 16))
}

function parseExtractableOption(options: unknown): boolean {
  if (options === undefined) return true
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Invalid identity options')
  }
  const { extractable } = options as CreateIdentityOptions
  if (extractable !== undefined && typeof extractable !== 'boolean') {
    throw new TypeError('Invalid extractable option')
  }
  return extractable ?? true
}

function requireSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('Peer identity requires a secure context (crypto.subtle)')
  }
  return subtle
}

/**
 * Generate a fresh WebCrypto `ECDSA P-256` peer identity with a deterministic 128-bit `userId`.
 */
export async function createIdentity(options?: CreateIdentityOptions): Promise<PeerIdentity> {
  const extractable = parseExtractableOption(options)
  const subtle = requireSubtleCrypto()
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, extractable, [
    'sign',
    'verify'
  ])
  const rawPub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey))
  const userId = await deriveUserIdFromRawPublicKey(subtle, rawPub)
  const identity: PeerIdentity = Object.freeze({
    userId,
    publicKey: toBase64Url(rawPub)
  })
  identityInternals.set(identity, { privateKey: pair.privateKey, extractable })
  return identity
}

/**
 * Serialize an extractable `PeerIdentity` to a compact, JSON-safe object suitable for `localStorage`.
 */
export async function exportIdentity(identity: PeerIdentity): Promise<SerializedIdentity> {
  const internals =
    typeof identity === 'object' && identity !== null ? identityInternals.get(identity) : undefined
  if (!internals) throw new TypeError('Expected a valid PeerIdentity')
  if (!internals.extractable) throw new Error('Identity is not extractable')
  const subtle = requireSubtleCrypto()
  const jwk = await subtle.exportKey('jwk', internals.privateKey)
  if (
    typeof jwk.x !== 'string' ||
    typeof jwk.y !== 'string' ||
    typeof jwk.d !== 'string' ||
    decodeCanonicalBase64Url(jwk.x, 43, 32) === null ||
    decodeCanonicalBase64Url(jwk.y, 43, 32) === null ||
    decodeCanonicalBase64Url(jwk.d, 43, 32) === null
  ) {
    throw new Error('Failed to export valid P-256 key material')
  }
  return Object.freeze({
    v: 1,
    crv: 'P-256',
    x: jwk.x,
    y: jwk.y,
    d: jwk.d
  })
}

/**
 * Type guard checking whether an unknown JSON value has the canonical `SerializedIdentity` shape.
 */
export function isSerializedIdentity(value: unknown): value is SerializedIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    rec.v === 1 &&
    rec.crv === 'P-256' &&
    decodeCanonicalBase64Url(rec.x, 43, 32) !== null &&
    decodeCanonicalBase64Url(rec.y, 43, 32) !== null &&
    decodeCanonicalBase64Url(rec.d, 43, 32) !== null
  )
}

/**
 * Import and cryptographically self-verify a `SerializedIdentity` (`(x, y)` verified against `d`).
 */
export async function importIdentity(
  data: unknown,
  options?: CreateIdentityOptions
): Promise<PeerIdentity> {
  const extractable = parseExtractableOption(options)
  if (!isSerializedIdentity(data)) {
    throw new TypeError('Invalid serialized identity')
  }
  const subtle = requireSubtleCrypto()
  const xBytes = decodeCanonicalBase64Url(data.x, 43, 32)
  const yBytes = decodeCanonicalBase64Url(data.y, 43, 32)
  if (!xBytes || !yBytes) {
    throw new TypeError('Invalid serialized identity')
  }
  const rawCandidate = new Uint8Array(65)
  rawCandidate[0] = 0x04
  rawCandidate.set(xBytes, 1)
  rawCandidate.set(yBytes, 33)

  try {
    const [privateKey, publicKey] = await Promise.all([
      subtle.importKey(
        'jwk',
        {
          kty: 'EC',
          crv: 'P-256',
          x: data.x,
          y: data.y,
          d: data.d,
          key_ops: ['sign'],
          ext: extractable
        },
        { name: 'ECDSA', namedCurve: 'P-256' },
        extractable,
        ['sign']
      ),
      subtle.importKey('raw', rawCandidate, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
        'verify'
      ])
    ])

    const challenge = crypto.getRandomValues(new Uint8Array(16))
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, challenge)
    const consistent = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      sig,
      challenge
    )
    if (!consistent) throw new Error('Invalid identity keypair')

    const rawPub = new Uint8Array(await subtle.exportKey('raw', publicKey))
    const userId = await deriveUserIdFromRawPublicKey(subtle, rawPub)
    const identity: PeerIdentity = Object.freeze({
      userId,
      publicKey: toBase64Url(rawPub)
    })
    identityInternals.set(identity, { privateKey, extractable })
    return identity
  } catch {
    throw new Error('Invalid identity keypair')
  }
}

/** @internal */
export function isValidPeerIdentity(value: unknown): value is PeerIdentity {
  return typeof value === 'object' && value !== null && identityInternals.has(value as PeerIdentity)
}

/**
 * Extract the single canonical DTLS certificate fingerprint from an SDP description.
 * Rejects weak hashes (`sha-1`, `md5`), malformed `a=fingerprint:` lines, and RFC 8122 §5
 * multi-fingerprint MitM injections (`unique.size !== 1`).
 * @internal
 */
export function extractUniqueDtlsFingerprint(sdp: string | undefined): string | null {
  if (typeof sdp !== 'string' || sdp.length === 0) return null
  const unique = new Set<string>()
  const lines = sdp.split(/\r?\n/)
  for (const line of lines) {
    if (!line.startsWith('a=fingerprint:')) continue
    const match = dtlsFingerprintLinePattern.exec(line)
    if (!match) return null
    const algo = match[1]!.toLowerCase()
    const hex = match[2]!.toUpperCase()
    if (hex.length !== expectedFingerprintHexLength[algo]) return null
    unique.add(`${algo} ${hex}`)
  }
  return unique.size === 1 ? [...unique][0]! : null
}

/** @internal */
export interface IdentityTranscriptParams {
  readonly appId: string
  readonly room: string
  readonly signerId: string
  readonly verifierId: string
  readonly signerFp: string
  readonly verifierFp: string
}

function buildIdentityTranscript(params: IdentityTranscriptParams): Uint8Array {
  const fields = [
    params.appId,
    params.room,
    params.signerId,
    params.verifierId,
    params.signerFp,
    params.verifierFp
  ]
  let text = 'meshpost/1/id-sig\0'
  for (const field of fields) {
    text += `${field.length}:${field}\n`
  }
  return encoder.encode(text)
}

/** @internal */
export async function signIdentityProof(
  identity: PeerIdentity,
  params: IdentityTranscriptParams
): Promise<{ pub: string; sig: string }> {
  const internals = identityInternals.get(identity)
  if (!internals) throw new TypeError('Expected a valid PeerIdentity')
  const subtle = requireSubtleCrypto()
  const transcript = buildIdentityTranscript(params)
  const sig = new Uint8Array(
    await subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      internals.privateKey,
      transcript.buffer instanceof ArrayBuffer
        ? new Uint8Array(transcript.buffer, transcript.byteOffset, transcript.byteLength)
        : Uint8Array.from(transcript)
    )
  )
  return {
    pub: identity.publicKey,
    sig: toBase64Url(sig)
  }
}

/** @internal */
export async function verifyIdentityProof(
  proof: { readonly pub?: unknown; readonly sig?: unknown },
  params: IdentityTranscriptParams
): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  const rawPub = decodeCanonicalBase64Url(proof.pub, 87, 65)
  if (!rawPub || rawPub[0] !== 0x04) return null
  const rawSig = decodeCanonicalBase64Url(proof.sig, 86, 64)
  if (!rawSig) return null
  try {
    const publicKey = await subtle.importKey(
      'raw',
      Uint8Array.from(rawPub),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    const transcript = buildIdentityTranscript(params)
    const ok = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      Uint8Array.from(rawSig),
      Uint8Array.from(transcript)
    )
    if (!ok) return null
    return await deriveUserIdFromRawPublicKey(subtle, rawPub)
  } catch {
    return null
  }
}

/** @internal */
export async function sha256Base64Url(input: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  try {
    const digest = await subtle.digest('SHA-256', encoder.encode(input))
    return toBase64Url(new Uint8Array(digest))
  } catch {
    return null
  }
}
