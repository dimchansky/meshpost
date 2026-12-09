// Stage-2 join screen: name, room, password. The full form (advanced settings, invites,
// offline mode, identity) arrives with the call controls stage.
import { useSignal } from '@preact/signals'
import { sanitizeName } from '../lib/format'
import {
  generatePassword,
  loadSavedName,
  normalizeRoomConfig,
  randomRoomSuffix,
  saveName,
  validateRoomName
} from '../lib/session'
import { joinError, joinRoomSession } from '../state/room'

export function JoinScreen() {
  const name = useSignal(loadSavedName())
  const room = useSignal('room-' + randomRoomSuffix())
  const password = useSignal(generatePassword())

  function onSubmit(event: Event) {
    event.preventDefault()
    joinError.value = ''
    try {
      validateRoomName(room.value)
      if (password.value !== '' && password.value.trim() === '') {
        throw new Error('Password cannot be only spaces. Clear it or type a real password.')
      }
      const config = normalizeRoomConfig({
        room: room.value,
        pass: password.value,
        // Private topic is the default for protected rooms (advanced toggle arrives in stage 4).
        privateTopic: password.value !== ''
      })
      if (!config) throw new Error('Invalid room configuration (check field lengths)')
      const displayName = sanitizeName(name.value)
      saveName(displayName)
      joinRoomSession({ config, name: displayName })
    } catch (error) {
      joinError.value = error instanceof Error ? error.message : String(error)
    }
  }

  return (
    <main class="join">
      <form class="join-card" onSubmit={onSubmit} data-testid="join-form">
        <h1 class="join-title">Meshpost</h1>
        <p class="join-lead">Talk, draw and share files directly between browsers.</p>
        <label class="field">
          <span>Your name</span>
          <input
            data-testid="join-name"
            value={name.value}
            maxLength={24}
            placeholder="e.g. Alice"
            onInput={(e) => (name.value = e.currentTarget.value)}
          />
        </label>
        <label class="field">
          <span>Room</span>
          <input
            data-testid="join-room"
            value={room.value}
            required
            maxLength={64}
            pattern="[A-Za-z0-9_\-]{1,64}"
            onInput={(e) => (room.value = e.currentTarget.value)}
          />
        </label>
        <label class="field">
          <span>Password</span>
          <input
            data-testid="join-password"
            type="password"
            value={password.value}
            maxLength={64}
            placeholder="No password"
            onInput={(e) => (password.value = e.currentTarget.value)}
          />
        </label>
        {joinError.value && (
          <p class="join-error" role="alert" data-testid="join-error">
            {joinError.value}
          </p>
        )}
        <button class="btn-primary" type="submit" data-testid="join-submit">
          Join room
        </button>
      </form>
    </main>
  )
}
