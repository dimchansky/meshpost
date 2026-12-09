import { zoomPercent } from '../state/canvas'
import { Icon } from './icons'

export interface ZoomActions {
  zoomIn(): void
  zoomOut(): void
  resetZoom(): void
  fit(): void
}

export function ZoomPill({ actions }: { actions: ZoomActions }) {
  return (
    <div class="zoom-pill glass" role="group" aria-label="Zoom" data-testid="zoom">
      <button
        type="button"
        class="tb-btn"
        aria-label="Zoom out"
        title="Zoom out (−)"
        data-testid="zoom-out"
        onClick={actions.zoomOut}
      >
        <Icon name="minus" />
      </button>
      <button
        type="button"
        class="zoom-value"
        aria-label={`Zoom ${zoomPercent.value}%. Reset to 100%`}
        title="Reset to 100% (0)"
        data-testid="zoom-reset"
        onClick={actions.resetZoom}
      >
        {zoomPercent.value}%
      </button>
      <button
        type="button"
        class="tb-btn"
        aria-label="Zoom in"
        title="Zoom in (+)"
        data-testid="zoom-in"
        onClick={actions.zoomIn}
      >
        <Icon name="plus" />
      </button>
      <button
        type="button"
        class="tb-btn"
        aria-label="Fit drawing"
        title="Fit drawing (⇧1)"
        data-testid="zoom-fit"
        onClick={actions.fit}
      >
        <Icon name="fit" />
      </button>
    </div>
  )
}
