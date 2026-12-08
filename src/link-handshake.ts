// Per-link authentication handshake for `PeerLink` (see GLOSSARY.md, LinkHandshake):
//
//   meshpost/2/auth-init  (password rooms)  both sides send a fresh 128-bit nonce
//   meshpost/2/auth-proof (password rooms)  HMAC over ids, nonces and DTLS fingerprints
//   meshpost/1/hello:                       reclaim commitment, stream tags, identity proof
//
// The local and the remote direction progress independently, so the state is two phase values
// instead of a set of booleans. Every async step re-checks that the handshake is still running
// after each await. The wire format is unchanged from the inline implementation it replaces.

import { signPeerAuthMac, toBase64Url, verifyPeerAuthMac } from './crypto.js'
import {
  decodeCanonicalBase64Url,
  extractUniqueDtlsFingerprint,
  signIdentityProof,
  verifyIdentityProof,
  type PeerIdentity
} from './identity.js'
import { maxAuthFrameBytes } from './limits.js'
import { computeReclaimCommit } from './room-reclaim.js'
import { isUuid } from './signaling.js'
import { parseIncomingStreamTags } from './stream-tags.js'

const authInitPrefix = 'meshpost/2/auth-init:'
const authProofPrefix = 'meshpost/2/auth-proof:'
const helloPrefix = 'meshpost/1/hello:'
const maxHelloBytes = 4096

/** @internal */
export interface Fingerprints {
  readonly localFp: string
  readonly remoteFp: string
}

/** @internal */
export interface ReclaimMatch {
  readonly id: string
  readonly commit: string
}

/** @internal Async crypto used by the handshake (injectable for tests). */
export interface HandshakeCrypto {
  readonly signPeerAuthMac: typeof signPeerAuthMac
  readonly verifyPeerAuthMac: typeof verifyPeerAuthMac
  readonly signIdentityProof: typeof signIdentityProof
  readonly verifyIdentityProof: typeof verifyIdentityProof
  readonly computeReclaimCommit: typeof computeReclaimCommit
  readonly randomNonce: () => Uint8Array
}

const defaultCrypto: HandshakeCrypto = {
  signPeerAuthMac,
  verifyPeerAuthMac,
  signIdentityProof,
  verifyIdentityProof,
  computeReclaimCommit,
  randomNonce: () => crypto.getRandomValues(new Uint8Array(16))
}

/** @internal */
export interface HandshakeResult {
  readonly userId: string | null
  /** The peer's reclaim commitment for its own future reload, if it sent one. */
  readonly reclaimCommit: string | null
  /** The peer proved it is a reload of this (old) peer ID. */
  readonly reclaimMatch: ReclaimMatch | null
}

/** @internal */
export interface LinkHandshakeConfig {
  readonly appId: string
  readonly roomName: string
  readonly self: string
  readonly peerId: string
  /** Password rooms: the room peer-auth key. Its presence enables the auth-init/auth-proof steps. */
  readonly peerAuthKeyPromise: Promise<CryptoKey> | undefined
  readonly identity: PeerIdentity | undefined
  readonly localReclaimCommitPromise: Promise<string | null>
  readonly getPendingReclaim: () =>
    | Promise<{ readonly id: string; readonly secret: string } | null>
    | { readonly id: string; readonly secret: string }
    | null
  /** Tags of streams already published to this peer (hello `st`). */
  readonly getLocalStreamTags: () => Record<string, string> | undefined
  /** Current DTLS fingerprints from the local/remote descriptions, or null if not unique. */
  readonly readFingerprints: () => Fingerprints | null
  /** Send a frame on the reliable channel; false if the channel is not open (it may throw). */
  readonly send: (frame: string) => boolean
  /** The peer's hello was verified: its initial stream tags may be applied. */
  readonly onRemoteStreamTags: (entries: ReadonlyArray<readonly [string, string]>) => void
  /** Both directions completed. Called at most once. */
  readonly onComplete: (result: HandshakeResult) => void
  /**
   * The handshake cannot complete: drop the link. `message` set means an authentication failure
   * (`auth-failed`); undefined means a plain transport drop. Called at most once.
   */
  readonly onFail: (message?: string) => void
  readonly crypto?: HandshakeCrypto
}

/** @internal */
export interface LinkHandshake {
  /** Password rooms: the peer proved the room secret. Always true in open rooms. */
  readonly authenticated: boolean
  /** DTLS fingerprints pinned by the handshake (null until something needed them). */
  readonly pinned: Fingerprints | null
  /** Pin the current fingerprints, or check them against the pins. Null on mismatch. */
  verifyFingerprints(): Fingerprints | null
  /**
   * Guard for every in-band renegotiation step after the handshake: does the DTLS binding still
   * match the pins? Returns the `auth-failed` message to fail the link with, or null if it holds
   * (always null when nothing was pinned, i.e. open rooms without identity).
   * - `local-sdp`: our new offer/answer (`sdp` = local description)
   * - `remote-sdp`: the peer's offer/answer before applying it
   * - `applied`: after applying the peer's answer (current descriptions)
   */
  checkRenegotiation(step: 'local-sdp' | 'remote-sdp' | 'applied', sdp?: string): string | null
  /** Both data channels are open: start sending. */
  channelsOpened(): void
  /** Handle a reliable-channel text frame. Returns false if it is not a handshake frame. */
  receive(data: string): boolean
  /** Stop: no further callbacks. */
  close(): void
}

/**
 * Local direction: what we have sent. Remote direction: what we have accepted from the peer.
 * Open rooms start both directions at `auth-done` / `verified`.
 */
type LocalPhase =
  | 'idle'
  | 'auth-init-sent'
  | 'proof-signing'
  | 'auth-done'
  | 'hello-building'
  | 'hello-sent'
type RemotePhase =
  | 'idle'
  | 'auth-init-received'
  | 'proof-verifying'
  | 'verified'
  | 'hello-verifying'
  | 'hello-verified'

interface ParsedHello {
  readonly rc: string | null
  readonly reclaimCandidate: { readonly id: string; readonly secret: string } | null
  readonly initialStreamTags: Array<[string, string]> | null
  readonly idProof: { readonly pub: unknown; readonly sig: unknown } | null
}

function parseHelloFrame(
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
export function createLinkHandshake(config: LinkHandshakeConfig): LinkHandshake {
  const { appId, roomName, self, peerId, peerAuthKeyPromise, identity } = config
  const c = config.crypto ?? defaultCrypto
  const requirePeerAuth = peerAuthKeyPromise !== undefined
  const localNonce = requirePeerAuth ? c.randomNonce() : null
  const localNonceB64 = localNonce ? toBase64Url(localNonce) : null

  let local: LocalPhase = requirePeerAuth ? 'idle' : 'auth-done'
  let remote: RemotePhase = requirePeerAuth ? 'idle' : 'verified'
  let channelsOpen = false
  /** Failed or closed: no further callbacks. Completion does not stop it (late frames still fail). */
  let stopped = false
  let completed = false
  let remoteNonce: Uint8Array | null = null
  /** A hello that arrived while its sender's auth-proof was still being verified. */
  let queuedHello: string | null = null
  let pinned: Fingerprints | null = null
  let result: {
    userId: string | null
    reclaimCommit: string | null
    reclaimMatch: ReclaimMatch | null
  } | null = null

  const fail = (message?: string) => {
    if (stopped) return
    stopped = true
    queuedHello = null
    config.onFail(message)
  }

  const verifyFingerprints = (): Fingerprints | null => {
    const current = config.readFingerprints()
    if (!current) return null
    if (pinned === null) {
      pinned = current
      return current
    }
    return current.localFp === pinned.localFp && current.remoteFp === pinned.remoteFp
      ? current
      : null
  }

  const tryComplete = () => {
    if (stopped || completed || local !== 'hello-sent' || remote !== 'hello-verified' || !result) {
      return
    }
    if (requirePeerAuth && !verifyFingerprints()) {
      fail('DTLS fingerprint binding changed before ready')
      return
    }
    completed = true
    config.onComplete(result)
  }

  const buildHelloFrame = async (): Promise<string> => {
    const rc = await config.localReclaimCommitPromise
    const payload: Record<string, unknown> = { v: 1 }
    if (rc) payload.rc = rc
    const initialTags = config.getLocalStreamTags()
    if (initialTags) payload.st = initialTags
    const pendingReclaim = await config.getPendingReclaim()
    if (pendingReclaim) {
      payload.reclaim = { id: pendingReclaim.id, secret: pendingReclaim.secret }
    }
    if (identity) {
      const fps = verifyFingerprints()
      if (!fps) {
        throw new Error('Missing or changed unique DTLS fingerprint for identity binding')
      }
      payload.id = await c.signIdentityProof(identity, {
        appId,
        room: roomName,
        signerId: self,
        verifierId: peerId,
        signerFp: fps.localFp,
        verifierFp: fps.remoteFp
      })
    }
    return helloPrefix + JSON.stringify(payload)
  }

  const trySendHello = () => {
    if (stopped || !channelsOpen || local !== 'auth-done' || remote === 'idle') return
    if (remote === 'auth-init-received' || remote === 'proof-verifying') return
    local = 'hello-building'
    void (async () => {
      try {
        if (requirePeerAuth && !verifyFingerprints()) {
          fail('DTLS fingerprint binding changed before hello')
          return
        }
        const frame = await buildHelloFrame()
        if (stopped) return
        if (requirePeerAuth && !verifyFingerprints()) {
          fail('DTLS fingerprint binding changed before hello')
          return
        }
        if (!config.send(frame)) {
          fail()
          return
        }
        local = 'hello-sent'
        tryComplete()
      } catch {
        fail(requirePeerAuth ? 'Peer handshake failed' : undefined)
      }
    })()
  }

  const trySendAuthProof = () => {
    if (stopped || local !== 'auth-init-sent' || remote !== 'auth-init-received') return
    local = 'proof-signing'
    void (async () => {
      try {
        const fps = verifyFingerprints()
        if (!fps || !localNonce || !remoteNonce) {
          fail('Missing unique DTLS fingerprint for peer auth')
          return
        }
        const key = await peerAuthKeyPromise!
        if (stopped) return
        if (!verifyFingerprints()) {
          fail('DTLS fingerprint changed during peer auth')
          return
        }
        const mac = await c.signPeerAuthMac(key, {
          appId,
          room: roomName,
          proverId: self,
          verifierId: peerId,
          proverFp: fps.localFp,
          verifierFp: fps.remoteFp,
          proverNonce: localNonce,
          verifierNonce: remoteNonce
        })
        if (stopped) return
        if (!config.send(authProofPrefix + JSON.stringify({ v: 2, mac }))) {
          fail()
          return
        }
        local = 'auth-done'
        trySendHello()
      } catch {
        fail('Peer authentication proof failed')
      }
    })()
  }

  const verifyHello = async (parsed: ParsedHello) => {
    let checkedUserId: string | null = null
    if (parsed.idProof) {
      const fps = verifyFingerprints()
      if (!fps) {
        return {
          ok: false as const,
          error: 'Missing or changed unique DTLS fingerprint for identity verification'
        }
      }
      checkedUserId = await c.verifyIdentityProof(parsed.idProof, {
        appId,
        room: roomName,
        signerId: peerId,
        verifierId: self,
        signerFp: fps.remoteFp,
        verifierFp: fps.localFp
      })
      if (!checkedUserId) {
        return { ok: false as const, error: 'Peer identity verification failed' }
      }
    }
    let reclaimMatch: ReclaimMatch | null = null
    if (parsed.reclaimCandidate) {
      const commit = await c.computeReclaimCommit(
        parsed.reclaimCandidate.id,
        parsed.reclaimCandidate.secret
      )
      if (commit) reclaimMatch = { id: parsed.reclaimCandidate.id, commit }
    }
    return { ok: true as const, verifiedUserId: checkedUserId, reclaimMatch }
  }

  const processHello = (data: string) => {
    if (remote !== 'verified') {
      // A second hello.
      fail()
      return
    }
    remote = 'hello-verifying'
    const parsedRes = parseHelloFrame(data, self, peerId)
    if (!parsedRes.ok) {
      fail(parsedRes.error)
      return
    }
    const { parsed } = parsedRes
    void verifyHello(parsed).then(
      (verified) => {
        if (stopped) return
        if (!verified.ok) {
          fail(verified.error)
          return
        }
        if (parsed.initialStreamTags) config.onRemoteStreamTags(parsed.initialStreamTags)
        result = {
          userId: verified.verifiedUserId,
          reclaimCommit: parsed.rc,
          reclaimMatch: verified.reclaimMatch
        }
        remote = 'hello-verified'
        tryComplete()
      },
      () => fail(requirePeerAuth ? 'Peer handshake failed' : undefined)
    )
  }

  const parseJsonObject = (raw: string): Record<string, unknown> | null => {
    try {
      const value: unknown = JSON.parse(raw)
      return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }

  const receiveAuthInit = (data: string) => {
    if (!requirePeerAuth || remote !== 'idle' || data.length > maxAuthFrameBytes) {
      fail('Unexpected or invalid peer auth challenge')
      return
    }
    const parsed = parseJsonObject(data.slice(authInitPrefix.length))
    const nonce = parsed && parsed.v === 2 ? decodeCanonicalBase64Url(parsed.n, 22, 16) : null
    if (!nonce || parsed!.n === localNonceB64 || !verifyFingerprints()) {
      fail('Invalid peer auth challenge')
      return
    }
    remoteNonce = nonce
    remote = 'auth-init-received'
    trySendAuthProof()
  }

  const receiveAuthProof = (data: string) => {
    if (!requirePeerAuth || remote !== 'auth-init-received' || data.length > maxAuthFrameBytes) {
      fail('Unexpected or invalid peer auth proof')
      return
    }
    const parsed = parseJsonObject(data.slice(authProofPrefix.length))
    const mac = parsed && parsed.v === 2 ? decodeCanonicalBase64Url(parsed.mac, 43, 32) : null
    if (!mac) {
      fail('Invalid peer auth proof format')
      return
    }
    remote = 'proof-verifying'
    const expectedRemoteNonce = remoteNonce
    void (async () => {
      try {
        const fps = verifyFingerprints()
        if (!fps || !localNonce || !expectedRemoteNonce) {
          fail('DTLS fingerprint binding failed')
          return
        }
        const key = await peerAuthKeyPromise!
        if (stopped) return
        const ok = await c.verifyPeerAuthMac(key, mac, {
          appId,
          room: roomName,
          proverId: peerId,
          verifierId: self,
          proverFp: fps.remoteFp,
          verifierFp: fps.localFp,
          proverNonce: expectedRemoteNonce,
          verifierNonce: localNonce
        })
        if (stopped) return
        if (!ok || !verifyFingerprints()) {
          fail('Peer room-secret verification failed')
          return
        }
        remote = 'verified'
        trySendHello()
        if (queuedHello !== null && !stopped) {
          const hello = queuedHello
          queuedHello = null
          processHello(hello)
        }
      } catch {
        fail('Peer authentication verification error')
      }
    })()
  }

  const receiveHello = (data: string) => {
    if (
      requirePeerAuth &&
      (remote === 'idle' || remote === 'auth-init-received' || remote === 'proof-verifying')
    ) {
      // The peer sends hello right after its auth-proof; hold one hello while that proof verifies.
      if (remote !== 'proof-verifying' || queuedHello !== null || data.length > maxHelloBytes) {
        fail('Peer attempted handshake without room-secret authentication')
        return
      }
      queuedHello = data
      return
    }
    processHello(data)
  }

  return {
    get authenticated() {
      return remote === 'verified' || remote === 'hello-verifying' || remote === 'hello-verified'
    },
    get pinned() {
      return pinned
    },
    verifyFingerprints,
    checkRenegotiation(step, sdp) {
      if (pinned === null) return null
      if (step === 'applied') {
        return verifyFingerprints() ? null : 'DTLS fingerprint binding changed after media answer'
      }
      const fp = extractUniqueDtlsFingerprint(sdp)
      if (step === 'local-sdp') {
        return fp === pinned.localFp ? null : 'Local DTLS fingerprint changed during renegotiation'
      }
      return fp === pinned.remoteFp ? null : 'Remote DTLS fingerprint changed during renegotiation'
    },
    channelsOpened() {
      if (stopped || channelsOpen) return
      channelsOpen = true
      if (!requirePeerAuth) {
        trySendHello()
        return
      }
      if (!verifyFingerprints()) {
        fail('Missing unique DTLS fingerprint for peer auth')
        return
      }
      let sent = false
      try {
        sent = config.send(authInitPrefix + JSON.stringify({ v: 2, n: localNonceB64 }))
      } catch {
        sent = false
      }
      if (!sent) {
        fail()
        return
      }
      local = 'auth-init-sent'
      trySendAuthProof()
    },
    receive(data) {
      if (data.startsWith(authInitPrefix)) receiveAuthInit(data)
      else if (data.startsWith(authProofPrefix)) receiveAuthProof(data)
      else if (data.startsWith(helloPrefix)) receiveHello(data)
      else return false
      return true
    },
    close() {
      stopped = true
      queuedHello = null
      remoteNonce = null
    }
  }
}
