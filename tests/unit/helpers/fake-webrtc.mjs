// Shared local-substitutable fakes for unit tests (deterministic, Node 22, no network):
// - createFakeWebRtcHub: spec-faithful RTCPeerConnection/RTCDataChannel simulator (see below).
// - createMemoryBus / createPlaintextMemoryBus: in-memory signaling adapters.
// - createFakeBroadcastChannelEnv: BroadcastChannel with structured-clone delivery.
// - createFakeWebSocketClass: client WebSocket for signaling adapters.
// Keep one fake per browser API here; suites must not fork their own copies.

// ---------------------------------------------------------------------------------------------
// createFakeWebRtcHub: an in-process RTCPeerConnection pair simulator that follows WebRTC 1.0
// (https://www.w3.org/TR/webrtc/) and JSEP (RFC 8829) wherever the library depends on browser
// behaviour, so that passing unit tests are a strong predictor of passing browser e2e tests:
// - Unified Plan transceivers with mids, directions (direction / currentDirection /
//   [[FiredDirection]]) and SDP m-sections (`m=audio` / `m=video`, `a=msid:<stream> <track>`).
//   removeTrack() keeps the m-section (direction loses "send", the msid goes away).
// - The receiving side gets its OWN remote MediaStream / MediaStreamTrack objects (one stream per
//   msid stream id per connection, one receiver track per transceiver); `ontrack` fires only for
//   transceivers that start receiving in a description, in m-section order.
// - Strict signaling state machine (InvalidStateError / OperationError like browsers), operations
//   chain, close() semantics (no events locally; the peer only learns via its data channels).
// - RTCDataChannel init options, async close (closing -> closed), bufferedAmount accounting with
//   asynchronous drain and `bufferedamountlow`.
//
// Test-only extras (not part of the browser API) are prefixed with `_` or documented below:
// sender.stream / sender.replaced, pc.addTrackCalls / createdOffers / rollbacks, pc._config,
// pc._getChannel(id), dc.sentFrames, remoteTrack._source (the sending track it carries).
//
// opts:
// - faults?.{addTrack,removeTrack,replaceTrack,createOffer,setLocalDescription,
//   setRemoteDescription}(pc): 'throw' makes the operation throw / reject; removeTrack 'silent'
//   leaves the track on the sender. faults?.setParameters(sender, encoding): 'throw' rejects.
// Sender parameters follow what browsers do (docs/adr/0002 §0): one encoding, kept by the sender
// through replaceTrack, renegotiation, removeTrack and reuse; a deleted field is cleared (Chrome,
// Firefox); a second setParameters() while one is pending rejects (Chrome). sender._encoding is
// the encoding in force; pc.setParametersCalls counts calls.
// - onWireMessage(label, payload, peerChannel, channel): return false to drop, a value to replace.
// - delayMs(label, payload, channel): per-message delivery delay (ordered channels stay ordered).
// - openOrder: negotiated channel ids in the order their `open` fires (default: ascending ids).
// - staggerOpenMs: delay between consecutive channel opens.
// - nextCertIndex(): certificate (DTLS fingerprint) index for the next connection.
// - drainDelayMs: when queued bytes leave bufferedAmount (default: next macrotask).
// - remoteCloseDelayMs: how long after pc.close() the peer's data channels close (default 0).
// - noSetStreams: senders lack RTCRtpSender.setStreams() (older engines).
// - sdpSectionBytes: { audio, video } target bytes of a live media m-section (default
//   { audio: 1200, video: 4800 }, Chrome-sized), or false for the legacy tiny layout. Every
//   m-section also repeats Chrome's per-section transport attributes (ICE, fingerprint, setup);
//   sections with no live transceiver stay minimal.
// - freshRemoteStreams: when no receiver of the connection references a remote stream id any
//   more, the next msid with that id creates a new MediaStream object (Chromium behaviour)
//   instead of reusing the old one (default: one object per stream id per connection).
// hub helpers:
// - hub.kill(pc): ICE/DTLS failure on that side only: connectionState 'failed' (event fires),
//   nothing is delivered any more in either direction, the peer is NOT notified.
// - hub.vanish(pc, { channelCloseDelayMs }): the endpoint disappears (tab closed / crashed): pc is
//   closed without local events; the peer only learns later, via its data channels closing.
// - hub.peerOf(pc): the connection pc is paired with (by DTLS fingerprint), or null.
// ---------------------------------------------------------------------------------------------

const domError = (name, message) => new DOMException(message, name)

const hasSend = (d) => d === 'sendrecv' || d === 'sendonly'
const hasRecv = (d) => d === 'sendrecv' || d === 'recvonly'
const directionOf = (send, recv) =>
  send && recv ? 'sendrecv' : send ? 'sendonly' : recv ? 'recvonly' : 'inactive'
/** JSEP: the direction from the other endpoint's point of view. */
const reverseDirection = (d) => directionOf(hasRecv(d), hasSend(d))
const intersectDirection = (a, b) => directionOf(hasSend(a) && hasSend(b), hasRecv(a) && hasRecv(b))

const byteLengthOf = (data) => {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf8')
  if (data instanceof ArrayBuffer) return data.byteLength
  if (ArrayBuffer.isView(data)) return data.byteLength
  if (typeof Blob === 'function' && data instanceof Blob) return data.size
  return 0
}

/** Minimal EventTarget with `on<type>` handler attributes, `once` and removeEventListener. */
class FakeEventTarget {
  #listeners = new Map()
  addEventListener(type, fn, o) {
    if (typeof fn !== 'function') return
    const list = this.#listeners.get(type) ?? []
    if (list.some((l) => l.fn === fn)) return
    list.push({ fn, once: Boolean(typeof o === 'object' && o?.once) })
    this.#listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.#listeners.get(type)
    if (!list) return
    const idx = list.findIndex((l) => l.fn === fn)
    if (idx >= 0) list.splice(idx, 1)
  }
  dispatchEvent(event) {
    this._dispatch(event.type, event)
    return true
  }
  /** Test-only: how many listeners of `type` are registered. */
  _listenerCount(type) {
    return this.#listeners.get(type)?.length ?? 0
  }
  _dispatch(type, props = {}) {
    const event = { type, target: this, currentTarget: this, ...props }
    for (const item of [...(this.#listeners.get(type) ?? [])]) {
      if (item.once) this.removeEventListener(type, item.fn)
      item.fn.call(this, event)
    }
    this[`on${type}`]?.call(this, event)
  }
}

/** A receiver-side MediaStreamTrack (RTCRtpReceiver.track). */
class FakeRemoteTrack extends FakeEventTarget {
  static #seq = 0
  label = ''
  enabled = true
  // webrtc-pc: a receiver track is created muted; it unmutes when media (RTP) arrives.
  muted = true
  readyState = 'live'
  onended = null
  onmute = null
  onunmute = null
  contentHint = ''
  constructor(kind, resolveSource) {
    super()
    this.kind = kind
    // webrtc-pc: the receiver track id is generated, not taken from the remote msid.
    this.id = `remote-${kind}-${++FakeRemoteTrack.#seq}`
    Object.defineProperty(this, '_source', { get: resolveSource, enumerable: false })
  }
  stop() {
    // mediacapture-main: stop() ends the track without firing 'ended'.
    this.readyState = 'ended'
  }
  getSettings() {
    return {}
  }
  getConstraints() {
    return {}
  }
  _setMuted(muted) {
    if (this.readyState === 'ended' || this.muted === muted) return
    this.muted = muted
    this._dispatch(muted ? 'mute' : 'unmute')
  }
  /** The UA ended the track (no 'ended' event for RTCPeerConnection.close()). */
  _end() {
    this.readyState = 'ended'
  }
}

/** A MediaStream. Script add/removeTrack fire no events; UA changes fire addtrack/removetrack. */
export class FakeMediaStream extends FakeEventTarget {
  static #seq = 0
  onaddtrack = null
  onremovetrack = null
  #tracks = []
  constructor(idOrTracks, tracks) {
    super()
    if (typeof idOrTracks === 'string') {
      this.id = idOrTracks
      this.#tracks = [...(tracks ?? [])]
    } else {
      this.id = `stream-${++FakeMediaStream.#seq}`
      this.#tracks = [...(idOrTracks ?? [])]
    }
  }
  get active() {
    return this.#tracks.some((t) => t.readyState !== 'ended')
  }
  getTracks() {
    return [...this.#tracks]
  }
  getAudioTracks() {
    return this.#tracks.filter((t) => t.kind === 'audio')
  }
  getVideoTracks() {
    return this.#tracks.filter((t) => t.kind === 'video')
  }
  getTrackById(id) {
    return this.#tracks.find((t) => t.id === id) ?? null
  }
  addTrack(track) {
    if (!this.#tracks.includes(track)) this.#tracks.push(track)
  }
  removeTrack(track) {
    const idx = this.#tracks.indexOf(track)
    if (idx >= 0) this.#tracks.splice(idx, 1)
  }
  _uaAddTrack(track) {
    if (this.#tracks.includes(track)) return
    this.#tracks.push(track)
    this._dispatch('addtrack', { track })
  }
  _uaRemoveTrack(track) {
    const idx = this.#tracks.indexOf(track)
    if (idx < 0) return
    this.#tracks.splice(idx, 1)
    this._dispatch('removetrack', { track })
  }
}

/** Parse the subset of SDP this fake produces (and tolerates appended/munged lines). */
function parseSdp(sdp) {
  const lines = sdp.split(/\r?\n/)
  const sections = []
  let current = null
  let fingerprint = null
  for (const line of lines) {
    if (line.startsWith('m=')) {
      const [kind, port] = line.slice(2).split(' ')
      current = { kind, port: Number(port), mid: null, direction: 'sendrecv', msids: [] }
      sections.push(current)
      continue
    }
    if (!fingerprint) {
      const fp = /^a=fingerprint:sha-256 ([0-9a-f:]+)/i.exec(line)
      if (fp) fingerprint = fp[1]
    }
    if (!current) continue
    if (line.startsWith('a=mid:')) current.mid = line.slice(6).trim()
    else if (/^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line))
      current.direction = line.slice(2)
    else if (line.startsWith('a=msid:')) {
      const [streamId, trackId] = line.slice(7).trim().split(' ')
      current.msids.push([streamId, trackId ?? ''])
    }
  }
  sections.forEach((s, i) => {
    s.mid ??= String(i)
    // RFC 8866: a rejected m-section (port 0) is inactive.
    if (s.port === 0) s.direction = 'inactive'
  })
  return { sections, fingerprint }
}

const codecLine = { audio: '111 opus/48000/2', video: '96 VP8/90000' }

// Chrome-shaped SDP (on by default, see opts.sdpSectionBytes): every m-section repeats the
// transport attributes (ICE credentials, DTLS fingerprint and role), and a live audio/video section
// carries a full codec list, so a fake description is about as large as a real one (audio ~1.2 KB,
// video ~4.8 KB per m-section) and the library's size limits are exercised by unit tests.
const defaultSectionBytes = { audio: 1200, video: 4800 }
const rtcpFb = (pt) => [
  `a=rtcp-fb:${pt} goog-remb`,
  `a=rtcp-fb:${pt} transport-cc`,
  `a=rtcp-fb:${pt} ccm fir`,
  `a=rtcp-fb:${pt} nack`,
  `a=rtcp-fb:${pt} nack pli`
]
const audioCodecs = [
  [111, 'opus/48000/2', ['a=rtcp-fb:111 transport-cc', 'a=fmtp:111 minptime=10;useinbandfec=1']],
  [63, 'red/48000/2', ['a=fmtp:63 111/111']],
  [9, 'G722/8000', []],
  [0, 'PCMU/8000', []],
  [8, 'PCMA/8000', []],
  [13, 'CN/8000', []],
  [110, 'telephone-event/48000', []],
  [126, 'telephone-event/8000', []]
]
const videoCodecNames = [
  ['VP8/90000', null],
  ['VP9/90000', 'profile-id=0'],
  ['VP9/90000', 'profile-id=2'],
  ['AV1/90000', 'level-idx=5;profile=0;tier=0'],
  ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f'],
  ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f'],
  ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'],
  ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f'],
  ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f'],
  ['H264/90000', 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f'],
  ['H265/90000', 'level-id=93;profile-id=1;tier-flag=0;tx-mode=SRST'],
  ['VP9/90000', 'profile-id=1'],
  ['VP9/90000', 'profile-id=3'],
  ['AV1/90000', 'level-idx=5;profile=1;tier=0']
]
const videoPts = [
  ...Array.from({ length: 32 }, (_, i) => 96 + i),
  ...Array.from({ length: 29 }, (_, i) => 35 + i)
]
const audioExtmaps = [
  'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
  'a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time',
  'a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
  'a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid'
]
const videoExtmaps = [
  'a=extmap:14 urn:ietf:params:rtp-hdrext:toffset',
  'a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time',
  'a=extmap:13 urn:3gpp:video-orientation',
  'a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
  'a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay',
  'a=extmap:6 http://www.webrtc.org/experiments/rtp-hdrext/video-content-type',
  'a=extmap:7 http://www.webrtc.org/experiments/rtp-hdrext/video-timing',
  'a=extmap:8 http://www.webrtc.org/experiments/rtp-hdrext/color-space',
  'a=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid',
  'a=extmap:10 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
  'a=extmap:11 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id'
]
const sizeOf = (lines) => lines.reduce((n, l) => n + l.length + 2, 0)

/** Codec block of a live Chrome-like section: [payload types, attribute lines]. */
function codecBlock(kind, header, targetBytes) {
  const pts = []
  const lines = kind === 'video' ? [...videoExtmaps] : [...audioExtmaps]
  const fits = () => sizeOf(header) + sizeOf(lines) + pts.length * 4 >= targetBytes
  if (kind === 'audio') {
    for (const [pt, map, extra] of audioCodecs) {
      pts.push(pt)
      lines.push(`a=rtpmap:${pt} ${map}`, ...extra)
    }
  } else {
    let next = 0
    for (let i = 0; !fits() && next + 1 < videoPts.length; i++) {
      const [map, fmtp] = videoCodecNames[i % videoCodecNames.length]
      const pt = videoPts[next++]
      const rtx = videoPts[next++]
      pts.push(pt, rtx)
      lines.push(`a=rtpmap:${pt} ${map}`, ...rtcpFb(pt))
      if (fmtp) lines.push(`a=fmtp:${pt} ${fmtp}`)
      lines.push(`a=rtpmap:${rtx} rtx/90000`, `a=fmtp:${rtx} apt=${pt}`)
    }
  }
  // Fill the remainder with ssrc cname lines: size filler only (Chrome emits them for sending
  // sections; nothing here or in the library reads a=ssrc).
  for (let i = 1; !fits(); i++)
    lines.push(`a=ssrc:${1000 + i} cname:fakecname${String(i).padStart(8, '0')}`)
  return [pts, lines]
}

export function createFakeWebRtcHub(opts = {}) {
  let nextPcId = 1
  const pcsByFp = new Map()
  const allPcs = new Set()

  class FakeDataChannel extends FakeEventTarget {
    readyState = 'connecting'
    binaryType = 'blob' // Firefox default (Chromium/WebKit use 'arraybuffer'); the library sets it.
    bufferedAmount = 0
    bufferedAmountLowThreshold = 0
    onopen = null
    onclose = null
    onclosing = null
    onerror = null
    onmessage = null
    onbufferedamountlow = null
    #peer = null
    #sendQueue = Promise.resolve()
    sentFrames = []
    constructor(pc, label, init) {
      super()
      this._pc = pc
      this.label = label
      this.ordered = init.ordered ?? true
      this.maxRetransmits = init.maxRetransmits ?? null
      this.maxPacketLifeTime = init.maxPacketLifeTime ?? null
      this.protocol = init.protocol ?? ''
      this.negotiated = Boolean(init.negotiated)
      this.id = init.id ?? null
    }
    get _peer() {
      return this.#peer
    }
    _link(other) {
      this.#peer = other
    }
    _markOpen() {
      if (this.readyState !== 'connecting') return false
      this.readyState = 'open'
      return true
    }
    send(data) {
      // webrtc-pc: send() throws InvalidStateError unless the channel is "open".
      if (this.readyState !== 'open') throw domError('InvalidStateError', 'Channel not open')
      const size = byteLengthOf(data)
      const max = this._pc.sctp?.maxMessageSize
      if (max && size > max) throw new TypeError('Message too large')
      let payload = data
      if (data instanceof ArrayBuffer) payload = data.slice(0)
      else if (ArrayBuffer.isView(data)) {
        payload = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
      }
      this.sentFrames.push(payload)
      // bufferedAmount grows synchronously and drains later (when the SCTP stack sends it).
      this.bufferedAmount += size
      setTimeout(() => this.#drain(size), opts.drainDelayMs ?? 0)
      const peer = this.#peer
      if (!peer || peer.readyState !== 'open') return
      const deliver = () => {
        if (peer.readyState !== 'open' || this._pc._dead || peer._pc._dead) return
        let out = payload
        if (opts.onWireMessage) {
          const override = opts.onWireMessage(this.label, payload, peer, this)
          if (override === false) return
          if (override !== undefined) out = override
        }
        if (out instanceof ArrayBuffer) {
          out = out.slice(0)
          if (peer.binaryType === 'blob' && typeof Blob === 'function') out = new Blob([out])
        }
        peer._dispatch('message', { data: out })
      }
      if (opts.delayMs) {
        const ms = opts.delayMs(this.label, payload, this)
        if (this.ordered) {
          // Preserve SCTP ordered delivery.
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
    #drain(size) {
      // webrtc-pc: bufferedAmount does not decrease once the channel is closed.
      if (this.readyState === 'closed') return
      const before = this.bufferedAmount
      this.bufferedAmount = Math.max(0, before - size)
      if (
        before > this.bufferedAmountLowThreshold &&
        this.bufferedAmount <= this.bufferedAmountLowThreshold
      ) {
        this._dispatch('bufferedamountlow')
      }
    }
    close() {
      // webrtc-pc: close() moves to "closing"; queued data is still sent, then both ends close
      // asynchronously and fire 'close'.
      if (this.readyState === 'closing' || this.readyState === 'closed') return
      this.readyState = 'closing'
      const peer = this.#peer
      void this.#sendQueue.then(() =>
        setTimeout(() => {
          this._finishClose()
          if (peer && !this._pc._dead && !peer._pc._dead) peer._remoteClosing()
        }, 0)
      )
    }
    _remoteClosing() {
      if (this.readyState === 'closed') return
      if (this.readyState !== 'closing') {
        this.readyState = 'closing'
        this._dispatch('closing')
      }
      this._finishClose()
    }
    _finishClose() {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      this._dispatch('close')
    }
    /** RTCPeerConnection.close(): the channel is closed abruptly, no events fire. */
    _abort() {
      this.readyState = 'closed'
    }
  }

  class FakeRtpSender {
    replaced = []
    constructor(pc, transceiver, track, streams) {
      this._pc = pc
      this._transceiver = transceiver
      this.track = track
      this._streams = streams
      this._msidTrackId = track?.id ?? ''
      // Option: an engine without RTCRtpSender.setStreams() (Chrome < 76, Firefox < 113).
      if (opts.noSetStreams) this.setStreams = undefined
    }
    /** Test-only: the first stream passed to addTrack(). */
    get stream() {
      return this._streams[0]
    }
    get transport() {
      return null
    }
    replaceTrack(next) {
      const pc = this._pc
      const t = this._transceiver
      // webrtc-pc replaceTrack(): kind check and stopped check are synchronous, the swap itself
      // goes through the operations chain; no renegotiation and no event on the remote side.
      if (next && next.kind !== undefined && next.kind !== t.kind) {
        return Promise.reject(new TypeError('replaceTrack() cannot change the track kind'))
      }
      if (pc.signalingState === 'closed' || t.stopped) {
        return Promise.reject(domError('InvalidStateError', 'RTCPeerConnection is closed'))
      }
      return pc._enqueue(async () => {
        if (opts.faults?.replaceTrack?.(pc) === 'throw') {
          throw new Error('injected replaceTrack failure')
        }
        if (t.stopped) throw domError('InvalidStateError', 'Transceiver is stopped')
        this.replaced.push(next)
        this.track = next
      })
    }
    setStreams(...streams) {
      this._streams = streams
    }
    _encoding = { active: true }
    _setting = false
    getParameters() {
      return {
        encodings: [{ ...this._encoding }],
        codecs: [],
        headerExtensions: [],
        rtcp: {}
      }
    }
    async setParameters(parameters) {
      const pc = this._pc
      pc.setParametersCalls = (pc.setParametersCalls ?? 0) + 1
      if (this._setting) throw domError('InvalidStateError', 'setParameters() already pending')
      if (pc.signalingState === 'closed' || this._transceiver.stopped) {
        throw domError('InvalidStateError', 'RTCPeerConnection is closed')
      }
      const encoding = parameters?.encodings?.[0]
      if (!encoding || parameters.encodings.length !== 1) {
        throw domError('InvalidModificationError', 'encodings changed')
      }
      if (encoding.scaleResolutionDownBy !== undefined && encoding.scaleResolutionDownBy < 1) {
        throw new RangeError('scaleResolutionDownBy must be >= 1.0')
      }
      this._setting = true
      try {
        await null
        if (opts.faults?.setParameters?.(this, encoding) === 'throw') {
          throw domError('OperationError', 'injected setParameters failure')
        }
        this._encoding = { ...encoding }
      } finally {
        this._setting = false
      }
    }
    async getStats() {
      return new Map()
    }
  }

  class FakeRTCPeerConnection extends FakeEventTarget {
    signalingState = 'stable'
    connectionState = 'new'
    iceConnectionState = 'new'
    iceGatheringState = 'complete'
    pendingLocalDescription = null
    pendingRemoteDescription = null
    currentLocalDescription = null
    currentRemoteDescription = null
    sctp = { maxMessageSize: 262144 }
    onicecandidate = null
    onicegatheringstatechange = null
    onconnectionstatechange = null
    onsignalingstatechange = null
    ontrack = null
    ondatachannel = null
    onnegotiationneeded = null
    addTrackCalls = 0
    createdOffers = []
    rollbacks = 0
    _dead = false
    #channels = new Map()
    #transceivers = []
    #remoteStreams = new Map()
    /** Negotiated m-sections ({ kind, mid }) of the last stable state, in m-line order. */
    #mlines = []
    /** m-sections of the pending local/remote offer. */
    #pendingSections = null
    /** Transceivers associated / created by the pending offer (undone by rollback). */
    #pendingAssociated = []
    #pendingCreated = []
    /** Descriptions this pc created: sdp -> sections with their transceivers. */
    // webrtc-pc [[LastCreatedOffer]] / [[LastCreatedAnswer]]: only these may be applied by SLD.
    #created = new Map()
    #lastCreated = { offer: null, answer: null }
    #sdpVersion = 1
    #ops = Promise.resolve()
    #remotePc = null
    #unmuteWhenConnected = new Set()
    constructor(config = {}) {
      super()
      validateConfig(config)
      this._config = config
      const n = opts.nextCertIndex ? opts.nextCertIndex() : nextPcId++
      const hex = n.toString(16).padStart(2, '0')
      this._fp = Array.from({ length: 32 }, () => hex).join(':')
      pcsByFp.set(this._fp, this)
      allPcs.add(this)
    }
    get localDescription() {
      return this.pendingLocalDescription ?? this.currentLocalDescription
    }
    get remoteDescription() {
      return this.pendingRemoteDescription ?? this.currentRemoteDescription
    }
    get _remotePc() {
      return this.#remotePc
    }
    getConfiguration() {
      return { ...this._config }
    }
    _getChannel(id) {
      return this.#channels.get(id)
    }
    /** webrtc-pc operations chain: offer/answer/description/candidate ops run one at a time. */
    _enqueue(fn) {
      if (this.signalingState === 'closed') {
        return Promise.reject(domError('InvalidStateError', 'RTCPeerConnection is closed'))
      }
      const p = this.#ops.then(() => {
        if (this.signalingState === 'closed') {
          throw domError('InvalidStateError', 'RTCPeerConnection is closed')
        }
        return fn()
      })
      this.#ops = p.catch(() => {})
      return p
    }
    #setSignalingState(state) {
      if (this.signalingState === state) return
      this.signalingState = state
      this._dispatch('signalingstatechange')
    }
    _setConnectionState(state) {
      if (this.connectionState === state || this.connectionState === 'closed') return
      this.connectionState = state
      this.iceConnectionState = state === 'connecting' ? 'checking' : state
      this._dispatch('connectionstatechange')
      if (state === 'connected') {
        for (const t of this.#unmuteWhenConnected) this.#scheduleUnmute(t)
        this.#unmuteWhenConnected.clear()
      }
    }

    createDataChannel(label, init = {}) {
      if (this.signalingState === 'closed') {
        throw domError('InvalidStateError', 'RTCPeerConnection is closed')
      }
      if (Buffer.byteLength(String(label)) > 65535) throw new TypeError('label too long')
      if (Buffer.byteLength(String(init.protocol ?? '')) > 65535) {
        throw new TypeError('protocol too long')
      }
      if (init.maxRetransmits != null && init.maxPacketLifeTime != null) {
        throw new TypeError('maxRetransmits and maxPacketLifeTime are mutually exclusive')
      }
      if (init.negotiated && init.id == null) {
        throw new TypeError('negotiated channels need an id')
      }
      if (init.id != null && (init.id < 0 || init.id > 65534)) {
        throw new TypeError('id out of range')
      }
      if (init.id != null && this.#channels.has(init.id)) {
        throw domError('OperationError', `data channel id ${init.id} is in use`)
      }
      const ch = new FakeDataChannel(this, String(label), init)
      this.#channels.set(init.id ?? label, ch)
      return ch
    }

    addTrack(track, ...streams) {
      this.addTrackCalls++
      if (this.signalingState === 'closed') {
        throw domError('InvalidStateError', 'RTCPeerConnection is closed')
      }
      if (opts.faults?.addTrack?.(this) === 'throw') throw new Error('injected addTrack failure')
      streams = streams.filter(Boolean)
      if (this.getSenders().some((s) => s.track === track)) {
        // Spec: a track can have at most one sender per RTCPeerConnection.
        throw domError('InvalidAccessError', 'Track already has a sender')
      }
      const kind = track.kind ?? 'audio'
      // webrtc-pc addTrack(): reuse a transceiver whose sender never sent and has no track
      // (typically created by a remote offer), otherwise create a new one (= a new m-section).
      const reusable = this.#transceivers.find(
        (t) => !t.stopped && t.kind === kind && t.sender.track === null && !t.everSent
      )
      if (reusable) {
        const sender = reusable.sender
        sender.track = track
        sender._streams = streams
        sender._msidTrackId = track.id
        reusable.direction = directionOf(true, hasRecv(reusable.direction))
        return sender
      }
      const t = this.#newTransceiver(kind, 'sendrecv', false)
      t.sender.track = track
      t.sender._streams = streams
      t.sender._msidTrackId = track.id
      return t.sender
    }
    #newTransceiver(kind, direction, createdByRemote) {
      const pc = this
      const t = {
        mid: null,
        kind,
        direction,
        currentDirection: null,
        firedDirection: null,
        everSent: false,
        stopped: false,
        createdByRemote,
        remoteStreams: [],
        sender: null,
        receiver: null
      }
      t.sender = new FakeRtpSender(this, t, null, [])
      const track = new FakeRemoteTrack(kind, () => {
        const remote = pc.#remotePc
        if (!remote || t.mid === null) return null
        return remote.#transceivers.find((x) => x.mid === t.mid)?.sender.track ?? null
      })
      t.receiver = {
        track,
        transport: null,
        getParameters: () => ({ codecs: [], headerExtensions: [], rtcp: {} }),
        getStats: async () => new Map(),
        getContributingSources: () => [],
        getSynchronizationSources: () => []
      }
      t.transceiver = {
        get mid() {
          return t.mid
        },
        get direction() {
          return t.direction
        },
        set direction(value) {
          // webrtc-pc: only [[Direction]] changes; negotiation applies it.
          if (t.stopped || pc.signalingState === 'closed') {
            throw domError('InvalidStateError', 'Transceiver is stopped')
          }
          t.direction = value
        },
        get currentDirection() {
          return t.currentDirection
        },
        sender: t.sender,
        receiver: t.receiver,
        get stopped() {
          return t.stopped
        }
      }
      this.#transceivers.push(t)
      return t
    }
    removeTrack(sender) {
      if (this.signalingState === 'closed') {
        throw domError('InvalidStateError', 'RTCPeerConnection is closed')
      }
      const fault = opts.faults?.removeTrack?.(this)
      if (fault === 'throw') throw new Error('injected removeTrack failure')
      if (fault === 'silent') return
      if (!sender || sender._pc !== this) {
        throw domError('InvalidAccessError', 'Sender was not created by this connection')
      }
      const t = sender._transceiver
      if (t.stopped || sender.track === null) return
      // webrtc-pc removeTrack(): track becomes null synchronously, the transceiver stays (its
      // m-section remains) and its direction drops "send".
      sender.track = null
      t.direction = directionOf(false, hasRecv(t.direction))
    }
    getSenders() {
      return this.#transceivers.filter((t) => !t.stopped).map((t) => t.sender)
    }
    getReceivers() {
      return this.#transceivers.filter((t) => !t.stopped).map((t) => t.receiver)
    }
    getTransceivers() {
      return this.#transceivers.map((t) => t.transceiver)
    }
    /** Test-only: stop the transceiver of `sender` (as after the peer rejected its m-section). */
    _stopTransceiverOf(sender) {
      const t = this.#transceivers.find((x) => x.sender === sender)
      if (!t) return
      t.stopped = true
      t.currentDirection = 'stopped'
    }

    #nextMid(sections) {
      let max = -1
      const seen = [
        ...this.#mlines,
        ...(this.#pendingSections ?? []),
        ...(sections ?? []),
        ...this.#transceivers
      ]
      for (const s of seen) {
        const n = Number(s.mid)
        if (s.mid !== null && Number.isInteger(n) && n > max) max = n
      }
      return String(max + 1)
    }
    #msidsOf(t, direction) {
      if (!hasSend(direction)) return []
      const s = t.sender
      return s._streams.length > 0
        ? s._streams.map((stream) => [stream.id, s._msidTrackId])
        : [['-', s._msidTrackId]]
    }
    #buildSdp(sections, type) {
      const out = [
        'v=0',
        `o=- ${this._fp.slice(0, 2).replace(/\W/g, '')}0000 ${this.#sdpVersion++} IN IP4 127.0.0.1`,
        's=-',
        't=0 0',
        ...(sections.length ? [`a=group:BUNDLE ${sections.map((s) => s.mid).join(' ')}`] : []),
        `a=fingerprint:sha-256 ${this._fp}`
      ]
      const targets =
        opts.sdpSectionBytes === false ? null : { ...defaultSectionBytes, ...opts.sdpSectionBytes }
      const hex = this._fp.slice(0, 2)
      const transport = targets
        ? [
            'c=IN IP4 0.0.0.0',
            `a=ice-ufrag:u${hex}x`,
            `a=ice-pwd:${hex.repeat(12)}`,
            'a=ice-options:trickle',
            `a=fingerprint:sha-256 ${this._fp}`,
            `a=setup:${type === 'offer' ? 'actpass' : 'active'}`
          ]
        : []
      for (const s of sections) {
        if (s.kind === 'application') {
          out.push(
            'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
            ...transport,
            `a=mid:${s.mid}`,
            'a=sctp-port:5000',
            `a=max-message-size:${this.sctp.maxMessageSize}`
          )
          continue
        }
        const live = s.t && !s.t.stopped
        if (!targets || !live) {
          // Legacy minimal layout, or a section with no live transceiver (Chrome keeps those tiny).
          const [pt, rtpmap] = (codecLine[s.kind] ?? codecLine.audio).split(' ')
          out.push(`m=${s.kind} 9 UDP/TLS/RTP/SAVPF ${pt}`, `a=mid:${s.mid}`, `a=${s.direction}`)
          for (const [sid, tid] of s.msids) out.push(`a=msid:${sid} ${tid}`)
          out.push(`a=rtpmap:${pt} ${rtpmap}`)
          continue
        }
        const header = [
          `m=${s.kind} 9 UDP/TLS/RTP/SAVPF`,
          ...transport,
          `a=mid:${s.mid}`,
          `a=${s.direction}`,
          ...s.msids.map(([sid, tid]) => `a=msid:${sid} ${tid}`),
          'a=rtcp:9 IN IP4 0.0.0.0',
          'a=rtcp-mux',
          ...(s.kind === 'video' ? ['a=rtcp-rsize'] : [])
        ]
        const [pts, codecs] = codecBlock(
          s.kind,
          header,
          targets[s.kind] ?? defaultSectionBytes.audio
        )
        header[0] = `m=${s.kind} 9 UDP/TLS/RTP/SAVPF ${pts.join(' ')}`
        out.push(...header, ...codecs)
      }
      return out.join('\r\n') + '\r\n'
    }

    createOffer() {
      return this._enqueue(() => this.#offerNow())
    }
    #offerNow() {
      if (this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') {
        // webrtc-pc 4.4.1.5: createOffer in have-remote-offer/pranswer rejects.
        throw domError('InvalidStateError', `createOffer() in ${this.signalingState}`)
      }
      if (opts.faults?.createOffer?.(this) === 'throw') {
        throw new Error('injected createOffer failure')
      }
      // JSEP 5.2.2: keep the previously negotiated m-sections (in order), then append new ones.
      const sections = []
      for (const line of this.#mlines) {
        if (line.kind === 'application') {
          sections.push({ kind: 'application', mid: line.mid })
          continue
        }
        const t = this.#transceivers.find((x) => x.mid === line.mid && !x.stopped)
        sections.push(
          t
            ? {
                kind: t.kind,
                mid: t.mid,
                direction: t.direction,
                msids: this.#msidsOf(t, t.direction),
                t
              }
            : { kind: line.kind, mid: line.mid, direction: 'inactive', msids: [] }
        )
      }
      if (this.#channels.size > 0 && !sections.some((s) => s.kind === 'application')) {
        sections.push({ kind: 'application', mid: this.#nextMid(sections) })
      }
      for (const t of this.#transceivers) {
        if (t.stopped || sections.some((s) => s.t === t)) continue
        // Unassociated transceivers get a new mid; ones associated only by a pending local
        // offer (re-offer in have-local-offer) keep theirs.
        if (t.mid !== null && !this.#pendingAssociated.includes(t)) continue
        const mid = t.mid ?? this.#nextMid(sections)
        sections.push({
          kind: t.kind,
          mid,
          direction: t.direction,
          msids: this.#msidsOf(t, t.direction),
          t
        })
      }
      const sdp = this.#buildSdp(sections, 'offer')
      if (this.#lastCreated.offer) this.#created.delete(this.#lastCreated.offer)
      this.#lastCreated.offer = sdp
      this.#created.set(sdp, sections)
      this.createdOffers.push(sdp)
      return { type: 'offer', sdp }
    }

    createAnswer() {
      return this._enqueue(() => this.#answerNow())
    }
    #answerNow() {
      if (this.signalingState !== 'have-remote-offer') {
        throw domError('InvalidStateError', `createAnswer() in state ${this.signalingState}`)
      }
      const sections = this.#pendingSections.map((remote) => {
        if (remote.kind === 'application') return { kind: 'application', mid: remote.mid }
        const t = this.#transceivers.find((x) => x.mid === remote.mid)
        // JSEP 5.3.1: answer direction = local preference intersected with the reversed offer.
        const direction = t
          ? intersectDirection(t.direction, reverseDirection(remote.direction))
          : 'inactive'
        return {
          kind: remote.kind,
          mid: remote.mid,
          direction,
          msids: t ? this.#msidsOf(t, direction) : [],
          t
        }
      })
      const sdp = this.#buildSdp(sections, 'answer')
      if (this.#lastCreated.answer) this.#created.delete(this.#lastCreated.answer)
      this.#lastCreated.answer = sdp
      this.#created.set(sdp, sections)
      return { type: 'answer', sdp }
    }

    setLocalDescription(desc) {
      return this._enqueue(async () => {
        if (desc?.type !== 'rollback' && opts.faults?.setLocalDescription?.(this) === 'throw') {
          throw new Error('injected setLocalDescription failure')
        }
        if (!desc || desc.sdp === undefined || desc.sdp === '') {
          // webrtc-pc: implicit description (perfect negotiation helper).
          if (desc?.type === 'rollback') return this.#rollback()
          const type =
            this.signalingState === 'have-remote-offer' ||
            this.signalingState === 'have-local-pranswer'
              ? 'answer'
              : 'offer'
          desc = type === 'offer' ? this.#offerNow() : this.#answerNow()
        }
        if (desc.type === 'rollback') return this.#rollback()
        if (desc.type === 'offer') {
          if (this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') {
            throw domError(
              'InvalidStateError',
              `setLocalDescription(offer) in ${this.signalingState}`
            )
          }
        } else if (desc.type === 'answer' || desc.type === 'pranswer') {
          if (
            this.signalingState !== 'have-remote-offer' &&
            this.signalingState !== 'have-local-pranswer'
          ) {
            throw domError(
              'InvalidStateError',
              `setLocalDescription(${desc.type}) in ${this.signalingState}`
            )
          }
        } else {
          throw new TypeError(`Unknown description type ${desc.type}`)
        }
        const sections = this.#created.get(desc.sdp)
        if (!sections) {
          // The library must not munge local SDP; browsers reject most munging anyway.
          throw domError('InvalidModificationError', 'SDP does not match a created description')
        }
        if (!parseSdp(desc.sdp).fingerprint) {
          throw domError('OperationError', 'SDP has no DTLS fingerprint')
        }
        const description = { type: desc.type, sdp: desc.sdp }
        if (desc.type === 'offer') {
          if (this.signalingState === 'have-local-offer') this.#undoPendingAssociations()
          for (const s of sections) {
            if (s.t && s.t.mid === null && !s.t.stopped) {
              s.t.mid = s.mid
              this.#pendingAssociated.push(s.t)
            }
          }
          this.#pendingSections = sections.map(({ kind, mid }) => ({ kind, mid }))
          this.pendingLocalDescription = description
          this.#setSignalingState('have-local-offer')
        } else {
          const events = this.#newEventBatch()
          for (const s of sections) {
            if (!s.t) continue
            // webrtc-pc SLD(answer): CurrentDirection/FiredDirection := answer direction; a
            // transceiver that stops receiving loses its remote track.
            if (hasRecv(s.t.firedDirection) && !hasRecv(s.direction)) {
              this.#processRemovalOfRemoteTrack(s.t, events)
            }
            s.t.currentDirection = s.direction
            s.t.firedDirection = s.direction
            if (hasSend(s.direction)) s.t.everSent = true
          }
          this.currentLocalDescription = description
          this.currentRemoteDescription = this.pendingRemoteDescription
          this.pendingLocalDescription = null
          this.pendingRemoteDescription = null
          this.#mlines = this.#pendingSections.map(({ kind, mid }) => ({ kind, mid }))
          this.#pendingSections = null
          this.#pendingAssociated = []
          this.#pendingCreated = []
          this.#setSignalingState('stable')
          this.#flushEvents(events)
        }
        queueMicrotask(() => this.onicecandidate?.({ candidate: null }))
      })
    }
    #undoPendingAssociations() {
      for (const t of this.#pendingAssociated) t.mid = null
      this.#pendingAssociated = []
    }
    #rollback() {
      if (
        this.signalingState !== 'have-local-offer' &&
        this.signalingState !== 'have-remote-offer'
      ) {
        throw domError('InvalidStateError', `rollback in ${this.signalingState}`)
      }
      this.rollbacks++
      // JSEP 5.7: transceivers associated by the rolled-back offer lose their mid; transceivers it
      // created (and that no addTrack() has claimed since) are removed.
      this.#undoPendingAssociations()
      for (const t of this.#pendingCreated) {
        if (t.sender.track !== null || t.everSent) continue
        const events = this.#newEventBatch()
        this.#setRemoteStreams(t, [], events)
        this.#flushEvents(events)
        t.receiver.track._end()
        t.stopped = true
        this.#transceivers.splice(this.#transceivers.indexOf(t), 1)
      }
      this.#pendingCreated = []
      this.#pendingSections = null
      this.pendingLocalDescription = null
      this.pendingRemoteDescription = null
      this.#setSignalingState('stable')
    }

    setRemoteDescription(desc) {
      return this._enqueue(async () => {
        if (opts.faults?.setRemoteDescription?.(this) === 'throw') {
          throw new Error('injected setRemoteDescription failure')
        }
        if (desc?.type === 'rollback') return this.#rollback()
        if (desc?.type === 'offer') {
          // Stricter than the current spec's implicit rollback (not in every browser): perfect
          // negotiation must roll back explicitly before applying a colliding offer.
          if (this.signalingState !== 'stable' && this.signalingState !== 'have-remote-offer') {
            throw domError(
              'InvalidStateError',
              `setRemoteDescription(offer) in ${this.signalingState}`
            )
          }
        } else if (desc?.type === 'answer' || desc?.type === 'pranswer') {
          if (
            this.signalingState !== 'have-local-offer' &&
            this.signalingState !== 'have-remote-pranswer'
          ) {
            throw domError(
              'InvalidStateError',
              `setRemoteDescription(${desc.type}) in ${this.signalingState}`
            )
          }
        } else {
          throw new TypeError(`Unknown description type ${desc?.type}`)
        }
        if (typeof desc.sdp !== 'string') throw new TypeError('sdp must be a string')
        const parsed = parseSdp(desc.sdp)
        if (!parsed.fingerprint) throw domError('OperationError', 'SDP has no DTLS fingerprint')
        const description = { type: desc.type, sdp: desc.sdp }
        const remote = pcsByFp.get(parsed.fingerprint)
        if (remote && remote !== this) this.#remotePc = remote

        const events = this.#newEventBatch()
        if (desc.type === 'offer') {
          if (this.signalingState === 'have-remote-offer') this.#rollbackRemoteForReoffer()
          const media = parsed.sections.filter((s) => s.kind === 'audio' || s.kind === 'video')
          // Validate before mutating anything: an established mid must keep its kind.
          for (const s of media) {
            const t = this.#transceivers.find((x) => x.mid === s.mid)
            if (t && t.kind !== s.kind) {
              throw domError('InvalidAccessError', `m-section ${s.mid} changed kind`)
            }
          }
          for (const s of media) {
            let t = this.#transceivers.find((x) => x.mid === s.mid)
            if (!t) {
              // JSEP 5.10: associate a free addTrack() transceiver of the same kind, else create one.
              t = this.#transceivers.find(
                (x) => x.mid === null && !x.stopped && !x.createdByRemote && x.kind === s.kind
              )
              if (t) {
                t.mid = s.mid
                this.#pendingAssociated.push(t)
              } else {
                t = this.#newTransceiver(s.kind, 'recvonly', true)
                t.mid = s.mid
                this.#pendingCreated.push(t)
              }
            }
            this.#processRemoteTracks(t, reverseDirection(s.direction), s.msids, events)
          }
          this.#pendingSections = parsed.sections.map(({ kind, mid, direction }) => ({
            kind,
            mid,
            direction
          }))
          this.pendingRemoteDescription = description
          this.#setSignalingState('have-remote-offer')
        } else {
          for (const s of parsed.sections) {
            if (s.kind !== 'audio' && s.kind !== 'video') continue
            const t = this.#transceivers.find((x) => x.mid === s.mid)
            if (!t) throw domError('OperationError', `answer has unknown mid ${s.mid}`)
            const direction = reverseDirection(s.direction)
            this.#processRemoteTracks(t, direction, s.msids, events)
            t.currentDirection = direction
            if (hasSend(direction)) t.everSent = true
          }
          this.currentRemoteDescription = description
          this.currentLocalDescription = this.pendingLocalDescription
          this.pendingLocalDescription = null
          this.pendingRemoteDescription = null
          this.#mlines = this.#pendingSections.map(({ kind, mid }) => ({ kind, mid }))
          this.#pendingSections = null
          this.#pendingAssociated = []
          this.#pendingCreated = []
          this.#setSignalingState('stable')
          if (this.#remotePc && this.connectionState === 'new') this.#connect(this.#remotePc)
        }
        this.#flushEvents(events)
      })
    }
    #rollbackRemoteForReoffer() {
      // A second remote offer replaces the pending one (have-remote-offer -> have-remote-offer).
      for (const t of this.#pendingAssociated) t.mid = null
      this.#pendingAssociated = []
    }

    #newEventBatch() {
      return { mute: [], remove: [], add: [], track: [] }
    }
    /** webrtc-pc "set the associated remote streams". */
    #setRemoteStreams(t, msids, events) {
      const ids = [...new Set(msids.map(([sid]) => sid).filter((sid) => sid && sid !== '-'))]
      const next = ids.map((id) => {
        let stream = this.#remoteStreams.get(id)
        if (
          stream &&
          opts.freshRemoteStreams &&
          !this.#transceivers.some((x) => x.remoteStreams.includes(stream))
        ) {
          // Chromium: a remote stream no receiver references any more is forgotten, so a later
          // msid with the same id yields a NEW MediaStream object.
          stream = undefined
        }
        if (!stream) {
          // One MediaStream object per stream id per connection, reused for later tracks.
          stream = new FakeMediaStream(id)
          this.#remoteStreams.set(id, stream)
        }
        return stream
      })
      const track = t.receiver.track
      for (const stream of t.remoteStreams) {
        if (!next.includes(stream)) events.remove.push([stream, track])
      }
      let added = false
      for (const stream of next) {
        if (!t.remoteStreams.includes(stream)) {
          events.add.push([stream, track])
          added = true
        }
      }
      t.remoteStreams = next
      return added
    }
    /** webrtc-pc "process remote tracks" for one m-section; `direction` is our point of view. */
    #processRemoteTracks(t, direction, msids, events) {
      const added = this.#setRemoteStreams(t, hasRecv(direction) ? msids : [], events)
      if (hasRecv(direction) && (!hasRecv(t.firedDirection) || added)) {
        // Process the addition of a remote track: the track event (ontrack) fires.
        events.track.push(t)
      }
      if (!hasRecv(direction) && hasRecv(t.firedDirection)) {
        this.#processRemovalOfRemoteTrack(t, events)
      }
      t.firedDirection = direction
    }
    #processRemovalOfRemoteTrack(t, events) {
      // The remote track leaves its streams and is muted (not ended: the transceiver lives on).
      for (const stream of t.remoteStreams) events.remove.push([stream, t.receiver.track])
      t.remoteStreams = []
      if (!t.receiver.track.muted) events.mute.push(t.receiver.track)
      this.#unmuteWhenConnected.delete(t)
    }
    #flushEvents(events) {
      // webrtc-pc order: mute, removetrack, addtrack, then track events in m-section order.
      for (const track of events.mute) track._setMuted(true)
      for (const [stream, track] of events.remove) stream._uaRemoveTrack(track)
      for (const [stream, track] of events.add) stream._uaAddTrack(track)
      for (const t of events.track) {
        if (this.signalingState === 'closed') return
        this._dispatch('track', {
          track: t.receiver.track,
          streams: [...t.remoteStreams],
          receiver: t.receiver,
          transceiver: t.transceiver
        })
        if (this.connectionState === 'connected') this.#scheduleUnmute(t)
        else this.#unmuteWhenConnected.add(t)
      }
    }
    #scheduleUnmute(t) {
      // Media starts flowing shortly after the track event once the transport is up.
      setTimeout(() => {
        if (this.signalingState === 'closed' || this._dead || !hasRecv(t.firedDirection)) return
        t.receiver.track._setMuted(false)
      }, 0)
    }

    #connect(remote) {
      const pcs = [this, remote].filter((p) => p.signalingState !== 'closed' && !p._dead)
      for (const p of pcs) p._setConnectionState('connecting')
      const negotiatedIds = [...this.#channels.keys()].filter((k) => typeof k === 'number')
      for (const id of negotiatedIds) {
        const a = this.#channels.get(id)
        const b = remote.#channels.get(id)
        if (a && b) {
          a._link(b)
          b._link(a)
        }
      }
      const openOrder = opts.openOrder ?? negotiatedIds.sort((x, y) => x - y)
      queueMicrotask(() => {
        for (const p of pcs) {
          if (p.connectionState === 'connecting') p._setConnectionState('connected')
        }
        if (this.connectionState !== 'connected') return
        for (let idx = 0; idx < openOrder.length; idx++) {
          const id = openOrder[idx]
          const delay = opts.staggerOpenMs ? idx * opts.staggerOpenMs : 0
          const openPair = () => {
            if (this._dead || remote._dead) return
            const ca = this.#channels.get(id)
            const cb = remote.#channels.get(id)
            if (!ca || !cb || ca._peer !== cb) return
            // Both ends are open before either 'open' handler runs, so a message sent from the
            // first handler is not lost (a real remote end buffers until it is open).
            const fire = [ca, cb].filter((c) => c._markOpen())
            for (const c of fire) c._dispatch('open')
          }
          if (delay > 0) setTimeout(openPair, delay)
          else queueMicrotask(openPair)
        }
      })
    }

    addIceCandidate(candidate) {
      return this._enqueue(async () => {
        if (!this.remoteDescription && candidate && candidate.candidate !== '') {
          throw domError('InvalidStateError', 'No remote description')
        }
      })
    }
    async getStats() {
      return new Map()
    }
    close() {
      this._close(opts.remoteCloseDelayMs ?? 0)
    }
    /**
     * webrtc-pc close(): states become 'closed' WITHOUT firing events, data channels close
     * abruptly (no 'close' event locally), transceivers stop and receiver tracks end (no 'ended').
     * The peer only learns via its data channels closing (SCTP ABORT) after `peerDelayMs`.
     */
    _close(peerDelayMs) {
      if (this.signalingState === 'closed') return
      this.signalingState = 'closed'
      this.connectionState = 'closed'
      this.iceConnectionState = 'closed'
      for (const ch of this.#channels.values()) ch._abort()
      for (const t of this.#transceivers) {
        t.stopped = true
        t.currentDirection = 'stopped'
        t.receiver.track._end()
      }
      const remote = this.#remotePc
      if (remote && !this._dead && !remote._dead) {
        setTimeout(() => remote._peerGone(this), peerDelayMs)
      }
    }
    _peerGone(gone) {
      if (this.signalingState === 'closed' || this._dead) return
      for (const ch of this.#channels.values()) {
        if (ch._peer?._pc === gone) ch._remoteClosing()
      }
      // RTP stops: remote tracks mute.
      for (const t of this.#transceivers) t.receiver.track._setMuted(true)
    }
  }

  function validateConfig(config) {
    // webrtc-pc "validate the ICE server configuration".
    for (const server of config?.iceServers ?? []) {
      if (!server || server.urls === undefined) throw new TypeError('iceServer.urls is required')
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
      if (urls.length === 0) throw new SyntaxError('iceServer.urls is empty')
      for (const url of urls) {
        const m = /^(stuns?|turns?):/i.exec(String(url))
        if (!m) throw new SyntaxError(`Invalid ICE server URL ${url}`)
        if (
          /^turns?$/i.test(m[1]) &&
          (server.username === undefined || server.credential === undefined)
        ) {
          throw domError('InvalidAccessError', 'TURN server needs username and credential')
        }
      }
    }
  }

  return {
    FakeRTCPeerConnection,
    FakeMediaStream,
    allPcs,
    peerOf(pc) {
      return pc._remotePc ?? null
    },
    kill(pc) {
      if (pc.signalingState === 'closed' || pc._dead) return
      pc._dead = true
      pc._setConnectionState('failed')
    },
    vanish(pc, { channelCloseDelayMs = 0 } = {}) {
      pc._close(channelCloseDelayMs)
    }
  }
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
        // opts.maxSignalChars: a relay that silently drops larger events (send still succeeds).
        const dropped =
          opts.maxSignalChars !== undefined && JSON.stringify(signal).length > opts.maxSignalChars
        sentSignals.push({ from: discovery.self, to, signal, ...(dropped ? { dropped } : {}) })
        const target = members.get(to)
        if (!target) return false
        if (dropped) return true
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
    },
    /** Resume roster broadcasts and send the current roster to every member. */
    thawRoster() {
      rosterFrozen = false
      broadcastRoster()
    }
  }
}

/**
 * A local (capture-side) MediaStreamTrack. stop() ends it silently (mediacapture-main: no 'ended'
 * event); `_end()` is a user-agent-initiated end (device unplugged, permission revoked, the
 * browser's "Stop sharing" button) and fires 'ended'.
 */
export class FakeLocalTrack extends FakeEventTarget {
  enabled = true
  muted = false
  readyState = 'live'
  label = ''
  contentHint = ''
  onended = null
  onmute = null
  onunmute = null
  constructor(id, kind = 'audio') {
    super()
    this.id = id
    this.kind = kind
  }
  stop() {
    this.readyState = 'ended'
  }
  _end() {
    if (this.readyState === 'ended') return
    this.readyState = 'ended'
    this._dispatch('ended')
  }
  getSettings() {
    return {}
  }
  getConstraints() {
    return {}
  }
}

export function makeFakeStream(id, kind = 'audio') {
  const tracks = [new FakeLocalTrack(`${id}-t1`, kind)]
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

export const makeFakeTrack = (id, kind = 'audio') => new FakeLocalTrack(id, kind)

/**
 * m-section counts of an SDP by kind and state: `active` = sending and/or receiving, `inactive` =
 * port != 0 but direction inactive (full-size if its transceiver is alive, minimal for a
 * placeholder with none), `rejected` = port 0.
 */
export function countMediaSections(sdp) {
  const counts = {
    audio: 0,
    video: 0,
    application: 0,
    active: 0,
    inactive: 0,
    rejected: 0,
    total: 0
  }
  for (const s of parseSdp(sdp).sections) {
    counts.total++
    if (s.kind in counts) counts[s.kind]++
    if (s.kind !== 'audio' && s.kind !== 'video') continue
    if (s.port === 0) counts.rejected++
    else if (s.direction === 'inactive') counts.inactive++
    else counts.active++
  }
  return counts
}

/**
 * Length (UTF-16 code units, as PeerLink measures it) of an in-band control frame carrying `sdp`.
 * The caller passes the wire prefix so a drift from PeerLink's real frame shows up in the test that
 * compares this against a captured frame.
 */
export function rtcFrameLength(prefix, kind, sdp, extra = {}) {
  return (prefix + JSON.stringify({ kind, sdp, ...extra })).length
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
