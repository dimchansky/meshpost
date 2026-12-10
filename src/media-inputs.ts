import { bindAbort, reportAsyncError } from './listeners.js'
import type { ListenOptions } from './room.js'

/** A capture device as `enumerateDevices()` reports it, deduplicated and with a trimmed label. */
export interface MediaInputDevice {
  readonly deviceId: string
  readonly label: string
  readonly groupId: string
}

/** Options for the `on*InputsChange()` subscriptions. */
export interface InputsChangeOptions extends ListenOptions {
  /**
   * Immediately run the listing and invoke the listener using the same internal epoch guard as
   * `'devicechange'` events (preventing out-of-order initial vs hot-plug races).
   * @default false
   */
  immediate?: boolean
}

/** @internal List `kind` devices; an empty frozen array where enumeration is unavailable or fails. */
export async function listInputs(
  kind: 'audioinput' | 'videoinput'
): Promise<readonly MediaInputDevice[]> {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.mediaDevices?.enumerateDevices !== 'function'
  ) {
    return Object.freeze([])
  }
  let raw: MediaDeviceInfo[]
  try {
    raw = await navigator.mediaDevices.enumerateDevices()
  } catch {
    return Object.freeze([])
  }
  const seen = new Set<string>()
  const result: MediaInputDevice[] = []
  for (const dev of raw) {
    if (!dev || dev.kind !== kind) continue
    if (typeof dev.deviceId !== 'string' || dev.deviceId.length === 0) continue
    if (seen.has(dev.deviceId)) continue
    seen.add(dev.deviceId)
    result.push(
      Object.freeze({
        deviceId: dev.deviceId,
        label: typeof dev.label === 'string' ? dev.label.trim() : '',
        groupId: typeof dev.groupId === 'string' ? dev.groupId : ''
      })
    )
  }
  return Object.freeze(result)
}

/** @internal Subscribe to `'devicechange'` and receive the fresh `kind` list (race-guarded). */
export function onInputsChange(
  kind: 'audioinput' | 'videoinput',
  fn: (devices: readonly MediaInputDevice[]) => void,
  options?: InputsChangeOptions
): () => void {
  if (typeof fn !== 'function') throw new TypeError('Expected a listener function')
  if (options?.immediate !== undefined && typeof options.immediate !== 'boolean') {
    throw new TypeError('Expected immediate option to be a boolean')
  }
  const signal = options?.signal
  if (signal?.aborted) return () => {}
  const immediate = options?.immediate ?? false
  const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
  const canListen = typeof mediaDevices?.addEventListener === 'function'
  if (!canListen && !immediate) {
    return () => {}
  }
  const once = Boolean(options?.once)
  let active = true
  let epoch = 0
  let unbindAbort: (() => void) | undefined

  const off = () => {
    if (!active) return
    active = false
    epoch++
    unbindAbort?.()
    if (canListen) {
      try {
        mediaDevices!.removeEventListener('devicechange', handleChange)
      } catch {
        // Ignore cleanup errors on restricted runtimes.
      }
    }
  }

  const handleChange = () => {
    if (!active) return
    const myEpoch = ++epoch
    void listInputs(kind).then((devices) => {
      if (!active || myEpoch !== epoch) return
      if (once || !canListen) off()
      try {
        fn(devices)
      } catch (error) {
        reportAsyncError(error)
      }
    })
  }

  if (canListen) {
    mediaDevices!.addEventListener('devicechange', handleChange)
  }
  unbindAbort = bindAbort(signal, off)
  if (immediate) handleChange()
  return off
}
