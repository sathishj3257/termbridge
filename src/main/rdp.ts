import type { ChildProcess } from 'node:child_process'
import readline from 'node:readline'
import type { HelperFault } from '../shared/helper'
import type { Rect } from '../shared/types'
import { logEvent } from './events'
import { earlyExitFault, spawnFault, startHelper } from './helper'

// RDP sessions are drawn by rdphost.exe (native/rdphost/rdphost.cs): a small program that
// hosts Windows' own Remote Desktop control in a borderless window owned by the TermBridge
// window and kept over the tab's pane.
// One copy runs per RDP tab. Commands go to its stdin and events come back on its stdout,
// one JSON object per line.

export interface RdpTarget {
  server: string
  port: number
  /** Shown while connecting. */
  label: string
  username: string
  domain: string
  password: string
  rect: Rect
  /** Display scale in percent (100 = 96 dpi), passed on to the remote desktop. */
  scale: number
}

export interface RdpEvents {
  connected(): void
  /** The session ended, or never started. Called once. `fault` says what is wrong with the helper itself, when it is that. */
  closed(message: string, fault?: HelperFault): void
  /** The user clicked inside the session's window. */
  focus(): void
}

export class RdpHost {
  private readonly child: ChildProcess
  private closed = false
  private ready = false
  /** Where the window belongs right now; null while it must stay hidden. */
  private rect: Rect | null
  /** A tab move is under way: no placing until the window has its new owner. */
  private frozen = false
  /** The new owner's handle, when it changed before the helper was ready. */
  private owner: string | null = null
  /** The session window's handle (decimal text), once the helper has made it: what a video recording captures. Only our own helper's window. */
  hwnd: string | null = null
  private recording = false

  /** `parent` is the TermBridge window's native handle, as Electron reports it. */
  constructor(exe: string, parent: Buffer, target: RdpTarget, events: RdpEvents) {
    const handle = parent.length >= 8 ? parent.readBigUInt64LE(0) : BigInt(parent.readUInt32LE(0))
    this.rect = target.rect
    this.child = startHelper(exe, [handle.toString()], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })

    const close = (message: string, fault?: HelperFault): void => {
      if (this.closed) return
      this.closed = true
      events.closed(message, fault)
    }
    let lastError = ''
    let heard = false
    readline.createInterface({ input: this.child.stdout! }).on('line', (line) => {
      heard = true
      let msg: { event?: string; message?: string }
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (this.closed) return
      if (msg.event === 'window') this.hwnd = /^\d{1,20}$/.test(msg.message ?? '') ? (msg.message ?? null) : null
      else if (msg.event === 'ready') {
        // The pane may have moved, or been hidden, while the helper was starting.
        const { rect, ...rest } = target
        this.ready = true
        logEvent('info', 'rdp', 'Helper is ready; connecting')
        if (this.owner) this.send({ cmd: 'owner', hwnd: this.owner })
        if (this.recording) this.send({ cmd: 'record', on: true })
        this.send({ cmd: 'connect', ...rest, ...(this.rect ?? rect) })
        if (!this.rect || this.frozen) this.send({ cmd: 'hide' })
      } else if (msg.event === 'owner') logEvent('info', 'rdp', `Helper window is now owned by window ${msg.message}`)
      else if (msg.event === 'connected') events.connected()
      else if (msg.event === 'focus') events.focus()
      else if (msg.event === 'error') lastError = msg.message ?? ''
      else if (msg.event === 'disconnected') close(msg.message ?? 'Disconnected.')
    })
    this.child.on('error', (err) => {
      // Not logged here: the error's message names the helper's path (in the user's profile); the session logs the fault in fixed words.
      close(`The RDP component could not be started: ${err.message}`, spawnFault(exe, err))
    })
    this.child.on('exit', (code) => {
      logEvent(code === 0 ? 'info' : 'warn', 'rdp', `The helper exited (code ${code ?? 'none'})${lastError ? ', after reporting an error' : ''}`)
      // A helper that ends before it has said a word never started properly.
      close(lastError || 'The RDP component stopped unexpectedly.', heard || lastError ? undefined : earlyExitFault(exe, code))
    })
    // A write after the helper has gone must not take the app down with it.
    this.child.stdin!.on('error', () => undefined)
  }

  private send(msg: Record<string, unknown>): void {
    if (this.child.stdin?.writable) this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  /** Moves the session's window inside the TermBridge window; null hides it. While frozen (a tab move) the rectangle is only remembered. */
  bounds(rect: Rect | null): void {
    this.rect = rect
    if (this.ready && !this.frozen) this.send(rect ? { cmd: 'bounds', ...rect } : { cmd: 'hide' })
  }

  /** The tab is being moved to another window: hide the session's window and keep it hidden until it is re-owned. */
  freeze(): void {
    this.frozen = true
    if (this.ready) this.send({ cmd: 'hide' })
  }

  /** The move failed: the old window keeps the tab, so put the window back where the page last wanted it. */
  thaw(): void {
    this.frozen = false
    if (this.ready) this.send(this.rect ? { cmd: 'bounds', ...this.rect } : { cmd: 'hide' })
  }

  /**
   * The tab now belongs to another window: the session's window is re-owned by it (the helper keeps it
   * hidden), then placed where the new page asked. The connection is untouched.
   */
  setOwner(handle: Buffer): void {
    const hwnd = (handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))).toString()
    this.owner = hwnd
    this.frozen = false
    if (!this.ready) return // sent with the connect, below
    this.send({ cmd: 'owner', hwnd })
    this.send(this.rect ? { cmd: 'bounds', ...this.rect } : { cmd: 'hide' })
  }

  focus(): void {
    this.send({ cmd: 'focus' })
  }

  /** While a video of the session is recorded the helper keeps its window drawn (off the screen) instead of hiding it. */
  setRecording(on: boolean): void {
    this.recording = on
    if (this.ready) this.send({ cmd: 'record', on })
  }

  /** Ends the session without reporting it: the caller already knows. */
  kill(): void {
    this.closed = true
    // Closing stdin asks the helper to disconnect and exit by itself.
    this.child.stdin?.end()
    const timer = setTimeout(() => this.child.kill(), 3000)
    this.child.once('exit', () => clearTimeout(timer))
  }
}
