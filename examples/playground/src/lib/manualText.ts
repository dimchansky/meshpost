// User-facing text for offline (copy-paste) code exchange. Pure; unit-tested.

/** Turn a ManualSignaling.accept() failure into advice the user can act on. */
export function manualAcceptError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/expired|clock skewed/i.test(raw)) {
    return 'That code expired (encrypted codes stay valid for 15 minutes) or the clocks differ. Ask your friend to press Refresh and send a fresh code.'
  }
  if (/already used/i.test(raw)) {
    return 'That code was already used. Ask your friend to press Refresh (or send their latest reply) and paste the new code.'
  }
  if (/wrong room|wrong password|decrypt/i.test(raw)) {
    return sentence(raw) + ' Check that both sides use the same room and password.'
  }
  if (!raw || /json|unexpected token|syntax|parse|expected/i.test(raw)) {
    return 'Could not read that code. Ask your friend to copy the whole code again and paste it here.'
  }
  return sentence(raw) + ' Ask your friend to press Refresh and try again.'
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : text + '.'
}

/** Contact codes older than this are regenerated before copying (encrypted ones expire at 15). */
export const contactRefreshMs = 10 * 60_000
