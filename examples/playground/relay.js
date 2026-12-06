import { combineSignaling } from '@dimchansky/meshpost/combine'
import { tabSignaling } from '@dimchansky/meshpost/tabs'
import { optionalWsSignaling } from '@dimchansky/meshpost/ws'

export function observeLocalAdapter(adapter, transport, onTransportChange, url) {
  if (!onTransportChange) return adapter
  return (discovery) => {
    let lastState
    let closed = false
    const emit = (state, reason) => {
      if (state === lastState) return
      lastState = state
      onTransportChange({
        transport,
        ...(url !== undefined ? { url } : {}),
        state,
        ...(reason !== undefined ? { reason } : {})
      })
    }
    const session = adapter({
      ...discovery,
      status(state, reason) {
        if (closed) return
        emit(state, reason)
        discovery.status(state, reason)
      }
    })
    if (!closed && lastState === undefined) emit('connecting')
    return {
      ...(session.trickle !== undefined ? { trickle: session.trickle } : {}),
      ...(session.canReach ? { canReach: (id) => session.canReach(id) } : {}),
      send: (to, signal) => session.send(to, signal),
      close() {
        if (closed) return
        closed = true
        session.close()
        emit('closed')
      }
    }
  }
}

/**
 * Automatic discovery for localhost / LAN pages:
 * - Combines `tabSignaling()` (instant same-browser tabs) with `optionalWsSignaling('./ws')`
 *   so different browsers, profiles, or LAN devices discover each other via `examples/serve.mjs`.
 * - If `/ws` is absent (plain static localhost server), `optionalWsSignaling` silently closes
 *   and suppresses `'signaling-error'` so `tabSignaling()` continues cleanly without reconnect spam.
 */
export function autoSignaling({ encrypt = true, privateTopic = false, onTransportChange } = {}) {
  const wsUrl = new URL('./ws', location.href)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const normalizedWsUrl = wsUrl.toString()
  return combineSignaling(
    observeLocalAdapter(tabSignaling(), 'tabs', onTransportChange),
    observeLocalAdapter(
      optionalWsSignaling(normalizedWsUrl, {
        handshakeTimeoutMs: 2500,
        encrypt,
        privateTopic
      }),
      'ws',
      onTransportChange,
      normalizedWsUrl
    )
  )
}
