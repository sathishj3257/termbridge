import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { XStatus } from '../shared/types'
import { logEvent } from './events'
import type { Store } from './store'

const X_BASE_PORT = 6000

/** One record of an Xauthority file: family, address, display number, auth name, auth data. */
function xauthEntry(family: number, address: string, display: string, cookie: Buffer): Buffer {
  const field = (b: Buffer): Buffer => {
    const len = Buffer.alloc(2)
    len.writeUInt16BE(b.length)
    return Buffer.concat([len, b])
  }
  const fam = Buffer.alloc(2)
  fam.writeUInt16BE(family)
  return Buffer.concat([
    fam,
    field(Buffer.from(address)),
    field(Buffer.from(display)),
    field(Buffer.from('MIT-MAGIC-COOKIE-1')),
    field(cookie)
  ])
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.listen(port, () => srv.close(() => resolve(true)))
  })
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1')
    s.once('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.once('error', () => resolve(false))
  })
}

/**
 * Runs VcXsrv as a child process in multi-window mode, so every remote X11 window
 * becomes a normal Windows window. Access is restricted to a random cookie that only
 * our SSH sessions hand to the remote side.
 */
export class XServer {
  /** The X11 auth cookie that forwarded sessions must present. */
  readonly cookie = crypto.randomBytes(16)
  private child?: ChildProcess
  private starting?: Promise<number | null>
  private status: XStatus = { state: 'stopped' }

  constructor(
    private readonly store: Store,
    private readonly onChange: (status: XStatus) => void
  ) {}

  getStatus(): XStatus {
    if (this.status.state === 'stopped' && !this.findBinary()) {
      // Naming the folder makes a removed or quarantined vcxsrv.exe easy to spot.
      const bundled = path.join(process.resourcesPath ?? '', 'vcxsrv')
      return { state: 'missing', message: `VcXsrv was not found (looked in ${bundled} and Program Files\\VcXsrv)` }
    }
    return this.status
  }

  private setStatus(status: XStatus): void {
    this.status = status
    const shown = this.getStatus()
    logEvent(status.state === 'error' || status.state === 'missing' ? 'warn' : 'info', 'x11', `X server ${status.state}${status.display !== undefined ? ` (display :${status.display})` : ''}`)
    this.onChange(shown)
  }

  findBinary(): string | undefined {
    const candidates = [
      this.store.xserverPath,
      path.join(process.resourcesPath ?? '', 'vcxsrv', 'vcxsrv.exe'),
      path.join(app.getAppPath(), 'vendor', 'vcxsrv', 'vcxsrv.exe'),
      path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'VcXsrv', 'vcxsrv.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'VcXsrv', 'vcxsrv.exe')
    ]
    return candidates.find((p) => !!p && fs.existsSync(p))
  }

  /** Starts the X server if needed. Resolves to its display number, or null when unavailable. */
  ensure(): Promise<number | null> {
    if (this.status.state === 'running' && this.status.display !== undefined) {
      return Promise.resolve(this.status.display)
    }
    this.starting ??= this.start().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async start(): Promise<number | null> {
    const bin = this.findBinary()
    if (!bin) {
      this.setStatus({ state: 'missing', message: 'VcXsrv was not found' })
      return null
    }
    let display = -1
    for (let n = 0; n < 32; n++) {
      if (await portFree(X_BASE_PORT + n)) {
        display = n
        break
      }
    }
    if (display < 0) {
      this.setStatus({ state: 'error', path: bin, message: 'No free X display number' })
      return null
    }
    this.setStatus({ state: 'starting', display, path: bin })

    const authFile = path.join(app.getPath('userData'), `xauth-${display}`)
    fs.writeFileSync(
      authFile,
      Buffer.concat([
        xauthEntry(0xffff, '', '', this.cookie), // FamilyWild: any host, any display
        xauthEntry(256, 'localhost', String(display), this.cookie) // FamilyLocal
      ])
    )

    const child = spawn(
      bin,
      [`:${display}`, '-multiwindow', '-clipboard', '-wgl', '-notrayicon', '-auth', authFile],
      { stdio: 'ignore', cwd: path.dirname(bin) }
    )
    this.child = child
    let exited: string | undefined
    child.once('error', (err) => {
      exited = err.message
    })
    child.once('exit', (code) => {
      exited ??= `VcXsrv exited (code ${code})`
      if (this.child === child) {
        this.child = undefined
        this.setStatus({ state: 'stopped', path: bin, message: exited })
      }
    })

    const deadline = Date.now() + 15000
    while (Date.now() < deadline && !exited) {
      if (await canConnect(X_BASE_PORT + display)) {
        this.setStatus({ state: 'running', display, path: bin })
        return display
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    const message = exited ?? 'VcXsrv did not start listening in time'
    this.stop()
    this.setStatus({ state: 'error', path: bin, message })
    return null
  }

  stop(): void {
    const child = this.child
    this.child = undefined
    child?.kill()
    if (this.status.state === 'running' || this.status.state === 'starting') {
      this.status = { state: 'stopped', path: this.status.path }
    }
  }
}

export function xPort(display: number): number {
  return X_BASE_PORT + display
}
