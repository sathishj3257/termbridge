// How a terminal looks: its colours (a scheme) and its font. Set globally in Settings and overridable per host.
// Pure, so the main process (which checks what a host file holds) and the quick test use the same code as the page.
import { DEFAULT_CHARSET, isCharset, type Charset } from './charset.ts'

export const CURSOR_STYLES = ['block', 'underline', 'bar'] as const
export type CursorStyle = (typeof CURSOR_STYLES)[number]

/** The 16 colours in xterm's order: the eight normal ones, then the eight bright ones. */
export const ANSI_NAMES = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'] as const

export interface TermColors {
  background: string
  foreground: string
  cursor: string
  selection: string
  /** 16 entries, black to white, then the bright versions. */
  ansi: string[]
  cursorStyle: CursorStyle
  cursorBlink: boolean
  /** Bold text is drawn in the bright version of its colour. */
  boldBright: boolean
}

export interface TermFont {
  family: string
  size: number
  /** Normal text is drawn bold. */
  bold: boolean
  ligatures: boolean
  charset: Charset
  /** The terminal keeps `cols` x `rows` instead of fitting its pane. */
  fixed: boolean
  cols: number
  rows: number
}

export const FONT_MIN = 8
export const FONT_MAX = 40
export const COLS_MIN = 20
export const COLS_MAX = 500
export const ROWS_MIN = 5
export const ROWS_MAX = 200

export const DEFAULT_FONT: TermFont = {
  family: 'Cascadia Mono',
  size: 14,
  bold: false,
  ligatures: true,
  charset: DEFAULT_CHARSET,
  fixed: false,
  cols: 80,
  rows: 24
}

export interface Scheme {
  id: string
  label: string
  colors: TermColors
}

export interface UserScheme {
  name: string
  colors: TermColors
}

// ---------------------------------------------------------------- the schemes

/** xterm.js's own default colours (the Tango palette): what the Dark and Black schemes always used. */
const TANGO = [
  '#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf',
  '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'
]

function scheme(id: string, label: string, background: string, foreground: string, cursor: string, selection: string, ansi: string[]): Scheme {
  return { id, label, colors: { background, foreground, cursor, selection, ansi, cursorStyle: 'block', cursorBlink: true, boldBright: true } }
}

/** The first four are the schemes of 0.13 and before (ids unchanged); the rest are widely used, freely licensed palettes. */
export const BUILTIN_SCHEMES: Scheme[] = [
  scheme('dark', 'Dark', '#14161b', '#d7dae0', '#ffffff', '#3a5f95', TANGO),
  scheme('black', 'Black', '#000000', '#e5e5e5', '#ffffff', '#4a6fa5', TANGO),
  scheme('solarized', 'Solarized dark', '#002b36', '#93a1a1', '#93a1a1', '#0d5263', [
    '#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5',
    '#586e75', '#cb4b16', '#93a1a1', '#839496', '#6c9ec1', '#6c71c4', '#93a1a1', '#fdf6e3'
  ]),
  scheme('light', 'Light', '#ffffff', '#1f2328', '#1f2328', '#b6d5ff', [
    '#24292f', '#cf222e', '#116329', '#7d4e00', '#0969da', '#8250df', '#1b7c83', '#6e7781',
    '#57606a', '#a40e26', '#1a7f37', '#633c01', '#218bff', '#a475f9', '#3192aa', '#8c959f'
  ]),
  // Windows Terminal's default scheme (MIT licence).
  scheme('campbell', 'Campbell', '#0c0c0c', '#cccccc', '#ffffff', '#264f78', [
    '#0c0c0c', '#c50f1f', '#13a10e', '#c19c00', '#0037da', '#881798', '#3a96dd', '#cccccc',
    '#767676', '#e74856', '#16c60c', '#f9f1a5', '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2'
  ]),
  scheme('tango', 'Tango dark', '#2e3436', '#d3d7cf', '#d3d7cf', '#4a6a8a', TANGO),
  scheme('dracula', 'Dracula', '#282a36', '#f8f8f2', '#f8f8f2', '#44475a', [
    '#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2',
    '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff'
  ]),
  scheme('gruvbox', 'Gruvbox dark', '#282828', '#ebdbb2', '#ebdbb2', '#504945', [
    '#282828', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984',
    '#928374', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2'
  ]),
  scheme('onehalflight', 'One Half Light', '#fafafa', '#383a42', '#4f525d', '#bfceff', [
    '#383a42', '#e45649', '#50a14f', '#c18401', '#0184bc', '#a626a4', '#0997b3', '#fafafa',
    '#4f525e', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff'
  ])
]

export const DEFAULT_COLORS: TermColors = BUILTIN_SCHEMES[0]!.colors

// ---------------------------------------------------------------- checking what a file holds

const HEX = /^#[0-9a-f]{6}$/i

function hex(value: unknown): string | undefined {
  return typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : undefined
}

/** A full colour set, or undefined when anything in it is not valid (a half-valid set is never guessed at). */
export function tidyColors(raw: unknown): TermColors | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const [background, foreground, cursor, selection] = [r['background'], r['foreground'], r['cursor'], r['selection']].map(hex)
  if (!background || !foreground || !cursor || !selection) return undefined
  if (!Array.isArray(r['ansi']) || r['ansi'].length !== 16) return undefined
  const ansi = r['ansi'].map(hex)
  if (ansi.some((c) => !c)) return undefined
  const style = CURSOR_STYLES.find((s) => s === r['cursorStyle'])
  if (!style || typeof r['cursorBlink'] !== 'boolean' || typeof r['boldBright'] !== 'boolean') return undefined
  return { background, foreground, cursor, selection, ansi: ansi as string[], cursorStyle: style, cursorBlink: r['cursorBlink'], boldBright: r['boldBright'] }
}

/** A font family name that is safe to put in a CSS font stack (no quotes, braces or control characters). */
export function tidyFamily(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const name = raw.trim()
  return name && name.length <= 80 && !/['"\\{};<>\u0000-\u001f\u007f]/.test(name) ? name : undefined
}

function whole(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined
}

/** A full font set, or undefined when anything in it is not valid. */
export function tidyFont(raw: unknown): TermFont | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const family = tidyFamily(r['family'])
  const size = whole(r['size'], FONT_MIN, FONT_MAX)
  const cols = whole(r['cols'], COLS_MIN, COLS_MAX)
  const rows = whole(r['rows'], ROWS_MIN, ROWS_MAX)
  if (!family || size === undefined || cols === undefined || rows === undefined) return undefined
  if (typeof r['bold'] !== 'boolean' || typeof r['ligatures'] !== 'boolean' || typeof r['fixed'] !== 'boolean') return undefined
  const charset = r['charset']
  if (!isCharset(charset)) return undefined
  return { family, size, bold: r['bold'], ligatures: r['ligatures'], charset, fixed: r['fixed'], cols, rows }
}

export const SCHEME_NAME_MAX = 40
export const SCHEMES_MAX = 100

/** Why `name` cannot name a user scheme, or null when it can. */
export function schemeNameProblem(name: string): string | null {
  const n = name.trim()
  if (!n) return 'Give the scheme a name.'
  if (n.length > SCHEME_NAME_MAX) return `A scheme name may have at most ${SCHEME_NAME_MAX} characters.`
  if (/[\u0000-\u001f\u007f]/.test(n)) return 'A scheme name may not contain control characters.'
  if (BUILTIN_SCHEMES.some((s) => s.label.toLowerCase() === n.toLowerCase())) return `"${n}" is a built-in scheme: choose another name.`
  return null
}

/** The user's saved schemes as read from settings: bad entries and repeated names (any case) are dropped. */
export function tidyUserSchemes(raw: unknown): UserScheme[] {
  if (!Array.isArray(raw)) return []
  const out: UserScheme[] = []
  for (const item of raw) {
    const entry = item as { name?: unknown; colors?: unknown } | null
    const colors = tidyColors(entry?.colors)
    const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
    if (!colors || schemeNameProblem(name) || out.some((s) => s.name.toLowerCase() === name.toLowerCase())) continue
    out.push({ name, colors })
    if (out.length >= SCHEMES_MAX) break
  }
  return out
}

// ---------------------------------------------------------------- reading the saved settings

export function oldColors(saved: Record<string, unknown>): TermColors {
  const base = (BUILTIN_SCHEMES.find((s) => s.id === saved['theme']) ?? BUILTIN_SCHEMES[0]!).colors
  const style = CURSOR_STYLES.find((s) => s === saved['cursorStyle'])
  return { ...base, ansi: [...base.ansi], cursorStyle: style ?? base.cursorStyle, cursorBlink: typeof saved['cursorBlink'] === 'boolean' ? saved['cursorBlink'] : base.cursorBlink }
}

/** The global colours from saved settings: the new field when it is valid, otherwise built from the old theme/cursor fields. */
export function savedColors(saved: Record<string, unknown>): TermColors {
  return tidyColors(saved['colors']) ?? oldColors(saved)
}

export function sameColors(a: TermColors, b: TermColors): boolean {
  return (
    a.background === b.background && a.foreground === b.foreground && a.cursor === b.cursor && a.selection === b.selection &&
    a.cursorStyle === b.cursorStyle && a.cursorBlink === b.cursorBlink && a.boldBright === b.boldBright &&
    a.ansi.length === b.ansi.length && a.ansi.every((c, i) => c === b.ansi[i])
  )
}

export function sameFont(a: TermFont, b: TermFont): boolean {
  return (
    a.family === b.family && a.size === b.size && a.bold === b.bold && a.ligatures === b.ligatures && a.charset === b.charset &&
    a.fixed === b.fixed && a.cols === b.cols && a.rows === b.rows
  )
}

/** The built-in or user scheme these colours are exactly, or undefined for a custom set. */
export function schemeOf(colors: TermColors, users: UserScheme[]): { id: string; label: string } | undefined {
  const builtin = BUILTIN_SCHEMES.find((s) => sameColors(s.colors, colors))
  if (builtin) return { id: builtin.id, label: builtin.label }
  const user = users.find((s) => sameColors(s.colors, colors))
  return user ? { id: `user:${user.name}`, label: user.name } : undefined
}

/** "Cascadia Mono 14, Campbell": the one-line summary shown next to the buttons. */
export function lookSummary(font: Pick<TermFont, 'family' | 'size'>, colors: TermColors, users: UserScheme[]): string {
  return `${font.family} ${font.size}, ${schemeOf(colors, users)?.label ?? 'custom colours'}`
}
