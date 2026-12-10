import type {
  AudioReceiveStats,
  AudioSendStats,
  PeerRoute,
  PeerStats,
  VideoEncodingStats,
  VideoReceiveStats,
  VideoSendStats
} from './room.js'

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
  kind?: unknown
  mediaType?: unknown
  frameWidth?: unknown
  frameHeight?: unknown
  framesPerSecond?: unknown
  qualityLimitationReason?: unknown
  timestamp?: unknown
  packetsSent?: unknown
  packetsReceived?: unknown
  packetsLost?: unknown
  jitter?: unknown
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

const limitationReasons = new Set(['none', 'cpu', 'bandwidth', 'other'])

/** The first RTP stat of `type` and `kind` in a sender's or receiver's own report. */
function rtpStat(
  report: RTCStatsReport,
  type: 'outbound-rtp' | 'inbound-rtp',
  kind: 'audio' | 'video'
): RawStat | null {
  let found: RawStat | null = null
  report.forEach((raw) => {
    const stat = asStat(raw)
    if (found || !stat || stat.type !== type) return
    // `kind` is current; older WebKit reports only `mediaType`.
    if ((stat.kind ?? stat.mediaType) === kind) found = stat
  })
  return found
}

const videoRtp = (report: RTCStatsReport, type: 'outbound-rtp' | 'inbound-rtp') =>
  rtpStat(report, type, 'video')

function frameFields(stat: RawStat | null) {
  const positive = (v: unknown) => {
    const n = nonNegativeNumber(v)
    return n !== null && n > 0 ? n : null
  }
  return {
    width: positive(stat?.frameWidth),
    height: positive(stat?.frameHeight),
    framesPerSecond: nonNegativeNumber(stat?.framesPerSecond),
    timestamp: nonNegativeNumber(stat?.timestamp) ?? 0
  }
}

/** @internal One sender's own stats report (`sender.getStats()`). */
export function parseVideoSendStats(
  report: RTCStatsReport,
  streamId: string,
  tag: string | null,
  encoding: VideoEncodingStats | null
): VideoSendStats {
  const stat = videoRtp(report, 'outbound-rtp')
  const reason = stat?.qualityLimitationReason
  return {
    streamId,
    tag,
    ...frameFields(stat),
    bytesSent: nonNegativeNumber(stat?.bytesSent) ?? 0,
    qualityLimitationReason:
      typeof reason === 'string' && limitationReasons.has(reason)
        ? (reason as VideoSendStats['qualityLimitationReason'])
        : null,
    encoding: encoding
      ? {
          active: encoding.active,
          maxBitrate: encoding.maxBitrate,
          scaleResolutionDownBy: encoding.scaleResolutionDownBy
        }
      : null
  }
}

/** @internal One receiver's own stats report (`receiver.getStats()`). */
export function parseVideoReceiveStats(
  report: RTCStatsReport,
  streamId: string,
  tag: string | null
): VideoReceiveStats {
  const stat = videoRtp(report, 'inbound-rtp')
  return {
    streamId,
    tag,
    ...frameFields(stat),
    bytesReceived: nonNegativeNumber(stat?.bytesReceived) ?? 0
  }
}

/** @internal One audio sender's own stats report (`sender.getStats()`). */
export function parseAudioSendStats(
  report: RTCStatsReport,
  streamId: string,
  tag: string | null
): AudioSendStats {
  const stat = rtpStat(report, 'outbound-rtp', 'audio')
  return {
    streamId,
    tag,
    timestamp: nonNegativeNumber(stat?.timestamp) ?? 0,
    bytesSent: nonNegativeNumber(stat?.bytesSent) ?? 0,
    packetsSent: nonNegativeNumber(stat?.packetsSent) ?? 0
  }
}

/** @internal One audio receiver's own stats report (`receiver.getStats()`). */
export function parseAudioReceiveStats(
  report: RTCStatsReport,
  streamId: string,
  tag: string | null
): AudioReceiveStats {
  const stat = rtpStat(report, 'inbound-rtp', 'audio')
  const jitter = nonNegativeNumber(stat?.jitter)
  return {
    streamId,
    tag,
    timestamp: nonNegativeNumber(stat?.timestamp) ?? 0,
    bytesReceived: nonNegativeNumber(stat?.bytesReceived) ?? 0,
    packetsReceived: nonNegativeNumber(stat?.packetsReceived) ?? 0,
    // packetsLost is signed in RTCP (duplicates can make it negative); clamp to 0.
    packetsLost: nonNegativeNumber(stat?.packetsLost) ?? 0,
    jitterMs: jitter === null ? null : Math.round(jitter * 1000)
  }
}
