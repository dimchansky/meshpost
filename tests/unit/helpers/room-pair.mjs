// Two real Rooms over the fake hub with tracked peer connections and an event log.
import { joinRoom } from '../../../dist/room.js'
import { createFakeWebRtcHub, createMemoryBus, makeFakeStream, waitFor } from './fake-webrtc.mjs'

/**
 * Two rooms A and B. `pcs.A` / `pcs.B` list each side's peer connections (latest last).
 * `log` records joins, leaves, stream starts/ends and errors with timestamps.
 */
export async function pair(
  name,
  {
    password = 'pw',
    hubOpts = {},
    busOpts = {},
    beforeJoin,
    aOffers = false,
    connect = true,
    connectTimeoutMs = 5000,
    roomOpts = {}
  } = {}
) {
  const hub = createFakeWebRtcHub(hubOpts)
  const bus = createMemoryBus(busOpts)
  const pcs = { A: [], B: [] }
  const tracked = (list) =>
    class extends hub.FakeRTCPeerConnection {
      constructor(cfg) {
        super(cfg)
        list.push(this)
      }
    }
  const log = []
  const mk = (who, extra = roomOpts[who] ?? {}) => {
    const room = joinRoom(name, {
      ...(password !== null ? { password } : {}),
      ...extra,
      RTCPeerConnection: tracked((pcs[who] ??= [])),
      signaling: bus.signaling()
    })
    const t0 = Date.now()
    const at = () => Date.now() - t0
    room.onPeerJoin((id) => log.push({ who, ev: 'join', id, at: at() }))
    room.onPeerLeave((id) => log.push({ who, ev: 'leave', id, at: at() }))
    room.onPeerStream((id, s) => log.push({ who, ev: 'stream', id, sid: s.id, at: at() }))
    room.onPeerStreamEnd((id, s) => log.push({ who, ev: 'end', id, sid: s.id, at: at() }))
    room.onError((e) => log.push({ who, ev: 'error', code: e.code, message: e.message, at: at() }))
    return room
  }
  const A = mk('A')
  beforeJoin?.(A)
  let B = mk('B')
  // aOffers: the lower id makes the initial offer (and attaches 0-RTT media in open rooms).
  while (aOffers && B.id < A.id) {
    B.leave()
    log.length = 0
    B = mk('B')
  }
  const close = () => {
    A.leave()
    B.leave()
  }
  if (connect) {
    try {
      await waitFor(() => A.peers.includes(B.id) && B.peers.includes(A.id), connectTimeoutMs)
    } catch (error) {
      close()
      throw error
    }
  }
  return { hub, bus, A, B, pcs, log, close, mk }
}

export const events = (log, who, ev) => log.filter((e) => e.who === who && e.ev === ev)
export const audioStreams = (n, prefix) =>
  Array.from({ length: n }, (_, i) => makeFakeStream(`${prefix}-${i}`, 'audio'))
