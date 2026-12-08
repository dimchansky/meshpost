// Shared local-substitutable fakes for unit tests (deterministic, Node 22, no network):
// - createFakeWebRtcHub: RTCPeerConnection/RTCDataChannel simulator with fault injection
//   (opts.faults), wire interception (opts.onWireMessage), delivery delays (opts.delayMs),
//   channel open order/staggering (opts.openOrder, opts.staggerOpenMs) and certificate reuse
//   (opts.nextCertIndex).
// - createMemoryBus / createPlaintextMemoryBus: in-memory signaling adapters.
// - createFakeBroadcastChannelEnv: BroadcastChannel with structured-clone delivery.
// - createFakeWebSocketClass: client WebSocket for signaling adapters.
// Keep one fake per browser API here; suites must not fork their own copies.

export function createFakeWebRtcHub(opts = {}) {
  let nextPcId = 1
  const pcsByFp = new Map()
  const allPcs = new Set()

  class FakeDataChannel {
    readyState = 'connecting'
    binaryType = 'arraybuffer'
    bufferedAmount = 0
    bufferedAmountLowThreshold = 0
    onopen = null
    onclose = null
    onerror = null
    onmessage = null
    onbufferedamountlow = null
    #listeners = new Map()
    #peer = null
    sentFrames = []
    constructor(label, init = {}) {
      this.label = label
      this.id = init.id ?? 0
    }
    _link(other) {
      this.#peer = other
    }
    _open() {
      if (this.readyState !== 'connecting') return
      this.readyState = 'open'
      this.onopen?.()
    }
    addEventListener(type, fn, o) {
      const set = this.#listeners.get(type) ?? new Set()
      set.add({ fn, once: Boolean(o?.once) })
      this.#listeners.set(type, set)
    }
    #sendQueue = Promise.resolve()
    send(data) {
      if (this.readyState !== 'open') throw new Error('Channel not open')
      const payload =
        data instanceof Uint8Array
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data
      this.sentFrames.push(payload)
      const peer = this.#peer
      if (!peer || peer.readyState !== 'open') return
      const deliver = () => {
        if (peer.readyState !== 'open') return
        if (opts.onWireMessage) {
          const override = opts.onWireMessage(this.label, payload, peer, this)
          if (override === false) return
          peer.onmessage?.({ data: override !== undefined ? override : payload })
          return
        }
        peer.onmessage?.({ data: payload })
      }
      if (opts.delayMs) {
        const ms = opts.delayMs(this.label, payload, this)
        if (this.id === 1) {
          // Preserve strict SCTP ordered delivery on stream 1 (reliable).
          this.#sendQueue = this.#sendQueue.then(
            () =>
              new Promise((resolve) =>
                setTimeout(() => {
                  deliver()
                  resolve()
                }, ms)
              )
          )
        } else {
          setTimeout(deliver, ms)
        }
      } else {
        queueMicrotask(deliver)
      }
    }
    close() {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      const set = this.#listeners.get('close')
      if (set) {
        for (const item of [...set]) {
          if (item.once) set.delete(item)
          item.fn()
        }
      }
      this.onclose?.()
      if (this.#peer && this.#peer.readyState !== 'closed') {
        const remote = this.#peer
        queueMicrotask(() => remote.close())
      }
    }
  }

  class FakeRTCPeerConnection {
    signalingState = 'stable'
    connectionState = 'new'
    iceGatheringState = 'complete'
    localDescription = null
    remoteDescription = null
    currentLocalDescription = null
    currentRemoteDescription = null
    sctp = { maxMessageSize: 262144 }
    onicecandidate = null
    onicegatheringstatechange = null
    onconnectionstatechange = null
    ontrack = null
    #channels = new Map()
    #senders = []
    addTrackCalls = 0
    createdOffers = []
    rollbacks = 0
    constructor() {
      const n = opts.nextCertIndex ? opts.nextCertIndex() : nextPcId++
      const hex = n.toString(16).padStart(2, '0')
      this._fp = Array.from({ length: 32 }, () => hex).join(':')
      this._sdp = `v=0\r\na=fingerprint:sha-256 ${this._fp}\r\n`
      pcsByFp.set(this._fp, this)
      allPcs.add(this)
    }
    _getChannel(id) {
      return this.#channels.get(id)
    }
    createDataChannel(label, init = {}) {
      const ch = new FakeDataChannel(label, init)
      this.#channels.set(init.id ?? label, ch)
      return ch
    }
    // opts.faults?.{addTrack,removeTrack,replaceTrack,createOffer,setLocalDescription,
    // setRemoteDescription}(pc) may return 'throw' (operation throws / rejects) or 'silent'
    // (removeTrack leaves the track on the sender) to inject media failures.
    addTrack(track, stream) {
      this.addTrackCalls++
      if (opts.faults?.addTrack?.(this) === 'throw') throw new Error('injected addTrack failure')
      if (this.#senders.some((s) => s.track === track)) {
        // Spec: a track can have at most one sender per RTCPeerConnection.
        const err = new Error('Track already has a sender')
        err.name = 'InvalidAccessError'
        throw err
      }
      const pc = this
      const sender = {
        track,
        stream,
        replaced: [],
        async replaceTrack(next) {
          await Promise.resolve()
          if (opts.faults?.replaceTrack?.(pc) === 'throw') {
            throw new Error('injected replaceTrack failure')
          }
          if (next && this.track && next.kind !== this.track.kind) {
            throw new TypeError('replaceTrack() cannot change the track kind')
          }
          this.replaced.push(next)
          this.track = next
        }
      }
      this.#senders.push(sender)
      return sender
    }
    removeTrack(sender) {
      const fault = opts.faults?.removeTrack?.(this)
      if (fault === 'throw') throw new Error('injected removeTrack failure')
      if (fault === 'silent') return
      // Per spec, removeTrack() nulls the sender's track synchronously; the sender (transceiver)
      // stays in getSenders().
      if (sender) sender.track = null
    }
    getSenders() {
      return [...this.#senders]
    }
    async createOffer() {
      if (opts.faults?.createOffer?.(this) === 'throw')
        throw new Error('injected createOffer failure')
      const streamLines = this.#senders
        .filter((s) => s.track !== null)
        .map((s) => `m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=msid:${s.stream.id} ${s.track.id}`)
        .join('\r\n')
      const desc = { type: 'offer', sdp: this._sdp + (streamLines ? streamLines + '\r\n' : '') }
      this.createdOffers.push(desc.sdp)
      return desc
    }
    async createAnswer() {
      const streamLines = this.#senders
        .filter((s) => s.track !== null)
        .map((s) => `m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=msid:${s.stream.id} ${s.track.id}`)
        .join('\r\n')
      return { type: 'answer', sdp: this._sdp + (streamLines ? streamLines + '\r\n' : '') }
    }
    async setLocalDescription(desc) {
      if (desc.type !== 'rollback' && opts.faults?.setLocalDescription?.(this) === 'throw') {
        throw new Error('injected setLocalDescription failure')
      }
      if (desc.type === 'rollback') {
        this.rollbacks++
        this.signalingState = 'stable'
        return
      }
      this.localDescription = desc
      this.currentLocalDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
      queueMicrotask(() => this.onicecandidate?.({ candidate: null }))
    }
    async setRemoteDescription(desc) {
      if (opts.faults?.setRemoteDescription?.(this) === 'throw') {
        throw new Error('injected setRemoteDescription failure')
      }
      this.remoteDescription = desc
      this.currentRemoteDescription = desc
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
      const m = /a=fingerprint:sha-256 ([0-9a-f:]+)/i.exec(desc.sdp)
      const remote = m ? pcsByFp.get(m[1]) : null
      if (remote && remote !== this) {
        if (desc.type === 'answer') {
          this.connectionState = 'connected'
          remote.connectionState = 'connected'
          const openOrder = opts.openOrder ?? [0, 1]
          for (const id of [0, 1]) {
            const a = this.#channels.get(id)
            const b = remote.#channels.get(id)
            if (a && b) {
              a._link(b)
              b._link(a)
            }
          }
          for (let idx = 0; idx < openOrder.length; idx++) {
            const id = openOrder[idx]
            const delay = opts.staggerOpenMs ? idx * opts.staggerOpenMs : 0
            const openPair = () => {
              const ca = this.#channels.get(id)
              const cb = remote.#channels.get(id)
              if (ca) ca.readyState = 'open'
              if (cb) cb.readyState = 'open'
              ca?.onopen?.()
              cb?.onopen?.()
            }
            if (delay > 0) setTimeout(openPair, delay)
            else queueMicrotask(openPair)
          }
        }
        // Fire ontrack for any remote senders newly advertised in SDP.
        for (const s of remote.#senders.filter((x) => x.track !== null)) {
          queueMicrotask(() => {
            if (this.connectionState !== 'closed') {
              this.ontrack?.({ track: s.track, streams: [s.stream] })
            }
          })
        }
      }
    }
    async addIceCandidate() {}
    async getStats() {
      return new Map()
    }
    close() {
      if (this.connectionState === 'closed') return
      this.connectionState = 'closed'
      for (const ch of this.#channels.values()) ch.close()
      this.onconnectionstatechange?.()
    }
  }

  return { FakeRTCPeerConnection, allPcs }
}

export function createFakeBroadcastChannelEnv() {
  const channels = new Map()
  const posted = []
  class FakeBroadcastChannel {
    onmessage = null
    closed = false
    constructor(name) {
      this.name = name
      let set = channels.get(name)
      if (!set) {
        set = new Set()
        channels.set(name, set)
      }
      set.add(this)
    }
    postMessage(data) {
      if (this.closed) throw new Error('InvalidStateError')
      posted.push({ name: this.name, from: this, data })
      const set = channels.get(this.name)
      if (!set) return
      for (const peer of [...set]) {
        if (peer === this || peer.closed) continue
        // Simulate structured clone semantics for Uint8Array/objects
        const cloned = structuredClone(data)
        queueMicrotask(() => {
          if (!peer.closed) peer.onmessage?.({ data: cloned })
        })
      }
    }
    close() {
      this.closed = true
      channels.get(this.name)?.delete(this)
    }
  }
  return { FakeBroadcastChannel, channels, posted }
}

export function createPlaintextMemoryBus() {
  const members = new Map()
  const broadcastRoster = () => {
    const ids = [...members.keys()]
    for (const [self, d] of members) {
      d.roster(ids.filter((id) => id !== self))
    }
  }
  const signaling = () => (discovery) => {
    members.set(discovery.self, discovery)
    queueMicrotask(() => {
      if (!members.has(discovery.self)) return
      discovery.status('online')
      broadcastRoster()
    })
    return {
      trickle: true,
      send(to, signal) {
        const target = members.get(to)
        if (!target) return false
        queueMicrotask(() => {
          if (members.has(to)) target.receive(discovery.self, signal)
        })
        return true
      },
      close() {
        if (members.delete(discovery.self)) broadcastRoster()
      }
    }
  }
  return { signaling, members }
}

export function createMemoryBus(opts = {}) {
  const members = new Map()
  const sentSignals = []
  let rosterFrozen = false
  const broadcastRoster = () => {
    if (rosterFrozen) return
    const ids = [...members.keys()]
    for (const [self, d] of members) {
      d.roster(ids.filter((id) => id !== self))
    }
  }
  const signaling = () => (discovery) => {
    members.set(discovery.self, discovery)
    queueMicrotask(() => {
      if (!members.has(discovery.self)) return
      discovery.status('online')
      broadcastRoster()
    })
    return {
      trickle: opts.trickle ?? true,
      send(to, signal) {
        sentSignals.push({ from: discovery.self, to, signal })
        const target = members.get(to)
        if (!target) return false
        const transformed = opts.transformSignal
          ? opts.transformSignal(discovery.self, to, signal)
          : signal
        if (!transformed) return true
        // opts.holdSignal(from, to, signal) may return a Promise to delay delivery until it settles.
        const held = opts.holdSignal?.(discovery.self, to, transformed)
        ;(held ?? Promise.resolve()).then(() => {
          if (members.has(to)) target.receive(discovery.self, transformed)
        })
        return true
      },
      close() {
        if (members.delete(discovery.self)) broadcastRoster()
      }
    }
  }
  return {
    signaling,
    sentSignals,
    broadcastRoster,
    /** Stop roster rebroadcasts (members can still leave): isolates promotion from roster churn. */
    freezeRoster() {
      rosterFrozen = true
    }
  }
}

export function makeFakeStream(id, kind = 'audio') {
  const tracks = [{ id: `${id}-t1`, kind, stop() {} }]
  return {
    id,
    getTracks: () => [...tracks],
    addTrack(t) {
      tracks.push(t)
    },
    removeTrack(t) {
      const idx = tracks.indexOf(t)
      if (idx >= 0) tracks.splice(idx, 1)
    }
  }
}

export async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}

/**
 * Client-side WebSocket constructor for signaling adapters: opens on the next microtask and
 * records frames via `onSend(data)`. `instances` holds every socket created.
 */
export function createFakeWebSocketClass({ onSend = () => {} } = {}) {
  const instances = []
  class FakeWebSocket {
    readyState = 0
    binaryType = 'blob'
    constructor(url) {
      this.url = url
      instances.push(this)
      queueMicrotask(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.onopen?.()
      })
    }
    send(data) {
      onSend(data, this)
    }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
  }
  return { FakeWebSocket, instances }
}
