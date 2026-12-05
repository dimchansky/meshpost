import { isSignal, isUuid, namespaceHash, type Signaling } from './signaling.js'

const maxSeenPeers = 256

/** Discover tabs in the same origin and storage partition. Carries signaling only. */
export function tabSignaling(): Signaling {
  return (discovery) => {
    const scope =
      discovery.appId +
      ':' +
      discovery.room +
      (discovery.password !== undefined ? ':' + discovery.password : '')
    const channel = new BroadcastChannel('meshpost/1/' + namespaceHash(scope))
    const seen = new Map<string, number>()
    let closed = false
    const post = (body: object) => {
      try {
        channel.postMessage({ ...body, from: discovery.self })
      } catch {
        // Ignore asynchronous partition or bfcache restrictions.
      }
    }
    const roster = () => discovery.roster([...seen.keys()])
    const touch = (id: string) => {
      const known = seen.has(id)
      if (!known && seen.size >= maxSeenPeers) {
        const oldest = seen.keys().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      seen.delete(id)
      seen.set(id, Date.now())
      if (!known) roster()
      return known
    }
    channel.onmessage = ({ data }) => {
      if (closed || !data || !isUuid(data.from) || data.from === discovery.self) return
      if (data.to !== undefined && data.to !== discovery.self) return
      switch (data.type) {
        case 'hello':
          touch(data.from)
          post({ type: 'present', to: data.from })
          break
        case 'heartbeat':
          if (!touch(data.from)) post({ type: 'present', to: data.from })
          break
        case 'present':
          touch(data.from)
          break
        case 'bye':
          if (seen.delete(data.from)) roster()
          break
        case 'signal':
          if (isSignal(data.signal)) {
            touch(data.from)
            discovery.receive(data.from, data.signal)
          }
          break
      }
    }
    const timer = setInterval(() => {
      let changed = false
      for (const [id, last] of seen) {
        if (Date.now() - last > 30_000) {
          seen.delete(id)
          changed = true
        }
      }
      if (changed) roster()
      if (!closed) post({ type: 'heartbeat' })
    }, 5000)
    queueMicrotask(() => {
      if (closed) return
      discovery.status('online')
      post({ type: 'hello' })
    })
    return {
      trickle: true,
      send(to, signal) {
        if (closed) return false
        post({ type: 'signal', to, signal })
        return true
      },
      close() {
        if (closed) return
        closed = true
        clearInterval(timer)
        post({ type: 'bye' })
        channel.close()
      }
    }
  }
}
