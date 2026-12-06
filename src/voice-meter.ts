/** @internal */
export interface MeterEntry {
  source?: MediaStreamAudioSourceNode
  analyser?: AnalyserNode
  data?: Uint8Array<ArrayBuffer>
}

interface WebKitAudioContext extends AudioContext {
  readonly state: AudioContextState | 'interrupted'
}

/** @internal */
export interface VoiceMeter {
  isPaused(): boolean
  resume(onResumed?: () => void): void
  createAnalyser(stream: MediaStream): MeterEntry
  isActive(entry: MeterEntry | null): boolean
  disconnect(entry: MeterEntry | null | undefined): void
  closeContext(): void
}

/** @internal */
export function createVoiceMeter(params: {
  readonly enabled: boolean
  readonly threshold: number
  readonly isClosed: () => boolean
  readonly onContextPaused: () => void
  readonly onContextRunning: () => void
}): VoiceMeter {
  const { enabled, threshold, isClosed, onContextPaused, onContextRunning } = params
  let audioCtx: WebKitAudioContext | null = null
  let silentSink: GainNode | null = null

  const isPaused = (): boolean =>
    audioCtx !== null && audioCtx.state !== 'running' && audioCtx.state !== 'closed'

  return {
    isPaused,
    resume(onResumed) {
      if (!isPaused() || !audioCtx) return
      void audioCtx
        .resume()
        .then(() => onResumed?.())
        .catch(() => {})
    },
    createAnalyser(stream: MediaStream): MeterEntry {
      if (!enabled || typeof AudioContext !== 'function') return {}
      try {
        if (!audioCtx) {
          const ctx = new AudioContext() as WebKitAudioContext
          ctx.onstatechange = () => {
            if (isClosed() || audioCtx !== ctx) return
            if (isPaused()) onContextPaused()
            else onContextRunning()
          }
          const gain = ctx.createGain()
          gain.gain.value = 0
          gain.connect(ctx.destination)
          audioCtx = ctx
          silentSink = gain
        }
        if (isPaused()) {
          void audioCtx.resume().catch(() => {})
          onContextPaused()
        }
        const source = audioCtx.createMediaStreamSource(stream)
        const analyser = audioCtx.createAnalyser()
        analyser.fftSize = 256
        source.connect(analyser)
        if (silentSink) analyser.connect(silentSink)
        return { source, analyser, data: new Uint8Array(analyser.fftSize) }
      } catch {
        return {}
      }
    },
    isActive(entry: MeterEntry | null): boolean {
      if (!entry?.analyser || !entry.data) return false
      entry.analyser.getByteTimeDomainData(entry.data)
      let sum = 0
      for (let i = 0; i < entry.data.length; i++) {
        const d = (entry.data[i]! - 128) / 128
        sum += d * d
      }
      return Math.sqrt(sum / entry.data.length) > threshold
    },
    disconnect(entry) {
      entry?.source?.disconnect()
      entry?.analyser?.disconnect()
    },
    closeContext() {
      if (!audioCtx) return
      const ctx = audioCtx
      audioCtx = null
      silentSink?.disconnect()
      silentSink = null
      ctx.onstatechange = null
      void ctx.close().catch(() => {})
    }
  }
}
