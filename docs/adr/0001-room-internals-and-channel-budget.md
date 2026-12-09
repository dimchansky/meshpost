# ADR-0001: Public `Channel.maxPayloadBytes` vs Internal `Room` Lifecycle Hooks

- **Status:** Accepted
- **Date:** 2026-12-06

## Context

Higher-level protocol modules built on top of `Room` (`src/channel.ts`, `src/state.ts`, `src/rpc.ts`, `src/blob.ts`, and `src/voice.ts`) share two cross-cutting needs:

1. **Packet budget accounting:** `Room` enforces a `16,384`-byte (16 KiB) per-packet limit, and `createChannel()` reserves `1 + utf8(name).length` bytes for its framing header. Previously, `src/peer-link.ts`, `src/state.ts`, and `src/blob.ts` each hardcoded `16 * 1024`, and `state.ts` and `blob.ts` independently re-encoded `name` to compute remaining payload bytes. Application authors writing custom binary protocols over `Channel` had no public way to query the exact usable payload budget either.
2. **Lifecycle and stream coordination:** Protocol helpers must clean up timers, pending promises, and listeners automatically when `room.leave()` is called—without closing prematurely when a signaling adapter transitions to `'closed'` while live WebRTC links remain open. Additionally, `createVoice()` must discover already-active remote `MediaStream`s when attached after peers have joined.

This raised an API design question: should we promote `onRoomClose` / `getRemoteStreams` onto the public `Room` interface, or keep them internal while exposing `maxPayloadBytes` on `Channel`?

## Decision

1. **Expose `readonly maxPayloadBytes: number` publicly on `Channel` and `CodecChannel<T>`.**
   - Computed once from the single internal constant `maxPacketBytes` (`16 * 1024` in `src/limits.ts`) minus the channel prefix (`1 + utf8(name).length`).
   - Internal protocol modules (`src/state.ts`, `src/blob.ts`) derive their payload/chunk caps directly from `channel.maxPayloadBytes`, eliminating duplicated `16 * 1024` constants and UTF-8 framing math.
   - Publicly useful to downstream applications building custom framing over `createChannel()` or `createCodecChannel()`, and 100% additive/backward-compatible because consumers create channels via `createChannel()` rather than hand-implementing the `Channel` interface.
2. **Keep `isRoomClosed`, `bindRoomLifecycle`, and `getRoomRemoteStreams` internal (backed by `WeakMap<Room, RoomInternals>`); close subscription (`onRoomClose`) is private to `src/room.ts`.**
   - Consolidate duplicated `closed` + `AbortController` + `onRoomClose` teardown ceremony across `state.ts`, `rpc.ts`, `blob.ts`, the channel router (`channel.ts`) and `voice.ts` into a single internal `bindRoomLifecycle(room, onShutdown)` helper in `src/room.ts`, returning `{ signal, isClosed, check, close }` (`check()` at entry points also shuts a helper down when a duck-typed room closed without notifying it).
   - Retain the fallback to `room.signalingState === 'closed'` / `room.onSignalingChange` when a caller passes a duck-typed mock `Room` in unit tests.
   - Do **not** add new required methods to the public `Room` interface.

## Consequences

- **Zero breaking changes for downstream TypeScript consumers:** Projects that write duck-typed mock `Room` objects in their own test suites (such as `netwars` or Meshpost's own `tests/unit/helpers/mock-room.mjs`) continue to compile without implementing extra lifecycle/introspection methods, while still receiving automatic teardown on `leave()` via `bindRoomLifecycle`.
- **Single source of truth for framing limits:** `maxPacketBytes` lives once in `src/limits.ts`, `Channel.maxPayloadBytes` computes the channel overhead once in `src/channel.ts`, and `PeerState` / `BlobChannel` subtract only their own header size.
- **Minimal public `Room` surface:** `Room` remains focused on peer connectivity, binary packets, and media tracks, keeping the mental model small for library users.
- **Trade-off:** Third-party custom helpers outside Meshpost that need `room.leave()` detection still rely on `room.onSignalingChange((s) => s === 'closed')` (which also fires when the signaling adapter closes while links stay open, not only on `leave()`) or explicit `.close()` calls; if a strong ecosystem use case emerges in `v1.0`, a public `room.closed` or `room.signal` (`AbortSignal`) can be considered as a planned major-version enhancement.
