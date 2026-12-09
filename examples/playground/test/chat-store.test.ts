// Chat store driven through a fake room: unread badge and tab title, private targets going
// offline and recovering, stored author names, blob URL revocation (eviction, lightbox, leave),
// join-notice name refresh, incoming transfer timeout and error notices.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const room = (await import('../src/state/room')) as unknown as {
  session: { value: unknown }
  activeConfig: { value: unknown }
  peers: { value: string[] }
  presenceByPeer: { value: Map<string, { name: string; tool: string; color: string }> }
}
const chat = await import('../src/state/chat')
const { notice } = await import('../src/state/notices')

const doc = {
  title: 'Meshpost playground',
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {}
}
let revoked: string[] = []
let urlSeq = 0
let abort: AbortController
let sent: { kind: string; text: string; to?: string }[] = []

function emit(name: string, ...args: unknown[]): void {
  for (const h of [...fake.hooks]) (h[name] as ((...a: unknown[]) => void) | undefined)?.(...args)
}

function setPresence(id: string, name: string): void {
  const m = new Map(room.presenceByPeer.value)
  m.set(id, { name, tool: 'brush', color: '#000000' })
  room.presenceByPeer.value = m
  emit('onPresenceChange', id, m.get(id))
}

function start(peerIds: string[] = ['bob']): void {
  abort = new AbortController()
  for (const s of fake.starters) s(abort.signal)
  room.peers.value = peerIds
  room.activeConfig.value = { room: 'r1', turnUrl: '' }
  room.session.value = {
    id: 'me',
    get peers() {
      return room.peers.value
    },
    sendChat: (text: string) => {
      sent.push({ kind: 'chat', text })
      return new Map(room.peers.value.map((p) => [p, 'accepted']))
    },
    sendDirect: (text: string, to: string) => {
      sent.push({ kind: 'direct', text, to })
      return new Map([[to, 'accepted']])
    },
    getStats: async () => null,
    sendFile: async () => new Map(room.peers.value.map((p) => [p, 'sent']))
  }
}

function stop(): void {
  abort.abort()
  room.session.value = null
  room.peers.value = []
  room.presenceByPeer.value = new Map()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  URL.createObjectURL = () => `blob:${++urlSeq}`
  URL.revokeObjectURL = (u: string) => void revoked.push(u)
  revoked = []
  sent = []
  doc.visibilityState = 'visible'
  doc.title = 'Meshpost playground'
  start()
})
afterEach(() => {
  stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const png = new Uint8Array([1, 2, 3])
async function envelope(name: string, type: string) {
  const { encodeFileEnvelope } = await import('../src/lib/payloads')
  return encodeFileEnvelope({ name, type, direct: true }, png)
}

describe('chat store', () => {
  it('counts unread only while closed, and in the tab title only while hidden', async () => {
    await vi.advanceTimersByTimeAsync(0) // title microtask
    expect(doc.title).toBe('r1 · Meshpost playground')
    emit('onChat', 'bob', { text: 'hi' })
    expect(chat.unread.value).toBe(1)
    expect(doc.title).toBe('r1 · Meshpost playground')
    doc.visibilityState = 'hidden'
    emit('onDirect', 'bob', { text: 'psst' })
    expect(chat.unread.value).toBe(2)
    expect(doc.title).toBe('(1) r1 · Meshpost playground')
    chat.setChatOpen(true)
    expect(chat.unread.value).toBe(0)
    emit('onChat', 'bob', { text: 'open now' })
    expect(chat.unread.value).toBe(0)
    stop()
    expect(doc.title).toBe('Meshpost playground')
    expect(chat.chatOpen.value).toBe(false)
    start()
  })

  it('keeps the author name after the peer leaves, live name while present', () => {
    setPresence('bob', 'Bob')
    emit('onChat', 'bob', { text: 'x' })
    const msg = chat.items.value.find((i) => i.kind === 'message')
    expect(msg).toMatchObject({ author: 'Bob', from: 'bob' })
    emit('onChat', 'dan', { text: 'early' })
    setPresence('dan', 'Dan')
    expect(chat.items.value.at(-1)).toMatchObject({ author: 'Dan', from: 'dan' })
  })

  it('private target goes offline on leave, blocks sending, and recovers on rejoin', () => {
    setPresence('bob', 'Bob')
    chat.chooseTarget('bob')
    expect(chat.sendText('hey')).toBe(true)
    expect(sent.at(-1)).toEqual({ kind: 'direct', text: 'hey', to: 'bob' })
    emit('onPeerLeave', 'bob')
    room.peers.value = []
    expect(chat.directTarget.value).toMatchObject({ id: 'bob', offline: true, label: 'Bob' })
    expect(chat.sendText('again')).toBe(false)
    expect(chat.items.value.at(-1)).toMatchObject({ kind: 'system', error: true })
    expect(notice.value?.error).toBe(true) // chat closed → toast too
    room.peers.value = ['bob']
    emit('onPeerJoin', 'bob')
    expect(chat.directTarget.value).toMatchObject({ id: 'bob', offline: false })
    expect(chat.sendText('back')).toBe(true)
  })

  it('posts a join notice and refreshes it when the name arrives', async () => {
    emit('onPeerJoin', 'carol')
    room.peers.value = ['bob', 'carol']
    await vi.advanceTimersByTimeAsync(200)
    const id = chat.items.value.at(-1)!.id
    expect(chat.items.value.at(-1)).toMatchObject({ kind: 'system', text: 'carol joined' })
    const before = chat.items.value
    setPresence('carol', 'Carol')
    expect(chat.items.value.find((i) => i.id === id)).toMatchObject({ text: 'Carol joined' })
    const after = chat.items.value
    setPresence('carol', 'Carol') // tool/colour-only change: no new array
    expect(chat.items.value).toBe(after)
    expect(before).not.toBe(after)
  })

  it('received files are never labelled private and get a blob URL with a safe type', async () => {
    emit('onFile', 'bob', await envelope('a.png', 'image/png'))
    emit('onFile', 'bob', await envelope('x.svg', 'image/svg+xml'))
    const [png1, svg] = chat.items.value.filter((i) => i.kind === 'message') as never as {
      direct: boolean
      file: { type: string; preview: boolean }
    }[]
    expect(png1).toMatchObject({ direct: false, file: { type: 'image/png', preview: true } })
    expect(svg).toMatchObject({ file: { type: 'application/octet-stream', preview: false } })
  })

  it('revokes evicted blob URLs and closes the lightbox showing one', async () => {
    emit('onFile', 'bob', await envelope('a.png', 'image/png'))
    const first = chat.items.value.find((i) => i.kind === 'message')!
    chat.previewId.value = first.id
    for (let i = 0; i < 60; i++) emit('onChat', 'bob', { text: 'm' + i })
    expect(revoked).toContain('blob:' + urlSeq)
    expect(chat.previewId.value).toBeNull()
    expect(chat.items.value).toHaveLength(50)
  })

  it('revokes every blob URL and resets on leave', async () => {
    emit('onFile', 'bob', await envelope('a.png', 'image/png'))
    chat.chooseTarget('bob')
    stop()
    expect(revoked).toHaveLength(1)
    expect(chat.items.value).toEqual([])
    expect(chat.directTarget.value).toBeNull()
    expect(chat.unread.value).toBe(0)
    start()
  })

  it('drops an incoming transfer bar after 10 s without data', () => {
    emit('onFileProgress', 'bob', { receivedBytes: 50, totalBytes: 100 })
    expect([...chat.transfers.value.values()][0]).toMatchObject({ pct: 50 })
    vi.advanceTimersByTime(10_001)
    expect(chat.transfers.value.size).toBe(0)
  })

  it('turns room errors into system lines and ignores unknown codes', () => {
    emit('onError', { code: 'ice-failed', peerId: 'bob', message: '' })
    expect(chat.items.value.at(-1)).toMatchObject({ kind: 'system', error: true })
    const n = chat.items.value.length
    emit('onError', { code: 'whatever', message: '' })
    expect(chat.items.value).toHaveLength(n)
  })

  it('a file send finishing after leave adds nothing to the next room', async () => {
    let finish!: () => void
    ;(room.session.value as { sendFile: unknown }).sendFile = () =>
      new Promise((r) => (finish = () => r(new Map([['bob', 'sent']]))))
    const file = { name: 'f.bin', size: 3, type: '', arrayBuffer: async () => png.buffer } as File
    const p = chat.sendFile(file)
    await vi.advanceTimersByTimeAsync(0)
    stop()
    start()
    finish()
    await p
    expect(chat.items.value.filter((i) => i.kind === 'message')).toHaveLength(0)
  })
})
