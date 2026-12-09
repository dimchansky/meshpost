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
let sent: { kind: string; text: string; to?: string; lc?: number }[] = []
let files: { bytes: Uint8Array; to?: string; signal?: AbortSignal }[] = []
let requests: { have: string[]; to: string }[] = []
let bundles: {
  bundle: { now: number; items: { text: string; id: string; lc: number }[] }
  to: string
  signal: AbortSignal
}[] = []
let failFiles = false
let deletes: { payload: object; to?: string }[] = []
let lcSeq = 0
const { newMessageId } = await import('../src/lib/chatHistory')
const { decodeFileEnvelope, encodeFileEnvelope } = await import('../src/lib/payloads')
const { maxRetainedItems } = await import('../src/lib/chatModel')
const { maxLamportJump } = await import('../src/lib/chatHistory')
const { decodeHistoryBundle, encodeHistoryBundle } = await import('../src/lib/payloads')
/** A wire chat payload; Lamport time defaults to an increasing counter. */
const msg = (text: string, lc = ++lcSeq, id = newMessageId()) => ({ text, id, lc })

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
    sendChat: ({ text }: { text: string }) => {
      sent.push({ kind: 'chat', text })
      return new Map(room.peers.value.map((p) => [p, 'accepted']))
    },
    sendDelete: (payload: object, to?: string) => {
      deletes.push({ payload, ...(to ? { to } : {}) })
      return new Map()
    },
    requestHistory: (request: { have: string[] }, to: string) => {
      requests.push({ ...request, to })
      return new Map([[to, 'accepted']])
    },
    sendHistoryBundle: async (bytes: Uint8Array, to: string, signal: AbortSignal) => {
      bundles.push({ bundle: decodeHistoryBundle(bytes)!, to, signal })
      return new Map([[to, 'sent']])
    },
    sendDirect: ({ text }: { text: string }, to: string) => {
      sent.push({ kind: 'direct', text, to })
      return new Map([[to, 'accepted']])
    },
    getStats: async () => null,
    sendFile: async (bytes: Uint8Array, options: { to?: string; signal?: AbortSignal } = {}) => {
      files.push({ bytes, ...options })
      if (failFiles) throw new Error('link down')
      return new Map(room.peers.value.map((p) => [p, 'sent']))
    }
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
  files = []
  requests = []
  bundles = []
  failFiles = false
  deletes = []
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
async function envelope(name: string, type: string, history = false, lc = ++lcSeq) {
  return encodeFileEnvelope({ name, type, direct: true, id: newMessageId(), lc, history }, png)
}

describe('chat store', () => {
  it('counts unread only while closed, and in the tab title only while hidden', async () => {
    await vi.advanceTimersByTimeAsync(0) // title microtask
    expect(doc.title).toBe('r1 · Meshpost playground')
    emit('onChat', 'bob', msg('hi'))
    expect(chat.unread.value).toBe(1)
    expect(doc.title).toBe('r1 · Meshpost playground')
    doc.visibilityState = 'hidden'
    emit('onDirect', 'bob', msg('psst'))
    expect(chat.unread.value).toBe(2)
    expect(doc.title).toBe('(1) r1 · Meshpost playground')
    chat.setChatOpen(true)
    expect(chat.unread.value).toBe(0)
    emit('onChat', 'bob', msg('open now'))
    expect(chat.unread.value).toBe(0)
    stop()
    expect(doc.title).toBe('Meshpost playground')
    expect(chat.chatOpen.value).toBe(false)
    start()
  })

  it('keeps the author name after the peer leaves, live name while present', () => {
    setPresence('bob', 'Bob')
    emit('onChat', 'bob', msg('x'))
    const first = chat.items.value.find((i) => i.kind === 'message')
    expect(first).toMatchObject({ author: 'Bob', from: 'bob' })
    emit('onChat', 'dan', msg('early'))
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
    for (let i = 0; i < maxRetainedItems + 10; i++) emit('onChat', 'bob', msg('m' + i))
    expect(revoked).toContain('blob:' + urlSeq)
    expect(chat.previewId.value).toBeNull()
    expect(chat.items.value).toHaveLength(maxRetainedItems)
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

  describe('history for newcomers', () => {
    const texts = () =>
      chat.items.value.flatMap((i) => (i.kind === 'message' ? [i.text ?? i.file?.name] : []))
    const bundleOf = (items: ReturnType<typeof msg>[], now = 0) =>
      encodeHistoryBundle({ now, items, deleted: [], upTo: 0 })
    const ask = async (from: string, have: string[] = []) => {
      emit('onHistoryRequest', from, { have })
      await vi.advanceTimersByTimeAsync(0)
    }

    it('asks a joining peer for history, listing what I already have from them', () => {
      const m = msg('x')
      emit('onChat', 'bob', m)
      emit('onPeerJoin', 'bob')
      expect(requests).toEqual([{ have: [m.id], to: 'bob' }])
    })

    it('answers with only my own room-wide messages: text in one bundle, then files', async () => {
      setPresence('bob', 'Bob')
      chat.sendText('one')
      chat.chooseTarget('bob')
      chat.sendText('secret') // private: never replayed
      chat.chooseTarget(null)
      emit('onChat', 'bob', msg('from bob')) // someone else's: never forwarded
      await chat.sendFile(new File([png], 'pic.png', { type: 'image/png' }))
      chat.sendText('two')
      files = []
      await ask('carol')
      expect(bundles).toHaveLength(1)
      const { bundle, to } = bundles[0]!
      expect(to).toBe('carol')
      expect(bundle.items.map((i) => i.text)).toEqual(['one', 'two'])
      expect(bundle.now).toBe(bundle.items[1]!.lc) // my clock, for the newcomer to catch up
      expect(files).toHaveLength(1)
      expect(files[0]!.to).toBe('carol')
      const file = decodeFileEnvelope(files[0]!.bytes)!
      expect([file.name, file.history, file.direct]).toEqual(['pic.png', true, false])
      expect(bundle.items[0]!.lc < file.lc && file.lc < bundle.items[1]!.lc).toBe(true)

      // After a blip the peer lists what it has: only the rest is sent.
      bundles = []
      files = []
      await ask('carol', [bundle.items[0]!.id, file.id])
      expect(bundles[0]!.bundle.items.map((i) => i.text)).toEqual(['two'])
      expect(files).toHaveLength(0)
      bundles = []
      await ask('carol', [bundle.items[0]!.id, bundle.items[1]!.id, file.id])
      expect(bundles).toHaveLength(0) // nothing missing: nothing sent
    })

    it('stops a replay when the peer leaves, and drops failed uploads from the outbox', async () => {
      await chat.sendFile(new File([png], 'a.png', { type: 'image/png' }))
      emit('onHistoryRequest', 'carol', { have: [] })
      const signal = bundles[0]!.signal
      emit('onPeerLeave', 'carol')
      expect(signal.aborted).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(files.filter((f) => f.to === 'carol')).toHaveLength(0)

      failFiles = true
      await chat.sendFile(new File([png], 'lost.png', { type: 'image/png' }))
      failFiles = false
      files = []
      await ask('dan')
      expect(files.map((f) => decodeFileEnvelope(f.bytes)!.name)).toEqual(['a.png'])
    })

    it('stamps my messages after everything I have seen (Lamport)', () => {
      emit('onChat', 'bob', msg('late clock', 41))
      chat.sendText('reply')
      const mine = chat.items.value.at(-1)
      expect(mine?.kind === 'message' && mine.stamp?.lc).toBe(42)
    })

    it('drops a message whose clock jumps implausibly far ahead', () => {
      emit('onChat', 'bob', msg('pin everyone', Number.MAX_SAFE_INTEGER))
      emit('onChat', 'bob', msg('fine', maxLamportJump))
      expect(texts()).toEqual(['fine'])
    })

    it('places requested history in causal order, without duplicates or unread', async () => {
      setPresence('bob', 'Bob')
      chat.sendText('mine, concurrent') // lc 1
      emit('onPeerJoin', 'bob')
      const live = msg('live', 100)
      emit('onChat', 'bob', live)
      // `live` is already here: its replayed copy is dropped
      emit('onHistoryBundle', 'bob', bundleOf([msg('older', 3), msg('newer', 7), live], 100))
      emit('onFile', 'bob', await envelope('mid.png', 'image/png', true, 5))
      expect(texts()).toEqual(['mine, concurrent', 'older', 'mid.png', 'newer', 'live'])
      expect(chat.unread.value).toBe(1) // only the live one
      // my next message sorts after everything seen
      chat.sendText('next')
      const mine = chat.items.value.at(-1)
      expect(mine?.kind === 'message' && mine.stamp!.lc).toBe(101)
    })

    it('ignores history nobody asked for, and treats unasked "history" files as live', async () => {
      emit('onHistoryBundle', 'bob', bundleOf([msg('forged', 1)])) // no request
      expect(texts()).toEqual([])
      emit('onPeerJoin', 'bob')
      emit('onHistoryBundle', 'bob', bundleOf([msg('real', 1)]))
      emit('onHistoryBundle', 'bob', bundleOf([msg('second bundle', 1)]))
      expect(texts()).toEqual(['real'])
      vi.advanceTimersByTime(121_000) // the window closes
      emit('onChat', 'bob', msg('q?', 10))
      emit('onFile', 'bob', await envelope('backdated.png', 'image/png', true, 2))
      expect(texts()).toEqual(['real', 'q?', 'backdated.png']) // appended, not inserted
      expect(chat.unread.value).toBe(2)
    })

    it('forgets the outbox when the room ends', async () => {
      chat.sendText('before')
      stop()
      start(['bob'])
      await ask('bob')
      expect(bundles).toEqual([])
    })
  })

  describe('deleting messages', () => {
    const texts = () =>
      chat.items.value.flatMap((i) => (i.kind === 'message' ? [i.text ?? i.file?.name] : []))
    const mineId = (text: string) =>
      chat.items.value.find((i) => i.kind === 'message' && i.mine && i.text === text)!.id

    it('deletes a room-wide message for everyone and from the history for newcomers', async () => {
      chat.sendText('keep')
      chat.sendText('oops')
      const oops = chat.items.value.find((i) => i.kind === 'message' && i.text === 'oops')
      const wireId = oops?.kind === 'message' ? oops.stamp!.id : ''
      chat.deleteMessage(mineId('oops'))
      expect(texts()).toEqual(['keep'])
      expect(deletes).toEqual([{ payload: { ids: [wireId] } }])
      bundles = []
      emit('onHistoryRequest', 'carol', { have: [] })
      await vi.advanceTimersByTimeAsync(0)
      expect(bundles[0]!.bundle.items.map((i) => i.text)).toEqual(['keep'])
    })

    it('deletes a private message only for its recipient', () => {
      setPresence('bob', 'Bob')
      chat.chooseTarget('bob')
      chat.sendText('psst')
      chat.deleteMessage(mineId('psst'))
      expect(deletes).toHaveLength(1)
      expect(deletes[0]!.to).toBe('bob')
    })

    it("removes a peer's message when its author deletes it, never anyone else's", () => {
      const a = msg('from bob')
      emit('onChat', 'bob', a)
      emit('onChat', 'dan', msg('from dan'))
      chat.sendText('mine')
      // Dan cannot delete Bob's message (the channel says who sent the delete)
      emit('onDelete', 'dan', { ids: [a.id] })
      expect(texts()).toEqual(['from bob', 'from dan', 'mine'])
      emit('onDelete', 'bob', { ids: [a.id] })
      expect(texts()).toEqual(['from dan', 'mine'])
      expect(chat.unread.value).toBe(1) // the deleted unread message no longer counts
      // a late copy (e.g. replayed history) stays deleted
      emit('onPeerJoin', 'bob')
      emit(
        'onHistoryBundle',
        'bob',
        encodeHistoryBundle({ now: a.lc, items: [a], deleted: [], upTo: 0 })
      )
      expect(texts()).toEqual(['from dan', 'mine'])
    })

    it('delete-all removes every message of mine for everyone, and of a peer up to its time', () => {
      chat.sendText('one')
      chat.chooseTarget('bob')
      chat.sendText('private')
      chat.chooseTarget(null)
      emit('onChat', 'bob', msg('bob old', 5))
      expect(chat.myMessageCount.value).toBe(2)
      chat.deleteAllMine()
      expect(texts()).toEqual(['bob old'])
      expect(deletes.at(-1)).toEqual({ payload: { upTo: expect.any(Number) } })
      emit('onDelete', 'bob', { upTo: 5 })
      emit('onChat', 'bob', msg('bob older, late', 4)) // sent before the delete-all
      emit('onChat', 'bob', msg('bob new', 6))
      expect(texts()).toEqual(['bob new'])
    })

    it("a peer's delete-all does not mute it after it reloads (its clock starts over)", () => {
      emit('onChat', 'bob', msg('before', 5))
      emit('onDelete', 'bob', { upTo: 7 })
      emit('onPeerLeave', 'bob')
      emit('onPeerJoin', 'bob')
      emit('onChat', 'bob', msg('after reload', 1))
      expect(texts()).toEqual(['after reload'])
    })

    it('a file still uploading when I delete all my messages never shows up', async () => {
      let finish!: () => void
      ;(room.session.value as { sendFile: unknown }).sendFile = () =>
        new Promise((r) => (finish = () => r(new Map([['bob', 'sent']]))))
      const p = chat.sendFile(new File([png], 'late.png', { type: 'image/png' }))
      await vi.advanceTimersByTimeAsync(0)
      chat.deleteAllMine()
      finish()
      await p
      expect(texts()).toEqual([])
      expect(chat.myMessageCount.value).toBe(0)
      bundles = []
      emit('onHistoryRequest', 'carol', { have: [] })
      await vi.advanceTimersByTimeAsync(0)
      expect(bundles).toEqual([]) // nothing left to hand a newcomer
    })

    it('a deleted message also leaves the unread count in the tab title', () => {
      const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      try {
        const a = msg('hi')
        emit('onChat', 'bob', a)
        expect(document.title).toMatch(/^\(1\) /)
        emit('onDelete', 'bob', { ids: [a.id] })
        expect(document.title).not.toMatch(/^\(\d+\) /)
      } finally {
        hidden.mockRestore()
      }
    })

    it('tells a peer returning after a blip which of the messages it has I deleted', async () => {
      chat.sendText('a')
      chat.sendText('b')
      const ids = chat.items.value.flatMap((i) => (i.kind === 'message' ? [i.stamp!.id] : []))
      chat.deleteMessage(chat.items.value[0]!.id)
      bundles = []
      emit('onHistoryRequest', 'bob', { have: ids })
      await vi.advanceTimersByTimeAsync(0)
      expect(bundles[0]!.bundle).toMatchObject({ items: [], deleted: [ids[0]], upTo: 0 })
    })
  })
})
