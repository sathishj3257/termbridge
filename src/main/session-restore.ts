// Session restore, main process side: keeps <userData>\session.json up to date with what is open,
// and reopens it at the user's request. The pure parts (the record, its validation, the OSC 7
// parser) are in src/shared/session.ts.
//
// Recording: every window's page reports its tabs and layout (`report`); this class adds where the
// windows are and writes the file, at most once a second. It is frozen as soon as quitting starts, so
// the windows that close afterwards cannot wipe it. Until the user has answered the offer (or opened
// a tab of their own) the file is not touched, so ignoring the bar and quitting keeps the old record.
//
// Restoring: the pages are asked to open the tabs without connecting them; then this class tells
// them to connect one at a time (a tab starts when the one before is connected, ended, or after 20 s),
// so password and host-key questions come one after another.
import { app, screen, type BrowserWindow, type Rectangle } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  buildRecord,
  EMPTY_RECORD,
  RESTORE_STEP_MS,
  tabCount,
  tidyReport,
  validateRecord,
  type RecordedWindow,
  type RestoreMode,
  type RestoreRequest,
  type RestoreTab,
  type SessionRecord,
  type WindowReport
} from '../shared/session'
import { MAIN_WINDOW, type HostInfo, type Result, type SessionState } from '../shared/types'
import { describeError } from '../shared/event-words'
import { logEvent } from './events'
import type { Windows } from './windows'

const SAVE_DELAY_MS = 1000
const READY_TIMEOUT_MS = 15000

export interface SessionDeps {
  windows: Windows
  hosts(): HostInfo[]
  mode(): RestoreMode
}

export class SessionRestore {
  private readonly file = path.join(app.getPath('userData'), 'session.json')
  private readonly reports = new Map<number, WindowReport>()
  /** The last session, waiting for the user's answer. Undefined once answered, or when there was nothing to reopen. */
  private pending?: SessionRecord
  /** Where the main window was last time (kept even when the offer is declined). */
  private readonly loaded: SessionRecord
  /** A tab has been reported since start: the file may be overwritten even while the offer is unanswered. */
  private opened = false
  private frozen = false
  private timer?: NodeJS.Timeout
  private lastWritten = ''
  /** Restored tabs waiting for their turn to connect: resolved when the tab is connected or has ended. */
  private readonly waiters = new Map<string, () => void>()

  constructor(private readonly deps: SessionDeps) {
    this.loaded = this.read()
    if (tabCount(this.loaded) > 0) this.pending = this.loaded
  }

  // ---------------------------------------------------------------- reading

  private read(): SessionRecord {
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logEvent('warn', 'session', 'The saved session could not be read; starting without it')
      return { ...EMPTY_RECORD, windows: [] }
    }
    const hosts = this.deps.hosts()
    return validateRecord(raw, {
      hostProtocol: (id) => {
        const host = hosts.find((h) => h.id === id)
        return host ? (host.protocol ?? 'ssh') : undefined
      },
      areas: screen.getAllDisplays().map((d) => d.workArea)
    })
  }

  /** Where the main window was last time, for createMain. */
  mainPlace(): { bounds?: Rectangle; maximized?: boolean } {
    const w = this.loaded.windows.find((x) => x.main)
    return w ? { bounds: w.bounds, maximized: w.maximized } : {}
  }

  // ---------------------------------------------------------------- recording

  /** A window's page says what it shows now. */
  report(windowId: number | undefined, raw: unknown): void {
    if (this.frozen || windowId === undefined) return
    const report = tidyReport(raw)
    if (!report) return
    this.reports.set(windowId, report)
    if (report.tabs.length) this.opened = true
    this.schedule()
  }

  /** A window moved, resized or was maximised. */
  geometryChanged(): void {
    this.schedule()
  }

  /** A tab window is gone: its tabs are closed (the ones it still had were moved to the main window first). */
  windowClosed(id: number): void {
    if (this.frozen || id === MAIN_WINDOW) return
    this.reports.delete(id)
    this.schedule()
  }

  private schedule(): void {
    if (this.frozen || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.write()
    }, SAVE_DELAY_MS)
  }

  /** The record of what is open now. */
  private current(): SessionRecord {
    const windows: RecordedWindow[] = this.deps.windows.numbers().map((id) => {
      const g = this.deps.windows.geometry(id)
      return { main: id === MAIN_WINDOW, report: this.reports.get(id), bounds: g?.bounds, maximized: g?.maximized ?? false }
    })
    return buildRecord(windows)
  }

  /** Writes the record (temp file, then rename, so a crash never leaves half a file). Never throws. */
  private write(): void {
    if (this.pending && !this.opened) return
    try {
      const text = JSON.stringify(this.current(), null, 2)
      if (text === this.lastWritten) return
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      fs.writeFileSync(tmp, text)
      fs.renameSync(tmp, this.file)
      this.lastWritten = text
    } catch (err) {
      // The error code only: its message would carry the profile's path.
      logEvent('warn', 'session', `Saving the session failed (${(err as NodeJS.ErrnoException).code ?? 'error'})`)
    }
  }

  private flushNow(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.write()
  }

  /** Quitting has begun: save what is open right now and ignore everything after. */
  freeze(): void {
    if (this.frozen) return
    this.flushNow()
    this.frozen = true
  }

  // ---------------------------------------------------------------- offering and restoring

  /** The main window's page is ready: offer, reopen or forget the last session as the setting says. */
  mainReady(): void {
    const pending = this.pending
    if (!pending) return
    const mode = this.deps.mode()
    if (mode === 'never') {
      this.pending = undefined
      this.flushNow()
    } else if (mode === 'always') {
      this.reopen().catch((err) => logEvent('error', 'session', `Reopening the last session failed: ${describeError(err)}`))
    } else {
      this.deps.windows.toMain('session:offer', { tabs: tabCount(pending), skipped: pending.temporary })
    }
  }

  /** "No" on the offer bar: the last session is forgotten. */
  dismiss(): void {
    if (!this.pending) return
    this.pending = undefined
    this.flushNow()
  }

  /** "Reopen" (or the setting "always"): opens the saved tabs and connects them one at a time. */
  async reopen(): Promise<Result> {
    const record = this.pending
    if (!record) return { ok: false, message: 'There is nothing to reopen.' }
    this.pending = undefined
    const n = tabCount(record)
    logEvent('info', 'session', `Reopened ${n} tab${n === 1 ? '' : 's'} from last session`)
    const order = await this.open(record)
    void this.connectInOrder(order)
    return { ok: true, message: '' }
  }

  /** Makes the windows and has their pages open the tabs. Returns the tabs in the order they should connect. */
  private async open(record: SessionRecord): Promise<{ win: BrowserWindow; id: string }[]> {
    const hosts = new Map(this.deps.hosts().map((h) => [h.id, h]))
    const order: { win: BrowserWindow; id: string }[] = []
    for (const w of record.windows) {
      let win: BrowserWindow | undefined
      if (w.main) win = this.deps.windows.main()
      else if (w.tabs.length) {
        win = this.deps.windows.createDetached(undefined, { bounds: w.bounds, maximized: w.maximized })
        if (!(await this.deps.windows.waitReady(win, READY_TIMEOUT_MS))) {
          logEvent('warn', 'session', 'A window for the last session did not open')
          continue
        }
      }
      if (!win || win.isDestroyed()) continue
      // A host deleted since the file was read is skipped; the indexes of the others move up.
      const map = new Map<number, number>()
      const tabs: RestoreTab[] = []
      w.tabs.forEach((t, i) => {
        const host = hosts.get(t.hostId)
        if (!host) return
        map.set(i, tabs.length)
        tabs.push({ id: crypto.randomUUID(), host, title: t.title, colors: t.colors, cwd: t.cwd, files: t.files })
      })
      if (!tabs.length) continue
      const request: RestoreRequest = {
        tabs,
        split: w.split,
        sizes: w.sizes,
        shown: (w.shown ?? []).map((i) => map.get(i)).filter((i): i is number => i !== undefined),
        active: w.active === undefined ? undefined : map.get(w.active)
      }
      win.webContents.send('session:restore', request)
      for (const t of tabs) order.push({ win, id: t.id })
    }
    return order
  }

  private async connectInOrder(order: { win: BrowserWindow; id: string }[]): Promise<void> {
    for (const { win, id } of order) {
      if (this.frozen) return
      if (win.isDestroyed()) continue
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          this.waiters.delete(id)
          resolve()
        }
        const timer = setTimeout(done, RESTORE_STEP_MS)
        this.waiters.set(id, done)
        win.webContents.send('session:connect', id)
      })
    }
  }

  /** A session changed state (or its tab was closed): a restored tab that was being waited for has had its turn. */
  sessionState(id: string, state: SessionState | 'released'): void {
    if (state !== 'connecting') this.waiters.get(id)?.()
  }
}
