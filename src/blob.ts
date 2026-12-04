import { createChannel } from './channel.js'
import type { ListenOptions, Room } from './room.js'

export interface BlobChannelOptions {
  /** Maximum total bytes accepted for a single incoming blob. @default 4194304 (4 MiB) */
  maxReceiveBytes?: number
  /** Maximum payload bytes per chunk (must fit within the 16 KiB channel budget). @default 15360 */
  chunkSize?: number
  /** Inactivity timeout in milliseconds for an incomplete incoming transfer. @default 30000 */
  receiveTimeoutMs?: number
  /** Maximum simultaneous incoming transfers tracked per peer. @default 4 */
  maxConcurrentPerPeer?: number
}

export interface BlobSendOptions {
  /** Optional target peer ID. Omit to send to all currently connected peers. */
  to?: string
  /** Optional progress callback invoked per recipient as chunks are accepted. */
  onProgress?: (peerId: string, sentBytes: number, totalBytes: number) => void
  /** Optional AbortSignal to cancel in-flight sending. */
  signal?: AbortSignal
}

/** Final per-recipient outcome returned by `blobChannel.send()`. */
export type BlobSendStatus = 'sent' | 'aborted' | 'unavailable' | 'too-large'

/** Progress snapshot emitted by `blobChannel.onProgress()`. */
export interface BlobProgress {
  readonly transferId: number
  readonly receivedBytes: number
  readonly totalBytes: number
}

/** Chunked reliable binary transfer helper built on top of a Room and Channel. */
export interface BlobChannel {
  /** Logical channel name. */
  readonly name: string
  /** Send a Uint8Array of arbitrary size (including 0 bytes). Resolves with per-peer final status. */
  send(bytes: Uint8Array, options?: BlobSendOptions): Promise<ReadonlyMap<string, BlobSendStatus>>
  /** Subscribe to completed incoming blobs. Returns an unsubscribe function. */
  onBlob(fn: (from: string, bytes: Uint8Array) => void, options?: ListenOptions): () => void
  /** Subscribe to incoming transfer progress updates. Returns an unsubscribe function. */
  onProgress(
    fn: (from: string, progress: BlobProgress) => void,
    options?: ListenOptions
  ): () => void
  /** Detach internal room listeners and cancel all active incoming/outgoing transfers. */
  close(): void
}

const opStart = 0x01
const opData = 0x02
const opAbort = 0x03
const startHeaderBytes = 9
const dataHeaderBytes = 5
const abortFrameBytes = 5
const maxPacketBytes = 16 * 1024
const maxUint32 = 0xffff_ffff
const defaultMaxReceiveBytes = 4 * 1024 * 1024
const defaultChunkSize = 15 * 1024
const defaultReceiveTimeoutMs = 30_000
const defaultMaxConcurrentPerPeer = 4
const encoder = new TextEncoder()

function listeners<T extends unknown[]>() {
  type Entry = { fn: (...args: T) => void; once: boolean; off: () => void }
  const entries = new Set<Entry>()
  let closed = false
  return {
    add(fn: (...args: T) => void, options?: ListenOptions) {
      const signal = options?.signal
      if (closed || signal?.aborted) return () => {}
      const entry: Entry = {
        fn,
        once: Boolean(options?.once),
        off() {
          if (!entries.delete(entry)) return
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

interface IncomingTransfer {
  readonly totalBytes: number
  readonly maxFrames: number
  receivedBytes: number
  frames: number
  buffer: Uint8Array
  timer: ReturnType<typeof setTimeout>
}

/**
 * Create a chunked reliable binary channel for payloads larger than Meshpost's 16 KiB packet limit.
 * Built strictly on top of `createChannel(room, name, { delivery: 'reliable' })` and `room.onDrain`.
 */
export function createBlobChannel(
  room: Room,
  name: string,
  options: BlobChannelOptions = {}
): BlobChannel {
  const channel = createChannel(room, name, { delivery: 'reliable' })
  const nameBytesLen = encoder.encode(name).length
  const maxAllowedChunk = maxPacketBytes - (1 + nameBytesLen) - startHeaderBytes

  const maxReceiveBytes = options.maxReceiveBytes ?? defaultMaxReceiveBytes
  if (!Number.isSafeInteger(maxReceiveBytes) || maxReceiveBytes < 0 || maxReceiveBytes > maxUint32)
    throw new RangeError('Invalid maxReceiveBytes')

  const chunkSize = options.chunkSize ?? Math.min(defaultChunkSize, maxAllowedChunk)
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > maxAllowedChunk)
    throw new RangeError(`chunkSize must be 1..${maxAllowedChunk}`)

  const receiveTimeoutMs = options.receiveTimeoutMs ?? defaultReceiveTimeoutMs
  if (
    !Number.isSafeInteger(receiveTimeoutMs) ||
    receiveTimeoutMs <= 0 ||
    receiveTimeoutMs > 2_147_483_647
  )
    throw new RangeError('Invalid receiveTimeoutMs')

  const maxConcurrentPerPeer = options.maxConcurrentPerPeer ?? defaultMaxConcurrentPerPeer
  if (
    !Number.isSafeInteger(maxConcurrentPerPeer) ||
    maxConcurrentPerPeer <= 0 ||
    maxConcurrentPerPeer > 64
  )
    throw new RangeError('Invalid maxConcurrentPerPeer')

  const blobs = listeners<[string, Uint8Array]>()
  const progresses = listeners<[string, BlobProgress]>()
  const incoming = new Map<string, Map<number, IncomingTransfer>>()
  const closeWaiters = new Set<() => void>()
  const internalAbort = new AbortController()
  let nextTransferId = (crypto.getRandomValues(new Uint32Array(1))[0]! & 0x7fff_ffff) + 1
  const isRoomClosed = () => room.signalingState === 'closed'
  let closed = isRoomClosed()

  const dropTransfer = (peerId: string, transferId: number) => {
    const byPeer = incoming.get(peerId)
    const entry = byPeer?.get(transferId)
    if (!entry) return
    clearTimeout(entry.timer)
    byPeer!.delete(transferId)
    if (byPeer!.size === 0) incoming.delete(peerId)
  }

  const dropPeerTransfers = (peerId: string) => {
    const byPeer = incoming.get(peerId)
    if (!byPeer) return
    for (const entry of byPeer.values()) clearTimeout(entry.timer)
    incoming.delete(peerId)
  }

  const shutdown = () => {
    if (closed) return
    closed = true
    internalAbort.abort()
    for (const byPeer of incoming.values()) {
      for (const entry of byPeer.values()) clearTimeout(entry.timer)
    }
    incoming.clear()
    for (const wake of [...closeWaiters]) wake()
    closeWaiters.clear()
    blobs.clear()
    progresses.clear()
  }

  const sendAbort = (peerId: string, transferId: number) => {
    if (isRoomClosed()) return
    const frame = new Uint8Array(abortFrameBytes)
    const view = new DataView(frame.buffer)
    frame[0] = opAbort
    view.setUint32(1, transferId)
    try {
      channel.send(frame, { to: peerId })
    } catch {
      // Ignore errors if room closed concurrently.
    }
  }

  const waitForDrain = (
    peerId: string,
    signal?: AbortSignal
  ): Promise<'drain' | 'abort' | 'unavailable'> =>
    new Promise((resolve) => {
      if (closed || signal?.aborted) {
        resolve('abort')
        return
      }
      if (isRoomClosed()) {
        resolve('unavailable')
        return
      }
      const ctrl = new AbortController()
      let settled = false
      const done = (outcome: 'drain' | 'abort' | 'unavailable') => {
        if (settled) return
        settled = true
        ctrl.abort()
        closeWaiters.delete(onClose)
        signal?.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onClose = () => done('abort')
      const onAbort = () => done('abort')
      closeWaiters.add(onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
      room.onDrain(
        (id, delivery) => {
          if (id === peerId && delivery === 'reliable') done('drain')
        },
        { signal: ctrl.signal }
      )
      room.onPeerLeave(
        (id) => {
          if (id === peerId) done('unavailable')
        },
        { signal: ctrl.signal }
      )
    })

  const sendToPeer = async (
    peerId: string,
    bytes: Uint8Array,
    options: BlobSendOptions
  ): Promise<BlobSendStatus> => {
    const { onProgress, signal } = options
    if (closed || signal?.aborted) return 'aborted'
    if (isRoomClosed()) return 'unavailable'
    if (bytes.byteLength > maxUint32) return 'too-large'

    const transferId = ++nextTransferId >>> 0
    const totalBytes = bytes.byteLength
    let offset = 0
    let started = false

    while (true) {
      if (closed || signal?.aborted) {
        if (started) sendAbort(peerId, transferId)
        return 'aborted'
      }
      if (isRoomClosed()) return 'unavailable'

      const isStart = !started
      const sliceEnd = Math.min(totalBytes, offset + chunkSize)
      const slice = bytes.subarray(offset, sliceEnd)
      const headerLen = isStart ? startHeaderBytes : dataHeaderBytes
      const frame = new Uint8Array(headerLen + slice.byteLength)
      const view = new DataView(frame.buffer)
      frame[0] = isStart ? opStart : opData
      view.setUint32(1, transferId)
      if (isStart) view.setUint32(5, totalBytes)
      frame.set(slice, headerLen)

      let result: ReturnType<typeof channel.send>
      try {
        result = channel.send(frame, { to: peerId })
      } catch {
        return 'unavailable'
      }
      const status = result.get(peerId)
      if (status === 'accepted') {
        started = true
        offset = sliceEnd
        try {
          onProgress?.(peerId, offset, totalBytes)
        } catch (error) {
          globalThis.reportError?.(error)
        }
        if (offset >= totalBytes) return 'sent'
      } else if (status === 'busy') {
        const outcome = await waitForDrain(peerId, signal)
        if (outcome === 'abort') {
          if (started) sendAbort(peerId, transferId)
          return 'aborted'
        }
        if (outcome === 'unavailable') return 'unavailable'
      } else if (status === 'too-large') {
        if (started) sendAbort(peerId, transferId)
        return 'too-large'
      } else {
        return 'unavailable'
      }
    }
  }

  if (!closed) {
    const internalListen = { signal: internalAbort.signal }
    room.onPeerLeave((peerId) => dropPeerTransfers(peerId), internalListen)
    room.onSignalingChange((state) => {
      if (state === 'closed') shutdown()
    }, internalListen)

    channel.onPacket((from, bytes) => {
      if (closed || bytes.byteLength < abortFrameBytes) return
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const op = bytes[0]
      const transferId = view.getUint32(1)

      if (op === opAbort) {
        dropTransfer(from, transferId)
        return
      }

      if (op === opStart) {
        if (bytes.byteLength < startHeaderBytes) return
        const totalBytes = view.getUint32(5)
        const payload = bytes.subarray(startHeaderBytes)
        if (totalBytes > maxReceiveBytes || payload.byteLength > totalBytes) return
        const existingByPeer = incoming.get(from)
        if (existingByPeer?.has(transferId)) return
        if (payload.byteLength === totalBytes) {
          if (totalBytes > 0) {
            progresses.fire(from, { transferId, receivedBytes: totalBytes, totalBytes })
          }
          blobs.fire(from, payload.slice())
          return
        }
        if (existingByPeer && existingByPeer.size >= maxConcurrentPerPeer) return
        const initialCap = Math.min(totalBytes, Math.max(payload.byteLength, 16 * 1024))
        const buffer = new Uint8Array(initialCap)
        if (payload.byteLength > 0) buffer.set(payload, 0)
        const timer = setTimeout(() => dropTransfer(from, transferId), receiveTimeoutMs)
        const entry: IncomingTransfer = {
          totalBytes,
          maxFrames: Math.ceil(totalBytes / 256) + 64,
          receivedBytes: payload.byteLength,
          frames: 1,
          buffer,
          timer
        }
        let byPeer = existingByPeer
        if (!byPeer) {
          byPeer = new Map()
          incoming.set(from, byPeer)
        }
        byPeer.set(transferId, entry)
        if (entry.receivedBytes > 0) {
          progresses.fire(from, { transferId, receivedBytes: entry.receivedBytes, totalBytes })
        }
        return
      }

      if (op === opData) {
        if (bytes.byteLength <= dataHeaderBytes) return
        const byPeer = incoming.get(from)
        const entry = byPeer?.get(transferId)
        if (!entry) return
        const payload = bytes.subarray(dataHeaderBytes)
        entry.frames++
        if (
          entry.frames > entry.maxFrames ||
          entry.receivedBytes + payload.byteLength > entry.totalBytes
        ) {
          dropTransfer(from, transferId)
          return
        }
        const needed = entry.receivedBytes + payload.byteLength
        if (needed > entry.buffer.byteLength) {
          let nextCap = entry.buffer.byteLength
          while (nextCap < needed) nextCap = Math.min(entry.totalBytes, nextCap * 2)
          const grown = new Uint8Array(nextCap)
          grown.set(entry.buffer.subarray(0, entry.receivedBytes), 0)
          entry.buffer = grown
        }
        entry.buffer.set(payload, entry.receivedBytes)
        entry.receivedBytes = needed
        clearTimeout(entry.timer)
        progresses.fire(from, {
          transferId,
          receivedBytes: entry.receivedBytes,
          totalBytes: entry.totalBytes
        })
        if (closed || byPeer?.get(transferId) !== entry) return
        if (entry.receivedBytes === entry.totalBytes) {
          dropTransfer(from, transferId)
          blobs.fire(from, entry.buffer)
        } else {
          entry.timer = setTimeout(() => dropTransfer(from, transferId), receiveTimeoutMs)
        }
      }
    }, internalListen)
  }

  return {
    name,
    async send(bytes, sendOptions = {}) {
      if (closed || isRoomClosed()) throw new Error('BlobChannel is closed')
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a Uint8Array')
      const targets = sendOptions.to === undefined ? [...room.peers] : [sendOptions.to]
      const results = new Map<string, BlobSendStatus>()
      if (targets.length === 0) return results
      await Promise.all(
        targets.map(async (peerId) => {
          results.set(peerId, await sendToPeer(peerId, bytes, sendOptions))
        })
      )
      return results
    },
    onBlob: blobs.add,
    onProgress: progresses.add,
    close: shutdown
  }
}
