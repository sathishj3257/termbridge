import { app, shell, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { failureLogText, isRecordKind, kindLogName, LOW_DISK_BYTES, recordFileName, savedLogText, type RecordFailure, type RecordKind } from '../shared/record'
import type { RecordEnded, RecordStarted } from '../shared/types'
import { logEvent } from './events'

// Video recording of a tab (0.29.0), the main process's part: the page encodes (MediaRecorder) and hands the pieces over as they come;
// they are written to the file at once, so a crash leaves a file that plays up to the last piece (the MP4 is fragmented).
// The event log gets fixed wording and counts only: never a file name, folder, tab title or host name.

interface Rec {
  id: string
  wc: WebContents
  kind: RecordKind
  file: string
  stream: fs.WriteStream
  bytes: number
  started: number
  failed?: RecordFailure
  ended: boolean
}

/** Where recordings go unless Settings says otherwise (test hook: TERMBRIDGE_TEST_RECORD_DIR). */
export function defaultRecordFolder(): string {
  return process.env['TERMBRIDGE_TEST_RECORD_DIR'] || path.join(app.getPath('videos'), 'TermBridge Recordings')
}

const REASONS: Record<string, string> = { limit: 'time limit', session: 'session ended', tab: 'tab closed', quit: 'window closing', space: 'disk space', user: '' }

export class Recordings {
  private readonly active = new Map<string, Rec>()
  /** Finished files by id, for "Show in folder" and "Open" (the page never names a path). */
  private readonly done = new Map<string, string>()
  /** The window source a page may capture next: only our own RDP helper window, granted by this process per request. */
  private readonly grants = new Map<number, { id: string; until: number }>()
  private next = 1

  /** Starts a file. Never throws; says what went wrong in `message`. */
  start(wc: WebContents, req: { kind?: unknown; mime?: unknown; title?: unknown; folder?: unknown }): RecordStarted {
    if (!isRecordKind(req.kind) || typeof req.mime !== 'string' || !/^video\/(mp4|webm)(;|$)/.test(req.mime)) return { ok: false, message: 'Recording could not start.' }
    const folder = typeof req.folder === 'string' && req.folder.trim() ? req.folder.trim() : defaultRecordFolder()
    try {
      fs.mkdirSync(folder, { recursive: true })
    } catch {
      logEvent('warn', 'record', failureLogText('folder'))
      return { ok: false, message: 'The recordings folder cannot be created. Choose another one in Settings.' }
    }
    let free: number | undefined
    try {
      const s = fs.statfsSync(folder)
      free = Number(s.bavail) * Number(s.bsize)
    } catch {
      // Unknown: no warning.
    }
    let file = path.join(folder, recordFileName(typeof req.title === 'string' ? req.title : '', new Date(), req.mime))
    let stream: fs.WriteStream | undefined
    for (let n = 1; n < 100 && !stream; n++) {
      const candidate = n === 1 ? file : file.replace(/(\.\w+)$/, ` (${n})$1`)
      try {
        // 'wx': never replaces an existing file.
        const fd = fs.openSync(candidate, 'wx')
        stream = fs.createWriteStream(candidate, { fd })
        file = candidate
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') break
      }
    }
    if (!stream) {
      logEvent('warn', 'record', failureLogText('folder'))
      return { ok: false, message: 'The recording file cannot be created in the recordings folder. Choose another folder in Settings.' }
    }
    const id = `rec${this.next++}`
    const rec: Rec = { id, wc, kind: req.kind, file, stream, bytes: 0, started: Date.now(), ended: false }
    stream.on('error', () => this.fail(rec, 'disk'))
    this.active.set(id, rec)
    // A page that is hidden or covered must keep running its timers, or the recording would stall.
    try {
      wc.setBackgroundThrottling(false)
    } catch {
      // Not fatal.
    }
    wc.once('destroyed', () => void this.end(id, Date.now() - rec.started, 'quit'))
    logEvent('info', 'record', `Recording started (${kindLogName(req.kind)})`)
    return { ok: true, id, freeBytes: free, low: free !== undefined && free < LOW_DISK_BYTES }
  }

  /** One piece of the file. */
  chunk(id: string, data: unknown): void {
    const rec = this.active.get(id)
    if (!rec || rec.ended || rec.failed) return
    const buf = data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.isBuffer(data) ? data : null
    if (!buf || buf.length === 0) return
    rec.bytes += buf.length
    rec.stream.write(buf)
  }

  private fail(rec: Rec, why: RecordFailure): void {
    if (rec.failed) return
    rec.failed = why
    logEvent('warn', 'record', failureLogText(why))
    if (!rec.wc.isDestroyed()) rec.wc.send('record:failed', rec.id, why)
  }

  /** Closes the file. `reason` says why a recording stopped by itself (the page's words: limit, session, tab, quit, space). */
  async end(id: string, ms: unknown, reason?: unknown, failure?: unknown): Promise<RecordEnded> {
    const rec = this.active.get(id)
    if (!rec || rec.ended) return { ok: false, message: 'Not recording.' }
    rec.ended = true
    const why = typeof reason === 'string' ? REASONS[reason] : undefined
    if (why) logEvent('info', 'record', `Recording stopped (${why})`)
    if (failure === 'encoder' || failure === 'capture') this.fail(rec, failure)
    await new Promise<void>((resolve) => rec.stream.end(resolve))
    this.active.delete(id)
    if (!this.has(rec.wc)) {
      try {
        if (!rec.wc.isDestroyed()) rec.wc.setBackgroundThrottling(true)
      } catch {
        // Not fatal.
      }
    }
    let bytes = rec.bytes
    try {
      bytes = fs.statSync(rec.file).size
    } catch {
      // Keep the count.
    }
    const duration = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : Date.now() - rec.started
    if (rec.failed === 'disk' || rec.failed === 'encoder' || rec.failed === 'capture') {
      // What was written is kept when it is anything at all; an empty file is removed.
      if (bytes < 1024) {
        try {
          fs.unlinkSync(rec.file)
        } catch {
          // Gone already.
        }
        return { ok: false, message: failureMessage(rec.failed) }
      }
    } else if (bytes === 0) {
      try {
        fs.unlinkSync(rec.file)
      } catch {
        // Gone already.
      }
      logEvent('warn', 'record', failureLogText('encoder'))
      return { ok: false, message: failureMessage('encoder') }
    }
    this.done.set(id, rec.file)
    logEvent('info', 'record', savedLogText(duration, bytes))
    return { ok: true, id, bytes, ms: duration, partial: rec.failed ? failureMessage(rec.failed) : undefined }
  }

  private has(wc: WebContents): boolean {
    for (const r of this.active.values()) if (r.wc === wc) return true
    return false
  }

  /** How many recordings this page has running. */
  count(wc: WebContents): number {
    let n = 0
    for (const r of this.active.values()) if (r.wc === wc) n++
    return n
  }

  /** Asks the page to stop and save everything it is recording, and waits (at most `limit` ms) until the files are closed. */
  async finish(wc: WebContents, limit = 8000): Promise<void> {
    if (this.count(wc) === 0 || wc.isDestroyed()) return
    wc.send('record:finalize')
    const end = Date.now() + limit
    while (this.count(wc) > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50))
    // The page did not answer in time: close what is there (a fragmented MP4 still plays).
    for (const r of [...this.active.values()]) if (r.wc === wc) await this.end(r.id, Date.now() - r.started, 'quit')
  }

  /** Test hook: TERMBRIDGE_TEST_RECORD_OPEN=record opens nothing and records what would have been opened in globalThis.__termbridgeRecordOpened. */
  private open(kind: 'show' | 'open', id: string): void {
    const file = this.done.get(id)
    if (!file || !fs.existsSync(file)) return
    if (process.env['TERMBRIDGE_TEST_RECORD_OPEN'] === 'record') {
      const g = globalThis as { __termbridgeRecordOpened?: { what: string; file: string }[] }
      ;(g.__termbridgeRecordOpened ??= []).push({ what: kind, file })
      return
    }
    if (kind === 'show') shell.showItemInFolder(file)
    else void shell.openPath(file)
  }

  show(id: string): void {
    this.open('show', id)
  }

  openFile(id: string): void {
    this.open('open', id)
  }

  /** Opens the recordings folder (Settings). */
  openFolder(folder: unknown): void {
    const dir = typeof folder === 'string' && folder.trim() ? folder.trim() : defaultRecordFolder()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      return
    }
    if (process.env['TERMBRIDGE_TEST_RECORD_OPEN'] === 'record') {
      const g = globalThis as { __termbridgeRecordOpened?: { what: string; file: string }[] }
      ;(g.__termbridgeRecordOpened ??= []).push({ what: 'folder', file: dir })
      return
    }
    void shell.openPath(dir)
  }

  // ---------------------------------------------------------------- the RDP helper's window

  /** The page may capture this one window (the RDP helper's own, named by this process) with its next getDisplayMedia call. */
  grant(wc: WebContents, hwnd: string): void {
    // Good for a few seconds: the page asks for the capture right after.
    this.grants.set(wc.id, { id: `window:${hwnd}:0`, until: Date.now() + 8000 })
  }

  /**
   * Answers getDisplayMedia: the granted window and nothing else, once. Never a picker, never a screen, never another program's window.
   * `callback({})` refuses.
   */
  displayRequest(wc: WebContents | null | undefined, callback: (streams: { video?: { id: string; name: string } }) => void): void {
    const grant = wc ? this.grants.get(wc.id) : undefined
    if (wc) this.grants.delete(wc.id)
    if (!grant || grant.until < Date.now()) return callback({})
    callback({ video: { id: grant.id, name: 'Remote Desktop' } })
  }
}

function failureMessage(why: RecordFailure): string {
  switch (why) {
    case 'disk':
      return 'The recording stopped because it could not be written (is the disk full?).'
    case 'folder':
      return 'The recordings folder cannot be used.'
    case 'capture':
      return 'The picture of this tab could not be captured.'
    default:
      return 'The video could not be made (the encoder failed).'
  }
}
