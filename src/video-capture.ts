import { reportAsyncError } from './listeners.js'
import { isRoomClosed, setRoomStreamEncoding, type Room } from './room.js'

/**
 * Source-independent video capture core (docs/adr/0002 §4): the camera supplies how to acquire a
 * track for a request; a future screen share supplies another acquire step. One video track per
 * published stream (a screen share carrying audio will generalise this).
 *
 * @internal
 */

/** @internal */
export type CaptureStatus = 'off' | 'requesting' | 'live' | 'error'
/** @internal */
export type CaptureStopReason = 'stopped' | 'ended'
/** @internal */
export type CaptureErrorCode =
  | 'permission-denied'
  | 'not-found'
  | 'in-use'
  | 'insecure-context'
  | 'room-closed'
  | 'unknown'
/** @internal */
export interface CaptureError {
  readonly code: CaptureErrorCode
  readonly message: string
}

/** @internal How a change of request is made while live. */
export type SwitchPolicy = 'open-first' | 'stop-first'

/** @internal What a source supplies to the core. */
export interface VideoSource<R> {
  /**
   * Start acquiring `request`. Must call the capture API synchronously (before any `await`):
   * `getDisplayMedia()` needs the user's gesture. `initial`: no track is live (first start or
   * after a stop), so a source may fall back (and resolve a different request).
   */
  acquire(
    request: R,
    initial: boolean
  ): Promise<{ readonly stream: MediaStream; readonly request: R }>
  sameRequest(a: R, b: R): boolean
  /** How to go from the live request to the next one. */
  policy(from: R, to: R): SwitchPolicy
  /** Highest bitrate for a track captured for `request` with these settings. */
  maxBitrate(request: R, settings: MediaTrackSettings): number
  readonly contentHint: string
  /** Map a capture failure to an error the app can act on. */
  classify(error: unknown): CaptureError
  /** A stream holding these tracks (the preview: a new identity on every track). */
  createStream(tracks: MediaStreamTrack[]): MediaStream
}

/** @internal */
export interface VideoCaptureConfig<R> {
  readonly room: Room
  readonly source: VideoSource<R>
  readonly initialRequest: R
  readonly streamTag: string
  readonly targetPeer: string | undefined
  readonly onChange: () => void
  /**
   * The published stream's running track changed: a new track (with the request it was captured
   * for), or none (`track` null: suspended or ended mid-change; `stream` null: released).
   */
  readonly onTrack?: (
    stream: MediaStream | null,
    track: MediaStreamTrack | null,
    request: R | null
  ) => void
  /** Bound on re-acquiring after the old track was stopped (peers see a frozen frame meanwhile). */
  readonly restartTimeoutMs?: number
}

/** @internal */
export interface VideoCapture<R> {
  readonly status: CaptureStatus
  readonly error: CaptureError | null
  readonly stopReason: CaptureStopReason | null
  /** A change of request is in progress while live. */
  readonly switching: boolean
  /** The live track is muted by the OS or browser: frames are frozen. */
  readonly interrupted: boolean
  /** The request the live track satisfies (else the one the next start will use). */
  readonly request: R
  readonly track: MediaStreamTrack | null
  readonly preview: MediaStream | null
  start(): Promise<CaptureStatus>
  stop(): void
  /** Ask for `request`: preselects it when off; switches the live track otherwise. */
  setRequest(request: R): Promise<CaptureStatus>
  close(roomClosing: boolean): void
}

const defaultRestartTimeoutMs = 10_000

const roomClosedError: CaptureError = Object.freeze({
  code: 'room-closed',
  message: 'Room is closed'
})
const restartTimeoutError: CaptureError = Object.freeze({
  code: 'unknown',
  message: 'Capture did not restart in time'
})
const noTrackError: CaptureError = Object.freeze({
  code: 'unknown',
  message: 'No video track was captured'
})

interface Active<R> {
  /** The stream handed to Room; its identity is kept across swaps, its one track replaced. */
  readonly stream: MediaStream
  track: MediaStreamTrack
  request: R
  preview: MediaStream | null
  /** The old track was stopped and the new one is not there yet (peers see a frozen frame). */
  suspended: boolean
  /** The track ended on its own while a change was pending; Room may have unpublished it. */
  ended: boolean
  /** When peers started seeing a frozen frame (suspended or ended); the gap is bounded. */
  gapStarted: number | null
  unbind: () => void
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop()
}

/**
 * A reconciler like the microphone's: commands only edit `intent`; one `drive()` loop per
 * `generation` makes `active` match it. `stop()` / `close()` release hardware synchronously and
 * bump `generation`, so an in-flight loop discards whatever it acquires. Status is a projection.
 *
 * @internal
 */
export function createVideoCapture<R>(config: VideoCaptureConfig<R>): VideoCapture<R> {
  const { room, source, streamTag, targetPeer, onChange, onTrack } = config
  const restartTimeoutMs = config.restartTimeoutMs ?? defaultRestartTimeoutMs

  const intent = { on: false, request: config.initialRequest }
  let active: Active<R> | null = null
  let error: CaptureError | null = null
  let stopReason: CaptureStopReason | null = null
  let loop: Promise<CaptureStatus> | null = null
  let generation = 0
  let closed = false
  let wakeLoop: () => void = () => {}
  /** Bound the running acquire, if not yet bounded (a gap that began while it was in flight). */
  let armGap: (ms: number) => void = () => {}
  // Acquired tracks not yet active: stop()/close() stop them synchronously.
  const pendingTracks = new Set<MediaStreamTrack>()

  // A targeted camera is registered with Room only while its peer is joined: publish again on each
  // join, but only to the identity it was first published to (as createVoice({ to }) does).
  let boundUserId: string | null | undefined
  const publishTo = (stream: MediaStream, track: MediaStreamTrack, request: R): boolean => {
    let registered: boolean
    if (targetPeer === undefined) {
      registered = room.addStream(stream, { tag: streamTag })
    } else {
      const userId = room.peerUserId(targetPeer)
      if (boundUserId !== undefined && userId !== boundUserId) return false
      registered = room.addStream(stream, { to: targetPeer, tag: streamTag })
      if (registered) boundUserId ??= userId
    }
    if (registered) {
      applyEncoding(stream, track, request)
    }
    return registered
  }
  const applyEncoding = (stream: MediaStream, track: MediaStreamTrack, request: R) => {
    const maxBitrate = source.maxBitrate(request, track.getSettings?.() ?? {})
    setRoomStreamEncoding(room, stream, { maxBitrate })
  }
  const offTargetJoin =
    targetPeer === undefined || isRoomClosed(room)
      ? () => {}
      : room.onPeerJoin((id) => {
          if (closed || id !== targetPeer || !active || active.suspended || active.ended) return
          if (active.track.readyState === 'ended') return
          try {
            publishTo(active.stream, active.track, active.request)
          } catch (err) {
            reportAsyncError(err)
          }
        })

  // Suspended or ended: the live request has no running track, so it must be (re)acquired too.
  const changePending = (): boolean =>
    active !== null &&
    (active.suspended || active.ended || !source.sameRequest(active.request, intent.request))

  const status = (): CaptureStatus => {
    if (closed) return 'off'
    if (active) return 'live'
    if (intent.on && loop) return 'requesting'
    return error ? 'error' : 'off'
  }

  function stopPendingTracks(): void {
    for (const track of pendingTracks) track.stop()
    pendingTracks.clear()
  }

  /** Unpublish (unless the room is going away) and stop the active track. */
  function releaseActive(detachFromRoom: boolean): void {
    const current = active
    if (!current) return
    active = null
    current.unbind()
    onTrack?.(null, null, null)
    if (detachFromRoom && !isRoomClosed(room)) room.removeStream(current.stream, targetPeer)
    stopStream(current.stream)
    current.track.stop()
  }

  /** Stop the live track before acquiring the next one; the publication stays (frozen frame). */
  function suspend(current: Active<R>): void {
    if (current.suspended) return
    current.suspended = true
    current.gapStarted ??= Date.now()
    current.unbind()
    current.unbind = () => {}
    current.track.stop()
    current.preview = null
    onTrack?.(current.stream, null, current.request)
    onChange()
  }

  function bindTrack(current: Active<R>): void {
    const track = current.track
    const onEnded = () => handleTrackEnded(track)
    // Mute changes only matter for the live track; they are read from track.muted.
    const onMute = () => {
      if (!closed && active?.track === track) onChange()
    }
    track.addEventListener('ended', onEnded, { once: true })
    track.addEventListener('mute', onMute)
    track.addEventListener('unmute', onMute)
    current.unbind = () => {
      track.removeEventListener('ended', onEnded)
      track.removeEventListener('mute', onMute)
      track.removeEventListener('unmute', onMute)
    }
  }

  function setActive(stream: MediaStream, track: MediaStreamTrack, request: R): void {
    const next: Active<R> = {
      stream,
      track,
      request,
      preview: source.createStream([track]),
      suspended: false,
      ended: false,
      gapStarted: null,
      unbind: () => {}
    }
    active = next
    bindTrack(next)
    stopReason = null
    onTrack?.(stream, track, request)
    // The track may have ended while the room was publishing it; 'ended' will not fire again.
    if (track.readyState === 'ended') handleTrackEnded(track)
  }

  function handleTrackEnded(track: MediaStreamTrack): void {
    // Room ignores synthetic 'ended' events the same way.
    if (closed || active?.track !== track || track.readyState !== 'ended') return
    // A pending change with the intent on means a loop is running (or starting: an engine may
    // end the old track synchronously inside the getUserMedia() call that opens the new one).
    if (changePending() && intent.on) {
      // Ended while a change is in flight (e.g. a phone ending the old camera when the new one
      // opens): Room drops the track, and with it a one-track publication. The loop publishes the
      // new track fresh if the swap can no longer find the old one.
      active.ended = true
      active.gapStarted ??= Date.now()
      // An open-first acquire in flight was unbounded: the gap starts now.
      armGap(restartTimeoutMs - (Date.now() - active.gapStarted))
      active.unbind()
      active.unbind = () => {}
      active.preview = null
      onTrack?.(active.stream, null, active.request)
      onChange()
      return
    }
    releaseActive(true)
    intent.on = false
    stopReason = 'ended'
    // An earlier failed switch is not why the camera is off now.
    error = null
    onChange()
  }

  /** Give up on the camera: unpublish, report `err`, and stay off. */
  function fail(err: CaptureError): void {
    releaseActive(true)
    intent.on = false
    error = isRoomClosed(room) ? roomClosedError : err
  }

  async function acquire(
    request: R,
    initial: boolean,
    /** Milliseconds left in the frozen-frame gap, or null when nothing is frozen. */
    remainingMs: number | null
  ): Promise<
    | { readonly kind: 'ok'; readonly stream: MediaStream; readonly request: R }
    | { readonly kind: 'woken' }
    | { readonly kind: 'failed'; readonly error: unknown }
  > {
    let timer: ReturnType<typeof setTimeout> | undefined
    const woken = new Promise<'woken'>((resolve) => {
      wakeLoop = () => resolve('woken')
    })
    // Armed before the capture call: an engine may end the old track synchronously inside it.
    const timeout = new Promise<'timeout'>((resolve) => {
      armGap = (ms) => {
        timer ??= setTimeout(() => resolve('timeout'), Math.max(0, ms))
      }
    })
    if (remainingMs !== null) armGap(remainingMs)
    let request$: Promise<{ readonly stream: MediaStream; readonly request: R }>
    try {
      // Synchronous call into the source (see VideoSource.acquire).
      request$ = source.acquire(request, initial)
    } catch (err) {
      if (timer !== undefined) clearTimeout(timer)
      armGap = () => {}
      return { kind: 'failed', error: err }
    }
    try {
      const outcome = await Promise.race([request$, woken, timeout])
      if (outcome === 'woken' || outcome === 'timeout') {
        // A late stream is stopped on arrival, never published.
        request$.then(({ stream }) => stopStream(stream)).catch(() => {})
        return outcome === 'woken'
          ? { kind: 'woken' }
          : { kind: 'failed', error: restartTimeoutError }
      }
      return { kind: 'ok', stream: outcome.stream, request: outcome.request }
    } catch (err) {
      return { kind: 'failed', error: err }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      armGap = () => {}
    }
  }

  const classify = (err: unknown): CaptureError => {
    if (err === restartTimeoutError || err === roomClosedError || err === noTrackError) {
      return err as CaptureError
    }
    return source.classify(err)
  }

  async function runLoop(gen: number): Promise<void> {
    const stale = () => closed || gen !== generation
    // Within one change: whether a busy device was already retried stop-first, and whether the
    // previous request is being reopened after the new one failed with the old track stopped.
    let busyRetried = false
    let reopening = false
    let working: R | null = null
    for (;;) {
      if (stale() || !intent.on) return
      if (active && !changePending()) return
      const request = intent.request
      // A new request (other than the reopen this loop chose itself) starts a new change.
      if (working === null || !source.sameRequest(working, request)) {
        if (!(reopening && active && source.sameRequest(active.request, request))) {
          busyRetried = false
          reopening = false
        }
        working = request
      }
      const superseded = () => !source.sameRequest(intent.request, request)
      const current = active
      if (current && !current.suspended && !current.ended) {
        if (busyRetried || source.policy(current.request, request) === 'stop-first') {
          suspend(current)
        }
      }
      const gap = current?.gapStarted ?? null
      const remaining = gap === null ? null : restartTimeoutMs - (Date.now() - gap)
      // Past the deadline (e.g. the reopen after a timed-out change): do not open a camera only
      // to stop it on arrival.
      const outcome =
        remaining !== null && remaining <= 0
          ? ({ kind: 'failed', error: restartTimeoutError } as const)
          : await acquire(request, current === null, remaining)
      if (stale()) {
        if (outcome.kind === 'ok') stopStream(outcome.stream)
        return
      }
      if (outcome.kind === 'woken') continue
      if (outcome.kind === 'failed') {
        if (superseded()) continue
        const err = classify(outcome.error)
        const live = active
        if (live && !live.suspended && !live.ended) {
          if (err.code === 'in-use' && !busyRetried) {
            // The device may not open twice (phones): stop ours and try again.
            busyRetried = true
            continue
          }
          // A failed live switch keeps the current track.
          error = err
          intent.request = live.request
          return
        }
        // The frozen-frame deadline passed: no reopen (the gap has no time left; deciding by the
        // error, not the clock, since a timer may fire a little before Date.now() says it is due).
        if (
          live &&
          !reopening &&
          err !== restartTimeoutError &&
          !source.sameRequest(live.request, request)
        ) {
          // The old track is gone: reopen what was live, and report why the change failed.
          reopening = true
          error = err
          intent.request = live.request
          continue
        }
        // Nothing live to keep (first start, or the reopen failed): peers must not see a frozen
        // frame from a stopped track, so unpublish.
        fail(reopening && error ? error : err)
        return
      }
      const { stream } = outcome
      if (!intent.on || superseded()) {
        stopStream(stream)
        continue
      }
      const track = stream.getVideoTracks()[0]
      for (const extra of stream.getTracks()) if (extra !== track) extra.stop()
      if (!track || track.readyState === 'ended') {
        stopStream(stream)
        if (active && !active.suspended && !active.ended) {
          error = noTrackError
          intent.request = active.request
          return
        }
        fail(noTrackError)
        return
      }
      try {
        track.contentHint = source.contentHint
      } catch {
        // contentHint is advisory.
      }
      // A source fallback (e.g. a missing saved device) resolves another request.
      const resolved = outcome.request
      if (!source.sameRequest(resolved, request)) intent.request = resolved
      pendingTracks.add(track)
      let done: boolean
      try {
        done = await publish(gen, stream, track, resolved)
      } catch (err) {
        pendingTracks.delete(track)
        track.stop()
        if (stale()) return
        const live = active
        if (live && !live.suspended && !live.ended && !isRoomClosed(room)) {
          // The room refused the swap: keep the current track.
          error = classify(err)
          intent.request = live.request
          return
        }
        fail(classify(err))
        return
      }
      pendingTracks.delete(track)
      if (!done) {
        track.stop()
        continue
      }
      if (!reopening) error = null
      busyRetried = false
      reopening = false
      onChange()
    }
  }

  /** Swap the active track, or publish fresh. Returns false if the result was discarded. */
  async function publish(
    gen: number,
    stream: MediaStream,
    track: MediaStreamTrack,
    request: R
  ): Promise<boolean> {
    if (isRoomClosed(room)) throw roomClosedError
    const previous = active
    if (previous && !previous.ended) {
      // The new ceiling goes in with the swap: links replace the track, then write encodings, in
      // the same converge.
      applyEncoding(previous.stream, track, request)
      let unpublished = false
      try {
        await room.replaceStreamTrack(previous.stream, previous.track, track)
      } catch (err) {
        // Not registered (a targeted peer not joined) or Room already dropped the ended old
        // track with its one-track publication: swap locally and publish fresh.
        unpublished =
          err instanceof Error &&
          (err.message === 'Stream is not published' ||
            err.message === 'oldTrack ended and its stream was unpublished')
        // Superseded meanwhile (stopped, or the old track ended after a revert): discard.
        if (closed || gen !== generation || !intent.on) return false
        if (!unpublished || active !== previous) {
          if (active === previous && !isRoomClosed(room)) {
            applyEncoding(previous.stream, previous.track, previous.request)
          }
          throw err
        }
      }
      if (closed || gen !== generation || !intent.on) return false
      // A swap that landed carries the new track, even if the old one ended meanwhile.
      if (active === previous && (!previous.ended || !unpublished)) {
        previous.stream.removeTrack(previous.track)
        previous.stream.addTrack(track)
        if (unpublished && !isRoomClosed(room)) {
          try {
            publishTo(previous.stream, track, request)
          } catch (err) {
            // Refused (e.g. track limits): nothing changed for peers; keep the current track.
            previous.stream.removeTrack(track)
            previous.stream.addTrack(previous.track)
            throw err
          }
        }
        previous.unbind()
        previous.track.stop()
        active = null
        setActive(previous.stream, track, request)
        return true
      }
      // The old track ended while the swap was in flight: fall through to a fresh publish.
    }
    if (previous) {
      // Ended mid-change: Room unpublished (or will unpublish) the old one-track stream.
      previous.unbind()
      active = null
      if (!isRoomClosed(room)) room.removeStream(previous.stream, targetPeer)
      previous.track.stop()
      previous.stream.removeTrack(previous.track)
      previous.stream.addTrack(track)
      stream = previous.stream
    }
    if (isRoomClosed(room)) throw roomClosedError
    if (track.readyState === 'ended') {
      setActive(stream, track, request)
      return true
    }
    publishTo(stream, track, request)
    setActive(stream, track, request)
    return true
  }

  function drive(): Promise<CaptureStatus> {
    if (!loop) {
      const gen = generation
      const current: Promise<CaptureStatus> = runLoop(gen).then(
        () => {
          // Superseded by stop() + start(): settle with the loop that replaced this one.
          if (loop !== null && loop !== current) return loop
          if (loop === current) loop = null
          // A command issued between runLoop()'s last check and here joined this loop: honour it.
          if (!closed && gen === generation && intent.on && (!active || changePending())) {
            return drive()
          }
          onChange()
          return status()
        },
        (err: unknown) => {
          if (loop !== null && loop !== current) return loop
          if (loop === current) {
            loop = null
            if (!closed && gen === generation) fail(classify(err))
            onChange()
          }
          return status()
        }
      )
      loop = current
    }
    return loop
  }

  return {
    get status() {
      return status()
    },
    get error() {
      return closed ? null : error
    },
    get stopReason() {
      return stopReason
    },
    get switching() {
      return !closed && active !== null && loop !== null && changePending()
    },
    get interrupted() {
      return (
        !closed &&
        active !== null &&
        !active.suspended &&
        !active.ended &&
        !changePending() &&
        active.track.muted === true
      )
    },
    get request() {
      return active && !changePending() ? active.request : intent.request
    },
    get track() {
      return active && !active.suspended && !active.ended ? active.track : null
    },
    get preview() {
      return active?.preview ?? null
    },
    start() {
      if (closed) return Promise.resolve('off')
      if (intent.on) return loop ?? Promise.resolve(status())
      intent.on = true
      error = null
      stopReason = null
      const result = drive()
      onChange()
      return result
    },
    stop() {
      if (closed) return
      const wasOn = intent.on || active !== null
      generation++
      wakeLoop()
      loop = null
      intent.on = false
      stopPendingTracks()
      releaseActive(true)
      const changed = wasOn || error !== null
      error = null
      if (wasOn) stopReason = 'stopped'
      if (changed) onChange()
    },
    setRequest(request) {
      if (closed) return Promise.resolve('off')
      const changed = !source.sameRequest(intent.request, request)
      intent.request = request
      if (changed) wakeLoop()
      if (!intent.on) {
        const wasNoisy = error !== null || stopReason !== null
        error = null
        stopReason = null
        if (changed || wasNoisy) onChange()
        return Promise.resolve(status())
      }
      if (!changed) return loop ?? Promise.resolve(status())
      error = null
      onChange()
      return drive()
    },
    close(roomClosing) {
      if (closed) return
      closed = true
      offTargetJoin()
      generation++
      wakeLoop()
      loop = null
      intent.on = false
      stopPendingTracks()
      releaseActive(!roomClosing)
    }
  }
}
