import { deriveSignalingKeys, errorCooldownMs, sealPayload } from './crypto.js'

type SignalingKeys = Awaited<ReturnType<typeof deriveSignalingKeys>>
import {
  isSignal,
  type Discovery,
  type Signal,
  type SignalingErrorCode,
  type SignalingSession
} from './signaling.js'

const maxSeenPeers = 256
const leaseTtlMs = 30_000
const leaseSweepIntervalMs = 5_000
const byeFlushTimeoutMs = 250

/** @internal */
export interface RelayMessage {
  type: 'hello' | 'heartbeat' | 'present' | 'bye' | 'signal'
  from: string
  to?: string
  mid?: string
  ts?: number
  signal?: Signal
}

/** @internal */
export function safeCloseSocket(ws: WebSocket | undefined): void {
  if (!ws) return
  try {
    ws.close()
  } catch {
    // Ignore close errors.
  }
}

/** @internal */
export function validatePositiveTimeout(value: number, errorMessage: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new RangeError(errorMessage)
  }
}

/** @internal */
export function normalizeWsRelayUrl(
  raw: string,
  invalidMessage: string,
  protocolMessage: string
): string {
  if (typeof raw !== 'string' || raw.length === 0) throw new TypeError(invalidMessage)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new TypeError(invalidMessage)
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new TypeError(protocolMessage)
  }
  return parsed.toString()
}

/** @internal */
export function createErrorThrottle(
  discovery: Discovery,
  cooldownMs = errorCooldownMs
): (code: SignalingErrorCode, message: string) => void {
  const lastAt = new Map<SignalingErrorCode, number>()
  return (code, message) => {
    const now = Date.now()
    const prev = lastAt.get(code) ?? -Infinity
    if (now - prev >= cooldownMs) {
      lastAt.set(code, now)
      discovery.error?.(code, message)
    }
  }
}

/** @internal */
export interface PresenceTracker {
  touch(id: string): boolean
  dispatch(data: Partial<RelayMessage>): void
  prune(now?: number): void
}

/** @internal */
export function createPresenceTracker(
  discovery: Discovery,
  sendPresent: (to: string) => void
): PresenceTracker {
  const seen = new Map<string, number>()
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

  return {
    touch,
    dispatch(data) {
      const from = data.from!
      switch (data.type) {
        case 'hello':
          touch(from)
          sendPresent(from)
          break
        case 'heartbeat':
          if (!touch(from)) sendPresent(from)
          break
        case 'present':
          touch(from)
          break
        case 'bye':
          if (seen.delete(from)) roster()
          break
        case 'signal':
          if (isSignal(data.signal)) {
            touch(from)
            discovery.receive(from, data.signal)
          }
          break
      }
    },
    prune(now = Date.now()) {
      let changed = false
      for (const [id, last] of seen) {
        if (now - last > leaseTtlMs) {
          seen.delete(id)
          changed = true
        }
      }
      if (changed) roster()
    }
  }
}

/** @internal */
export interface RelaySocketControls {
  markReady(): void
  abort(): void
  readonly isInitial: boolean
}

/** @internal */
export interface RelayPoolConfig<TByeFrame> {
  readonly discovery: Discovery
  readonly urls: readonly string[]
  readonly handshakeTimeoutMs: number
  readonly offlineReason: string
  readonly password: string | undefined
  readonly privateTopic: boolean
  readonly baseScope: string
  readonly createSocket: (url: string) => WebSocket
  readonly attachSocket: (ws: WebSocket, controls: RelaySocketControls) => () => void
  readonly onReady: (ws: WebSocket, isInitial: boolean) => void
  readonly onPrivateKeys?: (keys: SignalingKeys) => void
  readonly onSweep?: (now: number, hasReadySockets: boolean) => void
  readonly sendSignal: (to: string, signal: Signal) => void
  readonly buildPlainBye: (byeJson: string) => TByeFrame | undefined
  readonly buildEncryptedBye: (boxed: Uint8Array) => TByeFrame | undefined
  readonly byeAad: () => string | undefined
  readonly onBeforeClose?: () => void
  readonly shutdownSocket: (ws: WebSocket, byeFrame?: TByeFrame) => void
}

/** @internal */
export interface RelayPool {
  readonly isClosed: () => boolean
  readonly readySockets: ReadonlySet<WebSocket>
  readonly getKey: () => Promise<CryptoKey | undefined>
  readonly nextMid: () => string
  readonly session: SignalingSession
}

const encoder = new TextEncoder()

/** @internal */
export function createRelayPool<TByeFrame>(config: RelayPoolConfig<TByeFrame>): RelayPool {
  const { discovery, urls, handshakeTimeoutMs, offlineReason, password, privateTopic, baseScope } =
    config

  const readySockets = new Set<WebSocket>()
  const allSockets = new Set<WebSocket>()
  const reconnectTimers = new Set<ReturnType<typeof setTimeout>>()

  let closed = false
  let reportedOnline = false
  let reportedOffline = false
  let initialPending = urls.length
  let msgSeq = 0
  let resolvedKey: CryptoKey | undefined
  const keysPromise = password !== undefined ? deriveSignalingKeys(password, baseScope) : undefined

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
      discovery.status('offline', offlineReason)
      discovery.error?.('signaling-error', offlineReason)
    }
  }

  const connectUrl = (url: string, attempt = 0, isInitial = true) => {
    if (closed) return
    let settledInitial = !isInitial
    const settleInitial = () => {
      if (!settledInitial) {
        settledInitial = true
        initialPending = Math.max(0, initialPending - 1)
      }
    }

    let ws: WebSocket
    try {
      ws = config.createSocket(url)
    } catch {
      settleInitial()
      updateStatus()
      return
    }

    allSockets.add(ws)
    let ready = false
    let cleaned = false
    const abort = () => safeCloseSocket(ws)

    let handshakeTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      if (!ready) abort()
    }, handshakeTimeoutMs)

    const detach = config.attachSocket(ws, {
      isInitial,
      abort,
      markReady() {
        if (closed || ready) return
        ready = true
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
        attempt = 0
        settleInitial()
        readySockets.add(ws)
        updateStatus()
        config.onReady(ws, isInitial)
      }
    })

    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
      detach()
      allSockets.delete(ws)
      const wasReady = readySockets.delete(ws)
      settleInitial()
      if (wasReady || initialPending === 0) updateStatus()
      if (!closed) {
        const base = Math.min(15_000, 1_000 * 2 ** Math.min(attempt, 4))
        const delay = Math.round(base * (0.75 + Math.random() * 0.5))
        const timer = setTimeout(() => {
          reconnectTimers.delete(timer)
          connectUrl(url, attempt + 1, false)
        }, delay)
        reconnectTimers.add(timer)
      }
    }

    ws.onerror = abort
    ws.onclose = cleanup
  }

  const leaseTimer = setInterval(() => {
    if (closed) return
    config.onSweep?.(Date.now(), readySockets.size > 0)
  }, leaseSweepIntervalMs)

  if (keysPromise && privateTopic) {
    void keysPromise
      .then((keys) => {
        if (closed) return
        resolvedKey = keys.aeadKey
        config.onPrivateKeys?.(keys)
        for (const url of urls) connectUrl(url)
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
          for (const ws of [...allSockets]) safeCloseSocket(ws)
          updateStatus()
        })
    }
    queueMicrotask(() => {
      if (closed) return
      for (const url of urls) connectUrl(url)
    })
  }

  const nextMid = () => discovery.self.slice(0, 8) + ':' + ++msgSeq

  const session: SignalingSession = {
    trickle: true,
    send(to, signal) {
      if (closed || readySockets.size === 0) return false
      config.sendSignal(to, signal)
      return true
    },
    close() {
      if (closed) return
      closed = true
      clearInterval(leaseTimer)
      for (const timer of reconnectTimers) clearTimeout(timer)
      reconnectTimers.clear()
      config.onBeforeClose?.()
      const socketsToClose = [...allSockets]
      const readyToNotify = [...readySockets]
      allSockets.clear()
      readySockets.clear()

      const byeJson = JSON.stringify({
        type: 'bye',
        from: discovery.self,
        mid: nextMid(),
        ts: Date.now()
      })

      if (!keysPromise) {
        const byeFrame = config.buildPlainBye(byeJson)
        for (const ws of socketsToClose) {
          config.shutdownSocket(ws, readyToNotify.includes(ws) ? byeFrame : undefined)
        }
        return
      }

      const aad = config.byeAad()
      if (resolvedKey && aad && readyToNotify.length > 0) {
        for (const ws of socketsToClose) {
          if (!readyToNotify.includes(ws)) config.shutdownSocket(ws)
        }
        const fallbackTimer = setTimeout(() => {
          for (const ws of readyToNotify) config.shutdownSocket(ws)
        }, byeFlushTimeoutMs)
        void sealPayload(resolvedKey, encoder.encode(byeJson), aad)
          .then((boxed) => {
            clearTimeout(fallbackTimer)
            const byeFrame = config.buildEncryptedBye(boxed)
            for (const ws of readyToNotify) config.shutdownSocket(ws, byeFrame)
          })
          .catch(() => {
            clearTimeout(fallbackTimer)
            for (const ws of readyToNotify) config.shutdownSocket(ws)
          })
      } else {
        for (const ws of socketsToClose) config.shutdownSocket(ws)
      }
    }
  }

  return {
    isClosed: () => closed,
    readySockets,
    getKey: async () => resolvedKey ?? (keysPromise ? (await keysPromise).aeadKey : undefined),
    nextMid,
    session
  }
}
