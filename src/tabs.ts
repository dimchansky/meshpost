import { maxBoxBytes, minBoxBytes } from './crypto.js'
import { maxEncryptQueueDepth } from './limits.js'
import { createPresenceTracker, type RelayMessage } from './presence.js'
import {
  createRelayEnvelope,
  resolveSessionPassword,
  startKeyDerivation,
  validateCommonSignalingOptions
} from './relay-core.js'
import type { SignalingScope } from './signal-cipher.js'

/** Tabs messages are bound to the channel and, when directed, to the recipient. */
const tabsScope = (channel: string, to: string | undefined): SignalingScope => ({
  transport: 'tabs',
  channel,
  ...(to ? { to } : {})
})
import { isUuid, namespaceHash, type Discovery, type Signaling } from './signaling.js'

export interface TabSignalingOptions {
  /**
   * Derive the `BroadcastChannel` name cryptographically from the room `password` so rooms sharing
   * the same name with different passwords are isolated. Defaults to `true` when
   * `joinRoom(..., { password })` is set, and `false` for open rooms. Set `false` explicitly to
   * keep a room-name-derived channel name (enabling `'decrypt-failed'` wrong-password detection
   * while keeping AES-256-GCM encryption mandatory).
   */
  privateTopic?: boolean
}

function asUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  if (
    ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === '[object Uint8Array]'
  ) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  return null
}

/**
 * Discover tabs in the same origin and storage partition via `BroadcastChannel`.
 * When `joinRoom(..., { password })` is set, channel messages are authenticated and encrypted with
 * `AES-256-GCM` (transport-separated HKDF subkey, channel+recipient AAD, `±60 s` replay protection,
 * and plaintext anti-downgrade) and isolated on a cryptographically derived channel name by default.
 */
export function tabSignaling(options: TabSignalingOptions = {}): Signaling {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Invalid tabSignaling options')
  }
  validateCommonSignalingOptions(options)

  return (discovery: Discovery) => {
    const { useEncryption, privateTopic } = resolveSessionPassword(
      discovery.password,
      options.privateTopic
    )
    const baseScope = discovery.appId + ':' + discovery.room
    let channelName = privateTopic ? '' : 'meshpost/1/' + namespaceHash(baseScope)

    const envelope = createRelayEnvelope({
      discovery,
      transport: 'tabs',
      transportLabel: 'BroadcastChannel'
    })

    let channel: BroadcastChannel | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let closed = false
    let pendingSendCount = 0
    let sendChain: Promise<void> = Promise.resolve()

    const postPlain = (body: Omit<RelayMessage, 'from' | 'mid' | 'ts'>): boolean => {
      if (closed || !channel) return false
      try {
        channel.postMessage({ ...body, from: discovery.self })
        return true
      } catch {
        // Ignore asynchronous partition or bfcache restrictions.
        return false
      }
    }

    const postEncrypted = (body: Omit<RelayMessage, 'from' | 'mid' | 'ts'>): boolean => {
      if (closed || !channel || !channelName || pendingSendCount >= maxEncryptQueueDepth) {
        return false
      }
      const targetChannel = channel
      const targetName = channelName
      const targetTo = body.to
      const scope = tabsScope(targetName, targetTo)
      pendingSendCount++
      sendChain = sendChain
        .then(async () => {
          if (closed || channel !== targetChannel) return
          const sealed = await envelope.sealJson(body, scope)
          if (!sealed || closed || channel !== targetChannel) return
          try {
            targetChannel.postMessage({
              v: 1,
              ...(targetTo !== undefined ? { to: targetTo } : {}),
              box: sealed.bytes
            })
          } catch {
            // Ignore asynchronous partition or bfcache restrictions.
          }
        })
        .catch(() => {
          // Keep send chain alive across errors.
        })
        .finally(() => {
          pendingSendCount--
        })
      return true
    }

    const post = (body: Omit<RelayMessage, 'from' | 'mid' | 'ts'>): boolean =>
      useEncryption ? postEncrypted(body) : postPlain(body)

    const presence = createPresenceTracker(discovery, (to) => {
      post({ type: 'present', to })
    })

    const handleIncoming = (data: unknown) => {
      if (closed || !channelName) return

      if (!useEncryption) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return
        const msg = data as Record<string, unknown>
        if ('box' in msg) return
        if (!isUuid(msg.from) || msg.from === discovery.self) return
        if (msg.to !== undefined && msg.to !== discovery.self) return
        presence.dispatch(msg as Partial<RelayMessage>)
        return
      }

      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        envelope.emitDecryptFailed()
        return
      }
      const msg = data as Record<string, unknown>
      if (msg.to !== undefined) {
        if (!isUuid(msg.to)) {
          envelope.emitDecryptFailed()
          return
        }
        // Skip unicast frames addressed to other tabs before touching WebCrypto.
        if (msg.to !== discovery.self) return
      }
      const box =
        msg.v === 1 && msg.signal === undefined && msg.type === undefined
          ? asUint8Array(msg.box)
          : null
      if (!box || box.byteLength < minBoxBytes || box.byteLength > maxBoxBytes) {
        envelope.emitDecryptFailed()
        return
      }
      const targetTo = typeof msg.to === 'string' ? msg.to : undefined
      const scope = tabsScope(channelName, targetTo)
      void envelope.openEncrypted(box, scope, { isClosed: () => closed }).then((verified) => {
        if (verified && !closed) presence.dispatch(verified)
      })
    }

    const openChannel = () => {
      if (closed || !channelName) return
      try {
        channel = new BroadcastChannel(channelName)
      } catch {
        discovery.status('offline', 'BroadcastChannel unavailable')
        discovery.error?.('signaling-error', 'BroadcastChannel unavailable')
        return
      }
      channel.onmessage = ({ data }) => handleIncoming(data)
      timer = setInterval(() => {
        presence.prune()
        envelope.prune()
        if (!closed) post({ type: 'heartbeat' })
      }, 5_000)
      discovery.status('online')
      post({ type: 'hello' })
    }

    startKeyDerivation({
      keysPromise: envelope.keysPromise,
      privateTopic,
      isClosed: () => closed,
      onResolvedKey: envelope.setResolvedKey,
      onPrivateKeys(keys) {
        channelName = 'meshpost/2/tabs/p/' + keys.privateId
      },
      onConnect: openChannel,
      onError() {
        discovery.status('offline', 'BroadcastChannel key derivation failed')
        discovery.error?.('signaling-error', 'BroadcastChannel key derivation failed')
      }
    })

    return {
      trickle: true,
      send(to, signal) {
        if (closed || !channel) return false
        return post({ type: 'signal', to, signal })
      },
      close() {
        if (closed) return
        closed = true
        clearInterval(timer)
        timer = undefined
        const ch = channel
        channel = undefined
        if (!ch || !useEncryption) envelope.release()
        if (!ch) return
        ch.onmessage = null
        const finishClose = () => {
          try {
            ch.close()
          } catch {
            // Ignore close errors.
          }
        }
        if (!useEncryption) {
          try {
            ch.postMessage({ type: 'bye', from: discovery.self })
          } catch {
            // Ignore partition/bfcache errors during close.
          }
          finishClose()
          return
        }
        envelope.flushBye({
          scope: channelName ? { transport: 'tabs', channel: channelName } : undefined,
          hasReadyTargets: true,
          onPlain() {
            finishClose()
          },
          onEncrypted(boxed) {
            try {
              ch.postMessage({ v: 1, box: boxed })
            } catch {
              // Ignore partition/bfcache errors during close.
            }
            finishClose()
          },
          onDoneNoBye: finishClose
        })
      }
    }
  }
}
