// In-memory multi-peer mock Room mesh for fast, deterministic Node unit tests.
// Implements the public Room interface cleanly without relying on WeakMap internals.
import { createListeners } from '../../../dist/listeners.js'

const maxPacketBytes = 16 * 1024

export function createMockMesh() {
  /** @type {Map<string, ReturnType<typeof makePeer>>} */
  const nodes = new Map()

  function makePeer(id, opts = {}) {
    let closed = false
    let signalingState = 'online'
    const connected = new Set()
    /** @type {Set<string>} */
    const busyKeys = new Set() // `${peerId}:${delivery}`
    const packetListeners = createListeners()
    const drainListeners = createListeners()
    const joinListeners = createListeners()
    const leaveListeners = createListeners()
    const signalingListeners = createListeners()
    const errorListeners = createListeners()
    const streamListeners = createListeners()
    const streamEndListeners = createListeners()

    const room = {
      id,
      userId: opts.userId ?? null,
      get peers() {
        return [...connected]
      },
      get signalingState() {
        return signalingState
      },
      peerUserId(peerId) {
        if (!connected.has(peerId)) return null
        return nodes.get(peerId)?.room.userId ?? null
      },
      send(bytes, options = {}) {
        if (closed) throw new Error('Room is closed')
        if (!(bytes instanceof Uint8Array)) throw new TypeError('Payload must be a Uint8Array')
        const delivery = options.delivery ?? 'unreliable'
        if (delivery !== 'unreliable' && delivery !== 'reliable') {
          throw new TypeError('Invalid delivery mode')
        }
        const results = new Map()
        const targets = options.to !== undefined ? [options.to] : [...connected]
        for (const targetId of targets) {
          if (targetId === id || !connected.has(targetId)) {
            results.set(targetId, 'unavailable')
            continue
          }
          if (bytes.byteLength > maxPacketBytes) {
            results.set(targetId, 'too-large')
            continue
          }
          if (busyKeys.has(`${targetId}:${delivery}`)) {
            results.set(targetId, 'busy')
            continue
          }
          results.set(targetId, 'accepted')
          const remote = nodes.get(targetId)
          if (remote && !remote.isClosed()) {
            const copy = bytes.slice()
            remote.deliverPacket(id, copy, delivery)
          }
        }
        return results
      },
      async getStats(peerId) {
        return connected.has(peerId)
          ? {
              rttMs: 5,
              route: 'direct',
              bytesSent: 0,
              bytesReceived: 0,
              bufferedUnreliable: 0,
              bufferedReliable: 0
            }
          : null
      },
      onPacket: (fn, o) => packetListeners.add(fn, o),
      onDrain: (fn, o) => drainListeners.add(fn, o),
      onPeerJoin: (fn, o) => joinListeners.add(fn, o),
      onPeerLeave: (fn, o) => leaveListeners.add(fn, o),
      onSignalingChange: (fn, o) => signalingListeners.add(fn, o),
      onError: (fn, o) => errorListeners.add(fn, o),
      addStream() {},
      removeStream() {},
      async replaceStreamTrack() {},
      onPeerStream: (fn, o) => streamListeners.add(fn, o),
      onPeerStreamEnd: (fn, o) => streamEndListeners.add(fn, o),
      leave() {
        if (closed) return
        closed = true
        signalingState = 'closed'
        for (const peerId of [...connected]) {
          disconnect(id, peerId)
        }
        signalingListeners.fire('closed')
        nodes.delete(id)
      }
    }

    const ctrl = {
      room,
      isClosed: () => closed,
      deliverPacket(from, bytes, delivery) {
        if (closed) return
        packetListeners.fire(from, bytes, delivery)
      },
      markConnected(peerId) {
        if (closed || connected.has(peerId)) return false
        connected.add(peerId)
        return true
      },
      fireJoin(peerId) {
        if (!closed && connected.has(peerId)) joinListeners.fire(peerId)
      },
      removePeer(peerId) {
        if (!connected.delete(peerId)) return
        busyKeys.delete(`${peerId}:reliable`)
        busyKeys.delete(`${peerId}:unreliable`)
        leaveListeners.fire(peerId)
      },
      setBusy(peerId, delivery = 'reliable', busy = true) {
        const key = `${peerId}:${delivery}`
        if (busy) busyKeys.add(key)
        else {
          busyKeys.delete(key)
          if (!closed && connected.has(peerId)) drainListeners.fire(peerId, delivery)
        }
      },
      setSignalingState(state, reason) {
        signalingState = state
        signalingListeners.fire(state, reason)
      }
    }
    nodes.set(id, ctrl)
    return ctrl
  }

  function connect(aId, bId) {
    const a = nodes.get(aId)
    const b = nodes.get(bId)
    if (!a || !b || a.isClosed() || b.isClosed()) return
    const addedA = a.markConnected(bId)
    const addedB = b.markConnected(aId)
    if (addedA) a.fireJoin(bId)
    if (addedB) b.fireJoin(aId)
  }

  function disconnect(aId, bId) {
    nodes.get(aId)?.removePeer(bId)
    nodes.get(bId)?.removePeer(aId)
  }

  return { makePeer, connect, disconnect }
}
