// Offline (text code) store through a fake room: contact code, applying codes with readable
// errors, replies per peer, collapsing after a connection, stale results and reset on leave.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { signal } from '@preact/signals'

type Hooks = Record<string, (...args: never[]) => void>
const fake = vi.hoisted(() => ({
  starters: [] as ((s: AbortSignal) => void)[],
  hooks: [] as Hooks[]
}))
vi.mock('../src/state/room', () => ({
  onRoomStart: (fn: (s: AbortSignal) => void) => fake.starters.push(fn),
  addRoomHooks: (h: Hooks, s: AbortSignal) => {
    fake.hooks.push(h)
    s.addEventListener('abort', () => fake.hooks.splice(fake.hooks.indexOf(h), 1))
  },
  session: signal(null),
  activeConfig: signal(null),
  peers: signal([]),
  presenceByPeer: signal(new Map())
}))
vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
vi.stubGlobal('document', {
  addEventListener() {},
  removeEventListener() {},
  visibilityState: 'visible'
})
vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} })

const room = (await import('../src/state/room')) as unknown as {
  session: { value: unknown }
  peers: { value: string[] }
}
const m = await import('../src/state/manual')

const emit = (name: string, ...args: unknown[]) => {
  for (const h of [...fake.hooks]) (h[name] as ((...a: unknown[]) => void) | undefined)?.(...args)
}
const flush = () => new Promise((r) => setTimeout(r, 0))
let abort: AbortController
let accept: (text: string) => Promise<void>
let contacts = 0

async function start(): Promise<void> {
  abort = new AbortController()
  for (const s of fake.starters) s(abort.signal)
  contacts = 0
  accept = async () => {}
  room.session.value = {
    id: 'me',
    manual: {
      contact: async () => 'contact-' + ++contacts,
      accept: (t: string) => accept(t)
    }
  }
  await flush()
}

beforeEach(async () => {
  abort?.abort()
  room.session.value = null
  room.peers.value = []
  await start()
})

describe('manual store', () => {
  it('prepares a contact code on start and refreshes it on request', async () => {
    expect(m.contact.value).toBe('contact-1')
    await m.refreshContact(true)
    expect(m.contact.value).toBe('contact-2')
    expect(m.manualHint.value).toBe('Fresh contact code generated.')
    expect(await m.contactForCopy()).toBe('contact-2')
  })

  it('applies codes and turns failures into advice', async () => {
    let got = ''
    accept = async (t) => void (got = t)
    expect(await m.applyCode('  {"x":1}\n')).toBe(true)
    expect(got).toBe('{"x":1}')
    accept = async () => {
      throw new Error('Contact expired')
    }
    expect(await m.applyCode('x')).toBe(false)
    expect(m.manualError.value).toMatch(/15 minutes/)
  })

  it('keeps one reply per peer and follows the newest unless a waiting peer is selected', () => {
    emit('onManualOutgoing', 'p1', 'reply-1')
    expect(m.replyTarget.value).toBe('p1')
    expect(m.replyText.value).toBe('reply-1')
    emit('onManualOutgoing', 'p2', 'reply-2')
    expect(m.replyTarget.value).toBe('p1') // p1 still waiting for its reply
    room.peers.value = ['p1']
    emit('onManualOutgoing', 'p2', 'reply-2b')
    expect(m.replyTarget.value).toBe('p2')
    expect([...m.replies.value]).toEqual([
      ['p1', 'reply-1'],
      ['p2', 'reply-2b']
    ])
    expect(m.peerOption('p1')).toMatch(/connected$/)
    expect(m.peerOption('p2')).toMatch(/waiting$/)
  })

  it('collapses once someone connects', () => {
    expect(m.manualOpen.value).toBe(true)
    emit('onPeerJoin', 'p1')
    expect(m.manualOpen.value).toBe(false)
  })

  it('ignores a contact code that resolves after the room ended', async () => {
    let resolve!: (v: string) => void
    ;(room.session.value as { manual: { contact: () => Promise<string> } }).manual.contact = () =>
      new Promise((r) => (resolve = r))
    const pending = m.refreshContact()
    abort.abort()
    room.session.value = null
    resolve('late')
    expect(await pending).toBe('')
    expect(m.contact.value).toBe('')
  })

  it('keeps the newest contact code when refreshes finish out of order', async () => {
    const resolvers: ((v: string) => void)[] = []
    ;(room.session.value as { manual: { contact: () => Promise<string> } }).manual.contact = () =>
      new Promise((r) => resolvers.push(r))
    const older = m.refreshContact()
    const newer = m.refreshContact()
    resolvers[1]!('new-code')
    await newer
    resolvers[0]!('old-code')
    await older
    expect(m.contact.value).toBe('new-code')
  })

  it('resets everything when the room ends', () => {
    emit('onManualOutgoing', 'p1', 'reply-1')
    m.manualError.value = 'x'
    abort.abort()
    expect(m.contact.value).toBe('')
    expect(m.replies.value.size).toBe(0)
    expect(m.replyTarget.value).toBeNull()
    expect(m.manualError.value).toBe('')
    expect(m.manualOpen.value).toBe(true)
  })
})
