// How big the toolbar, the icons and the menu text are (Settings -> Appearance).
// Pure, so the quick test can check the choices and what is written to the page without Electron.

export const TOOLBAR_SIZES = ['small', 'medium', 'large'] as const
export type ToolbarSize = (typeof TOOLBAR_SIZES)[number]
export const DEFAULT_TOOLBAR: ToolbarSize = 'medium'

/** The icon sizes on offer, in px. 16 is the default. */
export const ICON_SIZES = [14, 16, 20, 24, 32] as const
export const DEFAULT_ICON = 16

export const MENU_FONT_MIN = 11
export const MENU_FONT_MAX = 20
/** The size the menus always had (the window text size). */
export const DEFAULT_MENU_FONT = 13

export function isToolbarSize(v: unknown): v is ToolbarSize {
  return typeof v === 'string' && (TOOLBAR_SIZES as readonly string[]).includes(v)
}

/** A saved icon size, or the default when it is not one of the offered sizes. */
export function tidyIconSize(v: unknown): number {
  return typeof v === 'number' && (ICON_SIZES as readonly number[]).includes(v) ? v : DEFAULT_ICON
}

/** A saved menu font size: rounded and kept inside the range; anything that is not a number gives the default. */
export function tidyMenuFont(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_MENU_FONT
  return Math.min(MENU_FONT_MAX, Math.max(MENU_FONT_MIN, Math.round(v)))
}

// Medium is the look the toolbar always had.
const BAR: Record<ToolbarSize, { h: number; button: number; pad: number; tabPad: number; label: number }> = {
  small: { h: 28, button: 22, pad: 5, tabPad: 4, label: 10 },
  medium: { h: 34, button: 26, pad: 7, tabPad: 7, label: 11 },
  large: { h: 44, button: 34, pad: 10, tabPad: 11, label: 12 }
}

/** The CSS variables (name without "--") that style.css uses for all sizes in the bar, the icons and the menus. */
export function barVars(size: ToolbarSize, icon: number, menuFont: number): Record<string, string> {
  const b = BAR[size]
  return {
    'tb-h': `${b.h}px`,
    'tb-btn-h': `${b.button}px`,
    'tb-pad': `${b.pad}px`,
    'tab-pad-y': `${b.tabPad}px`,
    'tb-label': `${b.label}px`,
    icon: `${icon}px`,
    'menu-font': `${menuFont}px`,
    'menu-hint': `${Math.max(10, menuFont - 2)}px`
  }
}
