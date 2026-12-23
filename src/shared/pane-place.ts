// Putting a tab in a chosen pane of the split view: the names of the panes, which pane (or edge of a single pane) a point is over, and the new
// order of the shown tabs. Pure (no page, no Electron), so the quick test can run it. Type imports only.
import { SPLIT_CELLS, type Split } from './session.ts'

/**
 * What the panes of a layout are called, in reading order (left to right, top to bottom): this is also the number the keyboard uses
 * (Ctrl+Alt+1 is the first name, Ctrl+Alt+2 the second...).
 */
export function paneNames(mode: Split): string[] {
  switch (mode) {
    case 'cols2':
      return ['Left', 'Right']
    case 'rows2':
      return ['Top', 'Bottom']
    case 'cols3':
      return ['Left', 'Middle', 'Right']
    case 'grid4':
      return ['Top left', 'Top right', 'Bottom left', 'Bottom right']
    default:
      return ['Pane']
  }
}

/** The number of panes of a layout. */
export const paneCount = (mode: Split): number => SPLIT_CELLS[mode]

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/** The index of the box the point is in, or -1. (A point on the line between two boxes goes to the one after it.) */
export function cellAt(boxes: Box[], x: number, y: number): number {
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!
    if (x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height) return i
  }
  return -1
}

export type Edge = 'left' | 'right' | 'top' | 'bottom'

/** How much of a single pane's width and height, at each edge, drops a tab as "split on that side". */
export const EDGE_FRACTION = 0.25

/** The edge zone (the outer quarter) the point is in, or null in the middle or outside. In a corner the nearer edge, by its share of the size, wins. */
export function edgeZoneAt(box: Box, x: number, y: number, fraction = EDGE_FRACTION): Edge | null {
  if (box.width <= 0 || box.height <= 0) return null
  const fx = (x - box.left) / box.width
  const fy = (y - box.top) / box.height
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null
  const candidates = [
    { edge: 'left' as Edge, d: fx },
    { edge: 'right' as Edge, d: 1 - fx },
    { edge: 'top' as Edge, d: fy },
    { edge: 'bottom' as Edge, d: 1 - fy }
  ].filter((c) => c.d < fraction)
  if (!candidates.length) return null
  return candidates.reduce((a, b) => (b.d < a.d ? b : a)).edge
}

/** The layout an edge drop on a single pane makes, and whether the dropped tab comes first (left or top) or second. */
export function splitForEdge(edge: Edge): { mode: Split; first: boolean } {
  return { mode: edge === 'left' || edge === 'right' ? 'cols2' : 'rows2', first: edge === 'left' || edge === 'top' }
}

/** What the tab is called in the menu that puts it in a layout's panes from a single pane: the layout it makes. */
export function edgeLabel(edge: Edge): string {
  return { left: 'Left (split in two columns)', right: 'Right (split in two columns)', top: 'Top (split in two rows)', bottom: 'Bottom (split in two rows)' }[edge]
}

/**
 * The shown tabs after `tab` is put in pane `cell` (0-based, reading order) of a layout with `cells` panes.
 * - A tab already shown in another pane swaps places with the tab that is in `cell`.
 * - A tab that is not shown takes the place of the one in `cell` (that one is hidden again).
 * - A pane that has no tab yet (`cell` past the end) is filled by the next free place: the shown list has no gaps.
 * `shown` is not changed.
 */
export function placeTab<T>(shown: readonly T[], tab: T, cell: number, cells: number): T[] {
  const out = [...shown]
  const target = Math.max(0, Math.min(Math.floor(cell), cells - 1))
  const from = out.indexOf(tab)
  if (from >= 0) {
    const to = Math.min(target, out.length - 1)
    ;[out[from], out[to]] = [out[to]!, out[from]!]
    return out
  }
  if (target < out.length) out[target] = tab
  else out.push(tab)
  return out.slice(0, cells)
}

/** Swaps the tabs of two panes (a pane without a tab cannot be swapped with: nothing changes). */
export function swapCells<T>(shown: readonly T[], a: number, b: number): T[] {
  const out = [...shown]
  if (a === b || a < 0 || b < 0 || a >= out.length || b >= out.length) return out
  ;[out[a], out[b]] = [out[b]!, out[a]!]
  return out
}
