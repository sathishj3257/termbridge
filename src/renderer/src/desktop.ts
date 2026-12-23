// Remote desktop tabs. A VNC session is drawn in the page by noVNC; an RDP session is drawn
// by a native window (rdphost.exe, owned by this window) that this code keeps placed over the tab's pane.
import RFB, { type RawChannel } from '@novnc/novnc'
import type { Api, HostInfo, Rect, SessionState } from '../../shared/types'
import type { MenuItem } from './menu'
import { canvasSource, rdpSource, type FrameSource } from './recorder'

export interface DesktopHooks {
  /** The session's state, as the tab's dot should show it. */
  state(state: SessionState): void
  /** Whether this tab is the focused one, so a new session may take the keyboard. */
  isActive(): boolean
}

export interface DesktopView {
  /** Fills the tab's pane. */
  readonly el: HTMLElement
  /** Starts a connection attempt, dropping any earlier one. */
  connect(): void
  /** A restored tab that waits for its turn to connect. */
  waiting(): void
  /**
   * The tab came from another window with its session. RDP: the session is still running, only the
   * window placement starts over. VNC: the connection is dialled again (a short reconnect, same sign-in).
   * `state` is what the old tab showed.
   */
  adopt(state: SessionState): void
  /** The tab is being handed to another window: stop acting on the session until it is over. */
  suspend(): void
  /** The move failed: carry on as before. */
  resume(): void
  /** A status report from the main process about this session. */
  status(state: SessionState, message: string): void
  /** A progress line from the main process, e.g. "[via jump host]". */
  log(text: string): void
  focus(): void
  /** The pane was shown, hidden, moved or resized. */
  layout(visible: boolean): void
  /** The picture of this tab for a video recording (it keeps being the right tab's picture while the tab is hidden), or an error text. */
  capture(fps: number): Promise<FrameSource | string>
  /** Extra entries for the tab's right-click menu. */
  menu(): MenuItem[]
  dispose(): void
}

function address(h: HostInfo): string {
  return `${h.host}:${h.port}`
}

/** Removes terminal colour codes from text meant for a terminal tab. */
function plain(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '').trim()
}

abstract class BaseView {
  readonly el = document.createElement('div')
  /** Where the remote screen goes. */
  protected readonly screen = document.createElement('div')
  private readonly overlay = document.createElement('div')
  private readonly text = document.createElement('p')
  private readonly detail = document.createElement('p')
  private readonly button = document.createElement('button')
  private lines: string[] = []

  constructor(
    protected readonly api: Api,
    protected readonly id: string,
    protected readonly host: HostInfo,
    protected readonly hooks: DesktopHooks
  ) {
    this.el.className = 'desktop'
    this.screen.className = 'desktop-screen'
    this.overlay.className = 'desktop-overlay'
    this.detail.className = 'dim'
    this.button.textContent = 'Reconnect'
    this.button.addEventListener('click', () => this.connect())
    this.overlay.append(this.text, this.detail, this.button)
    this.el.append(this.screen, this.overlay)
  }

  abstract connect(): void

  /** A restored tab that is not connected yet: its turn comes after the tabs before it. */
  waiting(): void {
    this.hooks.state('connecting')
    this.message('Waiting to reconnect…')
  }

  /** Shows a message over the pane; `ended` adds the Reconnect button. */
  protected message(text: string, ended = false): void {
    this.text.textContent = text
    this.detail.textContent = ended ? this.lines.join('\n') : ''
    this.button.hidden = !ended
    this.overlay.hidden = false
    if (ended) this.lines = []
  }

  protected clearMessage(): void {
    this.overlay.hidden = true
    this.lines = []
  }

  protected get ended(): boolean {
    return !this.overlay.hidden && !this.button.hidden
  }

  protected focusButton(): void {
    this.button.focus()
  }

  log(text: string): void {
    const line = plain(text)
    if (!line) return
    this.lines.push(line)
    if (!this.overlay.hidden && this.button.hidden) this.detail.textContent = this.lines.join('\n')
  }
}

// ---------------------------------------------------------------- VNC

/**
 * noVNC expects a WebSocket. This stands in for one: the bytes travel over IPC to a TCP
 * connection that the main process holds, so no WebSocket proxy is needed on the server.
 */
class IpcChannel implements RawChannel {
  binaryType = 'arraybuffer'
  protocol = ''
  readyState = 1 // OPEN: the main process connects before noVNC is given the channel
  onopen: (() => void) | null = null
  onclose: ((ev: { code: number; reason: string }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  private handler: ((ev: { data: ArrayBuffer | Uint8Array }) => void) | null = null
  private queue: Uint8Array[] = []

  constructor(private readonly sendBytes: (data: Uint8Array) => void) {}

  get onmessage(): ((ev: { data: ArrayBuffer | Uint8Array }) => void) | null {
    return this.handler
  }

  // The server speaks first, so bytes can arrive before noVNC is listening: keep them.
  set onmessage(fn: ((ev: { data: ArrayBuffer | Uint8Array }) => void) | null) {
    this.handler = fn
    if (fn && this.queue.length) queueMicrotask(() => this.flush())
  }

  private flush(): void {
    while (this.handler && this.queue.length) this.handler({ data: this.queue.shift()! })
  }

  deliver(data: Uint8Array): void {
    if (this.readyState !== 1) return
    this.queue.push(data)
    if (this.handler) this.flush()
  }

  send(data: ArrayBuffer | Uint8Array): void {
    if (this.readyState !== 1) return
    // A copy: noVNC reuses its send buffer as soon as this returns.
    this.sendBytes(data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0)))
  }

  /** Called by noVNC, or by us when the main process reports the connection gone. */
  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
  }
}

export class VncView extends BaseView implements DesktopView {
  private rfb?: RFB
  private channel?: IpcChannel
  /** Why the session ended, when we know more than noVNC does. */
  private reason = ''
  private authFailed = false
  /** dialing: the main process is connecting. live: noVNC has the connection. ended: over. */
  private phase: 'dialing' | 'live' | 'ended' = 'ended'
  private lastClipboard = ''
  private name = ''

  constructor(api: Api, id: string, host: HostInfo, hooks: DesktopHooks) {
    super(api, id, host, hooks)
    this.el.addEventListener('focusin', () => void this.pushClipboard())
    window.addEventListener('focus', this.onWindowFocus)
  }

  private readonly onWindowFocus = (): void => {
    if (this.hooks.isActive()) void this.pushClipboard()
  }

  connect(): void {
    this.dial(`Connecting to ${address(this.host)}…`, false)
  }

  private dial(text: string, adopted: boolean): void {
    this.drop()
    this.reason = ''
    this.channel = new IpcChannel((data) => this.api.vncSend(this.id, data))
    this.phase = 'dialing'
    this.hooks.state('connecting')
    this.message(text)
    void this.api.vncConnect(this.id, this.host.id, adopted)
  }

  adopt(state: SessionState): void {
    if (state === 'closed') {
      // Nothing to carry on: it had ended, and the Reconnect button is still there.
      this.phase = 'ended'
      this.hooks.state('closed')
      this.message('Disconnected.', true)
      return
    }
    // A connection cannot move between pages, so this one is made again, signing in with the same answers.
    this.dial(`Reconnecting to ${address(this.host)} in the new window…`, true)
  }

  suspend(): void {}
  resume(): void {}

  /** Forgets the current noVNC session without reporting it. */
  private drop(): void {
    const rfb = this.rfb
    this.rfb = undefined
    this.channel = undefined
    try {
      rfb?.disconnect()
    } catch {
      // Already disconnected.
    }
    this.screen.replaceChildren()
  }

  status(state: SessionState, message: string): void {
    if (state === 'connected') return this.start()
    if (state !== 'closed') return
    if (this.phase === 'live') {
      // Let noVNC notice the loss; its disconnect event finishes the job.
      this.reason ||= message
      this.channel?.close()
    } else if (this.phase === 'dialing') this.end(message || 'Disconnected.')
    // Once ended, a late report must not replace the reason already on screen.
  }

  data(bytes: Uint8Array): void {
    this.channel?.deliver(bytes)
  }

  /** The network path is open: hand it to noVNC, which signs in and draws the screen. */
  private start(): void {
    const channel = this.channel
    if (!channel || this.phase !== 'dialing') return
    this.phase = 'live'
    this.message(`Signing in to ${address(this.host)}…`)
    let rfb: RFB
    try {
      rfb = new RFB(this.screen, channel, { shared: true })
    } catch (err) {
      this.api.close(this.id)
      return this.end(`VNC could not start: ${err instanceof Error ? err.message : String(err)}`)
    }
    this.rfb = rfb
    rfb.scaleViewport = true
    rfb.resizeSession = true
    rfb.background = 'transparent'

    rfb.addEventListener('credentialsrequired', (ev) => {
      const types = (ev as CustomEvent<{ types: string[] }>).detail.types
      void this.api.vncCredentials(this.id, types, this.authFailed).then((creds) => {
        if (this.rfb !== rfb) return
        if (creds) return rfb.sendCredentials(creds)
        this.reason = 'Sign-in cancelled.'
        rfb.disconnect()
      })
    })
    rfb.addEventListener('securityfailure', (ev) => {
      const why = (ev as CustomEvent<{ reason?: string }>).detail.reason
      this.authFailed = true
      this.reason = `The server refused the sign-in${why ? `: ${why}` : '.'}`
    })
    rfb.addEventListener('serververification', () => {
      // Sent by servers using RSA-AES security; there is no certificate authority to ask.
      const ok = window.confirm(`${address(this.host)} presented a server key that cannot be verified. Connect anyway?`)
      if (this.rfb !== rfb) return
      if (ok) return rfb.approveServer()
      this.reason = 'Server key not accepted.'
      rfb.disconnect()
    })
    rfb.addEventListener('connect', () => {
      this.authFailed = false
      this.api.vncAccepted(this.id)
      this.clearMessage()
      this.hooks.state('connected')
      if (this.hooks.isActive()) this.focus()
    })
    rfb.addEventListener('desktopname', (ev) => {
      this.name = (ev as CustomEvent<{ name: string }>).detail.name
      this.el.title = this.name
    })
    rfb.addEventListener('clipboard', (ev) => {
      const text = (ev as CustomEvent<{ text: string }>).detail.text
      this.lastClipboard = text
      this.api.clipboardWrite(text)
    })
    rfb.addEventListener('disconnect', (ev) => {
      if (this.rfb !== rfb) return
      const clean = (ev as CustomEvent<{ clean: boolean }>).detail.clean
      this.rfb = undefined
      this.channel = undefined
      this.api.close(this.id)
      this.end(this.reason || (clean ? 'Disconnected.' : 'The connection was lost.'))
    })
  }

  private end(message: string): void {
    this.phase = 'ended'
    this.hooks.state('closed')
    this.message(message, true)
    if (this.hooks.isActive()) this.focusButton()
  }

  /** Offers this PC's clipboard text to the remote desktop when it has changed. */
  private async pushClipboard(): Promise<void> {
    const rfb = this.rfb
    if (!rfb) return
    const text = await this.api.clipboardRead().catch(() => '')
    if (!text || text === this.lastClipboard || this.rfb !== rfb) return
    this.lastClipboard = text
    rfb.clipboardPasteFrom(text)
  }

  focus(): void {
    if (this.rfb && !this.ended) this.rfb.focus({ preventScroll: true })
    else if (this.ended) this.focusButton()
  }

  layout(visible: boolean): void {
    // noVNC watches its own element and rescales by itself. A tab that is being recorded and is hidden has a pane of no size: the server must not be
    // asked to shrink the remote screen to that, so the recording would not follow the shrinking (the old behaviour is kept for a tab that is not recorded).
    if (this.filming && this.rfb) this.rfb.resizeSession = visible
  }

  /** True while a video of this tab is being made. */
  private filming = false

  /** noVNC draws into a canvas of the remote screen's size, hidden or not: that canvas is what is filmed. */
  async capture(): Promise<FrameSource | string> {
    if (!this.rfb || this.ended || this.phase !== 'live') return 'Connect first: there is no picture to record.'
    this.filming = true
    return canvasSource('vnc', () => this.screen.querySelector('canvas'), () => {
      this.filming = false
      if (this.rfb) this.rfb.resizeSession = true
    })
  }

  menu(): MenuItem[] {
    const live = !!this.rfb && !this.ended
    return [
      { label: 'Send Ctrl+Alt+Del', disabled: !live, action: () => this.rfb?.sendCtrlAltDel() },
      {
        label: 'View only (no keyboard or mouse)',
        disabled: !live,
        checked: !!this.rfb?.viewOnly,
        action: () => {
          if (this.rfb) this.rfb.viewOnly = !this.rfb.viewOnly
        }
      }
    ]
  }

  dispose(): void {
    window.removeEventListener('focus', this.onWindowFocus)
    this.drop()
  }
}

// ---------------------------------------------------------------- RDP

const rdpViews = new Set<RdpView>()
let watching = false

/**
 * A native window always paints over the page, so it would cover menus, dialogs and the
 * toast. Whenever one of those appears or goes, every RDP view re-checks whether to hide.
 */
function watchOverlays(): void {
  if (watching) return
  watching = true
  const sync = (): void => rdpViews.forEach((v) => v.sync())
  new MutationObserver(sync).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['open', 'class', 'hidden']
  })
  window.addEventListener('resize', sync)
}

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

export class RdpView extends BaseView implements DesktopView {
  private live = false
  private visible = false
  private sent = ''
  /** A tab move is under way: the native window must not be placed (it is hidden, then re-owned). */
  private suspended = false
  private readonly observer = new ResizeObserver(() => this.sync())

  constructor(api: Api, id: string, host: HostInfo, hooks: DesktopHooks) {
    super(api, id, host, hooks)
    this.observer.observe(this.screen)
    rdpViews.add(this)
    watchOverlays()
  }

  /** The pane's rectangle in physical pixels, or null when it has no size. */
  private rect(): Rect | null {
    const r = this.screen.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) return null
    const k = window.devicePixelRatio || 1
    const x = Math.round(r.left * k)
    const y = Math.round(r.top * k)
    return { x, y, width: Math.round(r.right * k) - x, height: Math.round(r.bottom * k) - y }
  }

  /** True while something in the page must be seen where the native window would be. */
  private covered(): boolean {
    if (document.querySelector('dialog[open]')) return true
    // While a splitter is dragged the native window steps aside: over it the page would get no pointer events. It comes back at the new place when the drag ends.
    if (document.body.classList.contains('dragging')) return true
    const mine = this.screen.getBoundingClientRect()
    // A floating host list or file panel lies over the page: the native window would hide it, so the window steps aside while they overlap
    // (a panel that is not shown has no boxes at all, and one that is moved or resized makes main.ts lay the views out again).
    for (const el of document.querySelectorAll<HTMLElement>('.menu, .palette-box, #toast.show, .record-saved, body.hosts-float #sidebar, .files.floating')) {
      if (el.getClientRects().length > 0 && overlaps(mine, el.getBoundingClientRect())) return true
    }
    return false
  }

  connect(): void {
    this.live = true
    this.sent = ''
    this.hooks.state('connecting')
    this.message(`Connecting to ${address(this.host)}…`)
    const rect = this.rect() ?? { x: 0, y: 0, width: 1280, height: 800 }
    void this.api.rdpConnect(this.id, this.host.id, rect, Math.round((window.devicePixelRatio || 1) * 100))
    this.sync()
  }

  adopt(state: SessionState): void {
    this.sent = ''
    if (state === 'closed') {
      this.live = false
      this.hooks.state('closed')
      this.message('Disconnected.', true)
      return
    }
    // The session is running in a native window: no connect, only a place for that window (layout() sends it).
    this.live = true
    this.hooks.state(state)
    if (state === 'connecting') this.message(`Connecting to ${address(this.host)}…`)
    this.sync()
  }

  suspend(): void {
    this.suspended = true
  }

  resume(): void {
    this.suspended = false
    this.sent = ''
    this.sync()
  }

  status(state: SessionState, message: string): void {
    if (state === 'connected') this.hooks.state('connected')
    else if (state === 'closed') {
      this.live = false
      this.hooks.state('closed')
      this.message(message || 'Disconnected.', true)
      if (this.hooks.isActive()) this.focusButton()
    }
  }

  /** Puts the native window over the pane, or hides it when the pane cannot show it. */
  sync(): void {
    if (!this.live || this.suspended) return
    const rect = this.visible && !this.covered() ? this.rect() : null
    const key = JSON.stringify(rect)
    if (key === this.sent) return
    this.sent = key
    this.api.rdpBounds(this.id, rect)
  }

  layout(visible: boolean): void {
    this.visible = visible
    this.sync()
  }

  focus(): void {
    if (this.live) this.api.rdpFocus(this.id)
    else if (this.ended) this.focusButton()
  }

  /** Windows captures the helper's window, even when it is covered by other windows (it is moved off the screen while the tab is hidden). */
  async capture(fps: number): Promise<FrameSource | string> {
    if (!this.live || this.ended) return 'Connect first: there is no picture to record.'
    try {
      return await rdpSource(this.api, this.id, fps)
    } catch (err) {
      return err instanceof Error ? err.message : 'The Remote Desktop window could not be captured.'
    }
  }

  menu(): MenuItem[] {
    return []
  }

  dispose(): void {
    this.live = false
    this.observer.disconnect()
    rdpViews.delete(this)
  }
}
