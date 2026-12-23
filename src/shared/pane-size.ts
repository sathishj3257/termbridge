// The sizes the user can drag: the host list, the file panel and the lines between panes in split view.
// Pure (no page, no Electron), so the quick test can check the limits and what is saved.
import type { Split } from './session.ts'

/** The host list: 160 px at least, half the window at most. */
export const HOSTS_MIN = 160
export const HOSTS_DEFAULT = 240
export const HOSTS_MAX_FRACTION = 0.5

/** The file panel (one width for every tab): 180 px at least, 60 % of the tab's area at most. */
export const FILES_MIN = 180
export const FILES_DEFAULT = 300
export const FILES_MAX_FRACTION = 0.6

/** A saved width can be no more than this, whatever the window: a damaged value must not make the page unusable. */
const SAVED_MAX = 4000

/** Smallest share of a split view's width or height a pane may keep. */
export const MIN_PANE = 0.15

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** `v` rounded and kept between `min` and `max` (`max` is never below `min`: a very narrow window keeps the minimum). */
function between(v: number, min: number, max: number): number {
  return Math.round(Math.min(Math.max(v, min), Math.max(min, max)))
}

/** A width read back from the saved settings: a number in range, else the default. The window is not known yet, so only the absolute limits apply. */
export function tidyWidth(v: unknown, min: number, fallback: number): number {
  return finite(v) ? between(v, min, SAVED_MAX) : fallback
}

/** The host list width that fits a window `windowWidth` px wide. */
export function clampHostsWidth(px: number, windowWidth: number): number {
  return between(px, HOSTS_MIN, windowWidth * HOSTS_MAX_FRACTION)
}

/** The file panel width that fits a tab area `areaWidth` px wide. */
export function clampFilesWidth(px: number, areaWidth: number): number {
  return between(px, FILES_MIN, areaWidth * FILES_MAX_FRACTION)
}

// ---------------------------------------------------------------- split view

/**
 * Where the lines between panes are, as fractions (0 to 1) of the width or height of the area.
 * `col`: the vertical line of the 2-column and 2 x 2 layouts; `row`: the horizontal line of the 2-row and 2 x 2 layouts;
 * `col3`: the two vertical lines of the 3-column layout.
 */
export interface SplitSizes {
  col: number
  row: number
  col3: [number, number]
}

// Written to 4 places like every saved size, so a layout dragged back to its default compares equal to it.
export const DEFAULT_SPLIT: SplitSizes = { col: 0.5, row: 0.5, col3: [0.3333, 0.6667] }

/** One line a layout has: the first vertical line, the second vertical line (3 columns) or the horizontal line. */
export type Line = 'col' | 'col2' | 'row'

/** The lines each layout has. */
export function linesOf(mode: Split): Line[] {
  switch (mode) {
    case 'cols2':
      return ['col']
    case 'rows2':
      return ['row']
    case 'cols3':
      return ['col', 'col2']
    case 'grid4':
      return ['col', 'row']
    default:
      return []
  }
}

const round4 = (v: number): number => Math.round(v * 10000) / 10000
const inRange = (v: unknown): v is number => finite(v) && v >= MIN_PANE && v <= 1 - MIN_PANE

/** The sizes from untrusted text (settings, the session file, a page report): a part that is not a sensible fraction goes back to its default. */
export function tidySplitSizes(raw: unknown): SplitSizes {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const c3 = Array.isArray(o['col3']) ? o['col3'] : []
  const [a, b] = c3
  const threeOk = inRange(a) && inRange(b) && b - a >= MIN_PANE - 1e-9
  return {
    col: inRange(o['col']) ? round4(o['col']) : DEFAULT_SPLIT.col,
    row: inRange(o['row']) ? round4(o['row']) : DEFAULT_SPLIT.row,
    col3: threeOk ? [round4(a), round4(b)] : [DEFAULT_SPLIT.col3[0], DEFAULT_SPLIT.col3[1]]
  }
}

export function sameSplitSizes(a: SplitSizes, b: SplitSizes): boolean {
  return a.col === b.col && a.row === b.row && a.col3[0] === b.col3[0] && a.col3[1] === b.col3[1]
}

/** The position of a line (0 to 1) in this layout. */
export function lineAt(sizes: SplitSizes, mode: Split, line: Line): number {
  if (line === 'row') return sizes.row
  if (mode === 'cols3') return line === 'col' ? sizes.col3[0] : sizes.col3[1]
  return sizes.col
}

/** The sizes with one line moved to `to` (a fraction), kept so that every pane keeps at least MIN_PANE of the area. */
export function moveLine(sizes: SplitSizes, mode: Split, line: Line, to: number): SplitSizes {
  const at = finite(to) ? to : 0.5
  const clamp = (lo: number, hi: number): number => round4(Math.min(Math.max(at, lo), Math.max(lo, hi)))
  const out: SplitSizes = { ...sizes, col3: [sizes.col3[0], sizes.col3[1]] }
  if (line === 'row') out.row = clamp(MIN_PANE, 1 - MIN_PANE)
  else if (mode !== 'cols3') out.col = clamp(MIN_PANE, 1 - MIN_PANE)
  else if (line === 'col') out.col3[0] = clamp(MIN_PANE, sizes.col3[1] - MIN_PANE)
  else out.col3[1] = clamp(sizes.col3[0] + MIN_PANE, 1 - MIN_PANE)
  return out
}

/** The sizes with one line back at its default place (a double-click on it). */
export function resetLine(sizes: SplitSizes, mode: Split, line: Line): SplitSizes {
  return moveLine(sizes, mode, line, lineAt(DEFAULT_SPLIT, mode, line))
}

/** The grid tracks of a layout, for `grid-template-columns` and `grid-template-rows`: fractions of the free space, so the 1 px gaps stay exact. */
export function gridTracks(sizes: SplitSizes, mode: Split): { columns: string; rows: string } {
  const tracks = (cuts: number[]): string => {
    const edges = [0, ...cuts, 1]
    return edges
      .slice(1)
      .map((e, i) => `minmax(0, ${((e - edges[i]!) * 1000).toFixed(1)}fr)`)
      .join(' ')
  }
  const cols = mode === 'cols3' ? [...sizes.col3] : mode === 'cols2' || mode === 'grid4' ? [sizes.col] : []
  const rows = mode === 'rows2' || mode === 'grid4' ? [sizes.row] : []
  return { columns: tracks(cols), rows: tracks(rows) }
}
