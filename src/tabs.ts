import { createPresenceTracker, type RelayMessage } from './presence.js'
import { isUuid, namespaceHash, type Signaling } from './signaling.js'

/** Discover tabs in the same origin and storage partition. Carries signaling only. */
export function tabSignaling(): Signaling {
  return (discovery) => {
    const scope =
      discovery.appId +
      ':' +
      discovery.room +
      (discovery.password !== undefined ? ':' + discovery.password : '')
    const channel = new BroadcastChannel('meshpost/1/' + namespaceHash(scope))
    let closed = false
    const post = (body: object) => {
      try {
        channel.postMessage({ ...body, from: discovery.self })
      } catch {
        // Ignore asynchronous partition or bfcache restrictions.
      }
    }
    const presence = createPresenceTracker(discovery, (to) => post({ type: 'present', to }))

    channel.onmessage = ({ data }) => {
      if (closed || !data || !isUuid(data.from) || data.from === discovery.self) return
      if (data.to !== undefined && data.to !== discovery.self) return
      presence.dispatch(data as Partial<RelayMessage>)
    }
    const timer = setInterval(() => {
      presence.prune()
      if (!closed) post({ type: 'heartbeat' })
    }, 5_000)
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
