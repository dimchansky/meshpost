// Wire limits shared by the implementation and the docs-consistency tests. Not part of the public
// package surface: no package.json export map entry and not re-exported from index.ts.

/** @internal Max size of auth-init / auth-proof / reclaim frames (documented in docs/behavior.md). */
export const maxAuthFrameBytes = 256

/** @internal Prefix of the opaque room key sent to WS relays for private topics. */
export const privateRoomKeyPrefix = 'p2_'
