interface AbortHubEntry {
  readonly callbacks: Set<() => void>
  readonly onAbort: () => void
}

const abortHub = new WeakMap<AbortSignal, AbortHubEntry>()

/** @internal */
export function reportAsyncError(error: unknown): void {
  if (typeof globalThis.reportError === 'function') {
    globalThis.reportError(error)
  } else {
    queueMicrotask(() => {
      throw error
    })
  }
}

/**
 * Subscribe `fn` to an `AbortSignal` while attaching at most ONE native `'abort'`
 * listener per `AbortSignal` across all Meshpost primitives (preventing Node.js
 * `MaxListenersExceededWarning` when many subscriptions share one `AbortController`).
 *
 * Callers should check `signal?.aborted` before calling `bindAbort`.
 * @internal
 */
export function bindAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal || signal.aborted) return () => {}
  let entry = abortHub.get(signal)
  if (!entry) {
    const callbacks = new Set<() => void>()
    const onAbort = () => {
      if (abortHub.get(signal) === hubEntry) {
        abortHub.delete(signal)
      }
      for (const cb of [...callbacks]) {
        if (!callbacks.has(cb)) continue
        callbacks.delete(cb)
        try {
          cb()
        } catch (error) {
          reportAsyncError(error)
        }
      }
    }
    const hubEntry: AbortHubEntry = { callbacks, onAbort }
    entry = hubEntry
    abortHub.set(signal, hubEntry)
    signal.addEventListener('abort', onAbort, { once: true })
  }
  const currentEntry = entry
  currentEntry.callbacks.add(fn)
  let bound = true
  return () => {
    if (!bound) return
    bound = false
    if (!currentEntry.callbacks.delete(fn)) return
    if (currentEntry.callbacks.size === 0 && abortHub.get(signal) === currentEntry) {
      abortHub.delete(signal)
      signal.removeEventListener('abort', currentEntry.onAbort)
    }
  }
}

export interface ListenerOptionsLike {
  once?: boolean
  signal?: AbortSignal
}

/** @internal */
export function createListeners<T extends unknown[]>(onRemove?: () => void) {
  type Entry = {
    fn: (...args: T) => void
    once: boolean
    off: () => void
  }
  const entries = new Set<Entry>()
  let closed = false
  return {
    get size() {
      return entries.size
    },
    add(fn: (...args: T) => void, options?: ListenerOptionsLike) {
      if (typeof fn !== 'function') throw new TypeError('Expected a listener function')
      const signal = options?.signal
      if (closed || signal?.aborted) return () => {}
      let unbindAbort: (() => void) | undefined
      const entry: Entry = {
        fn,
        once: Boolean(options?.once),
        off() {
          if (!entries.delete(entry)) return
          unbindAbort?.()
          onRemove?.()
        }
      }
      entries.add(entry)
      unbindAbort = bindAbort(signal, entry.off)
      return entry.off
    },
    fire(...args: T) {
      for (const entry of [...entries]) {
        if (!entries.has(entry)) continue
        if (entry.once) entry.off()
        try {
          entry.fn(...args)
        } catch (error) {
          reportAsyncError(error)
        }
      }
    },
    clear() {
      closed = true
      for (const entry of [...entries]) entry.off()
    }
  }
}
