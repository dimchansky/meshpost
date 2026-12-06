import { createChannel, isValidCodec, jsonCodec, type Codec } from './channel.js'
import { bindAbort } from './listeners.js'
import { bindRoomLifecycle, isRoomClosed, type ListenOptions, type Room } from './room.js'

/** Structured failure reason on an `RpcError` rejected by `rpc.call()`. */
export type RpcErrorCode =
  | 'timeout'
  | 'aborted'
  | 'disconnected'
  | 'unavailable'
  | 'busy'
  | 'too-large'
  | 'unhandled'
  | 'remote-error'
  | 'closed'

/** Error rejected by `rpc.call()` with a structured `code` and target `peerId`. */
export class RpcError extends Error {
  readonly code: RpcErrorCode
  readonly peerId: string

  constructor(code: RpcErrorCode, peerId: string, message: string) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.peerId = peerId
  }
}

export interface RpcOptions<Req = unknown, Res = unknown> {
  /** Default timeout in milliseconds per outgoing `call()`. @default 10000 */
  timeoutMs?: number
  /** Codec used to encode/decode request payloads. @default jsonCodec() */
  requestCodec?: Codec<Req>
  /** Codec used to encode/decode response payloads. @default jsonCodec() */
  responseCodec?: Codec<Res>
  /** Maximum simultaneous pending outgoing calls across peers (`1..4096`). @default 256 */
  maxPendingCalls?: number
  /** Maximum simultaneous in-flight incoming handler executions per peer (`1..256`). @default 16 */
  maxConcurrentPerPeer?: number
}

export interface RpcCallOptions {
  /** Per-call timeout override in milliseconds (`1..2147483647`). */
  timeoutMs?: number
  /** Optional AbortSignal to cancel waiting for the response. */
  signal?: AbortSignal
}

/** Typed request-response RPC endpoint multiplexed over a reliable named `Channel`. */
export interface RpcEndpoint<Req = unknown, Res = unknown> {
  /** Logical channel name used by this RPC endpoint. */
  readonly name: string
  /** Send a typed request to `peerId` and await its typed response. */
  call(peerId: string, request: Req, options?: RpcCallOptions): Promise<Res>
  /**
   * Register the request handler for this RPC endpoint (at most one active handler at a time).
   * Returns an idempotent unsubscribe function that removes this handler.
   */
  handle(
    fn: (from: string, request: Req) => Res | Promise<Res>,
    options?: ListenOptions
  ): () => void
  /** Reject all pending outgoing calls with `'closed'` and detach internal room listeners. */
  close(): void
}

const opReq = 0x01
const opResOk = 0x02
const opResErr = 0x03

const errUnhandled = 1
const errRemote = 2
const errTooLarge = 3
const errBusy = 4

const headerBytes = 5
const errHeaderBytes = 6
const maxRpcErrorBytes = 256
const maxTimeoutMs = 2_147_483_647
const defaultTimeoutMs = 10_000
const defaultMaxPendingCalls = 256
const defaultMaxConcurrentPerPeer = 16

const encoder = new TextEncoder()
const strictDecoder = new TextDecoder('utf-8', { fatal: true })
const controlCharsPattern = /[\x00-\x1f\x7f]/g

interface PendingCall<Res> {
  readonly peerId: string
  readonly resolve: (value: Res) => void
  readonly reject: (reason: unknown) => void
  readonly cleanup: () => void
}

interface ActiveHandler<Req, Res> {
  readonly fn: (from: string, request: Req) => Res | Promise<Res>
  readonly once: boolean
  readonly off: () => void
}

function sanitizeErrorText(raw: string, fallback: string): string {
  const cleaned = raw.replace(controlCharsPattern, ' ').trim()
  return cleaned.length > 0 ? cleaned : fallback
}

function encodeTruncatedUtf8(text: string, maxBytes: number): Uint8Array {
  const buf = new Uint8Array(maxBytes)
  const { written } = encoder.encodeInto(text, buf)
  return buf.subarray(0, written)
}

function buildPayloadFrame(opcode: number, reqId: number, body: Uint8Array): Uint8Array {
  const frame = new Uint8Array(headerBytes + body.byteLength)
  frame[0] = opcode
  new DataView(frame.buffer).setUint32(1, reqId >>> 0)
  frame.set(body, headerBytes)
  return frame
}

function buildErrorFrame(reqId: number, errKind: number, message: string): Uint8Array {
  const safeText = sanitizeErrorText(message, 'Remote RPC error')
  const msgBytes = encodeTruncatedUtf8(safeText, maxRpcErrorBytes)
  const frame = new Uint8Array(errHeaderBytes + msgBytes.byteLength)
  frame[0] = opResErr
  new DataView(frame.buffer).setUint32(1, reqId >>> 0)
  frame[5] = errKind
  frame.set(msgBytes, errHeaderBytes)
  return frame
}

function decodeErrorMessage(bytes: Uint8Array, fallback: string): string {
  const slice = bytes.subarray(
    errHeaderBytes,
    Math.min(bytes.byteLength, errHeaderBytes + maxRpcErrorBytes)
  )
  if (slice.byteLength === 0) return fallback
  try {
    return sanitizeErrorText(strictDecoder.decode(slice), fallback)
  } catch {
    return fallback
  }
}

function mapErrKind(errKind: number): { code: RpcErrorCode; fallback: string } {
  switch (errKind) {
    case errUnhandled:
      return { code: 'unhandled', fallback: 'No RPC handler registered on remote peer' }
    case errTooLarge:
      return { code: 'too-large', fallback: 'RPC response exceeded 16 KiB packet limit' }
    case errBusy:
      return { code: 'busy', fallback: 'Remote peer RPC concurrency limit exceeded' }
    default:
      return { code: 'remote-error', fallback: 'Remote RPC handler failed' }
  }
}

/**
 * Create a lightweight reliable request-response RPC endpoint over a named `Channel`.
 * Automatically handles correlation IDs, `timeoutMs`, `AbortSignal`, `onPeerLeave` cancellation,
 * peer-scoped anti-spoofing, and immediate error propagation (`'unhandled'`, `'busy'`, `'too-large'`, `'remote-error'`).
 */
export function createRpc<Req = unknown, Res = unknown>(
  room: Room,
  name: string,
  options: RpcOptions<Req, Res> = {}
): RpcEndpoint<Req, Res> {
  if (
    !room ||
    typeof room !== 'object' ||
    typeof room.onPeerLeave !== 'function' ||
    !Array.isArray(room.peers)
  ) {
    throw new TypeError('Invalid room')
  }
  const defaultTimeout = options.timeoutMs ?? defaultTimeoutMs
  if (
    !Number.isSafeInteger(defaultTimeout) ||
    defaultTimeout <= 0 ||
    defaultTimeout > maxTimeoutMs
  ) {
    throw new RangeError('Invalid RPC timeoutMs')
  }
  const maxPendingCalls = options.maxPendingCalls ?? defaultMaxPendingCalls
  if (!Number.isSafeInteger(maxPendingCalls) || maxPendingCalls < 1 || maxPendingCalls > 4096) {
    throw new RangeError('maxPendingCalls must be an integer between 1 and 4096')
  }
  const maxConcurrentPerPeer = options.maxConcurrentPerPeer ?? defaultMaxConcurrentPerPeer
  if (
    !Number.isSafeInteger(maxConcurrentPerPeer) ||
    maxConcurrentPerPeer < 1 ||
    maxConcurrentPerPeer > 256
  ) {
    throw new RangeError('maxConcurrentPerPeer must be an integer between 1 and 256')
  }

  const requestCodec: Codec<Req> =
    options.requestCodec !== undefined ? options.requestCodec : jsonCodec<Req>()
  const responseCodec: Codec<Res> =
    options.responseCodec !== undefined ? options.responseCodec : jsonCodec<Res>()
  if (!isValidCodec<Req>(requestCodec)) throw new TypeError('Invalid requestCodec')
  if (!isValidCodec<Res>(responseCodec)) throw new TypeError('Invalid responseCodec')

  const channel = createChannel(room, name, { delivery: 'reliable' })
  const pending = new Map<number, PendingCall<Res>>()
  const inFlightByPeer = new Map<string, number>()
  let activeHandler: ActiveHandler<Req, Res> | undefined
  let nextReqId = (Math.random() * 0xffff_ffff) >>> 0

  const allocateReqId = (): number => {
    for (let i = 0; i <= maxPendingCalls; i++) {
      nextReqId = (nextReqId + 1) >>> 0
      if (nextReqId === 0) nextReqId = 1
      if (!pending.has(nextReqId)) return nextReqId
    }
    return 1
  }

  const settlePending = (reqId: number, fn: (entry: PendingCall<Res>) => void) => {
    const entry = pending.get(reqId)
    if (!entry) return
    pending.delete(reqId)
    entry.cleanup()
    fn(entry)
  }

  const lifecycle = bindRoomLifecycle(room, () => {
    if (activeHandler) {
      const h = activeHandler
      activeHandler = undefined
      h.off()
    }
    for (const [reqId] of [...pending]) {
      settlePending(reqId, (entry) => {
        entry.reject(new RpcError('closed', entry.peerId, 'RPC endpoint is closed'))
      })
    }
  })

  const sendErrorBestEffort = (to: string, reqId: number, errKind: number, message: string) => {
    if (lifecycle.isClosed() || isRoomClosed(room)) return
    try {
      channel.send(buildErrorFrame(reqId, errKind, message), { to })
    } catch {
      // Room closed concurrently; ignore.
    }
  }

  if (!lifecycle.isClosed()) {
    const internalListen: ListenOptions = { signal: lifecycle.signal }

    room.onPeerLeave((peerId) => {
      if (isRoomClosed(room)) {
        lifecycle.close()
        return
      }
      for (const [reqId, entry] of [...pending]) {
        if (entry.peerId === peerId) {
          settlePending(reqId, (item) => {
            item.reject(
              new RpcError('disconnected', peerId, 'Peer disconnected before RPC completed')
            )
          })
        }
      }
    }, internalListen)

    channel.onPacket((from, bytes) => {
      if (lifecycle.isClosed() || bytes.byteLength < headerBytes) return
      const opcode = bytes[0]!
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const reqId = view.getUint32(1)
      if (reqId === 0) return

      if (opcode === opReq) {
        const handler = activeHandler
        if (!handler) {
          sendErrorBestEffort(from, reqId, errUnhandled, 'No RPC handler registered')
          return
        }
        const currentInFlight = inFlightByPeer.get(from) ?? 0
        if (currentInFlight >= maxConcurrentPerPeer) {
          sendErrorBestEffort(from, reqId, errBusy, 'Peer RPC concurrency limit exceeded')
          return
        }
        let decodedReq: Req
        try {
          decodedReq = requestCodec.decode(bytes.subarray(headerBytes))
        } catch {
          sendErrorBestEffort(from, reqId, errRemote, 'Invalid RPC request')
          return
        }
        if (handler.once) handler.off()

        inFlightByPeer.set(from, currentInFlight + 1)
        void (async () => {
          try {
            const result = await handler.fn(from, decodedReq)
            if (lifecycle.isClosed() || isRoomClosed(room) || !room.peers.includes(from)) return
            let encodedRes: Uint8Array
            try {
              encodedRes = responseCodec.encode(result)
              if (!(encodedRes instanceof Uint8Array)) {
                throw new TypeError('responseCodec.encode() must return a Uint8Array')
              }
            } catch {
              sendErrorBestEffort(from, reqId, errRemote, 'Failed to encode RPC response')
              return
            }
            const status = channel
              .send(buildPayloadFrame(opResOk, reqId, encodedRes), { to: from })
              .get(from)
            if (status === 'too-large') {
              sendErrorBestEffort(
                from,
                reqId,
                errTooLarge,
                'RPC response exceeded 16 KiB packet limit'
              )
            }
          } catch (error) {
            if (lifecycle.isClosed() || isRoomClosed(room) || !room.peers.includes(from)) return
            const rawMsg =
              error instanceof Error && error.message ? error.message : 'Remote RPC handler failed'
            sendErrorBestEffort(from, reqId, errRemote, rawMsg)
          } finally {
            const next = (inFlightByPeer.get(from) ?? 1) - 1
            if (next <= 0) inFlightByPeer.delete(from)
            else inFlightByPeer.set(from, next)
          }
        })()
      } else if (opcode === opResOk) {
        const entry = pending.get(reqId)
        if (!entry || entry.peerId !== from) return
        let decodedRes: Res
        try {
          decodedRes = responseCodec.decode(bytes.subarray(headerBytes))
        } catch {
          settlePending(reqId, (item) => {
            item.reject(new RpcError('remote-error', from, 'Invalid RPC response'))
          })
          return
        }
        settlePending(reqId, (item) => item.resolve(decodedRes))
      } else if (opcode === opResErr) {
        if (bytes.byteLength < errHeaderBytes) return
        const entry = pending.get(reqId)
        if (!entry || entry.peerId !== from) return
        const { code, fallback } = mapErrKind(bytes[5]!)
        const message = decodeErrorMessage(bytes, fallback)
        settlePending(reqId, (item) => item.reject(new RpcError(code, from, message)))
      }
    }, internalListen)
  }

  return {
    name: channel.name,
    call(peerId, request, callOptions = {}) {
      if (typeof peerId !== 'string' || peerId.length === 0) {
        return Promise.reject(new TypeError('Invalid target peerId'))
      }
      const timeoutMs = callOptions.timeoutMs ?? defaultTimeout
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > maxTimeoutMs) {
        return Promise.reject(new RangeError('Invalid RPC timeoutMs'))
      }
      if (lifecycle.isClosed() || isRoomClosed(room)) {
        lifecycle.close()
        return Promise.reject(new RpcError('closed', peerId, 'RPC endpoint is closed'))
      }
      const signal = callOptions.signal
      if (signal?.aborted) {
        return Promise.reject(new RpcError('aborted', peerId, 'RPC call was aborted'))
      }
      if (pending.size >= maxPendingCalls) {
        return Promise.reject(new RpcError('busy', peerId, 'Too many pending RPC calls'))
      }

      let reqBytes: Uint8Array
      try {
        reqBytes = requestCodec.encode(request)
        if (!(reqBytes instanceof Uint8Array)) {
          throw new TypeError('requestCodec.encode() must return a Uint8Array')
        }
      } catch (error) {
        return Promise.reject(error)
      }

      const reqId = allocateReqId()
      const frame = buildPayloadFrame(opReq, reqId, reqBytes)

      return new Promise<Res>((resolve, reject) => {
        const onAbort = () => {
          settlePending(reqId, (item) => {
            item.reject(new RpcError('aborted', peerId, 'RPC call was aborted'))
          })
        }
        const timer = setTimeout(() => {
          settlePending(reqId, (item) => {
            item.reject(new RpcError('timeout', peerId, `RPC call timed out after ${timeoutMs}ms`))
          })
        }, timeoutMs)

        let unbindAbort: (() => void) | undefined
        pending.set(reqId, {
          peerId,
          resolve,
          reject,
          cleanup() {
            clearTimeout(timer)
            unbindAbort?.()
          }
        })
        unbindAbort = bindAbort(signal, onAbort)

        let sendStatus: string | undefined
        try {
          sendStatus = channel.send(frame, { to: peerId }).get(peerId)
        } catch {
          sendStatus = 'closed'
        }

        if (sendStatus === 'closed') {
          settlePending(reqId, (item) => {
            item.reject(new RpcError('closed', peerId, 'RPC endpoint is closed'))
          })
        } else if (
          sendStatus === 'unavailable' ||
          sendStatus === 'busy' ||
          sendStatus === 'too-large'
        ) {
          const status = sendStatus
          settlePending(reqId, (item) => {
            item.reject(new RpcError(status, peerId, `RPC request send failed (${status})`))
          })
        } else if (sendStatus !== 'accepted') {
          settlePending(reqId, (item) => {
            item.reject(new RpcError('unavailable', peerId, 'Peer is unavailable'))
          })
        }
      })
    },
    handle(fn, listenOptions) {
      if (typeof fn !== 'function') throw new TypeError('Expected an RPC handler function')
      const signal = listenOptions?.signal
      if (lifecycle.isClosed() || isRoomClosed(room) || signal?.aborted) return () => {}
      if (activeHandler) {
        throw new Error(`RPC handler already registered for channel "${channel.name}"`)
      }
      let removed = false
      let unbindAbort: (() => void) | undefined
      const entry: ActiveHandler<Req, Res> = {
        fn,
        once: Boolean(listenOptions?.once),
        off() {
          if (removed) return
          removed = true
          unbindAbort?.()
          if (activeHandler === entry) activeHandler = undefined
        }
      }
      activeHandler = entry
      unbindAbort = bindAbort(signal, entry.off)
      return entry.off
    },
    close: lifecycle.close
  }
}
