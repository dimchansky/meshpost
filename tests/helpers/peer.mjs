// Library peer fixture: opens the blank harness page, injects the library bundle and joins a
// tabSignaling room, exposing test hooks as page globals.
import { expect } from '@playwright/test'
import { harness } from './env.mjs'
import { library } from './library.mjs'

export async function peer(context, name, opts = {}) {
  const {
    loseAnswer = false,
    loseOffer = false,
    handshakeTimeoutMs,
    iceGatheringTimeoutMs,
    rtcConfig = { iceServers: [] },
    maxPeers
  } = opts
  const page = await context.newPage()
  await page.goto(harness)
  await page.addScriptTag({ content: library })
  await page.evaluate(
    ([
      name,
      loseAnswer,
      loseOffer,
      handshakeTimeoutMs,
      iceGatheringTimeoutMs,
      rtcConfig,
      maxPeers
    ]) => {
      window.received = []
      window.lifecycle = []
      window.statusHistory = []
      window.links = []
      window.pcs = []
      window.drains = []
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = class extends Native {
        constructor(config) {
          super(config)
          pcs.push(this)
        }
        createDataChannel(label, options) {
          const channel = super.createDataChannel(label, options)
          links.push(channel)
          return channel
        }
      }
      const adapter = Meshpost.tabSignaling()
      const signaling = (discovery) => {
        let session = adapter(discovery)
        let activeDiscovery = discovery
        window.pauseDiscovery = () => {
          session.close()
          activeDiscovery.status('offline')
        }
        window.resumeDiscovery = () => {
          session = adapter(activeDiscovery)
        }
        window.setDiscoveryStatus = (next) => activeDiscovery.status(next)
        let heldAnswer
        let droppedOffer = false
        return {
          send(to, signal) {
            if (loseOffer && signal.kind === 'offer' && !droppedOffer) {
              droppedOffer = true
              window.droppedOffer = true
              return true
            }
            if (loseAnswer && signal.kind === 'answer') {
              if (!heldAnswer) {
                heldAnswer = signal
                return true
              }
              if (heldAnswer.attempt !== signal.attempt) {
                window.replayedAnswer = true
                session.send(to, heldAnswer)
              }
            }
            return session.send(to, signal)
          },
          close: () => session.close()
        }
      }
      const roomOptions = { signaling, rtcConfig }
      if (handshakeTimeoutMs !== undefined) roomOptions.handshakeTimeoutMs = handshakeTimeoutMs
      if (iceGatheringTimeoutMs !== undefined)
        roomOptions.iceGatheringTimeoutMs = iceGatheringTimeoutMs
      if (maxPeers !== undefined) roomOptions.maxPeers = maxPeers
      const room = (window.room = Meshpost.joinRoom(name, roomOptions))
      room.onPeerJoin((id) => lifecycle.push(['join', id]))
      room.onPeerLeave((id) => lifecycle.push(['leave', id, room.signalingState]))
      room.onSignalingChange((state) => statusHistory.push(state))
      room.onPacket((id, bytes, mode) => received.push([id, [...bytes], mode]))
      room.onDrain((id, mode) => drains.push([id, mode]))
    },
    [name, loseAnswer, loseOffer, handshakeTimeoutMs, iceGatheringTimeoutMs, rtcConfig, maxPeers]
  )
  return page
}
export const ids = (p) => p.evaluate(() => room.peers)
export const self = (p) => p.evaluate(() => room.id)
export const count = (p, n) => expect.poll(() => ids(p)).toHaveLength(n)
export const records = (p) => p.evaluate(() => received)
export const send = (p, bytes, options = {}) =>
  p.evaluate(
    ([data, opts]) => Object.fromEntries(room.send(Uint8Array.from(data), opts)),
    [bytes, options]
  )
