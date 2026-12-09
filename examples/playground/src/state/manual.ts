// Offline mode (no relay): your contact code, applying a friend's code, and the replies to send
// back, one per peer. Room-scoped; everything resets when the room ends.
import { computed, signal } from '@preact/signals'
import { contactRefreshMs, manualAcceptError } from '../lib/manualText'
import { displayName } from './people'
import { addRoomHooks, onRoomStart, peers, session } from './room'

export const contact = signal('')
let contactAt = 0
/** Reply code per peer, in arrival order. */
export const replies = signal<ReadonlyMap<string, string>>(new Map())
export const replyTarget = signal<string | null>(null)
export const manualError = signal('')
export const manualHint = signal('')
/** Collapsed once someone connects; the user can expand it to add another peer. */
export const manualOpen = signal(true)

export const isManual = computed(() => Boolean(session.value?.manual))
export const replyText = computed(() => {
  const id = replyTarget.value
  return (id && replies.value.get(id)) || ''
})

function reset(): void {
  contact.value = ''
  contactAt = 0
  replies.value = new Map()
  replyTarget.value = null
  manualError.value = ''
  manualHint.value = ''
  manualOpen.value = true
}

let contactSeq = 0

export async function refreshContact(announce = false): Promise<string> {
  const mesh = session.peek()
  const manual = mesh?.manual
  if (!manual) return ''
  const seq = ++contactSeq
  const text = await manual.contact()
  if (session.peek() !== mesh) return ''
  // An older request finishing late must not replace a newer code.
  if (seq !== contactSeq) return contact.peek() || text
  contact.value = text
  contactAt = Date.now()
  if (announce) manualHint.value = 'Fresh contact code generated.'
  return text
}

/** Contact code to copy, regenerated first when it is getting old. */
export async function contactForCopy(): Promise<string> {
  if (!contact.peek() || Date.now() - contactAt >= contactRefreshMs) return refreshContact()
  return contact.peek()
}

/** Apply a friend's contact code or reply. Returns true on success. */
export async function applyCode(text: string): Promise<boolean> {
  const mesh = session.peek()
  if (!mesh?.manual) return false
  manualError.value = ''
  try {
    await mesh.manual.accept(text.trim())
    return true
  } catch (error) {
    if (session.peek() === mesh) manualError.value = manualAcceptError(error)
    return false
  }
}

export function peerOption(id: string): string {
  return displayName(id) + (peers.value.includes(id) ? ' · connected' : ' · waiting')
}

onRoomStart((signal) => {
  reset()
  queueMicrotask(() => {
    if (signal.aborted || !session.peek()?.manual) return
    refreshContact().catch((e: unknown) => {
      if (!signal.aborted) manualError.value = e instanceof Error ? e.message : String(e)
    })
  })
  addRoomHooks(
    {
      onManualOutgoing(peerId, text) {
        const map = new Map(replies.peek())
        map.set(peerId, text)
        replies.value = map
        const current = replyTarget.peek()
        // Follow the newest reply unless the user is looking at a peer still waiting for one.
        if (!current || peers.peek().includes(current)) replyTarget.value = peerId
        manualHint.value = 'Reply ready for ' + displayName(peerId) + '. Send it back.'
      },
      onPeerJoin() {
        if (!session.peek()?.manual) return
        manualHint.value = ''
        manualOpen.value = false
      }
    },
    signal
  )
  signal.addEventListener('abort', reset, { once: true })
})
