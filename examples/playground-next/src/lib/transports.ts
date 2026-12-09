// Pure reducer: per-transport signaling events → one short badge text + a detailed tooltip.

import type { PublicTransportEvent, PublicTransportKind } from '@dimchansky/meshpost/public'

const transportOrder: readonly PublicTransportKind[] = ['ws', 'nostr', 'mqtt', 'tabs']
const transportLabels: Record<PublicTransportKind, string> = {
  ws: 'WS',
  nostr: 'Nostr',
  mqtt: 'MQTT',
  tabs: 'Tabs'
}

export interface TransportSummary {
  text: string
  title: string
  degraded: boolean
}

/** Host + path only: never show credentials or query strings from relay URLs. */
function sanitizeTransportUrl(raw: string | undefined): string {
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    return parsed.host + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '')
  } catch {
    return ''
  }
}

export function summarizeTransports(
  states: ReadonlyMap<string, PublicTransportEvent> | null | undefined
): TransportSummary | null {
  if (!states || states.size === 0) return null
  const onlineKinds = new Set<PublicTransportKind>()
  let hasNetworkConnecting = false
  let hasAnyConnecting = false
  const lines: string[] = []
  for (const kind of transportOrder) {
    for (const ev of states.values()) {
      if (ev.transport !== kind) continue
      if (ev.state === 'online') onlineKinds.add(kind)
      if (ev.state === 'connecting') {
        hasAnyConnecting = true
        if (kind !== 'tabs') hasNetworkConnecting = true
      }
      const host = sanitizeTransportUrl(ev.url)
      const label = transportLabels[kind] + (host ? ' (' + host + ')' : '')
      lines.push(label + ': ' + ev.state + (ev.reason ? ' — ' + ev.reason : ''))
    }
  }
  const hasNetworkOnline =
    onlineKinds.has('ws') || onlineKinds.has('nostr') || onlineKinds.has('mqtt')
  let text: string
  let degraded = false
  if (hasNetworkOnline) {
    text = transportOrder
      .filter((k) => onlineKinds.has(k))
      .map((k) => transportLabels[k])
      .join(' · ')
  } else if (onlineKinds.has('tabs')) {
    text = hasNetworkConnecting ? 'Tabs · Connecting…' : 'Tabs only'
    degraded = true
  } else if (hasAnyConnecting) {
    text = 'Signaling…'
    degraded = true
  } else {
    text = 'Signaling offline'
    degraded = true
  }
  return { text, title: lines.join('\n'), degraded }
}

/** Stable map key for a transport event (one entry per transport + relay URL). */
export function transportKey(ev: PublicTransportEvent): string {
  return ev.transport + '|' + (ev.url ?? '')
}
