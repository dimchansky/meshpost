// Signaling transport selection for the playground (hosted public relays, localhost dev, custom WS, and manual).

import { combineSignaling, withLocalTabs } from '@dimchansky/meshpost/combine'
import { manualSignaling } from '@dimchansky/meshpost/manual'
import { publicSignaling } from '@dimchansky/meshpost/public'
import { observeSignaling } from '@dimchansky/meshpost/signaling'
import { tabSignaling } from '@dimchansky/meshpost/tabs'
import { optionalWsSignaling, wsSignaling } from '@dimchansky/meshpost/ws'
import { canEncryptSignaling, isLocalHost, validateRelayUrl } from './session.js'

const hostedOrigin = 'https://dimchansky.github.io'
const hostedWsRelays = ['wss://meshpost-ws-relay.dimchansky.workers.dev/ws']

function watchAdapter(adapter, transport, onTransportChange, url) {
  if (!onTransportChange) return adapter
  return observeSignaling(adapter, (state, reason) => {
    onTransportChange({
      transport,
      ...(url !== undefined ? { url } : {}),
      state,
      ...(reason !== undefined ? { reason } : {})
    })
  })
}

/**
 * Automatic discovery for localhost / LAN pages:
 * combines `tabSignaling()` with opportunistic `optionalWsSignaling('./ws')` so
 * plain static localhost servers fall back silently to same-browser tabs.
 */
export function autoSignaling({ encrypt = true, privateTopic = false, onTransportChange } = {}) {
  const wsUrl = new URL('./ws', location.href)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const normalizedWsUrl = wsUrl.toString()
  return combineSignaling(
    watchAdapter(tabSignaling(), 'tabs', onTransportChange),
    watchAdapter(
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

export function pickSignaling({
  useManual,
  relayUrl,
  wsUrl,
  password,
  privateTopic,
  publicTransport,
  onManualOutgoing,
  onTransportChange
}) {
  if (useManual) {
    const manual = manualSignaling(onManualOutgoing)
    return { signaling: manual.signaling, manual, effectivePrivateTopic: false }
  }

  const canEncrypt = canEncryptSignaling()
  const effectivePrivateTopic = Boolean(privateTopic && password && canEncrypt)

  if (wsUrl) {
    const validatedWs = validateRelayUrl(wsUrl)
    const ws = watchAdapter(
      wsSignaling(validatedWs, { encrypt: canEncrypt, privateTopic: effectivePrivateTopic }),
      'ws',
      onTransportChange,
      validatedWs
    )
    return { signaling: withLocalTabs(ws), manual: undefined, effectivePrivateTopic }
  }

  if (relayUrl) {
    const validated = validateRelayUrl(relayUrl)
    return {
      signaling: publicSignaling({
        localTabs: false,
        privateTopic: effectivePrivateTopic,
        mqtt: publicTransport === 'nostr' ? false : [validated],
        nostr: publicTransport === 'nostr' ? [validated] : false,
        ...(onTransportChange ? { onTransportChange } : {})
      }),
      manual: undefined,
      effectivePrivateTopic
    }
  }

  const usePublicPool =
    location.protocol === 'file:' ||
    !isLocalHost(location.hostname) ||
    publicTransport === 'nostr' ||
    publicTransport === 'mqtt'

  if (usePublicPool) {
    const isHosted = location.origin === hostedOrigin
    return {
      signaling: publicSignaling({
        wsUrls: isHosted && publicTransport === 'auto' ? hostedWsRelays : [],
        wsEncrypt: canEncrypt,
        localTabs: location.protocol !== 'file:',
        privateTopic: effectivePrivateTopic,
        mqtt: publicTransport !== 'nostr',
        nostr: publicTransport !== 'mqtt',
        ...(onTransportChange ? { onTransportChange } : {})
      }),
      manual: undefined,
      effectivePrivateTopic
    }
  }

  return {
    signaling: autoSignaling({
      encrypt: canEncrypt,
      privateTopic: effectivePrivateTopic,
      onTransportChange
    }),
    manual: undefined,
    effectivePrivateTopic
  }
}
