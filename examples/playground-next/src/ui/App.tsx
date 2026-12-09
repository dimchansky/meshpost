import { phase } from '../state/room'
import { JoinScreen } from './JoinScreen'
import { RoomScreen } from './RoomScreen'

export function App() {
  return phase.value === 'room' ? <RoomScreen /> : <JoinScreen />
}
