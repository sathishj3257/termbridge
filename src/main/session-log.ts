// Saves what a terminal session showed to a plain text file.
//
// The text is the server's output only (never what the user typed; a server that echoes
// keystrokes echoes them here too). Terminal escape sequences are removed, line endings
// become "\n", and no screen is emulated: a program that redraws the screen in place
// (top, vim) leaves a messy log, which is the price of keeping this simple.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { errorCode } from '../shared/event-words'
import { localStamp, logEvent } from './events'

/** Where logs go when the setting is empty. */
export function defaultLogFolder(): string {
  return path.join(app.getPath('documents'), 'TermBridge logs')
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** "<host>-<YYYY-MM-DD_HH-mm-ss>.log", with the host name made safe to use as a file name. */
export function defaultLogName(hostName: string, d = new Date()): string {
  const safe =
    hostName
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '')
      .slice(0, 60) || 'session'
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
  return `${safe}-${stamp}.log`
}

/** `file`, or the same name with -2, -3... added when it exists already (two tabs can start in the same second). */
export function freeFileName(file: string): string {
  if (!fs.existsSync(file)) return file
  const { dir, name, ext } = path.parse(file)
  for (let n = 2; ; n++) {
    const next = path.join(dir, `${name}-${n}${ext}`)
    if (!fs.existsSync(next)) return next
  }
}

type Mode = 'text' | 'esc' | 'csi' | 'string' | 'stringEsc' | 'charset'

// Logs that are still being written, so quitting can wait for them.
const live = new Set<SessionLog>()

/** Resolves when every log has been flushed and closed (closing them first). */
export function flushLogs(reason: string): Promise<void> {
  return Promise.all([...live].map((l) => l.close(reason))).then(() => undefined)
}

export function hasLiveLogs(): boolean {
  return live.size > 0
}

export class SessionLog {
  private readonly stream: fs.WriteStream
  private readonly decoder = new StringDecoder('utf8')
  private mode: Mode = 'text'
  /** The unfinished last line: it can still grow with the next chunk. */
  private line = ''
  private lineAt: Date | undefined
  private closing: Promise<void> | undefined
  private broken = false

  private constructor(
    readonly file: string,
    fd: number,
    private readonly timestamps: boolean,
    /** What the event log calls this session ("Session 3", "a local terminal"): it gets no file name or error text. */
    private readonly quiet: string | undefined
  ) {
    this.stream = fs.createWriteStream(file, { fd, flags: 'a' })
    // A full disk or a vanished folder must not take the session down: stop writing and say so.
    this.stream.on('error', (err) => {
      this.broken = true
      logEvent('warn', 'log', `Writing ${quiet ?? 'a session'} log failed (${errorCode(err)})`)
    })
    live.add(this)
  }

  /** Opens `file` for appending and writes the first line. Throws when the file cannot be written. */
  static open(file: string, header: string, timestamps: boolean, quiet?: string): SessionLog {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // Opened here, not by the stream, so a folder that is not writable fails right now.
    const fd = fs.openSync(file, 'a')
    const log = new SessionLog(file, fd, timestamps, quiet)
    log.stream.write(header + '\n')
    return log
  }

  write(data: Buffer | string): void {
    if (this.closing || this.broken) return
    const out = this.convert(typeof data === 'string' ? data : this.decoder.write(data))
    if (out) this.stream.write(out)
  }

  /** Writes the last partial line and the closing line, then closes the file. Safe to call again. */
  close(reason = ''): Promise<void> {
    if (this.closing) return this.closing
    let tail = this.convert(this.decoder.end())
    if (this.line) tail += this.endLine()
    this.mode = 'text'
    tail += `# log stopped ${localStamp()}${reason ? ` (${reason})` : ''}\n`
    this.closing = new Promise<void>((resolve) => {
      const done = (): void => {
        live.delete(this)
        resolve()
      }
      if (this.stream.destroyed) return done()
      this.stream.once('close', done)
      this.stream.end(this.broken ? undefined : tail)
    })
    logEvent('info', 'log', `Stopped logging ${this.quiet ?? 'a session'}`)
    return this.closing
  }

  private endLine(): string {
    const text = this.line
    const at = this.lineAt ?? new Date()
    this.line = ''
    this.lineAt = undefined
    return (this.timestamps ? `[${localStamp(at)}] ` : '') + text + '\n'
  }

  private convert(text: string): string {
    let out = ''
    for (const ch of text) {
      switch (this.mode) {
        case 'text':
          if (ch === '\x1b') this.mode = 'esc'
          else if (ch === '\n') out += this.endLine()
          else if (ch === '\b') this.line = this.line.slice(0, -1)
          else if (ch === '\t' || (ch >= ' ' && ch < '\x7f') || ch > '\x9f') {
            if (!this.line) this.lineAt = new Date()
            this.line += ch
          }
          // Everything else is dropped: a lone \r, BEL and the other control characters.
          break
        case 'esc':
          if (ch === '[') this.mode = 'csi'
          // Operating system commands (ESC ]) and device control, privacy and application strings end at BEL or ESC \.
          else if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') this.mode = 'string'
          // Charset designators such as ESC ( B take one more character.
          else if (' #%()*+-./'.includes(ch)) this.mode = 'charset'
          // Any other two-character sequence (ESC 7, ESC =, ESC c, ESC M).
          else if (ch !== '\x1b') this.mode = 'text'
          break
        case 'csi':
          // Parameters and intermediates come first; the final byte is @ to ~.
          if (ch >= '@' && ch <= '~') this.mode = 'text'
          else if (ch === '\x1b') this.mode = 'esc'
          break
        case 'string':
          if (ch === '\x07') this.mode = 'text'
          else if (ch === '\x1b') this.mode = 'stringEsc'
          break
        case 'stringEsc':
          this.mode = ch === '\\' ? 'text' : 'string'
          break
        case 'charset':
          this.mode = 'text'
          break
      }
    }
    return out
  }
}
