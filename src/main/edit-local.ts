// "Edit locally": a remote file is copied to a temp folder, opened in a local editor, and every
// save is uploaded back (safely: see safe-upload.ts). The event log gets fixed wording and an error category only, never
// file names, host names, paths or contents; the pop-ups and the status line may show names (they are for the user only).
import { dialog, shell, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SFTPWrapper } from 'ssh2'
import {
  classifySaveError,
  connectionProblem,
  failureLabel,
  localWriteProblem,
  saveErrorText,
  type Classified
} from '../shared/save-safety'
import type { PromptField, Result } from '../shared/types'
import { editorArgs, isRunnable } from '../shared/path-links'
import { logEvent } from './events'
import { safeUpload, UploadError, type UploadOutcome } from './safe-upload'
import * as files from './sftp'

export interface EditDeps {
  sftp(sessionId: string): Promise<SFTPWrapper>
  /** Messages to the page; the first argument is the session id, so they reach the window that shows the session. */
  send(channel: string, ...args: unknown[]): void
  /** The window a session's dialogs open over; with no session id, any window that is left (quitting). */
  window(sessionId?: string): BrowserWindow | undefined
  /** The session's host name, for the pop-ups (never for the event log). */
  label(sessionId: string): string
  /** Asks in the page's own prompt box (in the window that shows the session); null when cancelled. */
  prompt(sessionId: string, title: string, message: string, fields: PromptField[]): Promise<string[] | null>
}

/** What a test hook records about a pop-up that would have been shown. */
export interface RecordedBox {
  kind: 'save-error' | 'local-error' | 'saved-elsewhere' | 'replace' | 'folder'
  title: string
  message: string
  detail: string
  buttons: string[]
  answer: string
  /** For the folder question: the folder offered. */
  folderDefault?: string
}

const BIG_FILE = 20 * 1024 * 1024
const DEBOUNCE_MS = 400

interface Edit {
  sessionId: string
  remote: string
  name: string
  host: string
  dir: string
  local: string
  watcher?: fs.FSWatcher
  timer?: NodeJS.Timeout
  /** Size and mtime of the server's file as of our last download or upload. */
  size: number
  mtime: number
  /** sha1 of the content last downloaded or uploaded. */
  hash: string
  /** The newest save is not on the server (yet). */
  pending: boolean
  /** Content the user chose not to upload over a changed server copy: not asked again. */
  declined?: string
  /** Content whose upload failed and was reported in a pop-up: not tried again until the user saves something else (or presses Retry). */
  failedHash?: string
  /** A save-error pop-up is open for this file: no second one is stacked. */
  popup?: boolean
  busy: boolean
  again: boolean
  closed: boolean
}

const sha1 = (data: Buffer): string => crypto.createHash('sha1').update(data).digest('hex')
const clock = (): string => new Date().toTimeString().slice(0, 5)

/** The test hook: with TERMBRIDGE_TEST_EDITOR=record nothing is opened and dialogs are answered by env vars. */
const testMode = (): boolean => process.env['TERMBRIDGE_TEST_EDITOR'] === 'record'

/** A remote name made safe as a Windows file name (the server may allow characters Windows does not). */
function localName(remote: string): string {
  const base = path.posix.basename(remote).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '')
  return base && base !== '.' && base !== '..' ? base : 'file'
}

/** Test hook: boxes that would have been shown are recorded here (and answered from TERMBRIDGE_TEST_SAVE_ERROR) instead. */
function record(box: RecordedBox): void {
  const g = globalThis as { __termbridgeSaveErrors?: RecordedBox[] }
  ;(g.__termbridgeSaveErrors ??= []).push(box)
}

/** Test hook: a function that may change the answer to a recorded box (it can also change the fake server, then say 'retry'). */
function hook(box: RecordedBox): string | undefined {
  const fn = (globalThis as { __termbridgeSaveErrorHook?: (b: RecordedBox) => string | undefined }).__termbridgeSaveErrorHook
  return fn?.(box)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** A line (and column) to open the file at, for editors that take one. */
export interface LineAt {
  line?: number
  col?: number
}

export class EditLocal {
  private readonly edits = new Map<string, Edit>()
  private readonly opening = new Map<string, Promise<Result>>()

  constructor(private readonly deps: EditDeps) {}

  private root(): string {
    // Test hook (only under TERMBRIDGE_TEST_EDITOR=record): where the local copies go, to try a folder that cannot be written.
    const test = testMode() ? process.env['TERMBRIDGE_TEST_EDIT_ROOT'] : undefined
    return test || path.join(os.tmpdir(), 'TermBridge-edit')
  }

  private key(sessionId: string, remote: string): string {
    return `${sessionId}\u0000${remote}`
  }

  private tell(e: Edit, text: string): void {
    this.deps.send('sftp:editStatus', e.sessionId, text)
  }

  edit(sessionId: string, remote: string, editor: string, at?: LineAt): Promise<Result> {
    const key = this.key(sessionId, remote)
    // A double-click twice in a row must not start two downloads.
    const running = this.opening.get(key)
    if (running) return running
    const p = this.open(sessionId, remote, editor, at).finally(() => this.opening.delete(key))
    this.opening.set(key, p)
    return p
  }

  private async open(sessionId: string, remote: string, editor: string, at?: LineAt): Promise<Result> {
    const existing = this.edits.get(this.key(sessionId, remote))
    // Already being edited: the local copy is reused, but the server is looked at first. A copy with
    // changes that are not on the server yet is never overwritten without asking.
    if (existing && !existing.closed) return this.reopen(existing, editor, at)
    let dir = ''
    try {
      const sftp = await this.deps.sftp(sessionId)
      const stat = await files.stat(sftp, remote)
      if (stat.isDirectory()) return { ok: false, message: 'That is a folder.' }
      if (stat.size > BIG_FILE && !(await this.confirmBig(sessionId, path.posix.basename(remote), stat.size))) return { ok: false, message: '' }
      dir = path.join(this.root(), sessionId, crypto.randomBytes(4).toString('hex'))
      await fs.promises.mkdir(dir, { recursive: true })
      const name = localName(remote)
      const local = path.join(dir, name)
      await files.download(sftp, remote, local, false, () => {})
      const e: Edit = {
        sessionId, remote, name, dir, local,
        host: this.deps.label(sessionId),
        size: stat.size, mtime: stat.mtime,
        hash: sha1(await fs.promises.readFile(local)),
        pending: false, busy: false, again: false, closed: false
      }
      const r = await this.launch(e, editor, at)
      if (!r.ok) {
        await fs.promises.rm(dir, { recursive: true, force: true })
        return r
      }
      // Watch the folder, not the file: many editors save by writing a temp file and renaming it over the original.
      e.watcher = fs.watch(dir, { persistent: false }, (_ev, changed) => {
        if (changed && changed.toLowerCase() !== name.toLowerCase()) return
        clearTimeout(e.timer)
        e.timer = setTimeout(() => void this.sync(e), DEBOUNCE_MS)
      })
      e.watcher.on('error', () => {})
      this.edits.set(this.key(sessionId, remote), e)
      logEvent('info', 'edit', 'Opened a remote file for editing')
      return { ok: true, message: `Editing ${e.name}. Saves are uploaded.` }
    } catch (err) {
      if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
      const message = err instanceof Error ? err.message : String(err)
      const why = localWriteProblem(err)
      logEvent('warn', 'edit', `Could not open a remote file for editing (${why ? 'the local copy could not be written' : failureLabel(classifySaveError(err))})`)
      // The local copy could not be written (disk full, no permission): a pop-up, not just the line in the file panel.
      if (why) void this.localProblem(sessionId, path.posix.basename(remote), why)
      return { ok: false, message }
    }
  }

  /** The folder for local copies cannot be written: tells the user in a pop-up. */
  private async localProblem(sessionId: string, name: string, why: string): Promise<void> {
    const text = { title: `Couldn't open ${name} for editing`, message: why, detail: 'The file was not changed on the server. Free some space or check the folder for local copies, then try again.' }
    if (testMode()) {
      const box: RecordedBox = { kind: 'local-error', ...text, buttons: ['OK'], answer: 'ok' }
      record(box)
      hook(box)
      return
    }
    const win = this.deps.window(sessionId)
    await this.box(win, { type: 'error', ...text, buttons: ['OK'], defaultId: 0 }).catch(() => {})
  }

  /** A file that is already open for editing is opened again: pick up what changed on the server meanwhile. */
  private async reopen(e: Edit, editor: string, at?: LineAt): Promise<Result> {
    // An upload that is running will change the server's size and mtime: let it finish first.
    while (e.busy && !e.closed) await new Promise((r) => setTimeout(r, 50))
    if (e.closed) return { ok: false, message: 'The session was closed.' }
    e.busy = true // saves seen while we compare and download wait until we are done
    try {
      const sftp = await this.deps.sftp(e.sessionId)
      let server: Awaited<ReturnType<typeof files.stat>>
      try {
        server = await files.stat(sftp, e.remote)
      } catch (err) {
        const gone = (err as { code?: unknown }).code === 2 || /no such file/i.test(err instanceof Error ? err.message : String(err))
        if (!gone) throw err
        logEvent('warn', 'edit', 'An edited file is no longer on the server')
        return { ok: false, message: `${e.name} is no longer on the server.` }
      }
      if (server.size === e.size && server.mtime === e.mtime) return await this.launch(e, editor, at)
      let local: string | null = null
      try {
        local = sha1(await fs.promises.readFile(e.local))
      } catch {
        // The local copy is gone or being replaced right now: the server's version is the one to use.
      }
      if (local !== null && local !== e.hash) {
        const answer = await this.askRefresh(e)
        if (answer === 'cancel') return { ok: false, message: '' }
        if (answer === 'keep') return await this.launch(e, editor, at)
      }
      await this.refresh(e, sftp, server)
      logEvent('info', 'edit', 'Reloaded an edited file from the server')
      const message = `Reloaded ${e.name} from the server.`
      this.tell(e, message)
      const r = await this.launch(e, editor, at)
      return r.ok ? { ok: true, message } : r
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logEvent('warn', 'edit', `Could not reload an edited file (${failureLabel(classifySaveError(err))})`)
      return { ok: false, message }
    } finally {
      e.busy = false
      if (e.again && !e.closed) {
        e.again = false
        void this.sync(e)
      }
    }
  }

  /**
   * Downloads the server's file over the local copy, same path. It goes to a temp file in the same folder
   * first (the folder watcher ignores other names), then is renamed over the copy, as editors save. The
   * tracked hash/size/mtime are updated before the rename, so the watcher's sync sees "unchanged" and
   * does not upload it back.
   */
  private async refresh(e: Edit, sftp: SFTPWrapper, server: { size: number; mtime: number }): Promise<void> {
    const tmp = path.join(e.dir, `.refresh-${crypto.randomBytes(4).toString('hex')}.tmp`)
    try {
      await files.download(sftp, e.remote, tmp, false, () => {})
      const hash = sha1(await fs.promises.readFile(tmp))
      e.size = server.size
      e.mtime = server.mtime
      e.hash = hash
      e.pending = false
      e.declined = undefined
      try {
        await fs.promises.rename(tmp, e.local)
      } catch {
        // An editor that keeps the file open without allowing a rename over it: write into the file instead.
        await fs.promises.copyFile(tmp, e.local)
      }
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => {})
    }
  }

  private async askRefresh(e: Edit): Promise<'server' | 'keep' | 'cancel'> {
    // Test hook: TERMBRIDGE_TEST_EDIT_REFRESH=server|keep|cancel answers it (default cancel).
    if (testMode()) {
      const a = process.env['TERMBRIDGE_TEST_EDIT_REFRESH']
      return a === 'server' || a === 'keep' ? a : 'cancel'
    }
    const win = this.deps.window(e.sessionId)
    if (!win) return 'cancel'
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'File changed on the server',
      message: `${e.name} changed on the server`,
      detail: 'Your copy has changes that are not uploaded yet. Using the server\'s version replaces your copy and loses those changes.',
      buttons: ["Use the server's version", 'Keep my copy', 'Cancel'],
      defaultId: 2,
      cancelId: 2
    })
    return response === 0 ? 'server' : response === 1 ? 'keep' : 'cancel'
  }

  private async confirmBig(sessionId: string, name: string, size: number): Promise<boolean> {
    const win = this.deps.window(sessionId)
    if (!win || testMode()) return testMode()
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Large file',
      message: `${name} is ${(size / 1024 / 1024).toFixed(0)} MB`,
      detail: 'It has to be downloaded completely before it can be edited, and uploaded again after every save.',
      buttons: ['Download and edit', 'Cancel'],
      defaultId: 1,
      cancelId: 1
    })
    return response === 0
  }

  private async launch(e: Edit, editor: string, at?: LineAt): Promise<Result> {
    const exe = editor.trim()
    // No editor set: Windows would open the file with whatever is registered for it, and for a program or script that means running it.
    if (!exe && isRunnable(e.name)) return { ok: false, message: 'This kind of file is not opened without an editor. Choose an editor in Settings.' }
    // Test hook: what would have been started is recorded (globalThis.__termbridgeEditLaunches).
    if (testMode()) {
      const g = globalThis as { __termbridgeEditLaunches?: Array<Record<string, unknown>> }
      ;(g.__termbridgeEditLaunches ??= []).push({ remote: e.remote, editor: exe, args: exe ? editorArgs(exe, e.local, at?.line, at?.col) : [e.local], line: at?.line ?? null })
      return { ok: true, message: '' }
    }
    if (!exe) {
      const problem = await shell.openPath(e.local)
      return problem ? { ok: false, message: problem } : { ok: true, message: '' }
    }
    // The setting comes from the page: it must name an existing program by full path.
    if (!path.isAbsolute(exe) || !fs.existsSync(exe)) return { ok: false, message: `The editor was not found: ${exe}` }
    return new Promise<Result>((resolve) => {
      const child = spawn(exe, editorArgs(exe, e.local, at?.line, at?.col), { detached: true, stdio: 'ignore' })
      child.once('error', (err) => resolve({ ok: false, message: `Could not start the editor: ${err.message}` }))
      child.once('spawn', () => {
        child.unref()
        resolve({ ok: true, message: '' })
      })
    })
  }

  /** Looks at the local copy and uploads it if it changed. Calls for the same file run one at a time. */
  private async sync(e: Edit): Promise<void> {
    if (e.closed) return
    if (e.busy) {
      e.again = true
      return
    }
    e.busy = true
    try {
      do {
        e.again = false
        await this.syncOnce(e)
      } while (e.again && !e.closed)
    } finally {
      e.busy = false
    }
  }

  private async syncOnce(e: Edit): Promise<void> {
    let data: Buffer
    try {
      data = await fs.promises.readFile(e.local)
    } catch {
      return // between the editor's delete and rename: its next event follows
    }
    const hash = sha1(data)
    if (hash === e.hash) {
      e.pending = false
      return
    }
    if (hash === e.declined) return
    // A failed save was reported in a pop-up: the same content is not tried (and not reported) again until the user saves
    // something else, or presses Retry.
    if (hash === e.failedHash) return
    e.pending = true
    let sftp: SFTPWrapper
    try {
      sftp = await this.deps.sftp(e.sessionId)
    } catch {
      this.tell(e, `${e.name} will upload when reconnected`)
      return
    }
    let how: UploadOutcome | undefined
    try {
      const remote = await files.stat(sftp, e.remote).catch(() => null)
      if (!remote || remote.size !== e.size || remote.mtime !== e.mtime) {
        logEvent('warn', 'edit', 'An edited file changed on the server since it was opened')
        if (!(await this.askOverwrite(e))) {
          e.declined = hash
          logEvent('warn', 'edit', 'An edited file was not uploaded: it changed on the server')
          this.tell(e, `${e.name} not uploaded (changed on the server)`)
          return
        }
      }
      how = await safeUpload(sftp, e.remote, data)
      const after = await files.stat(sftp, e.remote)
      e.size = after.size
      e.mtime = after.mtime
      e.hash = hash
      e.pending = false
      e.declined = undefined
      e.failedHash = undefined
      logEvent('info', 'edit', how.method === 'replace' ? 'Uploaded an edited file (replaced in one step)' : `Uploaded an edited file (written in place: ${how.fallback ?? 'fallback'})`)
      this.tell(e, `Uploaded ${e.name} ${clock()}`)
    } catch (err) {
      const inner = err instanceof UploadError ? err.error : err
      const c = classifySaveError(inner, err instanceof UploadError ? err.stage : 'other')
      if (connectionProblem(inner)) {
        logEvent('warn', 'edit', 'Upload of an edited file waits for a reconnect')
        this.tell(e, `${e.name} will upload when reconnected`)
        return
      }
      logEvent('warn', 'edit', `Upload of an edited file failed (${failureLabel(c)}${err instanceof UploadError && err.inPlace ? ', written in place' : ''})`)
      this.tell(e, `Upload of ${e.name} failed: ${c.message}`)
      e.failedHash = hash
      // Was the server's file being written over (the in-place fallback)? Then it may have been cut short.
      const incomplete = err instanceof UploadError && err.inPlace ? await this.serverChanged(e, sftp) : false
      void this.saveFailed(e, c, incomplete)
    }
  }

  /** Is the server's file no longer the size and time we last saw? (Unknown, because it cannot be looked at, counts as changed.) */
  private async serverChanged(e: Edit, sftp: SFTPWrapper): Promise<boolean> {
    try {
      const s = await files.stat(sftp, e.remote)
      return s.size !== e.size || s.mtime !== e.mtime
    } catch {
      return true
    }
  }

  private box(win: BrowserWindow | undefined, options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
    return win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
  }

  /**
   * The save failed for a reason that waiting will not fix: a pop-up over the window the session is in, with Retry, "Save to another
   * folder…", "Show local copy" and Close. One at a time per file: a save that fails while it is open only updates the status line
   * (Retry reads the local file again, so it always uploads the newest content).
   */
  private async saveFailed(e: Edit, first: Classified, firstIncomplete: boolean): Promise<void> {
    if (e.popup || e.closed) return
    e.popup = true
    let c = first
    let incomplete = firstIncomplete
    try {
      for (let step = 0; !e.closed; step++) {
        const answer = await this.askSaveError(e, c, incomplete, step)
        if (answer === 'retry') {
          e.failedHash = undefined
          e.popup = false
          void this.sync(e)
          return
        }
        if (answer === 'show') {
          this.showLocal(e)
          continue
        }
        if (answer === 'other') {
          const r = await this.saveElsewhere(e)
          if (r.done) return
          if (r.failure) {
            c = r.failure
            incomplete = false
          }
          continue
        }
        return // Close
      }
    } finally {
      e.popup = false
    }
  }

  /** The five-way question. `step` counts the answers given in this pop-up (a test hook answers a list of them). */
  private async askSaveError(e: Edit, c: Classified, incomplete: boolean, step: number): Promise<'retry' | 'other' | 'show' | 'close'> {
    const text = saveErrorText(e.name, e.host, c, incomplete)
    const buttons = ['Retry', 'Save to another folder…', 'Show local copy', 'Close']
    const names = ['retry', 'other', 'show', 'close'] as const
    if (testMode()) {
      // TERMBRIDGE_TEST_SAVE_ERROR=retry|other|show|close, or a comma list answered one by one (later answers: close).
      const list = (process.env['TERMBRIDGE_TEST_SAVE_ERROR'] ?? 'close').split(',')
      const box: RecordedBox = { kind: 'save-error', ...text, buttons, answer: list[step] ?? 'close' }
      record(box)
      const hold = Number(process.env['TERMBRIDGE_TEST_SAVE_ERROR_HOLD_MS'])
      if (hold > 0) await sleep(hold)
      box.answer = hook(box) ?? box.answer
      return names.find((n) => n === box.answer) ?? 'close'
    }
    const win = this.deps.window(e.sessionId)
    if (!win) return 'close'
    // Impossible to miss: the window comes forward even when it was minimised.
    if (win.isMinimized()) win.restore()
    win.show()
    const { response } = await this.box(win, {
      type: incomplete ? 'error' : 'warning',
      ...text,
      buttons,
      defaultId: 0,
      cancelId: 3,
      noLink: true
    })
    return names[response] ?? 'close'
  }

  private showLocal(e: Edit): void {
    if (testMode()) {
      const g = globalThis as { __termbridgeShown?: string[] }
      ;(g.__termbridgeShown ??= []).push(e.local)
      return
    }
    shell.showItemInFolder(e.local)
  }

  /** "Save to another folder…": the same content goes to <folder>/<name> on the server. The edit keeps watching the original path. */
  private async saveElsewhere(e: Edit): Promise<{ done: boolean; failure?: Classified }> {
    const remoteName = path.posix.basename(e.remote)
    try {
      const sftp = await this.deps.sftp(e.sessionId)
      const home = await files.home(sftp)
      let typed: string
      const title = 'Save to another folder'
      const message = `Folder on ${e.host} to save ${remoteName} in`
      if (testMode()) {
        typed = process.env['TERMBRIDGE_TEST_SAVE_FOLDER'] ?? ''
        const box: RecordedBox = { kind: 'folder', title, message, detail: '', buttons: ['OK', 'Cancel'], answer: typed ? 'ok' : 'cancel', folderDefault: home }
        record(box)
      } else {
        const answers = await this.deps.prompt(e.sessionId, title, message, [{ label: 'Folder', secret: false, value: home }])
        typed = answers?.[0] ?? ''
      }
      let folder = typed.trim()
      if (!folder) return { done: false }
      if (!folder.startsWith('/')) folder = files.rjoin(home, folder)
      folder = folder.length > 1 ? folder.replace(/\/+$/, '') : folder
      const isFolder = await files.stat(sftp, folder).then((s) => s.isDirectory(), () => false)
      if (!isFolder) {
        await this.info(e, 'error', `${folder} is not a folder on the server`, 'Choose a folder that exists.', 'folder')
        return { done: false }
      }
      const target = files.rjoin(folder, remoteName)
      if (await files.exists(sftp, target)) {
        if (!(await this.confirmReplace(e, target))) return { done: false }
      }
      const data = await fs.promises.readFile(e.local)
      const how = await safeUpload(sftp, target, data, true)
      logEvent('info', 'edit', how.method === 'replace' ? 'Saved an edited file to another folder (replaced in one step)' : 'Saved an edited file to another folder (written in place)')
      this.tell(e, `Saved ${remoteName} to ${folder}`)
      await this.info(e, 'info', `Saved ${remoteName} to ${target}`, `Your edits are still watched: the next save goes to the original file (${e.remote}).`, 'saved-elsewhere')
      return { done: true }
    } catch (err) {
      const inner = err instanceof UploadError ? err.error : err
      const c = classifySaveError(inner, err instanceof UploadError ? err.stage : 'other')
      logEvent('warn', 'edit', `Saving an edited file to another folder failed (${failureLabel(c)})`)
      return { done: false, failure: c }
    }
  }

  private async info(e: Edit, type: 'info' | 'error', message: string, detail: string, kind: RecordedBox['kind']): Promise<void> {
    if (testMode()) {
      const box: RecordedBox = { kind, title: kind === 'saved-elsewhere' ? 'Saved to another folder' : 'Save to another folder', message, detail, buttons: ['OK'], answer: 'ok' }
      record(box)
      hook(box)
      return
    }
    await this.box(this.deps.window(e.sessionId), { type, title: kind === 'saved-elsewhere' ? 'Saved to another folder' : 'Save to another folder', message, detail, buttons: ['OK'], defaultId: 0 })
  }

  private async confirmReplace(e: Edit, target: string): Promise<boolean> {
    const message = `${path.posix.basename(target)} already exists there`
    const detail = `${target}\n\nSaving replaces it.`
    if (testMode()) {
      const answer = process.env['TERMBRIDGE_TEST_CONFLICT'] === 'overwrite' ? 'replace' : 'cancel'
      record({ kind: 'replace', title: 'File exists', message, detail, buttons: ['Replace', 'Cancel'], answer })
      return answer === 'replace'
    }
    const { response } = await this.box(this.deps.window(e.sessionId), { type: 'warning', title: 'File exists', message, detail, buttons: ['Replace', 'Cancel'], defaultId: 1, cancelId: 1 })
    return response === 0
  }

  private async askOverwrite(e: Edit): Promise<boolean> {
    // Test hook: no dialog under TERMBRIDGE_TEST_EDITOR=record; TERMBRIDGE_TEST_CONFLICT=overwrite|skip answers it.
    if (testMode()) return process.env['TERMBRIDGE_TEST_CONFLICT'] === 'overwrite'
    const win = this.deps.window(e.sessionId)
    if (!win) return false
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'File changed on the server',
      message: `${e.name} was changed on the server after you opened it`,
      detail: `${e.remote}\n\nUploading your saved copy replaces the server's version.`,
      buttons: ['Overwrite the server copy', "Don't upload"],
      defaultId: 1,
      cancelId: 1
    })
    return response === 0
  }

  /** The session reconnected: uploads that were waiting (or failed) are tried again. */
  reconnected(sessionId: string): void {
    for (const e of this.edits.values()) if (e.sessionId === sessionId && e.pending) void this.sync(e)
  }

  /** Stops watching a session's files and deletes its temp copies. Returns the files kept because their last save never reached the server. */
  closeSession(sessionId: string): string[] {
    const kept: string[] = []
    for (const [key, e] of this.edits) {
      if (e.sessionId !== sessionId) continue
      e.closed = true
      clearTimeout(e.timer)
      e.watcher?.close()
      this.edits.delete(key)
      if (e.pending) {
        kept.push(e.local)
        logEvent('warn', 'edit', 'An edited file was not uploaded; the local copy was kept')
      } else {
        fs.rmSync(e.dir, { recursive: true, force: true })
      }
    }
    try {
      fs.rmdirSync(path.join(this.root(), sessionId)) // only succeeds when nothing was kept
      fs.rmdirSync(this.root())
    } catch {
      // Kept files, or another session's folder, are still in there.
    }
    return kept
  }

  closeAll(): string[] {
    const ids = new Set([...this.edits.values()].map((e) => e.sessionId))
    return [...ids].flatMap((id) => this.closeSession(id))
  }

  /** Tells the user where unsent files were left, over `over` (the window the session was in) or any window left. */
  async warnKept(kept: string[], over?: BrowserWindow): Promise<void> {
    if (!kept.length) return
    const win = over && !over.isDestroyed() ? over : this.deps.window()
    if (!win) return
    await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Edited files were not uploaded',
      message: `${kept.length} edited file${kept.length === 1 ? ' was' : 's were'} not uploaded to the server`,
      detail: `The local copies were kept:\n${kept.join('\n')}`,
      buttons: ['OK']
    })
  }
}
