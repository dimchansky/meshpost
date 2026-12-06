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

function makeTabsObserver(onTransportChange) {
  if (!onTransportChange) return undefined
  return {
    onTabsState(state, reason) {
      onTransportChange({
        transport: 'tabs',
        state,
        ...(reason !== undefined ? { reason } : {})
      })
    }
  }
}

function canUseBroadcastChannel(protocol, origin) {
  if (typeof BroadcastChannel !== 'function') return false
  if (protocol === 'file:' || origin === 'null') return false
  try {
    const probe = new BroadcastChannel('meshpost/probe')
    probe.close()
    return true
  } catch {
    return false
  }
}

function autoSignaling({ encrypt = true, privateTopic = false, onTransportChange, env } = {}) {
  const wsUrl = new URL('./ws', env.href)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const normalizedWsUrl = wsUrl.toString()
  const ws = watchAdapter(
    optionalWsSignaling(normalizedWsUrl, {
      handshakeTimeoutMs: 2500,
      encrypt,
      privateTopic
    }),
    'ws',
    onTransportChange,
    normalizedWsUrl
  )
  if (!canUseBroadcastChannel(env.protocol, env.origin)) return ws
  return combineSignaling(watchAdapter(tabSignaling(), 'tabs', onTransportChange), ws)
}

export function pickSignaling({
  useManual,
  relayUrl,
  wsUrl,
  password,
  privateTopic,
  publicTransport,
  onManualOutgoing,
  onTransportChange,
  env
}) {
  if (useManual) {
    const manual = manualSignaling(onManualOutgoing)
    return { signaling: manual.signaling, manual, effectivePrivateTopic: false }
  }

  const runtime = env ?? {
    origin: location.origin,
    protocol: location.protocol,
    hostname: location.hostname,
    href: location.href,
    canEncrypt: canEncryptSignaling()
  }
  const canEncrypt = Boolean(runtime.canEncrypt)
  const effectivePrivateTopic = Boolean(privateTopic && password && canEncrypt)

  if (wsUrl) {
    const validatedWs = validateRelayUrl(wsUrl)
    const ws = watchAdapter(
      wsSignaling(validatedWs, { encrypt: canEncrypt, privateTopic: effectivePrivateTopic }),
      'ws',
      onTransportChange,
      validatedWs
    )
    return {
      signaling: withLocalTabs(ws, makeTabsObserver(onTransportChange)),
      effectivePrivateTopic
    }
  }

  if (relayUrl) {
    const validated = validateRelayUrl(relayUrl)
    return {
      signaling: publicSignaling({
        localTabs: false,
        privateTopic: effectivePrivateTopic,
        mqtt: publicTransport === 'nostr' ? false : [validated],
        nostr: publicTransport === 'nostr' ? [validated] : false,
        onTransportChange
      }),
      effectivePrivateTopic
    }
  }

  const usePublicPool =
    runtime.protocol === 'file:' ||
    !isLocalHost(runtime.hostname) ||
    publicTransport === 'nostr' ||
    publicTransport === 'mqtt'

  if (usePublicPool) {
    const isHosted = runtime.origin === hostedOrigin
    return {
      signaling: publicSignaling({
        wsUrls: isHosted && publicTransport === 'auto' ? hostedWsRelays : [],
        wsEncrypt: canEncrypt,
        localTabs: runtime.protocol !== 'file:',
        privateTopic: effectivePrivateTopic,
        mqtt: publicTransport !== 'nostr',
        nostr: publicTransport !== 'mqtt',
        onTransportChange
      }),
      effectivePrivateTopic
    }
  }

  return {
    signaling: autoSignaling({
      encrypt: canEncrypt,
      privateTopic: effectivePrivateTopic,
      onTransportChange,
      env: runtime
    }),
    effectivePrivateTopic
  }
}
