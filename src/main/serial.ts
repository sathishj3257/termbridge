import { spawn, type ChildProcess } from 'node:child_process'
import type { HelperFault } from '../shared/helper'
import { earlyExitFault, locateHelper, spawnFault, startHelper } from './helper'
import { mergePorts, normalizePort, type SerialErrorKind, type SerialPortInfo, type SerialSettings } from '../shared/serial'

// COM port tabs talk to the port through serialhost.exe (native/serialhost/serialhost.cs, built by scripts/build-serialhost.cjs): no native
// Node module is needed. One copy runs per tab. Both directions use binary frames: [type: 1 byte][length: 4 bytes LE][payload]
// (the frame types are listed at the top of serialhost.cs).

function frame(type: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5)
  head.write(type, 0, 1, 'latin1')
  head.writeInt32LE(payload.length, 1)
  return Buffer.concat([head, payload])
}

/** Splits the helper's output into frames. */
class FrameReader {
  private pending: Buffer = Buffer.alloc(0)

  /** Returns the frames now complete, or null when the stream is unreadable. */
  push(chunk: Buffer): { type: string; payload: Buffer }[] | null {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
    const out: { type: string; payload: Buffer }[] = []
    for (;;) {
      if (this.pending.length < 5) return out
      const len = this.pending.readInt32LE(1)
      if (len < 0 || len > 1 << 26) return null
      if (this.pending.length < 5 + len) return out
      out.push({ type: String.fromCharCode(this.pending[0]!), payload: Buffer.from(this.pending.subarray(5, 5 + len)) })
      this.pending = this.pending.subarray(5 + len)
    }
  }
}

export interface SerialEvents {
  /** The port is open; `applied` is what the driver really set (for the event log: speed and format). */
  opened(applied: SerialSettings): void
  data(chunk: Buffer): void
  /** A break / DTR / RTS request was carried out: "break=1", "dtr=0", "rts=locked"... */
  line(text: string): void
  /** The port could not be opened (kind) or stopped working. Called once, instead of `closed`. `fault` says what is wrong with the helper itself, when it is that. */
  error(kind: SerialErrorKind, detail: string, fault?: HelperFault): void
  /** The port was closed by the device going away (`removed`) or ended. Called once, after all data. */
  closed(removed: boolean): void
}

/** Test hook (TERMBRIDGE_TEST_SERIAL=loopback): the serial helpers started (so a test can check that closing a tab ends them), what each reported, and a way to unplug it. */
export interface SerialRecord {
  helper: number
  /** "opened 115200 8N1", "line break=1": what the helper answered. */
  lines: string[]
  unplug(): void
}

export class SerialLink {
  private readonly child: ChildProcess
  private readonly reader = new FrameReader()
  private finished = false
  /** Whether the helper has said anything yet: one that ends before that never started properly. */
  private heard = false
  readonly pid: number
  private readonly record?: SerialRecord

  constructor(
    exe: string,
    settings: SerialSettings,
    private readonly events: SerialEvents
  ) {
    this.child = startHelper(exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: process.env })
    this.pid = this.child.pid ?? 0
    if (process.env['TERMBRIDGE_TEST_SERIAL'] === 'loopback') {
      const g = globalThis as unknown as { __termbridgeSerials?: SerialRecord[] }
      this.record = { helper: this.pid, lines: [], unplug: () => this.unplug() }
      ;(g.__termbridgeSerials ??= []).push(this.record)
    }
    this.child.stdout!.on('data', (chunk: Buffer) => this.read(chunk))
    this.child.on('error', (err) => this.fail('other', `The serial component could not be started: ${err.message}`, spawnFault(exe, err)))
    // 'close' comes after the output pipe has been read to its end, so a last frame is never missed.
    this.child.on('close', (code) =>
      this.fail('other', 'The serial component stopped unexpectedly.', this.heard ? undefined : earlyExitFault(exe, code))
    )
    this.child.stdin!.on('error', () => undefined)
    const text = [settings.port, String(settings.baud), String(settings.dataBits), settings.parity, String(settings.stopBits), settings.flow].join('\0')
    this.send(frame('S', Buffer.from(text, 'utf8')))
  }

  private send(buf: Buffer): void {
    if (this.child.stdin?.writable) this.child.stdin.write(buf)
  }

  private fail(kind: SerialErrorKind, detail: string, fault?: HelperFault): void {
    if (this.finished) return
    this.finished = true
    this.events.error(kind, detail, fault)
  }

  private read(chunk: Buffer): void {
    if (chunk.length) this.heard = true
    const frames = this.reader.push(chunk)
    if (!frames) return this.fail('other', 'The serial component sent something unreadable.')
    for (const f of frames) {
      if (this.finished) return
      if (f.type === 'O') this.events.data(f.payload)
      else if (f.type === 'A') {
        const p = f.payload.toString('utf8').split('\0')
        const port = normalizePort(p[0])
        const parity = p[3] as SerialSettings['parity']
        const stop = Number(p[4]) as SerialSettings['stopBits']
        if (port) this.record?.lines.push(`opened ${p[1]} ${p[2]}${(p[3] ?? '')[0]?.toUpperCase()}${p[4]} ${p[5]}`)
        if (port) this.events.opened({ port, baud: Number(p[1]), dataBits: Number(p[2]) as SerialSettings['dataBits'], parity, stopBits: stop, flow: p[5] as SerialSettings['flow'] })
      } else if (f.type === 'M') {
        this.record?.lines.push(`line ${f.payload.toString('utf8')}`)
        this.events.line(f.payload.toString('utf8'))
      }
      else if (f.type === 'X') {
        this.finished = true
        this.events.closed(f.payload.toString('utf8') === 'removed')
      } else if (f.type === 'E') {
        const [kind, ...rest] = f.payload.toString('utf8').split('\0')
        this.fail(kind === 'busy' || kind === 'missing' || kind === 'settings' ? kind : 'other', rest.join(' '))
      }
    }
  }

  write(data: Buffer): void {
    if (this.finished || !data.length) return
    this.record?.lines.push(`data ${data.toString('hex')}`)
    this.send(frame('D', data))
  }

  /** Break on or off. */
  setBreak(on: boolean): void {
    if (!this.finished) this.send(frame('B', Buffer.from([on ? 1 : 0])))
  }

  setDtr(on: boolean): void {
    if (!this.finished) this.send(frame('T', Buffer.from([on ? 1 : 0])))
  }

  setRts(on: boolean): void {
    if (!this.finished) this.send(frame('R', Buffer.from([on ? 1 : 0])))
  }

  /** Test mode only (the helper ignores it otherwise): makes the fake port report "device removed". */
  unplug(): void {
    this.send(frame('U'))
  }

  /** Closes the port without reporting it (the caller knows). */
  kill(): void {
    this.finished = true
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.send(frame('K'))
    this.child.stdin?.end()
    const timer = setTimeout(() => this.child.kill(), 3000)
    this.child.once('exit', () => clearTimeout(timer))
  }
}

/**
 * The COM ports of this PC. The helper answers twice: the names at once, then the Windows names (WMI, can be slow). This resolves with the
 * second answer, or with the first when the second does not come within `waitMs` (the host editor must not wait for a slow WMI).
 */
export function listSerialPorts(waitMs = 2500): Promise<SerialPortInfo[]> {
  const found = locateHelper('serialhost')
  if (!found.ok) return Promise.resolve([])
  const exe = found.exe
  return new Promise((resolve) => {
    const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: process.env })
    const reader = new FrameReader()
    let first: SerialPortInfo[] | undefined
    let done = false
    let timer: NodeJS.Timeout | undefined
    // The helper never answered at all: give up.
    const hard = setTimeout(() => finish(first ?? []), 8000)
    const finish = (list: SerialPortInfo[]): void => {
      if (done) return
      done = true
      clearTimeout(hard)
      if (timer) clearTimeout(timer)
      resolve(list)
      child.stdin?.end()
      setTimeout(() => child.kill(), 1000).unref()
    }
    const parse = (text: string): SerialPortInfo[] => {
      const names: string[] = []
      const friendly: SerialPortInfo[] = []
      for (const line of text.split('\n')) {
        const [name = '', label = ''] = line.split('\t')
        const c = normalizePort(name)
        if (!c) continue
        names.push(c)
        friendly.push({ name: c, label: label.trim() })
      }
      return mergePorts(names, friendly)
    }
    child.stdout!.on('data', (chunk: Buffer) => {
      for (const f of reader.push(chunk) ?? []) {
        if (f.type !== 'L') continue
        const list = parse(f.payload.toString('utf8'))
        if (!first) {
          first = list
          timer = setTimeout(() => finish(first ?? []), waitMs)
        } else finish(list)
      }
    })
    child.on('error', () => finish([]))
    child.on('close', () => finish(first ?? []))
    child.stdin!.on('error', () => undefined)
    child.stdin!.write(frame('L'))
  })
}
