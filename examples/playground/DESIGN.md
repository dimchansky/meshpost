---
name: Meshpost Playground
description: A peer-to-peer phone call that happens to have a shared whiteboard.
colors:
  call-green: '#34c759'
  call-red: '#ff3b30'
  select-blue: '#0a84ff'
  amber: '#ff9f0a'
  glass: 'rgb(20 20 24 / 0.74)'
  glass-strong: 'rgb(20 20 24 / 0.9)'
  glass-solid: 'rgb(30 30 35)'
  glass-dark: 'rgb(44 44 50 / 0.72)'
  glass-strong-dark: 'rgb(44 44 50 / 0.92)'
  glass-solid-dark: 'rgb(48 48 54)'
  glass-edge: 'rgb(255 255 255 / 0.1)'
  glass-fill: 'rgb(255 255 255 / 0.1)'
  glass-fill-hover: 'rgb(255 255 255 / 0.18)'
  on-glass: '#ffffff'
  on-glass-2: 'rgb(255 255 255 / 0.66)'
  tile: '#26262c'
  canvas: '#f7f7f8'
  canvas-dark: '#1c1c21'
  canvas-dot: 'rgb(11 11 15 / 0.14)'
  canvas-dot-dark: 'rgb(255 255 255 / 0.12)'
  ink: '#0b0b0f'
  ink-2: '#4a4a52'
  ink-3: '#8a8a93'
  ink-dark: '#f5f5f7'
  ink-2-dark: '#b9b9c2'
  ink-3-dark: '#85858f'
  surface: '#ffffff'
  surface-2: '#f0f0f3'
  surface-dark: '#2a2a30'
  surface-2-dark: '#232328'
  line: 'rgb(11 11 15 / 0.1)'
  line-dark: 'rgb(255 255 255 / 0.1)'
typography:
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: '28px'
    fontWeight: 700
    letterSpacing: '-0.02em'
  headline:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: '15px'
    fontWeight: 700
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: '15px'
    fontWeight: 400
    lineHeight: 1.35
  body-sm:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: '14px'
    fontWeight: 400
    lineHeight: 1.35
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: '13px'
    fontWeight: 600
  caption:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: '12px'
    fontWeight: 500
  micro:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: '11px'
    fontWeight: 600
  mono:
    fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace"
    fontSize: '12px'
rounded:
  pill: '999px'
  card: '24px'
  panel: '18px'
  tile: '16px'
  bubble: '14px'
  field: '12px'
  menu-item: '10px'
spacing:
  inset: '14px'
  gap-sm: '8px'
  gap-md: '10px'
  gap-dock: '14px'
  panel-pad: '14px'
components:
  call-button:
    backgroundColor: '{colors.glass-fill}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.pill}'
    size: '52px'
  call-button-on:
    backgroundColor: '{colors.on-glass}'
    textColor: '{colors.ink}'
    rounded: '{rounded.pill}'
    size: '52px'
  call-button-mic-live:
    backgroundColor: '{colors.call-green}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.pill}'
    size: '52px'
  call-button-leave:
    backgroundColor: '{colors.call-red}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.pill}'
    size: '52px'
  toolbar-button:
    backgroundColor: 'transparent'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.pill}'
    size: '38px'
  toolbar-button-active:
    backgroundColor: '{colors.select-blue}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.pill}'
    size: '38px'
  chip-button:
    backgroundColor: '{colors.glass-fill}'
    textColor: '{colors.on-glass}'
    typography: '{typography.label}'
    rounded: '{rounded.pill}'
    padding: '0 12px'
    height: '32px'
  chip-button-primary:
    backgroundColor: '{colors.select-blue}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.pill}'
    height: '32px'
  button-primary:
    backgroundColor: '{colors.select-blue}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.pill}'
    height: '48px'
  button-secondary:
    backgroundColor: '{colors.surface-2}'
    textColor: '{colors.ink}'
    rounded: '{rounded.pill}'
    padding: '0 18px'
    height: '48px'
  input-field:
    backgroundColor: '{colors.surface-2}'
    textColor: '{colors.ink}'
    rounded: '{rounded.field}'
    padding: '11px 12px'
  participant-tile:
    backgroundColor: '{colors.tile}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.tile}'
  chat-bubble:
    backgroundColor: '{colors.glass-fill}'
    textColor: '{colors.on-glass}'
    typography: '{typography.body-sm}'
    rounded: '{rounded.bubble}'
    padding: '7px 11px 8px'
  chat-bubble-mine:
    backgroundColor: '{colors.select-blue}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.bubble}'
  menu-over-text:
    backgroundColor: '{colors.glass-solid}'
    textColor: '{colors.on-glass}'
    rounded: '{rounded.panel}'
    padding: '8px'
---

# Design System: Meshpost Playground

## Overview

**Creative North Star: "The In-Call Screen"**

The playground is a phone call first and a whiteboard second. Near-black frosted glass chrome (round call buttons, pill toolbars, rounded participant tiles) floats over a full-bleed infinite canvas. The vocabulary is the one people already know from an iPhone or Telegram call: call green means your voice is live or someone is speaking, red means leave, mic off or unread, blue means selected. The canvas is the stage, so the chrome stays small, anchored to the edges, and quiet until state changes.

The canvas follows the theme (light paper or dark paper, dot grid in both); the chrome does not. Glass stays dark in both themes, so the call controls read the same at any hour and against any drawing. Density is compact and touch-sized: every control is a circle or a pill, and nothing has square corners except the canvas itself.

**Key Characteristics:**

- Dark frosted glass chrome over a themed canvas, in both themes.
- Three signal colours from the phone-call world, each with one meaning.
- Circles and pills everywhere; rounded rectangles only for tiles, panels and bubbles.
- One system font stack; hierarchy from weight and size, not from faces.
- Chrome sits at the four edges with a 14px inset; the centre belongs to the drawing.

## Colors

A neutral glass-and-paper base with three saturated call signals that never trade meanings.

### Primary

- **Call Green** (call-green): live mic button, speaking rings on tiles and the mic button, verified badges, the connected dot. Nothing decorative is green.
- **Call Red** (call-red): Leave, mic-off indicators, unread chat badge, destructive menu confirmations, error toasts (as a 1px inset ring). Hover on Leave lightens to #ff5147.

### Secondary

- **Selection Blue** (select-blue): the active tool, the user's own chat bubbles, primary buttons, the send button, the active swatch ring and the focus ring (`0 0 0 3px` at 45%).
- **Amber** (amber): degraded-transport warnings only.

### Neutral

- **Glass** (glass / glass-dark): every floating chrome surface. **Glass Strong** is for the dock menu, toasts and the lightbox. **Glass Solid** is opaque, for menus that open over text.
- **Glass Fill / Fill Hover** (glass-fill, glass-fill-hover): resting and hover fills of controls on glass. **Glass Edge** is the 1px hairline around glass and its separators.
- **On Glass / On Glass 2** (on-glass, on-glass-2): primary and secondary text on chrome.
- **Tile** (tile): participant tiles, dark in both themes.
- **Canvas** (canvas / canvas-dark) with **Canvas Dot**: the paper and its 24px dot grid.
- **Ink 1-3**, **Surface 1-2**, **Line**: text, card and field fills, hairlines on the non-glass join card and forms; each has a dark-theme value.

### Named Rules

**The One Meaning Rule.** Green is live or speaking, red is leave, off, unread or destructive, blue is selection or primary. A colour never borrows another's job.

**The Dark Glass Rule.** Chrome is dark glass in both themes; only the canvas, the join card and its fields follow the theme.

**The Opaque-Over-Text Rule.** A menu that opens over text (the message menu, the chat menu) uses Glass Solid. Every other popover uses translucent glass.

**The Dark Tile Ink Rule.** Own tiles are dark in both themes, so the pen-colour indicator on them always uses the dark-paper ink adjustment (`inkOnPaper(color, true)`), never the current theme's.

## Typography

**Body Font:** the system SF stack (-apple-system, SF Pro Text, Segoe UI, system-ui)
**Mono Font:** ui-monospace, SF Mono, Menlo, for IDs and codes

**Character:** native and invisible, the type of a phone's call screen. Weight carries hierarchy; there is no display face.

### Hierarchy

- **Title** (700, 28px, -0.02em): the join card's product name only.
- **Headline** (700, 15px): panel heads such as "Chat" and the offline panel.
- **Body** (400, 15px, 1.35): page default. **Body small** (14px) for chat bubbles, menu items and form rows.
- **Label** (600, 13px): form labels, chip buttons, the zoom value (tabular figures).
- **Caption** (500-600, 12px): tile names, message heads, menu hints, the room-chip subline.
- **Micro** (500-700, 11px): call-dock labels, room-chip badges, the unread count (tabular figures).

### Named Rules

**The Tabular Count Rule.** Every live number (unread count, zoom %, volume, ping) uses `font-variant-numeric: tabular-nums` so it does not jitter.

**The 16px Field Rule.** On coarse pointers every text field is at least 16px, so iOS never zooms on focus.

## Layout

A fixed, full-bleed room: the canvas fills the viewport and chrome floats over it at a 14px inset from every edge.

- **Top bar:** a three-column grid. The room chip sits top-left; the tool pill is centred. From 1101px up the toolbar stays centred on the call dock's axis, and the chip's column (`minmax(auto, 1fr)`) is never narrower than the chip's minimum: whole badges and at least 72px of name. Only when that minimum exceeds half the free row does the toolbar shift right, by just the shortfall. At 1100px and below the toolbar stacks under the chip. At 760px and below it stretches full width, hides inline swatches and widths, and its popovers span the toolbar.
- **Room chip:** holds the name over a short status ("2 peers", "Waiting for others to join"), transport and security badges, and one round button that opens the details popover (360px) with Invite, the connection facts, the theme switch and Diagnostics (Connection stats). When space runs out the name truncates in the middle, keeping its last 6 characters (the part that tells rooms apart; full name in its tooltip), down to 72px; badges stay whole (on phones the transport badge may shrink too, since it repeats in the details). The chip clips to its column, so its button never slides under the toolbar.
- **Call dock:** bottom-centre, above the chat sheet in z-order so its toasts and the mic menu stay visible.
- **Participants:** a 228px column of 16:9 tiles on the right edge. At 760px and below they become a horizontal strip of 132px tiles. The People menu chooses: beside the canvas, full screen (the stage), or hidden.
- **Stage:** over the canvas between the room chip and the dock (z 2; the chip, dock, chat sheet and stats panel stay above), padded 76px top and 112px bottom (phones: 70px and 120px). The drawing toolbar and zoom pill hide while it is open, and the column steps aside.
- **Zoom pill:** bottom-right. At 760px and below it lifts to clear the dock (124px).
- **Chat sheet:** anchored left under the room chip (top 76px, bottom 14px), at least as wide as the chip (`max(380px, chip width)`). On phones it becomes a bottom sheet, `min(60vh, ...)` tall.
- **Breakpoints:** 760px (phone) and 1100px (stacked top bar).

## Elevation & Depth

Depth comes from frosted glass, one ambient shadow and inset rings. There is no shadow scale.

### Shadow Vocabulary

- **Ambient** (`box-shadow: 0 10px 30px rgb(0 0 0 / 0.22)`): every glass surface, the join card and the tiles.
- **Speaking ring** (`inset 0 0 0 2.5px #34c759, inset 0 0 16px rgb(52 199 89 / 0.35)`): drawn inside the tile, fades in over 120ms and out over 360ms.
- **State halo** (`0 0 0 4px` at 35-38%): the live mic while speaking (green), Leave when armed for confirmation (red).
- **Focus** (`0 0 0 3px rgb(10 132 255 / 0.45)`): replaces outlines on `:focus-visible`.

### Named Rules

**The Prefix-First Blur Rule.** In `.glass`, `-webkit-backdrop-filter` comes before `backdrop-filter`. The minifier keeps only the last of the pair, so the unprefixed one must come last. The blur is `saturate(160%) blur(18px)`.

**The Inner Ring Rule.** Tile rings are inset, never outset: the scrolling strip clips anything drawn outside a tile.

## Shapes

Circles for every icon control (call buttons, toolbar buttons, swatches, avatars, the mic chevron), pills for every bar, chip, badge and text button. Rounded rectangles have a fixed vocabulary: 24px for the join card, 18px for panels and popovers, 16px for tiles, 14px for chat bubbles (with a 4px tail corner on the sender's side), 12px for fields, 10px for menu items.

## Components

### Call Buttons

Phone-call round buttons, 52px (48px on phones) with an 11px label under each, in a 28px-radius glass dock.

- **Resting:** glass fill; hover lightens; press scales to 0.96.
- **On / inverted:** white with ink icon (an open panel, a muted mic).
- **Mic states:** off = dimmed icon, live = call green, muted = white, speaking = green halo. A 24px chevron at the mic's top-right opens the device menu.
- **Camera:** right after the mic; off = dimmed icon, live = call green (it is sending). Its chevron opens the camera menu: cameras, quality (radio), Flip camera. On phones the six controls use 44px buttons in 48px columns.
- **Leave:** always call red; asks to confirm with a red halo.
- **Badge:** an 18px pill at the top-right, red when unread.
- 52px, not 64: with labels a 64px row makes the dock about 110px tall over the canvas.

### Toolbar

A pill of 38px circular buttons with 5px padding, hairline separators (1px by 22px), 26px swatches (active swatch: white border and a blue ring) and three width dots (4, 8, 14px). The active tool is filled blue. Disabled buttons drop to 35% opacity.

### Chips, Badges and Segmented Controls

- **Chip button:** 32px pill, 13px/600, glass fill; primary variant is blue.
- **Badge:** 11px/600 pill, 3px 8px padding; amber when degraded.
- **Segmented:** a glass-fill pill track with 28px pill segments; the active one takes the hover fill.

### Participant Tiles

16:9 rounded tiles (16px) in the dark tile colour, sized for camera video. A centred 46px avatar in the person's stable colour, a translucent black name bar (mic state, pen colour, name, verified mark, "You" on your own). Speaking lights the inner green ring. Every tile is a button: tapping it puts that person in focus on the stage. Tiles carry no connection numbers; those live in Connection stats.

With a camera the video fills the tile (`object-fit: cover`) under the rings and the name bar, and the avatar hides. Your own preview is mirrored, except the back camera; an interrupted camera shows a dark "Camera paused" veil. A closed People panel stays mounted but hidden, which tells peers to pause what they send here.

### Stage and Connection Stats

- **Stage:** participants large over a near-opaque backdrop (`rgb(11 11 15 / 0.94)`), so the canvas recedes. Two layouts. **Grid:** everyone, you included, in equal 16:9 tiles; the column count is the one that makes the tiles largest in the space (`fitGrid`), with 8px gaps. **Focus:** one person fills the main area (`object-fit: contain` on near-black, the whole frame), the others in a 200px filmstrip on the right (on phones a row of 112px tiles below), and a glass controls bar underneath: name and verified ID, then for a peer mute, volume and "Message privately", for yourself "Rename". Two 44px round glass buttons top-right: "Show everyone" (focus only) and close. Tap a tile to focus it, `G` toggles the grid, Escape or close return to the canvas and to the tile that opened it. When the person in focus leaves, the grid takes over.
- **Connection stats:** a diagnostics glass panel bottom-left, above the dock's row, opened from Room details › Diagnostics. Mono 12px tabular lines: your camera and microphone, then per peer its name, verified ID and a Ping pill, the link (route, round trip, join time), data, audio ↑/↓ (bitrate; received: recent loss and jitter), video ↑/↓, how large you show them, and the last RPC ping.

### Menus and Popovers

Glass panels with 18px radius and 8px padding that pop in over 160ms. Items are 40px rows with 10px radius; two-line items with a 12px hint are 52px. Checked items take the glass fill; destructive items turn red and confirm on a second press. The dock menu uses Glass Strong; menus over text use Glass Solid.

### Chat

Message bubbles in glass fill, the user's own in blue, with an author and meta line in 12px. A 36px composer field (18px radius) and a blue round send button. A private target tints the selector blue.

### Join Card and Fields

The one non-glass surface: a 24px-radius card on Surface with a Line border. Fields are 12px-radius on Surface 2, 11px 12px padding, 16px text. The primary action is a 48px blue pill. Native controls (selects, checkboxes, scrollbars) follow the theme through `color-scheme`.

## Do's and Don'ts

### Do:

- **Do** put every floating control on `.glass` and keep it dark in both themes.
- **Do** write `-webkit-backdrop-filter` before `backdrop-filter` wherever the pair appears.
- **Do** set `color-scheme` per theme so native controls follow the app, not the OS.
- **Do** use Glass Solid for any menu that opens over text, and translucent glass elsewhere.
- **Do** render pen-colour indicators on dark tiles with the dark-paper ink adjustment.
- **Do** keep icon controls circular and text controls pill-shaped; give small round controls (the 24px mic chevron) an enlarged invisible hit area.
- **Do** honour `prefers-reduced-motion`; transitions collapse to near zero.

### Don't:

- **Don't** use green, red or blue for anything outside their single meaning.
- **Don't** draw tile rings outside the tile.
- **Don't** let the room chip overlap the toolbar; truncate the name first and keep the toolbar on the dock's axis; stack at 1100px and below.
- **Don't** make text fields smaller than 16px on touch devices.
- **Don't** add a second shadow or a display typeface; depth is glass and one ambient shadow, hierarchy is weight.
