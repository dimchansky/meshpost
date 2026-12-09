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

/** Which signaling a join uses, decided from the options and the page's origin. Pure. */
export type Route =
  | { kind: 'manual' }
  | { kind: 'ws'; url: string }
  | { kind: 'relay'; url: string; via: 'mqtt' | 'nostr' }
  | {
      kind: 'public'
      /** Hosted WebSocket fast path (only on the official GitHub Pages origin). */
      wsUrls: readonly string[]
      /** Same-browser tabs (BroadcastChannel): not on file://. */
      localTabs: boolean
      mqtt: boolean
      nostr: boolean
    }
  | { kind: 'local' }

export function chooseRoute(
  options: Pick<PickSignalingOptions, 'useManual' | 'relayUrl' | 'wsUrl' | 'publicTransport'>,
  env: RuntimeEnv
): Route {
  const { useManual, relayUrl, wsUrl, publicTransport } = options
  if (useManual) return { kind: 'manual' }
  if (wsUrl) return { kind: 'ws', url: validateRelayUrl(wsUrl) }
  if (relayUrl) {
    return {
      kind: 'relay',
      url: validateRelayUrl(relayUrl),
      via: publicTransport === 'nostr' ? 'nostr' : 'mqtt'
    }
  }
  const usePublicPool =
    env.protocol === 'file:' || !isLocalHost(env.hostname) || publicTransport !== 'auto'
  if (!usePublicPool) return { kind: 'local' }
  return {
    kind: 'public',
    wsUrls: env.origin === hostedOrigin && publicTransport === 'auto' ? hostedWsRelays : [],
    localTabs: env.protocol !== 'file:',
    mqtt: publicTransport !== 'nostr',
    nostr: publicTransport !== 'mqtt'
  }
}

export function pickSignaling(options: PickSignalingOptions): PickedSignaling {
  const { password, privateTopic } = options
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

  const route = chooseRoute(options, env)
  if (route.kind === 'manual') {
    const manual = manualSignaling(onManualOutgoing ?? (() => {}))
    return { signaling: manual.signaling, manual, effectivePrivateTopic: false }
  }

  const effectivePrivateTopic = Boolean(hasPassword && (privateTopic ?? true))
  const privateTopicOpt = hasPassword ? { privateTopic: effectivePrivateTopic } : {}

  switch (route.kind) {
    case 'ws': {
      const ws = watchAdapter(
        wsSignaling(route.url, privateTopicOpt),
        'ws',
        onTransportChange,
        route.url
      )
      return {
        signaling: withLocalTabs(ws, {
          ...privateTopicOpt,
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
    case 'relay':
      return {
        signaling: publicSignaling({
          localTabs: false,
          ...privateTopicOpt,
          mqtt: route.via === 'mqtt' ? [route.url] : false,
          nostr: route.via === 'nostr' ? [route.url] : false,
          ...(onTransportChange ? { onTransportChange } : {})
        }),
        effectivePrivateTopic
      }
    case 'public':
      return {
        signaling: publicSignaling({
          wsUrls: route.wsUrls,
          localTabs: route.localTabs,
          ...privateTopicOpt,
          mqtt: route.mqtt,
          nostr: route.nostr,
          ...(onTransportChange ? { onTransportChange } : {})
        }),
        effectivePrivateTopic
      }
    case 'local':
      return {
        signaling: localDevSignaling(
          env,
          hasPassword ? effectivePrivateTopic : undefined,
          onTransportChange
        ),
        effectivePrivateTopic
      }
  }
}
