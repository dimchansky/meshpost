import { createChannel, isValidCodec, jsonCodec, type Codec } from './channel.js'
import {
  isRoomClosed,
  onRoomClose,
  type Delivery,
  type ListenOptions,
  type Room,
  type SendResult
} from './room.js'

/** Reason why a remote peer's `PeerState` changed in `onChange()`. */
export type PeerStateChangeReason = 'set' | 'clear' | 'leave'

export interface PeerStateOptions<T> {
  /**
   * Delivery mode for live `set()` updates (`initial`, `onPeerJoin` hydration, and `clear()` always use `'reliable'`).
   * @default 'reliable'
   */
  delivery?: Delivery
  /** Codec used to encode/decode state values. @default jsonCodec() */
  codec?: Codec<T>
  /**
   * Optional initial local state. Validated synchronously (throws `RangeError` if encoded payload exceeds
   * the 16 KiB packet limit, or `TypeError` if `codec.encode` fails) and broadcast reliably to currently
   * connected and future peers.
   */
  initial?: T
  /** Automatically retry sending the latest state on `room.onDrain` when `send()` returns `'busy'`. @default true */
  coalesce?: boolean
}

/** Single-writer per-peer replicated state store with `u32` ordering, auto-hydration, and `onDrain` coalescing. */
export interface PeerState<T> {
  /** Logical channel name used by this state store. */
  readonly name: string
  /** Delivery mode configured for live `set()` updates. */
  readonly delivery: Delivery
  /** Return your own current local state (`undefined` if never set or cleared). */
  getSelf(): T | undefined
  /** Return a connected remote peer's latest state (`undefined` if unknown, cleared, or disconnected). */
  get(peerId: string): T | undefined
  /** Return a fresh `ReadonlyMap<string, T>` snapshot of all remote peers with active state. */
  getAll(): ReadonlyMap<string, T>
  /**
   * Update your own state and broadcast it synchronously. Returns per-peer `SendResult`.
   * Throws `Error` if closed, `TypeError` if `value === undefined` (use `clear()`),
   * or `RangeError` if the encoded payload exceeds the 16 KiB packet limit.
   */
  set(value: T): ReadonlyMap<string, SendResult>
  /**
   * Clear your own state (`undefined`) and broadcast the removal reliably to connected peers.
   * Throws `Error` if closed.
   */
  clear(): ReadonlyMap<string, SendResult>
  /**
   * Subscribe to remote peer state updates and removals (`next` is `undefined` when cleared or when the peer leaves;
   * inspect `reason` (`'set' | 'clear' | 'leave'`) to distinguish explicit `clear()` from `onPeerLeave`).
   * Returns an idempotent unsubscribe function.
   */
  onChange(
    fn: (
      peerId: string,
      next: T | undefined,
      prev: T | undefined,
      reason: PeerStateChangeReason
    ) => void,
    options?: ListenOptions
  ): () => void
  /** Detach internal room listeners without broadcasting a clear frame (also runs automatically on `room.leave()`). */
  close(): void
}

const opSet = 0x01
const opClear = 0x02
const headerBytes = 5
const maxPacketBytes = 16 * 1024
const encoder = new TextEncoder()

function isNewerSeq(incoming: number, prev: number | undefined): boolean {
  if (prev === undefined) return true
  if (incoming === prev) return false
  return (incoming - prev) >>> 0 < 0x8000_0000
}

function buildSetFrame(seq: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(headerBytes + payload.byteLength)
  frame[0] = opSet
  new DataView(frame.buffer).setUint32(1, seq >>> 0)
  frame.set(payload, headerBytes)
  return frame
}

function buildClearFrame(seq: number): Uint8Array {
  const frame = new Uint8Array(headerBytes)
  frame[0] = opClear
  new DataView(frame.buffer).setUint32(1, seq >>> 0)
  return frame
}

function listeners<T extends unknown[]>() {
  type Entry = { fn: (...args: T) => void; once: boolean; off: () => void }
  const entries = new Set<Entry>()
  let closed = false
  return {
    add(fn: (...args: T) => void, options?: ListenOptions) {
      if (typeof fn !== 'function') throw new TypeError('Expected a listener function')
      const signal = options?.signal
      if (closed || signal?.aborted) return () => {}
      let removed = false
      const entry: Entry = {
        fn,
        once: Boolean(options?.once),
        off() {
          if (removed) return
          removed = true
          entries.delete(entry)
          signal?.removeEventListener('abort', entry.off)
        }
      }
      entries.add(entry)
      signal?.addEventListener('abort', entry.off, { once: true })
      return entry.off
    },
    fire(...args: T) {
      for (const entry of [...entries]) {
        if (!entries.has(entry)) continue
        if (entry.once) entry.off()
        try {
          entry.fn(...args)
        } catch (error) {
          globalThis.reportError?.(error)
        }
      }
    },
    clear() {
      closed = true
      for (const entry of [...entries]) entry.off()
    }
  }
}

/**
 * Create a single-writer per-peer state synchronization store over a named logical channel.
 * Filters out-of-order updates via RFC 1982 `u32` sequence numbers, hydrates state reliably
 * on `room.onPeerJoin`, cleans up on `room.onPeerLeave`, and optionally coalesces `'busy'` updates on `room.onDrain`.
 */
export function createPeerState<T = unknown>(
  room: Room,
  name: string,
  options: PeerStateOptions<T> = {}
): PeerState<T> {
  if (
    !room ||
    typeof room !== 'object' ||
    typeof room.onPeerJoin !== 'function' ||
    typeof room.onPeerLeave !== 'function' ||
    typeof room.onDrain !== 'function' ||
    !Array.isArray(room.peers)
  ) {
    throw new TypeError('Invalid room')
  }
  const delivery = options.delivery ?? 'reliable'
  if (delivery !== 'unreliable' && delivery !== 'reliable') {
    throw new TypeError('Invalid delivery mode')
  }
  const coalesce = options.coalesce ?? true
  if (typeof coalesce !== 'boolean') {
    throw new TypeError('Invalid coalesce option')
  }
  const codec: Codec<T> = options.codec !== undefined ? options.codec : jsonCodec<T>()
  if (!isValidCodec<T>(codec)) throw new TypeError('Invalid codec')

  const reliableChannel = createChannel(room, name, { delivery: 'reliable' })
  const liveChannel =
    delivery === 'unreliable'
      ? createChannel(room, name, { delivery: 'unreliable' })
      : reliableChannel

  const nameBytesLen = encoder.encode(name).length
  const maxPayloadBytes = maxPacketBytes - (1 + nameBytesLen) - headerBytes

  const encodeValidated = (value: T): Uint8Array => {
    if (value === undefined) {
      throw new TypeError('PeerState value cannot be undefined; call clear() instead')
    }
    const bytes = codec.encode(value)
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Codec encode() must return a Uint8Array')
    }
    if (bytes.byteLength > maxPayloadBytes) {
      throw new RangeError('Encoded peer state exceeds 16 KiB packet limit')
    }
    return bytes
  }

  let selfState: T | undefined
  let hasSelfState = false
  let localSeq = 0
  let currentFrame: Uint8Array | undefined

  if (options.initial !== undefined) {
    const initialBytes = encodeValidated(options.initial)
    localSeq = (localSeq + 1) >>> 0
    selfState = options.initial
    hasSelfState = true
    currentFrame = buildSetFrame(localSeq, initialBytes)
  }

  const peersState = new Map<string, T>()
  const lastSeqByPeer = new Map<string, number>()
  const dirtyLive = new Set<string>()
  const dirtyReliable = new Set<string>()
  const changes =
    listeners<
      [peerId: string, next: T | undefined, prev: T | undefined, reason: PeerStateChangeReason]
    >()
  let closed = isRoomClosed(room)
  if (closed) changes.clear()
  const internalAbort = new AbortController()

  const nextSeq = (): number => {
    localSeq = (localSeq + 1) >>> 0
    return localSeq
  }

  const recordReliableResults = (results: ReadonlyMap<string, SendResult>) => {
    if (!coalesce) return
    for (const [peerId, status] of results) {
      if (status === 'busy') {
        dirtyReliable.add(peerId)
      } else {
        dirtyReliable.delete(peerId)
        dirtyLive.delete(peerId)
      }
    }
  }

  const recordUnreliableResults = (results: ReadonlyMap<string, SendResult>) => {
    if (!coalesce) return
    for (const [peerId, status] of results) {
      if (status === 'busy') {
        dirtyLive.add(peerId)
      } else {
        dirtyLive.delete(peerId)
      }
    }
  }

  const handleFrame = (from: string, bytes: Uint8Array) => {
    if (closed || bytes.byteLength < headerBytes || !room.peers.includes(from)) return
    const op = bytes[0]!
    const seq = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1)
    if (!isNewerSeq(seq, lastSeqByPeer.get(from))) return

    if (op === opSet) {
      let decoded: T
      try {
        decoded = codec.decode(bytes.subarray(headerBytes))
      } catch {
        return
      }
      if (decoded === undefined) return
      lastSeqByPeer.set(from, seq)
      const prev = peersState.get(from)
      peersState.set(from, decoded)
      changes.fire(from, decoded, prev, 'set')
    } else if (op === opClear) {
      if (bytes.byteLength !== headerBytes) return
      lastSeqByPeer.set(from, seq)
      if (peersState.has(from)) {
        const prev = peersState.get(from)
        peersState.delete(from)
        changes.fire(from, undefined, prev, 'clear')
      }
    }
  }

  const shutdown = () => {
    if (closed) return
    closed = true
    internalAbort.abort()
    offRoomClose()
    changes.clear()
    peersState.clear()
    lastSeqByPeer.clear()
    dirtyLive.clear()
    dirtyReliable.clear()
    currentFrame = undefined
  }

  const offRoomClose = closed ? () => {} : onRoomClose(room, shutdown)

  if (!closed) {
    const internalListen: ListenOptions = { signal: internalAbort.signal }

    reliableChannel.onPacket(handleFrame, internalListen)
    if (liveChannel !== reliableChannel) {
      liveChannel.onPacket(handleFrame, internalListen)
    }

    room.onPeerJoin((peerId) => {
      lastSeqByPeer.delete(peerId)
      if (hasSelfState && currentFrame) {
        recordReliableResults(reliableChannel.send(currentFrame, { to: peerId }))
      }
    }, internalListen)

    room.onPeerLeave((peerId) => {
      lastSeqByPeer.delete(peerId)
      dirtyLive.delete(peerId)
      dirtyReliable.delete(peerId)
      if (peersState.has(peerId)) {
        const prev = peersState.get(peerId)
        peersState.delete(peerId)
        changes.fire(peerId, undefined, prev, 'leave')
      }
    }, internalListen)

    if (coalesce) {
      room.onDrain((peerId, mode) => {
        if (closed || !currentFrame || !room.peers.includes(peerId)) {
          dirtyLive.delete(peerId)
          dirtyReliable.delete(peerId)
          return
        }
        if (mode === 'reliable' && dirtyReliable.has(peerId)) {
          recordReliableResults(reliableChannel.send(currentFrame, { to: peerId }))
        } else if (
          mode === 'unreliable' &&
          delivery === 'unreliable' &&
          dirtyLive.has(peerId) &&
          hasSelfState
        ) {
          recordUnreliableResults(liveChannel.send(currentFrame, { to: peerId }))
        }
      }, internalListen)
    }

    if (hasSelfState && currentFrame && room.peers.length > 0) {
      recordReliableResults(reliableChannel.send(currentFrame))
    }
  }

  return {
    name: reliableChannel.name,
    delivery,
    getSelf() {
      return selfState
    },
    get(peerId) {
      return peersState.get(peerId)
    },
    getAll() {
      return new Map(peersState)
    },
    set(value) {
      if (closed || isRoomClosed(room)) {
        shutdown()
        throw new Error('PeerState is closed')
      }
      const encoded = encodeValidated(value)
      const seq = nextSeq()
      selfState = value
      hasSelfState = true
      currentFrame = buildSetFrame(seq, encoded)
      const results = liveChannel.send(currentFrame)
      if (delivery === 'reliable') recordReliableResults(results)
      else recordUnreliableResults(results)
      return results
    },
    clear() {
      if (closed || isRoomClosed(room)) {
        shutdown()
        throw new Error('PeerState is closed')
      }
      const seq = nextSeq()
      selfState = undefined
      hasSelfState = false
      currentFrame = buildClearFrame(seq)
      dirtyLive.clear()
      const results = reliableChannel.send(currentFrame)
      recordReliableResults(results)
      return results
    },
    onChange: changes.add,
    close: shutdown
  }
}
