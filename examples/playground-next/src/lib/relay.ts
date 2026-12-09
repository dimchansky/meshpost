// Signaling selection: manual text codes, an explicit WebSocket relay, a single public relay,
// the public MQTT/Nostr pool (+ the hosted WS fast path on GitHub Pages), or localhost
// dev signaling (same-browser tabs + the dev server's /ws).

import { combineSignaling, withLocalTabs } from '@dimchansky/meshpost/combine'
import { manualSignaling, type ManualSignaling } from '@dimchansky/meshpost/manual'
import { publicSignaling, type PublicTransportEvent } from '@dimchansky/meshpost/public'
import { observeSignaling, type Signaling } from '@dimchansky/meshpost/signaling'
import { tabSignaling } from '@dimchansky/meshpost/tabs'
import { optionalWsSignaling, wsSignaling } from '@dimchansky/meshpost/ws'
import { canEncryptSignaling, isLocalHost, validateRelayUrl, type PublicTransport } from './session'

const hostedOrigin = 'https://dimchansky.github.io'
const hostedWsRelays = ['wss://meshpost-ws-relay.dimchansky.workers.dev/ws']

export type TransportListener = (event: PublicTransportEvent) => void

export interface RuntimeEnv {
  origin: string
  protocol: string
  hostname: string
  canEncrypt: boolean
}

export interface PickSignalingOptions {
  useManual: boolean
  relayUrl?: string | undefined
  wsUrl?: string | undefined
  password?: string | undefined
  privateTopic?: boolean | undefined
  publicTransport: PublicTransport
  onManualOutgoing?: ((peerId: string, text: string) => void) | undefined
  onTransportChange?: TransportListener | undefined
  /** Injected in tests; defaults to `location` + `crypto.subtle` detection. */
  env?: RuntimeEnv | undefined
}

export interface PickedSignaling {
  signaling: Signaling
  manual?: ManualSignaling
  effectivePrivateTopic: boolean
}

function watchAdapter(
  adapter: Signaling,
  transport: PublicTransportEvent['transport'],
  onTransportChange: TransportListener | undefined,
  url?: string
): Signaling {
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

function canUseBroadcastChannel(protocol: string, origin: string): boolean {
  if (typeof BroadcastChannel !== 'function') return false
  if (protocol === 'file:' || origin === 'null') return false
  try {
    new BroadcastChannel('meshpost/probe').close()
    return true
  } catch {
    return false
  }
}

/** Local dev: same-browser tabs + the dev server's `/ws` (origin-absolute, any page path). */
function localDevSignaling(
  env: RuntimeEnv,
  privateTopic: boolean | undefined,
  onTransportChange: TransportListener | undefined
): Signaling {
  const wsUrl = new URL('/ws', env.origin)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = wsUrl.toString()
  const privateTopicOpt = privateTopic !== undefined ? { privateTopic } : {}
  const ws = watchAdapter(
    optionalWsSignaling(url, { handshakeTimeoutMs: 2500, ...privateTopicOpt }),
    'ws',
    onTransportChange,
    url
  )
  if (!canUseBroadcastChannel(env.protocol, env.origin)) return ws
  return combineSignaling(
    watchAdapter(tabSignaling(privateTopicOpt), 'tabs', onTransportChange),
    ws
  )
}

export function pickSignaling(options: PickSignalingOptions): PickedSignaling {
  const { useManual, relayUrl, wsUrl, password, privateTopic, publicTransport } = options
  const { onManualOutgoing, onTransportChange } = options
  const env: RuntimeEnv = options.env ?? {
    origin: location.origin,
    protocol: location.protocol,
    hostname: location.hostname,
    canEncrypt: canEncryptSignaling()
  }
  const hasPassword = typeof password === 'string' && password.length > 0
  if (hasPassword && !env.canEncrypt) {
    throw new Error('Password protection requires a secure context (crypto.subtle)')
  }

  if (useManual) {
    const manual = manualSignaling(onManualOutgoing ?? (() => {}))
    return { signaling: manual.signaling, manual, effectivePrivateTopic: false }
  }

  const effectivePrivateTopic = Boolean(hasPassword && (privateTopic ?? true))
  const privateTopicOpt = hasPassword ? { privateTopic: effectivePrivateTopic } : {}

  if (wsUrl) {
    const validated = validateRelayUrl(wsUrl)
    const ws = watchAdapter(
      wsSignaling(validated, privateTopicOpt),
      'ws',
      onTransportChange,
      validated
    )
    return {
      signaling: withLocalTabs(ws, {
        ...(hasPassword ? { privateTopic: effectivePrivateTopic } : {}),
        ...(onTransportChange
          ? {
              onTabsState: (state, reason) =>
                onTransportChange({
                  transport: 'tabs',
                  state,
                  ...(reason !== undefined ? { reason } : {})
                })
            }
          : {})
      }),
      effectivePrivateTopic
    }
  }

  if (relayUrl) {
    const validated = validateRelayUrl(relayUrl)
    return {
      signaling: publicSignaling({
        localTabs: false,
        ...privateTopicOpt,
        mqtt: publicTransport === 'nostr' ? false : [validated],
        nostr: publicTransport === 'nostr' ? [validated] : false,
        ...(onTransportChange ? { onTransportChange } : {})
      }),
      effectivePrivateTopic
    }
  }

  const usePublicPool =
    env.protocol === 'file:' || !isLocalHost(env.hostname) || publicTransport !== 'auto'
  if (usePublicPool) {
    const isHosted = env.origin === hostedOrigin
    return {
      signaling: publicSignaling({
        wsUrls: isHosted && publicTransport === 'auto' ? hostedWsRelays : [],
        localTabs: env.protocol !== 'file:',
        ...privateTopicOpt,
        mqtt: publicTransport !== 'nostr',
        nostr: publicTransport !== 'mqtt',
        ...(onTransportChange ? { onTransportChange } : {})
      }),
      effectivePrivateTopic
    }
  }

  return {
    signaling: localDevSignaling(
      env,
      hasPassword ? effectivePrivateTopic : undefined,
      onTransportChange
    ),
    effectivePrivateTopic
  }
}
