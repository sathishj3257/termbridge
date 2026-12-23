// The weekly timesheet: pure parts (week numbers, file names, lines, reading a week file, the summary,
// the reminder time), and the classes that write the files and schedule the reminder with everything outside
// injected. No Electron and no imports, so scripts/quick-test.mts can run it.
// All dates are local dates; a week runs Monday to Sunday and is numbered the ISO way.
export const MAX_DESCRIPTION = 200
export const NO_DESCRIPTION = '(no description)'
/** Table cells in the summary show at most this many characters of a description. */
export const SUMMARY_DESC_WIDTH = 40
/** A work segment shorter than this is not written. */
export const MIN_SEGMENT_MS = 60000

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const two = (n: number): string => String(n).padStart(2, '0')

/** 0 for Monday ... 6 for Sunday. */
const dayIndex = (d: Date): number => (d.getDay() + 6) % 7

/** Local midnight of the day `d` is on, `plusDays` later (DST safe: built from the calendar fields). */
function dayStart(d: Date, plusDays = 0): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + plusDays)
}

export function mondayOf(d: Date): Date {
  return dayStart(d, -dayIndex(d))
}

export function isoDate(d: Date): string {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

/** ISO year and week number of a local date: the week belongs to the year of its Thursday. */
export function isoWeek(d: Date): { year: number; week: number } {
  const thursday = dayStart(d, 3 - dayIndex(d))
  const year = thursday.getFullYear()
  const ordinal = Math.round((Date.UTC(year, thursday.getMonth(), thursday.getDate()) - Date.UTC(year, 0, 1)) / 86400000)
  return { year, week: Math.floor(ordinal / 7) + 1 }
}

/** "2026-W48". */
export function weekKey(d: Date | number): string {
  const { year, week } = isoWeek(new Date(d))
  return `${year}-W${two(week)}`
}

/** "23 Nov - 29 Nov 2026" for the week `d` is in. */
export function weekRange(d: Date): string {
  const mon = mondayOf(d)
  const sun = dayStart(mon, 6)
  return `${mon.getDate()} ${MONTHS[mon.getMonth()]} - ${sun.getDate()} ${MONTHS[sun.getMonth()]} ${sun.getFullYear()}`
}

/** "2026-W48 (23 Nov - 29 Nov 2026)". */
export function weekLabel(d: Date | number): string {
  return `${weekKey(d)} (${weekRange(new Date(d))})`
}

/** "2026-W48 (23 Nov - 29 Nov 2026).txt". */
export function weekFileName(d: Date | number): string {
  return `${weekLabel(d)}.txt`
}

export function summaryFileName(d: Date | number): string {
  return `${weekLabel(d)} summary.txt`
}

/** The comment lines and the header row at the top of a new week file (no line breaks at the ends). */
export function weekHeader(d: Date | number): string[] {
  const date = new Date(d)
  return [
    `# TermBridge timesheet, week ${isoWeek(date).week} (${weekRange(date)})`,
    '# Lines are tab-separated. You may edit this file by hand. The Duration column (h:mm) is what the week summary counts.',
    'Date\tDay\tStart\tEnd\tDuration\tDescription'
  ]
}

/** A description as written in the file: tabs and line breaks become spaces; empty becomes "(no description)". */
export function cleanDescription(text: unknown): string {
  const s = typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_DESCRIPTION).trim() : ''
  return s || NO_DESCRIPTION
}

/** Minutes as "h:mm". */
export function formatMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes))
  return `${Math.floor(m / 60)}:${two(m % 60)}`
}

/** "h:mm (4.72 h)". */
export function formatTotal(minutes: number): string {
  return `${formatMinutes(minutes)} (${(minutes / 60).toFixed(2)} h)`
}

const hm = (ms: number): string => {
  const d = new Date(ms)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}

/** [start, end) cut at every local midnight. */
export function splitByDay(startMs: number, endMs: number): { start: number; end: number }[] {
  const parts: { start: number; end: number }[] = []
  let cur = startMs
  // A hard limit keeps a absurd range from looping for ever (the longest accepted range is a day).
  for (let i = 0; cur < endMs && i < 400; i++) {
    const next = dayStart(new Date(cur), 1).getTime()
    const stop = Math.min(endMs, next)
    parts.push({ start: cur, end: stop })
    cur = stop
  }
  return parts
}

export interface PlannedLine {
  /** The week file the line belongs to, e.g. "2026-W48 (23 Nov - 29 Nov 2026).txt". */
  fileName: string
  /** A date inside that week (for the header of a new file). */
  weekOf: number
  /** The tab-separated line, without a line break. */
  line: string
}

/**
 * The lines for work from `startMs` to `endMs`: one per day (split at local midnight), each in the file of its week.
 * Durations come from the real milliseconds, rounded to the nearest minute. A part shorter than `minPartMs` is left out.
 */
export function planLines(startMs: number, endMs: number, description: string, minPartMs = 0): PlannedLine[] {
  const desc = cleanDescription(description)
  const out: PlannedLine[] = []
  for (const part of splitByDay(startMs, endMs)) {
    if (part.end - part.start < minPartMs) continue
    const day = new Date(part.start)
    const endsNextDay = new Date(part.end).getDate() !== day.getDate()
    const minutes = Math.round((part.end - part.start) / 60000)
    out.push({
      fileName: weekFileName(day),
      weekOf: part.start,
      line: [isoDate(day), DAYS[dayIndex(day)], hm(part.start), endsNextDay ? '24:00' : hm(part.end), formatMinutes(minutes), desc].join('\t')
    })
  }
  return out
}

// ---------------------------------------------------------------- reading a week file

export interface TimesheetRow {
  date: string
  minutes: number
  description: string
}

function validDate(text: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!m) return undefined
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return isoDate(d) === text ? d : undefined
}

/** The data rows of a week file. Comment lines (#), blank lines and the header row are skipped; broken lines are only counted. */
export function parseWeekText(text: string): { rows: TimesheetRow[]; malformed: number } {
  const rows: TimesheetRow[] = []
  let malformed = 0
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line.trim() || line.startsWith('#') || /^Date\tDay\t/i.test(line)) continue
    const f = line.split('\t')
    const dur = f.length >= 6 ? /^\s*(\d+):([0-5]\d)\s*$/.exec(f[4]!) : null
    if (!dur || !validDate(f[0]!.trim())) {
      malformed++
      continue
    }
    rows.push({
      date: f[0]!.trim(),
      minutes: Number(dur[1]) * 60 + Number(dur[2]),
      description: f.slice(5).join(' ').trim() || NO_DESCRIPTION
    })
  }
  return { rows, malformed }
}

export interface Summary {
  text: string
  totalMinutes: number
  /** Lines that could not be read, or are dated outside the week. */
  malformed: number
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Aligned plain text: one row per description, one column per day, totals. `text` is the content of the week file (empty when there is none). */
export function summarize(text: string, week: Date): Summary {
  const mon = mondayOf(week)
  const { rows, malformed: broken } = parseWeekText(text)
  let malformed = broken
  const byDesc = new Map<string, number[]>()
  const dayTotals = [0, 0, 0, 0, 0, 0, 0]
  for (const r of rows) {
    const d = validDate(r.date)!
    const idx = Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(mon.getFullYear(), mon.getMonth(), mon.getDate())) / 86400000)
    if (idx < 0 || idx > 6) {
      malformed++
      continue
    }
    let mins = byDesc.get(r.description)
    if (!mins) byDesc.set(r.description, (mins = [0, 0, 0, 0, 0, 0, 0]))
    mins[idx]! += r.minutes
    dayTotals[idx]! += r.minutes
  }
  const grand = dayTotals.reduce((a, b) => a + b, 0)
  const lines: string[] = [`Timesheet summary, ${weekLabel(mon)}`, '']
  if (byDesc.size === 0) {
    lines.push('No time has been logged for this week.')
  } else {
    const weekend = dayTotals[5]! + dayTotals[6]! > 0
    const cols = weekend ? 7 : 5
    const entries = [...byDesc.entries()]
      .map(([desc, m]) => ({ desc, m, total: m.reduce((a, b) => a + b, 0) }))
      .sort((a, b) => b.total - a.total || a.desc.localeCompare(b.desc))
    const cell = (min: number): string => (min > 0 ? formatMinutes(min) : '-')
    const head = ['Description', ...DAYS.slice(0, cols), 'Total']
    const body = entries.map((e) => [clip(e.desc, SUMMARY_DESC_WIDTH), ...e.m.slice(0, cols).map(cell), formatTotal(e.total)])
    const foot = ['Day total', ...dayTotals.slice(0, cols).map(cell), formatTotal(grand)]
    const all = [head, ...body, foot]
    const widths = head.map((_, c) => Math.max(...all.map((r) => r[c]!.length)))
    // The description column is left aligned, the numbers are right aligned.
    const fmt = (r: string[]): string => r.map((v, c) => (c === 0 ? v.padEnd(widths[c]!) : v.padStart(widths[c]!))).join('  ').trimEnd()
    const rule = '-'.repeat(widths.reduce((a, b) => a + b, 0) + 2 * (widths.length - 1))
    lines.push(fmt(head), rule, ...body.map(fmt), rule, fmt(foot), '', `Grand total: ${formatTotal(grand)}`)
  }
  if (malformed) lines.push('', `${malformed} ${malformed === 1 ? 'line' : 'lines'} could not be read and ${malformed === 1 ? 'was' : 'were'} left out.`)
  return { text: lines.join('\n'), totalMinutes: grand, malformed }
}

// ---------------------------------------------------------------- the reminder

export interface ReminderConfig {
  enabled: boolean
  /** 1 = Monday ... 7 = Sunday. */
  day: number
  /** "HH:MM", local time. */
  time: string
}

export const DEFAULT_REMINDER: ReminderConfig = { enabled: true, day: 5, time: '16:30' }

/** A reminder time as kept in the settings: "H:MM" or "HH:MM" within 0:00-23:59, else `fallback`. Used for both the push from the page and the load from hosts.json. */
export function tidyTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback
}

function parseHm(text: string): { h: number; m: number } | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
  if (!m) return undefined
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < 60 ? { h, m: min } : undefined
}

/** When the reminder of the week `d` is in is due, as epoch ms. */
export function reminderMoment(d: Date, cfg: ReminderConfig): number {
  const parsed = parseHm(cfg.time)
  const t = parsed ?? parseHm(DEFAULT_REMINDER.time)!
  const day = dayStart(mondayOf(d), Math.min(7, Math.max(1, Math.round(cfg.day) || 5)) - 1)
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), t.h, t.m).getTime()
}

/**
 * The next time to show the reminder, and the ISO week it is for; undefined when switched off.
 * `shownWeek` is the week it was last shown for. Once per week. When this week's moment has passed without it being shown
 * (TermBridge was closed), it is due now, but only `atLaunch`: changing the settings to an earlier time must not pop it up at once.
 */
export function nextReminder(cfg: ReminderConfig, shownWeek: string, now: number, atLaunch: boolean): { at: number; week: string } | undefined {
  if (!cfg.enabled) return undefined
  const today = new Date(now)
  const here = weekKey(today)
  if (shownWeek !== here) {
    const at = reminderMoment(today, cfg)
    if (now < at) return { at, week: here }
    if (atLaunch) return { at: now, week: here }
  }
  const nextMonday = dayStart(mondayOf(today), 7)
  return { at: reminderMoment(nextMonday, cfg), week: weekKey(nextMonday) }
}

// ---------------------------------------------------------------- the reminder, scheduled

export interface ReminderHooks {
  now(): number
  config(): ReminderConfig
  /** The ISO week the reminder was last shown for ("" = never). */
  shownWeek(): string
  /** Called just before `fire`, so a crash cannot show it twice. */
  markShown(week: string): void
  fire(): void
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
}

const MAX_WAIT = 2 ** 31 - 1

/** Waits for the next reminder moment with one setTimeout. `arm` again when the settings change. */
export class Reminder {
  private handle: unknown
  private disposed = false

  private readonly h: ReminderHooks

  constructor(hooks: ReminderHooks) {
    this.h = hooks
  }

  /** `atLaunch`: a moment missed this week (TermBridge was closed) is due now. */
  arm(atLaunch = false): void {
    this.cancel()
    if (this.disposed) return
    const now = this.h.now()
    const next = nextReminder(this.h.config(), this.h.shownWeek(), now, atLaunch)
    if (!next) return
    const set = this.h.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
    this.handle = set(() => {
      this.handle = undefined
      if (this.disposed) return
      const t = this.h.now()
      // setTimeout can wake a little early, or very late (the PC slept through a week change).
      if (weekKey(t) !== next.week) return this.arm(true)
      if (t < next.at) return this.arm(false)
      this.h.markShown(next.week)
      this.h.fire()
      this.arm(false)
    }, Math.min(MAX_WAIT, Math.max(0, next.at - now)))
  }

  private cancel(): void {
    if (this.handle === undefined) return
    if (this.h.clearTimeout) this.h.clearTimeout(this.handle)
    else clearTimeout(this.handle as ReturnType<typeof setTimeout>)
    this.handle = undefined
  }

  dispose(): void {
    this.disposed = true
    this.cancel()
  }
}

// ---------------------------------------------------------------- the files

/** What the writer needs from the outside (node:fs and node:path in the app, a temp folder in tests). */
export interface TimesheetFs {
  join(...parts: string[]): string
  /** Creates the folder and its parents. */
  mkdir(dir: string): void
  /** The text of a file, or undefined when it does not exist. */
  read(file: string): string | undefined
  append(file: string, text: string): void
  write(file: string, text: string): void
}

/** Writing a week file failed. `fileName` is the file's name only (it is what may go into the event log). */
export class TimesheetError extends Error {
  readonly fileName: string
  readonly code: string

  constructor(fileName: string, code: string) {
    super(`Could not write ${fileName}`)
    this.fileName = fileName
    this.code = code
  }
}

const EOL = '\r\n'

export class Timesheet {
  private readonly fs: TimesheetFs
  private readonly folder: () => string

  /** `folder` is the folder the files live in; asked every time, because the setting can change. */
  constructor(fs: TimesheetFs, folder: () => string) {
    this.fs = fs
    this.folder = folder
  }

  private fail(fileName: string, err: unknown): never {
    throw new TimesheetError(fileName, String((err as { code?: unknown })?.code ?? 'error'))
  }

  /**
   * Appends the work from `startMs` to `endMs`: one line per day, each to the file of its week (created, with its header, when new).
   * Lines are only ever added at the end. Returns the names of the files written. Throws `TimesheetError`.
   */
  append(startMs: number, endMs: number, description: string, minPartMs = 0): string[] {
    const lines = planLines(startMs, endMs, description, minPartMs)
    const byFile = new Map<string, { weekOf: number; lines: string[] }>()
    for (const l of lines) {
      const entry = byFile.get(l.fileName) ?? { weekOf: l.weekOf, lines: [] }
      entry.lines.push(l.line)
      byFile.set(l.fileName, entry)
    }
    const dir = this.folder()
    for (const [name, entry] of byFile) {
      try {
        this.fs.mkdir(dir)
        const file = this.fs.join(dir, name)
        const existing = this.fs.read(file)
        let text = entry.lines.map((l) => l + EOL).join('')
        if (!existing) text = weekHeader(entry.weekOf).map((l) => l + EOL).join('') + text
        else if (!existing.endsWith('\n')) text = EOL + text
        this.fs.append(file, text)
      } catch (err) {
        this.fail(name, err)
      }
    }
    return [...byFile.keys()]
  }

  /** The text of the file of the week `d` is in; empty when there is none. */
  readWeek(d: Date | number): string {
    try {
      return this.fs.read(this.fs.join(this.folder(), weekFileName(d))) ?? ''
    } catch (err) {
      return this.fail(weekFileName(d), err)
    }
  }

  /** Builds the summary of the week `d` is in and writes it next to the week file (replacing the last one). Throws `TimesheetError`. */
  summary(d: Date | number): { text: string; fileName: string; folder: string } & Pick<Summary, 'totalMinutes' | 'malformed'> {
    const s = summarize(this.readWeek(d), new Date(d))
    const fileName = summaryFileName(d)
    const dir = this.folder()
    try {
      this.fs.mkdir(dir)
      this.fs.write(this.fs.join(dir, fileName), s.text.split('\n').join(EOL) + EOL)
    } catch (err) {
      this.fail(fileName, err)
    }
    return { text: s.text, fileName, folder: dir, totalMinutes: s.totalMinutes, malformed: s.malformed }
  }
}
