import type { PeerStreamMeta } from './room.js'

/** Remote audio streams voice plays per peer (a playback cap, not a wire limit). */
const maxPlayedAudioStreamsPerPeer = 4
const maxPeerAudioPrefs = 128
const gestureEvents = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'] as const
const captureOpts: AddEventListenerOptions = { capture: true }

interface WebKitAudioContext extends AudioContext {
  readonly state: AudioContextState | 'interrupted'
}

/** @internal */
export interface AudioElementLike {
  autoplay: boolean
  hidden: boolean
  muted: boolean
  volume: number
  srcObject: MediaProvider | null
  readonly paused: boolean
  setAttribute(name: string, value: string): void
  addEventListener(type: string, fn: () => void): void
  play(): Promise<void> | undefined
  pause(): void
  remove(): void
}

/** @internal */
export interface RemoteAudioAdapter {
  createAudioElement(): AudioElementLike | null
  createAudioContext(): WebKitAudioContext | null
  attachGestureUnlock(handler: () => void): () => void
  attachVisibility(handler: () => void): () => void
}

/** @internal */
export const defaultRemoteAudioAdapter: RemoteAudioAdapter = {
  createAudioElement() {
    if (typeof document === 'undefined' || !document.body) return null
    const audio = document.createElement('audio')
    document.body.append(audio)
    return audio
  },
  createAudioContext() {
    if (typeof AudioContext !== 'function') return null
    return new AudioContext() as WebKitAudioContext
  },
  attachGestureUnlock(handler) {
    if (typeof window === 'undefined') return () => {}
    for (const type of gestureEvents) {
      window.addEventListener(type, handler, captureOpts)
    }
    return () => {
      for (const type of gestureEvents) {
        window.removeEventListener(type, handler, captureOpts)
      }
    }
  },
  attachVisibility(handler) {
    if (typeof document === 'undefined') return () => {}
    const onVis = () => {
      if (document.visibilityState === 'visible') handler()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }
}

interface MeterNode {
  readonly source: MediaStreamAudioSourceNode
  readonly analyser: AnalyserNode
  readonly data: Uint8Array<ArrayBuffer>
}

interface RemoteStreamEntry {
  readonly stream: MediaStream
  readonly audio: AudioElementLike
  blocked: boolean
  readonly meter: MeterNode | null
  /** Stops watching an untagged stream for a video track (it is then not a voice stream). */
  unwatch: () => void
}

const hasVideoTrack = (stream: MediaStream): boolean =>
  typeof stream.getVideoTracks === 'function'
    ? stream.getVideoTracks().length > 0
    : stream.getTracks().some((track) => track.kind === 'video')

function applyAudioVolume(audio: AudioElementLike, volume: number): void {
  try {
    audio.volume = volume
  } catch {
    // Ignore read-only volume property on certain iOS WebKit builds.
  }
}

function validatePeerIdArg(peerId: unknown): asserts peerId is string {
  if (typeof peerId !== 'string' || peerId.length === 0 || peerId.length > 128) {
    throw new TypeError('Expected a non-empty peerId string')
  }
}

function evictPeerPref(
  collection: {
    readonly size: number
    keys(): IterableIterator<string>
    delete(key: string): boolean
  },
  activePeers: ReadonlyMap<string, unknown>
): void {
  if (collection.size < maxPeerAudioPrefs) return
  let victim: string | undefined
  for (const k of collection.keys()) {
    if (!activePeers.has(k)) {
      victim = k
      break
    }
  }
  victim ??= collection.keys().next().value
  if (victim !== undefined) collection.delete(victim)
}

/** @internal */
export interface RemoteAudioConfig {
  readonly initialVolume: number
  readonly initialDeafened: boolean
  readonly autoUnlock: boolean
  readonly speakingDetection: boolean
  readonly speakingThreshold: number
  readonly speakingIntervalMs: number
  readonly streamTag: string
  readonly strictStreamTag: boolean
  readonly adapter?: RemoteAudioAdapter
  readonly onChange: () => void
}

/** @internal */
export interface RemoteAudio {
  readonly volume: number
  readonly deafened: boolean
  readonly autoplayBlocked: boolean
  readonly selfSpeaking: boolean
  readonly remotePeers: readonly string[]
  readonly speakingPeers: readonly string[]
  readonly mutedPeers: readonly string[]
  readonly peerVolumes: Readonly<Record<string, number>>
  addRemoteStream(peerId: string, stream: MediaStream, meta?: PeerStreamMeta): void
  removeRemoteStream(peerId: string, stream: MediaStream): void
  setLocalStream(
    stream: MediaStream | null,
    options: {
      readonly isLive: boolean
      readonly rebindAnalyser?: boolean
      readonly unlock?: boolean
    }
  ): void
  setVolume(nextVolume: number): void
  setPeerVolume(peerId: string, nextPeerVolume: number): void
  getPeerVolume(peerId: string): number
  setDeafened(nextDeafened: boolean): void
  setPeerMuted(peerId: string, muted: boolean): void
  isPeerMuted(peerId: string): boolean
  unlockAudio(): void
  close(): void
}

/** @internal */
export function createRemoteAudio(config: RemoteAudioConfig): RemoteAudio {
  const {
    autoUnlock,
    speakingDetection,
    speakingThreshold,
    speakingIntervalMs,
    streamTag,
    strictStreamTag,
    onChange
  } = config
  const adapter = config.adapter ?? defaultRemoteAudioAdapter

  let volume = config.initialVolume
  let deafened = config.initialDeafened
  let autoplayBlocked = false
  let selfSpeaking = false
  let localLive = false
  let closed = false

  let audioCtx: WebKitAudioContext | null = null
  let silentSink: GainNode | null = null
  let localMeter: MeterNode | null = null
  let localStreamRef: MediaStream | null = null
  let meterTimer: ReturnType<typeof setInterval> | undefined
  let detachGestures: (() => void) | null = null
  let detachVisibility: (() => void) | null = null

  const remotePeers = new Map<string, Map<string, RemoteStreamEntry>>()
  // Matching streams announced before they carried audio (a stream is announced on its first
  // track; video may arrive first): played as soon as an audio track is added. Bounded per peer.
  const waitingForAudio = new Map<
    string,
    Map<string, { readonly stream: MediaStream; readonly detach: () => void }>
  >()
  const stopWaiting = (peerId: string, stream: MediaStream) => {
    const byPeer = waitingForAudio.get(peerId)
    const waiting = byPeer?.get(stream.id)
    if (!byPeer || !waiting || waiting.stream !== stream) return
    waiting.detach()
    byPeer.delete(stream.id)
    if (byPeer.size === 0) waitingForAudio.delete(peerId)
  }
  const speakingPeers = new Set<string>()
  const peerVolumes = new Map<string, number>()
  const mutedPeers = new Set<string>()

  const isContextPaused = (): boolean =>
    audioCtx !== null && audioCtx.state !== 'running' && audioCtx.state !== 'closed'

  const effectiveVolumeFor = (peerId: string): number =>
    Math.max(0, Math.min(1, volume * (peerVolumes.get(peerId) ?? 1)))

  const effectiveMutedFor = (peerId: string): boolean => deafened || mutedPeers.has(peerId)

  function attachGestureListeners(): void {
    if (!autoUnlock || closed || detachGestures !== null) return
    detachGestures = adapter.attachGestureUnlock(unlockAudio)
  }

  function detachGestureListeners(): void {
    if (!detachGestures) return
    const fn = detachGestures
    detachGestures = null
    fn()
  }

  function hasBlockedRemoteAudio(): boolean {
    for (const streams of remotePeers.values()) {
      for (const entry of streams.values()) {
        if (entry.blocked || entry.audio.paused) return true
      }
    }
    return false
  }

  function markAutoplayBlocked(): void {
    if (closed) return
    const changed = !autoplayBlocked
    autoplayBlocked = true
    attachGestureListeners()
    if (changed) onChange()
  }

  function reconcileUnlockState(): void {
    if (closed) return
    let changed = false
    if (autoplayBlocked && !hasBlockedRemoteAudio()) {
      autoplayBlocked = false
      changed = true
    }
    if (!autoplayBlocked && !isContextPaused()) {
      detachGestureListeners()
    }
    if (changed) onChange()
  }

  function disconnectMeter(node: MeterNode | null): void {
    if (!node) return
    node.source.disconnect()
    node.analyser.disconnect()
  }

  function createMeterNode(stream: MediaStream): MeterNode | null {
    if (!speakingDetection) return null
    try {
      if (!audioCtx) {
        const ctx = adapter.createAudioContext()
        if (!ctx) return null
        ctx.onstatechange = () => {
          if (closed || audioCtx !== ctx) return
          if (isContextPaused()) attachGestureListeners()
          else reconcileUnlockState()
        }
        const gain = ctx.createGain()
        gain.gain.value = 0
        gain.connect(ctx.destination)
        audioCtx = ctx
        silentSink = gain
      }
      if (isContextPaused()) {
        void audioCtx.resume().catch(() => {})
        attachGestureListeners()
      }
      const source = audioCtx.createMediaStreamSource(stream)
      const analyser = audioCtx.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      if (silentSink) analyser.connect(silentSink)
      return { source, analyser, data: new Uint8Array(analyser.fftSize) }
    } catch {
      return null
    }
  }

  function isMeterActive(node: MeterNode | null): boolean {
    if (!node) return false
    node.analyser.getByteTimeDomainData(node.data)
    let sum = 0
    for (let i = 0; i < node.data.length; i++) {
      const d = (node.data[i]! - 128) / 128
      sum += d * d
    }
    return Math.sqrt(sum / node.data.length) > speakingThreshold
  }

  function closeAudioContext(): void {
    if (!audioCtx) return
    const ctx = audioCtx
    audioCtx = null
    silentSink?.disconnect()
    silentSink = null
    ctx.onstatechange = null
    void ctx.close().catch(() => {})
  }

  function ensureMeter(): void {
    if (!speakingDetection || closed || meterTimer !== undefined) return
    if (remotePeers.size === 0 && !localMeter) return
    meterTimer = setInterval(() => {
      if (closed) return
      let changed = false
      for (const [peerId, streams] of remotePeers) {
        let active = false
        for (const entry of streams.values()) {
          if (isMeterActive(entry.meter)) {
            active = true
            break
          }
        }
        const was = speakingPeers.has(peerId)
        if (active && !was) {
          speakingPeers.add(peerId)
          changed = true
        } else if (!active && was) {
          speakingPeers.delete(peerId)
          changed = true
        }
      }

      const nextSelf = localLive && isMeterActive(localMeter)
      if (nextSelf !== selfSpeaking) {
        selfSpeaking = nextSelf
        changed = true
      }

      if (changed) onChange()
    }, speakingIntervalMs)
  }

  /** With no remote peer left: clear speaking/autoplay state and release the meter and AudioContext. */
  function releaseIdleAudio(): void {
    if (remotePeers.size === 0) {
      speakingPeers.clear()
      autoplayBlocked = false
      if (!isContextPaused()) detachGestureListeners()
    }
    if (remotePeers.size > 0 || localMeter) return
    if (meterTimer !== undefined) {
      clearInterval(meterTimer)
      meterTimer = undefined
    }
    closeAudioContext()
    detachGestureListeners()
  }

  function tryPlayEntry(peerId: string, streamId: string, entry: RemoteStreamEntry): void {
    let playPromise: Promise<void> | undefined
    try {
      playPromise = entry.audio.play()
    } catch {
      return
    }
    if (!playPromise || typeof playPromise.then !== 'function') return
    void playPromise
      .then(() => {
        if (closed || remotePeers.get(peerId)?.get(streamId) !== entry) return
        entry.blocked = false
        reconcileUnlockState()
      })
      .catch((err: unknown) => {
        if (closed || remotePeers.get(peerId)?.get(streamId) !== entry) return
        const name =
          err && typeof err === 'object' && 'name' in err
            ? String((err as { name: unknown }).name)
            : ''
        if (name !== 'NotAllowedError') return
        // Refused, yet the engine already started it by itself: it plays, so it is not blocked.
        if (!entry.audio.paused) return
        entry.blocked = true
        markAutoplayBlocked()
      })
  }

  // Never gate on an in-flight boolean or await audioCtx.resume(): on iOS Safari,
  // pointerdown is not a media activation gesture and leaves audioCtx.resume()
  // pending forever until a subsequent touchend/pointerup/click calls resume() again.
  function unlockRemoteAudio(reattachOnPausedCtx = false): void {
    if (closed) return
    if (isContextPaused() && audioCtx) {
      void audioCtx
        .resume()
        .then(() => reconcileUnlockState())
        .catch(() => {})
      if (reattachOnPausedCtx) attachGestureListeners()
    }
    let attemptedPlay = false
    for (const [peerId, streams] of remotePeers) {
      for (const [streamId, entry] of streams) {
        // Blocked counts even when not paused: an engine may start the element by itself around
        // a refused play() (WebKitGTK does), and a play() from this gesture settles it either
        // way (resolves: unblocked; refused again: still blocked, as before).
        if (entry.audio.paused || entry.blocked) {
          attemptedPlay = true
          tryPlayEntry(peerId, streamId, entry)
        }
      }
    }
    if (!attemptedPlay && !reattachOnPausedCtx) {
      reconcileUnlockState()
    }
  }

  function unlockAudio(): void {
    unlockRemoteAudio(false)
  }

  function teardownRemoteEntry(entry: RemoteStreamEntry): void {
    entry.unwatch()
    disconnectMeter(entry.meter)
    try {
      entry.audio.pause()
    } catch {
      // Ignore non-standard audio element implementations.
    }
    entry.audio.srcObject = null
    entry.audio.remove()
  }

  if (autoUnlock) {
    detachVisibility = adapter.attachVisibility(() => {
      if (!closed) unlockRemoteAudio(true)
    })
  }

  const api: RemoteAudio = {
    get volume() {
      return volume
    },
    get deafened() {
      return deafened
    },
    get autoplayBlocked() {
      return autoplayBlocked
    },
    get selfSpeaking() {
      return selfSpeaking
    },
    get remotePeers() {
      return Object.freeze([...remotePeers.keys()])
    },
    get speakingPeers() {
      return Object.freeze([...speakingPeers])
    },
    get mutedPeers() {
      return Object.freeze([...mutedPeers])
    },
    get peerVolumes() {
      return Object.freeze(Object.fromEntries(peerVolumes))
    },
    addRemoteStream(peerId, stream, meta) {
      if (closed) return
      if (!stream || typeof stream.getAudioTracks !== 'function') return
      const incomingTag = meta?.tag
      const untagged = incomingTag === undefined
      if (untagged ? strictStreamTag : incomingTag !== streamTag) return
      // An untagged stream with video (e.g. camera + mic) is not a voice stream: playing it would
      // double the peer's voice.
      if (untagged && hasVideoTrack(stream)) {
        stopWaiting(peerId, stream)
        return
      }
      if (stream.getAudioTracks().length === 0) {
        if (typeof stream.addEventListener !== 'function') return
        let byPeer = waitingForAudio.get(peerId)
        const prev = byPeer?.get(stream.id)
        if (prev?.stream === stream) return
        // A newer object for the same stream id replaces the one still waiting.
        if (prev) stopWaiting(peerId, prev.stream)
        byPeer = waitingForAudio.get(peerId)
        if (!byPeer) {
          byPeer = new Map()
          waitingForAudio.set(peerId, byPeer)
        }
        if (byPeer.size >= maxPlayedAudioStreamsPerPeer) return
        const onAddTrack = () => {
          if (untagged && hasVideoTrack(stream)) {
            stopWaiting(peerId, stream)
            return
          }
          if (stream.getAudioTracks().length === 0) return
          stopWaiting(peerId, stream)
          api.addRemoteStream(peerId, stream, meta)
        }
        stream.addEventListener('addtrack', onAddTrack)
        byPeer.set(stream.id, {
          stream,
          detach: () => stream.removeEventListener('addtrack', onAddTrack)
        })
        return
      }
      stopWaiting(peerId, stream)

      let byPeer = remotePeers.get(peerId)
      if (!byPeer) {
        byPeer = new Map()
        remotePeers.set(peerId, byPeer)
      }
      if (byPeer.has(stream.id) || byPeer.size >= maxPlayedAudioStreamsPerPeer) return

      const audio = adapter.createAudioElement()
      if (!audio) {
        if (byPeer.size === 0) remotePeers.delete(peerId)
        return
      }
      audio.autoplay = true
      audio.setAttribute('playsinline', '')
      audio.hidden = true
      audio.muted = effectiveMutedFor(peerId)
      applyAudioVolume(audio, effectiveVolumeFor(peerId))
      audio.srcObject = stream

      const entry: RemoteStreamEntry = {
        stream,
        audio,
        blocked: false,
        meter: createMeterNode(stream),
        unwatch: () => {}
      }
      byPeer.set(stream.id, entry)
      if (untagged && typeof stream.addEventListener === 'function') {
        // A video track joining later (e.g. a deferred or restored video slot) makes it a
        // camera stream: stop playing it. Losing video later does not bring it back.
        const onAddTrack = () => {
          if (hasVideoTrack(stream)) api.removeRemoteStream(peerId, stream)
        }
        stream.addEventListener('addtrack', onAddTrack)
        entry.unwatch = () => stream.removeEventListener('addtrack', onAddTrack)
      }

      const onPlaybackAccepted = () => {
        if (closed || remotePeers.get(peerId)?.get(stream.id) !== entry || entry.audio.paused)
          return
        entry.blocked = false
        reconcileUnlockState()
      }
      audio.addEventListener('play', onPlaybackAccepted)
      audio.addEventListener('playing', onPlaybackAccepted)

      tryPlayEntry(peerId, stream.id, entry)
      ensureMeter()
      onChange()
    },
    removeRemoteStream(peerId, stream) {
      if (closed) return
      stopWaiting(peerId, stream)
      const byPeer = remotePeers.get(peerId)
      const entry = byPeer?.get(stream.id)
      if (!entry || !byPeer || entry.stream !== stream) return

      teardownRemoteEntry(entry)
      byPeer.delete(stream.id)
      if (byPeer.size === 0) {
        remotePeers.delete(peerId)
        speakingPeers.delete(peerId)
      }
      releaseIdleAudio()
      reconcileUnlockState()
      onChange()
    },
    setLocalStream(stream, { isLive, rebindAnalyser = false, unlock = false }) {
      if (closed) return
      localLive = isLive
      if (!isLive) selfSpeaking = false
      if (stream === null) {
        disconnectMeter(localMeter)
        localMeter = null
        localStreamRef = null
        releaseIdleAudio()
        return
      }
      if (stream !== localStreamRef || rebindAnalyser) {
        disconnectMeter(localMeter)
        localStreamRef = stream
        localMeter = createMeterNode(stream)
        ensureMeter()
      }
      if (unlock) unlockAudio()
    },
    setVolume(nextVolume) {
      if (typeof nextVolume !== 'number' || !Number.isFinite(nextVolume)) {
        throw new RangeError('Expected a finite volume')
      }
      if (closed) return
      const clamped = Math.max(0, Math.min(1, nextVolume))
      if (clamped === volume) return
      volume = clamped
      for (const [peerId, byPeer] of remotePeers) {
        const eff = effectiveVolumeFor(peerId)
        for (const entry of byPeer.values()) {
          applyAudioVolume(entry.audio, eff)
        }
      }
      onChange()
    },
    setPeerVolume(peerId, nextPeerVolume) {
      validatePeerIdArg(peerId)
      if (typeof nextPeerVolume !== 'number' || !Number.isFinite(nextPeerVolume)) {
        throw new RangeError('Expected a finite volume')
      }
      if (closed) return
      const clamped = Math.max(0, Math.min(1, nextPeerVolume))
      const prev = peerVolumes.get(peerId) ?? 1
      if (clamped === prev) return
      if (clamped === 1) {
        peerVolumes.delete(peerId)
      } else {
        if (!peerVolumes.has(peerId)) {
          evictPeerPref(peerVolumes, remotePeers)
        }
        peerVolumes.delete(peerId)
        peerVolumes.set(peerId, clamped)
      }
      const byPeer = remotePeers.get(peerId)
      if (byPeer) {
        const eff = effectiveVolumeFor(peerId)
        for (const entry of byPeer.values()) {
          applyAudioVolume(entry.audio, eff)
        }
      }
      onChange()
    },
    getPeerVolume(peerId) {
      if (typeof peerId !== 'string' || peerId.length === 0) return 1
      return peerVolumes.get(peerId) ?? 1
    },
    setDeafened(nextDeafened) {
      if (closed) return
      const next = Boolean(nextDeafened)
      if (next === deafened) return
      deafened = next
      for (const [peerId, byPeer] of remotePeers) {
        const effMuted = effectiveMutedFor(peerId)
        for (const entry of byPeer.values()) {
          entry.audio.muted = effMuted
        }
      }
      if (!next) unlockAudio()
      onChange()
    },
    setPeerMuted(peerId, muted) {
      validatePeerIdArg(peerId)
      if (closed) return
      const next = Boolean(muted)
      const was = mutedPeers.has(peerId)
      if (next === was) return
      if (next) {
        evictPeerPref(mutedPeers, remotePeers)
        mutedPeers.add(peerId)
      } else {
        mutedPeers.delete(peerId)
      }
      const byPeer = remotePeers.get(peerId)
      if (byPeer) {
        const effMuted = effectiveMutedFor(peerId)
        for (const entry of byPeer.values()) {
          entry.audio.muted = effMuted
        }
      }
      if (!next && !deafened) unlockAudio()
      onChange()
    },
    isPeerMuted(peerId) {
      return typeof peerId === 'string' && mutedPeers.has(peerId)
    },
    unlockAudio,
    close() {
      if (closed) return
      closed = true
      if (detachVisibility) {
        detachVisibility()
        detachVisibility = null
      }
      detachGestureListeners()
      disconnectMeter(localMeter)
      localMeter = null
      localStreamRef = null
      localLive = false
      selfSpeaking = false
      for (const byPeer of remotePeers.values()) {
        for (const entry of byPeer.values()) {
          teardownRemoteEntry(entry)
        }
      }
      remotePeers.clear()
      for (const byPeer of waitingForAudio.values()) {
        for (const waiting of byPeer.values()) waiting.detach()
      }
      waitingForAudio.clear()
      speakingPeers.clear()
      peerVolumes.clear()
      mutedPeers.clear()
      autoplayBlocked = false
      releaseIdleAudio()
    }
  }
  return api
}
