import {
  createReplayGuard,
  deriveSignalingKeys,
  errorCooldownMs,
  fromBase64Url,
  openEnvelope,
  sealEnvelope,
  toBase64Url
} from './crypto.js'
import {
  isSignal,
  isUuid,
  namespaceHash,
  type Discovery,
  type Signal,
  type Signaling,
  type SignalingSession,
  type WebSocketConstructor
} from './signaling.js'

export interface WsSignalingOptions {
  /** Automatically reconnect with jittered backoff when disconnected. @default true */
  reconnect?: boolean
  /** Maximum time in milliseconds to wait for WebSocket open before retrying/failing. @default 10000 */
  handshakeTimeoutMs?: number
  /** Interval in milliseconds for client keepalive pings (`{ type: 'ping' }`). @default 25000 */
  pingIntervalMs?: number
  /**
   * Encrypt signaling payloads end-to-end with AES-256-GCM when a room `password` is set
   * so the WebSocket server sees only opaque `box` ciphertexts.
   * Set `false` only for plain HTTP LAN testing where `crypto.subtle` is unavailable.
   * @default true
   */
  encrypt?: boolean
  /**
   * Derive the WebSocket room key cryptographically from `password` so room membership is isolated on the server
   * (disables `'decrypt-failed'` detection when a peer enters the wrong password).
   * @default false
   */
  privateTopic?: boolean
  /** Optional custom `WebSocket` constructor for headless runtimes or custom transports. */
  WebSocket?: WebSocketConstructor
}

export interface OptionalWsSignalingOptions {
  /** Maximum time in milliseconds to wait for the WebSocket handshake before abandoning it. @default 4000 */
  handshakeTimeoutMs?: number
  /** Interval in milliseconds for client keepalive pings (`{ type: 'ping' }`). @default 25000 */
  pingIntervalMs?: number
  /**
   * Encrypt signaling payloads end-to-end with AES-256-GCM when a room `password` is set
   * so the WebSocket server sees only opaque `box` ciphertexts.
   * Set `false` only for plain HTTP LAN testing where `crypto.subtle` is unavailable.
   * @default true
   */
  encrypt?: boolean
  /**
   * Derive the WebSocket room key cryptographically from `password` so room membership is isolated on the server
   * (disables `'decrypt-failed'` detection when a peer enters the wrong password).
   * @default false
   */
  privateTopic?: boolean
  /** Optional custom `WebSocket` constructor for headless runtimes or custom transports. */
  WebSocket?: WebSocketConstructor
}

const wsOpen = 1
const defaultOptionalHandshakeTimeoutMs = 4_000
const maxFrameBytes = 128 * 1024
const maxPeers = 256
const maxEncryptQueueDepth = 128
const maxDecryptQueueDepth = 64
const defaultHandshakeTimeoutMs = 10_000
const defaultPingIntervalMs = 25_000
const insecureWsMessage =
  'Password encryption requires a secure context (crypto.subtle); pass encrypt: false for plaintext LAN testing'

/**
 * Connect peers through a WebSocket signaling server (`ws://` or `wss://`).
 * When a room `password` is set, SDP and ICE payloads are end-to-end encrypted with AES-256-GCM by default.
 */
export function wsSignaling(url: string, options: WsSignalingOptions = {}): Signaling {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new TypeError('Invalid WebSocket signaling URL')
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new TypeError('WebSocket signaling URL must use ws: or wss:')
  }
  const normalizedUrl = parsed.toString()
  const shouldReconnect = options.reconnect ?? true
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? defaultHandshakeTimeoutMs
  if (
    !Number.isSafeInteger(handshakeTimeoutMs) ||
    handshakeTimeoutMs <= 0 ||
    handshakeTimeoutMs > 2_147_483_647
  ) {
    throw new RangeError('Invalid WebSocket handshake timeout')
  }
  const pingIntervalMs = options.pingIntervalMs ?? defaultPingIntervalMs
  if (
    !Number.isSafeInteger(pingIntervalMs) ||
    pingIntervalMs <= 0 ||
    pingIntervalMs > 2_147_483_647
  ) {
    throw new RangeError('Invalid WebSocket ping interval')
  }
  if (options.encrypt !== undefined && typeof options.encrypt !== 'boolean') {
    throw new TypeError('Invalid encrypt option')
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
    const password = discovery.password
    const encrypt = options.encrypt ?? true
    const privateTopic = options.privateTopic ?? false
    if (privateTopic && password === undefined) {
      throw new TypeError('privateTopic requires a room password')
    }
    if (privateTopic && !encrypt) {
      throw new Error('privateTopic requires encrypt: true')
    }
    const useEncryption = password !== undefined && encrypt
    if (password !== undefined) {
      if (typeof password !== 'string' || password.length === 0) {
        throw new TypeError('Invalid password')
      }
      if (useEncryption && !globalThis.crypto?.subtle) {
        throw new Error(insecureWsMessage)
      }
    }

    const baseScope = discovery.appId + ':' + discovery.room
    let roomKey = privateTopic
      ? ''
      : namespaceHash(baseScope + (!useEncryption && password !== undefined ? ':' + password : ''))

    const knownPeers = new Set<string>()
    const replayGuard = createReplayGuard()
    let ws: WebSocket | undefined
    let closed = false
    let reportedOnline = false
    let reportedOffline = false
    let awaitingPong = false
    let attempt = 0
    let msgSeq = 0
    let pendingSendCount = 0
    let pendingSignalRecvCount = 0
    let pendingTotalRecvCount = 0
    let sendChain: Promise<void> = Promise.resolve()
    let recvChain: Promise<void> = Promise.resolve()
    let lastDecryptErrorAt = -Infinity
    let lastClockSkewErrorAt = -Infinity
    let resolvedKey: CryptoKey | undefined
    const keysPromise = useEncryption
      ? deriveSignalingKeys(password, baseScope, insecureWsMessage)
      : undefined

    let handshakeTimer: ReturnType<typeof setTimeout> | undefined
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = () => {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
      clearInterval(pingTimer)
      pingTimer = undefined
    }

    const emitDecryptFailed = (message: string) => {
      const now = Date.now()
      if (now - lastDecryptErrorAt >= errorCooldownMs) {
        lastDecryptErrorAt = now
        discovery.error?.('decrypt-failed', message)
      }
    }

    const emitClockSkew = () => {
      const now = Date.now()
      if (now - lastClockSkewErrorAt >= errorCooldownMs) {
        lastClockSkewErrorAt = now
        discovery.error?.(
          'clock-skew',
          'WebSocket signaling message rejected due to system clock skew (>60s)'
        )
      }
    }

    const applyRoster = (peers: readonly unknown[]) => {
      knownPeers.clear()
      for (const id of peers) {
        if (isUuid(id) && id !== discovery.self) {
          knownPeers.add(id)
          if (knownPeers.size >= maxPeers) break
        }
      }
      discovery.roster([...knownPeers])
    }

    const deliverSignal = (from: string, signal: Signal) => {
      if (!knownPeers.has(from)) {
        if (knownPeers.size >= maxPeers) {
          const oldest = knownPeers.values().next().value
          if (oldest !== undefined) knownPeers.delete(oldest)
        }
        knownPeers.add(from)
        discovery.roster([...knownPeers])
      }
      discovery.receive(from, signal)
    }

    const sendJson = (payload: unknown): boolean => {
      if (closed || !ws || ws.readyState !== wsOpen) return false
      try {
        ws.send(JSON.stringify(payload))
        return true
      } catch {
        return false
      }
    }

    const reportOffline = (reason: string) => {
      if (closed) return
      if (reportedOnline || !reportedOffline) {
        reportedOnline = false
        reportedOffline = true
        discovery.status('offline', reason)
        discovery.error?.('signaling-error', reason)
      }
    }

    const scheduleReconnect = () => {
      if (closed || !shouldReconnect || reconnectTimer) return
      const base = Math.min(10_000, 500 * 2 ** Math.min(attempt++, 5))
      const delay = Math.round(base * (0.75 + Math.random() * 0.5))
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        connect()
      }, delay)
    }

    const connect = () => {
      if (closed || !roomKey) return
      clearTimers()
      let socket: WebSocket
      try {
        const targetUrl = new URL(normalizedUrl)
        if (!targetUrl.searchParams.has('room')) {
          targetUrl.searchParams.set('room', roomKey)
        }
        socket = new WsCtor(targetUrl.toString())
      } catch {
        reportOffline('WebSocket signaling connection failed')
        scheduleReconnect()
        return
      }
      ws = socket
      awaitingPong = false
      let settled = false
      let timedOut = false

      handshakeTimer = setTimeout(() => {
        if (closed || ws !== socket || settled) return
        timedOut = true
        try {
          socket.close()
        } catch {
          // Ignore close errors.
        }
      }, handshakeTimeoutMs)

      socket.onopen = () => {
        if (closed || ws !== socket) {
          try {
            socket.close()
          } catch {
            // Ignore close errors.
          }
          return
        }
        settled = true
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
        attempt = 0
        awaitingPong = false
        if (!sendJson({ type: 'join', room: roomKey, id: discovery.self })) {
          try {
            socket.close()
          } catch {
            // Ignore close errors.
          }
          return
        }
        if (!reportedOnline) {
          reportedOnline = true
          reportedOffline = false
          discovery.status('online')
        }
        pingTimer = setInterval(() => {
          if (closed || ws !== socket) return
          if (useEncryption) replayGuard.prune()
          if (awaitingPong) {
            try {
              socket.close()
            } catch {
              // Ignore close errors.
            }
            return
          }
          awaitingPong = true
          if (!sendJson({ type: 'ping' })) {
            try {
              socket.close()
            } catch {
              // Ignore close errors.
            }
          }
        }, pingIntervalMs)
      }

      socket.onmessage = ({ data }) => {
        if (closed || ws !== socket) return
        if (typeof data !== 'string' || data.length > maxFrameBytes) return
        let msg: Record<string, unknown> | null
        try {
          const parsedMsg: unknown = JSON.parse(data)
          msg =
            parsedMsg && typeof parsedMsg === 'object'
              ? (parsedMsg as Record<string, unknown>)
              : null
        } catch {
          return
        }
        if (!msg || typeof msg.type !== 'string') return
        awaitingPong = false

        if (msg.type === 'pong') return

        if (!useEncryption) {
          if (msg.type === 'roster' && Array.isArray(msg.peers)) {
            applyRoster(msg.peers)
          } else if (
            msg.type === 'signal' &&
            isUuid(msg.from) &&
            msg.from !== discovery.self &&
            isSignal(msg.signal)
          ) {
            deliverSignal(msg.from, msg.signal)
          }
          return
        }

        if (msg.type === 'roster' && Array.isArray(msg.peers)) {
          if (pendingTotalRecvCount >= maxDecryptQueueDepth + 8) return
          const peersSnapshot = [...msg.peers]
          const targetSocket = socket
          pendingTotalRecvCount++
          recvChain = recvChain
            .then(() => {
              if (closed || ws !== targetSocket) return
              applyRoster(peersSnapshot)
            })
            .catch(() => {
              // Keep receive chain alive across errors.
            })
            .finally(() => {
              pendingTotalRecvCount--
            })
          return
        }

        if (msg.type === 'signal' && isUuid(msg.from) && msg.from !== discovery.self) {
          if (msg.box === undefined) {
            if (msg.signal !== undefined) {
              emitDecryptFailed(
                'Received unencrypted WebSocket signaling message in password-protected room'
              )
            }
            return
          }
          if (msg.signal !== undefined) return
          const boxed = fromBase64Url(msg.box)
          if (!boxed) return
          if (pendingSignalRecvCount >= maxDecryptQueueDepth) return
          const from = msg.from
          const targetSocket = socket
          pendingSignalRecvCount++
          pendingTotalRecvCount++
          recvChain = recvChain
            .then(async () => {
              if (closed || ws !== targetSocket) return
              const key = resolvedKey ?? (keysPromise ? (await keysPromise).aeadKey : undefined)
              if (!key || closed || ws !== targetSocket) return
              const env = await openEnvelope(
                key,
                boxed,
                'meshpost/1/ws:' + roomKey + ':' + from + ':' + discovery.self
              )
              if (closed || ws !== targetSocket) return
              if (!env) {
                emitDecryptFailed('Failed to decrypt WebSocket signaling message')
                return
              }
              const check = replayGuard.checkAuthenticated(from, env)
              if (check === 'clock-skew') {
                emitClockSkew()
                return
              }
              if (check !== 'ok') return
              if (!isSignal(env.signal)) return
              deliverSignal(from, env.signal)
            })
            .catch(() => {
              // Keep receive chain alive across errors.
            })
            .finally(() => {
              pendingSignalRecvCount--
              pendingTotalRecvCount--
            })
        }
      }

      socket.onerror = () => {
        if (ws !== socket) return
        try {
          socket.close()
        } catch {
          // Ignore close errors.
        }
      }

      socket.onclose = (event) => {
        if (ws !== socket) return
        ws = undefined
        clearTimers()
        if (closed) return
        const code =
          typeof event?.code === 'number' &&
          Number.isInteger(event.code) &&
          event.code >= 1000 &&
          event.code <= 4999 &&
          event.code !== 1000 &&
          event.code !== 1005 &&
          event.code !== 1006
            ? event.code
            : undefined
        const reason = timedOut
          ? 'WebSocket signaling handshake timed out'
          : settled
            ? code !== undefined
              ? `WebSocket signaling disconnected (${code})`
              : 'WebSocket signaling disconnected'
            : code !== undefined
              ? `WebSocket signaling connection failed (${code})`
              : 'WebSocket signaling connection failed'
        reportOffline(reason)
        scheduleReconnect()
      }
    }

    if (keysPromise && privateTopic) {
      void keysPromise
        .then((keys) => {
          if (closed) return
          roomKey = 'p_' + keys.privateId
          resolvedKey = keys.aeadKey
          connect()
        })
        .catch(() => {
          if (closed) return
          reportOffline('WebSocket signaling key derivation failed')
        })
    } else {
      if (keysPromise) {
        void keysPromise
          .then((keys) => {
            resolvedKey = keys.aeadKey
          })
          .catch(() => {
            if (closed) return
            reportOffline('WebSocket signaling key derivation failed')
            try {
              ws?.close()
            } catch {
              // Ignore close errors.
            }
          })
      }
      // Defer initial connect so synchronous errors never fire before callers attach listeners.
      queueMicrotask(connect)
    }

    return {
      trickle: true,
      send(to: string, signal: Signal) {
        if (!useEncryption) return sendJson({ type: 'signal', to, signal })
        if (closed || !ws || ws.readyState !== wsOpen || pendingSendCount >= maxEncryptQueueDepth) {
          return false
        }
        const targetSocket = ws
        const mid = discovery.self.slice(0, 8) + ':' + ++msgSeq
        const ts = Date.now()
        pendingSendCount++
        sendChain = sendChain
          .then(async () => {
            if (closed || ws !== targetSocket || targetSocket.readyState !== wsOpen) return
            const key = resolvedKey ?? (keysPromise ? (await keysPromise).aeadKey : undefined)
            if (!key || closed || ws !== targetSocket || targetSocket.readyState !== wsOpen) return
            const boxed = await sealEnvelope(
              key,
              { mid, ts, signal },
              'meshpost/1/ws:' + roomKey + ':' + discovery.self + ':' + to
            )
            if (closed || ws !== targetSocket || targetSocket.readyState !== wsOpen) return
            try {
              targetSocket.send(JSON.stringify({ type: 'signal', to, box: toBase64Url(boxed) }))
            } catch {
              // Socket closing; reconnect loop handles recovery.
            }
          })
          .catch(() => {
            // Keep send chain alive across errors.
          })
          .finally(() => {
            pendingSendCount--
          })
        return true
      },
      close() {
        if (closed) return
        closed = true
        clearTimers()
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        const current = ws
        ws = undefined
        if (current) {
          if (current.readyState === wsOpen) {
            try {
              current.send(JSON.stringify({ type: 'leave' }))
            } catch {
              // Ignore send errors during close.
            }
          }
          try {
            current.close()
          } catch {
            // Ignore close errors.
          }
        }
      }
    }
  }
}

/**
 * Opportunistic WebSocket signaling adapter designed for composition inside `combineSignaling(...)` or `publicSignaling(...)`:
 * - Uses `reconnect: false` so an absent `/ws` endpoint, `403` origin check, ISP block, or exhausted quota
 *   transitions cleanly to `'closed'` without reconnect storms.
 * - Suppresses `'signaling-error'` so sibling relays (`tabSignaling`, `mqttSignaling`, `nostrSignaling`) carry
 *   the room silently, while still forwarding `'decrypt-failed'` and `'clock-skew'` diagnostics.
 */
export function optionalWsSignaling(
  url: string,
  options: OptionalWsSignalingOptions = {}
): Signaling {
  const baseWs = wsSignaling(url, {
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? defaultOptionalHandshakeTimeoutMs,
    ...(options.pingIntervalMs !== undefined ? { pingIntervalMs: options.pingIntervalMs } : {}),
    ...(options.encrypt !== undefined ? { encrypt: options.encrypt } : {}),
    ...(options.privateTopic !== undefined ? { privateTopic: options.privateTopic } : {}),
    ...(options.WebSocket !== undefined ? { WebSocket: options.WebSocket } : {}),
    reconnect: false
  })

  return (discovery: Discovery): SignalingSession => {
    let abandoned = false
    let session: SignalingSession | undefined
    session = baseWs({
      ...discovery,
      status(state, reason) {
        if (abandoned) return
        if (state === 'online') {
          discovery.status('online', reason)
        } else {
          abandoned = true
          session?.close()
          discovery.status('closed', reason)
        }
      },
      error(code, message) {
        if (abandoned) return
        if (code === 'decrypt-failed' || code === 'clock-skew') {
          discovery.error?.(code, message)
        }
      }
    })
    if (abandoned) {
      session.close()
    }
    return {
      ...(session.trickle !== undefined ? { trickle: session.trickle } : {}),
      send(to, signal) {
        if (abandoned) return false
        return session.send(to, signal)
      },
      close() {
        abandoned = true
        session.close()
      }
    }
  }
}
