import type { Signal, Signaling, SignalingSession, SignalingState } from './signaling.js'

export type Delivery = 'unreliable' | 'reliable'
export interface RoomOptions {
  signaling: Signaling
  rtcConfig?: RTCConfiguration
  handshakeTimeoutMs?: number
}
export interface SendOptions {
  to?: string
  delivery?: Delivery
}
export type SendResult = 'accepted' | 'unavailable' | 'busy' | 'too-large'
export interface Room {
  readonly id: string
  readonly peers: readonly string[]
  readonly signalingState: SignalingState
  send(bytes: Uint8Array, options?: SendOptions): ReadonlyMap<string, SendResult>
  onPacket(fn: (from: string, bytes: Uint8Array, delivery: Delivery) => void): () => void
  onPeerJoin(fn: (id: string) => void): () => void
  onPeerLeave(fn: (id: string) => void): () => void
  onSignalingChange(fn: (state: SignalingState, reason?: string) => void): () => void
  leave(): void
}

function listeners<T extends unknown[]>() {
  const handlers = new Set<(...args: T) => void>()
  return {
    add(fn: (...args: T) => void) {
      handlers.add(fn)
      return () => {
        handlers.delete(fn)
      }
    },
    fire(...args: T) {
      for (const fn of [...handlers]) {
        try {
          fn(...args)
        } catch (error) {
          globalThis.reportError(error)
        }
      }
    },
    clear() {
      handlers.clear()
    }
  }
}

const maxPacket = 16 * 1024
const bufferLimit = { unreliable: 64 * 1024, reliable: 256 * 1024 }
const establishTimeout = 35_000
const disconnectGrace = 8_000
const leaveNotice = 'meshpost/1/leave'
type Timer = ReturnType<typeof setTimeout>
type Link = {
  attempt: number
  pc: RTCPeerConnection
  channels: Record<Delivery, RTCDataChannel>
  ready: boolean
  deadline?: Timer
  grace?: Timer
}
type Peer = {
  id: string
  advertised: boolean
  previous: number | null
  failures: number
  retry?: Timer
  link?: Link
}

/** Start discovery immediately. Membership becomes observable as peer links open. */
export function joinRoom(name: string, options: RoomOptions): Room {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new TypeError('Invalid room name')
  const timeout = options.handshakeTimeoutMs ?? establishTimeout
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647)
    throw new RangeError('Invalid handshake timeout')
  const self = crypto.randomUUID()
  const peers = new Map<string, Peer>()
  const joins = listeners<[string]>()
  const leaves = listeners<[string]>()
  const packets = listeners<[string, Uint8Array, Delivery]>()
  const status = listeners<[SignalingState, string?]>()
  let state: SignalingState = 'connecting'
  let nextAttempt = 0
  let stopped = false
  let signaling: SignalingSession

  function retry(peer: Peer) {
    if (stopped || state !== 'online' || !peer.advertised || peer.retry || peer.link) return
    const delay = Math.min(8000, 350 * 2 ** Math.min(peer.failures++, 5))
    peer.retry = setTimeout(() => {
      delete peer.retry
      discover(peer)
    }, delay)
  }

  function drop(peer: Peer, link: Link, flushLeave = false) {
    if (peer.link !== link) return
    delete peer.link
    peer.previous = link.attempt
    clearTimeout(link.deadline)
    clearTimeout(link.grace)
    const reliable = link.channels.reliable
    if (flushLeave && reliable.readyState === 'open') {
      // Give SCTP a bounded opportunity to deliver the departure before closing DTLS.
      const closeTimer = setTimeout(() => link.pc.close(), 750)
      reliable.addEventListener(
        'close',
        () => {
          clearTimeout(closeTimer)
          link.pc.close()
        },
        { once: true }
      )
      try {
        reliable.send(leaveNotice)
        reliable.close()
      } catch {
        clearTimeout(closeTimer)
        link.pc.close()
      }
    } else link.pc.close()
    if (!peer.advertised) peers.delete(peer.id)
    if (link.ready) leaves.fire(peer.id)
    retry(peer)
  }

  function createLink(peer: Peer, attempt: number): Link {
    clearTimeout(peer.retry)
    delete peer.retry
    const pc = new RTCPeerConnection(options.rtcConfig)
    // Fixed stream IDs let both endpoints create identical channels without glare.
    let channels: Link['channels']
    try {
      channels = {
        unreliable: pc.createDataChannel('meshpost/1/unreliable', {
          negotiated: true,
          id: 0,
          ordered: false,
          maxRetransmits: 0
        }),
        reliable: pc.createDataChannel('meshpost/1/reliable', {
          negotiated: true,
          id: 1,
          ordered: true
        })
      }
    } catch (error) {
      pc.close()
      throw error
    }
    const link: Link = { pc, channels, attempt, ready: false }
    peer.link = link
    link.deadline = setTimeout(() => drop(peer, link), timeout)
    pc.onconnectionstatechange = () => {
      if (peer.link !== link) return
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop(peer, link)
      else if (pc.connectionState === 'disconnected') {
        link.grace ??= setTimeout(() => drop(peer, link), disconnectGrace)
      } else {
        clearTimeout(link.grace)
        delete link.grace
      }
    }
    const early: [Uint8Array, Delivery][] = []
    let earlyBytes = 0
    for (const delivery of ['unreliable', 'reliable'] as const) {
      const channel = channels[delivery]
      channel.binaryType = 'arraybuffer'
      channel.onclose = () => drop(peer, link)
      channel.onerror = () => drop(peer, link)
      channel.onopen = () => {
        if (stopped || peer.link !== link || link.ready) return
        if (Object.values(channels).every((c) => c.readyState === 'open')) {
          clearTimeout(link.deadline)
          link.ready = true
          peer.failures = 0
          joins.fire(peer.id)
          for (const [bytes, mode] of early) {
            if (peer.link !== link || stopped) break
            packets.fire(peer.id, bytes, mode)
          }
          early.length = 0
        }
      }
      channel.onmessage = ({ data }) => {
        if (stopped || peer.link !== link) return
        if (data === leaveNotice && delivery === 'reliable') {
          peer.advertised = false
          drop(peer, link)
          return
        }
        if (!(data instanceof ArrayBuffer) || data.byteLength > maxPacket) return
        const bytes = new Uint8Array(data)
        if (link.ready) packets.fire(peer.id, bytes, delivery)
        else if (early.length >= 64 || earlyBytes + bytes.byteLength > 256 * 1024) drop(peer, link)
        else {
          early.push([bytes, delivery])
          earlyBytes += bytes.byteLength
        }
      }
    }
    return link
  }

  async function negotiate(peer: Peer, attempt: number, remoteOffer?: string) {
    if (stopped || !peer.advertised) return
    let link: Link | undefined
    try {
      link = createLink(peer, attempt)
      const { pc } = link
      if (remoteOffer !== undefined)
        await pc.setRemoteDescription({ type: 'offer', sdp: remoteOffer })
      if (peer.link !== link) return
      const description =
        remoteOffer === undefined ? await pc.createOffer() : await pc.createAnswer()
      if (peer.link !== link) return
      // Send one complete SDP. No candidate can overtake its description.
      const current = link
      let published = false
      const publish = () => {
        if (published || peer.link !== current || pc.iceGatheringState !== 'complete') return
        const local = pc.localDescription
        if (!local || (local.type !== 'offer' && local.type !== 'answer')) return
        published = true
        if (!signaling.send(peer.id, { kind: local.type, attempt, sdp: local.sdp }))
          drop(peer, current)
      }
      pc.onicegatheringstatechange = publish
      await pc.setLocalDescription(description)
      publish()
    } catch {
      if (link) drop(peer, link)
      else retry(peer)
    }
  }

  function discover(peer: Peer) {
    if (stopped || !peer.advertised || state !== 'online' || peer.link || peer.retry) return
    if (self < peer.id) void negotiate(peer, ++nextAttempt)
    else {
      signaling.send(peer.id, { kind: 'need', previous: peer.previous })
      retry(peer)
    }
  }

  function receive(id: string, signal: Signal) {
    const peer = peers.get(id)
    if (stopped || !peer?.advertised) return
    const link = peer.link
    if (signal.kind === 'need') {
      if (self >= id) return
      if (link && signal.previous === link.attempt) drop(peer, link)
      discover(peer)
    } else if (signal.kind === 'offer') {
      if (self <= id || signal.attempt <= (link?.attempt ?? peer.previous ?? 0)) return
      if (link) drop(peer, link)
      void negotiate(peer, signal.attempt, signal.sdp)
    } else if (
      self < id &&
      link?.attempt === signal.attempt &&
      link.pc.signalingState === 'have-local-offer'
    ) {
      void link.pc
        .setRemoteDescription({ type: 'answer', sdp: signal.sdp })
        .catch(() => drop(peer, link))
    }
  }

  signaling = options.signaling({
    room: name,
    self,
    receive,
    status(next, reason) {
      if (stopped || next === state) return
      state = next
      status.fire(next, reason)
    },
    roster(ids) {
      if (stopped) return
      const present = new Set(ids)
      for (const peer of peers.values()) {
        peer.advertised = present.has(peer.id)
        if (!peer.advertised) {
          clearTimeout(peer.retry)
          delete peer.retry
          if (!peer.link) peers.delete(peer.id)
        }
      }
      for (const id of present) {
        if (id === self) continue
        let peer = peers.get(id)
        if (!peer) {
          peer = { id, advertised: true, previous: null, failures: 0 }
          peers.set(id, peer)
        }
        discover(peer)
      }
    }
  })

  const connected = () => [...peers.values()].filter((p) => p.link?.ready).map((p) => p.id)

  return {
    id: self,
    get peers() {
      return connected()
    },
    get signalingState() {
      return state
    },
    onPacket: packets.add,
    onPeerJoin: joins.add,
    onPeerLeave: leaves.add,
    onSignalingChange: status.add,
    send(bytes, { to, delivery = 'unreliable' } = {}) {
      if (stopped) throw new Error('Room is closed')
      if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a Uint8Array')
      if (delivery !== 'unreliable' && delivery !== 'reliable')
        throw new TypeError('Invalid delivery mode')
      const result = new Map<string, SendResult>()
      const targets = to === undefined ? connected() : [to]
      for (const id of targets) {
        const link = peers.get(id)?.link
        const channel = link?.channels[delivery]
        if (!link?.ready || channel?.readyState !== 'open') result.set(id, 'unavailable')
        else if (bytes.byteLength > Math.min(maxPacket, link.pc.sctp?.maxMessageSize || Infinity))
          result.set(id, 'too-large')
        else if (channel.bufferedAmount + bytes.byteLength > bufferLimit[delivery])
          result.set(id, 'busy')
        else {
          try {
            // Copy shared memory views to a browser-supported non-shared buffer.
            channel.send(
              bytes.buffer instanceof ArrayBuffer
                ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Uint8Array.from(bytes)
            )
            result.set(id, 'accepted')
          } catch (error) {
            result.set(
              id,
              error instanceof DOMException && error.name === 'OperationError'
                ? 'busy'
                : 'unavailable'
            )
          }
        }
      }
      return result
    },
    leave() {
      if (stopped) return
      stopped = true
      signaling.close()
      for (const peer of peers.values()) {
        peer.advertised = false
        clearTimeout(peer.retry)
        if (peer.link) drop(peer, peer.link, true)
      }
      peers.clear()
      state = 'closed'
      status.fire(state)
      for (const group of [joins, leaves, packets, status]) group.clear()
    }
  }
}
