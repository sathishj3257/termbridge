import type { ChildProcess } from 'node:child_process'
import type { HelperFault } from '../shared/helper'
import { earlyExitFault, spawnFault, startHelper } from './helper'

// Local terminal tabs run their shell inside a Windows pseudo-console (ConPTY), driven by ptyhost.exe
// (native/ptyhost/ptyhost.cs, built by scripts/build-ptyhost.cjs): no native Node module is needed.
// One copy of the helper runs per tab. Both directions use binary frames: [type: 1 byte][length: 4 bytes LE][payload]
// (the frame types are listed at the top of ptyhost.cs). Where the helper is (and what is wrong when it is not) is in helper.ts.

export interface PtyStart {
  /** The whole command line (the program quoted first). */
  commandLine: string
  /** Where the program starts; empty means where ptyhost.exe runs. */
  cwd: string
  cols: number
  rows: number
  env: NodeJS.ProcessEnv
}

export interface PtyEvents {
  /** Terminal output (UTF-8 with escape sequences), in order. */
  data(chunk: Buffer): void
  /** The program ended with this exit code; called once, after all its output. */
  exit(code: number): void
  /** The program could not be started, or the helper died. Called once, instead of `exit`. `fault` says what is wrong with the helper itself, when it is that. */
  error(message: string, fault?: HelperFault): void
}

/** Test hook (TERMBRIDGE_TEST_PTY=record): the process ids of every pty started, so a test can check that closing a tab ends them. */
export interface PtyRecord {
  helper: number
  shell: number
}

function frame(type: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5)
  head.write(type, 0, 1, 'latin1')
  head.writeInt32LE(payload.length, 1)
  return Buffer.concat([head, payload])
}

export class LocalPty {
  private readonly child: ChildProcess
  private pending: Buffer = Buffer.alloc(0)
  private finished = false
  /** The process id of the shell itself (known once it has started). */
  shellPid = 0
  private readonly record?: PtyRecord
  /** Whether the helper has said anything yet: one that ends before that never started properly. */
  private heard = false

  private readonly events: PtyEvents

  constructor(exe: string, start: PtyStart, events: PtyEvents) {
    this.events = events
    this.child = startHelper(exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: start.env })
    if (process.env['TERMBRIDGE_TEST_PTY'] === 'record') {
      const g = globalThis as unknown as { __termbridgePtys?: PtyRecord[] }
      this.record = { helper: this.child.pid ?? 0, shell: 0 }
      ;(g.__termbridgePtys ??= []).push(this.record)
    }
    this.child.stdout!.on('data', (chunk: Buffer) => this.read(chunk))
    this.child.on('error', (err) => this.fail(`The terminal component could not be started: ${err.message}`, spawnFault(exe, err)))
    // 'close' comes after the output pipe has been read to its end, so an exit code sent last is never missed.
    this.child.on('close', (code) =>
      this.fail('The terminal component stopped unexpectedly.', this.heard ? undefined : earlyExitFault(exe, code))
    )
    // A write after the helper has gone must not take the app down with it.
    this.child.stdin!.on('error', () => undefined)
    const text = [String(start.cols), String(start.rows), start.cwd, start.commandLine].join('\0')
    this.send(frame('S', Buffer.from(text, 'utf8')))
  }

  private send(buf: Buffer): void {
    if (this.child.stdin?.writable) this.child.stdin.write(buf)
  }

  private fail(message: string, fault?: HelperFault): void {
    if (this.finished) return
    this.finished = true
    this.events.error(message, fault)
  }

  private read(chunk: Buffer): void {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
    if (chunk.length) this.heard = true
    for (;;) {
      if (this.pending.length < 5) return
      const type = String.fromCharCode(this.pending[0]!)
      const len = this.pending.readInt32LE(1)
      if (len < 0 || len > 1 << 26) {
        this.pending = Buffer.alloc(0)
        return this.fail('The terminal component sent something unreadable.')
      }
      if (this.pending.length < 5 + len) return
      const payload = this.pending.subarray(5, 5 + len)
      this.pending = this.pending.subarray(5 + len)
      if (this.finished) continue
      if (type === 'O') this.events.data(Buffer.from(payload))
      else if (type === 'P' && len >= 4) {
        this.shellPid = payload.readInt32LE(0)
        if (this.record) this.record.shell = this.shellPid
      } else if (type === 'X' && len >= 4) {
        this.finished = true
        this.events.exit(payload.readInt32LE(0))
      } else if (type === 'E') this.fail(payload.toString('utf8') || 'The program could not be started.')
    }
  }

  /** What the user typed (UTF-8). */
  write(data: string | Buffer): void {
    if (this.finished) return
    this.send(frame('D', typeof data === 'string' ? Buffer.from(data, 'utf8') : data))
  }

  resize(cols: number, rows: number): void {
    if (this.finished) return
    const p = Buffer.alloc(4)
    p.writeUInt16LE(Math.max(1, Math.min(32000, Math.round(cols))), 0)
    p.writeUInt16LE(Math.max(1, Math.min(32000, Math.round(rows))), 2)
    this.send(frame('R', p))
  }

  /** Ends the program and everything it started, without reporting it (the caller knows). */
  kill(): void {
    this.finished = true
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.send(frame('K'))
    // Closing stdin makes the helper end the whole tree and exit by itself; the timer is for a helper that does not.
    this.child.stdin?.end()
    const timer = setTimeout(() => this.child.kill(), 3000)
    this.child.once('exit', () => clearTimeout(timer))
  }
}
