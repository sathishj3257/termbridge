import type { ITheme } from '@xterm/xterm'
import { DEFAULT_CHARSET, isCharset, type Charset } from '../../shared/charset'
import { bestOn, chromeColors, panelColors, tidyPanelColor } from '../../shared/chrome'
import {
  COLS_MAX,
  COLS_MIN,
  DEFAULT_COLORS,
  DEFAULT_FONT,
  FONT_MAX,
  FONT_MIN,
  ROWS_MAX,
  ROWS_MIN,
  savedColors,
  tidyFamily,
  tidyUserSchemes,
  type TermColors,
  type TermFont,
  type UserScheme
} from '../../shared/look'
import { barVars, DEFAULT_ICON, DEFAULT_MENU_FONT, DEFAULT_TOOLBAR, isToolbarSize, tidyIconSize, tidyMenuFont, type ToolbarSize } from '../../shared/bar-size'
import { isRestoreMode, SPLITS, type RestoreMode, type Split } from '../../shared/session'
import { DEFAULT_SORT, isSortKey, type SortKey } from '../../shared/file-sort'
import { FILES_FLOAT_DEFAULT, HOSTS_FLOAT_DEFAULT, tidyDockSide, tidyFloatRect, type DockSide, type FloatRect } from '../../shared/dock'
import { tidyUsage, type UsageEntry } from '../../shared/palette'
import { RECORD_DEFAULTS, tidyRecordFps, tidyRecordLimit, tidyRecordQuality, type RecordQuality } from '../../shared/record'
import { DEFAULT_SPLIT, FILES_DEFAULT, FILES_MIN, HOSTS_DEFAULT, HOSTS_MIN, tidySplitSizes, tidyWidth, type SplitSizes } from '../../shared/pane-size'

// The split layouts are shared with the main process (it checks them in the saved session).
export { SPLITS, FONT_MAX, FONT_MIN }
export type { Split }
export type TabHighlight = 'subtle' | 'bold' | 'strong'
export const TAB_HIGHLIGHTS: readonly TabHighlight[] = ['subtle', 'bold', 'strong']
export type FunctionKeys = 'xterm' | 'tilde' | 'linux' | 'xtermr6' | 'vt100+' | 'sco'

export interface Settings {
  /** The global terminal font (the "Terminal font" dialog); a host may have its own. */
  fontFamily: string
  fontSize: number
  fontBold: boolean
  fontLigatures: boolean
  charset: Charset
  fixedSize: boolean
  fixedCols: number
  fixedRows: number
  /** The global terminal colours (the "Terminal colours" dialog), which also colour the whole window; a host may have its own. */
  colors: TermColors
  /** Colour schemes the user saved. */
  schemes: UserScheme[]
  /** Background of the host list and of the file panels ("Panel colours"): `#rrggbb`, or '' for the same as the window. */
  hostsBg: string
  filesBg: string
  /** How the current tab stands out: Subtle (the old thin line), Bold (a 3px bar, a tinted background, bold title, the others dimmed) or Strong (a filled tab). */
  tabHighlight: TabHighlight
  /** The highlight colour as `#rrggbb`, or '' for Automatic (the colour scheme's accent). */
  tabHighlightColor: string
  /** In split view, the focused pane gets a 2px border in the highlight colour. */
  paneOutline: boolean
  /** Size of the toolbar row, the tab bar and the host-list header buttons. */
  toolbarSize: ToolbarSize
  /** A short name under each toolbar button. */
  toolbarLabels: boolean
  /** Icon size in px (toolbar, tabs, host list): one of ICON_SIZES. */
  iconSize: number
  /** Font size in px of the pop-up menus and their shortcut hints. */
  menuFont: number
  scrollback: number
  rightClick: 'menu' | 'paste'
  copyOnSelect: boolean
  functionKeys: FunctionKeys
  homeEnd: 'xterm' | 'standard' | 'rxvt'
  backspace: 'del' | 'bs'
  /** Remote programs may put text on the clipboard with the OSC 52 escape code (Claude Code, tmux, vim). */
  remoteCopy: boolean
  /** Key combination that switches full screen, e.g. "F11" or "Ctrl+Shift+Enter". Empty means none. */
  fullScreenKey: string
  fullScreenHideTabs: boolean
  hostsHidden: boolean
  split: Split
  /** Dragged sizes (px): the host list, and the file panel of every tab. Clamped to the window when shown (style.css, main.ts). */
  hostsWidth: number
  filesWidth: number
  /** Where the host list and the file panel (every tab's) sit: docked left or right, or floating over the window at `hostsFloat` / `filesFloat`. */
  hostsDock: DockSide
  filesDock: DockSide
  hostsFloat: FloatRect
  filesFloat: FloatRect
  /** Where the lines between panes in split view were dragged to (per window, like the split itself). */
  splitSizes: SplitSizes
  /** The file panel's order: the column and whether it is reversed (all tabs). */
  fileSort: SortKey
  fileSortDesc: boolean
  /** Where session logs are saved. Empty means the default (Documents\TermBridge logs). */
  logFolder: string
  /** Put the local time at the start of each logged line. */
  logTimestamps: boolean
  /** Program that opens remote files from the file panel ("Edit locally"). Empty means the Windows default app. */
  editorPath: string
  /** Where the weekly timesheet files go. Empty means the default (Documents\TermBridge timesheets). The main process keeps a copy. */
  timesheetFolder: string
  /** Show a Windows notification with the week summary; on this day (1 = Monday ... 7 = Sunday) at this time (HH:MM). */
  timesheetReminder: boolean
  timesheetDay: number
  timesheetTime: string
  /** Show a small always-on-top pop-up box when a timer ends. The main process keeps a copy. */
  timerPopup: boolean
  /** What to do with the tabs of the last session at start. The main process keeps a copy. */
  restoreTabs: RestoreMode
  /** The file panel of an SSH tab goes to the folder the shell reports (a tab's own button can turn it off). */
  followTerminal: boolean
  /** Hosts without their own choice type a line once the prompt is up that makes bash and zsh report their folder. */
  reportFolder: boolean
  /** The shell Ctrl+Shift+T opens (a shell id, see shared/local-shell.ts); empty means automatic: PowerShell 7 if installed, else Windows PowerShell. */
  localShell: string
  /** Ctrl+K opens the command palette (Ctrl+Shift+P always does). */
  paletteKey: boolean
  /** The palette's memory of what was run: ids, counts and times only. */
  paletteUsage: UsageEntry[]
  /** Look for a newer version by itself, at most once a day. The main process keeps a copy. */
  updateCheck: boolean
  /** Where video recordings of tabs are saved. Empty means the default (Videos\TermBridge Recordings). */
  recordFolder: string
  recordQuality: RecordQuality
  /** Frames a second: 10, 15 or 30. */
  recordFps: number
  /** A recording stops by itself after this many minutes; 0 = no limit. */
  recordLimit: number
}

export const defaults: Settings = {
  fontFamily: DEFAULT_FONT.family,
  fontSize: DEFAULT_FONT.size,
  fontBold: DEFAULT_FONT.bold,
  fontLigatures: DEFAULT_FONT.ligatures,
  charset: DEFAULT_CHARSET,
  fixedSize: DEFAULT_FONT.fixed,
  fixedCols: DEFAULT_FONT.cols,
  fixedRows: DEFAULT_FONT.rows,
  colors: DEFAULT_COLORS,
  schemes: [],
  hostsBg: '',
  filesBg: '',
  tabHighlight: 'bold',
  tabHighlightColor: '',
  paneOutline: true,
  toolbarSize: DEFAULT_TOOLBAR,
  toolbarLabels: false,
  iconSize: DEFAULT_ICON,
  menuFont: DEFAULT_MENU_FONT,
  scrollback: 10000,
  rightClick: 'menu',
  copyOnSelect: true,
  functionKeys: 'xterm',
  homeEnd: 'xterm',
  backspace: 'del',
  remoteCopy: true,
  fullScreenKey: 'F11',
  fullScreenHideTabs: false,
  hostsHidden: false,
  split: 'single',
  hostsWidth: HOSTS_DEFAULT,
  filesWidth: FILES_DEFAULT,
  hostsDock: 'left',
  filesDock: 'left',
  hostsFloat: HOSTS_FLOAT_DEFAULT,
  filesFloat: FILES_FLOAT_DEFAULT,
  splitSizes: DEFAULT_SPLIT,
  fileSort: DEFAULT_SORT.key,
  fileSortDesc: DEFAULT_SORT.desc,
  logFolder: '',
  logTimestamps: false,
  editorPath: '',
  timesheetFolder: '',
  timesheetReminder: true,
  timesheetDay: 5,
  timesheetTime: '16:30',
  timerPopup: true,
  restoreTabs: 'ask',
  followTerminal: true,
  reportFolder: true,
  localShell: '',
  paletteKey: true,
  paletteUsage: [],
  updateCheck: true,
  recordFolder: '',
  recordQuality: RECORD_DEFAULTS.quality,
  recordFps: RECORD_DEFAULTS.fps,
  recordLimit: RECORD_DEFAULTS.limitMinutes
}

/** Moves the active tab to another window (new window from the main one, main window from a detached one). */
export const DETACH_KEY = 'Ctrl+Shift+D'

/** Starts or stops recording a macro in the active terminal tab. */
export const MACRO_KEY = 'Ctrl+Shift+R'

/** Turns typing in several tabs on or off in this window. */
export const MULTI_KEY = 'Ctrl+Shift+M'

const KEY = 'termbridge.settings'

export function loadSettings(): Settings {
  const out: Settings = { ...defaults }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>
    const target = out as unknown as Record<string, unknown>
    // Only known keys with the right type are taken, so an old or edited file cannot break the UI.
    for (const [k, v] of Object.entries(defaults)) {
      if (typeof v !== 'object' && typeof saved[k] === typeof v) target[k] = saved[k]
    }
    // Colours: the saved set, or, for settings saved before 0.15, the old theme and cursor fields turned into one.
    out.colors = savedColors(saved)
    out.schemes = tidyUserSchemes(saved['schemes'])
    out.splitSizes = tidySplitSizes(saved['splitSizes'])
    out.paletteUsage = tidyUsage(saved['paletteUsage'])
    out.hostsFloat = tidyFloatRect(saved['hostsFloat'], HOSTS_FLOAT_DEFAULT)
    out.filesFloat = tidyFloatRect(saved['filesFloat'], FILES_FLOAT_DEFAULT)
    if (!isCharset(out.charset)) out.charset = defaults.charset
    if (!tidyFamily(out.fontFamily)) out.fontFamily = defaults.fontFamily
    // Before 0.5.1 the only choice was "F11 switches full screen", on or off.
    if (saved['fullScreenKey'] === undefined && saved['f11FullScreen'] === false) out.fullScreenKey = ''
  } catch {
    // Unreadable settings fall back to defaults.
  }
  if (!SPLITS.includes(out.split)) out.split = 'single'
  out.hostsWidth = tidyWidth(out.hostsWidth, HOSTS_MIN, HOSTS_DEFAULT)
  out.filesWidth = tidyWidth(out.filesWidth, FILES_MIN, FILES_DEFAULT)
  out.hostsDock = tidyDockSide(out.hostsDock)
  out.filesDock = tidyDockSide(out.filesDock)
  if (!isSortKey(out.fileSort)) out.fileSort = DEFAULT_SORT.key
  if (!isRestoreMode(out.restoreTabs)) out.restoreTabs = defaults.restoreTabs
  if (!isToolbarSize(out.toolbarSize)) out.toolbarSize = defaults.toolbarSize
  if (!TAB_HIGHLIGHTS.includes(out.tabHighlight)) out.tabHighlight = defaults.tabHighlight
  out.tabHighlightColor = tidyPanelColor(out.tabHighlightColor)
  out.hostsBg = tidyPanelColor(out.hostsBg)
  out.filesBg = tidyPanelColor(out.filesBg)
  out.iconSize = tidyIconSize(out.iconSize)
  out.recordQuality = tidyRecordQuality(out.recordQuality)
  out.recordFps = tidyRecordFps(out.recordFps)
  out.recordLimit = tidyRecordLimit(out.recordLimit)
  out.menuFont = tidyMenuFont(out.menuFont)
  out.fontSize = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(out.fontSize)))
  out.fixedCols = Math.min(COLS_MAX, Math.max(COLS_MIN, Math.round(out.fixedCols)))
  out.fixedRows = Math.min(ROWS_MAX, Math.max(ROWS_MIN, Math.round(out.fixedRows)))
  out.scrollback = Math.min(1_000_000, Math.max(0, Math.round(out.scrollback)))
  // Ctrl+Shift+D became the detach-tab shortcut after some users could have chosen it for full screen:
  // theirs keeps working (the detach shortcut steps aside for them), so it is not reset here.
  // The same goes for Ctrl+Shift+R (macro recording) and Ctrl+Shift+M (typing in several tabs).
  if (out.fullScreenKey && out.fullScreenKey !== DETACH_KEY && out.fullScreenKey !== MACRO_KEY && out.fullScreenKey !== MULTI_KEY && shortcutProblem(out.fullScreenKey)) out.fullScreenKey = defaults.fullScreenKey
  return out
}

// ---------------------------------------------------------------- shortcuts

const KEY_NAMES: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right'
}

const MODIFIER_CODES = /^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/

/**
 * The shortcut a key press stands for, e.g. "Ctrl+Shift+Enter", or null for a lone modifier.
 * Built from the physical key (ev.code), so it does not change with the keyboard layout.
 */
export function shortcutOf(ev: KeyboardEvent): string | null {
  const code = ev.code
  if (!code || MODIFIER_CODES.test(code)) return null
  const key = /^Key[A-Z]$/.test(code)
    ? code.slice(3)
    : /^Digit\d$/.test(code)
      ? code.slice(5)
      : /^Numpad/.test(code)
        ? 'Num' + code.slice(6)
        : (KEY_NAMES[code] ?? code)
  const mods = [ev.ctrlKey && 'Ctrl', ev.altKey && 'Alt', ev.shiftKey && 'Shift'].filter(Boolean)
  return [...mods, key].join('+')
}

/** Shortcuts TermBridge already uses; a full-screen key must not take one of them. */
const TAKEN = new Set([
  'Ctrl+Shift+C', 'Ctrl+Shift+V', 'Shift+Insert', 'Ctrl+Shift+W', 'Ctrl+Shift+F', 'Ctrl+Shift+B', 'Ctrl+Shift+S', 'Ctrl+Shift+P', 'Ctrl+Shift+D', 'Ctrl+Shift+R', 'Ctrl+Shift+M', 'Ctrl+Shift+T',
  'Ctrl+Shift+=', 'Ctrl+Shift+NumAdd', 'Ctrl+Shift+-', 'Ctrl+Shift+NumSubtract', 'Ctrl+Shift+0', 'Ctrl+Shift+Num0',
  'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+Shift+Left', 'Ctrl+Shift+Right', 'Ctrl+Shift+Up', 'Ctrl+Shift+Down'
])

/** Why `shortcut` cannot switch full screen, or null when it can. */
export function shortcutProblem(shortcut: string): string | null {
  const parts = shortcut.split('+')
  const key = parts[parts.length - 1]!
  const mods = parts.slice(0, -1)
  if (TAKEN.has(shortcut)) return `${shortcut} is already a TermBridge shortcut.`
  if (key === 'Escape' || key === 'Tab') return `${key} cannot be used: it is needed in dialogs.`
  // Without Ctrl or Alt, a key would stop reaching the remote host while typing. Function
  // keys are the exception, as F11 has always been.
  if (!/^F\d{1,2}$/.test(key) && !mods.includes('Ctrl') && !mods.includes('Alt')) {
    return 'Use Ctrl or Alt with the key (or a function key such as F11), so normal typing is not taken.'
  }
  return null
}

/** The storage key, so a window can tell when another window changed the settings (the `storage` event). */
export const SETTINGS_KEY = KEY

/**
 * Saves the settings. A detached window passes `keepWindowSettings` so that its own split view
 * and host list state (which it does not use the same way) never replace the main window's.
 */
export function saveSettings(s: Settings, keepWindowSettings = false): void {
  try {
    let out = s
    if (keepWindowSettings) {
      const stored = loadSettings()
      out = { ...s, hostsHidden: stored.hostsHidden, split: stored.split, splitSizes: stored.splitSizes, hostsDock: stored.hostsDock, hostsFloat: stored.hostsFloat }
    }
    localStorage.setItem(KEY, JSON.stringify(out))
  } catch {
    // Settings then last for this run only.
  }
}

/** The terminal's colours as xterm.js wants them. */
export function xtermTheme(c: TermColors): ITheme {
  const [black, red, green, yellow, blue, magenta, cyan, white, brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = c.ansi
  return {
    background: c.background,
    foreground: c.foreground,
    cursor: c.cursor,
    cursorAccent: c.background,
    selectionBackground: c.selection,
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite
  }
}

/** The font stack for a family: the chosen font first, then the ones that are always there. */
export function fontStack(family: string): string {
  return `'${family}', 'Cascadia Mono', Consolas, 'Courier New', monospace`
}

/** The global font as one set, the same shape as a host's own. */
export function globalFont(s: Settings): TermFont {
  return { family: s.fontFamily, size: s.fontSize, bold: s.fontBold, ligatures: s.fontLigatures, charset: s.charset, fixed: s.fixedSize, cols: s.fixedCols, rows: s.fixedRows }
}

/** Gives an element (the page, or one terminal pane) the window colours of a scheme; with `null` the element goes back to inheriting. */
export function paintChrome(el: HTMLElement, colors: TermColors | null): void {
  const names = Object.keys(chromeColors('#000000', '#ffffff').vars)
  if (!colors) {
    for (const n of names) el.style.removeProperty(`--${n}`)
    el.style.removeProperty('color-scheme')
    return
  }
  const { vars, scheme } = chromeColors(colors.background, colors.foreground)
  for (const [n, v] of Object.entries(vars)) el.style.setProperty(`--${n}`, v)
  el.style.setProperty('color-scheme', scheme)
}

/**
 * Gives one panel (the host list, a file panel) a background of its own and the text, line and signal colours that go with it;
 * with '' the panel goes back to inheriting the window's (or its pane's) colours.
 */
export function paintPanel(el: HTMLElement, background: string, windowForeground: string): void {
  const names = Object.keys(chromeColors('#000000', '#ffffff').vars)
  if (!tidyPanelColor(background)) {
    for (const n of names) el.style.removeProperty(`--${n}`)
    el.style.removeProperty('color-scheme')
    return
  }
  const { vars, scheme } = panelColors(background, windowForeground)
  for (const [n, v] of Object.entries(vars)) el.style.setProperty(`--${n}`, v)
  el.style.setProperty('color-scheme', scheme)
}

/**
 * The current-tab highlight (Settings -> Tabs): the mode and the focused-pane outline are classes on the page that style.css reads, the colour
 * is two CSS variables (--hl and its text colour --on-hl). Automatic leaves them to :root, where they follow the colour scheme's accent.
 */
export function paintTabHighlight(root: HTMLElement, s: Pick<Settings, 'tabHighlight' | 'tabHighlightColor' | 'paneOutline'>): void {
  document.body.dataset['tabHl'] = TAB_HIGHLIGHTS.includes(s.tabHighlight) ? s.tabHighlight : defaults.tabHighlight
  document.body.classList.toggle('pane-outline', s.paneOutline)
  const color = tidyPanelColor(s.tabHighlightColor)
  if (color) {
    root.style.setProperty('--hl', color)
    root.style.setProperty('--on-hl', bestOn(color, '#08111f', '#ffffff'))
  } else {
    root.style.removeProperty('--hl')
    root.style.removeProperty('--on-hl')
  }
}

/** The fields of the toolbar, icon and menu font group: previewed while Settings is open, saved with Done. */
export const BAR_FIELDS = ['toolbarSize', 'toolbarLabels', 'iconSize', 'menuFont'] as const

/** Writes the toolbar size, icon size and menu font as CSS variables on the page (style.css does all the sizing from them). */
export function paintBar(root: HTMLElement, s: Pick<Settings, 'toolbarSize' | 'toolbarLabels' | 'iconSize' | 'menuFont'>): void {
  for (const [n, v] of Object.entries(barVars(s.toolbarSize, tidyIconSize(s.iconSize), tidyMenuFont(s.menuFont)))) root.style.setProperty(`--${n}`, v)
  document.body.classList.toggle('tb-labels', s.toolbarLabels)
}

// PuTTY's numbering: F1-F12 are codes 11-24 with gaps; Shift+F1..F10 act as F11..F20.
const TILDE = [11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24]
const SHIFT_TILDE = [23, 24, 25, 26, 28, 29, 31, 32, 33, 34, 23, 24]

/**
 * The bytes to send for a key that the chosen keyboard settings override, or null to let
 * the terminal handle the key its usual (modern xterm) way. Mirrors PuTTY's
 * "function keys and keypad" modes.
 */
export function keySequence(ev: KeyboardEvent, s: Settings): string | null {
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return null

  const fn = /^F(\d{1,2})$/.exec(ev.key)
  if (fn && s.functionKeys !== 'xterm') {
    const n = Number(fn[1])
    if (n < 1 || n > 12) return null
    if (s.functionKeys === 'sco') return '\x1b[' + (ev.shiftKey ? 'YZabcdefghij' : 'MNOPQRSTUVWX')[n - 1]
    const code = (ev.shiftKey ? SHIFT_TILDE : TILDE)[n - 1]!
    if (s.functionKeys === 'linux' && code <= 15) return '\x1b[[' + 'ABCDE'[code - 11]
    if (s.functionKeys === 'xtermr6' && code <= 14) return '\x1bO' + 'PQRS'[code - 11]
    if (s.functionKeys === 'vt100+') {
      const offset = code <= 15 ? 11 : code <= 21 ? 12 : 13
      return '\x1bO' + String.fromCharCode(0x50 + code - offset)
    }
    return `\x1b[${code}~`
  }

  if (ev.shiftKey) return null
  if (ev.key === 'Home' || ev.key === 'End') {
    const home = ev.key === 'Home'
    if (s.homeEnd === 'standard') return home ? '\x1b[1~' : '\x1b[4~'
    if (s.homeEnd === 'rxvt') return home ? '\x1b[H' : '\x1bOw'
  }
  if (ev.key === 'Backspace' && s.backspace === 'bs') return '\x08'
  return null
}
