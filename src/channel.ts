import { bindAbort } from './listeners.js'
import {
  isRoomClosed,
  onRoomClose,
  type Delivery,
  type ListenOptions,
  type Room,
  type SendResult
} from './room.js'

export interface ChannelOptions {
  /** Delivery mode for this logical channel. @default 'unreliable' */
  delivery?: Delivery
}

export interface ChannelSendOptions {
  /** Optional target peer ID. Omit to broadcast to all connected peers. */
  to?: string
}

/** Named logical message stream multiplexed over a Room's existing data channels. */
export interface Channel {
  /** Logical channel name (1-64 UTF-8 bytes). */
  readonly name: string
  /** Delivery mode configured for this channel. */
  readonly delivery: Delivery
  /** Send a binary packet on this named channel synchronously. Returns a per-recipient result map. */
  send(bytes: Uint8Array, options?: ChannelSendOptions): ReadonlyMap<string, SendResult>
  /** Subscribe to packets sent to this channel name. Returns an unsubscribe function. */
  onPacket(fn: (from: string, bytes: Uint8Array) => void, options?: ListenOptions): () => void
}

/** Synchronous serializer/deserializer pair for `createCodecChannel()` and `createRpc()`. */
export interface Codec<T> {
  /** Encode a value into a binary `Uint8Array`. */
  encode(value: T): Uint8Array
  /** Decode (and optionally validate) a binary `Uint8Array` into `T`. Throw on malformed input. */
  decode(bytes: Uint8Array): T
}

/** Named logical message stream with typed synchronous `send()` and validated `onMessage()`. */
export interface CodecChannel<T> {
  /** Logical channel name (1-64 UTF-8 bytes). */
  readonly name: string
  /** Delivery mode configured for this channel. */
  readonly delivery: Delivery
  /** Encode and send a typed value synchronously. Returns a per-recipient result map. */
  send(value: T, options?: ChannelSendOptions): ReadonlyMap<string, SendResult>
  /** Subscribe to decoded, validated values on this channel. Malformed incoming frames are ignored. */
  onMessage(fn: (from: string, value: T) => void, options?: ListenOptions): () => void
}

const encoder = new TextEncoder()
const strictDecoder = new TextDecoder('utf-8', { fatal: true })
const maxNameBytes = 64

interface SubEntry {
  readonly fn: (from: string, bytes: Uint8Array) => void
  readonly once: boolean
  readonly off: () => void
}

interface ModeTable {
  readonly byName: Map<string, Set<SubEntry>>
  readonly lengthCounts: Uint32Array
}

interface ChannelRouter {
  subscribe(
    delivery: Delivery,
    name: string,
    nameLen: number,
    fn: (from: string, bytes: Uint8Array) => void,
    options?: ListenOptions
  ): () => void
}

const routers = new WeakMap<Room, ChannelRouter>()

function createModeTable(): ModeTable {
  return {
    byName: new Map(),
    lengthCounts: new Uint32Array(maxNameBytes + 1)
  }
}

function getRouter(room: Room): ChannelRouter {
  let router = routers.get(room)
  if (router) return router

  const unreliable = createModeTable()
  const reliable = createModeTable()
  let activeSubs = 0
  let offRoomPacket: (() => void) | undefined
  let offRoomClose: (() => void) | undefined

  const detachIfIdle = () => {
    if (activeSubs === 0 && offRoomPacket) {
      const stopPacket = offRoomPacket
      const stopClose = offRoomClose
      offRoomPacket = undefined
      offRoomClose = undefined
      stopPacket()
      stopClose?.()
    }
  }

  const dispatch = (from: string, bytes: Uint8Array, mode: Delivery) => {
    const table = mode === 'reliable' ? reliable : unreliable
    if (table.byName.size === 0 || bytes.byteLength < 2) return
    const len = bytes[0]!
    if (
      len === 0 ||
      len > maxNameBytes ||
      bytes.byteLength < 1 + len ||
      table.lengthCounts[len] === 0
    ) {
      return
    }
    let channelName: string
    try {
      channelName = strictDecoder.decode(bytes.subarray(1, 1 + len))
    } catch {
      return
    }
    const subs = table.byName.get(channelName)
    if (!subs || subs.size === 0) return
    const payload = bytes.subarray(1 + len)
    for (const entry of [...subs]) {
      if (!subs.has(entry)) continue
      if (entry.once) entry.off()
      try {
        entry.fn(from, payload)
      } catch (error) {
        globalThis.reportError?.(error)
      }
    }
  }

  const clearAll = () => {
    for (const table of [unreliable, reliable]) {
      for (const subs of [...table.byName.values()]) {
        for (const entry of [...subs]) entry.off()
      }
      table.byName.clear()
      table.lengthCounts.fill(0)
    }
    activeSubs = 0
    detachIfIdle()
  }

  const ensureAttached = () => {
    if (offRoomPacket) return
    offRoomPacket = room.onPacket(dispatch)
    offRoomClose = onRoomClose(room, clearAll)
  }

  router = {
    subscribe(delivery, name, nameLen, fn, options) {
      if (typeof fn !== 'function') throw new TypeError('Expected a listener function')
      const signal = options?.signal
      if (signal?.aborted || isRoomClosed(room)) return () => {}

      ensureAttached()
      if (isRoomClosed(room)) {
        clearAll()
        return () => {}
      }

      const table = delivery === 'reliable' ? reliable : unreliable
      let subs = table.byName.get(name)
      if (!subs) {
        subs = new Set()
        table.byName.set(name, subs)
        table.lengthCounts[nameLen] = (table.lengthCounts[nameLen] ?? 0) + 1
      }

      let removed = false
      let unbindAbort: (() => void) | undefined
      const entry: SubEntry = {
        fn,
        once: Boolean(options?.once),
        off() {
          if (removed) return
          removed = true
          unbindAbort?.()
          const current = table.byName.get(name)
          if (current?.delete(entry)) {
            activeSubs = Math.max(0, activeSubs - 1)
            if (current.size === 0) {
              table.byName.delete(name)
              const prevLenCount = table.lengthCounts[nameLen] ?? 0
              table.lengthCounts[nameLen] = prevLenCount > 0 ? prevLenCount - 1 : 0
            }
          }
          detachIfIdle()
        }
      }

      subs.add(entry)
      activeSubs++
      unbindAbort = bindAbort(signal, entry.off)
      return entry.off
    }
  }

  routers.set(room, router)
  return router
}

/** @internal */
export function isValidCodec<T>(value: unknown): value is Codec<T> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as Codec<T>).encode === 'function' &&
    typeof (value as Codec<T>).decode === 'function'
  )
}

/** Zero-copy identity codec for raw `Uint8Array` payloads. */
export const binaryCodec: Codec<Uint8Array> = Object.freeze({
  encode(value: Uint8Array): Uint8Array {
    if (!(value instanceof Uint8Array)) throw new TypeError('Expected a Uint8Array')
    return value
  },
  decode(bytes: Uint8Array): Uint8Array {
    return bytes
  }
})

/** Strict UTF-8 string codec (rejects invalid UTF-8 byte sequences on `decode`). */
export const textCodec: Codec<string> = Object.freeze({
  encode(value: string): Uint8Array {
    if (typeof value !== 'string') throw new TypeError('Expected a string')
    return encoder.encode(value)
  },
  decode(bytes: Uint8Array): string {
    return strictDecoder.decode(bytes)
  }
})

/**
 * Create a UTF-8 JSON codec with optional runtime schema validation.
 * Pass a TypeScript type guard (`(v): v is MyType => ...`) to infer `Codec<MyType>` automatically.
 */
export function jsonCodec<T>(validate: (value: unknown) => value is T): Codec<T>
export function jsonCodec<T = unknown>(validate?: (value: unknown) => boolean): Codec<T>
export function jsonCodec<T = unknown>(validate?: (value: unknown) => boolean): Codec<T> {
  if (validate !== undefined && typeof validate !== 'function') {
    throw new TypeError('Invalid validator function')
  }
  return Object.freeze({
    encode(value: T): Uint8Array {
      const json = JSON.stringify(value)
      if (json === undefined) throw new TypeError('Value is not JSON-serializable')
      return encoder.encode(json)
    },
    decode(bytes: Uint8Array): T {
      const parsed: unknown = JSON.parse(strictDecoder.decode(bytes))
      if (validate && !validate(parsed)) {
        throw new Error('Invalid JSON payload')
      }
      return parsed as T
    }
  })
}

/**
 * Create a named logical channel multiplexed over a Room's existing data channels.
 * Adds a compact length-prefixed UTF-8 header (`[len, ...nameBytes, ...payload]`)
 * without opening additional WebRTC RTCDataChannels, and dispatches incoming packets
 * in `O(1)` time via a per-Room shared router.
 */
export function createChannel(room: Room, name: string, options: ChannelOptions = {}): Channel {
  if (
    !room ||
    typeof room !== 'object' ||
    typeof room.send !== 'function' ||
    typeof room.onPacket !== 'function'
  ) {
    throw new TypeError('Invalid room')
  }
  if (typeof name !== 'string' || name.length === 0) throw new TypeError('Invalid channel name')
  const nameBytes = encoder.encode(name)
  if (nameBytes.length === 0 || nameBytes.length > maxNameBytes)
    throw new RangeError('Channel name must be 1-64 UTF-8 bytes')
  const delivery = options.delivery ?? 'unreliable'
  if (delivery !== 'unreliable' && delivery !== 'reliable')
    throw new TypeError('Invalid delivery mode')

  const prefix = new Uint8Array(1 + nameBytes.length)
  prefix[0] = nameBytes.length
  prefix.set(nameBytes, 1)
  const router = getRouter(room)

  return {
    name,
    delivery,
    send(bytes, sendOptions = {}) {
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a Uint8Array')
      const framed = new Uint8Array(prefix.length + bytes.byteLength)
      framed.set(prefix, 0)
      framed.set(bytes, prefix.length)
      return room.send(
        framed,
        sendOptions.to === undefined ? { delivery } : { to: sendOptions.to, delivery }
      )
    },
    onPacket(fn, listenOptions) {
      return router.subscribe(delivery, name, nameBytes.length, fn, listenOptions)
    }
  }
}

/**
 * Create a typed logical channel using a synchronous `Codec<T>` (such as `jsonCodec` or `textCodec`).
 * Preserves synchronous `ReadonlyMap<string, SendResult>` backpressure on `send()`, and drops
 * malformed incoming frames without consuming `{ once: true }` subscriptions.
 */
export function createCodecChannel<T>(
  room: Room,
  name: string,
  codec: Codec<T>,
  options: ChannelOptions = {}
): CodecChannel<T> {
  if (!isValidCodec<T>(codec)) throw new TypeError('Invalid codec')
  const channel = createChannel(room, name, options)

  return {
    name: channel.name,
    delivery: channel.delivery,
    send(value, sendOptions = {}) {
      const bytes = codec.encode(value)
      if (!(bytes instanceof Uint8Array)) {
        throw new TypeError('Codec encode() must return a Uint8Array')
      }
      return channel.send(bytes, sendOptions)
    },
    onMessage(fn, listenOptions) {
      if (typeof fn !== 'function') throw new TypeError('Expected a listener function')
      if (listenOptions?.signal?.aborted || isRoomClosed(room)) return () => {}
      const once = Boolean(listenOptions?.once)
      const subOptions = listenOptions?.signal ? { signal: listenOptions.signal } : undefined
      let off = () => {}
      off = channel.onPacket((from, bytes) => {
        let decoded: T
        try {
          decoded = codec.decode(bytes)
        } catch {
          return
        }
        if (once) off()
        fn(from, decoded)
      }, subOptions)
      return off
    }
  }
}
