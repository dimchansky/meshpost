// One toast slot above the call dock for short status and error notices (voice, chat, room).
// Cleared whenever a room ends so a notice never replays in the next room.
import { signal } from '@preact/signals'
import { onRoomStart } from './room'

export interface Notice {
  id: number
  text: string
  error: boolean
}

export const notice = signal<Notice | null>(null)

let nextId = 0
export function showNotice(text: string, error = false): void {
  notice.value = { id: ++nextId, text, error }
}

onRoomStart((signal) => {
  notice.value = null
  signal.addEventListener('abort', () => (notice.value = null), { once: true })
})
