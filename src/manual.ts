import {
  createReplayGuard,
  fromBase64Url,
  openEnvelope,
  resolveRoomCrypto,
  sealEnvelope,
  toBase64Url,
  type ReplayGuard
} from './crypto.js'
import { isSignal, isUuid, type Discovery, type Signal, type Signaling } from './signaling.js'

const maxConnectionTextChars = 128 * 1024
const maxEncryptQueueDepth = 128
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

function buildManualAad(d: Discovery): string {
  return `meshpost/2/manual:${d.appId.length}:${d.appId}:${d.room.length}:${d.room}`
}

/**
 * One instance per room for offline / copy-paste / QR WebRTC exchange.
 * - In open rooms (no `password`), exchanges compact plaintext `v: 1` JSON cards (works on `file://`).
 * - In password-protected rooms, encrypts and authenticates every contact card and reply with
 *   `AES-256-GCM` (`v: 2`, transport-separated HKDF key, room AAD, per-session replay guard, and
 *   strict plaintext anti-downgrade; requires `crypto.subtle`).
 */
export function manualSignaling(outgoing: (to: string, text: string) => void): ManualSignaling {
  let active: Discovery | undefined
  let sessionEpoch = 0
  let manualKeyPromise: Promise<CryptoKey> | undefined
  let replayGuard: ReplayGuard | undefined
  let suppressNeedFor: string | undefined
  let msgSeq = 0
  let pendingSendCount = 0
  let sendChain: Promise<void> = Promise.resolve()
  const known = new Set<string>()
  const lastNeed = new Map<string, string>()

  const nextMid = (d: Discovery) => d.self.slice(0, 8) + ':' + ++msgSeq

  const encodePlain = (d: Discovery, fields: Partial<PlainEnvelope>): string =>
    JSON.stringify({
      v: 1,
      app: d.appId,
      room: d.room,
      from: d.self,
      ...fields
    })

  const encodeEncrypted = async (
    d: Discovery,
    keyPromise: Promise<CryptoKey>,
    payload: Record<string, unknown>
  ): Promise<string> => {
    const key = await keyPromise
    const boxed = await sealEnvelope(
      key,
      { ...payload, from: d.self, mid: nextMid(d), ts: Date.now() },
      buildManualAad(d)
    )
    return JSON.stringify({ v: 2, box: toBase64Url(boxed) })
  }

  const signaling: Signaling = (d) => {
    if (active) throw new Error('Manual adapter already in use')
    const roomCrypto = resolveRoomCrypto(d)
    const keyPromise = roomCrypto ? roomCrypto.deriveManualKey() : undefined

    active = d
    const myEpoch = ++sessionEpoch
    manualKeyPromise = keyPromise
    replayGuard = keyPromise
      ? createReplayGuard({ windowMs: manualReplayWindowMs, ttlMs: manualMidTtlMs })
      : undefined
    msgSeq = 0
    pendingSendCount = 0
    sendChain = Promise.resolve()

    queueMicrotask(() => {
      if (active === d && sessionEpoch === myEpoch) d.status('online')
    })

    return {
      send(to, signal) {
        if (active !== d || sessionEpoch !== myEpoch) return false
        if (signal.kind === 'need') {
          const needKey = String(signal.previous)
          if (suppressNeedFor === to || lastNeed.get(to) === needKey) return true
          lastNeed.set(to, needKey)
        } else {
          lastNeed.delete(to)
        }

        if (!keyPromise) {
          outgoing(to, encodePlain(d, { to, signal }))
          return true
        }

        if (pendingSendCount >= maxEncryptQueueDepth) return false
        pendingSendCount++
        sendChain = sendChain
          .then(async () => {
            if (active !== d || sessionEpoch !== myEpoch) return
            const text = await encodeEncrypted(d, keyPromise, { kind: 'signal', to, signal })
            if (active !== d || sessionEpoch !== myEpoch) return
            outgoing(to, text)
          })
          .catch(() => {
            if (active === d && sessionEpoch === myEpoch) {
              d.error?.('signaling-error', 'Failed to encrypt manual signaling message')
            }
          })
          .finally(() => {
            pendingSendCount--
          })
        return true
      },
      close() {
        if (active !== d || sessionEpoch !== myEpoch) return
        sessionEpoch++
        active = undefined
        manualKeyPromise = undefined
        replayGuard = undefined
        suppressNeedFor = undefined
        pendingSendCount = 0
        known.clear()
        lastNeed.clear()
      }
    }
  }

  const applyAcceptedMessage = (d: Discovery, from: string, signal?: Signal) => {
    if (!known.has(from)) {
      known.add(from)
      if (signal?.kind === 'offer') {
        suppressNeedFor = from
        try {
          d.roster([...known])
        } finally {
          suppressNeedFor = undefined
        }
      } else {
        d.roster([...known])
      }
    }
    if (signal) d.receive(from, signal)
  }

  return {
    signaling,
    async contact(): Promise<string> {
      const d = active
      const myEpoch = sessionEpoch
      const keyPromise = manualKeyPromise
      if (!d) throw new Error('Join a room first')
      if (!keyPromise) return encodePlain(d, {})
      const text = await encodeEncrypted(d, keyPromise, { kind: 'contact' })
      if (active !== d || sessionEpoch !== myEpoch) {
        throw new Error('Room closed while creating contact card')
      }
      return text
    },
    async accept(text: string): Promise<void> {
      const d = active
      const myEpoch = sessionEpoch
      const keyPromise = manualKeyPromise
      const guard = replayGuard
      if (!d) throw new Error('Join a room first')
      if (typeof text !== 'string') throw new TypeError('Connection text must be a string')
      if (text.length > maxConnectionTextChars) throw new RangeError('Connection text is too large')

      const raw: unknown = JSON.parse(text)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Invalid connection text')
      }
      const msg = raw as Record<string, unknown>

      if (!keyPromise) {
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
        applyAcceptedMessage(d, msg.from, signal)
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
      const key = await keyPromise
      if (active !== d || sessionEpoch !== myEpoch) {
        throw new Error('Room closed while verifying connection text')
      }
      const env = await openEnvelope(key, boxed, buildManualAad(d))
      if (active !== d || sessionEpoch !== myEpoch) {
        throw new Error('Room closed while verifying connection text')
      }
      if (!env) {
        d.error?.('decrypt-failed', 'Failed to decrypt manual signaling message')
        throw new Error('Wrong room, app, or password')
      }
      if (!isUuid(env.from) || env.from === d.self) {
        throw new Error('Invalid sender in connection text')
      }
      const check = guard!.checkAuthenticated(env.from, env)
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
        applyAcceptedMessage(d, env.from)
        return
      }

      if (env.kind === 'signal') {
        if (env.to !== d.self || !isSignal(env.signal)) {
          throw new Error('Invalid or misaddressed signal')
        }
        applyAcceptedMessage(d, env.from, env.signal)
        return
      }

      throw new Error('Invalid connection text payload')
    },
    /** Stop requesting new attempts for this contact. Existing data channels stay open. */
    forget(peer: string): void {
      lastNeed.delete(peer)
      if (known.delete(peer)) active?.roster([...known])
    }
  }
}
