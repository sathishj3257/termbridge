// Where the host list and the file panel sit: docked to the left or right edge, or floating over the window.
// Pure (no page, no Electron), so the quick test can check what is saved and how a rectangle is kept inside the window.

export type DockSide = 'left' | 'right' | 'float'
export const DOCK_SIDES: readonly DockSide[] = ['left', 'right', 'float']

/** A floating panel's place and size, in window (client) pixels. */
export interface FloatRect {
  x: number
  y: number
  width: number
  height: number
}

/** A floating panel is never smaller than this, so its title bar and a few rows always show. */
export const FLOAT_MIN_WIDTH = 180
export const FLOAT_MIN_HEIGHT = 140

/** A saved value can be no more than this, whatever the window: a damaged value must not make the page unusable. */
const SAVED_MAX = 8000

export const HOSTS_FLOAT_DEFAULT: FloatRect = { x: 48, y: 96, width: 260, height: 420 }
export const FILES_FLOAT_DEFAULT: FloatRect = { x: 320, y: 110, width: 320, height: 400 }

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

export function isDockSide(v: unknown): v is DockSide {
  return typeof v === 'string' && (DOCK_SIDES as readonly string[]).includes(v)
}

/** A side read back from the saved settings: one of the three, else `fallback`. */
export function tidyDockSide(v: unknown, fallback: DockSide = 'left'): DockSide {
  return isDockSide(v) ? v : fallback
}

/**
 * A rectangle read back from the saved settings. The window is not known here, so only absolute limits apply:
 * a part that is not a number goes back to the default's, a size under the minimum becomes the minimum, and
 * nothing is negative or beyond SAVED_MAX. (`clampFloatRect` fits it to the window when it is shown.)
 */
export function tidyFloatRect(raw: unknown, fallback: FloatRect): FloatRect {
  const o = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const part = (v: unknown, def: number, min: number): number => (finite(v) ? Math.round(Math.min(Math.max(v, min), SAVED_MAX)) : def)
  return {
    x: part(o['x'], fallback.x, 0),
    y: part(o['y'], fallback.y, 0),
    width: part(o['width'], fallback.width, FLOAT_MIN_WIDTH),
    height: part(o['height'], fallback.height, FLOAT_MIN_HEIGHT)
  }
}

export function sameFloatRect(a: FloatRect, b: FloatRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/**
 * The rectangle kept inside a window `areaWidth` x `areaHeight` px: no larger than the window (but never under the minimum size,
 * so a tiny window shows a panel that sticks out rather than an unusable one), and moved until it is all inside.
 */
export function clampFloatRect(r: FloatRect, areaWidth: number, areaHeight: number): FloatRect {
  const w = finite(areaWidth) ? areaWidth : 0
  const h = finite(areaHeight) ? areaHeight : 0
  const width = Math.round(Math.min(Math.max(finite(r.width) ? r.width : FLOAT_MIN_WIDTH, FLOAT_MIN_WIDTH), Math.max(FLOAT_MIN_WIDTH, w)))
  const height = Math.round(Math.min(Math.max(finite(r.height) ? r.height : FLOAT_MIN_HEIGHT, FLOAT_MIN_HEIGHT), Math.max(FLOAT_MIN_HEIGHT, h)))
  const x = Math.round(Math.min(Math.max(finite(r.x) ? r.x : 0, 0), Math.max(0, w - width)))
  const y = Math.round(Math.min(Math.max(finite(r.y) ? r.y : 0, 0), Math.max(0, h - height)))
  return { x, y, width, height }
}

/** The width of a drop zone at a left or right edge of an area `areaWidth` px wide: a fifth of it, between 80 and 200 px. */
export function dropZoneWidth(areaWidth: number): number {
  return Math.round(Math.min(200, Math.max(80, areaWidth * 0.2)))
}

/**
 * Which side a pointer at `x` over an area `left`..`left + width` is in the drop zone of, or null in the middle.
 */
export function dropZoneAt(x: number, left: number, width: number): 'left' | 'right' | null {
  const zone = dropZoneWidth(width)
  if (x >= left && x < left + zone) return 'left'
  if (x > left + width - zone && x <= left + width) return 'right'
  return null
}
