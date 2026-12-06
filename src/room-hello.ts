import {
  decodeCanonicalBase64Url,
  extractUniqueDtlsFingerprint,
  sha256Base64Url,
  signIdentityProof,
  verifyIdentityProof,
  type PeerIdentity
} from './identity.js'
import { parseIncomingStreamTags } from './room-media.js'
import { isUuid } from './signaling.js'

/** @internal */
export const helloPrefix = 'meshpost/1/hello:'
const maxHelloBytes = 4096

/** @internal */
export interface ParsedHello {
  readonly rc: string | null
  readonly reclaimCandidate: { readonly id: string; readonly secret: string } | null
  readonly initialStreamTags: Array<[string, string]> | null
  readonly idProof: { readonly pub: unknown; readonly sig: unknown } | null
}

/** @internal */
export async function buildHelloFrame(params: {
  readonly localReclaimCommitPromise: Promise<string | null>
  readonly initialTags: Record<string, string> | undefined
  readonly pendingReclaim: { readonly id: string; readonly secret: string } | null
  readonly identity: PeerIdentity | undefined
  readonly appId: string
  readonly roomName: string
  readonly self: string
  readonly peerId: string
  readonly pc: RTCPeerConnection
}): Promise<string> {
  const {
    localReclaimCommitPromise,
    initialTags,
    pendingReclaim,
    identity,
    appId,
    roomName,
    self,
    peerId,
    pc
  } = params
  const rc = await localReclaimCommitPromise
  const payload: Record<string, unknown> = { v: 1 }
  if (rc) payload.rc = rc
  if (initialTags) payload.st = initialTags
  if (pendingReclaim) {
    payload.reclaim = { id: pendingReclaim.id, secret: pendingReclaim.secret }
  }
  if (identity) {
    const localSdp = pc.currentLocalDescription?.sdp ?? pc.localDescription?.sdp
    const remoteSdp = pc.currentRemoteDescription?.sdp ?? pc.remoteDescription?.sdp
    const localFp = extractUniqueDtlsFingerprint(localSdp)
    const remoteFp = extractUniqueDtlsFingerprint(remoteSdp)
    if (!localFp || !remoteFp) {
      throw new Error('Missing unique DTLS fingerprint for identity binding')
    }
    payload.id = await signIdentityProof(identity, {
      appId,
      room: roomName,
      signerId: self,
      verifierId: peerId,
      signerFp: localFp,
      verifierFp: remoteFp
    })
  }
  return helloPrefix + JSON.stringify(payload)
}

/** @internal */
export function parseHelloFrame(
  data: string,
  self: string,
  peerId: string
):
  | { readonly ok: true; readonly parsed: ParsedHello }
  | { readonly ok: false; readonly error: string } {
  if (data.length > maxHelloBytes) {
    return { ok: false, error: 'Peer handshake frame exceeded size limit' }
  }
  let parsed: Record<string, unknown> | null = null
  try {
    const raw: unknown = JSON.parse(data.slice(helloPrefix.length))
    parsed =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null
  } catch {
    parsed = null
  }
  if (!parsed || parsed.v !== 1) {
    return { ok: false, error: 'Invalid peer handshake frame' }
  }

  let rc: string | null = null
  if (parsed.rc !== undefined) {
    if (decodeCanonicalBase64Url(parsed.rc, 43, 32) === null) {
      return { ok: false, error: 'Invalid peer handshake commitment' }
    }
    rc = parsed.rc as string
  }

  let reclaimCandidate: { id: string; secret: string } | null = null
  if (parsed.reclaim !== undefined) {
    const rec =
      parsed.reclaim && typeof parsed.reclaim === 'object' && !Array.isArray(parsed.reclaim)
        ? (parsed.reclaim as Record<string, unknown>)
        : null
    if (
      !rec ||
      typeof rec.id !== 'string' ||
      !isUuid(rec.id) ||
      rec.id === self ||
      rec.id === peerId ||
      decodeCanonicalBase64Url(rec.secret, 22, 16) === null
    ) {
      return { ok: false, error: 'Invalid peer session reclaim proof' }
    }
    reclaimCandidate = { id: rec.id, secret: rec.secret as string }
  }

  let initialStreamTags: Array<[string, string]> | null = null
  if (parsed.st !== undefined) {
    initialStreamTags = parseIncomingStreamTags(parsed.st)
    if (!initialStreamTags) {
      return { ok: false, error: 'Invalid peer stream metadata' }
    }
  }

  let idProof: { pub: unknown; sig: unknown } | null = null
  if (parsed.id !== undefined) {
    if (!parsed.id || typeof parsed.id !== 'object' || Array.isArray(parsed.id)) {
      return { ok: false, error: 'Invalid peer identity proof' }
    }
    idProof = parsed.id as { pub: unknown; sig: unknown }
  }

  return {
    ok: true,
    parsed: { rc, reclaimCandidate, initialStreamTags, idProof }
  }
}

/** @internal */
export async function verifyHelloFrame(
  parsed: ParsedHello,
  params: {
    readonly appId: string
    readonly roomName: string
    readonly self: string
    readonly peerId: string
    readonly pc: RTCPeerConnection
  }
): Promise<
  | {
      readonly ok: true
      readonly verifiedUserId: string | null
      readonly reclaimMatch: { readonly id: string; readonly commit: string } | null
    }
  | { readonly ok: false; readonly error: string }
> {
  const { appId, roomName, self, peerId, pc } = params
  let verifiedUserId: string | null = null
  if (parsed.idProof) {
    const localSdp = pc.currentLocalDescription?.sdp ?? pc.localDescription?.sdp
    const remoteSdp = pc.currentRemoteDescription?.sdp ?? pc.remoteDescription?.sdp
    const localFp = extractUniqueDtlsFingerprint(localSdp)
    const remoteFp = extractUniqueDtlsFingerprint(remoteSdp)
    if (!localFp || !remoteFp) {
      return { ok: false, error: 'Missing unique DTLS fingerprint for identity verification' }
    }
    verifiedUserId = await verifyIdentityProof(parsed.idProof, {
      appId,
      room: roomName,
      signerId: peerId,
      verifierId: self,
      signerFp: remoteFp,
      verifierFp: localFp
    })
    if (!verifiedUserId) {
      return { ok: false, error: 'Peer identity verification failed' }
    }
  }

  let reclaimMatch: { id: string; commit: string } | null = null
  if (parsed.reclaimCandidate) {
    const commit = await sha256Base64Url(
      `meshpost/1/reclaim:${parsed.reclaimCandidate.id}:${parsed.reclaimCandidate.secret}`
    )
    if (commit) reclaimMatch = { id: parsed.reclaimCandidate.id, commit }
  }

  return { ok: true, verifiedUserId, reclaimMatch }
}
