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
