import { combineSignaling } from '@dimchansky/meshpost/combine'
import { tabSignaling } from '@dimchansky/meshpost/tabs'
import { wsSignaling } from '@dimchansky/meshpost/ws'

/**
 * Opportunistic WebSocket signaling wrapper for `combineSignaling(...)`:
 * - Uses `reconnect: false` so an absent `/ws` endpoint, ISP block on `*.workers.dev`,
 *   or exhausted free-tier quota drops out cleanly instead of reconnect-storming.
 * - Forwards `'decrypt-failed'` and `'clock-skew'` diagnostics while suppressing
 *   `'signaling-error'` so sibling transports (`tabSignaling`, `mqttSignaling`, `nostrSignaling`)
 *   carry the room silently.
 */
export function optionalWsSignaling(
  url,
  { encrypt = true, privateTopic = false, handshakeTimeoutMs = 4000 } = {}
) {
  const baseWs = wsSignaling(url, {
    handshakeTimeoutMs,
    reconnect: false,
    encrypt,
    privateTopic
  })
  return (discovery) => {
    let abandoned = false
    let session
    session = baseWs({
      ...discovery,
      status(state, reason) {
        if (abandoned) return
        if (state === 'online') {
          discovery.status('online', reason)
        } else {
          abandoned = true
          session?.close()
          discovery.status('closed')
        }
      },
      error(code, message) {
        if (abandoned) return
        if (code === 'decrypt-failed' || code === 'clock-skew') {
          discovery.error?.(code, message)
        }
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
}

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
  return combineSignaling(
    tabSignaling(),
    optionalWsSignaling(wsUrl.toString(), {
      handshakeTimeoutMs: 2500,
      encrypt,
      privateTopic
    })
  )
}
