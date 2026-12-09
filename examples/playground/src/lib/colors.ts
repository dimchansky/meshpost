// Stable per-person colours: hashed from the verified device identity when known, so a person
// keeps their colour across reconnects, else from the session peer id.

const light = ['#1d4ed8', '#6d28d9', '#be185d', '#b45309', '#0e7490', '#4338ca', '#15803d']
const dark = ['#7cc0ff', '#c4b5fd', '#f9a8d4', '#fdba74', '#5eead4', '#a5b4fc', '#86efac']

export function colorForKey(key: string, theme: 'light' | 'dark'): string {
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  const palette = theme === 'dark' ? dark : light
  return palette[hash % palette.length]!
}

// ---- ink on dark paper --------------------------------------------------------------------

/** The dark paper colour (kept in step with `--paper` in tokens.css). */
export const darkPaper = '#1c1c21'

function channels(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) return null
  const n = parseInt(m[1]!, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

const toHex = (rgb: number[]) =>
  '#' +
  rgb
    .map((c) =>
      Math.round(Math.min(255, Math.max(0, c)))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')

/**
 * How an ink colour is shown on the current paper. Light paper: unchanged. Dark paper: colours
 * that would be hard to see (contrast under 3:1, e.g. Ink and Graphite) are shown with their
 * lightness flipped, keeping hue and saturation, the way dark-mode notes show black ink as light.
 * Flipped lightness is capped at 86% so Ink stays distinguishable from White.
 * Only the display changes: strokes keep the colour that was picked, so peers and PNG export
 * agree whatever theme each person uses.
 */
export function inkOnPaper(hex: string, dark: boolean): string {
  if (!dark) return hex
  const rgb = channels(hex)
  if (!rgb) return hex
  const paper = luminance(channels(darkPaper)!)
  if ((luminance(rgb) + 0.05) / (paper + 0.05) >= 3) return hex
  // Flip HSL lightness: L' = 1 - L, same hue and saturation.
  const [r, g, b] = rgb.map((c) => c / 255) as [number, number, number]
  const lightness = (Math.max(r, g, b) + Math.min(r, g, b)) / 2
  const target = Math.min(1 - lightness, 0.86)
  const shift = target - lightness // the same shift on every channel keeps chroma (max - min)
  return toHex([r, g, b].map((c) => (c + shift) * 255))
}
