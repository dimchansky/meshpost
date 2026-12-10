// Pure layout for the stage's grid: how many columns fit `count` 16:9 tiles largest into a box.
// No DOM (unit-tested in test/stage-layout.test.ts).

export interface GridFit {
  readonly columns: number
  readonly rows: number
  /** Tile size in CSS pixels (16:9), 0 when nothing fits. */
  readonly width: number
  readonly height: number
}

/**
 * The column count that makes `count` equal 16:9 tiles the largest inside `width` × `height`
 * with `gap` between them. Ties go to fewer columns (taller rows read better on phones).
 */
export function fitGrid(count: number, width: number, height: number, gap: number): GridFit {
  const empty = { columns: 1, rows: Math.max(1, count), width: 0, height: 0 }
  if (count <= 0 || !(width > 0) || !(height > 0)) return empty
  let best: GridFit = empty
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns)
    const cellW = (width - gap * (columns - 1)) / columns
    const cellH = (height - gap * (rows - 1)) / rows
    if (cellW <= 0 || cellH <= 0) continue
    const tileW = Math.min(cellW, (cellH * 16) / 9)
    if (tileW > best.width + 0.5) {
      best = { columns, rows, width: Math.floor(tileW), height: Math.floor((tileW * 9) / 16) }
    }
  }
  return best
}
