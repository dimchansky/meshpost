import { isSignal, withLoopbackFallback, type Signaling } from './signaling.js'

/** Discover tabs in the same origin and storage partition. Carries signaling only. */
export function tabSignaling(): Signaling {
  return (discovery) => {
    const channel = new BroadcastChannel('meshpost/1/' + discovery.room)
    const seen = new Map<string, number>()
    let closed = false
    const post = (body: object) => channel.postMessage({ ...body, from: discovery.self })
    const roster = () => discovery.roster([...seen.keys()])
    const touch = (id: string) => {
      const known = seen.has(id)
      seen.set(id, Date.now())
      if (!known) roster()
    }
    channel.onmessage = ({ data }) => {
      if (closed || !data || typeof data.from !== 'string' || data.from === discovery.self) return
      if (data.to !== undefined && data.to !== discovery.self) return
      switch (data.type) {
        case 'hello':
          touch(data.from)
          post({ type: 'present', to: data.from })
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
            discovery.receive(data.from, withLoopbackFallback(data.signal))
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
      post({ type: 'hello' })
    }, 5000)
    queueMicrotask(() => {
      if (closed) return
      discovery.status('online')
      post({ type: 'hello' })
    })
    return {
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
