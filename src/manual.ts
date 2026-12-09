import {
  createReplayGuard,
  fromBase64Url,
  openEnvelope,
  acquireRoomCrypto,
  sealEnvelope,
  toBase64Url,
  type ReplayGuard
} from './crypto.js'
import { maxDecryptQueueDepth, maxEncryptQueueDepth } from './limits.js'
import { encodeSignalingAad, type SignalingScope } from './signal-cipher.js'
import { isSignal, isUuid, type Discovery, type Signal, type Signaling } from './signaling.js'

const maxConnectionTextChars = 128 * 1024
const maxKnownPeers = 256
/** Human-friendly 15-minute freshness window for copy-paste / QR manual signaling. */
export const manualReplayWindowMs = 15 * 60_000
const manualMidTtlMs = manualReplayWindowMs * 2

interface PlainEnvelope {
  v: 1
  app: string
  room: string
  from: string
  to?: string
  signal?: Signal
}

export interface ManualSignaling {
  /** Pass this adapter into `joinRoom(name, { signaling: manual.signaling })`. */
  readonly signaling: Signaling
  /** Return your contact card JSON to share with another peer (AES-256-GCM encrypted when `password` is set). */
  contact(): Promise<string>
  /** Verify and apply an incoming contact card or reply JSON from another peer. */
  accept(text: string): Promise<void>
  /** Stop requesting new attempts for this contact. Existing data channels stay open. */
  forget(peerId: string): void
}

const manualScope = (d: Discovery): SignalingScope => ({
  transport: 'manual',
  appId: d.appId,
  room: d.room
})

/**
 * One instance per room for offline / copy-paste / QR WebRTC exchange.
 * - In open rooms (no `password`), exchanges compact plaintext `v: 1` JSON cards (works on `file://`).
 * - In password-protected rooms, encrypts and authenticates every contact card and reply with
 *   `AES-256-GCM` (`v: 2`, transport-separated HKDF key, room AAD, per-session replay guard, and
 *   strict plaintext anti-downgrade; requires `crypto.subtle`).
 */
interface ManualSessionState {
  readonly discovery: Discovery
  readonly keyPromise: Promise<CryptoKey> | undefined
  readonly replayGuard: ReplayGuard | undefined
  closed: boolean
  suppressNeedFor: string | undefined
  msgSeq: number
  sendOpSeq: number
  pendingSendCount: number
  pendingAcceptCount: number
  sendChain: Promise<void>
  readonly known: Set<string>
  readonly sentNeed: Map<string, string>
  readonly pendingNeed: Map<string, { readonly key: string; readonly id: number }>
}

export function manualSignaling(outgoing: (to: string, text: string) => void): ManualSignaling {
  let activeSession: ManualSessionState | undefined

  const encodePlain = (d: Discovery, fields: Partial<PlainEnvelope>): string =>
    JSON.stringify({
      v: 1,
      app: d.appId,
      room: d.room,
      from: d.self,
      ...fields
    })

  const encodeEncrypted = async (
    session: ManualSessionState,
    keyPromise: Promise<CryptoKey>,
    payload: Record<string, unknown>
  ): Promise<string> => {
    const key = await keyPromise
    const d = session.discovery
    const mid = d.self.slice(0, 8) + ':' + ++session.msgSeq
    const boxed = await sealEnvelope(
      key,
      { ...payload, from: d.self, mid, ts: Date.now() },
      encodeSignalingAad(manualScope(d))
    )
    return JSON.stringify({ v: 2, box: toBase64Url(boxed) })
  }

  const applyAcceptedMessage = (session: ManualSessionState, from: string, signal?: Signal) => {
    const d = session.discovery
    if (!session.known.has(from)) {
      if (session.known.size >= maxKnownPeers) {
        throw new Error('Too many manual contacts in room')
      }
      session.known.add(from)
      if (signal?.kind === 'offer') {
        session.suppressNeedFor = from
        try {
          d.roster([...session.known])
        } finally {
          session.suppressNeedFor = undefined
        }
      } else {
        d.roster([...session.known])
      }
    }
    if (signal) d.receive(from, signal)
  }

  const signaling: Signaling = (d) => {
    if (activeSession) throw new Error('Manual adapter already in use')
    const cryptoLease = acquireRoomCrypto(d)
    const roomCrypto = cryptoLease.roomCrypto
    const keyPromise = roomCrypto ? roomCrypto.deriveManualKey() : undefined

    const session: ManualSessionState = {
      discovery: d,
      keyPromise,
      replayGuard: keyPromise
        ? createReplayGuard({ windowMs: manualReplayWindowMs, ttlMs: manualMidTtlMs })
        : undefined,
      closed: false,
      suppressNeedFor: undefined,
      msgSeq: 0,
      sendOpSeq: 0,
      pendingSendCount: 0,
      pendingAcceptCount: 0,
      sendChain: Promise.resolve(),
      known: new Set<string>(),
      sentNeed: new Map<string, string>(),
      pendingNeed: new Map<string, { readonly key: string; readonly id: number }>()
    }
    activeSession = session

    queueMicrotask(() => {
      if (!session.closed && activeSession === session) d.status('online')
    })

    return {
      send(to, signal) {
        if (session.closed || activeSession !== session) return false
        const isNeed = signal.kind === 'need'
        const needKey = isNeed ? String(signal.previous) : undefined
        const pending = session.pendingNeed.get(to)
        const alreadyHandled = pending
          ? pending.key === needKey
          : session.sentNeed.get(to) === needKey
        if (isNeed && (session.suppressNeedFor === to || alreadyHandled)) {
          return true
        }

        if (!session.keyPromise) {
          const text = encodePlain(d, { to, signal })
          try {
            outgoing(to, text)
          } catch (err) {
            if (typeof reportError === 'function') reportError(err)
            if (!session.closed && activeSession === session) {
              d.error?.('signaling-error', 'Failed to emit manual signaling message')
            }
            return false
          }
          if (isNeed) session.sentNeed.set(to, needKey!)
          else session.sentNeed.delete(to)
          return true
        }

        // Check queue depth BEFORE mutating pendingNeed so rejected sends never suppress future retries.
        if (session.pendingSendCount >= maxEncryptQueueDepth) return false
        const opId = ++session.sendOpSeq
        if (isNeed) session.pendingNeed.set(to, { key: needKey!, id: opId })
        else {
          session.pendingNeed.delete(to)
          session.sentNeed.delete(to)
        }

        session.pendingSendCount++
        const kp = session.keyPromise
        session.sendChain = session.sendChain
          .then(async () => {
            if (session.closed || activeSession !== session) return
            const text = await encodeEncrypted(session, kp, { kind: 'signal', to, signal })
            if (session.closed || activeSession !== session) return
            outgoing(to, text)
            if (isNeed) {
              session.sentNeed.set(to, needKey!)
              if (session.pendingNeed.get(to)?.id === opId) session.pendingNeed.delete(to)
            } else {
              session.sentNeed.delete(to)
            }
          })
          .catch(() => {
            // Only clear this pending op; never restore an unsent previous need into sentNeed.
            if (isNeed && session.pendingNeed.get(to)?.id === opId) {
              session.pendingNeed.delete(to)
            }
            if (!session.closed && activeSession === session) {
              d.error?.('signaling-error', 'Failed to encrypt manual signaling message')
            }
          })
          .finally(() => {
            session.pendingSendCount--
          })
        return true
      },
      close() {
        if (session.closed) return
        session.closed = true
        if (activeSession === session) activeSession = undefined
        session.suppressNeedFor = undefined
        session.known.clear()
        session.sentNeed.clear()
        session.pendingNeed.clear()
        cryptoLease.release()
      }
    }
  }

  return {
    signaling,
    async contact(): Promise<string> {
      const session = activeSession
      if (!session || session.closed) throw new Error('Join a room first')
      if (!session.keyPromise) return encodePlain(session.discovery, {})
      const text = await encodeEncrypted(session, session.keyPromise, { kind: 'contact' })
      if (session.closed || activeSession !== session) {
        throw new Error('Room closed while creating contact card')
      }
      return text
    },
    async accept(text: string): Promise<void> {
      const session = activeSession
      if (!session || session.closed) throw new Error('Join a room first')
      if (typeof text !== 'string') throw new TypeError('Connection text must be a string')
      if (text.length > maxConnectionTextChars) throw new RangeError('Connection text is too large')

      const raw: unknown = JSON.parse(text)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Invalid connection text')
      }
      const msg = raw as Record<string, unknown>
      const d = session.discovery

      if (!session.keyPromise) {
        if (
          msg.v !== 1 ||
          msg.app !== d.appId ||
          msg.room !== d.room ||
          !isUuid(msg.from) ||
          msg.from === d.self
        ) {
          throw new Error('Wrong room, app, password, or sender')
        }
        let signal: Signal | undefined
        if (msg.signal !== undefined || msg.to !== undefined) {
          if (msg.to !== d.self || !isSignal(msg.signal)) {
            throw new Error('Invalid or misaddressed signal')
          }
          signal = msg.signal
        }
        applyAcceptedMessage(session, msg.from, signal)
        return
      }

      // Password-protected room: strict v2 AEAD-only (reject plaintext v1 downgrade).
      if (msg.v !== 2 || msg.signal !== undefined || msg.from !== undefined) {
        throw new Error('Unencrypted connection text is not allowed in a password-protected room')
      }
      const boxed = fromBase64Url(msg.box)
      if (!boxed) {
        throw new Error('Invalid encrypted connection text')
      }
      if (session.pendingAcceptCount >= maxDecryptQueueDepth) {
        throw new Error('Too many pending verification requests')
      }
      session.pendingAcceptCount++
      let env: Record<string, unknown> | null
      try {
        const key = await session.keyPromise
        if (session.closed || activeSession !== session) {
          throw new Error('Room closed while verifying connection text')
        }
        env = await openEnvelope(key, boxed, encodeSignalingAad(manualScope(d)))
      } finally {
        session.pendingAcceptCount--
      }
      if (session.closed || activeSession !== session) {
        throw new Error('Room closed while verifying connection text')
      }
      if (!env) {
        d.error?.('decrypt-failed', 'Failed to decrypt manual signaling message')
        throw new Error('Wrong room, app, or password')
      }
      if (!isUuid(env.from) || env.from === d.self) {
        throw new Error('Invalid sender in connection text')
      }
      const check = session.replayGuard!.checkAuthenticated(env.from, env)
      if (check === 'clock-skew') {
        d.error?.(
          'clock-skew',
          'Manual signaling message rejected due to expiration or system clock skew (>15m)'
        )
        throw new Error('Connection text expired or system clock skewed')
      }
      if (check === 'replay') {
        throw new Error('Connection text was already used')
      }
      if (check !== 'ok') {
        throw new Error('Invalid connection text metadata')
      }

      if (env.kind === 'contact') {
        if (env.signal !== undefined || env.to !== undefined) {
          throw new Error('Invalid contact card')
        }
        applyAcceptedMessage(session, env.from)
        return
      }

      if (env.kind === 'signal') {
        if (env.to !== d.self || !isSignal(env.signal)) {
          throw new Error('Invalid or misaddressed signal')
        }
        applyAcceptedMessage(session, env.from, env.signal)
        return
      }

      throw new Error('Invalid connection text payload')
    },
    /** Stop requesting new attempts for this contact. Existing data channels stay open. */
    forget(peer: string): void {
      const session = activeSession
      if (!session || session.closed) return
      session.sentNeed.delete(peer)
      session.pendingNeed.delete(peer)
      if (session.known.delete(peer)) session.discovery.roster([...session.known])
    }
  }
}
