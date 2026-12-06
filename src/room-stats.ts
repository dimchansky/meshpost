import type { PeerRoute, PeerStats } from './room.js'

interface RawStat {
  type?: unknown
  selectedCandidatePairId?: unknown
  selected?: unknown
  state?: unknown
  nominated?: unknown
  currentRoundTripTime?: unknown
  localCandidateId?: unknown
  remoteCandidateId?: unknown
  candidateType?: unknown
  bytesSent?: unknown
  bytesReceived?: unknown
}

function asStat(value: unknown): RawStat | undefined {
  return value && typeof value === 'object' ? (value as RawStat) : undefined
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** @internal */
export function parsePeerStats(
  report: RTCStatsReport,
  bufferedUnreliable: number,
  bufferedReliable: number
): PeerStats {
  const byId = new Map<string, RawStat>()
  let bytesSent = 0
  let bytesReceived = 0
  let selectedId: string | undefined
  let selectedPair: RawStat | undefined
  let nominatedPair: RawStat | undefined
  let succeededPair: RawStat | undefined

  report.forEach((raw, id) => {
    const stat = asStat(raw)
    if (!stat) return
    byId.set(id, stat)
    if (stat.type === 'data-channel') {
      bytesSent += nonNegativeNumber(stat.bytesSent) ?? 0
      bytesReceived += nonNegativeNumber(stat.bytesReceived) ?? 0
    } else if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
      selectedId = stat.selectedCandidatePairId
    } else if (stat.type === 'candidate-pair') {
      if (stat.selected === true && !selectedPair) selectedPair = stat
      if (stat.state === 'succeeded') {
        if (stat.nominated === true && !nominatedPair) nominatedPair = stat
        if (!succeededPair) succeededPair = stat
      }
    }
  })

  let activePair: RawStat | undefined
  if (selectedId) {
    const pair = byId.get(selectedId)
    if (pair?.type === 'candidate-pair') activePair = pair
  }
  activePair ??= selectedPair ?? nominatedPair ?? succeededPair

  const rttSec = activePair ? nonNegativeNumber(activePair.currentRoundTripTime) : null
  const rttMs = rttSec !== null ? Math.round(rttSec * 1000) : null

  let route: PeerRoute = 'unknown'
  if (activePair) {
    const local =
      typeof activePair.localCandidateId === 'string'
        ? byId.get(activePair.localCandidateId)
        : undefined
    const remote =
      typeof activePair.remoteCandidateId === 'string'
        ? byId.get(activePair.remoteCandidateId)
        : undefined
    const localType =
      local?.type === 'local-candidate' && typeof local.candidateType === 'string'
        ? local.candidateType
        : undefined
    const remoteType =
      remote?.type === 'remote-candidate' && typeof remote.candidateType === 'string'
        ? remote.candidateType
        : undefined
    if (localType === 'relay' || remoteType === 'relay') route = 'relay'
    else if (localType && remoteType) route = 'direct'
  }

  return {
    rttMs,
    route,
    bytesSent,
    bytesReceived,
    bufferedUnreliable,
    bufferedReliable
  }
}
