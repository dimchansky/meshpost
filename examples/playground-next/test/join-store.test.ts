// Join flow driven through a fake room with mocked TURN and identity: success and URL clean-up,
// TURN failure, cancel while fetching, fail-closed, remembered TURN, auto-rejoin and invites.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({
  joins: [] as unknown[],
  listeners: new Map<string, (e: { persisted: boolean }) => void>(),
  turn: null as null | ((url: string, o: { signal: AbortSignal }) => Promise<RTCIceServer[]>)
}))

vi.mock('@dimchansky/meshpost/turn', () => ({
  fetchTurnCredentials: (url: string, o: { signal: AbortSignal }) => fake.turn!(url, o)
}))
vi.mock('@dimchansky/meshpost/identity', () => ({
  createIdentityStore: () => ({
    load: async () => ({ userId: 'user-1' }),
    rotate: async () => ({ userId: 'user-2' })
  })
}))
vi.mock('../src/state/room', async () => {
  const { signal: s } = await import('@preact/signals')
  const phase = s('setup')
  const session = s<unknown>(null)
  const activeConfig = s<unknown>(null)
  return {
    phase,
    session,
    activeConfig,
    joinError: s(''),
    joinRoomSession: (p: { config: unknown }) => {
      fake.joins.push(p)
      session.value = { id: 'me' }
      activeConfig.value = p.config
      phase.value = 'room'
    },
    leaveRoomSession: ({ keepSession = false } = {}) => {
      if (!keepSession) sessionStorage.removeItem('meshpost-session')
      session.value = null
      activeConfig.value = null
      phase.value = 'setup'
    }
  }
})

const store = new Map<string, string>()
const storage = () => ({
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k)
})
const loc = { hash: '', pathname: '/next', search: '', href: 'https://app.example/next' }
let replaced: string[] = []
vi.stubGlobal('localStorage', storage())
vi.stubGlobal('sessionStorage', storage())
vi.stubGlobal('location', loc)
vi.stubGlobal('history', {
  replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url)
})
vi.stubGlobal('addEventListener', (type: string, fn: (e: { persisted: boolean }) => void) =>
  fake.listeners.set(type, fn)
)
vi.stubGlobal('matchMedia', () => ({ matches: false }))

const room = (await import('../src/state/room')) as unknown as {
  phase: { value: string }
  joinError: { value: string }
  session: { value: unknown }
}
const join = await import('../src/state/join')
const { encodeInvite, saveSession } = await import('../src/lib/session')

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  fake.joins = []
  fake.turn = async () => [{ urls: 'turn:t.example' }]
  replaced = []
  store.clear()
  loc.hash = ''
  room.joinError.value = ''
  join.form.value = { ...join.form.value, room: 'r1', pass: 'pw', turnUrl: '', turnKey: '' }
  join.blocked.value = null
  join.invite.value = null
})
afterEach(() => join.leave())

describe('submitJoin', () => {
  it('joins with identity, saves the name and cleans the URL', async () => {
    join.updateForm({ name: '  Ann  ' })
    await join.submitJoin()
    expect(room.phase.value).toBe('room')
    expect(fake.joins).toEqual([
      expect.objectContaining({
        name: 'Ann',
        identity: { userId: 'user-1' },
        turnConfig: undefined,
        config: expect.objectContaining({ room: 'r1', pass: 'pw', privateTopic: true })
      })
    ])
    expect(store.get('meshpost-name')).toBe('Ann')
    expect(replaced).toEqual(['/next'])
    expect(join.inviteLink.value).toMatch(/^https:\/\/app\.example\/next#c=/)
  })

  it('reports validation errors without joining', async () => {
    join.updateForm({ room: 'bad room' })
    await join.submitJoin()
    expect(room.joinError.value).toMatch(/Room name/)
    expect(fake.joins).toEqual([])
    expect(room.phase.value).toBe('setup')
  })

  it('fails closed when blocked', async () => {
    join.blocked.value = 'needs HTTPS'
    await join.submitJoin()
    expect(room.joinError.value).toBe('needs HTTPS')
    expect(fake.joins).toEqual([])
  })

  it('passes TURN servers through and remembers them when asked', async () => {
    join.updateForm({ turnUrl: 'https://t.example', turnKey: 'k', rememberTurn: true })
    await join.submitJoin()
    expect(fake.joins[0]).toMatchObject({ turnConfig: [{ urls: 'turn:t.example' }] })
    expect(JSON.parse(store.get('meshpost-turn') ?? 'null')).toEqual({
      url: 'https://t.example',
      key: 'k'
    })
  })

  it('shows a TURN failure and stays on the form', async () => {
    fake.turn = async () => {
      throw new Error('HTTP 403')
    }
    join.updateForm({ turnUrl: 'https://t.example' })
    await join.submitJoin()
    expect(room.joinError.value).toBe('Could not get TURN credentials: HTTP 403')
    expect(room.phase.value).toBe('setup')
    expect(fake.joins).toEqual([])
  })

  it('cancels while fetching TURN credentials without joining or erroring', async () => {
    fake.turn = (_u, o) =>
      new Promise((_r, reject) =>
        o.signal.addEventListener('abort', () => reject(new Error('aborted')))
      )
    join.updateForm({ turnUrl: 'https://t.example' })
    const pending = join.submitJoin()
    expect(room.phase.value).toBe('joining')
    await join.submitJoin() // a second submit while joining is ignored
    join.cancelJoin()
    await pending
    expect(room.phase.value).toBe('setup')
    expect(room.joinError.value).toBe('')
    expect(fake.joins).toEqual([])
  })

  it('unticking remember forgets saved TURN settings', () => {
    store.set('meshpost-turn', JSON.stringify({ url: 'https://t', key: '' }))
    join.setRememberTurn(false)
    expect(store.has('meshpost-turn')).toBe(false)
  })

  it('switching to offline mode keeps the password; back online makes one if empty', () => {
    join.setManual(true)
    expect(join.form.value).toMatchObject({ manual: true, pass: 'pw' })
    join.updateForm({ pass: '' })
    join.setManual(false)
    expect(join.form.value.manual).toBe(false)
    expect(join.form.value.pass).toHaveLength(22)
  })
})

describe('join races and URL', () => {
  it('a cancelled join finishing late does not disturb a newer join', async () => {
    let release!: () => void
    fake.turn = (_u, o) =>
      new Promise((resolve, reject) => {
        o.signal.addEventListener('abort', () => reject(new Error('aborted')))
        release = () => resolve([{ urls: 'turn:x' }])
      })
    join.updateForm({ turnUrl: 'https://t.example' })
    const first = join.submitJoin()
    join.cancelJoin()
    expect(join.returnFocus.value).toBe(true)
    const second = join.submitJoin()
    expect(room.phase.value).toBe('joining')
    await first
    expect(room.phase.value).toBe('joining') // the first join's clean-up left it alone
    await join.submitJoin() // still ignored while the second is in flight
    release()
    await second
    expect(room.phase.value).toBe('room')
    expect(fake.joins).toHaveLength(1)
  })

  it('keeps the invite in the URL when the join fails', async () => {
    fake.turn = async () => {
      throw new Error('down')
    }
    join.updateForm({ turnUrl: 'https://t.example' })
    await join.submitJoin()
    expect(replaced).toEqual([])
  })

  it('does not remember TURN settings for a join that failed', async () => {
    fake.turn = async () => {
      throw new Error('down')
    }
    join.updateForm({ turnUrl: 'https://t.example', rememberTurn: true })
    await join.submitJoin()
    expect(store.has('meshpost-turn')).toBe(false)
  })
})

describe('identity', () => {
  it('resets the device identity', async () => {
    await join.resetIdentity()
    expect(join.identityId.value).toBe('user-2')
  })
})

describe('initJoin', () => {
  it('auto-rejoins the tab session', async () => {
    saveSession({ room: 'saved-room', pass: 'secret' })
    join.initJoin()
    await flush()
    expect(fake.joins).toEqual([
      expect.objectContaining({
        config: expect.objectContaining({ room: 'saved-room', pass: 'secret' })
      })
    ])
  })

  it('drops a saved session whose automatic rejoin fails', async () => {
    saveSession({ room: 'saved-room', pass: '', turnUrl: 'https://t.example', turnKey: 'k' })
    fake.turn = async () => {
      throw new Error('HTTP 401')
    }
    join.initJoin()
    await flush()
    expect(room.joinError.value).toMatch(/HTTP 401/)
    expect(sessionStorage.getItem('meshpost-session')).toBeNull()
  })

  it('leaves on a bfcache pagehide and rejoins the same room on pageshow', async () => {
    join.initJoin()
    await join.submitJoin()
    expect(fake.joins).toHaveLength(1)
    saveSession({ room: 'r1', pass: 'pw', privateTopic: true }) // what the real room records
    fake.listeners.get('pagehide')!({ persisted: true })
    expect(room.session.value).toBeNull()
    expect(sessionStorage.getItem('meshpost-session')).not.toBeNull()
    fake.listeners.get('pageshow')!({ persisted: true })
    await flush()
    expect(fake.joins).toHaveLength(2)
    expect(fake.joins[1]).toMatchObject({ config: { room: 'r1', pass: 'pw' } })
  })

  it('a bfcache pagehide cancels a join in flight', async () => {
    join.initJoin()
    fake.turn = (_u, o) =>
      new Promise((_r, reject) => o.signal.addEventListener('abort', () => reject(new Error('x'))))
    join.updateForm({ turnUrl: 'https://t.example' })
    const pending = join.submitJoin()
    fake.listeners.get('pagehide')!({ persisted: true })
    await pending
    expect(room.phase.value).toBe('setup')
    expect(fake.joins).toEqual([])
  })

  it('shows an invite and lets the guest join it', async () => {
    loc.hash = '#' + encodeInvite({ room: 'party', pass: 'pw', privateTopic: false })
    join.initJoin()
    await flush()
    expect(fake.joins).toEqual([])
    expect(join.invite.value).toMatchObject({ room: 'party' })
    expect(join.form.value).toMatchObject({ room: 'party', pass: 'pw', privateTopic: false })
    await join.submitJoin()
    expect(join.invite.value).toBeNull()
    expect(replaced).toEqual(['/next'])
  })

  it('prefers an invite over the saved session and flags corrupted invites', async () => {
    saveSession({ room: 'saved-room', pass: '' })
    loc.hash = '#c=%%%'
    join.initJoin()
    await flush()
    expect(fake.joins).toEqual([])
    expect(room.joinError.value).toMatch(/Invalid or corrupted invite/)
  })
})
