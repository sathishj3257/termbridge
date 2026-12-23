import { app, BrowserWindow, Menu, Notification, clipboard, dialog, ipcMain, session as electronSession, shell, webContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRestoreMode } from '../shared/session'
import { nearestFolder } from './helper'
import type { PaletteTab } from '../shared/types'
import { parseClock, parseCountdown, parseDuration, parseEntry } from '../shared/timer-parse'
import { MIN_SEGMENT_MS, Reminder, Timesheet, TimesheetError, tidyTime, weekKey } from '../shared/timesheet'
import {
  MAIN_WINDOW,
  SIGNALS,
  type FolderMoveResult,
  type HostInput,
  type LogOptions,
  type MobaImportOptions,
  type MobaScan,
  type MrngImportOptions,
  type MrngScan,
  type PromptField,
  type ProfileInput,
  type ProfileSaveResult,
  type PromptRequest,
  type Rect,
  type Result,
  type SessionState,
  type SftpListing,
  type TimerAction,
  type TimerArg,
  type TimerSpec,
  type TimesheetEntry,
  type TimesheetSummary
} from '../shared/types'
import { loginCommandProblem } from '../shared/after-login'
import { isCharset } from '../shared/charset'
import { logEvent, logsDir, pruneOldLogs, recentEvents } from './events'
import { EditLocal } from './edit-local'
import { detectShells } from './local-shells'
import { listSerialPorts } from './serial'
import { normalizePort, serialProblem, type SerialSettings } from '../shared/serial'
import { CUSTOM_SHELL, MAX_SHELL_PATH, tidyShellText } from '../shared/local-shell'
import { installedMobaFiles, readMobaText } from './moba'
import { describeError, errorCode } from '../shared/event-words'
import { classifySaveError, failureLabel } from '../shared/save-safety'
import { installedMrngFiles, mrngDecryptAll, openMrng, readMrngText, type MrngOpened } from './mrng'
import { mrngToHostInputs, XmlError } from '../shared/mrng'
import { readPuttySessions } from './putty'
import { mobaToHostInputs, parseMobaSessions, splitMobaDuplicates, type MobaParse, type MobaSession } from '../shared/moba'
import { SessionRestore } from './session-restore'
import { defaultLogFolder, flushLogs, hasLiveLogs } from './session-log'
import * as files from './sftp'
import * as links from './path-links'
import { SessionManager } from './ssh'
import { defaultRecordFolder, Recordings } from './record'
import { Store } from './store'
import { DEFAULT_BREAK_MS, DEFAULT_LONG_MS, DEFAULT_WORK_MS, NEEDS_DESCRIPTION, Timers, tidyDescription, type ActArg, type NewTimer } from './timers'
import { Updater } from './updates'
import { Windows } from './windows'
import { XServer } from './xserver'

// Every window of the app, and which of them shows which session. Set up in whenReady.
let windows: Windows

// Errors nobody caught. The monitor only watches: Electron still shows its own error dialog.
process.on('uncaughtExceptionMonitor', (err) => logEvent('error', 'main', `Uncaught exception: ${describeError(err)}`))
process.on('unhandledRejection', (reason) => logEvent('error', 'main', `Unhandled promise rejection: ${describeError(reason)}`))

/** The logging settings from the page, checked: it is not trusted to send anything else. */
function logOptions(value: unknown): LogOptions {
  const v = (value ?? {}) as Partial<LogOptions>
  return { folder: typeof v.folder === 'string' ? v.folder.trim() : '', timestamps: !!v.timestamps }
}
const ISSUES_URL = 'https://github.com/sathishj3257/termbridge/issues'
const LICENCE_URL = 'https://polyformproject.org/licenses/shield/1.0.0'

/** A text file that ships with the app (LICENSE.md, THIRD-PARTY-LICENSES.txt): next to the exe, in resources, or in the project folder when run from source. */
function readShippedText(name: string): string | undefined {
  const dirs = [path.dirname(process.execPath), process.resourcesPath, path.join(__dirname, '..', '..'), app.getAppPath()]
  for (const dir of dirs) {
    try {
      return fs.readFileSync(path.join(dir, name), 'utf8')
    } catch {
      // Try the next place.
    }
  }
  return undefined
}
const pendingPrompts = new Map<string, (answers: string[] | null, save: boolean) => void>()

/** Session-scoped message (the session id is the first argument): goes to the window that shows the session. */
function sendToSession(channel: string, ...args: unknown[]): void {
  windows.toSession(String(args[0]), channel, ...args)
}

/** Asks the user in the window that shows `sessionId`. */
function prompt(sessionId: string, title: string, message: string, fields: PromptField[]): Promise<string[] | null> {
  return promptSave(sessionId, title, message, fields).then((r) => r?.answers ?? null)
}

/** Like `prompt`, with an optional tick box (`saveLabel`): resolves with the answers and whether the box was ticked. */
function promptSave(sessionId: string, title: string, message: string, fields: PromptField[], saveLabel?: string): Promise<{ answers: string[]; save: boolean } | null> {
  if (!windows.ownerWindow(sessionId)) return Promise.resolve(null)
  const req: PromptRequest = { id: crypto.randomUUID(), title, message, fields, ...(saveLabel ? { save: saveLabel } : {}) }
  return new Promise((resolve) => {
    pendingPrompts.set(req.id, (answers, save) => resolve(answers ? { answers, save: !!saveLabel && save } : null))
    windows.toSession(sessionId, 'prompt:request', req)
  })
}

// Dialogs belong to a window. Without one (it was just closed) they still show, on their own.
const openDialog = (win: BrowserWindow | undefined, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> =>
  win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
const saveDialog = (win: BrowserWindow | undefined, options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> =>
  win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
const messageBox = (win: BrowserWindow | undefined, options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> =>
  win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)

/** `signal` closes the box when the connection ends while it is open; that counts as "not trusted". */
async function confirmHostKey(sessionId: string, target: string, fingerprint: string, known: string | undefined, signal?: AbortSignal): Promise<boolean> {
  const win = windows.ownerWindow(sessionId)
  if (!win || signal?.aborted) return false
  if (!known) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'Unknown host key',
      message: `First connection to ${target}`,
      detail: `The server's key fingerprint is:\n${fingerprint}\n\nTrust this host and remember its key?`,
      buttons: ['Trust and connect', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      signal
    })
    return response === 0 && !signal?.aborted
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Host key changed',
    message: `The host key for ${target} has CHANGED`,
    detail:
      `Expected: ${known}\nReceived: ${fingerprint}\n\n` +
      'Either the server was reinstalled, or someone is intercepting the connection. ' +
      'Only continue if you know why the key changed.',
    buttons: ['Cancel', 'Replace key and connect'],
    defaultId: 0,
    cancelId: 0,
    signal
  })
  return response === 1 && !signal?.aborted
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = windows?.main()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  /**
   * The font dialog lists the fonts installed on this PC (window.queryLocalFonts), which Chromium asks permission for.
   * Granted to our own pages only; every other permission is answered as it always was (granted: the app only ever shows its own page).
   */
  function allowFontListForOwnPages(): void {
    const pagesDir = path.join(__dirname, '../renderer')
    const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined
    const ours = (url: string): boolean => {
      try {
        const u = new URL(url)
        if (u.protocol === 'file:') return path.resolve(fileURLToPath(u)).startsWith(pagesDir + path.sep)
        return !!devUrl && u.origin === new URL(devUrl).origin
      } catch {
        return false
      }
    }
    electronSession.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
      callback(permission === 'local-fonts' ? !!BrowserWindow.fromWebContents(wc) && ours(details.requestingUrl) : true)
    })
    electronSession.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
      if (permission !== 'local-fonts') return true
      return !!wc && !!BrowserWindow.fromWebContents(wc) && ours(wc.getURL() || requestingOrigin)
    })
  }

  void app.whenReady().then(() => {
    pruneOldLogs()
    logEvent('info', 'app', `TermBridge ${app.getVersion()} started (Electron ${process.versions.electron}, ${os.type()} ${os.release()} ${os.arch()})`)
    // No application menu: its accelerators (Ctrl+A, Ctrl+W, Ctrl+R...) would steal keys
    // that belong to the remote terminal, e.g. the GNU screen prefix.
    Menu.setApplicationMenu(null)
    allowFontListForOwnPages()

    const store = new Store()
    const recordings = new Recordings()
    // The only screen capture the app ever does: the RDP helper's own window, granted for one call by recordings.grant(). No picker, no screens, no other windows.
    electronSession.defaultSession.setDisplayMediaRequestHandler(
      (request, callback) => recordings.displayRequest(request.frame ? webContents.fromFrame(request.frame) : null, callback),
      { useSystemPicker: false }
    )
    /** The tabs of every window (id and title, sent by the pages) for the command palette's "Open tabs" list. */
    const paletteTabs = new Map<number, PaletteTab[]>()
    windows = new Windows({
      // A window that vanished (closed from outside, crashed) took its tabs with it: end their sessions.
      // A remote desktop has to prepare for a move (RDP window hidden then re-owned, VNC dialled again).
      moveStarted: (id) => sessions.moveStarted(id),
      moveEnded: (id, to) => sessions.moveEnded(id, to?.getNativeWindowHandle()),
      // The session record follows the windows (session-restore.ts): where they are, which are open, and when quitting begins.
      geometryChanged: () => session.geometryChanged(),
      windowClosed: (id) => {
        paletteTabs.delete(id)
        session.windowClosed(id)
      },
      closing: () => session.freeze(),
      // Closing a window (or quitting) saves its video recordings first.
      holdClose: (win) => (!win.webContents.isDestroyed() && !win.webContents.isCrashed() && recordings.count(win.webContents) > 0 ? recordings.finish(win.webContents) : undefined),
      orphaned: (ids) => {
        for (const id of ids) {
          sessions.close(id)
          void edits.warnKept(edits.closeSession(id))
        }
      }
    })
    // What is open is kept in session.json, to be reopened at the next start.
    const session = new SessionRestore({ windows, hosts: () => store.listHosts(), mode: () => store.restoreTabs })
    // The X server's state concerns every window.
    const xserver = new XServer(store, (status) => windows.toAll('x:status', [status]))
    const sessions = new SessionManager({
      store,
      xserver,
      // Everything a session sends (output, status, log marker, links...) goes to the window that shows it.
      send: (channel, ...args) => {
        sendToSession(channel, ...args)
        // A reconnect gives the session a new SFTP channel: uploads that were waiting can go now.
        if (channel === 'ssh:status' && args[1] === 'connected') edits.reconnected(String(args[0]))
        // A tab that is being reopened lets the next one start once it is connected or has ended.
        if (channel === 'ssh:status') session.sessionState(String(args[0]), args[1] as SessionState)
      },
      prompt,
      promptSave: (id, title, message, fields, saveLabel) => promptSave(id, title, message, fields, saveLabel),
      dataChanged: () => windows.toAll('data:changed', []),
      confirmHostKey,
      windowHandle: (id) => windows.ownerWindow(id)?.getNativeWindowHandle(),
      confirmCustomShell: async (id, program, args, folder) => {
        const win = windows.ownerWindow(id)
        const options: Electron.MessageBoxOptions = {
          type: 'warning',
          title: 'Run a program?',
          message: `This host runs a program on this PC: ${program}${args ? ' ' + args : ''} in ${folder}. It came from an imported file. Run it?`,
          buttons: ['Run', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          checkboxLabel: "Don't ask again for this host",
          checkboxChecked: true
        }
        const r = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
        return { run: r.response === 0, remember: r.checkboxChecked === true }
      }
    })
    const edits = new EditLocal({
      sftp: (id) => sessions.sftp(id),
      send: sendToSession,
      // A session's dialogs open over its window; with no session (quitting) over any window left.
      window: (id) => (id ? windows.ownerWindow(id) : windows.any()),
      label: (id) => sessions.label(id),
      prompt
    })
    /** The window a request came from: its dialogs open over it. */
    const asker = (e: Electron.IpcMainInvokeEvent): BrowserWindow | undefined => windows.windowOf(e.sender)

    ipcMain.handle('hosts:list', () => store.listHosts())
    // Hosts, folders and snippets are shared by every window: the others reload them after a change.
    const changed = (e: Electron.IpcMainInvokeEvent): void => windows.toAll('data:changed', [], e.sender)
    ipcMain.handle('hosts:save', async (e, input: HostInput): Promise<Result> => {
      if (input.protocol === 'local') {
        // A local terminal has no address; a custom shell needs its program.
        if (input.shell === CUSTOM_SHELL && !tidyShellText(input.shellPath, MAX_SHELL_PATH)) return { ok: false, message: 'Type the program to run, or choose another shell.' }
      } else if (input.protocol === 'serial') {
        // A COM port has no address: it needs a port name (COM and a number) and line settings the driver can take.
        const raw = (input.serial ?? {}) as Partial<SerialSettings>
        const port = normalizePort(raw.port)
        if (!port) return { ok: false, message: 'Choose a COM port, or type its name as COM and a number (for example COM3).' }
        const problem = serialProblem({ ...(raw as SerialSettings), port })
        if (problem) return { ok: false, message: problem }
      } else {
        if (!input.host.trim()) return { ok: false, message: 'Host name or address is required.' }
        if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
          return { ok: false, message: 'Port must be between 1 and 65535.' }
        }
      }
      const problem = input.protocol === 'vnc' || input.protocol === 'rdp' ? null : loginCommandProblem(input.loginCommand)
      if (problem) return { ok: false, message: problem }
      const savedId = await store.saveHost(input)
      // Saved in this PC's host editor: the user has seen the program, so it may run (hosts from a vault never get this).
      if (input.fromEditor === true && input.protocol === 'local' && input.shell === CUSTOM_SHELL) store.approveHost(savedId)
      changed(e)
      return { ok: true, message: '' }
    })
    // Password profiles. The event log gets fixed wording and counts only: never a profile name, user name, host or password.
    ipcMain.handle('profiles:list', () => store.listProfiles())
    ipcMain.handle('profiles:save', async (e, input: ProfileInput): Promise<ProfileSaveResult> => {
      if (!input || typeof input !== 'object') return { ok: false, message: 'Nothing to save.', id: '' }
      const r = await store.saveProfile(input)
      if (r.ok) {
        logEvent('info', 'profile', 'Password profile saved')
        changed(e)
      }
      return r
    })
    ipcMain.handle('profiles:delete', (e, id: unknown): number => {
      if (typeof id !== 'string') return 0
      const known = store.listProfiles().some((p) => p.id === id)
      const cleared = store.deleteProfile(id)
      if (known) {
        logEvent('info', 'profile', `Password profile deleted (${cleared} host${cleared === 1 ? '' : 's'} back to their own sign-in)`)
        changed(e)
      }
      return cleared
    })
    ipcMain.handle('hosts:setProfile', (e, hostIds: unknown, profileId: unknown): number => {
      const ids = Array.isArray(hostIds) ? hostIds.filter((x): x is string => typeof x === 'string') : []
      const n = store.setHostsProfile(ids, typeof profileId === 'string' ? profileId : null)
      if (n) {
        logEvent('info', 'profile', typeof profileId === 'string' ? `Password profile applied to ${n} host${n === 1 ? '' : 's'}` : `Password profile removed from ${n} host${n === 1 ? '' : 's'}`)
        changed(e)
      }
      return n
    })
    ipcMain.handle('local:shells', (_e, refresh: unknown) => detectShells(refresh === true))
    ipcMain.handle('hosts:quick', (_e, input: HostInput): string => {
      if (input.protocol === 'local' || input.protocol === 'serial') return store.addTemporary(input)
      if (!input.host.trim() || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new Error('Not a valid address.')
      return store.addTemporary(input)
    })
    ipcMain.handle('hosts:delete', async (e, id: string) => {
      await store.deleteHost(id)
      changed(e)
    })
    ipcMain.handle('folders:list', () => store.listFolders())
    ipcMain.handle('folders:set', async (e, folders: unknown) => {
      await store.setFolders(Array.isArray(folders) ? folders : [])
      changed(e)
    })
    ipcMain.handle('folders:move', async (e, from: unknown, target: unknown): Promise<FolderMoveResult> => {
      const plan = typeof from === 'string' && typeof target === 'string' ? store.moveFolder(from, target) : null
      if (!plan) return { ok: false, message: 'That folder cannot be moved there.', to: '', merged: false }
      changed(e)
      return { ok: true, message: '', to: plan.to, merged: plan.merged }
    })
    ipcMain.handle('snippets:list',() => store.listSnippets())
    ipcMain.handle('snippets:save', async (e, list: unknown) => {
      await store.setSnippets(Array.isArray(list) ? list : [])
      changed(e)
    })
    // Macros: the steps stay encrypted in the store. The event log gets the name only, never the steps.
    ipcMain.handle('macros:list', () => store.listMacros())
    ipcMain.handle('macros:get', async (_e, id: unknown) => (typeof id === 'string' ? ((await store.getMacro(id)) ?? null) : null))
    ipcMain.handle('macros:save', async (e, name: unknown, steps: unknown): Promise<Result> => {
      try {
        const m = await store.addMacro(name, steps)
        logEvent('info', 'macro', 'Macro recorded')
        changed(e)
        return { ok: true, message: m.id }
      } catch (err) {
        return { ok: false, message: (err as Error).message }
      }
    })
    ipcMain.handle('macros:rename', (e, id: unknown, name: unknown): Result => {
      if (typeof id !== 'string' || !store.renameMacro(id, name)) return { ok: false, message: 'That macro no longer exists.' }
      changed(e)
      return { ok: true, message: '' }
    })
    ipcMain.handle('macros:delete', (e, id: unknown) => {
      const name = typeof id === 'string' ? store.deleteMacro(id) : undefined
      if (name === undefined) return
      logEvent('info', 'macro', 'Macro deleted')
      changed(e)
    })
    ipcMain.on('macros:replayed', (_e, id: unknown, sessionId: unknown) => {
      const known = typeof id === 'string' && store.macroName(id) !== undefined
      if (known && typeof sessionId === 'string') logEvent('info', 'macro', `Macro replayed in ${sessions.eventName(sessionId)}`)
    })
    // Timers: the main process owns and runs them (timers.ts); windows display and send actions.
    // The event log gets neutral lines only: a description is the user's private text, like a macro.
    const notified = new Set<Electron.Notification>()
    const showTimers = (): void => {
      const win = windows.main()
      if (!win) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      windows.toMain('timers:open')
    }
    /** A silent Windows notification. Test hook: with TERMBRIDGE_TEST_NOTIFY=record nothing is shown; the test reads globalThis.__termbridgeNotifications (and can call `click`). */
    const notify = (title: string, body: string, onClick: () => void): void => {
      if (process.env['TERMBRIDGE_TEST_NOTIFY'] === 'record') {
        const g = globalThis as unknown as { __termbridgeNotifications?: { title: string; body: string; click: () => void }[] }
        ;(g.__termbridgeNotifications ??= []).push({ title, body, click: onClick })
        return
      }
      if (!Notification.isSupported()) return
      // The beep (timers) is played by the page: the notification itself stays silent.
      const n = new Notification({ title, body, silent: true })
      notified.add(n)
      n.on('click', () => {
        notified.delete(n)
        onClick()
      })
      n.on('close', () => notified.delete(n))
      n.show()
    }

    // The weekly timesheet: text files in a folder (shared/timesheet.ts). Descriptions go into these files only, never into the event log.
    // Test hooks: TERMBRIDGE_TEST_TIMESHEET_FOLDER replaces Documents\TermBridge timesheets as the default folder,
    // TERMBRIDGE_TEST_MIN_SEGMENT_MS replaces the 60 s below which work is not written.
    const defaultTimesheetFolder = (): string => process.env['TERMBRIDGE_TEST_TIMESHEET_FOLDER'] || path.join(app.getPath('documents'), 'TermBridge timesheets')
    const timesheetFolder = (): string => store.timesheet.folder || defaultTimesheetFolder()
    const testMin = process.env['TERMBRIDGE_TEST_MIN_SEGMENT_MS']
    const minSegmentMs = testMin !== undefined && testMin !== '' && Number(testMin) >= 0 ? Number(testMin) : MIN_SEGMENT_MS
    const timesheet = new Timesheet(
      {
        join: (...parts) => path.join(...parts),
        mkdir: (dir) => void fs.mkdirSync(dir, { recursive: true }),
        read: (file) => {
          try {
            return fs.readFileSync(file, 'utf8')
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
            throw err
          }
        },
        append: (file, text) => fs.appendFileSync(file, text, 'utf8'),
        write: (file, text) => fs.writeFileSync(file, text, 'utf8')
      },
      timesheetFolder
    )
    /** A failed write: the event log gets the file name only, the window a toast. Returns the text for the caller. */
    const timesheetFailed = (err: unknown): string => {
      const name = err instanceof TimesheetError ? err.fileName : 'a timesheet file'
      const code = err instanceof TimesheetError ? err.code : 'error'
      logEvent('warn', 'timesheet', `Could not write ${name} (${code})`)
      const message = `Could not write ${name}. Check the timesheet folder in Settings.`
      windows.toMain('timesheet:notice', message)
      return message
    }

    const timers = new Timers({
      now: () => Date.now(),
      nextClock: (label, now) => {
        const r = parseClock(label, now)
        return r.ok ? r.endAt : undefined
      },
      load: () => store.listTimers(),
      save: (list) => {
        try {
          store.setTimers(list)
        } catch (err) {
          logEvent('warn', 'timer', `Saving the timers failed (${errorCode(err)})`)
        }
      },
      changed: (snapshot) => {
        windows.toAll('timers:changed', [snapshot])
        windows.toAlarm('timers:changed', snapshot)
      },
      notify: (title, body) => notify(title, body, showTimers),
      work: (startMs, endMs, description) => {
        try {
          const written = timesheet.append(startMs, endMs, description, minSegmentMs)
          if (written.length) logEvent('info', 'timesheet', `Work added to ${written.join(' and ')}`)
        } catch (err) {
          timesheetFailed(err)
        }
      },
      minSegmentMs,
      // Test hook: TERMBRIDGE_TEST_MUTE=1 makes the page record the beep instead of playing it.
      ring: (on) => {
        windows.toMain('timers:ring', { on, mute: process.env['TERMBRIDGE_TEST_MUTE'] === '1' })
        // The alarm pop-up (setting "Show a pop-up box when a timer ends"): there while something rings, gone when nothing does.
        if (on && store.alarmPopup) windows.showAlarm()
        else if (!on) windows.closeAlarm()
      },
      flash: (on) => windows.flashAll(on),
      log: (message) => logEvent('info', 'timer', message),
      // Test hook: a short snooze.
      snoozeMs: Number(process.env['TERMBRIDGE_TEST_SNOOZE_MS']) > 0 ? Number(process.env['TERMBRIDGE_TEST_SNOOZE_MS']) : undefined
    })
    /** Pomodoro lengths from the text fields: empty means "not given". */
    const lengthsOf = (v: TimerArg): { ok: true; lengths: Pick<ActArg, 'workMs' | 'breakMs' | 'longMs'> } | { ok: false; message: string } => {
      const lengths: Pick<ActArg, 'workMs' | 'breakMs' | 'longMs'> = {}
      for (const [field, key, name] of [['work', 'workMs', 'Work'], ['break', 'breakMs', 'Break'], ['long', 'longMs', 'Long break']] as const) {
        const text = typeof v[field] === 'string' ? v[field]!.trim() : ''
        if (!text) continue
        const r = parseDuration(text)
        if (!r.ok) return { ok: false, message: `${name}: ${r.error}` }
        lengths[key] = r.ms
      }
      return { ok: true, lengths }
    }
    // An alarm that rang before the main window's page had loaded (a clock time missed while closed): beep once it can.
    ipcMain.on('win:ready', (e) => {
      if (timers.isRinging() && windows.windowOf(e.sender) === windows.main()) windows.toMain('timers:ring', { on: true, mute: process.env['TERMBRIDGE_TEST_MUTE'] === '1' })
    })
    ipcMain.handle('timers:list', () => timers.snapshot())
    // The pop-up setting is kept here, like the timesheet settings, because the pop-up opens before (or without) any page.
    ipcMain.on('timers:config', (_e, raw: unknown) => {
      const popup = (raw as { popup?: unknown } | null)?.popup
      if (typeof popup !== 'boolean' || popup === store.alarmPopup) return
      try {
        store.alarmPopup = popup
      } catch (err) {
        logEvent('warn', 'timer', `Saving the timer settings failed (${errorCode(err)})`)
      }
      if (!popup) windows.closeAlarm()
      else if (timers.isRinging()) windows.showAlarm()
    })
    ipcMain.on('timers:open-panel', showTimers)
    ipcMain.on('alarm:resize', (e, height: unknown) => windows.alarmResize(e.sender, height))
    ipcMain.handle('timers:add', (_e, raw: unknown): Result => {
      const spec = (raw ?? {}) as Partial<TimerSpec>
      const description = typeof spec.description === 'string' ? spec.description : ''
      // Work is logged by description: a stopwatch or Pomodoro needs one (a countdown does not).
      if ((spec.kind === 'stopwatch' || spec.kind === 'pomodoro') && !tidyDescription(description)) return { ok: false, message: NEEDS_DESCRIPTION }
      if (spec.kind === 'stopwatch') return timers.add({ kind: 'stopwatch', description })
      if (spec.kind === 'countdown') {
        const r = parseCountdown(typeof spec.countdown === 'string' ? spec.countdown : '', Date.now())
        if (!r.ok) return { ok: false, message: r.error }
        const t: NewTimer = { kind: 'countdown', description }
        if (r.kind === 'clock') {
          t.endAt = r.endAt
          t.clock = r.label
        } else t.durationMs = r.ms
        return timers.add(t)
      }
      if (spec.kind === 'pomodoro') {
        const l = lengthsOf(spec)
        if (!l.ok) return { ok: false, message: l.message }
        return timers.add({ kind: 'pomodoro', description, workMs: DEFAULT_WORK_MS, breakMs: DEFAULT_BREAK_MS, longMs: DEFAULT_LONG_MS, ...l.lengths })
      }
      return { ok: false, message: 'Unknown kind of timer.' }
    })
    ipcMain.handle('timers:act', (_e, id: unknown, action: unknown, raw: unknown): Result => {
      const actions: TimerAction[] = ['start', 'pause', 'reset', 'rename', 'delete', 'dismiss', 'snooze', 'next', 'lengths']
      if (typeof id !== 'string' || !actions.includes(action as TimerAction)) return { ok: false, message: 'Unknown timer action.' }
      const arg = (raw ?? {}) as TimerArg
      const a: ActArg = {}
      if (action === 'rename') a.description = typeof arg.description === 'string' ? arg.description : ''
      if (action === 'lengths') {
        const l = lengthsOf(arg)
        if (!l.ok) return { ok: false, message: l.message }
        Object.assign(a, l.lengths)
      }
      return timers.act(id, action as TimerAction, a)
    })

    // Timesheet: settings, adding a line by hand, the week summary, the reminder.
    const showSummary = (): void => {
      showTimers()
      windows.toMain('timesheet:show-summary')
    }
    const fireReminder = (): void => {
      logEvent('info', 'timesheet', 'Timesheet reminder shown')
      notify('Timesheet: your week summary is ready', "Click to see this week's hours", showSummary)
    }
    const reminder = new Reminder({
      now: () => Date.now(),
      config: () => {
        const t = store.timesheet
        return { enabled: t.reminder, day: t.day, time: t.time }
      },
      shownWeek: () => store.timesheet.shownWeek,
      markShown: (week) => {
        try {
          store.timesheet = { ...store.timesheet, shownWeek: week }
        } catch (err) {
          logEvent('warn', 'timesheet', `Saving the timesheet settings failed (${errorCode(err)})`)
        }
      },
      fire: fireReminder
    })
    ipcMain.on('timesheet:config', (_e, raw: unknown) => {
      const v = (raw ?? {}) as Record<string, unknown>
      const cur = store.timesheet
      const day = typeof v['day'] === 'number' && Number.isInteger(v['day']) && v['day'] >= 1 && v['day'] <= 7 ? v['day'] : cur.day
      const next = {
        folder: typeof v['folder'] === 'string' ? v['folder'].trim().slice(0, 1000) : cur.folder,
        reminder: typeof v['reminder'] === 'boolean' ? v['reminder'] : cur.reminder,
        day,
        time: tidyTime(v['time'], cur.time),
        shownWeek: cur.shownWeek
      }
      if (JSON.stringify(next) === JSON.stringify(cur)) return
      try {
        store.timesheet = next
      } catch (err) {
        logEvent('warn', 'timesheet', `Saving the timesheet settings failed (${errorCode(err)})`)
      }
      reminder.arm(false)
    })
    ipcMain.handle('timesheet:default-folder', () => defaultTimesheetFolder())
    ipcMain.handle('timesheet:pick-folder', async (e, current: unknown): Promise<string | null> => {
      const r = await openDialog(asker(e), {
        title: 'Choose the timesheet folder',
        defaultPath: typeof current === 'string' && current.trim() ? current.trim() : defaultTimesheetFolder(),
        properties: ['openDirectory', 'createDirectory']
      })
      return r.canceled ? null : r.filePaths[0]
    })
    ipcMain.handle('timesheet:open-folder', async (): Promise<void> => {
      const dir = timesheetFolder()
      try {
        fs.mkdirSync(dir, { recursive: true })
      } catch {
        // openPath says what is wrong, if anything.
      }
      await shell.openPath(dir)
    })
    ipcMain.handle('timesheet:add-entry', (_e, raw: unknown): Result => {
      const v = (raw ?? {}) as Partial<TimesheetEntry>
      const text = (x: unknown): string => (typeof x === 'string' ? x : '')
      const r = parseEntry({ date: text(v.date), start: text(v.start), end: text(v.end), length: text(v.length), description: text(v.description) }, new Date())
      if (!r.ok) return { ok: false, message: r.error }
      try {
        const written = timesheet.append(r.startMs, r.endMs, r.description, 0)
        logEvent('info', 'timesheet', `Entry added to ${written.join(' and ')}`)
        return { ok: true, message: `Added to ${written.join(' and ')}` }
      } catch (err) {
        return { ok: false, message: timesheetFailed(err) }
      }
    })
    ipcMain.handle('timesheet:summary', (_e, week: unknown): TimesheetSummary => {
      const today = new Date()
      const day = week === 'last' ? new Date(today.getFullYear(), today.getMonth(), today.getDate() - 7) : today
      try {
        const s = timesheet.summary(day)
        try {
          clipboard.writeText(s.text)
        } catch (err) {
          logEvent('warn', 'timesheet', `Copying the summary failed (${errorCode(err)})`)
        }
        logEvent('info', 'timesheet', `Summary written to ${s.fileName}`)
        return { ok: true, message: '', text: s.text, fileName: s.fileName }
      } catch (err) {
        return { ok: false, message: timesheetFailed(err), text: '', fileName: '' }
      }
    })

    ipcMain.handle('hosts:pickKey', async (e) => {
      const r = await openDialog(asker(e), {
        title: 'Choose a private key',
        defaultPath: path.join(app.getPath('home'), '.ssh'),
        properties: ['openFile', 'showHiddenFiles']
      })
      return r.canceled ? null : r.filePaths[0]
    })

    ipcMain.handle('vault:export', async (e, passphrase: string): Promise<Result> => {
      const r = await saveDialog(asker(e), {
        title: 'Export hosts and passwords',
        defaultPath: 'termbridge-vault.json',
        filters: [{ name: 'TermBridge vault', extensions: ['json'] }]
      })
      if (r.canceled || !r.filePath) return { ok: false, message: '' }
      try {
        fs.writeFileSync(r.filePath, await store.exportVault(passphrase))
        return { ok: true, message: `Exported ${store.listHosts().length} hosts.` }
      } catch (err) {
        return { ok: false, message: (err as Error).message }
      }
    })
    ipcMain.handle('vault:import', async (e, passphrase: string): Promise<Result> => {
      const r = await openDialog(asker(e), {
        title: 'Import hosts and passwords',
        filters: [{ name: 'TermBridge vault', extensions: ['json'] }],
        properties: ['openFile']
      })
      if (r.canceled) return { ok: false, message: '' }
      try {
        const count = await store.importVault(fs.readFileSync(r.filePaths[0], 'utf8'), passphrase)
        changed(e)
        return { ok: true, message: `Imported ${count} hosts.` }
      } catch (err) {
        return { ok: false, message: (err as Error).message }
      }
    })

    // MobaXterm sessions: a scan reads the file and counts, the import saves. The scan waits here under a token until the user answers.
    // Tests point at fixture files with TERMBRIDGE_TEST_MOBA_FILE (the "installed" file; empty = none) and TERMBRIDGE_TEST_MOBA_PICK
    // (the file the dialog would return); with either set the real MobaXterm files and the real dialog are never touched.
    const mobaTest = (): boolean => process.env.TERMBRIDGE_TEST_MOBA_FILE !== undefined || process.env.TERMBRIDGE_TEST_MOBA_PICK !== undefined
    const mobaInstalled = (): string[] => {
      if (mobaTest()) return process.env.TERMBRIDGE_TEST_MOBA_FILE ? [process.env.TERMBRIDGE_TEST_MOBA_FILE] : []
      return installedMobaFiles(app.getPath('appData'), [path.join(os.homedir(), 'Documents'), app.getPath('documents')])
    }
    let mobaPending: { token: string; sessions: MobaSession[]; scanned: MobaSession[]; skippedCount: number } | undefined
    ipcMain.handle('moba:found', (): boolean => mobaInstalled().length > 0)
    ipcMain.handle('moba:scan', async (e, source: unknown): Promise<MobaScan> => {
      const none = (message: string): MobaScan => ({ ok: false, message, token: '', ssh: 0, rdp: 0, vnc: 0, skipped: [], skippedCount: 0, duplicates: 0 })
      mobaPending = undefined
      let file: string | undefined
      if (source === 'found') file = mobaInstalled()[0]
      else if (mobaTest()) file = process.env.TERMBRIDGE_TEST_MOBA_PICK || undefined
      else {
        const r = await openDialog(asker(e), {
          title: 'Choose a MobaXterm sessions file',
          filters: [{ name: 'MobaXterm sessions', extensions: ['ini', 'mxtsessions'] }, { name: 'All files', extensions: ['*'] }],
          properties: ['openFile']
        })
        file = r.canceled ? undefined : r.filePaths[0]
      }
      if (!file) return none('')
      let parsed: MobaParse
      try {
        parsed = parseMobaSessions(readMobaText(file), { drive: process.env['SystemDrive'] || 'C:', profile: os.homedir(), documents: app.getPath('documents') })
      } catch (err) {
        // Only the error code: the message would carry the file's path.
        logEvent('warn', 'moba', `MobaXterm sessions file could not be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`)
        return none('The file could not be read.')
      }
      const count = (p: string): number => parsed.sessions.filter((s) => s.protocol === p).length
      const { fresh } = splitMobaDuplicates(parsed.sessions, store.listHosts())
      const token = crypto.randomUUID()
      mobaPending = { token, sessions: parsed.sessions, scanned: fresh, skippedCount: parsed.skippedCount }
      logEvent('info', 'moba', `MobaXterm file read: ${count('ssh')} SSH, ${count('rdp')} RDP, ${count('vnc')} VNC, ${parsed.skippedCount} skipped`)
      if (parsed.sessions.length === 0) {
        return { ...none(parsed.skippedCount ? 'No SSH, RDP or VNC sessions were found in that file.' : 'No sessions were found in that file.'), skipped: parsed.skipped, skippedCount: parsed.skippedCount }
      }
      return {
        ok: true,
        message: '',
        token,
        ssh: count('ssh'),
        rdp: count('rdp'),
        vnc: count('vnc'),
        skipped: parsed.skipped,
        skippedCount: parsed.skippedCount,
        duplicates: parsed.sessions.length - fresh.length
      }
    })
    ipcMain.handle('moba:import', async (e, token: unknown, options: unknown): Promise<Result> => {
      const pending = mobaPending
      if (!pending || pending.token !== token) return { ok: false, message: 'That import is no longer available. Start it again.' }
      mobaPending = undefined
      const o = (options ?? {}) as Partial<MobaImportOptions>
      const chosen = o.skipDuplicates ? pending.scanned : pending.sessions
      const added = await store.addImportedHosts(mobaToHostInputs(chosen, o.inFolder !== false))
      const left = pending.sessions.length - chosen.length + pending.skippedCount
      changed(e)
      logEvent('info', 'moba', `MobaXterm import: ${added} added, ${left} skipped`)
      return { ok: true, message: `Imported ${added} session${added === 1 ? '' : 's'} from MobaXterm${left ? ` (${left} skipped)` : ''}.` }
    })

    // mRemoteNG connections: like the MobaXterm import, plus passwords. They are decrypted here only and never go to the page or the log.
    // A file with its own master password: what was typed is used once, the decrypted passwords wait here until the import or a cancel.
    // Tests use TERMBRIDGE_TEST_MRNG_FILE (the "installed" file; empty = none) and TERMBRIDGE_TEST_MRNG_PICK (what the dialog returns);
    // with either set the real mRemoteNG file and the real dialog are never touched.
    const mrngTest = (): boolean => process.env.TERMBRIDGE_TEST_MRNG_FILE !== undefined || process.env.TERMBRIDGE_TEST_MRNG_PICK !== undefined
    const mrngInstalled = (): string[] => {
      if (mrngTest()) return process.env.TERMBRIDGE_TEST_MRNG_FILE ? [process.env.TERMBRIDGE_TEST_MRNG_FILE] : []
      return installedMrngFiles(app.getPath('appData'))
    }
    type MrngReady = Extract<MrngOpened, { status: 'ready' }>
    let mrngPending: { token: string; text: string; ready?: MrngReady; passwords?: Map<string, string> } | undefined
    const mrngNone = (message: string): MrngScan => ({ ok: false, message, token: '', needPassword: false, canSkipPassword: false, ssh: 0, rdp: 0, vnc: 0, telnet: 0, skipped: [], skippedCount: 0, duplicates: 0, passwords: 0, note: '' })
    // Opens the scanned text with what the user has given so far, and describes it (counts only).
    const mrngLook = async (pending: NonNullable<typeof mrngPending>, password?: string, without = false): Promise<MrngScan> => {
      let opened: MrngOpened
      try {
        opened = await openMrng(pending.text, password, without)
      } catch (err) {
        // Fixed words only: the parser's errors carry no text of the file.
        const why = err instanceof XmlError ? err.problem : (err as Error).message === 'encryption not supported' ? 'encryption not supported' : 'not a connections file'
        logEvent('warn', 'mrng', `mRemoteNG file could not be read (${why})`)
        mrngPending = undefined
        return mrngNone(
          why === 'dtd'
            ? 'The file was refused: it contains a document type definition (DTD), which mRemoteNG never writes.'
            : why === 'encryption not supported'
              ? 'The whole file is encrypted in a way TermBridge cannot read (only AES with GCM or CCM, or the old AES format). In mRemoteNG, turn off full file encryption or switch to AES / GCM, save, and try again.'
              : why === 'too large' || why === 'too deep'
                ? 'The file was refused: it is too large or too deeply nested.'
                : 'That is not an mRemoteNG connections file, or it is damaged.'
        )
      }
      // The user gave up, or started another scan, while this one was being worked on.
      if (mrngPending !== pending) return mrngNone('')
      if (opened.status === 'password') {
        logEvent('info', 'mrng', password === undefined ? 'mRemoteNG file needs its password' : 'mRemoteNG password was refused')
        return { ...mrngNone(password === undefined ? '' : 'That password did not open the file.'), ok: true, token: pending.token, needPassword: true, canSkipPassword: opened.canSkip }
      }
      const { sessions, skipped, skippedCount } = opened.connections
      const count = (p: string): number => sessions.filter((s) => s.protocol === p).length
      logEvent('info', 'mrng', `mRemoteNG file read: ${count('ssh')} SSH, ${count('rdp')} RDP, ${count('vnc')} VNC, ${count('telnet')} Telnet, ${skippedCount} skipped`)
      if (sessions.length === 0) {
        mrngPending = undefined
        return { ...mrngNone(skippedCount ? 'No SSH, RDP, VNC or Telnet connections were found in that file.' : 'No connections were found in that file.'), skipped, skippedCount }
      }
      pending.ready = opened
      const secrets = sessions.map((s) => s.secret).filter(Boolean)
      // With the user's own password: decrypt now, so the password itself need not be kept.
      if (password !== undefined && opened.password !== undefined) {
        pending.passwords = await mrngDecryptAll(opened.cipher, opened.password, secrets)
        opened.password = undefined
      }
      const readable = pending.passwords ? secrets.filter((v) => pending.passwords!.has(v)).length : opened.password !== undefined ? secrets.length : 0
      return {
        ok: true,
        message: '',
        token: pending.token,
        needPassword: false,
        canSkipPassword: false,
        ssh: count('ssh'),
        rdp: count('rdp'),
        vnc: count('vnc'),
        telnet: count('telnet'),
        skipped,
        skippedCount,
        duplicates: sessions.length - splitMobaDuplicates(sessions, store.listHosts()).fresh.length,
        passwords: readable,
        note: opened.note
      }
    }
    ipcMain.handle('mrng:found', (): boolean => mrngInstalled().length > 0)
    ipcMain.handle('mrng:scan', async (e, source: unknown): Promise<MrngScan> => {
      mrngPending = undefined
      let file: string | undefined
      if (source === 'found') file = mrngInstalled()[0]
      else if (mrngTest()) file = process.env.TERMBRIDGE_TEST_MRNG_PICK || undefined
      else {
        const r = await openDialog(asker(e), {
          title: 'Choose an mRemoteNG connections file',
          filters: [{ name: 'mRemoteNG connections', extensions: ['xml'] }, { name: 'All files', extensions: ['*'] }],
          properties: ['openFile']
        })
        file = r.canceled ? undefined : r.filePaths[0]
      }
      if (!file) return mrngNone('')
      let text: string
      try {
        text = readMrngText(file)
      } catch (err) {
        // Only the error code: the message would carry the file's path.
        const large = err instanceof XmlError
        logEvent('warn', 'mrng', `mRemoteNG file could not be read (${large ? err.problem : ((err as NodeJS.ErrnoException).code ?? 'error')})`)
        return mrngNone(large ? 'The file was refused: it is too large.' : 'The file could not be read.')
      }
      mrngPending = { token: crypto.randomUUID(), text }
      return mrngLook(mrngPending)
    })
    ipcMain.handle('mrng:unlock', async (_e, token: unknown, password: unknown): Promise<MrngScan> => {
      const pending = mrngPending
      if (!pending || pending.token !== token) return mrngNone('That import is no longer available. Start it again.')
      if (password === null) return mrngLook(pending, undefined, true)
      return mrngLook(pending, typeof password === 'string' ? password.slice(0, 1024) : '')
    })
    ipcMain.handle('mrng:cancel', (): void => {
      mrngPending = undefined
    })
    ipcMain.handle('mrng:import', async (e, token: unknown, options: unknown): Promise<Result> => {
      const pending = mrngPending
      if (!pending?.ready || pending.token !== token) return { ok: false, message: 'That import is no longer available. Start it again.' }
      mrngPending = undefined
      const o = (options ?? {}) as Partial<MrngImportOptions>
      const { sessions, skippedCount } = pending.ready.connections
      const chosen = o.skipDuplicates ? splitMobaDuplicates(sessions, store.listHosts()).fresh : sessions
      let passwords: Map<string, string> | undefined
      if (o.passwords === true) {
        passwords = pending.passwords
        if (!passwords && pending.ready.password !== undefined) passwords = await mrngDecryptAll(pending.ready.cipher, pending.ready.password, chosen.map((s) => s.secret))
      }
      const hosts = mrngToHostInputs(chosen, o.inFolder !== false, passwords)
      const saved = hosts.filter((h) => h.password).length
      const unread = passwords ? chosen.filter((s) => s.secret && !passwords.has(s.secret)).length : 0
      let added: number
      try {
        added = await store.addImportedHosts(hosts)
      } catch {
        // Fixed words: an error from encrypting or writing must not carry anything of a host.
        logEvent('error', 'mrng', 'mRemoteNG import: saving failed')
        changed(e)
        return { ok: false, message: 'The connections could not be saved.' }
      }
      const left = sessions.length - chosen.length + skippedCount
      changed(e)
      logEvent('info', 'mrng', `mRemoteNG import: ${added} added, ${left} skipped, ${saved} passwords saved${unread ? `, ${unread} passwords unreadable` : ''}`)
      const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
      return {
        ok: true,
        message: `Imported ${plural(added, 'connection')} from mRemoteNG${left ? ` (${left} skipped)` : ''}.${saved ? ` ${plural(saved, 'password')} saved.` : ''}${unread ? ` ${plural(unread, 'password')} could not be read.` : ''}`
      }
    })

    ipcMain.handle('putty:import', async (e): Promise<Result> => {
      const { hosts, skipped } = await readPuttySessions()
      const note = skipped ? ` ${skipped} non-SSH sessions were skipped.` : ''
      if (hosts.length === 0) return { ok: false, message: `No PuTTY SSH sessions were found.${note}` }
      const { added, updated } = await store.importHosts(hosts)
      changed(e)
      return { ok: true, message: `PuTTY: ${added} added, ${updated} updated.${note}` }
    })

    // The window that connects a session shows it, until a tab move hands it to another.
    ipcMain.handle('ssh:connect', (e, id: string, hostId: string, cols: number, rows: number, log?: unknown, charset?: unknown) => {
      windows.claim(id, e.sender)
      return sessions.connect(id, hostId, cols, rows, logOptions(log), isCharset(charset) ? charset : undefined)
    })
    ipcMain.on('ssh:charset', (_e, id: unknown, charset: unknown) => {
      if (typeof id === 'string' && isCharset(charset)) sessions.setCharset(id, charset)
    })
    ipcMain.handle('log:start', (e, id: string, log: unknown): Promise<Result> =>
      sessions.startLog(id, logOptions(log), async (suggested) => {
        const r = await saveDialog(asker(e), {
          title: 'Save the session log',
          defaultPath: suggested,
          filters: [{ name: 'Log files', extensions: ['log', 'txt'] }]
        })
        return r.canceled || !r.filePath ? null : r.filePath
      })
    )
    ipcMain.handle('log:stop', (_e, id: string) => sessions.stopLog(id))
    ipcMain.handle('log:default-folder', () => defaultLogFolder())
    ipcMain.handle('log:pick-folder', async (e, current: unknown): Promise<string | null> => {
      const r = await openDialog(asker(e), {
        title: 'Choose the log folder',
        defaultPath: typeof current === 'string' && current.trim() ? current.trim() : defaultLogFolder(),
        properties: ['openDirectory', 'createDirectory']
      })
      return r.canceled ? null : r.filePaths[0]
    })
    ipcMain.handle('events:list', () => recentEvents())
    ipcMain.handle('app:about', async (e): Promise<void> => {
      const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
      const { response } = await messageBox(win, {
        type: 'info',
        title: 'About TermBridge',
        message: `TermBridge ${app.getVersion()}`,
        detail:
          'SSH, SFTP, VNC and RDP sessions in tabs, with X11 forwarding, split view, detachable tabs, local editing of remote files, snippets and macros.\n\n' +
          'Licensed under the PolyForm Shield License 1.0.0 \u2014 free to use, including at work. To sell it or build a competing product, ask for a separate licence.\n\n' +
          `Ask for a licence: ${ISSUES_URL}\nLicence text: ${LICENCE_URL}\n\n` +
          `Electron ${process.versions.electron}`,
        buttons: ['OK', 'Licence\u2026', 'Third-party licences\u2026', 'Ask for a licence', 'Licence text online'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      const show = (title: string, name: string, missing: string): void => {
        e.sender.send('app:show-text', title, readShippedText(name) ?? missing)
      }
      if (response === 1) show('TermBridge licence', 'LICENSE.md', 'LICENSE.md was not found next to the program.')
      else if (response === 2) show('Third-party licences', 'THIRD-PARTY-LICENSES.txt', 'THIRD-PARTY-LICENSES.txt was not found next to the program.')
      else if (response === 3) void shell.openExternal(ISSUES_URL)
      else if (response === 4) void shell.openExternal(LICENCE_URL)
    })
    // Command palette: every window tells the main process its tabs, so a palette can list and open the tabs of the other windows.
    ipcMain.on('palette:tabs', (e, raw: unknown) => {
      const id = windows.numberOf(e.sender)
      if (id === undefined || !Array.isArray(raw)) return
      const list: PaletteTab[] = []
      for (const t of raw.slice(0, 300)) {
        const r = (t ?? {}) as Partial<PaletteTab>
        if (typeof r.id === 'string' && r.id.length <= 80 && typeof r.title === 'string') list.push({ id: r.id, title: r.title.slice(0, 200) })
      }
      paletteTabs.set(id, list)
    })
    ipcMain.handle('palette:other-tabs', (e): PaletteTab[] => {
      const me = windows.numberOf(e.sender)
      const out: PaletteTab[] = []
      for (const [id, list] of [...paletteTabs].sort((a, b) => a[0] - b[0])) {
        if (id === me || !windows.windowById(id)) continue
        for (const t of list) out.push({ ...t, windowId: id, windowLabel: id === MAIN_WINDOW ? 'main window' : `window ${id}` })
      }
      return out
    })
    ipcMain.on('palette:goto', (_e, windowId: unknown, tabId: unknown) => {
      if (typeof windowId !== 'number' || typeof tabId !== 'string') return
      const win = windows.windowById(windowId)
      if (!win) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      win.webContents.focus()
      win.webContents.send('palette:goto', tabId)
    })

    // Check for updates (see updates.ts). TERMBRIDGE_TEST_UPDATE_URL points the check at a local test server and switches on a test-only hook (globalThis.__termbridgeUpdate).
    const testUpdateUrl = process.env['TERMBRIDGE_TEST_UPDATE_URL']
    const updater = new Updater({ store, version: app.getVersion(), url: testUpdateUrl, announce: (version) => windows.toMain('update:available', version) })
    ipcMain.handle('update:check', () => updater.check(true))
    ipcMain.on('update:config', (_e, raw: unknown) => {
      const auto = (raw as { auto?: unknown } | null)?.auto
      if (typeof auto !== 'boolean' || auto === store.updateState.auto) return
      try {
        store.setUpdateState({ auto })
      } catch (err) {
        logEvent('warn', 'update', `Saving the setting failed (${errorCode(err)})`)
      }
    })
    ipcMain.handle('update:notes', () => updater.notes())
    ipcMain.handle('update:download', () => updater.download())
    ipcMain.on('update:skip', () => updater.skip())
    // Test only (the smoke test runs inside this process): look at and change the saved update state, and run the automatic check now.
    if (testUpdateUrl) {
      ;(globalThis as Record<string, unknown>)['__termbridgeUpdate'] = {
        state: (change?: Partial<{ auto: boolean; lastCheck: number; skipped: string }>) => {
          if (change) store.setUpdateState(change)
          return store.updateState
        },
        auto: async () => (await updater.autoCheck()) ?? null
      }
    }
    // A few seconds after start, so the window is up first. A negative test delay switches the timer off.
    const autoDelay = Number(process.env['TERMBRIDGE_TEST_UPDATE_DELAY_MS'] ?? 5000)
    if (autoDelay >= 0) setTimeout(() => void updater.autoCheck(), autoDelay)

    ipcMain.on('events:open-folder', () => void shell.openPath(logsDir()))
    ipcMain.on('events:renderer-error', (_e, message: unknown) => logEvent('error', 'renderer', `A window reported an error: ${describeError(String(message).slice(0, 4000))}`))
    ipcMain.on('events:renderer-note', (_e, message: unknown) => {
      if (typeof message === 'string') logEvent('info', 'ui', message.slice(0, 200))
    })
    ipcMain.on('ssh:input', (_e, id: string, data: string, binary: boolean) => sessions.input(id, data, binary))
    ipcMain.handle('ssh:folder-report', (_e, id: string) => sessions.setupFolderReport(id))
    ipcMain.on('ssh:resize', (_e, id: string, cols: number, rows: number) => sessions.resize(id, cols, rows))
    ipcMain.on('ssh:close', (_e, id: string) => {
      const owner = windows.ownerWindow(id)
      sessions.close(id)
      windows.release(id)
      session.sessionState(id, 'released')
      void edits.warnKept(edits.closeSession(id), owner)
    })
    ipcMain.handle('ssh:signal', (_e, id: string, name: string): Result => {
      // Only these: the renderer is not trusted to name arbitrary signals.
      if (!(SIGNALS as readonly string[]).includes(name)) return { ok: false, message: 'That signal is not supported.' }
      return sessions.signal(id, name)
    })
    ipcMain.handle('serial:ports', () => listSerialPorts())
    ipcMain.handle('serial:control', (_e, id: unknown, control: unknown, on: unknown): Result => {
      if (typeof id !== 'string' || (control !== 'break' && control !== 'dtr' && control !== 'rts')) return { ok: false, message: 'Not supported.' }
      return sessions.serialControl(id, control, on !== false)
    })
    ipcMain.handle('ssh:forwardLocal', (_e, id: string, port: number): Promise<Result> | Result => {
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return { ok: false, message: 'Port must be between 1024 and 65535.' }
      }
      return sessions.forwardLocal(id, port)
    })

    ipcMain.handle('vnc:connect', (e, id: string, hostId: string, adopt: unknown) => {
      windows.claim(id, e.sender)
      return sessions.connectVnc(id, hostId, adopt === true)
    })
    ipcMain.on('vnc:send', (_e, id: string, data: Uint8Array) => sessions.vncSend(id, data))
    ipcMain.on('vnc:accepted', (_e, id: unknown) => {
      if (typeof id === 'string') void sessions.vncAccepted(id)
    })
    ipcMain.handle('vnc:credentials', (_e, id: string, types: string[], fresh: boolean) =>
      sessions.vncCredentials(id, Array.isArray(types) ? types.map(String) : [], !!fresh)
    )

    const rectOf = (r: Rect | null): Rect | null =>
      r && [r.x, r.y, r.width, r.height].every(Number.isFinite)
        ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
        : null
    ipcMain.handle('rdp:connect', (e, id: string, hostId: string, rect: Rect, scale: number) => {
      windows.claim(id, e.sender)
      const r = rectOf(rect) ?? { x: 0, y: 0, width: 1024, height: 768 }
      return sessions.connectRdp(id, hostId, r, Number.isFinite(scale) ? Math.round(scale) : 100)
    })
    ipcMain.on('rdp:bounds', (_e, id: string, rect: Rect | null) => sessions.rdpBounds(id, rectOf(rect)))
    ipcMain.on('rdp:focus', (_e, id: string) => sessions.rdpFocus(id))

    // Video recording of a tab (record.ts). The folder comes from Settings (empty = Videos\TermBridge Recordings); the page never names a file to open.
    ipcMain.handle('record:start', (e, req: unknown) => recordings.start(e.sender, (req ?? {}) as Record<string, unknown>))
    ipcMain.on('record:chunk', (_e, id: unknown, data: unknown) => {
      if (typeof id === 'string') recordings.chunk(id, data)
    })
    ipcMain.handle('record:end', (_e, id: unknown, ms: unknown, reason: unknown, failure: unknown) => recordings.end(String(id), ms, reason, failure))
    ipcMain.on('record:show', (_e, id: unknown) => recordings.show(String(id)))
    ipcMain.on('record:open', (_e, id: unknown) => recordings.openFile(String(id)))
    ipcMain.handle('record:default-folder', () => defaultRecordFolder())
    ipcMain.handle('record:pick-folder', async (e, current: unknown): Promise<string | null> => {
      const r = await openDialog(asker(e), {
        title: 'Choose the folder for video recordings',
        defaultPath: typeof current === 'string' && current.trim() ? current.trim() : defaultRecordFolder(),
        properties: ['openDirectory', 'createDirectory']
      })
      return r.canceled ? null : r.filePaths[0]
    })
    ipcMain.on('record:open-folder', (_e, folder: unknown) => recordings.openFolder(folder))
    // The page asks to capture an RDP tab's window: granted only for the helper window of a session this app runs, for one getDisplayMedia call.
    ipcMain.handle('record:rdp-source', (e, id: unknown): boolean => {
      const hwnd = typeof id === 'string' ? sessions.rdpWindow(id) : undefined
      if (!hwnd) return false
      recordings.grant(e.sender, hwnd)
      return true
    })
    ipcMain.on('record:rdp-flag', (_e, id: unknown, on: unknown) => {
      if (typeof id === 'string') sessions.rdpRecording(id, on === true)
    })
    // "Open the folder" under the message of a missing or blocked helper program: the folder is the one the session itself worked out, never one the page names.
    // Test hook: TERMBRIDGE_TEST_HELPER_OPEN=record opens nothing and records the folder in globalThis.__termbridgeOpened.
    ipcMain.on('helper:open-folder', (_e, id: string) => {
      const folder = sessions.helperFolder(id)
      if (!folder) return
      const target = nearestFolder(folder)
      if (process.env['TERMBRIDGE_TEST_HELPER_OPEN'] === 'record') {
        const g = globalThis as { __termbridgeOpened?: string[] }
        ;(g.__termbridgeOpened ??= []).push(target)
        return
      }
      void shell.openPath(target)
    })

    const progress = (id: string) => (text: string) => sendToSession('sftp:progress', id, text)
    const failed = (err: unknown, what = 'File operation'): Result => {
      const message = err instanceof Error ? err.message : String(err)
      logEvent('warn', 'sftp', `${what} failed (${failureLabel(classifySaveError(err))})`)
      return { ok: false, message }
    }

    ipcMain.handle('sftp:list', async (_e, id: string, dir: string): Promise<SftpListing> => {
      try {
        return { ok: true, message: '', ...(await files.list(await sessions.sftp(id), dir)) }
      } catch (err) {
        return { ...failed(err, 'Listing a folder'), path: dir, entries: [] }
      }
    })
    ipcMain.handle('sftp:download', async (e, id: string, remote: string, dir: boolean): Promise<Result> => {
      const r = await openDialog(asker(e), {
        title: 'Download to folder',
        defaultPath: app.getPath('downloads'),
        properties: ['openDirectory', 'createDirectory']
      })
      if (r.canceled) return { ok: false, message: '' }
      try {
        const local = files.freeLocalPath(r.filePaths[0], path.basename(remote) || 'download')
        const count = await files.download(await sessions.sftp(id), remote, local, dir, progress(id))
        return { ok: true, message: `Downloaded ${count} file${count === 1 ? '' : 's'} to ${local}` }
      } catch (err) {
        return failed(err, 'Download')
      }
    })
    ipcMain.handle('sftp:upload', async (e, id: string, remoteDir: string, localPaths: string[] | null): Promise<Result> => {
      let paths = localPaths
      if (!paths) {
        const r = await openDialog(asker(e), { title: 'Upload files', properties: ['openFile', 'multiSelections'] })
        if (r.canceled) return { ok: false, message: '' }
        paths = r.filePaths
      }
      try {
        const sftp = await sessions.sftp(id)
        const clashes: string[] = []
        for (const p of paths) if (await files.exists(sftp, files.rjoin(remoteDir, path.basename(p)))) clashes.push(path.basename(p))
        if (clashes.length) {
          const { response } = await messageBox(asker(e), {
            type: 'warning',
            title: 'Replace files?',
            message: `${clashes.length} item${clashes.length === 1 ? '' : 's'} already exist${clashes.length === 1 ? 's' : ''} in ${remoteDir}`,
            detail: clashes.slice(0, 15).join('\n') + (clashes.length > 15 ? '\n…' : ''),
            buttons: ['Cancel', 'Replace'],
            defaultId: 0,
            cancelId: 0
          })
          if (response !== 1) return { ok: false, message: 'Upload cancelled.' }
        }
        let count = 0
        for (const p of paths) count += await files.upload(sftp, p, files.rjoin(remoteDir, path.basename(p)), progress(id))
        return { ok: true, message: `Uploaded ${count} file${count === 1 ? '' : 's'}.` }
      } catch (err) {
        return failed(err, 'Upload')
      }
    })
    ipcMain.handle('sftp:editLocal', (_e, id: string, remote: string, editor: unknown, line?: unknown, col?: unknown): Promise<Result> =>
      edits.edit(id, remote, typeof editor === 'string' ? editor : '', {
        ...(typeof line === 'number' && Number.isInteger(line) && line >= 1 ? { line } : {}),
        ...(typeof col === 'number' && Number.isInteger(col) && col >= 1 ? { col } : {})
      })
    )
    // Clickable paths in terminals (0.30.0): does the path exist, and is it a folder? Remote over the session's SFTP, local with fs.
    ipcMain.handle('link:stat', (_e, id: string, paths: unknown) => links.statRemote(() => sessions.sftp(id), paths))
    ipcMain.handle('link:stat-local', (_e, paths: unknown) => links.statLocal(paths))
    ipcMain.handle('link:open-local', (_e, p: unknown, editor: unknown, line: unknown, col: unknown) => links.openLocal(p, editor, line, col))
    // Only these fixed sentences can be logged from a link click: never a path, a file name, a host or a link.
    ipcMain.on('link:log', (_e, what: unknown) => {
      const text = typeof what === 'string' && Object.hasOwn(links.LINK_LOG, what) ? links.LINK_LOG[what] : undefined
      if (text) logEvent('info', 'link', text)
    })
    ipcMain.handle('sftp:mkdir', async (_e, id: string, remote: string): Promise<Result> => {
      try {
        await files.mkdir(await sessions.sftp(id), remote)
        return { ok: true, message: '' }
      } catch (err) {
        return failed(err, 'Making a folder')
      }
    })
    ipcMain.handle('sftp:delete', async (_e, id: string, remote: string, dir: boolean): Promise<Result> => {
      try {
        await files.remove(await sessions.sftp(id), remote, dir)
        return { ok: true, message: '' }
      } catch (err) {
        return failed(err, 'Delete')
      }
    })

    ipcMain.on('prompt:response', (_e, id: string, answers: string[] | null, save: unknown) => {
      pendingPrompts.get(id)?.(answers, save === true)
      pendingPrompts.delete(id)
    })

    ipcMain.handle('clipboard:read', () => clipboard.readText())
    ipcMain.on('clipboard:write', (_e, text: string) => clipboard.writeText(text))
    ipcMain.on('win:fullscreen', (e) => {
      const win = windows.windowOf(e.sender)
      win?.setFullScreen(!win.isFullScreen())
    })

    // Moving tabs between windows (see windows.ts for the steps).
    ipcMain.handle('tab:move-begin', (e, moveId: unknown, sessionId: unknown, target: unknown): Result =>
      windows.beginMove(e.sender, String(moveId), String(sessionId), target)
    )
    ipcMain.handle('tab:move-commit', (e, moveId: unknown, snapshot: unknown): Promise<Result> =>
      windows.commitMove(e.sender, String(moveId), snapshot as Parameters<Windows['commitMove']>[2])
    )
    ipcMain.on('tab:adopted', (e, moveId: unknown, ok: unknown) => windows.adopted(e.sender, String(moveId), ok === true))
    ipcMain.on('win:ready', (e) => {
      windows.markReady(e.sender)
      if (windows.numberOf(e.sender) === MAIN_WINDOW) session.mainReady()
    })
    // Session restore: the pages report their tabs, the main process keeps the record and runs the reopening.
    ipcMain.on('session:config', (_e, raw: unknown) => {
      const mode = (raw as { restore?: unknown } | null)?.restore
      if (!isRestoreMode(mode) || mode === store.restoreTabs) return
      try {
        store.restoreTabs = mode
      } catch (err) {
        logEvent('warn', 'session', `Saving the setting failed (${errorCode(err)})`)
      }
    })
    ipcMain.on('session:report', (e, raw: unknown) => session.report(windows.numberOf(e.sender), raw))
    ipcMain.handle('session:reopen', (): Promise<Result> => session.reopen())
    ipcMain.on('session:dismiss', () => session.dismiss())
    ipcMain.on('win:close-self', (e) => windows.closeSelf(e.sender))
    ipcMain.on('open-external', (_e, url: string) => {
      if (/^https?:\/\//i.test(url)) {
        // Nothing about the link is logged (not even the host): fixed words only.
        logEvent('info', 'open-url', 'Opening a link in the browser')
        void shell.openExternal(url)
      }
    })

    ipcMain.handle('editor:pick', async (e, current: unknown): Promise<string | null> => {
      const r = await openDialog(asker(e), {
        title: 'Choose the editor for remote files',
        defaultPath: typeof current === 'string' && current.trim() ? current.trim() : undefined,
        filters: [{ name: 'Programs', extensions: ['exe'] }],
        properties: ['openFile']
      })
      return r.canceled ? null : r.filePaths[0]
    })

    ipcMain.handle('x:status', () => xserver.getStatus())
    ipcMain.handle('x:start', async () => {
      await xserver.ensure()
      return xserver.getStatus()
    })
    ipcMain.handle('x:locate', async (e) => {
      const r = await openDialog(asker(e), {
        title: 'Locate vcxsrv.exe',
        filters: [{ name: 'VcXsrv', extensions: ['exe'] }],
        properties: ['openFile']
      })
      if (!r.canceled) {
        store.xserverPath = r.filePaths[0]
        await xserver.ensure()
      }
      return xserver.getStatus()
    })

    let quitting = false
    app.on('before-quit', (e) => {
      // The record of what is open is saved now and then left alone: the windows closing below must not empty it.
      session.freeze()
      // From here windows close as they are: a detached window does not move its tabs home.
      windows.quitting = true
      windows.closeAlarm()
      // The totals of running timers are written now; the time TermBridge stays closed is not counted.
      timers.flush()
      timers.dispose()
      reminder.dispose()
      sessions.closeAll()
      const kept = edits.closeAll()
      xserver.stop()
      if (quitting) return
      quitting = true
      logEvent('info', 'app', 'TermBridge is quitting')
      const logs = hasLiveLogs()
      if (logs || kept.length) {
        // Closing the session logs is asynchronous: wait (briefly) so their last lines reach the disk.
        // Edited files that never reached the server are announced before the window goes.
        e.preventDefault()
        const wait = new Promise<void>((resolve) => setTimeout(resolve, 3000))
        const flushed = logs ? Promise.race([flushLogs('TermBridge quit'), wait]) : Promise.resolve()
        void flushed.then(() => edits.warnKept(kept)).then(() => app.quit())
      }
    })

    windows.createMain(session.mainPlace())
    timers.start()
    // Test hook: TERMBRIDGE_TEST_REMINDER_NOW=1 shows the reminder once, now, whatever the day (the notification is recorded).
    if (process.env['TERMBRIDGE_TEST_REMINDER_NOW'] === '1') {
      store.timesheet = { ...store.timesheet, shownWeek: weekKey(Date.now()) }
      fireReminder()
    }
    reminder.arm(true)
  })

  app.on('window-all-closed', () => app.quit())
}
