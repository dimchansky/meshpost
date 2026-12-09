import { CallDock } from './CallDock'
import { CanvasStage } from './CanvasStage'
import { ChatSheet } from './ChatSheet'
import { People } from './People'
import { activeConfig, session, statusText, statusTone, transportSummary } from '../state/room'

function RoomChip() {
  const config = activeConfig.value
  const transport = transportSummary.value
  return (
    <header class="room-chip glass" data-testid="room-chip">
      <span class={'dot ' + statusTone.value} aria-hidden="true" />
      <div class="room-chip-text">
        <strong data-testid="room-name">{config?.room}</strong>
        <span role="status" data-testid="room-status">
          {statusText.value}
        </span>
      </div>
      {config?.pass && (
        <span class="badge" data-testid="room-lock">
          {session.value?.privateTopic ? 'E2E · Private' : 'E2E encrypted'}
        </span>
      )}
      {transport && (
        <span
          class={'badge' + (transport.degraded ? ' degraded' : '')}
          title={transport.title}
          data-testid="room-transport"
        >
          {transport.text}
        </span>
      )}
    </header>
  )
}

export function RoomScreen() {
  return (
    <div class="room" data-testid="room">
      <CanvasStage topLeft={<RoomChip />} />
      <People />
      <ChatSheet />
      <CallDock />
    </div>
  )
}
