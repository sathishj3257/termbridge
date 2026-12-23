// The colours of the whole window (toolbar, host list, tab bar, dialogs...) worked out from the terminal's
// background and foreground, so a colour scheme restyles everything, not only the terminal.
// Pure, so the quick test can check the contrast of every built-in scheme without Electron.

export type Rgb = [number, number, number]

export function hexToRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1, 7), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function rgbToHex([r, g, b]: Rgb): string {
  const part = (v: number): string => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')
  return `#${part(r)}${part(g)}${part(b)}`
}

/** `amount` 0 is `a`, 1 is `b`. */
export function mix(a: string, b: string, amount: number): string {
  const [x, y] = [hexToRgb(a), hexToRgb(b)]
  return rgbToHex([0, 1, 2].map((i) => x[i]! + (y[i]! - x[i]!) * amount) as Rgb)
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as Rgb
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG contrast ratio, 1 (none) to 21 (black on white). */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

/** Light backgrounds: black text has the better contrast on them than white text. */
export function isLight(background: string): boolean {
  return luminance(background) > 0.179
}

/** `color`, moved towards black (on a light background) or white (on a dark one) until it reads on every one of `backgrounds`. */
export function readable(color: string, backgrounds: string[], ratio: number, light: boolean): string {
  const target = light ? '#000000' : '#ffffff'
  for (let t = 0; t <= 1.0001; t += 0.05) {
    const c = mix(color, target, Math.min(1, t))
    if (backgrounds.every((bg) => contrast(c, bg) >= ratio)) return c
  }
  return target
}

/** The first of the two that reads best on `background`. */
export function bestOn(background: string, a: string, b: string): string {
  return contrast(a, background) >= contrast(b, background) ? a : b
}

export interface ChromeColors {
  /** CSS custom properties for the window (or one pane), by name without the leading "--". */
  vars: Record<string, string>
  /** For the CSS `color-scheme`, so native controls and scrollbars match. */
  scheme: 'light' | 'dark'
}

/**
 * --bg is the terminal background itself (the gaps and padding around a terminal must be the same colour); the panels step
 * towards the foreground by fixed amounts. Text and the dim text are pushed to a minimum contrast of 4.5 and 3.5 on the
 * brightest panel; the signal colours (accent, ok, warn, bad...) are chosen for the kind of background and pushed to 3.
 */
export function chromeColors(background: string, foreground: string): ChromeColors {
  const light = isLight(background)
  const panel = mix(background, foreground, 0.05)
  const panel2 = mix(background, foreground, 0.1)
  const line = mix(background, foreground, 0.18)
  const surfaces = [background, panel, panel2]
  const text = readable(foreground, surfaces, 4.5, light)
  const dim = readable(mix(background, text, 0.55), surfaces, 3.5, light)
  const signal = (dark: string, onLight: string): string => readable(light ? onLight : dark, surfaces, 3, light)
  const accent = signal('#4c9aff', '#0969da')
  return {
    scheme: light ? 'light' : 'dark',
    vars: {
      bg: background,
      panel,
      'panel-2': panel2,
      line,
      text,
      dim,
      accent,
      'on-accent': bestOn(accent, '#08111f', '#ffffff'),
      ok: signal('#3fb950', '#1a7f37'),
      warn: signal('#d29922', '#9a6700'),
      bad: signal('#f85149', '#cf222e'),
      macro: signal('#e8890c', '#b35900'),
      multi: signal('#e0a030', '#9a6700')
    }
  }
}

// ---------------------------------------------------------------- one panel with a colour of its own

const PANEL_HEX = /^#[0-9a-f]{6}$/i

/** A panel colour from saved settings: `#rrggbb` in lower case, or '' (= the same as the window) for anything else. */
export function tidyPanelColor(raw: unknown): string {
  return typeof raw === 'string' && PANEL_HEX.test(raw) ? raw.toLowerCase() : ''
}

/**
 * The colours of one panel (the host list, a file panel) whose background was chosen on its own: the same kind of derivation as the
 * window's, so text, dim text, lines, hover and the signal colours keep their contrast on it. The window's foreground is kept
 * when it reads well on the new background (a Dracula window with a slightly different panel stays Dracula-coloured); otherwise
 * plain dark or light text is used. `--panel` is the chosen colour itself (the panels paint it); `--bg` (the input boxes in the
 * panel) steps away from the text colour, and so does the hover colour when a step towards the text would leave the text under 4.5
 * (a mid-bright red or grey has little room on either side).
 */
export function panelColors(background: string, windowForeground: string): ChromeColors {
  const light = isLight(background)
  const opposite = light ? '#ffffff' : '#000000'
  const foreground = contrast(windowForeground, background) >= 7 ? windowForeground : light ? '#1f2328' : '#e6e8ec'
  const base = chromeColors(background, foreground)
  const input = mix(background, opposite, 0.35)
  let hover = mix(background, foreground, 0.1)
  let text = readable(foreground, [background, input, hover], 4.5, light)
  if (contrast(text, hover) < 4.5) {
    hover = mix(background, opposite, 0.1)
    text = readable(foreground, [background, input, hover], 4.5, light)
  }
  const surfaces = [background, input, hover]
  const dim = readable(mix(background, text, 0.55), surfaces, 3.5, light)
  const signal = (name: string): string => readable(base.vars[name]!, surfaces, 3, light)
  const accent = signal('accent')
  return {
    scheme: base.scheme,
    vars: {
      ...base.vars,
      bg: input,
      panel: background,
      'panel-2': hover,
      text,
      dim,
      accent,
      'on-accent': bestOn(accent, '#08111f', '#ffffff'),
      ok: signal('ok'),
      warn: signal('warn'),
      bad: signal('bad'),
      macro: signal('macro'),
      multi: signal('multi')
    }
  }
}
