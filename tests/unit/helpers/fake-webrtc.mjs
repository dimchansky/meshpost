// In-memory RTCPeerConnection/RTCDataChannel simulator, memory signaling bus and helpers shared
// by Room/PeerLink unit tests (deterministic, Node 22, no network).
// Minimal in-memory RTCPeerConnection + RTCDataChannel simulator for deterministic Node 22 tests.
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
    send(data) {
      if (this.readyState !== 'open') throw new Error('Channel not open')
      const peer = this.#peer
      if (!peer || peer.readyState !== 'open') return
      const payload =
        data instanceof Uint8Array
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data
      queueMicrotask(() => {
        if (peer.readyState !== 'open') return
        if (opts.onWireMessage) {
          const override = opts.onWireMessage(this.label, payload, peer)
          if (override === false) return
          peer.onmessage?.({ data: override !== undefined ? override : payload })
          return
        }
        peer.onmessage?.({ data: payload })
      })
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
    #paired = null
    rollbacks = 0
    constructor() {
      const n = nextPcId++
      const hex = n.toString(16).padStart(2, '0')
      this._fp = Array.from({ length: 32 }, () => hex).join(':')
      this._sdp = `v=0\r\na=fingerprint:sha-256 ${this._fp}\r\n`
      pcsByFp.set(this._fp, this)
      allPcs.add(this)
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
      sender.track = null
    }
    getSenders() {
      return [...this.#senders]
    }
    async createOffer() {
      if (opts.faults?.createOffer?.(this) === 'throw')
        throw new Error('injected createOffer failure')
      const streamLines = this.#senders
        .filter((s) => s.track !== null)
        .map((s) => `a=msid:${s.stream.id} ${s.track.id}`)
        .join('\r\n')
      return { type: 'offer', sdp: this._sdp + (streamLines ? streamLines + '\r\n' : '') }
    }
    async createAnswer() {
      const streamLines = this.#senders
        .filter((s) => s.track !== null)
        .map((s) => `a=msid:${s.stream.id} ${s.track.id}`)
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
        this.#paired = remote
        remote.#paired = this
        // Pair negotiated channels 0 and 1 and open once answer is applied.
        if (desc.type === 'answer') {
          this.connectionState = 'connected'
          remote.connectionState = 'connected'
          for (const id of [0, 1]) {
            const a = this.#channels.get(id)
            const b = remote.#channels.get(id)
            if (a && b) {
              a._link(b)
              b._link(a)
              queueMicrotask(() => {
                // Both ends become 'open' before either onopen fires (like a real SCTP stream),
                // so a frame sent from the first onopen is not silently dropped.
                a.readyState = 'open'
                b.readyState = 'open'
                a.onopen?.()
                b.onopen?.()
              })
            }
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

export async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}
