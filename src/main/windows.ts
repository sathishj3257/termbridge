// The app's windows: the main window and any number of detached ones. Knows which window OWNS
// each session (the one whose tab shows it), routes the session's messages there, and runs the
// hand-over of a tab from one window to another.
//
// Moving a tab (SSH terminal; VNC and RDP tabs follow the same steps later):
//   1. beginMove   The old window asks. From this moment every message for the session is held
//                  back in `Move.held` instead of being sent. A window is made if the target is
//                  'new'. The old window gets a fence message: it is sent after everything the
//                  old window was sent earlier, on the same channel, so when the page sees it
//                  every earlier byte has reached the terminal.
//   2. commitMove  The old window, on the fence, lets the terminal finish parsing, takes a
//                  snapshot of it (scrollback, screen, cursor, modes) and sends it here. Once
//                  the new window's page is ready the snapshot goes to it as 'tab:adopt'.
//   3. adopted     The new window built the tab and answers. Only now does ownership change;
//                  the held messages are sent to the new owner in the order they arrived, and
//                  the old window is told the move is done (the reply to commitMove) and drops
//                  its tab without closing the session.
//   If anything fails (timeout, window closed, adopt refused) the held messages go back to the
//   old window, which kept its tab until the end, and the tab simply stays where it was.
import { app, BrowserWindow, screen, type BrowserWindowConstructorOptions, type Rectangle, type WebContents } from 'electron'
import path from 'node:path'
import { MAIN_WINDOW, type Result, type TabSnapshot, type WindowInfo } from '../shared/types'
import { logEvent } from './events'

const MOVE_TIMEOUT_MS = 30000
const READY_TIMEOUT_MS = 15000
const ALARM_WIDTH = 400
const ALARM_MIN_HEIGHT = 120
/** About five rows, a title strip and the "Open timers" line; more rows scroll inside the window. */
const ALARM_MAX_HEIGHT = 620

interface Move {
  id: string
  sessionId: string
  from: BrowserWindow
  to?: BrowserWindow
  /** Messages for the session that arrived since the hold started: [channel, ...args], in order. */
  held: unknown[][]
  /** Resolved by the new window's answer to 'tab:adopt'. */
  ack?: (ok: boolean) => void
  timer: NodeJS.Timeout
  done: boolean
}

export interface WindowsHooks {
  /** Sessions whose window is gone: nobody can show them any more, so the owner should close them. */
  orphaned(sessionIds: string[]): void
  /** A tab move began: the session's output is held back from now on. The session may need to prepare (hide an RDP window, let go of a VNC connection). */
  moveStarted(sessionId: string): void
  /** The move ended. `movedTo` is the window that now shows the session, or undefined when the move failed and the old window keeps it. */
  moveEnded(sessionId: string, movedTo: BrowserWindow | undefined): void
  /** A tab window was moved, resized or maximised (for the session record). */
  geometryChanged(): void
  /** A tab window is gone (closed by the user, or crashed). Not called for the windows that close while the app quits. */
  windowClosed(id: number): void
  /** The main window is closing, which ends the app: the session record must be frozen before anything else closes. */
  closing(): void
  /** A window is about to close. A promise says it has video recordings to finish first: the close waits for it (then closes). */
  holdClose?(win: BrowserWindow): Promise<void> | undefined
}

/** Where a window is: normal bounds (also while maximised) and whether it is maximised. */
export interface Geometry {
  bounds: Rectangle
  maximized: boolean
}

const fail = (message: string): Result => ({ ok: false, message })

export class Windows {
  private readonly byId = new Map<number, BrowserWindow>()
  private readonly idOf = new Map<BrowserWindow, number>()
  /** Windows whose page has loaded and signalled 'win:ready'. */
  private readonly ready = new Set<BrowserWindow>()
  private readonly readyWaiters = new Map<BrowserWindow, ((ok: boolean) => void)[]>()
  /** Session id -> id of the window that shows it. */
  private readonly owners = new Map<string, number>()
  private readonly moves = new Map<string, Move>()
  /** The moves by session: a session in here has its messages held back. */
  private readonly holding = new Map<string, Move>()
  private readonly closeWhenIdle = new Set<BrowserWindow>()
  private readonly forced = new Set<BrowserWindow>()
  /** Windows that are waiting for their video recordings to be saved before they close. */
  private readonly closeHeld = new Set<BrowserWindow>()
  /** The app is going away: windows close without moving their tabs home. */
  quitting = false

  constructor(private readonly hooks: WindowsHooks) {}

  // ---------------------------------------------------------------- windows

  /** One place that gives every window the same security settings. The window is not registered: see build() and the alarm window. */
  private make(options: BrowserWindowConstructorOptions, page: string, query?: Record<string, string>): BrowserWindow {
    const win = new BrowserWindow({
      minWidth: 720,
      minHeight: 420,
      backgroundColor: '#14161b',
      ...options,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    win.on('close', (e) => {
      if (this.closeHeld.has(win)) return e.preventDefault()
      const hold = this.hooks.holdClose?.(win)
      if (!hold) return
      e.preventDefault()
      this.closeHeld.add(win)
      void hold.finally(() => {
        this.closeHeld.delete(win)
        if (!win.isDestroyed()) win.close()
      })
    })
    win.on('enter-full-screen', () => this.sendTo(win, 'win:fullscreen', true))
    win.on('leave-full-screen', () => this.sendTo(win, 'win:fullscreen', false))
    // The page is local and must stay that way: links open in the system browser instead.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    win.webContents.on('did-start-loading', () => this.ready.delete(win))
    if (!app.isPackaged) {
      win.webContents.on('before-input-event', (_e, input) => {
        if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools()
      })
    }
    const devUrl = process.env['ELECTRON_RENDERER_URL']
    if (!app.isPackaged && devUrl) void win.loadURL(`${devUrl}/${page}${query ? `?${new URLSearchParams(query).toString()}` : ''}`)
    else void win.loadFile(path.join(__dirname, '../renderer', page), query ? { query } : undefined)
    return win
  }

  /** A tab window (main or detached): registered, so tabs can move to it and it gets the window list. */
  private build(id: number, options: BrowserWindowConstructorOptions, query?: Record<string, string>): BrowserWindow {
    const win = this.make(options, 'index.html', query)
    this.byId.set(id, win)
    this.idOf.set(win, id)
    win.on('closed', () => this.gone(id, win))
    const geometry = (): void => this.hooks.geometryChanged()
    win.on('resize', geometry)
    win.on('move', geometry)
    win.on('maximize', geometry)
    win.on('unmaximize', geometry)
    return win
  }

  /** The main window, at the bounds of the last session when they are known. */
  createMain(place?: { bounds?: Rectangle; maximized?: boolean }): BrowserWindow {
    const win = this.build(MAIN_WINDOW, { width: 1280, height: 800, ...place?.bounds, title: 'TermBridge' })
    // The options above can leave the window a few pixels off (frame size at some display scales): set it again, so what was saved comes back exactly.
    if (place?.bounds) win.setBounds(place.bounds)
    if (place?.maximized) win.maximize()
    // Closing the main window ends the app: the session record is frozen now, before the other windows close and drop their tabs.
    win.on('close', () => this.hooks.closing())
    win.on('closed', () => {
      // Closing the main window ends the app: the other windows go with it (their tabs are not moved).
      this.quitting = true
      this.closeAlarm()
      for (const other of [...this.byId.values()]) other.close()
    })
    return win
  }

  /** A window with no host list, for tabs moved out of another window. Placed next to `near`, or at `place` (restoring a session). */
  createDetached(near?: BrowserWindow, place?: { bounds?: Rectangle; maximized?: boolean }): BrowserWindow {
    let n = MAIN_WINDOW + 1
    while (this.byId.has(n)) n++
    const win = this.build(n, { ...(place?.bounds ?? this.boundsNear(near)), title: `TermBridge (${n})` }, { window: 'detached', n: String(n) })
    if (place?.bounds) win.setBounds(place.bounds)
    if (place?.maximized) win.maximize()
    win.on('close', (e) => {
      if (this.quitting || this.forced.has(win)) return
      if (this.busy(win)) {
        // A tab is on its way in or out: closing now could lose it. Close once the move has ended.
        e.preventDefault()
        this.closeWhenIdle.add(win)
        return
      }
      if (this.ownedBy(win) > 0 && this.ready.has(win) && !win.webContents.isCrashed()) {
        // Tabs that are still here go back to the main window; the page then asks to close.
        e.preventDefault()
        this.sendTo(win, 'win:evict')
      }
    })
    this.announce()
    return win
  }

  private boundsNear(near?: BrowserWindow): Rectangle {
    const src = near && !near.isDestroyed() ? near.getBounds() : { x: 120, y: 90, width: 1280, height: 800 }
    const area = screen.getDisplayMatching(src).workArea
    const width = Math.min(Math.max(Math.round(src.width * 0.8), 720), 1100, area.width)
    const height = Math.min(Math.max(Math.round(src.height * 0.8), 420), 760, area.height)
    return {
      x: Math.min(Math.max(src.x + 48, area.x), area.x + area.width - width),
      y: Math.min(Math.max(src.y + 48, area.y), area.y + area.height - height),
      width,
      height
    }
  }

  private gone(id: number, win: BrowserWindow): void {
    this.byId.delete(id)
    this.idOf.delete(win)
    this.ready.delete(win)
    this.closeWhenIdle.delete(win)
    this.forced.delete(win)
    for (const resolve of this.readyWaiters.get(win) ?? []) resolve(false)
    this.readyWaiters.delete(win)
    this.hooks.windowClosed(id)
    for (const move of [...this.moves.values()]) if (move.from === win || move.to === win) this.abort(move, 'A window was closed during the move.')
    const orphans = [...this.owners].filter(([, owner]) => owner === id).map(([session]) => session)
    for (const session of orphans) this.owners.delete(session)
    if (orphans.length) {
      logEvent('warn', 'window', `Window ${id} closed with ${orphans.length} session${orphans.length === 1 ? '' : 's'} in it; closing them`)
      this.hooks.orphaned(orphans)
    }
    this.announce()
  }

  main(): BrowserWindow | undefined {
    const win = this.byId.get(MAIN_WINDOW)
    return win && !win.isDestroyed() ? win : undefined
  }

  /** The main window, or any window left (for dialogs that belong to no session). */
  any(): BrowserWindow | undefined {
    return this.main() ?? [...this.byId.values()].find((w) => !w.isDestroyed())
  }

  windowOf(sender: WebContents): BrowserWindow | undefined {
    const win = BrowserWindow.fromWebContents(sender)
    return win && !win.isDestroyed() ? win : undefined
  }

  /** The page of `sender` finished loading and can receive tabs. */
  markReady(sender: WebContents): void {
    const win = this.windowOf(sender)
    if (!win || !this.idOf.has(win)) return
    this.ready.add(win)
    for (const resolve of this.readyWaiters.get(win) ?? []) resolve(true)
    this.readyWaiters.delete(win)
    this.announce()
  }

  /** The number of the tab window that `sender` belongs to (main = 1), or undefined for anything else. */
  numberOf(sender: WebContents): number | undefined {
    const win = this.windowOf(sender)
    return win ? this.idOf.get(win) : undefined
  }

  /** The numbers of the tab windows that exist. */
  numbers(): number[] {
    return [...this.byId.keys()].sort((a, b) => a - b)
  }

  /** Where tab window `id` is (normal bounds, maximised or not); undefined when it is gone. */
  geometry(id: number): Geometry | undefined {
    const win = this.byId.get(id)
    if (!win || win.isDestroyed()) return undefined
    return { bounds: win.getNormalBounds(), maximized: win.isMaximized() }
  }

  /** The tab window with this number. */
  windowById(id: number): BrowserWindow | undefined {
    const win = this.byId.get(id)
    return win && !win.isDestroyed() ? win : undefined
  }

  /** Resolves true once the page of `win` has loaded and can take tabs; false when it does not in time or the window is gone. */
  waitReady(win: BrowserWindow, ms: number): Promise<boolean> {
    return this.whenReady(win, ms)
  }

  private whenReady(win: BrowserWindow, ms: number): Promise<boolean> {
    if (win.isDestroyed()) return Promise.resolve(false)
    if (this.ready.has(win)) return Promise.resolve(true)
    return new Promise((resolve) => {
      const waiters = this.readyWaiters.get(win) ?? []
      const timer = setTimeout(() => resolve(false), ms)
      waiters.push((ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
      this.readyWaiters.set(win, waiters)
    })
  }

  /** The page asked to close its own window (no tabs left, or they were moved home). */
  closeSelf(sender: WebContents): void {
    const win = this.windowOf(sender)
    if (!win || this.idOf.get(win) === MAIN_WINDOW) return
    this.forced.add(win)
    win.close()
  }

  /** Tells every window which windows exist, so tab menus can offer them. */
  private announce(): void {
    const list: WindowInfo[] = [...this.byId.keys()]
      .sort((a, b) => a - b)
      .map((id) => ({ id, label: id === MAIN_WINDOW ? 'main window' : `window ${id}` }))
    for (const win of this.ready) this.sendTo(win, 'win:list', list)
  }

  private ownedBy(win: BrowserWindow): number {
    const id = this.idOf.get(win)
    return [...this.owners.values()].filter((owner) => owner === id).length
  }

  private busy(win: BrowserWindow): boolean {
    return [...this.moves.values()].some((m) => m.from === win || m.to === win)
  }

  // ---------------------------------------------------------------- routing

  private sendTo(win: BrowserWindow | undefined, channel: string, ...args: unknown[]): void {
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
  }

  /** The session is shown in the window that connected it, until a move changes that. */
  claim(sessionId: string, sender: WebContents): void {
    const win = this.windowOf(sender)
    const id = win && this.idOf.get(win)
    // A session that is being moved keeps its owner until the move ends.
    if (id !== undefined && !this.holding.has(sessionId)) this.owners.set(sessionId, id)
  }

  /** The session was closed by its tab. */
  release(sessionId: string): void {
    this.owners.delete(sessionId)
    const move = this.holding.get(sessionId)
    if (move) {
      logEvent('warn', 'window', 'A tab was closed while it was being moved')
      move.held = []
      this.finish(move, undefined)
      move.ack?.(false)
    }
  }

  ownerWindow(sessionId: string): BrowserWindow | undefined {
    const id = this.owners.get(sessionId)
    const win = id === undefined ? undefined : this.byId.get(id)
    return win && !win.isDestroyed() ? win : undefined
  }

  /** Session-scoped messages: to the owning window, or held back while the session is being moved. */
  toSession(sessionId: string, channel: string, ...args: unknown[]): void {
    const move = this.holding.get(sessionId)
    if (move) move.held.push([channel, ...args])
    else this.sendTo(this.ownerWindow(sessionId), channel, ...args)
  }

  /** App-wide messages: to every window (except the one that caused the change, if given). */
  toAll(channel: string, args: unknown[] = [], except?: WebContents): void {
    for (const win of this.byId.values()) if (!except || win.webContents !== except) this.sendTo(win, channel, ...args)
  }

  /** A message for the main window only. */
  toMain(channel: string, ...args: unknown[]): void {
    this.sendTo(this.main(), channel, ...args)
  }

  /** Starts or stops the taskbar flashing of every window, the alarm window included. */
  flashAll(on: boolean): void {
    this.flashing = on
    for (const win of this.byId.values()) if (!win.isDestroyed()) win.flashFrame(on)
    if (this.alarm && !this.alarm.isDestroyed()) this.alarm.flashFrame(on)
  }

  // ---------------------------------------------------------------- alarm window

  /**
   * The pop-up that shows the timers ringing now. It is NOT a tab window: it is kept out of byId and idOf, so it is never offered
   * as a target of "Move to window", never gets 'win:list', 'win:evict' or session messages, and never counts as a detached window.
   * It only gets 'timers:changed' (sent here, apart from toAll). It exists only while something rings.
   */
  private alarm?: BrowserWindow
  /** The alarm page reported its first height and the window was shown. */
  private alarmShown = false
  private alarmClosing = false
  private flashing = false

  /** The pop-up window, if there is one. */
  alarmWindow(): BrowserWindow | undefined {
    return this.alarm && !this.alarm.isDestroyed() ? this.alarm : undefined
  }

  /** Makes the pop-up (hidden until its page has drawn) or, when it is already there, brings it to the front without taking the focus. */
  showAlarm(): void {
    const open = this.alarmWindow()
    if (open) {
      if (this.alarmShown) {
        open.showInactive()
        open.moveTop()
        if (this.flashing) open.flashFrame(true)
      }
      return
    }
    this.alarmShown = false
    this.alarmClosing = false
    const win = this.make(
      {
        width: ALARM_WIDTH,
        height: ALARM_MIN_HEIGHT,
        minWidth: ALARM_WIDTH,
        minHeight: ALARM_MIN_HEIGHT,
        show: false,
        frame: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: false,
        alwaysOnTop: true,
        title: 'TermBridge'
      },
      'alarm.html'
    )
    this.alarm = win
    win.setAlwaysOnTop(true, 'pop-up-menu')
    // Not closable by the user (Alt+F4 included): it goes away through its buttons, or when nothing rings any more.
    win.on('close', (e) => {
      if (!this.alarmClosing && !this.quitting) e.preventDefault()
    })
    win.on('closed', () => {
      if (this.alarm === win) this.alarm = undefined
    })
  }

  /** The alarm page measured its content: fit the window to it. The first report places and shows it. */
  alarmResize(sender: WebContents, height: unknown): void {
    const win = this.alarmWindow()
    if (!win || win.webContents !== sender || typeof height !== 'number' || !Number.isFinite(height)) return
    const h = Math.min(ALARM_MAX_HEIGHT, Math.max(ALARM_MIN_HEIGHT, Math.ceil(height)))
    if (!this.alarmShown) {
      const main = this.main()
      const src = main ? (main.isMinimized() ? main.getNormalBounds() : main.getBounds()) : undefined
      const area = (src ? screen.getDisplayMatching(src) : screen.getPrimaryDisplay()).workArea
      win.setBounds({
        x: Math.round(area.x + (area.width - ALARM_WIDTH) / 2),
        y: Math.round(area.y + area.height * 0.2),
        width: ALARM_WIDTH,
        height: h
      })
      this.alarmShown = true
      win.showInactive()
      win.moveTop()
      if (this.flashing) win.flashFrame(true)
    } else {
      const b = win.getBounds()
      if (b.height !== h) win.setBounds({ ...b, height: h })
    }
  }

  /** Nothing rings any more (or the app is quitting): the pop-up is destroyed, which never waits for the page. */
  closeAlarm(): void {
    const win = this.alarmWindow()
    this.alarm = undefined
    this.alarmShown = false
    if (!win) return
    this.alarmClosing = true
    win.destroy()
  }

  /** The timer list changed: the pop-up (if open) shows the new one. */
  toAlarm(channel: string, ...args: unknown[]): void {
    this.sendTo(this.alarmWindow(), channel, ...args)
  }

  // ---------------------------------------------------------------- moving a tab

  /** Step 1 (see the top of this file). `target` comes from the page: 'new' or a window number. */
  beginMove(sender: WebContents, moveId: string, sessionId: string, target: unknown): Result {
    const from = this.windowOf(sender)
    const fromId = from && this.idOf.get(from)
    if (!from || fromId === undefined || this.owners.get(sessionId) !== fromId) return fail('This tab does not belong to this window.')
    if (this.holding.has(sessionId) || this.moves.has(moveId)) return fail('This tab is already being moved.')
    let to: BrowserWindow | undefined
    if (target !== 'new') {
      to = typeof target === 'number' ? this.byId.get(target) : undefined
      if (!to || to.isDestroyed() || to === from) return fail('That window no longer exists.')
    }
    const move: Move = {
      id: moveId,
      sessionId,
      from,
      to,
      held: [],
      done: false,
      timer: setTimeout(() => this.abort(move, 'The move timed out.'), MOVE_TIMEOUT_MS)
    }
    this.moves.set(moveId, move)
    this.holding.set(sessionId, move)
    this.hooks.moveStarted(sessionId)
    // From here on nothing for the session reaches `from`. The fence is the last thing that does.
    this.sendTo(from, 'tab:move-fence', moveId)
    if (!to) move.to = this.createDetached(from)
    return { ok: true, message: '' }
  }

  /** Step 2: the old window sends its snapshot (null: it could not make one). Resolves when the move has ended. */
  async commitMove(sender: WebContents, moveId: string, snapshot: TabSnapshot | null): Promise<Result> {
    const move = this.moves.get(moveId)
    if (!move || move.from.isDestroyed() || move.from.webContents !== sender) return fail('This move is not known.')
    if (!snapshot || typeof snapshot !== 'object') {
      this.abort(move, 'The tab could not be saved.')
      return fail('The tab could not be moved.')
    }
    const to = move.to
    const ready = to ? await this.whenReady(to, READY_TIMEOUT_MS) : false
    if (move.done) return fail('The move was cancelled.')
    if (!to || !ready) {
      this.abort(move, 'The other window did not open.')
      return fail('The other window did not open.')
    }
    const answered = new Promise<boolean>((resolve) => (move.ack = resolve))
    this.sendTo(to, 'tab:adopt', { moveId, sessionId: move.sessionId, snapshot })
    const ok = await answered
    if (!ok || move.done) {
      this.abort(move, 'The other window could not take the tab.')
      return fail('The other window could not take the tab.')
    }
    // Step 3: the new window has the tab. It owns the session now and gets what was held back.
    this.owners.set(move.sessionId, this.idOf.get(to) ?? MAIN_WINDOW)
    this.finish(move, to, to)
    if (!to.isDestroyed()) {
      if (to.isMinimized()) to.restore()
      to.show()
      to.focus()
    }
    return { ok: true, message: '' }
  }

  /** The new window's answer to 'tab:adopt'. */
  adopted(sender: WebContents, moveId: string, ok: boolean): void {
    const move = this.moves.get(moveId)
    if (move?.to && move.to.webContents === sender) move.ack?.(ok)
  }

  /** Ends a move and sends what was held back to `flushTo` (nobody, when undefined), in order. */
  private finish(move: Move, flushTo: BrowserWindow | undefined, movedTo?: BrowserWindow): void {
    if (move.done) return
    move.done = true
    clearTimeout(move.timer)
    this.moves.delete(move.id)
    this.holding.delete(move.sessionId)
    for (const [channel, ...args] of move.held) this.sendTo(flushTo, channel as string, ...args)
    move.held = []
    // After the flush: whatever the session sends next (an RDP window being re-owned, a VNC
    // session reporting the failed move) goes out in order behind what was held.
    this.hooks.moveEnded(move.sessionId, movedTo && !movedTo.isDestroyed() ? movedTo : undefined)
    for (const win of [...this.closeWhenIdle]) {
      if (this.busy(win)) continue
      this.closeWhenIdle.delete(win)
      if (!win.isDestroyed()) win.close()
    }
  }

  /** The move did not work out: the old window never lost its tab, so it gets the held messages back. */
  private abort(move: Move, why: string): void {
    if (move.done) return
    logEvent('warn', 'window', `Moving a tab failed: ${why}`)
    this.finish(move, move.from.isDestroyed() ? undefined : move.from)
    move.ack?.(false)
    // A window made for this move that never got the tab goes away again.
    const to = move.to
    if (to && !to.isDestroyed() && to !== move.from && this.idOf.get(to) !== MAIN_WINDOW && this.ownedBy(to) === 0) to.close()
  }
}
