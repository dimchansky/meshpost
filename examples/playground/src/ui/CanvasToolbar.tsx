// Top-centre glass pill: tools, colours, widths, history and ink actions.
import { useSignal } from '@preact/signals'
import { useEffect, useRef } from 'preact/hooks'
import { presetColors, type WidthIndex } from '../lib/canvas/codec'
import {
  color,
  eraserMode,
  inkCounts,
  setEraserMode,
  tool,
  width,
  type EraserMode,
  type ToolKind
} from '../state/canvas'
import { useMenuKeys, type CloseMenu } from './useMenuKeys'
import { Icon, type IconName } from './icons'
import { openShortcuts } from './Shortcuts'
import { inkOnPaper } from '../lib/colors'
import { theme } from '../state/theme'

const quickColors = presetColors.slice(0, 6)
const widthLabels: Array<[WidthIndex, string, string]> = [
  [0, 'S', 'Thin'],
  [1, 'M', 'Medium'],
  [2, 'L', 'Thick']
]

export interface ToolbarActions {
  undo(): void
  redo(): void
  clearMine(): void
  clearAll(): void
  savePng(): void
}

function ToolButton(props: { kind: ToolKind; icon: IconName; label: string; keyHint: string }) {
  const active = tool.value === props.kind
  return (
    <button
      type="button"
      class={'tb-btn' + (active ? ' active' : '')}
      aria-pressed={active}
      aria-label={props.label}
      title={`${props.label} (${props.keyHint})`}
      data-testid={`tool-${props.kind}`}
      onClick={() => (tool.value = props.kind)}
    >
      <Icon name={props.icon} />
    </button>
  )
}

const eraserModes: Array<{ mode: EraserMode; icon: IconName; label: string; hint: string }> = [
  { mode: 'area', icon: 'eraser', label: 'Erase ink', hint: 'Rubs out whatever it passes over' },
  {
    mode: 'strokes',
    icon: 'eraserStroke',
    label: 'Erase whole strokes',
    hint: 'Removes your strokes it touches'
  }
]

function EraserMenu({ onClose }: { onClose: CloseMenu }) {
  const { ref, onKeyDown } = useMenuKeys(onClose)
  return (
    <div
      class="popover glass menu start eraser-menu"
      role="menu"
      aria-label="Eraser"
      data-testid="eraser-menu"
      ref={ref}
      onKeyDown={onKeyDown}
    >
      {eraserModes.map((m) => (
        <button
          key={m.mode}
          type="button"
          role="menuitemradio"
          tabIndex={-1}
          aria-checked={eraserMode.value === m.mode}
          data-testid={`eraser-${m.mode}`}
          onClick={() => {
            setEraserMode(m.mode)
            onClose(true)
          }}
        >
          <Icon name={m.icon} size={18} />
          <span class="menu-text">
            <span>{m.label}</span>
            <span class="menu-hint">{m.hint}</span>
          </span>
          <span class="menu-check">
            {eraserMode.value === m.mode && <Icon name="check" size={16} />}
          </span>
        </button>
      ))}
    </div>
  )
}

/** Eraser tool: a click picks it; a click on the active eraser opens its mode menu. */
function EraserButton() {
  const open = useSignal(false)
  const anchorRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const active = tool.value === 'eraser'
  const whole = eraserMode.value === 'strokes'
  const label = whole ? 'Eraser, whole strokes' : 'Eraser'
  const close: CloseMenu = (returnFocus) => {
    open.value = false
    if (returnFocus) buttonRef.current?.focus()
  }
  useEffect(() => {
    if (!active) open.value = false
  }, [active])
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (open.value && !anchorRef.current?.contains(e.target as Node)) open.value = false
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [])
  return (
    <div class="tb-anchor" ref={anchorRef}>
      <button
        type="button"
        class={'tb-btn has-menu' + (active ? ' active' : '')}
        aria-pressed={active}
        aria-haspopup="menu"
        aria-expanded={open.value}
        aria-label={label}
        title={`${label} (E) — click again for eraser modes`}
        data-testid="tool-eraser"
        data-mode={eraserMode.value}
        ref={buttonRef}
        onClick={() => {
          if (active) open.value = !open.value
          else tool.value = 'eraser'
        }}
      >
        <Icon name={whole ? 'eraserStroke' : 'eraser'} />
      </button>
      {open.value && <EraserMenu onClose={close} />}
    </div>
  )
}

export function CanvasToolbar({ actions }: { actions: ToolbarActions }) {
  const moreOpen = useSignal(false)
  const paletteOpen = useSignal(false)
  const confirmClear = useSignal(false)
  const moreRef = useRef<HTMLDivElement>(null)
  const paletteRef = useRef<HTMLDivElement>(null)
  const colorMoreRef = useRef<HTMLButtonElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  const customRef = useRef<HTMLInputElement>(null)
  const initialColor = useRef(color.peek()).current // uncontrolled; synced when the palette opens
  /** The system colour window is open: keep the palette (and its input) in place meanwhile. */
  const picking = useRef(false)
  const counts = inkCounts.value

  useEffect(() => {
    if (!counts.hasAny) confirmClear.value = false
  }, [counts.hasAny])

  useEffect(() => {
    const close = (e: PointerEvent) => {
      const t = e.target as Node
      if (moreOpen.value && !moreRef.current?.contains(t)) {
        moreOpen.value = false
        confirmClear.value = false
      }
      if (paletteOpen.value && !paletteRef.current?.contains(t)) {
        // The first click back on the page after the colour window may only dismiss that
        // window; ignore it once, then close as usual.
        if (picking.current) picking.current = false
        else paletteOpen.value = false
      }
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      moreOpen.value = false
      if (paletteOpen.value && paletteRef.current?.contains(document.activeElement)) {
        colorMoreRef.current?.focus() // focus was inside the palette, which hides
      }
      paletteOpen.value = false
      confirmClear.value = false
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', esc)
    }
  }, [])

  const pickColor = (hex: string) => {
    color.value = hex
    if (tool.value !== 'pen') tool.value = 'pen'
  }

  return (
    <div class="toolbar glass" role="toolbar" aria-label="Drawing tools" data-testid="toolbar">
      <ToolButton kind="pen" icon="pen" label="Pen" keyHint="B" />
      <EraserButton />
      <ToolButton kind="hand" icon="hand" label="Move canvas" keyHint="H or hold Space" />
      <span class="tb-sep" aria-hidden="true" />
      <div class="tb-colors" role="radiogroup" aria-label="Colour">
        {quickColors.map(([name, hex]) => (
          <button
            key={hex}
            type="button"
            role="radio"
            aria-checked={color.value === hex}
            aria-label={name}
            title={name}
            class={'swatch' + (color.value === hex ? ' active' : '')}
            style={{ '--swatch': inkOnPaper(hex, theme.value === 'dark') }}
            data-testid={`color-${hex.slice(1)}`}
            onClick={() => pickColor(hex)}
          />
        ))}
        <div class="tb-anchor" ref={paletteRef}>
          <button
            type="button"
            class={
              'swatch more' + (quickColors.some(([, h]) => h === color.value) ? '' : ' active')
            }
            style={{ '--swatch': inkOnPaper(color.value, theme.value === 'dark') }}
            aria-label="More colours"
            aria-expanded={paletteOpen.value}
            title="More colours"
            ref={colorMoreRef}
            data-testid="color-more"
            onClick={() => {
              const open = !paletteOpen.value
              // Uncontrolled input: sync it on open, never while the system picker is showing.
              if (open && customRef.current) customRef.current.value = color.value
              paletteOpen.value = open
            }}
          />
          {/* Always mounted (hidden when closed): unmounting or re-rendering the colour input
              closes the browser's colour window mid-pick. */}
          <div class="popover glass palette" data-testid="palette" hidden={!paletteOpen.value}>
            {presetColors.map(([name, hex], i) => (
              <button
                key={hex}
                type="button"
                aria-label={name}
                title={name}
                class={
                  'swatch' +
                  (i < quickColors.length ? ' quick' : '') +
                  (color.value === hex ? ' active' : '')
                }
                style={{ '--swatch': inkOnPaper(hex, theme.value === 'dark') }}
                onClick={() => {
                  pickColor(hex)
                  paletteOpen.value = false
                  colorMoreRef.current?.focus() // the picked swatch hides with the palette
                }}
              />
            ))}
            <div class="palette-widths" role="radiogroup" aria-label="Stroke width">
              {widthLabels.map(([idx, short, long]) => (
                <button
                  key={idx}
                  type="button"
                  role="radio"
                  aria-checked={width.value === idx}
                  aria-label={long}
                  class={'tb-btn width' + (width.value === idx ? ' active' : '')}
                  data-testid={`palette-width-${short.toLowerCase()}`}
                  onClick={() => (width.value = idx)}
                >
                  <span class={'width-dot w' + idx} aria-hidden="true" />
                </button>
              ))}
            </div>
            <label class="custom-color">
              <span>Custom</span>
              <input
                type="color"
                ref={customRef}
                defaultValue={initialColor}
                data-testid="color-custom"
                onClick={() => (picking.current = true)}
                onInput={(e) => pickColor(e.currentTarget.value)}
                onChange={(e) => {
                  picking.current = false
                  pickColor(e.currentTarget.value)
                }}
                onBlur={() => {
                  // A native colour window blurs the page too: that is not the end of picking.
                  if (document.hasFocus()) picking.current = false
                }}
              />
            </label>
          </div>
        </div>
      </div>
      <span class="tb-sep" aria-hidden="true" />
      <div class="tb-widths" role="radiogroup" aria-label="Stroke width">
        {widthLabels.map(([idx, short, long]) => (
          <button
            key={idx}
            type="button"
            role="radio"
            aria-checked={width.value === idx}
            aria-label={long}
            title={long}
            class={'tb-btn width' + (width.value === idx ? ' active' : '')}
            data-testid={`width-${short.toLowerCase()}`}
            onClick={() => (width.value = idx)}
          >
            <span class={'width-dot w' + idx} aria-hidden="true" />
          </button>
        ))}
      </div>
      <span class="tb-sep" aria-hidden="true" />
      <button
        type="button"
        class="tb-btn"
        aria-label="Undo"
        title="Undo (⌘Z)"
        disabled={!counts.hasUndo}
        data-testid="undo"
        onClick={actions.undo}
      >
        <Icon name="undo" />
      </button>
      <button
        type="button"
        class="tb-btn"
        aria-label="Redo"
        title="Redo (⇧⌘Z)"
        disabled={!counts.hasRedo}
        data-testid="redo"
        onClick={actions.redo}
      >
        <Icon name="redo" />
      </button>
      <div class="tb-anchor" ref={moreRef}>
        <button
          type="button"
          class="tb-btn"
          aria-label="More canvas actions"
          aria-expanded={moreOpen.value}
          title="More"
          ref={moreButtonRef}
          data-testid="canvas-more"
          onClick={() => {
            moreOpen.value = !moreOpen.value
            confirmClear.value = false
          }}
        >
          <Icon name="more" />
        </button>
        {moreOpen.value && (
          <div class="popover glass menu" role="menu" data-testid="canvas-menu">
            <button
              type="button"
              role="menuitem"
              disabled={!counts.hasMine}
              data-testid="clear-mine"
              onClick={() => {
                actions.clearMine()
                moreOpen.value = false
              }}
            >
              <Icon name="trash" size={18} /> Clear my drawing
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!counts.hasAny}
              data-testid="save-png"
              onClick={() => {
                actions.savePng()
                moreOpen.value = false
              }}
            >
              <Icon name="download" size={18} /> Save as PNG
            </button>
            <button
              type="button"
              role="menuitem"
              class={'danger' + (confirmClear.value ? ' confirming' : '')}
              disabled={!counts.hasAny}
              data-testid="clear-all"
              onClick={() => {
                if (!confirmClear.value) {
                  confirmClear.value = true
                  return
                }
                actions.clearAll()
                confirmClear.value = false
                moreOpen.value = false
              }}
            >
              <Icon name="trash" size={18} />
              {confirmClear.value ? 'Tap again to clear for everyone' : 'Clear for everyone…'}
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="shortcuts-open"
              onClick={() => {
                moreOpen.value = false
                openShortcuts(moreButtonRef.current) // the menu item unmounts with the menu
              }}
            >
              <span class="kbd-icon" aria-hidden="true">
                ?
              </span>{' '}
              Keyboard shortcuts
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
