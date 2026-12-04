import {
  isSignal,
  isUuid,
  namespaceHash,
  type Discovery,
  type Signal,
  type Signaling
} from './signaling.js'

export interface WsSignalingOptions {
  /** Automatically reconnect with jittered backoff when disconnected. @default true */
  reconnect?: boolean
  /** Maximum time in milliseconds to wait for WebSocket open before retrying/failing. @default 10000 */
  handshakeTimeoutMs?: number
  /** Interval in milliseconds for client keepalive pings (`{ type: 'ping' }`). @default 25000 */
  pingIntervalMs?: number
}

const maxFrameBytes = 128 * 1024
const maxPeers = 256
const defaultHandshakeTimeoutMs = 10_000
const defaultPingIntervalMs = 25_000

/**
 * Connect peers through a WebSocket signaling server (`ws://` or `wss://`).
 * Rooms are isolated by a hash of `(appId, room, password)` so raw passwords are never sent.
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

  return (discovery: Discovery) => {
    const roomKey = namespaceHash(
      discovery.appId +
        ':' +
        discovery.room +
        (discovery.password !== undefined ? ':' + discovery.password : '')
    )
    const knownPeers = new Set<string>()
    let ws: WebSocket | undefined
    let closed = false
    let reportedOnline = false
    let reportedOffline = false
    let awaitingPong = false
    let attempt = 0
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = () => {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
      clearInterval(pingTimer)
      pingTimer = undefined
    }

    const sendJson = (payload: unknown): boolean => {
      if (closed || !ws || ws.readyState !== WebSocket.OPEN) return false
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
      if (closed) return
      clearTimers()
      let socket: WebSocket
      try {
        socket = new WebSocket(normalizedUrl)
      } catch {
        reportOffline('WebSocket signaling connection failed')
        scheduleReconnect()
        return
      }
      ws = socket
      awaitingPong = false
      let settled = false

      handshakeTimer = setTimeout(() => {
        if (closed || ws !== socket || settled) return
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
        if (msg.type === 'roster' && Array.isArray(msg.peers)) {
          knownPeers.clear()
          for (const id of msg.peers) {
            if (isUuid(id) && id !== discovery.self) {
              knownPeers.add(id)
              if (knownPeers.size >= maxPeers) break
            }
          }
          discovery.roster([...knownPeers])
        } else if (
          msg.type === 'signal' &&
          isUuid(msg.from) &&
          msg.from !== discovery.self &&
          isSignal(msg.signal)
        ) {
          if (!knownPeers.has(msg.from)) {
            if (knownPeers.size >= maxPeers) {
              const oldest = knownPeers.values().next().value
              if (oldest !== undefined) knownPeers.delete(oldest)
            }
            knownPeers.add(msg.from)
            discovery.roster([...knownPeers])
          }
          discovery.receive(msg.from, msg.signal)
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

      socket.onclose = () => {
        if (ws !== socket) return
        ws = undefined
        clearTimers()
        if (closed) return
        const reason = settled
          ? 'WebSocket signaling disconnected'
          : 'WebSocket signaling connection failed'
        reportOffline(reason)
        scheduleReconnect()
      }
    }

    // Defer initial connect so synchronous errors never fire before callers attach listeners.
    queueMicrotask(connect)

    return {
      trickle: true,
      send(to: string, signal: Signal) {
        return sendJson({ type: 'signal', to, signal })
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
          if (current.readyState === WebSocket.OPEN) {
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
