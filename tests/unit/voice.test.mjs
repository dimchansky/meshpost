import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createLocalMic, defaultAudioConstraints } from '../../dist/voice-mic.js'
import { createRemoteAudio } from '../../dist/voice-remote.js'
import { createMockMesh } from './helpers/mock-room.mjs'
import { FakeMediaStream, makeFakeTrack as makeLocalTrack } from './helpers/fake-webrtc.mjs'

function makeFakeTrack(id, deviceId = id) {
  const listeners = new Map()
  return {
    id,
    kind: 'audio',
    enabled: true,
    stopped: false,
    getSettings: () => ({ deviceId }),
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    stop() {
      this.stopped = true
    },
    _emitEnded() {
      for (const fn of [...(listeners.get('ended') ?? [])]) fn()
    }
  }
}

function makeFakeStream(id, track) {
  const tracks = [track]
  return {
    id,
    getTracks: () => [...tracks],
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    addTrack: (t) => tracks.push(t),
    removeTrack: (t) => {
      const i = tracks.indexOf(t)
      if (i >= 0) tracks.splice(i, 1)
    }
  }
}

function makeRoomWithMedia() {
  const mesh = createMockMesh()
  const peer = mesh.makePeer('11111111-0000-4000-8000-000000000001')
  const added = []
  const removed = []
  const replaced = []
  peer.room.addStream = (stream, opts) => added.push([stream, opts])
  peer.room.removeStream = (stream, opts) => removed.push([stream, opts])
  peer.room.replaceStreamTrack = async (stream, oldTrack, newTrack) => {
    replaced.push([stream, oldTrack, newTrack])
    stream.removeTrack(oldTrack)
    stream.addTrack(newTrack)
  }
  return { room: peer.room, added, removed, replaced }
}

describe('LocalMic: fallback, coalescing, iOS audioSession, and switchDevice races', () => {
  it('silently falls back to default mic on initial not-found and restores iOS audioSession across exits', async () => {
    const { room, added, removed } = makeRoomWithMedia()
    const audioSession = { type: 'playback' }
    const calls = []
    const statuses = []
    const tDefault = makeFakeTrack('t-default', 'hw-default')

    const mic = createLocalMic({
      room,
      baseConstraints: defaultAudioConstraints,
      initialDeviceId: 'unplugged-usb',
      initialDeviceExact: true,
      fallbackToDefaultOnNotFound: true,
      targetPeer: undefined,
      streamTag: 'voice',
      audio: {
        async getUserMedia(constraints) {
          calls.push(constraints)
          if (calls.length === 1) {
            const err = new Error('Missing device')
            err.name = 'NotFoundError'
            throw err
          }
          return makeFakeStream('s-default', tDefault)
        },
        getAudioSession: () => audioSession
      },
      onLocalStream() {},
      onChange() {
        statuses.push(mic.status)
      }
    })

    // Coalesce two concurrent toggleMic() calls
    const [s1, s2] = await Promise.all([mic.toggleMic(), mic.toggleMic()])
    assert.equal(s1, 'live')
    assert.equal(s2, 'live')
    assert.equal(calls.length, 2) // 1st failed with NotFoundError, 2nd fallback to default
    assert.equal(statuses.includes('error'), false) // zero 'error' flash!
    assert.equal(mic.deviceId, 'hw-default')
    assert.equal(audioSession.type, 'play-and-record')
    assert.equal(added.length, 1)

    // Track ended restores audioSession and removes stream
    tDefault._emitEnded()
    assert.equal(mic.status, 'off')
    assert.equal(audioSession.type, 'playback')
    assert.equal(removed.length, 1)
    assert.equal(tDefault.stopped, true)
    mic.close(false)
  })

  it('cancels in-flight getUserMedia on stopMic() and stops leaked hardware track immediately', async () => {
    const { room } = makeRoomWithMedia()
    const audioSession = { type: 'playback' }
    let resolveGum
    const lateTrack = makeFakeTrack('t-late', 'hw-late')

    const mic = createLocalMic({
      room,
      baseConstraints: defaultAudioConstraints,
      initialDeviceId: null,
      initialDeviceExact: false,
      fallbackToDefaultOnNotFound: false,
      targetPeer: undefined,
      streamTag: 'voice',
      audio: {
        getUserMedia: () => new Promise((r) => (resolveGum = r)),
        getAudioSession: () => audioSession
      },
      onLocalStream() {},
      onChange() {}
    })

    const pending = mic.startMic()
    assert.equal(mic.status, 'requesting')
    assert.equal(audioSession.type, 'play-and-record')

    mic.stopMic()
    assert.equal(mic.status, 'off')
    assert.equal(audioSession.type, 'playback')

    resolveGum(makeFakeStream('s-late', lateTrack))
    assert.equal(await pending, 'off')
    assert.equal(lateTrack.stopped, true)
    mic.close(false)
  })

  it('handles racing switchDevice calls, preserves soft-mute, and resets pre-join error', async () => {
    const { room, replaced } = makeRoomWithMedia()
    const t0 = makeFakeTrack('t0', 'mic-0')
    const tSlow = makeFakeTrack('t-slow', 'mic-slow')
    const tFast = makeFakeTrack('t-fast', 'mic-fast')
    let resolveSlow
    const analyserRebinds = []

    const mic = createLocalMic({
      room,
      baseConstraints: defaultAudioConstraints,
      initialDeviceId: null,
      initialDeviceExact: false,
      fallbackToDefaultOnNotFound: true,
      targetPeer: undefined,
      streamTag: 'voice',
      audio: {
        async getUserMedia(c) {
          const id = c.audio?.deviceId?.exact
          if (id === 'broken-live') {
            const err = new Error('Missing')
            err.name = 'NotFoundError'
            throw err
          }
          if (id === 'mic-slow') {
            return await new Promise(
              (r) => (resolveSlow = () => r(makeFakeStream('s-slow', tSlow)))
            )
          }
          if (id === 'mic-fast') return makeFakeStream('s-fast', tFast)
          return makeFakeStream('s-0', t0)
        },
        getAudioSession: () => null
      },
      onLocalStream(_stream, opts) {
        analyserRebinds.push(opts)
      },
      onChange() {}
    })

    assert.equal(await mic.startMic(), 'live')
    // Soft-mute must NOT trigger analyser rebind
    mic.setMuted(true)
    assert.equal(mic.status, 'muted')
    assert.equal(analyserRebinds.at(-1).rebindAnalyser, undefined)

    // Live switchDevice to broken device must NOT auto-fallback -> reports not-found while staying muted
    assert.equal(await mic.switchDevice('broken-live'), 'muted')
    assert.equal(mic.error?.code, 'not-found')

    // Race: switchDevice('mic-slow') starts, then switchDevice('mic-fast') supersedes it
    const pSlow = mic.switchDevice('mic-slow')
    const pFast = mic.switchDevice('mic-fast')
    assert.equal(await pFast, 'muted')
    assert.equal(mic.deviceId, 'mic-fast')
    assert.equal(tFast.enabled, false) // soft-mute preserved across hot-swap!
    assert.equal(t0.stopped, true)
    assert.equal(replaced.length, 1)

    resolveSlow()
    await pSlow
    await new Promise((r) => setImmediate(r)) // drain the microtasks of the abandoned getUserMedia()
    assert.equal(tSlow.stopped, true) // stale track stopped as soon as it arrives
    assert.equal(mic.deviceId, 'mic-fast')
    mic.close(false)
  })

  it('distinguishes hardware track ended from manual stopMic() via stopReason', async () => {
    const { room } = makeRoomWithMedia()
    let seq = 0
    const tracks = []
    let changes = 0

    const mic = createLocalMic({
      room,
      baseConstraints: defaultAudioConstraints,
      initialDeviceId: null,
      initialDeviceExact: false,
      fallbackToDefaultOnNotFound: false,
      targetPeer: undefined,
      streamTag: 'voice',
      audio: {
        async getUserMedia() {
          const t = makeFakeTrack(`t-${++seq}`, 'mic-hw')
          tracks.push(t)
          return makeFakeStream(`s-${seq}`, t)
        },
        getAudioSession: () => null
      },
      onLocalStream() {},
      onChange() {
        changes++
      }
    })

    // Initial state: never stopped -> stopReason is null, stopMic() is a silent no-op
    assert.equal(mic.stopReason, null)
    mic.stopMic()
    assert.equal(mic.stopReason, null)
    assert.equal(changes, 0)

    // Acquire -> hardware unplug (_emitEnded) -> stopReason === 'ended'
    assert.equal(await mic.startMic(), 'live')
    assert.equal(mic.stopReason, null)
    tracks[0]._emitEnded()
    assert.equal(mic.status, 'off')
    assert.equal(mic.stopReason, 'ended')

    // Re-acquiring resets stopReason to null; manual stopMic sets 'stopped'
    assert.equal(await mic.startMic(), 'live')
    assert.equal(mic.stopReason, null)
    mic.stopMic()
    assert.equal(mic.status, 'off')
    assert.equal(mic.stopReason, 'stopped')

    // Pre-join switchDevice clears previous stopReason
    await mic.switchDevice('mic-other')
    assert.equal(mic.stopReason, null)
    mic.close(false)
  })

  it('does not confirm switchDevice or stop old track when room.replaceStreamTrack() rejects', async () => {
    const { room } = makeRoomWithMedia()
    const t0 = makeFakeTrack('t0', 'mic-0')
    const tNew = makeFakeTrack('t-new', 'mic-new')
    const analyserRebinds = []

    room.replaceStreamTrack = async () => {
      throw new DOMException('Simulated replaceTrack failure', 'InvalidModificationError')
    }

    const mic = createLocalMic({
      room,
      baseConstraints: defaultAudioConstraints,
      initialDeviceId: 'mic-0',
      initialDeviceExact: true,
      fallbackToDefaultOnNotFound: false,
      targetPeer: undefined,
      streamTag: 'voice',
      audio: {
        async getUserMedia(c) {
          const id = c.audio?.deviceId?.exact
          if (id === 'mic-new') return makeFakeStream('s-new', tNew)
          return makeFakeStream('s-0', t0)
        },
        getAudioSession: () => null
      },
      onLocalStream(_stream, opts) {
        analyserRebinds.push(opts)
      },
      onChange() {}
    })

    assert.equal(await mic.startMic(), 'live')
    assert.equal(mic.deviceId, 'mic-0')
    const rebindsBefore = analyserRebinds.length

    const statusAfterFail = await mic.switchDevice('mic-new')
    assert.equal(statusAfterFail, 'live')
    assert.equal(mic.deviceId, 'mic-0', 'deviceId must remain on previous working device')
    assert.ok(mic.error !== null, 'micError must be populated on failed replaceStreamTrack')
    assert.equal(t0.stopped, false, 'old track must stay live when replaceStreamTrack rolled back')
    assert.equal(
      tNew.stopped,
      true,
      'unused new track must be stopped when replaceStreamTrack fails'
    )
    assert.equal(analyserRebinds.length, rebindsBefore, 'analyser must not rebind to failed track')
    mic.close(false)
  })

  it('applies setMuted(true) and setMuted(false) immediately to in-flight switchDevice() replacement tracks', async () => {
    const { room } = makeRoomWithMedia()
    const t0 = makeFakeTrack('t0', 'mic-0')
    const t1 = makeFakeTrack('t1', 'mic-1')
    const t2 = makeFakeTrack('t2', 'mic-2')
    let releaseSwap = null
    let swapEntered = null

    room.replaceStreamTrack = async (stream, oldTrack, newTrack) => {
      swapEntered?.()
      await new Promise((r) => (releaseSwap = r))
      stream.removeTrack(oldTrack)
      stream.addTrack(newTrack)
    }

    const mic = createLocalMic({
      room,
      baseConstraints: defaultAudioConstraints,
      initialDeviceId: 'mic-0',
      initialDeviceExact: true,
      fallbackToDefaultOnNotFound: false,
      targetPeer: undefined,
      streamTag: 'voice',
      audio: {
        async getUserMedia(c) {
          const id = c.audio?.deviceId?.exact
          if (id === 'mic-1') return makeFakeStream('s-1', t1)
          if (id === 'mic-2') return makeFakeStream('s-2', t2)
          return makeFakeStream('s-0', t0)
        },
        getAudioSession: () => null
      },
      onLocalStream() {},
      onChange() {}
    })

    // 1. Mute during in-flight live switchDevice('mic-1')
    assert.equal(await mic.startMic(), 'live')
    let enteredP = new Promise((r) => (swapEntered = r))
    const pMuteSwap = mic.switchDevice('mic-1')
    await enteredP
    assert.equal(t1.enabled, true)
    mic.setMuted(true)
    assert.equal(t0.enabled, false, 'outgoing track must be muted immediately')
    assert.equal(t1.enabled, false, 'in-flight replacement track must be muted immediately')
    releaseSwap()
    assert.equal(await pMuteSwap, 'muted')
    assert.equal(mic.status, 'muted')
    assert.equal(t1.enabled, false, 'new track must remain muted after switchDevice completes')

    // 2. Reverse race: unmute during in-flight muted switchDevice('mic-2')
    enteredP = new Promise((r) => (swapEntered = r))
    const pUnmuteSwap = mic.switchDevice('mic-2')
    await enteredP
    assert.equal(t2.enabled, false)
    mic.setMuted(false)
    assert.equal(t1.enabled, true, 'outgoing track must be unmuted immediately')
    assert.equal(t2.enabled, true, 'in-flight replacement track must be unmuted immediately')
    releaseSwap()
    assert.equal(await pUnmuteSwap, 'live')
    assert.equal(mic.status, 'live')
    assert.equal(t2.enabled, true, 'new track must remain enabled after switchDevice completes')
    mic.close(false)
  })
})

describe('RemoteAudio: tag filtering, autoplay unlock, per-peer mixer, and speaking meter', () => {
  function makeFakeRemoteAdapter(opts = {}) {
    const elements = []
    let gestureHandler = null
    let gestureAttachCount = 0
    let gestureDetachCount = 0
    let rmsByte = 128

    const adapter = {
      createAudioElement() {
        let paused = true
        const listeners = new Map()
        const el = {
          autoplay: false,
          hidden: false,
          muted: false,
          volume: 1,
          srcObject: null,
          removed: false,
          get paused() {
            return paused
          },
          setAttribute() {},
          addEventListener(type, fn) {
            const set = listeners.get(type) ?? new Set()
            set.add(fn)
            listeners.set(type, set)
          },
          play() {
            if (opts.blockUntilUnlock && !opts.unlocked) {
              const err = new Error('Blocked')
              err.name = 'NotAllowedError'
              // An engine that refuses play() but starts the element by itself anyway.
              if (opts.startAnyway) paused = false
              return Promise.reject(err)
            }
            paused = false
            return Promise.resolve()
          },
          pause() {
            paused = true
          },
          // An engine starting playback by itself, before any play/playing event is delivered.
          startSilently() {
            paused = false
          },
          remove() {
            this.removed = true
          }
        }
        elements.push(el)
        return el
      },
      createAudioContext() {
        return {
          state: 'running',
          onstatechange: null,
          destination: {},
          createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
          createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
          createAnalyser: () => ({
            fftSize: 256,
            connect() {},
            disconnect() {},
            getByteTimeDomainData(arr) {
              arr.fill(rmsByte)
            }
          }),
          resume: () => Promise.resolve(),
          close: () => Promise.resolve()
        }
      },
      attachGestureUnlock(handler) {
        gestureAttachCount++
        gestureHandler = handler
        return () => {
          gestureDetachCount++
          gestureHandler = null
        }
      },
      attachVisibility: () => () => {}
    }

    return {
      adapter,
      elements,
      fireGesture: () => gestureHandler?.(),
      setLoud: (loud) => (rmsByte = loud ? 220 : 128),
      counts: () => ({ gestureAttachCount, gestureDetachCount })
    }
  }

  it('plays a matching stream whose audio track arrives after its video track', () => {
    const fake = makeFakeRemoteAdapter({})
    const remote = createRemoteAudio({
      initialVolume: 1,
      initialDeafened: false,
      autoUnlock: false,
      speakingDetection: false,
      speakingThreshold: 0.03,
      speakingIntervalMs: 50,
      streamTag: 'voice',
      strictStreamTag: false,
      adapter: fake.adapter,
      onChange() {}
    })
    const peerId = '22222222-0000-4000-8000-000000000002'
    // A tagged camera+mic stream announced on its first (video) track.
    const tracks = [{ id: 'v', kind: 'video' }]
    const listeners = new Set()
    const stream = {
      id: 'av',
      getTracks: () => [...tracks],
      getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
      addEventListener: (type, fn) => type === 'addtrack' && listeners.add(fn),
      removeEventListener: (type, fn) => type === 'addtrack' && listeners.delete(fn)
    }
    const addTrack = (t) => {
      tracks.push(t)
      for (const fn of [...listeners]) fn({ track: t })
    }
    remote.addRemoteStream(peerId, stream, { tag: 'voice' })
    assert.deepEqual(remote.remotePeers, [])
    addTrack({ id: 'v2', kind: 'video' })
    assert.deepEqual(remote.remotePeers, [], 'still no audio')
    addTrack(makeFakeTrack('a'))
    assert.deepEqual(remote.remotePeers, [peerId])
    assert.equal(fake.elements.length, 1)
    assert.equal(listeners.size, 0, 'stops listening once playing')

    // Ended before its audio arrived: no listener leaks, nothing plays later.
    const late = { ...stream, id: 'late' }
    const lateTracks = [{ id: 'v3', kind: 'video' }]
    const lateListeners = new Set()
    Object.assign(late, {
      getAudioTracks: () => lateTracks.filter((t) => t.kind === 'audio'),
      addEventListener: (type, fn) => type === 'addtrack' && lateListeners.add(fn),
      removeEventListener: (type, fn) => type === 'addtrack' && lateListeners.delete(fn)
    })
    remote.addRemoteStream(peerId, late, { tag: 'voice' })
    assert.equal(lateListeners.size, 1)
    remote.removeRemoteStream(peerId, late)
    assert.equal(lateListeners.size, 0)
    remote.close()
  })

  it('bounds and cleans up streams waiting for audio', () => {
    const fake = makeFakeRemoteAdapter({})
    const remote = createRemoteAudio({
      initialVolume: 1,
      initialDeafened: false,
      autoUnlock: false,
      speakingDetection: false,
      speakingThreshold: 0.03,
      speakingIntervalMs: 50,
      streamTag: 'voice',
      strictStreamTag: false,
      adapter: fake.adapter,
      onChange() {}
    })
    const peerId = '22222222-0000-4000-8000-000000000002'
    const videoOnly = (id) => {
      const listeners = new Set()
      return {
        id,
        listeners,
        getAudioTracks: () => [],
        addEventListener: (type, fn) => type === 'addtrack' && listeners.add(fn),
        removeEventListener: (type, fn) => type === 'addtrack' && listeners.delete(fn)
      }
    }
    // Wrong tag: never waits.
    const screen = videoOnly('screen')
    remote.addRemoteStream(peerId, screen, { tag: 'screen' })
    assert.equal(screen.listeners.size, 0)
    // Same stream announced twice: one listener.
    const s1 = videoOnly('s1')
    remote.addRemoteStream(peerId, s1, { tag: 'voice' })
    remote.addRemoteStream(peerId, s1, { tag: 'voice' })
    assert.equal(s1.listeners.size, 1)
    // A newer object with the same id replaces the waiting one.
    const s1b = videoOnly('s1')
    remote.addRemoteStream(peerId, s1b, { tag: 'voice' })
    assert.equal(s1.listeners.size, 0)
    assert.equal(s1b.listeners.size, 1)
    // Removing the stale object does not detach the newer one.
    remote.removeRemoteStream(peerId, s1)
    assert.equal(s1b.listeners.size, 1)
    // At most 4 waiting streams per peer.
    const more = ['s2', 's3', 's4', 's5'].map(videoOnly)
    for (const st of more) remote.addRemoteStream(peerId, st, { tag: 'voice' })
    assert.deepEqual(
      more.map((st) => st.listeners.size),
      [1, 1, 1, 0]
    )
    // close() detaches everything still waiting.
    remote.close()
    assert.equal(s1b.listeners.size + more.reduce((n, st) => n + st.listeners.size, 0), 0)
  })

  it('a refused play() on an element that started anyway does not mark it blocked', async () => {
    const fake = makeFakeRemoteAdapter({
      blockUntilUnlock: true,
      unlocked: false,
      startAnyway: true
    })
    const remote = createRemoteAudio({
      initialVolume: 1,
      initialDeafened: false,
      autoUnlock: true,
      speakingDetection: false,
      speakingThreshold: 0.03,
      speakingIntervalMs: 50,
      streamTag: 'voice',
      strictStreamTag: false,
      adapter: fake.adapter,
      onChange() {}
    })
    remote.addRemoteStream(
      '22222222-0000-4000-8000-000000000002',
      makeFakeStream('voice-s', makeFakeTrack('t1')),
      { tag: 'voice' }
    )
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(fake.elements[0].paused, false)
    assert.equal(remote.autoplayBlocked, false)
    remote.close()
  })

  it('a gesture retries a blocked stream even when its element no longer reports paused', async () => {
    const state = { blockUntilUnlock: true, unlocked: false }
    const fake = makeFakeRemoteAdapter(state)
    const remote = createRemoteAudio({
      initialVolume: 1,
      initialDeafened: false,
      autoUnlock: true,
      speakingDetection: false,
      speakingThreshold: 0.03,
      speakingIntervalMs: 50,
      streamTag: 'voice',
      strictStreamTag: false,
      adapter: fake.adapter,
      onChange() {}
    })
    const peerId = '22222222-0000-4000-8000-000000000002'
    remote.addRemoteStream(peerId, makeFakeStream('voice-s', makeFakeTrack('t1')), {
      tag: 'voice'
    })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(remote.autoplayBlocked, true)

    // The engine starts the element on its own (no event yet); then the user taps.
    fake.elements[0].startSilently()
    state.unlocked = true
    fake.fireGesture()
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(remote.autoplayBlocked, false)
    remote.close()
  })

  it('filters stream tags, recovers autoplayBlocked on gesture, and enforces 128-peer mixer LRU', async () => {
    const state = { blockUntilUnlock: true, unlocked: false }
    const fake = makeFakeRemoteAdapter(state)
    const remote = createRemoteAudio({
      initialVolume: 0.5,
      initialDeafened: false,
      autoUnlock: true,
      speakingDetection: true,
      speakingThreshold: 0.03,
      speakingIntervalMs: 50,
      streamTag: 'voice',
      strictStreamTag: true,
      adapter: fake.adapter,
      onChange() {}
    })

    const peerId = '22222222-0000-4000-8000-000000000002'
    // Wrong tag and untagged (strictStreamTag: true) are ignored
    remote.addRemoteStream(peerId, makeFakeStream('screen-s', makeFakeTrack('t1')), {
      tag: 'screen'
    })
    remote.addRemoteStream(peerId, makeFakeStream('untagged-s', makeFakeTrack('t2')), {})
    assert.deepEqual(remote.remotePeers, [])

    // Matching 'voice' stream hits NotAllowedError -> autoplayBlocked = true + gestures attached
    const voiceStream = makeFakeStream('voice-s', makeFakeTrack('t3'))
    remote.addRemoteStream(peerId, voiceStream, { tag: 'voice' })
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(remote.remotePeers, [peerId])
    assert.equal(remote.autoplayBlocked, true)
    assert.equal(fake.counts().gestureAttachCount, 1)

    // User gesture unlocks playback -> autoplayBlocked = false + gestures detached
    state.unlocked = true
    fake.fireGesture()
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(remote.autoplayBlocked, false)
    assert.equal(fake.counts().gestureDetachCount, 1)

    // Per-peer volume scales with master volume (0.5 * 0.4 = 0.2) and sparse map removes 1
    remote.setPeerVolume(peerId, 0.4)
    assert.ok(Math.abs(fake.elements[0].volume - 0.2) < 1e-9)
    assert.deepEqual(remote.peerVolumes, { [peerId]: 0.4 })
    remote.setPeerVolume(peerId, 1)
    assert.deepEqual(remote.peerVolumes, {})

    // Speaking detection polls loud signal and updates speakingPeers
    fake.setLoud(true)
    await new Promise((r) => setTimeout(r, 75))
    assert.deepEqual(remote.speakingPeers, [peerId])

    // 130 peer volume prefs cap at 128, keeping active peerId intact
    remote.setPeerVolume(peerId, 0.6)
    for (let i = 0; i < 130; i++) {
      remote.setPeerVolume(`inactive-peer-${i}`, 0.5)
    }
    assert.equal(Object.keys(remote.peerVolumes).length, 128)
    assert.equal(remote.getPeerVolume(peerId), 0.6)

    remote.close()
    assert.equal(fake.elements[0].removed, true)
  })

  describe('createRemoteAudio: untagged streams with video are not voice (strictStreamTag: false)', () => {
    const peerId = '22222222-0000-4000-8000-000000000002'
    const setup = () => {
      const fake = makeFakeRemoteAdapter({})
      const remote = createRemoteAudio({
        initialVolume: 1,
        initialDeafened: false,
        autoUnlock: false,
        speakingDetection: false,
        speakingThreshold: 0.03,
        speakingIntervalMs: 50,
        streamTag: 'voice',
        strictStreamTag: false,
        adapter: fake.adapter,
        onChange() {}
      })
      return { fake, remote }
    }

    it('plays an untagged audio-only stream but not an untagged camera + mic stream', () => {
      const { fake, remote } = setup()
      remote.addRemoteStream(peerId, new FakeMediaStream('mic', [makeLocalTrack('a1')]), {})
      remote.addRemoteStream(
        peerId,
        new FakeMediaStream('cam', [makeLocalTrack('a2'), makeLocalTrack('v2', 'video')]),
        {}
      )
      assert.equal(fake.elements.length, 1)
      assert.equal(fake.elements[0].srcObject.id, 'mic')
      remote.close()
    })

    it('stops playing an untagged stream once a video track joins it, and never plays it again', () => {
      const { fake, remote } = setup()
      const stream = new FakeMediaStream('later-video', [makeLocalTrack('a')])
      remote.addRemoteStream(peerId, stream, {})
      assert.equal(fake.elements.length, 1)
      assert.equal(stream._listenerCount('addtrack'), 1)
      stream._uaAddTrack(makeLocalTrack('v', 'video'))
      assert.deepEqual(remote.remotePeers, [])
      assert.equal(fake.elements[0].removed, true)
      assert.equal(stream._listenerCount('addtrack'), 0)
      // Losing the video later does not bring it back (conservative).
      stream._uaRemoveTrack(stream.getVideoTracks()[0])
      remote.addRemoteStream(peerId, stream, {})
      assert.deepEqual(remote.remotePeers, [peerId], 're-announced audio-only: played again')
      remote.close()
      assert.equal(stream._listenerCount('addtrack'), 0, 'close() removes the watch')
    })

    it('an untagged stream announced on its video track is skipped outright (no wait for audio)', () => {
      const { fake, remote } = setup()
      const stream = new FakeMediaStream('video-first', [makeLocalTrack('v', 'video')])
      remote.addRemoteStream(peerId, stream, {})
      assert.equal(stream._listenerCount('addtrack'), 0)
      stream._uaAddTrack(makeLocalTrack('a'))
      assert.equal(fake.elements.length, 0)
      remote.close()
    })

    it('a tagged voice stream with video still plays its audio', () => {
      const { fake, remote } = setup()
      const stream = new FakeMediaStream('tagged-av', [
        makeLocalTrack('a'),
        makeLocalTrack('v', 'video')
      ])
      remote.addRemoteStream(peerId, stream, { tag: 'voice' })
      assert.equal(fake.elements.length, 1)
      assert.equal(stream._listenerCount('addtrack'), 0, 'tagged streams are not watched')
      remote.close()
    })
  })
})
