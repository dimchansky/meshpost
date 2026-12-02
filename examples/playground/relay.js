import { isSignal, tabSignaling } from '../../dist/index.js'

// Hash (appId, room, password) into a URL-safe key so the local relay never sees raw passwords.
function scopeKey(discovery) {
  const input =
    discovery.appId +
    ':' +
    discovery.room +
    (discovery.password !== undefined ? ':' + discovery.password : '')
  let h1 = 0xdeadbeef ^ input.length
  let h2 = 0x41c6ce57 ^ input.length
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
}

/**
 * Automatic discovery for http(s) pages:
 * - Connects to the local SSE signaling relay (/events + /signal) so any two browsers
 *   (different engines, profiles, incognito, or devices on the same LAN) discover each other.
 * - Falls back transparently to BroadcastChannel tabSignaling() on plain static hosts without /events.
 */
export function autoSignaling() {
  return (discovery) => {
    let closed = false
    let established = false
    let fallback
    const roomKey = scopeKey(discovery)
    const eventsUrl = new URL('./events', location.href)
    eventsUrl.searchParams.set('room', roomKey)
    eventsUrl.searchParams.set('id', discovery.self)
    const signalUrl = new URL('./signal', location.href)
    const source = new EventSource(eventsUrl)

    const fallbackToTabs = () => {
      if (closed || fallback) return
      source.close()
      fallback = tabSignaling()(discovery)
    }

    source.onopen = () => {
      if (closed) return
      established = true
      discovery.status('online')
    }

    source.addEventListener('roster', (event) => {
      if (closed) return
      try {
        const ids = JSON.parse(event.data)
        if (Array.isArray(ids)) discovery.roster(ids)
      } catch {
        // Ignore malformed server events.
      }
    })

    source.addEventListener('signal', (event) => {
      if (closed) return
      try {
        const payload = JSON.parse(event.data)
        if (payload && typeof payload.from === 'string' && isSignal(payload.signal)) {
          discovery.receive(payload.from, payload.signal)
        }
      } catch {
        // Ignore malformed server events.
      }
    })

    source.onerror = () => {
      if (closed) return
      if (!established && source.readyState === EventSource.CLOSED) {
        fallbackToTabs()
      } else if (established) {
        discovery.status('offline', 'Discovery server disconnected')
      }
    }

    return {
      send(to, signal) {
        if (closed) return false
        if (fallback) return fallback.send(to, signal)
        if (source.readyState !== EventSource.OPEN) return false
        void fetch(signalUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            room: roomKey,
            from: discovery.self,
            to,
            signal
          })
        }).catch(() => {})
        return true
      },
      close() {
        if (closed) return
        closed = true
        source.close()
        fallback?.close()
      }
    }
  }
}
