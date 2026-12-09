import { privateRoomKeyPrefix } from './limits.js'
import { createReplayGuard, fromBase64Url, acquireRoomCrypto, toBase64Url } from './crypto.js'
import { createErrorThrottle } from './presence.js'
import { createSignalCipher } from './signal-cipher.js'
import {
  normalizeWsRelayUrl,
  resolveSessionPassword,
  resolveSessionWebSocket,
  safeCloseSocket,
  startKeyDerivation,
  validateCommonSignalingOptions
} from './relay-core.js'
import {
  maxDecryptQueueDepth,
  maxEncryptQueueDepth,
  reconnectDelayMs,
  validatePositiveTimeout,
  wsReconnectBackoff
} from './limits.js'
import {
  isSignal,
  isUuid,
  namespaceHash,
  type Discovery,
  type Signal,
  type Signaling,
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
   * Derive the WebSocket room key cryptographically from the room `password` so room membership is
   * isolated on the server. Defaults to `true` when `joinRoom(..., { password })` is set, and
   * `false` for open rooms. Set `false` explicitly to keep a room-name-derived key (enabling
   * `'decrypt-failed'` wrong-password detection while keeping AES-256-GCM encryption mandatory).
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
   * Derive the WebSocket room key cryptographically from the room `password` so room membership is
   * isolated on the server. Defaults to `true` when `joinRoom(..., { password })` is set, and
   * `false` for open rooms. Set `false` explicitly to keep a room-name-derived key (enabling
   * `'decrypt-failed'` wrong-password detection while keeping AES-256-GCM encryption mandatory).
   */
  privateTopic?: boolean
  /** Optional custom `WebSocket` constructor for headless runtimes or custom transports. */
  WebSocket?: WebSocketConstructor
}

const wsOpen = 1
const defaultOptionalHandshakeTimeoutMs = 4_000
const maxFrameBytes = 128 * 1024
const maxPeers = 256
/** Roster frames are dropped while this many decrypts are already queued (slack over the cap). */
const maxQueuedRecv = maxDecryptQueueDepth + 8
const defaultHandshakeTimeoutMs = 10_000
const defaultPingIntervalMs = 25_000
const errorCloseFallbackMs = 2_000

function createWsSignaling(url: string, options: WsSignalingOptions, optional: boolean): Signaling {
  const normalizedUrl = normalizeWsRelayUrl(
    url,
    'Invalid WebSocket signaling URL',
    'WebSocket signaling URL must use ws: or wss:'
  )
  const shouldReconnect = optional ? false : (options.reconnect ?? true)
  const handshakeTimeoutMs =
    options.handshakeTimeoutMs ??
    (optional ? defaultOptionalHandshakeTimeoutMs : defaultHandshakeTimeoutMs)
  validatePositiveTimeout(handshakeTimeoutMs, 'Invalid WebSocket handshake timeout')
  const pingIntervalMs = options.pingIntervalMs ?? defaultPingIntervalMs
  validatePositiveTimeout(pingIntervalMs, 'Invalid WebSocket ping interval')
  validateCommonSignalingOptions(options)

  return (discovery: Discovery) => {
    const WsCtor = resolveSessionWebSocket(options.WebSocket)
    const { useEncryption, privateTopic } = resolveSessionPassword(
      discovery.password,
      options.privateTopic
    )

    const baseScope = discovery.appId + ':' + discovery.room
    let roomKey = privateTopic ? '' : namespaceHash(baseScope)

    const knownPeers = new Set<string>()
    const replayGuard = createReplayGuard()
    const emitError = createErrorThrottle((code, message) => discovery.error?.(code, message))
    let ws: WebSocket | undefined
    let closed = false
    let reportedOnline = false
    let reportedOffline = false
    let awaitingPong = false
    let attempt = 0
    let pendingSendCount = 0
    let pendingSignalRecvCount = 0
    let pendingTotalRecvCount = 0
    let sendChain: Promise<void> = Promise.resolve()
    let recvChain: Promise<void> = Promise.resolve()
    const cryptoLease = useEncryption ? acquireRoomCrypto(discovery) : undefined
    const roomCrypto = cryptoLease?.roomCrypto
    const keysPromise = roomCrypto ? roomCrypto.deriveTransportKeys('ws') : undefined
    const aeadKeyPromise = keysPromise?.then((keys) => keys.aeadKey)
    // Derivation failures are reported through startKeyDerivation below.
    void aeadKeyPromise?.catch(() => {})

    let handshakeTimer: ReturnType<typeof setTimeout> | undefined
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    // After an 'error' on an open socket: closes it if its 'close' (and code) never follows.
    let errorCloseTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = () => {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
      clearTimeout(errorCloseTimer)
      errorCloseTimer = undefined
      clearInterval(pingTimer)
      pingTimer = undefined
    }

    const emitDecryptFailed = (message: string) => emitError('decrypt-failed', message)
    const cipher = createSignalCipher({
      self: discovery.self,
      keyPromise: aeadKeyPromise,
      replayGuard,
      onClockSkew: () =>
        emitError(
          'clock-skew',
          'WebSocket signaling message rejected due to system clock skew (>60s)'
        )
    })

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
      if (optional) {
        closed = true
        clearTimers()
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        const current = ws
        ws = undefined
        safeCloseSocket(current)
        cryptoLease?.release()
        discovery.status('closed', reason)
        return
      }
      if (reportedOnline || !reportedOffline) {
        reportedOnline = false
        reportedOffline = true
        discovery.status('offline', reason)
        discovery.error?.('signaling-error', reason)
      }
    }

    const scheduleReconnect = () => {
      if (closed || !shouldReconnect || reconnectTimer) return
      const delay = reconnectDelayMs(attempt++, wsReconnectBackoff)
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
        safeCloseSocket(socket)
        // Do not wait for the socket to confirm: a connection stuck in CONNECTING may never fire
        // 'close' or 'error', which would leave signaling offline with no reconnect scheduled.
        handleClosed(undefined)
      }, handshakeTimeoutMs)

      socket.onopen = () => {
        if (closed || ws !== socket) {
          safeCloseSocket(socket)
          return
        }
        settled = true
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
        attempt = 0
        awaitingPong = false
        if (!sendJson({ type: 'join', room: roomKey, id: discovery.self })) {
          safeCloseSocket(socket)
          return
        }
        if (!reportedOnline) {
          reportedOnline = true
          reportedOffline = false
          discovery.status('online')
        }
        pingTimer = setInterval(() => {
          if (closed || ws !== socket) return
          if (useEncryption) cipher.prune()
          if (awaitingPong) {
            safeCloseSocket(socket)
            return
          }
          awaitingPong = true
          if (!sendJson({ type: 'ping' })) {
            safeCloseSocket(socket)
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
          if (pendingTotalRecvCount >= maxQueuedRecv) return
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
          if (msg.signal !== undefined) {
            emitDecryptFailed('Received malformed WebSocket signaling message')
            return
          }
          const boxed = fromBase64Url(msg.box)
          if (!boxed) {
            emitDecryptFailed('Failed to decode encrypted WebSocket signaling message')
            return
          }
          if (pendingSignalRecvCount >= maxDecryptQueueDepth) return
          const from = msg.from
          const targetSocket = socket
          pendingSignalRecvCount++
          pendingTotalRecvCount++
          recvChain = recvChain
            .then(async () => {
              if (closed || ws !== targetSocket) return
              const key = await cipher.getKey()
              if (!key || closed || ws !== targetSocket) return
              const env = await cipher.openObject(key, boxed, {
                transport: 'ws',
                roomKey,
                from,
                to: discovery.self
              })
              if (closed || ws !== targetSocket) return
              if (!env) {
                emitDecryptFailed('Failed to decrypt WebSocket signaling message')
                return
              }
              if (cipher.checkReplay(from, env) !== 'ok') return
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

      // Before open: browsers follow a failed connection with 'close', but Node's built-in WebSocket
      // does not (and close() while connecting re-fires 'error'), so the error is the close itself.
      // After open: 'close' (with the server's code, e.g. 1011) follows; wait for it, with a fallback.
      socket.onerror = () => {
        if (ws !== socket) return
        socket.onerror = null
        if (!settled) {
          safeCloseSocket(socket)
          handleClosed(undefined)
          return
        }
        errorCloseTimer = setTimeout(() => {
          errorCloseTimer = undefined
          if (ws !== socket) return
          safeCloseSocket(socket)
          handleClosed(undefined)
        }, errorCloseFallbackMs)
      }

      socket.onclose = (event) => handleClosed(event)

      function handleClosed(event: { readonly code?: unknown } | undefined) {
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

    startKeyDerivation({
      keysPromise,
      privateTopic,
      isClosed: () => closed,
      onResolvedKey: cipher.setResolvedKey,
      onPrivateKeys(keys) {
        roomKey = privateRoomKeyPrefix + keys.privateId
      },
      onConnect: connect,
      onError() {
        reportOffline('WebSocket signaling key derivation failed')
        safeCloseSocket(ws)
      }
    })

    return {
      trickle: true,
      send(to: string, signal: Signal) {
        if (!useEncryption) return sendJson({ type: 'signal', to, signal })
        if (closed || !ws || ws.readyState !== wsOpen || pendingSendCount >= maxEncryptQueueDepth) {
          return false
        }
        const targetSocket = ws
        const mid = cipher.nextMid()
        const ts = Date.now()
        pendingSendCount++
        sendChain = sendChain
          .then(async () => {
            if (closed || ws !== targetSocket || targetSocket.readyState !== wsOpen) return
            const key = await cipher.getKey()
            if (!key || closed || ws !== targetSocket || targetSocket.readyState !== wsOpen) return
            const boxed = await cipher.sealObject(
              key,
              { mid, ts, signal },
              { transport: 'ws', roomKey, from: discovery.self, to }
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
          safeCloseSocket(current)
        }
        cryptoLease?.release()
      }
    }
  }
}

/**
 * Connect peers through a WebSocket signaling server (`ws://` or `wss://`).
 * When a room `password` is set, SDP and ICE payloads are end-to-end encrypted with AES-256-GCM by default.
 */
export function wsSignaling(url: string, options: WsSignalingOptions = {}): Signaling {
  return createWsSignaling(url, options, false)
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
  return createWsSignaling(url, options, true)
}
