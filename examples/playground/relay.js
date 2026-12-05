import { combineSignaling } from '@dimchansky/meshpost/combine'
import { tabSignaling } from '@dimchansky/meshpost/tabs'
import { wsSignaling } from '@dimchansky/meshpost/ws'

/**
 * Automatic discovery for localhost / LAN pages:
 * - Combines `tabSignaling()` (instant same-browser tabs) with `wsSignaling('./ws')`
 *   so different browsers, profiles, or LAN devices discover each other via `examples/serve.mjs`.
 * - If `/ws` is absent (plain static localhost server), silently closes the WS child and
 *   suppresses `'signaling-error'` so `tabSignaling()` continues cleanly without reconnect spam.
 */
export function autoSignaling({ encrypt = true, privateTopic = false } = {}) {
  const wsUrl = new URL('./ws', location.href)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const baseWs = wsSignaling(wsUrl.toString(), {
    handshakeTimeoutMs: 2500,
    encrypt,
    privateTopic
  })

  const optionalLocalWs = (discovery) => {
    let everOnline = false
    let abandoned = false
    let session
    session = baseWs({
      ...discovery,
      status(state, reason) {
        if (abandoned) return
        if (state === 'online') {
          everOnline = true
          discovery.status(state, reason)
        } else if (state === 'offline' && !everOnline) {
          abandoned = true
          session?.close()
          discovery.status('closed')
        } else {
          discovery.status(state, reason)
        }
      },
      error(code, message) {
        if (abandoned || !everOnline) return
        discovery.error?.(code, message)
      }
    })
    return {
      trickle: session.trickle,
      send(to, signal) {
        if (abandoned) return false
        return session.send(to, signal)
      },
      close() {
        abandoned = true
        session.close()
      }
    }
  }

  return combineSignaling(tabSignaling(), optionalLocalWs)
}
