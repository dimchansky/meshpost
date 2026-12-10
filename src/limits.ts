// Wire limits shared by the implementation and the docs-consistency tests. Not part of the public
// package surface: no package.json export map entry and not re-exported from index.ts.

/** @internal Max size of auth-init / auth-proof / reclaim frames (documented in docs/behavior.md). */
export const maxAuthFrameBytes = 256

/** @internal Prefix of the opaque room key sent to WS relays for private topics. */
export const privateRoomKeyPrefix = 'p2_'

// In-band media control (PeerLink renegotiation over the reliable channel). Both ends run the same
// code, so these are enforced on receipt AND checked by the sender before it would exceed them.

/**
 * @internal Max length (UTF-16 code units; SDP is ASCII, so also bytes) of one in-band control
 * frame. Chrome/Safari advertise an SCTP max-message-size of 256 KiB; a sender also honours a lower
 * value advertised by its peer (`RTCSctpTransport.maxMessageSize`).
 */
export const maxRtcControlChars = 256 * 1024
/** @internal Control frames buffered or queued per link (a legitimate peer has about 3 in flight). */
export const maxRtcQueueDepth = 8
/** @internal Total characters of buffered + queued incoming control frames per link. */
export const maxRtcPendingChars = 1024 * 1024
/** @internal Audio/video m-sections accepted in one description (port-0 sections included). */
export const maxMediaSections = 64
/** @internal Stream ids one offer may announce as ended. */
export const maxEndedStreamsPerOffer = 64

/** @internal Streams one peer may announce to another (tags, remote records, local publications). */
export const maxStreamsPerPeer = 32
/** @internal Published tracks visible to one peer (bounds the m-sections a mesh link carries). */
export const maxTracksPerPeer = 16

/** @internal Max length of an offer/answer SDP in a signaling message (checked on receipt). */
export const maxSignalSdpChars = 64 * 1024
/**
 * @internal Estimated SDP budget for media attached to an initial (0-RTT) offer. Public relays drop
 * large events silently (many below 64 KiB) and a sealed envelope is ~1.35x the SDP, so the first
 * offer stays small; streams over budget are attached in-band after the link is ready.
 */
export const initialOfferMediaChars = 16 * 1024
/** @internal Conservative per-m-section SDP estimate (Chrome: ~1.2 KB audio, ~4.8 KB video). */
export const estimatedMediaSectionChars = { audio: 1536, video: 6144 } as const

/** @internal Max size of the post-auth hello frame (identity, reclaim, stream tags). */
export const maxHelloBytes = 4096

/** @internal Max size of one application packet (`room.send()` payload). */
export const maxPacketBytes = 16 * 1024
/** @internal Trickled ICE candidates buffered per link before its remote description exists. */
export const maxTrickleCandidates = 64
/** @internal Max length of a stream id in stream-tag maps and stream-end lists. */
export const maxStreamIdChars = 128
/** @internal Largest delay setTimeout() honours (2^31 - 1 ms). */
export const maxTimerDelayMs = 2_147_483_647

/** @internal Throws `RangeError(errorMessage)` unless `value` is a usable timer delay. */
export function validatePositiveTimeout(value: number, errorMessage: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maxTimerDelayMs) {
    throw new RangeError(errorMessage)
  }
}

/**
 * @internal Video `maxBitrate` (bps) of the neutral encoding: a sender the library has written
 * whose stream asks for nothing (docs/adr/0002 §1). Once written, an encoding never loses its
 * ceiling (WebKit keeps a deleted `maxBitrate`, and a huge explicit one makes Chrome and WebKit
 * use it); a sender never written keeps the browser default. The 720p preset's ceiling.
 */
export const defaultVideoMaxBitrate = 2_500_000
/** @internal Encoding-only passes in one media sync before yielding the RTC queue to other work. */
export const maxEncodingPassesPerSync = 3
/** @internal Max outbound signaling messages waiting for encryption (per relay or tab channel). */
export const maxEncryptQueueDepth = 128
/** @internal Max inbound signaling messages waiting for decryption. */
export const maxDecryptQueueDepth = 64

/** @internal Exponential reconnect backoff: `baseMs * 2^min(attempt, maxExponent)`, capped. */
export interface ReconnectBackoff {
  readonly baseMs: number
  readonly maxMs: number
  readonly maxExponent: number
}
/** @internal WebSocket signaling server reconnects. */
export const wsReconnectBackoff: ReconnectBackoff = Object.freeze({
  baseMs: 500,
  maxMs: 10_000,
  maxExponent: 5
})
/** @internal Public relay (MQTT, Nostr) reconnects. */
export const relayReconnectBackoff: ReconnectBackoff = Object.freeze({
  baseMs: 1_000,
  maxMs: 15_000,
  maxExponent: 4
})

/** @internal Delay before reconnect `attempt` (0-based), with ±25% jitter. */
export function reconnectDelayMs(
  attempt: number,
  policy: ReconnectBackoff,
  random: () => number = Math.random
): number {
  const base = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.min(attempt, policy.maxExponent))
  return Math.round(base * (0.75 + random() * 0.5))
}
