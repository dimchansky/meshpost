import type { Delivery, ListenOptions, Room, SendResult } from './room.js'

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

const encoder = new TextEncoder()
const maxNameBytes = 64

/**
 * Create a named logical channel multiplexed over a Room's existing data channels.
 * Adds a compact length-prefixed UTF-8 header (`[len, ...nameBytes, ...payload]`)
 * without opening additional WebRTC RTCDataChannels.
 */
export function createChannel(room: Room, name: string, options: ChannelOptions = {}): Channel {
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
    onPacket(fn, options) {
      if (options?.signal?.aborted) return () => {}
      const once = Boolean(options?.once)
      const roomOptions = options?.signal ? { signal: options.signal } : undefined
      let off = () => {}
      off = room.onPacket((from, bytes, mode) => {
        if (mode !== delivery || bytes.byteLength < prefix.length) return
        for (let i = 0; i < prefix.length; i++) {
          if (bytes[i] !== prefix[i]) return
        }
        if (once) off()
        fn(from, bytes.subarray(prefix.length))
      }, roomOptions)
      return off
    }
  }
}
