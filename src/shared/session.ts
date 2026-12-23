// Session restore: what is kept about the open tabs, and the pure helpers around it (no Electron
// here, so the quick test can run them). The record lives in <userData>\session.json.
//
// NEVER keep in the record: passwords, passphrases, keys, typed text or terminal output. What it
// holds is which saved hosts were open, in which window and pane, and each tab's working folder.
import { DEFAULT_SPLIT, sameSplitSizes, tidySplitSizes, type SplitSizes } from './pane-size.ts'
import { tidyColors, type TermColors } from './look.ts'
import { tidyTabTitle } from './tab-title.ts'
import type { HostInfo, Protocol } from './types'

/** Split-view layouts of the main window. */
export const SPLITS = ['single', 'cols2', 'rows2', 'cols3', 'grid4'] as const
export type Split = (typeof SPLITS)[number]

/** Number of panes in each layout. */
export const SPLIT_CELLS: Record<Split, number> = { single: 1, cols2: 2, rows2: 2, cols3: 3, grid4: 4 }

/** The "When TermBridge starts" choices of Settings. */
export const RESTORE_MODES = ['ask', 'always', 'never'] as const
export type RestoreMode = (typeof RESTORE_MODES)[number]

export function isRestoreMode(v: unknown): v is RestoreMode {
  return typeof v === 'string' && (RESTORE_MODES as readonly string[]).includes(v)
}

/**
 * The line to put in ~/.bashrc so bash reports its folder after every command (OSC 7). It is shown
 * in Settings next to the restore option. The printf format ends in ESC and a lone backslash,
 * which together are the string terminator.
 */
export const OSC7_BASH_LINE = `PROMPT_COMMAND='printf "\\033]7;file://%s%s\\033\\\\" "$HOSTNAME" "$PWD"'"\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"`

export const MAX_PATH = 4096
export const MAX_WINDOWS = 16
export const MAX_TABS_PER_WINDOW = 64
/** A tab gets this long to connect before the next restored tab starts (ms). */
export const RESTORE_STEP_MS = 20000
/** After connecting, a restored tab waits for the output to be quiet this long (ms) before it goes to its folder. */
export const CD_QUIET_MS = 600
/** ...but never longer than this (ms). */
export const CD_MAX_WAIT_MS = 10000

const CONTROL = /[\u0000-\u001f\u007f]/

/** A folder as reported by a shell or kept in the record: absolute, no control characters, at most 4096 characters. */
export function cleanPath(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_PATH || CONTROL.test(v) || !v.startsWith('/')) return undefined
  return v
}

/**
 * The folder in an OSC 7 report: `file://<host>/<percent-encoded path>`. Returns undefined for
 * anything else (other schemes, relative paths, control characters such as an encoded newline).
 * A path that is not valid percent-encoding (bash's printf does not encode) is taken as it is.
 */
export function parseOsc7(data: string): string | undefined {
  if (typeof data !== 'string' || data.length > MAX_PATH * 3 + 300) return undefined
  const m = /^file:\/\/([^/]*)(\/.*)$/is.exec(data)
  if (!m) return undefined
  let path = m[2]!
  try {
    path = decodeURIComponent(path)
  } catch {
    // Not percent-encoded after all (a stray %): keep the text.
  }
  return cleanPath(path)
}

/** `path` as one word for a POSIX shell: in single quotes, each ' written as '\'' . */
export function shellQuote(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`
}

/** What a restored tab types to get back to its folder: a leading space keeps it out of bash's history. */
export function cdCommand(path: string): string {
  return ` cd -- ${shellQuote(path)}\r`
}

// ---------------------------------------------------------------- the record

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface SessionTab {
  hostId: string
  protocol: Protocol
  /** A title the user gave this tab by hand (all protocols); missing means the host's default. */
  title?: string
  /** Colours this one tab was given by hand ("Tab colours…", SSH only): a whole colour set; missing means the host's or the global ones. */
  colors?: TermColors
  /** The folder the shell last reported (SSH). */
  cwd?: string
  /** The file panel: open or closed, and the folder it showed. */
  files?: { open: boolean; cwd?: string }
}

export interface SessionWindow {
  /** The main window (there is at most one); the others are detached windows. */
  main: boolean
  bounds?: WindowBounds
  maximized: boolean
  /** Main window only. */
  split?: Split
  /** Main window only: where the lines between panes were dragged to. Missing: the default places. */
  sizes?: SplitSizes
  tabs: SessionTab[]
  /** Index in `tabs` of the focused tab. */
  active?: number
  /** Indexes in `tabs` of the tabs in the panes, in pane order. */
  shown?: number[]
}

export interface SessionRecord {
  version: 1
  windows: SessionWindow[]
  /** Quick-connect tabs that were open: they are not kept (their host exists in memory only). */
  temporary: number
}

export const EMPTY_RECORD: SessionRecord = { version: 1, windows: [], temporary: 0 }

/** The number of tabs in a record. */
export function tabCount(r: SessionRecord): number {
  return r.windows.reduce((sum, w) => sum + w.tabs.length, 0)
}

const PROTOCOLS: readonly string[] = ['ssh', 'vnc', 'rdp', 'local', 'telnet', 'serial']

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const asCount = (v: unknown, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(0, Math.floor(v))) : 0)

function boundsOf(v: unknown): WindowBounds | undefined {
  if (!isObject(v)) return undefined
  const n = [v['x'], v['y'], v['width'], v['height']]
  if (!n.every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) < 100000)) return undefined
  const [x, y, width, height] = n as number[]
  if (width! < 100 || height! < 100) return undefined
  return { x: Math.round(x!), y: Math.round(y!), width: Math.round(width!), height: Math.round(height!) }
}

/**
 * Puts `b` on a visible display: the one it overlaps most (else the first), made no larger than
 * that display's work area and moved inside it. Undefined when there is no display to put it on.
 */
export function clampBounds(b: WindowBounds, areas: WindowBounds[], min = { width: 720, height: 420 }): WindowBounds | undefined {
  if (areas.length === 0) return undefined
  const overlap = (a: WindowBounds): number => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  let area = areas[0]!
  for (const a of areas) if (overlap(a) > overlap(area)) area = a
  const width = Math.min(area.width, Math.max(min.width, b.width))
  const height = Math.min(area.height, Math.max(min.height, b.height))
  return {
    x: Math.min(Math.max(b.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(b.y, area.y), area.y + area.height - height),
    width,
    height
  }
}

export interface ValidateContext {
  /** The protocol of a saved host, or undefined when the host no longer exists. */
  hostProtocol(id: string): Protocol | undefined
  /** The work areas of the connected displays. */
  areas: WindowBounds[]
}

/** Keeps `index` only if it points at a tab that survived: `map` is old index -> new index. */
const remap = (index: unknown, map: Map<number, number>): number | undefined => (typeof index === 'number' ? map.get(index) : undefined)

function tabOf(raw: unknown, ctx: ValidateContext): SessionTab | undefined {
  if (!isObject(raw) || typeof raw['hostId'] !== 'string' || raw['hostId'].length > 200) return undefined
  // The saved host decides what kind of tab it is today; the stored protocol is only read for the record's shape.
  const protocol = ctx.hostProtocol(raw['hostId'])
  if (!protocol || (typeof raw['protocol'] === 'string' && !PROTOCOLS.includes(raw['protocol']))) return undefined
  const tab: SessionTab = { hostId: raw['hostId'], protocol }
  const title = tidyTabTitle(raw['title'])
  if (title) tab.title = title
  if (protocol !== 'vnc' && protocol !== 'rdp') {
    const colors = tidyColors(raw['colors'])
    if (colors) tab.colors = colors
    const cwd = cleanPath(raw['cwd'])
    if (cwd) tab.cwd = cwd
    const f = raw['files']
    if (isObject(f) && typeof f['open'] === 'boolean') {
      const fcwd = cleanPath(f['cwd'])
      tab.files = fcwd ? { open: f['open'], cwd: fcwd } : { open: f['open'] }
    }
  }
  return tab
}

/** Dragged pane sizes read from untrusted text; undefined when there are none or they are the default places (nothing to keep). */
function keptSizes(raw: unknown): SplitSizes | undefined {
  if (!isObject(raw)) return undefined
  const sizes = tidySplitSizes(raw)
  return sameSplitSizes(sizes, DEFAULT_SPLIT) ? undefined : sizes
}

function windowOf(raw: unknown, ctx: ValidateContext, main: boolean): SessionWindow | undefined {
  if (!isObject(raw)) return undefined
  const rawTabs = Array.isArray(raw['tabs']) ? raw['tabs'].slice(0, MAX_TABS_PER_WINDOW) : []
  const tabs: SessionTab[] = []
  const map = new Map<number, number>()
  rawTabs.forEach((t, i) => {
    const tab = tabOf(t, ctx)
    if (tab) {
      map.set(i, tabs.length)
      tabs.push(tab)
    }
  })
  const bounds = boundsOf(raw['bounds'])
  const win: SessionWindow = { main, maximized: raw['maximized'] === true, tabs }
  const clamped = bounds && clampBounds(bounds, ctx.areas)
  if (clamped) win.bounds = clamped
  if (main) {
    const split = (SPLITS as readonly string[]).includes(raw['split'] as string) ? (raw['split'] as Split) : undefined
    if (split) win.split = split
    const sizes = keptSizes(raw['sizes'])
    if (sizes) win.sizes = sizes
  }
  const active = remap(raw['active'], map)
  if (active !== undefined) win.active = active
  if (Array.isArray(raw['shown'])) {
    const shown = raw['shown'].slice(0, 4).map((i) => remap(i, map)).filter((i): i is number => i !== undefined)
    win.shown = [...new Set(shown)]
  }
  // A detached window with nothing to show is not worth making.
  return main || tabs.length > 0 ? win : undefined
}

/**
 * Reads a record from untrusted text (it can be edited by hand or damaged): unknown fields are
 * dropped, tabs of hosts that no longer exist are dropped, bounds are put on a visible display.
 * Never throws; anything unusable gives an empty record.
 */
export function validateRecord(raw: unknown, ctx: ValidateContext): SessionRecord {
  if (!isObject(raw) || raw['version'] !== 1 || !Array.isArray(raw['windows'])) return { ...EMPTY_RECORD, windows: [] }
  const windows: SessionWindow[] = []
  let haveMain = false
  for (const w of raw['windows'].slice(0, MAX_WINDOWS)) {
    const wantMain = isObject(w) && w['main'] === true && !haveMain
    const win = windowOf(w, ctx, wantMain)
    if (!win) continue
    if (win.main) haveMain = true
    windows.push(win)
  }
  // The main window first, then the detached ones in the order they were saved.
  windows.sort((a, b) => Number(b.main) - Number(a.main))
  return { version: 1, windows, temporary: asCount(raw['temporary'], 9999) }
}

// ---------------------------------------------------------------- what a window reports

/** One tab as its page reports it. */
export interface ReportTab {
  id: string
  hostId: string
  protocol: Protocol
  temporary: boolean
  /** Only a title set by hand; the default follows the host. */
  title?: string
  /** Only colours set by hand for this tab. */
  colors?: TermColors
  cwd?: string
  files?: { open: boolean; cwd?: string }
}

/** What a window's page tells the main process whenever its tabs or layout change. */
export interface WindowReport {
  tabs: ReportTab[]
  /** Session id of the focused tab. */
  active?: string
  /** Session ids of the tabs in the panes, in pane order. */
  shown: string[]
  /** Main window only. */
  split?: Split
  /** Main window only. */
  sizes?: SplitSizes
}

/** Reads a report from a page, which is not trusted. Undefined when it is not a report. */
export function tidyReport(raw: unknown): WindowReport | undefined {
  if (!isObject(raw) || !Array.isArray(raw['tabs'])) return undefined
  const tabs: ReportTab[] = []
  for (const t of raw['tabs'].slice(0, MAX_TABS_PER_WINDOW)) {
    if (!isObject(t) || typeof t['id'] !== 'string' || typeof t['hostId'] !== 'string' || t['id'].length > 100 || t['hostId'].length > 200) continue
    const protocol = PROTOCOLS.includes(t['protocol'] as string) ? (t['protocol'] as Protocol) : 'ssh'
    const tab: ReportTab = { id: t['id'], hostId: t['hostId'], protocol, temporary: t['temporary'] === true }
    const title = tidyTabTitle(t['title'])
    if (title) tab.title = title
    const colors = protocol !== 'vnc' && protocol !== 'rdp' ? tidyColors(t['colors']) : undefined
    if (colors) tab.colors = colors
    const cwd = cleanPath(t['cwd'])
    if (cwd) tab.cwd = cwd
    const f = t['files']
    if (isObject(f) && typeof f['open'] === 'boolean') {
      const fcwd = cleanPath(f['cwd'])
      tab.files = fcwd ? { open: f['open'], cwd: fcwd } : { open: f['open'] }
    }
    tabs.push(tab)
  }
  const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 4) : [])
  const report: WindowReport = { tabs, shown: ids(raw['shown']) }
  if (typeof raw['active'] === 'string') report.active = raw['active']
  if ((SPLITS as readonly string[]).includes(raw['split'] as string)) report.split = raw['split'] as Split
  const sizes = keptSizes(raw['sizes'])
  if (sizes) report.sizes = sizes
  return report
}

/** A window as the recorder sees it: its page's last report and where the window is. */
export interface RecordedWindow {
  main: boolean
  report?: WindowReport
  bounds?: WindowBounds
  maximized: boolean
}

/**
 * The record for the windows now open. Quick-connect tabs are counted, not kept. A detached
 * window with no kept tab is left out; the main window is always in (for its bounds).
 */
export function buildRecord(windows: RecordedWindow[]): SessionRecord {
  const out: SessionWindow[] = []
  let temporary = 0
  for (const w of windows) {
    const kept = (w.report?.tabs ?? []).filter((t) => !t.temporary)
    temporary += (w.report?.tabs.length ?? 0) - kept.length
    const index = (id: string | undefined): number | undefined => {
      const i = kept.findIndex((t) => t.id === id)
      return i >= 0 ? i : undefined
    }
    if (!w.main && kept.length === 0) continue
    const win: SessionWindow = {
      main: w.main,
      maximized: w.maximized,
      tabs: kept.map((t) => {
        const tab: SessionTab = { hostId: t.hostId, protocol: t.protocol }
        if (t.title) tab.title = t.title
        if (t.colors) tab.colors = t.colors
        if (t.cwd) tab.cwd = t.cwd
        if (t.files) tab.files = { ...t.files }
        return tab
      })
    }
    if (w.bounds) win.bounds = { ...w.bounds }
    if (w.main && w.report?.split) win.split = w.report.split
    if (w.main && w.report?.sizes) win.sizes = tidySplitSizes(w.report.sizes)
    const active = index(w.report?.active)
    if (active !== undefined) win.active = active
    const shown = (w.report?.shown ?? []).map(index).filter((i): i is number => i !== undefined)
    if (shown.length) win.shown = shown
    out.push(win)
  }
  out.sort((a, b) => Number(b.main) - Number(a.main))
  return { version: 1, windows: out, temporary }
}

// ---------------------------------------------------------------- restoring

/** One tab of a restore request, as the main process sends it to a window. */
export interface RestoreTab {
  /** The session id the tab will use (made by the main process, so it can line up the connections). */
  id: string
  host: HostInfo
  /** The title the tab was given by hand. */
  title?: string
  /** The colours the tab was given by hand. */
  colors?: TermColors
  cwd?: string
  files?: { open: boolean; cwd?: string }
}

/** Sent to a window: open these tabs, without connecting them yet. */
export interface RestoreRequest {
  tabs: RestoreTab[]
  /** Main window only, and only used when the window has no tab of its own yet. */
  split?: Split
  /** Main window only, with the split: the dragged pane sizes. */
  sizes?: SplitSizes
  /** Indexes in `tabs`, in pane order. */
  shown?: number[]
  active?: number
}
