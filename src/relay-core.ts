import {
  createReplayGuard,
  insecurePasswordMessage,
  maxMidLength,
  acquireRoomCrypto,
  type DerivedSignalingKeys,
  type SignalingCryptoTransport
} from './crypto.js'
import { createErrorThrottle, type RelayMessage } from './presence.js'
import { createSignalCipher, type SignalingScope } from './signal-cipher.js'
import {
  isUuid,
  type Discovery,
  type Signal,
  type SignalingSession,
  type WebSocketConstructor
} from './signaling.js'

const leaseSweepIntervalMs = 5_000
const byeFlushTimeoutMs = 250
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** @internal */
export const maxDecryptQueueDepth = 64

type SignalingKeys = DerivedSignalingKeys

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
export function validateCommonSignalingOptions(options: {
  password?: unknown
  encrypt?: unknown
  wsEncrypt?: unknown
  privateTopic?: unknown
  WebSocket?: unknown
}): void {
  if (options.password !== undefined) {
    throw new TypeError(
      'Adapter-level password option was removed; pass password to joinRoom(name, { password })'
    )
  }
  if (options.encrypt !== undefined) {
    throw new TypeError(
      'encrypt option was removed; password-protected rooms always require encryption'
    )
  }
  if (options.wsEncrypt !== undefined) {
    throw new TypeError(
      'wsEncrypt option was removed; password-protected rooms always require encryption'
    )
  }
  if (options.privateTopic !== undefined && typeof options.privateTopic !== 'boolean') {
    throw new TypeError('Invalid privateTopic option')
  }
  if (options.WebSocket !== undefined && typeof options.WebSocket !== 'function') {
    throw new TypeError('Invalid WebSocket constructor')
  }
}

/** @internal */
export function resolveSessionWebSocket(custom?: WebSocketConstructor): WebSocketConstructor {
  const WsCtor = custom ?? globalThis.WebSocket
  if (typeof WsCtor !== 'function') {
    throw new Error('WebSocket is not available in this runtime; pass options.WebSocket')
  }
  return WsCtor
}

/** @internal */
export function resolveSessionPassword(
  password: string | undefined,
  privateTopicOpt: boolean | undefined,
  insecureMessage = insecurePasswordMessage
): {
  readonly password: string | undefined
  readonly useEncryption: boolean
  readonly privateTopic: boolean
} {
  if (privateTopicOpt === true && password === undefined) {
    throw new TypeError('privateTopic requires a room password')
  }
  const useEncryption = password !== undefined
  if (password !== undefined) {
    if (typeof password !== 'string' || password.length === 0) {
      throw new TypeError('Invalid password')
    }
    if (!globalThis.crypto?.subtle) {
      throw new Error(insecureMessage)
    }
  }
  return {
    password,
    useEncryption,
    privateTopic: privateTopicOpt ?? useEncryption
  }
}

/** @internal */
export function startKeyDerivation(options: {
  readonly keysPromise: Promise<SignalingKeys> | undefined
  readonly privateTopic: boolean
  readonly isClosed: () => boolean
  readonly onResolvedKey: (key: CryptoKey) => void
  readonly onPrivateKeys?: (keys: SignalingKeys) => void
  readonly onConnect: () => void
  readonly onError: () => void
}): void {
  const { keysPromise, privateTopic, isClosed, onResolvedKey, onPrivateKeys, onConnect, onError } =
    options
  if (keysPromise) {
    // Every frame of an encrypted room is sealed, so nothing can be sent before the key exists:
    // connect only once it does. A derivation failure (no usable WebCrypto) is then terminal:
    // nothing was opened, so the adapter never reports online or reconnects keyless.
    void keysPromise.then(
      (keys) => {
        if (isClosed()) return
        onResolvedKey(keys.aeadKey)
        if (privateTopic) onPrivateKeys?.(keys)
        onConnect()
      },
      () => {
        if (!isClosed()) onError()
      }
    )
    return
  }
  // Defer initial connect so synchronous errors never fire before callers attach listeners.
  queueMicrotask(() => {
    if (!isClosed()) onConnect()
  })
}

/** @internal */
export interface RelayEnvelope {
  readonly keysPromise: Promise<SignalingKeys> | undefined
  readonly isEncrypted: boolean
  readonly setResolvedKey: (key: CryptoKey) => void
  readonly sealJson: (
    body: Omit<RelayMessage, 'from' | 'mid' | 'ts'>,
    scope: SignalingScope,
    fixedMid?: string
  ) => Promise<{ readonly plainJson: string; readonly bytes: Uint8Array } | null>
  readonly openEncrypted: (
    boxed: Uint8Array,
    scope: SignalingScope,
    options?: {
      readonly isClosed?: () => boolean
      readonly afterDecrypt?: () => boolean
      readonly onFinally?: () => void
    }
  ) => Promise<Partial<RelayMessage> | null>
  readonly parsePlaintext: (raw: string | Uint8Array, now?: number) => Partial<RelayMessage> | null
  readonly flushBye: (options: {
    /** Undefined while the private topic is not known yet (no encrypted bye possible). */
    readonly scope: SignalingScope | undefined
    readonly hasReadyTargets: boolean
    readonly onPlain: (byeJson: string) => void
    readonly onEncrypted: (boxed: Uint8Array) => void
    readonly onDoneNoBye: () => void
  }) => void
  readonly emitDecryptFailed: () => void
  readonly prune: (now?: number) => void
  /** Dispose a crypto context this envelope derived for itself (adapter `appId` override). */
  readonly release: () => void
}

/** @internal */
export function createRelayEnvelope(options: {
  readonly discovery: Discovery
  readonly transport: SignalingCryptoTransport
  readonly transportLabel: string
  readonly appId?: string
}): RelayEnvelope {
  const { discovery, transport, transportLabel, appId } = options
  const replayGuard = createReplayGuard()
  const emitError = createErrorThrottle((code, message) => discovery.error?.(code, message))
  const cryptoLease = acquireRoomCrypto(discovery, appId)
  const roomCrypto = cryptoLease.roomCrypto
  const keysPromise = roomCrypto ? roomCrypto.deriveTransportKeys(transport) : undefined
  let pendingDecryptCount = 0

  const emitDecryptFailed = () =>
    emitError('decrypt-failed', `Failed to decrypt ${transportLabel} signaling message`)
  const emitClockSkew = () =>
    emitError(
      'clock-skew',
      `${transportLabel} signaling message rejected due to system clock skew (>60s)`
    )

  const aeadKeyPromise = keysPromise?.then((keys) => keys.aeadKey)
  // Derivation failures are reported by startKeyDerivation; this derived promise must not
  // surface as an unhandled rejection of its own.
  void aeadKeyPromise?.catch(() => {})
  const cipher = createSignalCipher({
    self: discovery.self,
    keyPromise: aeadKeyPromise,
    replayGuard,
    onClockSkew: emitClockSkew
  })

  const buildJson = (body: Omit<RelayMessage, 'from' | 'mid' | 'ts'>, fixedMid?: string) =>
    JSON.stringify({
      ...body,
      from: discovery.self,
      mid: fixedMid ?? cipher.nextMid(),
      ts: Date.now()
    })

  const parseAndVerifyMessage = (
    raw: string | Uint8Array,
    authenticated: boolean,
    now = Date.now()
  ): Partial<RelayMessage> | null => {
    let data: Partial<RelayMessage> | null = null
    try {
      const text = typeof raw === 'string' ? raw : decoder.decode(raw)
      data = JSON.parse(text) as Partial<RelayMessage> | null
    } catch {
      return null
    }
    if (!data || !isUuid(data.from) || data.from === discovery.self) return null
    if (data.to !== undefined && data.to !== discovery.self) return null
    if (authenticated) {
      return cipher.checkReplay(data.from, data, now) === 'ok' ? data : null
    }
    if (
      data.mid !== undefined &&
      (typeof data.mid !== 'string' || data.mid.length === 0 || data.mid.length > maxMidLength)
    ) {
      return null
    }
    if (typeof data.mid === 'string' && !replayGuard.recordMid(data.from + ':' + data.mid, now)) {
      return null
    }
    return data
  }

  return {
    keysPromise,
    isEncrypted: keysPromise !== undefined,
    setResolvedKey: cipher.setResolvedKey,
    async sealJson(body, scope, fixedMid) {
      const plainJson = buildJson(body, fixedMid)
      const plainBytes = encoder.encode(plainJson)
      try {
        const key = await cipher.getKey()
        const bytes = key ? await cipher.sealBytes(key, plainBytes, scope) : plainBytes
        return { plainJson, bytes }
      } catch {
        return null
      }
    },
    async openEncrypted(boxed, scope, opts) {
      if (pendingDecryptCount >= maxDecryptQueueDepth) {
        opts?.onFinally?.()
        return null
      }
      pendingDecryptCount++
      try {
        const key = await cipher.getKey()
        if (!key || opts?.isClosed?.()) return null
        const plain = await cipher.openBytes(key, boxed, scope)
        if (opts?.isClosed?.()) return null
        if (!plain) {
          emitDecryptFailed()
          return null
        }
        if (opts?.afterDecrypt && !opts.afterDecrypt()) return null
        return parseAndVerifyMessage(plain, true)
      } catch {
        return null
      } finally {
        pendingDecryptCount--
        opts?.onFinally?.()
      }
    },
    parsePlaintext(raw, now) {
      return parseAndVerifyMessage(raw, false, now)
    },
    flushBye({ scope, hasReadyTargets, onPlain, onEncrypted, onDoneNoBye }) {
      // The bye is sealed with the already-derived transport key, so the context can go now.
      cryptoLease.release()
      const byeJson = buildJson({ type: 'bye' })
      if (!keysPromise) {
        onPlain(byeJson)
        return
      }
      const resolvedKey = cipher.resolvedKey
      if (!resolvedKey || !scope || !hasReadyTargets) {
        onDoneNoBye()
        return
      }
      let settled = false
      const finishNoBye = () => {
        if (settled) return
        settled = true
        onDoneNoBye()
      }
      const fallbackTimer = setTimeout(finishNoBye, byeFlushTimeoutMs)
      void cipher
        .sealBytes(resolvedKey, encoder.encode(byeJson), scope)
        .then((boxed) => {
          clearTimeout(fallbackTimer)
          if (settled) return
          settled = true
          onEncrypted(boxed)
        })
        .catch(() => {
          clearTimeout(fallbackTimer)
          finishNoBye()
        })
    },
    emitDecryptFailed,
    prune(now) {
      replayGuard.prune(now)
    },
    release: cryptoLease.release
  }
}

/** @internal */
export interface RelaySocketControls {
  markReady(): void
  abort(): void
  readonly isInitial: boolean
}

/** @internal */
export interface RelayPoolConfig {
  readonly discovery: Discovery
  readonly urls: readonly string[]
  readonly handshakeTimeoutMs: number
  readonly offlineReason: string
  readonly envelope: RelayEnvelope
  readonly privateTopic: boolean
  readonly createSocket: (url: string) => WebSocket
  readonly attachSocket: (ws: WebSocket, controls: RelaySocketControls) => () => void
  readonly onReady: (ws: WebSocket, isInitial: boolean) => void
  readonly onPrivateKeys?: (keys: SignalingKeys) => void
  readonly onSweep?: (now: number, hasReadySockets: boolean) => void
  readonly sendSignal: (to: string, signal: Signal) => void
  readonly onClose: (allSockets: readonly WebSocket[], readySockets: readonly WebSocket[]) => void
}

/** @internal */
export interface RelayPool {
  readonly isClosed: () => boolean
  readonly readySockets: ReadonlySet<WebSocket>
  readonly session: SignalingSession
}

/** @internal */
export function createRelayPool(config: RelayPoolConfig): RelayPool {
  const { discovery, urls, handshakeTimeoutMs, offlineReason, envelope, privateTopic } = config

  const readySockets = new Set<WebSocket>()
  const allSockets = new Set<WebSocket>()
  const reconnectTimers = new Set<ReturnType<typeof setTimeout>>()
  const handshakeTimers = new Set<ReturnType<typeof setTimeout>>()

  let closed = false
  let reportedOnline = false
  let reportedOffline = false
  let initialPending = urls.length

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
    // Terminal for this socket: close it and run the cleanup/reconnect path right away. Browsers
    // follow a failed connection with a 'close' event, but Node's built-in WebSocket does not
    // (and close() while connecting re-fires 'error'), so never wait for 'close' here.
    let aborted = false
    const abort = () => {
      if (aborted) return
      aborted = true
      ws.onerror = null
      safeCloseSocket(ws)
      cleanup()
    }

    let handshakeTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      if (handshakeTimer !== undefined) handshakeTimers.delete(handshakeTimer)
      handshakeTimer = undefined
      if (!ready) abort()
    }, handshakeTimeoutMs)
    handshakeTimers.add(handshakeTimer)

    const clearHandshakeTimer = () => {
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer)
        handshakeTimers.delete(handshakeTimer)
        handshakeTimer = undefined
      }
    }

    const detach = config.attachSocket(ws, {
      isInitial,
      abort,
      markReady() {
        // A frame parsed after an abort in the same chunk must not revive a cleaned-up socket.
        if (closed || ready || aborted || cleaned) return
        ready = true
        clearHandshakeTimer()
        attempt = 0
        settleInitial()
        readySockets.add(ws)
        updateStatus()
        config.onReady(ws, isInitial)
      }
    })

    function cleanup() {
      if (cleaned) return
      cleaned = true
      clearHandshakeTimer()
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

  startKeyDerivation({
    keysPromise: envelope.keysPromise,
    privateTopic,
    isClosed: () => closed,
    onResolvedKey: envelope.setResolvedKey,
    ...(config.onPrivateKeys ? { onPrivateKeys: config.onPrivateKeys } : {}),
    onConnect() {
      for (const url of urls) connectUrl(url)
    },
    onError() {
      initialPending = 0
      for (const ws of [...allSockets]) safeCloseSocket(ws)
      updateStatus()
    }
  })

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
      for (const timer of handshakeTimers) clearTimeout(timer)
      handshakeTimers.clear()
      const socketsToClose = [...allSockets]
      const readyToNotify = [...readySockets]
      allSockets.clear()
      readySockets.clear()
      config.onClose(socketsToClose, readyToNotify)
    }
  }

  return {
    isClosed: () => closed,
    readySockets,
    session
  }
}
