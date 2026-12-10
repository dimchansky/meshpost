// Video stats: a diagnostics panel for checking per-link video quality by hand. For your camera:
// quality, captured size and flags. For each peer: what you send them (↑: frame, scale, bitrate
// of the link's ceiling, or paused because they don't show you), what you receive (↓), and how
// large you show them. Shown from Room details; independent of the People panel, so hiding
// the tiles (which pauses those links) can be watched here.
import { cameraSnapshot } from '../state/camera'
import { displayName } from '../state/people'
import { peers } from '../state/room'
import { setVideoStatsShown, videoRows, videoStatsShown, viewSizes } from '../state/videoStats'
import { receivedLine, selfLine, sentLine, viewLine } from '../lib/videoStats'
import { Icon } from './icons'

export function VideoStatsPanel() {
  if (!videoStatsShown.value) return null
  const rows = videoRows.value
  const views = viewSizes.value
  return (
    <section class="video-stats glass" aria-label="Video stats" data-testid="video-stats">
      <header class="video-stats-head">
        <strong>Video stats</strong>
        <button
          type="button"
          class="icon-btn"
          aria-label="Hide video stats"
          data-testid="video-stats-close"
          onClick={() => setVideoStatsShown(false)}
        >
          <Icon name="x" size={16} />
        </button>
      </header>
      <p class="video-stats-line" data-testid="video-stats-self">
        {selfLine(cameraSnapshot.value)}
      </p>
      {peers.value.map((id) => {
        const row = rows.get(id)
        return (
          <div class="video-stats-peer" key={id} data-testid="video-stats-peer" data-peer-id={id}>
            <span class="video-stats-name">{displayName(id)}</span>
            {row?.sent.map((s) => (
              <p
                class="video-stats-line"
                key={'s' + s.stats.streamId}
                data-testid="video-stats-sent"
              >
                {sentLine(s.stats, s.bps)}
              </p>
            ))}
            {row?.received.map((r) => (
              <p
                class="video-stats-line"
                key={'r' + r.stats.streamId}
                data-testid="video-stats-received"
              >
                {receivedLine(r.stats, r.bps)}
              </p>
            ))}
            {row && row.sent.length === 0 && row.received.length === 0 && (
              <p class="video-stats-line muted">No video on this link</p>
            )}
            <p class="video-stats-line muted" data-testid="video-stats-view">
              {viewLine(views.has(id) ? views.get(id) : undefined)}
            </p>
          </div>
        )
      })}
    </section>
  )
}
