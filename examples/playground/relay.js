import { combineSignaling } from '@dimchansky/meshpost/combine'
import { tabSignaling } from '@dimchansky/meshpost/tabs'
import { optionalWsSignaling } from '@dimchansky/meshpost/ws'

/**
 * Automatic discovery for localhost / LAN pages:
 * - Combines `tabSignaling()` (instant same-browser tabs) with `optionalWsSignaling('./ws')`
 *   so different browsers, profiles, or LAN devices discover each other via `examples/serve.mjs`.
 * - If `/ws` is absent (plain static localhost server), `optionalWsSignaling` silently closes
 *   and suppresses `'signaling-error'` so `tabSignaling()` continues cleanly without reconnect spam.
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
