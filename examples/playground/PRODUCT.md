# Product

<!-- impeccable:product-schema 1 -->

Scope: the interactive playground in `examples/playground/` (live demo at dimchansky.github.io/meshpost). The library `@dimchansky/meshpost` itself has no UI.

## Platform

web

## Users

Two audiences, product first:

- **People in a room together:** they open an invite link, talk by voice, draw together on a shared board, chat and send files. Success is a call that just works, like a Telegram or iPhone call with a whiteboard.
- **Developers evaluating meshpost:** they see what the library can do through that product, and read the playground code to learn the API. Technical surfaces (Mesh Inspector, transport badges, Verified IDs, offline text-code mode) stay available, but sit behind the product rather than in front of it.

Both desktop and mobile (phones, tablets) are first-class: touch drawing, pinch-zoom and pan, and panels that adapt to small screens.

## Product Purpose

A serverless, end-to-end encrypted room in the browser: voice, a shared infinite whiteboard, chat with files, and live presence, connected directly peer to peer. It demonstrates that a full collaborative call needs no backend for app traffic.

## Positioning

Everything runs browser to browser over WebRTC with no app server: public relays only help peers find each other, a room password gives end-to-end encryption and mutual authentication, and it even works offline by exchanging text codes. A hosted whiteboard or call app cannot truthfully claim that.

## Operating Context

- A room is joined from a join screen (name, room, optional password, advanced privacy/TURN/WebSocket settings) or straight from an invite link (`#hash`).
- In a room: voice call with mic picker, per-peer volume and mute; a collaborative canvas with live cursors and ripples; chat to everyone or one peer, with files and images up to 8 MiB; peer list with Verified ID, ping (RPC) and direct messages; Mesh Inspector; keyboard shortcuts; invite link / new tab; leave with confirmation.
- Camera video per participant: on the tiles, enlarged on demand, each link sent no larger than its viewer shows it (a hidden People panel pauses it), with a Video stats panel for checking that. Screen/window sharing is planned (not built yet); layout decisions must leave room for it.

## Capabilities and Constraints

- **No loss of capability:** the redesign may restructure everything, but every current feature stays reachable.
- **Canvas:** today strokes are stored in coordinates normalised to the visible canvas (0..1), so drawings distort across screens with different aspect ratios. The target is a (practically) infinite canvas in world coordinates with zoom and pan, drawing tools as today (colour, eraser, sizes, undo/redo, clear mine, save PNG), tools moved to the top.
- **Drawing wire format may change:** compatibility with drawings or peers from older playground versions is not required.
- **Code as a textbook:** meshpost integration stays in small, readable modules (`mesh.js`, `relay.js`, `voice.js`, …) so developers can study the API from the playground source.
- **Stack is open for the playground:** it may use a framework, dependencies and build tooling if that makes it more professional, reliable, extensible and maintainable. The single-file `dist/playground.html` is not a binding constraint. Today it is vanilla ES modules plus a single-file build (`examples/build.mjs`).
- **The library stays zero-dependency:** `@dimchansky/meshpost` itself must not gain runtime dependencies; playground dependencies must never leak into the package.

## Brand Commitments

Name "Meshpost". The audio defaults (echo cancellation, noise suppression, auto gain) are confirmed as right.

## Evidence on Hand

The live demo and the library itself. No testimonials, user counts or benchmarks exist; do not invent them.

## Product Principles

1. The room is the product: drawing, talking and chatting come first; plumbing is one tap away, never in the way.
2. Familiar call controls: mute, unmute, mic off and device choice behave like a phone call.
3. Nothing gets lost: collapsed panels still signal activity (unread chat badge, speaking peers).
4. One canvas, same picture everywhere: what one peer draws looks the same on every screen.
5. Video fits the call: camera video lives in the same tiles; enlarging one is a temporary overlay, never a different layout.

## Accessibility & Inclusion

Keyboard operable (existing shortcuts stay), touch friendly, readable in light and dark themes.
