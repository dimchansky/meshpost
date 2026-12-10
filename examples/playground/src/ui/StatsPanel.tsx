// Connection stats: the diagnostics panel, opened from Room details → Diagnostics. For me: camera
// and microphone. For each peer: the link (route, round trip, join time, data-channel bytes,
// verified ID), audio and video each way (↑ what I send, ↓ what I receive), how large I show
// them, and an RPC ping. Independent of the People column, so hiding the tiles (which pauses
// those links) can be watched here.
import { cameraSnapshot } from '../state/camera'
import { connectMs, displayName, pinging, pingPeer, pingResults } from '../state/people'
import { peers, session } from '../state/room'
import { setStatsShown, statsRows, statsShown, viewSizes } from '../state/stats'
import { voiceSnapshot } from '../state/voice'
import {
  audioReceivedLine,
  audioSentLine,
  connectionLine,
  dataLine,
  micLine,
  pingLine,
  receivedLine,
  selfLine,
  sentLine,
  viewLine
} from '../lib/stats'
import { Icon } from './icons'

function PeerSection({ peerId }: { peerId: string }) {
  const row = statsRows.value.get(peerId)
  const views = viewSizes.value
  const uid = session.value?.peerUserId(peerId) ?? null
  const ping = pingResults.value.get(peerId)
  const busy = pinging.value.has(peerId)
  const name = displayName(peerId)
  const noMedia =
    row !== undefined &&
    row.audio.sent.length +
      row.audio.received.length +
      row.video.sent.length +
      row.video.received.length ===
      0
  return (
    <section class="stats-peer" data-testid="stats-peer" data-peer-id={peerId}>
      <header class="stats-peer-head">
        <span class="stats-name">{name}</span>
        <span class="stats-id" title={uid ? `Verified device ID: ${uid}` : undefined}>
          {uid ? (
            <>
              <Icon name="shieldCheck" size={12} /> {uid.slice(0, 8)}
            </>
          ) : (
            'unverified'
          )}
        </span>
        <button
          type="button"
          class="chip-btn stats-ping"
          data-testid="stats-ping"
          aria-label={`Ping ${name} over RPC`}
          aria-disabled={busy || undefined}
          onClick={() => !busy && void pingPeer(peerId)}
        >
          <Icon name="activity" size={13} /> {busy ? 'Pinging…' : 'Ping'}
        </button>
      </header>
      <p class="stats-line" data-testid="stats-link">
        {connectionLine(row?.link ?? undefined, connectMs.value.get(peerId))}
      </p>
      {row?.link && (
        <p class="stats-line" data-testid="stats-data">
          {dataLine(row.link)}
        </p>
      )}
      {row?.audio.sent.map((s) => (
        <p class="stats-line" key={'as' + s.stats.streamId} data-testid="stats-audio-sent">
          {audioSentLine(s.bps)}
        </p>
      ))}
      {row?.audio.received.map((r) => (
        <p class="stats-line" key={'ar' + r.stats.streamId} data-testid="stats-audio-received">
          {audioReceivedLine(r.bps, r.loss, r.stats.jitterMs)}
        </p>
      ))}
      {row?.video.sent.map((s) => (
        <p class="stats-line" key={'vs' + s.stats.streamId} data-testid="stats-video-sent">
          {sentLine(s.stats, s.bps)}
        </p>
      ))}
      {row?.video.received.map((r) => (
        <p class="stats-line" key={'vr' + r.stats.streamId} data-testid="stats-video-received">
          {receivedLine(r.stats, r.bps)}
        </p>
      ))}
      {noMedia && <p class="stats-line muted">No audio or video on this link</p>}
      <p class="stats-line muted" data-testid="stats-view">
        {viewLine(views.has(peerId) ? views.get(peerId) : undefined)}
      </p>
      {ping && (
        <p class="stats-line" data-testid="stats-ping-result">
          {pingLine(ping)}
        </p>
      )}
    </section>
  )
}

export function StatsPanel() {
  if (!statsShown.value) return null
  return (
    <section class="stats glass" aria-label="Connection stats" data-testid="stats">
      <header class="stats-head">
        <strong>Connection stats</strong>
        <button
          type="button"
          class="icon-btn"
          aria-label="Hide connection stats"
          data-testid="stats-close"
          onClick={() => setStatsShown(false)}
        >
          <Icon name="x" size={16} />
        </button>
      </header>
      <p class="stats-line" data-testid="stats-self">
        {selfLine(cameraSnapshot.value)}
      </p>
      <p class="stats-line" data-testid="stats-mic">
        {micLine(voiceSnapshot.value.micStatus)}
      </p>
      {peers.value.map((id) => (
        <PeerSection key={id} peerId={id} />
      ))}
    </section>
  )
}
