// Telnet (RFC 854 / 855 and the options of RFC 857, 858, 1091, 1073, 856): the protocol state machine and the sign-in prompt
// watcher. Pure (no sockets, no Electron), so the quick test can feed it bytes; the main process owns the socket (src/main/telnet.ts).

export const IAC = 255
export const DONT = 254
export const DO = 253
export const WONT = 252
export const WILL = 251
export const SB = 250
export const SE = 240

export const OPT_BINARY = 0
export const OPT_ECHO = 1
export const OPT_SGA = 3
export const OPT_TTYPE = 24
export const OPT_NAWS = 31

const TTYPE_IS = 0
const TTYPE_SEND = 1

/** What the Enter key sends: CR LF (the safest), a bare CR, or CR NUL (what RFC 854 writes for "no line feed"), or a bare LF (serial only). */
export type EnterKey = 'cr' | 'lf' | 'crlf' | 'crnul'

export const ENTER_KEYS: readonly EnterKey[] = ['cr', 'lf', 'crlf', 'crnul']

/** An Enter setting read from outside, limited to the ones that make sense for the protocol; anything else is dropped (undefined = the default). */
export function tidyEnter(v: unknown, allowed: readonly EnterKey[]): EnterKey | undefined {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as EnterKey) : undefined
}

/** The bytes of one Enter. */
export function enterBytes(mode: EnterKey): number[] {
  switch (mode) {
    case 'cr':
      return [0x0d]
    case 'lf':
      return [0x0a]
    case 'crnul':
      return [0x0d, 0x00]
    default:
      return [0x0d, 0x0a]
  }
}

/**
 * What goes on the wire for what the user typed: the Enter key (CR, what a terminal sends) becomes the chosen bytes, and, for Telnet,
 * every 0xFF byte is doubled (0xFF is IAC). A CR that is already followed by LF is left as typed. `enter: false` leaves CR alone (binary input).
 */
export function encodeInput(data: string | Uint8Array, mode: EnterKey, telnet: boolean, enter = true): Buffer {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const out: number[] = []
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    if (b === 0x0d && enter) {
      if (bytes[i + 1] === 0x0a) {
        out.push(0x0d, 0x0a)
        i++
      } else out.push(...enterBytes(mode))
    } else if (b === IAC && telnet) out.push(IAC, IAC)
    else out.push(b)
  }
  return Buffer.from(out)
}

/** The window-size report (RFC 1073): IAC SB NAWS w1 w2 h1 h2 IAC SE, with each byte equal to 255 doubled. */
export function nawsFrame(cols: number, rows: number): Buffer {
  const c = Math.max(1, Math.min(65535, Math.round(cols)))
  const r = Math.max(1, Math.min(65535, Math.round(rows)))
  const out: number[] = [IAC, SB, OPT_NAWS]
  for (const b of [c >> 8, c & 255, r >> 8, r & 255]) {
    out.push(b)
    if (b === IAC) out.push(IAC)
  }
  out.push(IAC, SE)
  return Buffer.from(out)
}

/** The terminal names offered, in turn, to each "SEND" of the server (RFC 1091); the last one is repeated, which ends the list. */
export const TERMINAL_TYPES = ['xterm-256color', 'xterm'] as const

type Side = 'off' | 'asked' | 'on'

export interface TelnetOptions {
  cols: number
  rows: number
}

export interface TelnetReceived {
  /** What the terminal shows (IAC sequences removed, IAC IAC turned into one 0xFF byte, the NUL after a CR dropped). */
  data: Buffer
  /** What to send back (option replies and subnegotiations). Empty when nothing. */
  reply: Buffer
}

const SUBNEG_MAX = 4096

type Mode = 'data' | 'iac' | 'verb' | 'sbOpt' | 'sb' | 'sbIac'

/**
 * One Telnet connection's options and parser. Supported: ECHO (the server echoes: accepted when it offers), SUPPRESS-GO-AHEAD (both ways),
 * BINARY (both ways), TERMINAL-TYPE and NAWS (us). Everything else is refused. A request is answered only when it changes something, so
 * two sides can never answer each other in a loop (RFC 1143 in its simple form).
 */
export class TelnetState {
  private mode: Mode = 'data'
  private verb = 0
  private sbOption = 0
  private sb: number[] = []
  private afterCr = false
  private readonly us = new Map<number, Side>()
  private readonly them = new Map<number, Side>()
  private ttypeIndex = 0
  private cols: number
  private rows: number
  /** The server said it echoes what we type (WILL ECHO accepted): nothing to do for the page, kept for the record and the tests. */
  serverEchoes = false

  constructor(opts: TelnetOptions) {
    this.cols = opts.cols
    this.rows = opts.rows
  }

  /** What to send as soon as the socket is open: the options we offer. */
  start(): Buffer {
    const out: number[] = []
    for (const o of [OPT_TTYPE, OPT_NAWS, OPT_SGA]) {
      this.us.set(o, 'asked')
      out.push(IAC, WILL, o)
    }
    this.them.set(OPT_SGA, 'asked')
    out.push(IAC, DO, OPT_SGA)
    return Buffer.from(out)
  }

  /** Whether we report our window size (the server asked, or we offered and it agreed). */
  get nawsOn(): boolean {
    return this.us.get(OPT_NAWS) === 'on'
  }

  /** The terminal was resized: the report to send (empty when the server did not agree to NAWS). */
  setSize(cols: number, rows: number): Buffer {
    this.cols = cols
    this.rows = rows
    return this.nawsOn ? nawsFrame(cols, rows) : Buffer.alloc(0)
  }

  private supportedUs(o: number): boolean {
    return o === OPT_TTYPE || o === OPT_NAWS || o === OPT_SGA || o === OPT_BINARY
  }

  private supportedThem(o: number): boolean {
    return o === OPT_ECHO || o === OPT_SGA || o === OPT_BINARY
  }

  /** A DO / DONT / WILL / WONT arrived. */
  private negotiate(verb: number, o: number, reply: number[]): void {
    if (verb === DO) {
      const state = this.us.get(o) ?? 'off'
      if (!this.supportedUs(o)) {
        if (state !== 'off') this.us.set(o, 'off')
        reply.push(IAC, WONT, o)
        return
      }
      if (state === 'off') reply.push(IAC, WILL, o)
      this.us.set(o, 'on')
      if (o === OPT_NAWS && state !== 'on') reply.push(...nawsFrame(this.cols, this.rows))
    } else if (verb === DONT) {
      const state = this.us.get(o) ?? 'off'
      if (state === 'on') reply.push(IAC, WONT, o)
      this.us.set(o, 'off')
    } else if (verb === WILL) {
      const state = this.them.get(o) ?? 'off'
      if (!this.supportedThem(o)) {
        reply.push(IAC, DONT, o)
        return
      }
      if (state === 'off') reply.push(IAC, DO, o)
      this.them.set(o, 'on')
      if (o === OPT_ECHO) this.serverEchoes = true
    } else if (verb === WONT) {
      const state = this.them.get(o) ?? 'off'
      if (state === 'on') reply.push(IAC, DONT, o)
      this.them.set(o, 'off')
      if (o === OPT_ECHO) this.serverEchoes = false
    }
  }

  private subnegotiation(o: number, body: number[], reply: number[]): void {
    if (o === OPT_TTYPE && body[0] === TTYPE_SEND && this.us.get(OPT_TTYPE) === 'on') {
      const name = TERMINAL_TYPES[Math.min(this.ttypeIndex, TERMINAL_TYPES.length - 1)]!
      this.ttypeIndex++
      reply.push(IAC, SB, OPT_TTYPE, TTYPE_IS, ...Buffer.from(name, 'ascii'), IAC, SE)
    }
  }

  /** Feed bytes from the socket, in order; chunks may end anywhere, also inside a sequence. */
  receive(chunk: Uint8Array): TelnetReceived {
    const data: number[] = []
    const reply: number[] = []
    for (const b of chunk) {
      switch (this.mode) {
        case 'data':
          if (b === IAC) this.mode = 'iac'
          else if (b === 0 && this.afterCr) this.afterCr = false
          else {
            this.afterCr = b === 0x0d
            data.push(b)
          }
          break
        case 'iac':
          if (b === IAC) {
            data.push(IAC)
            this.afterCr = false
            this.mode = 'data'
          } else if (b === DO || b === DONT || b === WILL || b === WONT) {
            this.verb = b
            this.mode = 'verb'
          } else if (b === SB) {
            this.sb = []
            this.mode = 'sbOpt'
          } else this.mode = 'data' // NOP, GA, AYT... nothing to do
          break
        case 'verb':
          this.negotiate(this.verb, b, reply)
          this.mode = 'data'
          break
        case 'sbOpt':
          this.sbOption = b
          this.mode = 'sb'
          break
        case 'sb':
          if (b === IAC) this.mode = 'sbIac'
          else if (this.sb.length < SUBNEG_MAX) this.sb.push(b)
          break
        case 'sbIac':
          if (b === SE) {
            this.subnegotiation(this.sbOption, this.sb, reply)
            this.mode = 'data'
          } else if (b === IAC) {
            if (this.sb.length < SUBNEG_MAX) this.sb.push(IAC)
            this.mode = 'sb'
          } else this.mode = 'data' // a malformed end: give up on this subnegotiation
          break
      }
    }
    return { data: Buffer.from(data), reply: Buffer.from(reply) }
  }
}

// ---------------------------------------------------------------- automatic sign-in

/** How much of the latest text is kept for finding a prompt. */
export const PROMPT_TAIL = 200
/** Auto sign-in only runs in the first 30 seconds of a connection. */
export const LOGIN_WINDOW_MS = 30_000

// Escape sequences and control characters other than the line breaks, which are not part of a prompt's words.
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/g

/** The text of the line the cursor is on, as plain lower-case text: what a prompt looks like to the watcher. */
export function lastLine(tail: string): string {
  const clean = tail.replace(ESCAPES, '').replace(CONTROLS, '')
  const parts = clean.split(/\r\n|\r|\n/)
  return (parts[parts.length - 1] ?? '').toLowerCase()
}

/** "login:", "Username:", "user name:", "Enter login name:" at the end of the line (but not "Last login:", which a server prints after signing in). */
export function isUserPrompt(line: string): boolean {
  const l = line.trim()
  if (/^last login/.test(l)) return false
  return /(?:^|[\s(\]])(?:login|user ?name|user name|login name|user)\s*:$/.test(l)
}

/** "password:", "Password for user:", "passphrase:" at the end of the line. */
export function isPasswordPrompt(line: string): boolean {
  return /(?:^|[\s(\]])pass(?:word|phrase)\b[^:]{0,60}:$/.test(line.trim())
}

export type LoginStep = { kind: 'user' | 'password'; text: string }

/**
 * Types the user name and the password into the prompts that show up in the first 30 seconds, once each. Only the last ~200 characters of
 * what the server sent are looked at. If the server never prompts, nothing is ever typed. The secrets are only held here, never logged.
 */
export class AutoLogin {
  private tail = ''
  private userDone: boolean
  private passwordDone: boolean
  private readonly started: number
  private readonly username: string | undefined
  private readonly password: string | undefined

  constructor(username: string | undefined, password: string | undefined, now: number) {
    this.username = username
    this.password = password
    this.started = now
    this.userDone = !username
    this.passwordDone = !password
  }

  /** Nothing left to type (both parts sent, or there never was anything to send). */
  get finished(): boolean {
    return this.userDone && this.passwordDone
  }

  /** Whether the password part has been sent (or there is none): the sign-in is over as far as TermBridge goes. */
  get passwordSent(): boolean {
    return this.passwordDone
  }

  /** Text from the server; returns what to type now (without the Enter), or null. */
  feed(text: string, now: number): LoginStep | null {
    if (this.finished || now - this.started > LOGIN_WINDOW_MS) return null
    this.tail = (this.tail + text).slice(-PROMPT_TAIL)
    const line = lastLine(this.tail)
    if (!this.userDone && isUserPrompt(line)) {
      this.userDone = true
      this.tail = ''
      return { kind: 'user', text: this.username! }
    }
    // A password prompt after the user name was typed (or with no user name to type).
    if (this.userDone && !this.passwordDone && isPasswordPrompt(line)) {
      this.passwordDone = true
      this.tail = ''
      return { kind: 'password', text: this.password! }
    }
    return null
  }
}
