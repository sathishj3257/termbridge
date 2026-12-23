import { Client, utils, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { decodeBytes, encodeText, type Charset } from '../shared/charset'
import { CUSTOM_SHELL, exitText } from '../shared/local-shell'
import { formatSerial, normalizePort, openErrorText, REMOVED_TEXT, serialProblem, DEFAULT_SERIAL_ENTER, type SerialControl, type SerialErrorKind } from '../shared/serial'
import { AutoLogin, encodeInput, type EnterKey } from '../shared/telnet'
import { HookMuffler, hookCommand, SHELL_QUERY, shellFromQuery } from '../shared/folder-report'
import { helperLogLine, helperMessage, type HelperFault, type HelperId } from '../shared/helper'
import type { FolderSetup, LogOptions, PromptField, Rect, Result, SessionState, VncCredentials } from '../shared/types'
import { endReason, errorCode } from '../shared/event-words'
import { localStamp, logEvent } from './events'
import { locateHelper } from './helper'
import { resolveLaunch } from './local-shells'
import { LocalPty } from './pty'
import { enableRemoteOpen, type RemoteOpen } from './remote-open'
import { isPpk3, ppk3ToOpenSsh, PpkPassphraseError } from './ppk'
import { RdpHost } from './rdp'
import { SerialLink } from './serial'
import { defaultLogFolder, defaultLogName, freeFileName, SessionLog } from './session-log'
import type { HostSecrets, Store } from './store'
import { TelnetLink } from './telnet'
import { xPort, type XServer } from './xserver'

export interface SessionDeps {
  store: Store
  xserver: XServer
  /** Sends a message to the page. The FIRST ARGUMENT IS ALWAYS THE SESSION ID: the app delivers it to the window that shows the session. */
  send(channel: string, ...args: unknown[]): void
  /** Asks the user, in the window that shows the session. */
  prompt(sessionId: string, title: string, message: string, fields: PromptField[]): Promise<string[] | null>
  /** Like `prompt`, with a tick box (`saveLabel`) under the fields; resolves with the answers and whether it was ticked. */
  promptSave(sessionId: string, title: string, message: string, fields: PromptField[], saveLabel: string): Promise<{ answers: string[]; save: boolean } | null>
  /** Saved hosts or profiles changed in the background (a password was kept): every window reloads them. */
  dataChanged(): void
  /** Asks the user about an unknown or changed host key. `known` is the fingerprint on record. */
  confirmHostKey(sessionId: string, target: string, fingerprint: string, known: string | undefined, signal?: AbortSignal): Promise<boolean>
  /** The native handle of the window that shows the session: RDP sessions are drawn in windows it owns. */
  windowHandle(sessionId: string): Buffer | undefined
  /** A custom-shell local host whose program was never approved on this PC: asks the user (program, arguments and folder are shown to them, never logged). */
  confirmCustomShell(sessionId: string, program: string, args: string, folder: string): Promise<{ run: boolean; remember: boolean }>
}

const MAX_JUMPS = 5

/** What kind of tab a session is. Local, Telnet and serial tabs are private: the event log gets fixed wording only, never the host's name, an address or a port name. */
export type SessionKind = 'ssh' | 'vnc' | 'rdp' | 'local' | 'telnet' | 'serial'

/** How a private session is called in the event log's fixed sentences (the session log's too). */
const PRIVATE_NOUN: Partial<Record<SessionKind, string>> = { local: 'a local terminal', telnet: 'a Telnet session', serial: 'a serial session' }

/** After the sign-in, how long Telnet waits before the tab counts as connected (so a "Run after login" command never lands in the password prompt). */
const TELNET_SETTLE_MS = 1500
/** When a host with a user name or password shows no login prompt, the tab counts as connected after this long. */
const TELNET_NO_PROMPT_MS = 4000

/** The saved password was refused by the server: the user can be asked for another. */
class AuthRefused extends Error {}

/** Who is signing in, for messages that reach the event log: a profile's user name is never put in one. */
function whoIs(host: HostSecrets, target: string): string {
  return host.profile ? target : `${host.username}@${target}`
}

function yellow(text: string): string {
  return `\x1b[33m${text}\x1b[0m\r\n`
}

/** How a host signs in, for the event log: the method only. */
function authLabel(host: HostSecrets): string {
  if (host.authType === 'key') return 'key file'
  return host.authType === 'agent' ? 'agent' : host.authType === 'pageant' ? 'pageant' : host.profile ? 'password (from a profile)' : 'password'
}

/** "https://host" of a URL, or a placeholder when it does not parse. Only this is ever logged of a link. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return '(unparsable address)'
  }
}

interface FolderSetupState {
  held: { data: string; binary: boolean }[]
  muffler?: HookMuffler
  timer?: NodeJS.Timeout
  done?: () => void
}

class Session {
  private readonly clients: Client[] = []
  private stream?: ClientChannel
  private target?: Client
  private sftpChannel?: Promise<SFTPWrapper>
  private remoteOpen?: RemoteOpen
  private readonly forwards = new Map<number, { server: net.Server; sockets: Set<net.Socket> }>()
  // Remote desktop tabs (VNC, RDP) use the fields below instead of a shell.
  private host?: HostSecrets
  private jump?: Promise<Client>
  private vnc?: Duplex
  /** A VNC password typed after a refusal and ticked to keep; saved when the server accepts it. */
  private pendingKeep?: string
  private rdp?: RdpHost
  /** A local terminal tab runs its shell in this pseudo-console instead of over SSH. */
  private pty?: LocalPty
  /** A Telnet tab's connection, and a COM port tab's helper. */
  private telnet?: TelnetLink
  private serial?: SerialLink
  /** What Enter sends (Telnet and COM port tabs) and whether a COM port tab shows what is typed. */
  private enter: EnterKey = 'crlf'
  private localEcho = false
  private readonly cleanups: (() => void)[] = []
  private done = false
  /** The host's name (for the session log file) and the kind of session. */
  private label = ''
  /** What the event log calls this session: a number, never the host's name, address or user. */
  private static count = 0
  private readonly number = ++Session.count
  private kind: SessionKind = 'ssh'
  /** The end of a Telnet or COM port session has already been written to the event log. */
  private endLogged = false
  /** A helper program that is missing or cannot run: where it should be (the page's "Open the folder" button opens it), and the fixed words the event log gets instead of the end text. */
  helperFolder?: string
  private logText?: string
  /** The Telnet connection (or the COM port) was up. */
  private up = false
  private connected = false
  /** For the first line of a session log. */
  private address = ''
  private log?: SessionLog
  /** What this VNC session signed in with, for a session that replaces it after a tab move. */
  kept?: VncCredentials
  /** The terminal's character set: what the server sends is decoded with it, what the user types is encoded with it. */
  charset: Charset = 'utf-8'
  /** While the folder-reporting line is being set up: the typed input waits here and follows it, and the output is held back (see setupFolderReport). */
  private setup?: FolderSetupState

  constructor(
    readonly id: string,
    private readonly deps: SessionDeps
  ) {}

  get hostLabel(): string {
    return this.label
  }

  get eventName(): string {
    return `Session ${this.number}`
  }

  private status(state: SessionState, message = ''): void {
    if (state === 'connected') {
      this.connected = true
      // A local, Telnet or COM port tab logs its own fixed words: never the host's name.
      if (!PRIVATE_NOUN[this.kind]) logEvent('info', this.kind, `${this.eventName}: connected${this.kind === 'vnc' ? ' (network only; the page signs in)' : ''}`)
    }
    this.deps.send('ssh:status', this.id, state, message)
  }

  /** Everything the server sent goes to the tab, and to the session log when one is on. */
  private emit(data: Buffer | string): void {
    if (this.done) return
    // The line that sets up folder reporting is typed: its echo is held back (not shown, not logged) until the first report arrives.
    const muffler = this.setup?.muffler
    if (muffler && typeof data !== 'string') {
      const out = muffler.feed(data)
      if (!out) return
      data = out
      this.endSetup()
    }
    // The one place bytes from the server become text when the host is not UTF-8 (the page's terminal reads UTF-8 itself).
    // Our own messages are already text and are never decoded.
    const out = typeof data === 'string' || this.charset === 'utf-8' ? data : decodeBytes(this.charset, data)
    this.log?.write(out)
    this.deps.send('ssh:data', this.id, out)
  }

  private print(text: string): void {
    this.emit(text)
  }

  /**
   * A helper program (ptyhost.exe, serialhost.exe, rdphost.exe) is missing, blocked or does not start: the tab says what to do (helperMessage, with the folder:
   * it is the user's own screen) and offers to open the folder. The event log gets fixed words only: never the folder.
   */
  private helperFailure(id: HelperId, fault: HelperFault): void {
    const line = helperLogLine(id, fault)
    logEvent('warn', this.kind, line)
    this.logText = line
    this.endLogged = true
    this.helperFolder = fault.folder
    this.deps.send('session:helper', this.id)
    this.finish(helperMessage(id, fault))
  }

  /** Ends the session and tells the UI why. Safe to call more than once. */
  finish(message: string, notify = true): void {
    if (this.done) return
    this.done = true
    if (this.up && !this.endLogged) {
      this.endLogged = true
      if (this.kind === 'telnet') logEvent('info', 'telnet', 'Telnet session ended')
      else if (this.kind === 'serial') logEvent('info', 'serial', 'Serial port closed')
    }
    if (this.label && !PRIVATE_NOUN[this.kind]) {
      logEvent(
        this.connected || !message ? 'info' : 'warn',
        this.kind,
        this.connected
          ? `${this.eventName}: session ended (${endReason(message)})`
          : `${this.eventName}: ${message ? `could not connect (${this.logText ?? endReason(message)})` : 'connection cancelled'}`
      )
    }
    if (this.log) {
      // The log says why it ended, and the tab drops its marker.
      void this.log.close(message)
      this.log = undefined
      if (notify) this.deps.send('ssh:logging', this.id, null, '')
    }
    for (const [port, { server, sockets }] of this.forwards) {
      logEvent('info', 'forward', `${this.eventName}: port ${port} forward stopped`)
      server.close()
      for (const s of sockets) s.destroy()
    }
    this.forwards.clear()
    if (this.setup) {
      if (this.setup.timer) clearTimeout(this.setup.timer)
      this.setup.done?.()
      this.setup = undefined
    }
    for (const fn of this.cleanups.splice(0)) fn()
    // The helper's session file is removed first, so remote tools stop using this session.
    const end = (): void => {
      for (const c of this.clients) c.end()
    }
    if (this.remoteOpen) void this.remoteOpen.cleanup().then(end, end)
    else end()
    if (notify) this.status('closed', message)
  }

  async start(hostId: string, cols: number, rows: number, log?: LogOptions): Promise<void> {
    this.status('connecting')
    try {
      const host = await this.deps.store.getHost(hostId)
      if (!host) throw new Error('This host is no longer saved.')
      if (host.protocol === 'local') return await this.startLocal(host, cols, rows, log)
      if (host.protocol === 'telnet') return this.startTelnet(host, cols, rows, log)
      if (host.protocol === 'serial') return this.startSerial(host, log)
      if ((host.protocol ?? 'ssh') !== 'ssh') throw new Error(`${host.name} is not an SSH host.`)
      this.label = host.name
      this.address = `${host.username ? host.username + '@' : ''}${host.host}:${host.port}`
      const client = await this.connectVia(host, 0)
      if (this.done) return
      this.target = client

      const display = host.x11 ? await this.deps.xserver.ensure() : null
      if (host.x11 && display === null) {
        const why = this.deps.xserver.getStatus().message ?? 'X server unavailable'
        this.print(yellow(`[X11 display is off: ${why}]`))
        logEvent('warn', 'x11', `${this.eventName}: X11 forwarding is off (X server unavailable)`)
      }
      if (display !== null) this.forwardX11(client, display)

      const stream = await this.openShell(client, cols, rows, display !== null)
      if (this.done) {
        stream.close()
        return
      }
      this.stream = stream
      // Before the first byte is forwarded, so the log starts with the greeting.
      if (host.logSessions && log) {
        const r = this.openLog(freeFileName(path.join(log.folder || defaultLogFolder(), defaultLogName(host.name))), log.timestamps)
        if (!r.ok) this.deps.send('ssh:logging', this.id, null, r.message)
      }
      const forward = (d: Buffer): void => this.emit(d)
      stream.on('data', forward)
      stream.stderr.on('data', forward)
      stream.on('close', () => this.finish('The remote shell exited.'))
      this.status('connected')
      void this.setUpRemoteOpen(client)
    } catch (err) {
      this.finish(err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * A local terminal: the host's shell runs on this PC inside a pseudo-console (pty.ts). The event log gets fixed words only
   * ("Local terminal started (wsl)", the exit code): never the host's name, the shell's arguments, folders, distribution names or output.
   */
  private async startLocal(host: HostSecrets, cols: number, rows: number, log?: LogOptions): Promise<void> {
    this.kind = 'local'
    this.label = host.name
    this.address = 'local terminal'
    // The shell talks UTF-8 through the pseudo-console, whatever the global character set says.
    this.charset = 'utf-8'
    let shellKind = 'custom'
    try {
      // A program that came in with a vault (or was changed behind the editor's back) runs only after the user says so.
      if (host.shell === CUSTOM_SHELL && !this.deps.store.isApproved(host.id)) {
        const answer = await this.deps.confirmCustomShell(this.id, host.shellPath ?? '', host.shellArgs ?? '', host.startDir || 'your home folder')
        logEvent('info', 'local', answer.run ? 'Custom local terminal confirmed' : 'Custom local terminal declined')
        if (!answer.run) return this.finish('Not started: you did not allow this program to run. Press Enter to be asked again.')
        if (answer.remember) this.deps.store.approveHost(host.id)
      }
      if (this.done) return
      const launch = await resolveLaunch(host)
      shellKind = launch.kind
      const found = locateHelper('ptyhost')
      if (!found.ok) return this.helperFailure('ptyhost', found.fault)
      const exe = found.exe
      if (this.done) return
      // A note (not terminal text): the pseudo-console clears the screen as it starts, which would wipe a line printed now.
      if (launch.note) this.deps.send('session:note', this.id, launch.note)
      if (host.logSessions && log) {
        const r = this.openLog(freeFileName(path.join(log.folder || defaultLogFolder(), defaultLogName(host.name))), log.timestamps)
        if (!r.ok) this.deps.send('ssh:logging', this.id, null, r.message)
      }
      const pty = new LocalPty(
        exe,
        { commandLine: launch.commandLine, cwd: launch.cwd, cols: Math.max(1, cols), rows: Math.max(1, rows), env: launch.env },
        {
          data: (chunk) => this.emit(chunk),
          exit: (code) => {
            logEvent('info', 'local', `Local terminal ended (${shellKind}, exit code ${code})`)
            this.finish(exitText(code))
          },
          error: (message, fault) => {
            if (fault) return this.helperFailure('ptyhost', fault)
            logEvent('warn', 'local', `Local terminal stopped (${shellKind})`)
            this.finish(message)
          }
        }
      )
      this.pty = pty
      this.cleanups.push(() => pty.kill())
      logEvent('info', 'local', `Local terminal started (${shellKind})`)
      this.status('connected')
    } catch (err) {
      logEvent('warn', 'local', `Local terminal could not be started (${shellKind})`)
      this.finish(err instanceof Error ? err.message : String(err))
    }
  }

  /** Opens the session log of a private tab (see PRIVATE_NOUN) when the host asks for one. */
  private openHostLog(host: HostSecrets, log?: LogOptions): void {
    if (!host.logSessions || !log) return
    const r = this.openLog(freeFileName(path.join(log.folder || defaultLogFolder(), defaultLogName(host.name))), log.timestamps)
    if (!r.ok) this.deps.send('ssh:logging', this.id, null, r.message)
  }

  /**
   * A Telnet tab: a plain TCP connection (telnet.ts). The event log gets fixed words only ("Telnet session started", "Telnet session ended",
   * "Telnet connection failed (refused)"): never the host's name, address, user name or anything typed or received. With a user name and / or
   * password saved, they are typed into the login prompts that appear in the first 30 seconds (AutoLogin), once each.
   */
  private startTelnet(host: HostSecrets, cols: number, rows: number, log?: LogOptions): void {
    this.kind = 'telnet'
    this.label = host.name
    this.address = `telnet://${host.host}:${host.port}`
    this.enter = host.enter ?? 'crlf'
    const login = host.username || host.password ? new AutoLogin(host.username || undefined, host.password || undefined, Date.now()) : undefined
    let ready = false
    const markReady = (): void => {
      if (ready || this.done) return
      ready = true
      this.status('connected')
    }
    const later = (ms: number): void => {
      const timer = setTimeout(markReady, ms)
      this.cleanups.push(() => clearTimeout(timer))
    }
    const link = new TelnetLink(host.host, host.port, { cols: Math.max(1, cols), rows: Math.max(1, rows) }, {
      connected: () => {
        if (this.done) return
        this.up = true
        logEvent('info', 'telnet', 'Telnet session started')
        this.openHostLog(host, log)
        // With a sign-in to do, the tab counts as connected once it is done (or no prompt shows): "Run after login" must not type into the prompts.
        if (login) later(TELNET_NO_PROMPT_MS)
        else markReady()
      },
      data: (chunk) => {
        this.emit(chunk)
        if (!login || this.done) return
        const step = login.feed(chunk.toString('utf8'), Date.now())
        if (!step) return
        this.telnet?.write(encodeInput(step.text + '\r', this.enter, true))
        if (login.passwordSent) later(TELNET_SETTLE_MS)
      },
      closed: (error) => {
        if (error && !this.up) logEvent('warn', 'telnet', `Telnet connection failed (${error.kind})`)
        else if (error) logEvent('warn', 'telnet', `Telnet connection lost (${error.kind})`)
        this.finish(error?.text ?? 'The host closed the connection.')
      }
    })
    this.telnet = link
    this.cleanups.push(() => link.kill())
  }

  /**
   * A COM port tab: serialhost.exe holds the port (serial.ts). The event log gets fixed words only ("Serial port opened (115200 8N1)",
   * "Serial port closed (device removed)", "Serial port could not be opened (busy)"): never the port's name or anything sent or received.
   */
  private startSerial(host: HostSecrets, log?: LogOptions): void {
    this.kind = 'serial'
    this.label = host.name
    const settings = host.serial
    try {
      if (!settings || !normalizePort(settings.port)) throw new Error('Choose a COM port in the host editor.')
      const problem = serialProblem(settings)
      if (problem) throw new Error(problem)
      const found = locateHelper('serialhost')
      if (!found.ok) return this.helperFailure('serialhost', found.fault)
      const exe = found.exe
      this.address = `${settings.port} ${formatSerial(settings)}`
      this.enter = host.enter ?? DEFAULT_SERIAL_ENTER
      this.localEcho = !!host.localEcho
      const port = settings.port
      let opened = false
      const link = new SerialLink(exe, settings, {
        opened: (applied) => {
          if (this.done) return
          opened = true
          this.up = true
          logEvent('info', 'serial', `Serial port opened (${formatSerial(applied)})`)
          this.openHostLog(host, log)
          this.status('connected')
        },
        data: (chunk) => this.emit(chunk),
        line: (text) => {
          if (text === 'rts=locked') this.deps.send('session:note', this.id, 'RTS is controlled by RTS/CTS flow control and cannot be switched by hand.')
        },
        error: (kind: SerialErrorKind, detail, fault) => {
          if (fault) return this.helperFailure('serialhost', fault)
          logEvent('warn', 'serial', opened ? 'Serial port stopped' : `Serial port could not be opened (${kind})`)
          this.endLogged = true
          this.finish(opened ? 'The serial component stopped unexpectedly.' : openErrorText(kind, port, kind === 'busy' || kind === 'missing' ? '' : detail))
        },
        closed: (removed) => {
          logEvent('info', 'serial', removed ? 'Serial port closed (device removed)' : 'Serial port closed')
          this.endLogged = true
          this.finish(removed ? REMOVED_TEXT : 'Port closed.')
        }
      })
      this.serial = link
      this.cleanups.push(() => link.kill())
    } catch (err) {
      logEvent('warn', 'serial', 'Serial port could not be opened (settings)')
      this.endLogged = true
      this.finish(err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * Connects to `host`, first tunnelling through its jump host chain if it has one. When the server refuses the SAVED password
   * the user is asked once for another (with a tick box to keep it, in the profile when the host signs in with one).
   */
  private async connectVia(host: HostSecrets, depth: number): Promise<Client> {
    let jumpClient: Client | undefined
    let jump: HostSecrets | undefined
    if (host.jumpHostId) {
      if (depth >= MAX_JUMPS) throw new Error('Too many jump hosts (is there a loop?)')
      jump = await this.deps.store.getHost(host.jumpHostId)
      if (!jump) throw new Error(`The jump host for ${host.name} is no longer saved.`)
      if ((jump.protocol ?? 'ssh') !== 'ssh') throw new Error(`The jump host for ${host.name} must be an SSH host.`)
      jumpClient = await this.connectVia(jump, depth + 1)
      this.print(yellow(`[via ${jump.name}]`))
    }
    const tunnel = async (): Promise<Duplex | undefined> => {
      if (!jumpClient || !jump) return undefined
      logEvent('info', 'ssh', `${this.eventName}: opening a tunnel through a jump host (port ${host.port})`)
      return new Promise<Duplex>((resolve, reject) =>
        jumpClient.forwardOut('127.0.0.1', 0, host.host, host.port, (err, s) =>
          err ? reject(new Error(`Jump host could not reach ${host.host}: ${err.message}`)) : resolve(s)
        )
      )
    }
    let retyped: { password: string; save: boolean } | undefined
    for (;;) {
      const sock = await tunnel()
      const using = retyped ? { ...host, password: retyped.password } : host
      try {
        const client = await this.connectClient(using, sock, !retyped && host.authType === 'password' && !!host.password)
        if (retyped?.save) await this.keepPassword(host, retyped.password)
        return client
      } catch (err) {
        if (!(err instanceof AuthRefused) || this.done) throw err
        const answer = await this.askAnotherPassword(host, err.message)
        if (!answer) throw err
        retyped = answer
      }
    }
  }

  /** The saved password was refused: asks for another, with the tick box that keeps it. Null when the user cancels. */
  private async askAnotherPassword(host: HostSecrets, refusal: string): Promise<{ password: string; save: boolean } | null> {
    const target = this.deps.store.keepTarget(host.id)
    const label = target?.where === 'profile' ? this.profileWording(target.profileName ?? '', target.usedBy ?? 0) : 'Save this password for this host'
    const field: PromptField[] = [{ label: 'Password', secret: true }]
    const message = `${refusal} Type the password to try again.`
    const answer = target
      ? await this.deps.promptSave(this.id, 'Password refused', message, field, label)
      : await this.deps.prompt(this.id, 'Password refused', message, field).then((a) => (a ? { answers: a, save: false } : null))
    if (!answer?.answers[0]) return null
    return { password: answer.answers[0], save: answer.save }
  }

  private profileWording(name: string, usedBy: number): string {
    return `Save to profile "${name}" (used by ${usedBy} host${usedBy === 1 ? '' : 's'})`
  }

  /** Keeps a password the user typed after a refusal (the server accepted it, or the user chose to keep it) and says where it went. */
  private async keepPassword(host: HostSecrets, password: string): Promise<void> {
    const kept = await this.deps.store.keepPassword(host.id, password)
    if (!kept) return
    if (kept.where === 'profile') {
      logEvent('info', 'ssh', 'Password profile saved (after a refused sign-in)')
      this.deps.send('session:note', this.id, `Saved to profile "${kept.profileName}" (used by ${kept.usedBy} host${kept.usedBy === 1 ? '' : 's'})`)
    } else {
      logEvent('info', 'ssh', 'A saved host password was replaced (after a refused sign-in)')
      this.deps.send('session:note', this.id, 'Password saved for this host')
    }
    this.deps.dataChanged()
  }

  private async connectClient(host: HostSecrets, sock?: Duplex, savedPassword = false): Promise<Client> {
    const target = `${host.host}:${host.port}`
    const { store } = this.deps
    const prompt = (title: string, message: string, fields: PromptField[]): Promise<string[] | null> => this.deps.prompt(this.id, title, message, fields)
    const confirmHostKey = (t: string, fingerprint: string, known: string | undefined, signal: AbortSignal): Promise<boolean> =>
      this.deps.confirmHostKey(this.id, t, fingerprint, known, signal)
    logEvent('info', 'ssh', `${this.eventName}: connecting (port ${host.port}${sock ? ', through a jump host' : ''}), sign-in: ${authLabel(host)}`)

    const cfg: ConnectConfig = {
      host: host.host,
      port: host.port,
      username: host.username,
      sock,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      // ssh2's own timer keeps running while a question waits for the user, so ours replaces it (see below).
      readyTimeout: 0,
      tryKeyboard: true,
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
        const fingerprint =
          'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
        const known = store.knownHost(target)
        if (known === fingerprint) return verify(true)
        pauseTimer()
        confirmHostKey(target, fingerprint, known, aborter.signal).then(
          (ok) => {
            // The connection is gone (the server dropped it, or it timed out): answering now would only crash ssh2.
            if (over) {
              logEvent('info', 'hostkey', `${this.eventName}: the connection ended before the host key question was answered; the answer was ignored`)
              return
            }
            if (ok) store.trustHost(target, fingerprint)
            if (!known) logEvent(ok ? 'info' : 'warn', 'hostkey', `${this.eventName}: new host key ${ok ? 'trusted' : 'not trusted'} (port ${host.port})`)
            else logEvent('warn', 'hostkey', `${this.eventName}: host key CHANGED (port ${host.port}); ${ok ? 'the new key was accepted' : 'connection refused'}`)
            verify(ok)
            startTimer()
          },
          () => {
            if (!over) {
              verify(false)
              startTimer()
            }
          }
        )
      }
    }

    // Our own handshake timer. It does not run while a host key or sign-in question waits for the user.
    const handshakeMs = Number(process.env['TERMBRIDGE_TEST_READY_TIMEOUT']) > 0 ? Number(process.env['TERMBRIDGE_TEST_READY_TIMEOUT']) : 30000
    let timer: NodeJS.Timeout | undefined
    let over = false // the connection has closed, failed or timed out
    const aborter = new AbortController() // closes a question box that is still open when the connection ends
    let onTimeout = (): void => {}
    const pauseTimer = (): void => {
      if (timer) clearTimeout(timer)
      timer = undefined
    }
    const startTimer = (): void => {
      pauseTimer()
      if (!over) timer = setTimeout(() => onTimeout(), handshakeMs)
    }
    const endConnection = (): void => {
      over = true
      pauseTimer()
      aborter.abort()
    }

    // Sessions imported from PuTTY may have no user name: PuTTY asks at login, and so do we.
    if (!host.username) {
      const answer = await prompt('User name', target, [{ label: 'User name', secret: false }])
      if (!answer?.[0]) throw new Error('Cancelled.')
      cfg.username = answer[0].trim()
    }

    let password = host.password
    if (host.authType === 'key') {
      if (!host.keyPath) throw new Error(`No private key file is set for ${host.name}.`)
      const keyData = await fs.promises.readFile(host.keyPath).catch((e: Error) => {
        throw new Error(`Cannot read the key file: ${e.message}`)
      })
      let passphrase = host.passphrase
      const askPassphrase = async (): Promise<void> => {
        const answer = await prompt('Key passphrase', host.keyPath!, [{ label: 'Passphrase', secret: true }])
        if (!answer) throw new Error('Cancelled.')
        passphrase = answer[0]
      }
      if (isPpk3(keyData)) {
        // ssh2 reads PuTTY v2 keys only, so v3 keys are converted in memory first.
        for (let attempt = 0; ; attempt++) {
          try {
            cfg.privateKey = await ppk3ToOpenSsh(keyData, passphrase)
            break
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            if (attempt >= 3 || !(err instanceof PpkPassphraseError)) {
              throw new Error(`Cannot use key ${host.keyPath}: ${message}`)
            }
            if (passphrase) this.print(yellow(`[${message}]`))
            await askPassphrase()
          }
        }
        const parsed = utils.parseKey(cfg.privateKey as Buffer)
        if (parsed instanceof Error) throw new Error(`Cannot use key ${host.keyPath}: ${parsed.message}`)
      } else {
        for (let attempt = 0; ; attempt++) {
          const parsed = utils.parseKey(keyData, passphrase)
          if (!(parsed instanceof Error)) break
          if (attempt >= 3 || !/passphrase|encrypted/i.test(parsed.message)) {
            throw new Error(`Cannot use key ${host.keyPath}: ${parsed.message}`)
          }
          await askPassphrase()
        }
        cfg.privateKey = keyData
        cfg.passphrase = passphrase
      }
    } else if (host.authType === 'agent') {
      cfg.agent = process.env['SSH_AUTH_SOCK'] ?? '\\\\.\\pipe\\openssh-ssh-agent'
    } else if (host.authType === 'pageant') {
      cfg.agent = 'pageant'
    } else if (!password) {
      const answer = await prompt('Password', `${host.username}@${target}`, [{ label: 'Password', secret: true }])
      if (!answer) throw new Error('Cancelled.')
      password = answer[0]
    }
    if (password) cfg.password = password

    if (this.done) throw new Error('Cancelled.')
    const client = new Client()
    this.clients.push(client)

    return new Promise<Client>((resolve, reject) => {
      let ready = false
      let passwordUsed = false
      onTimeout = () => {
        if (over || ready) return
        endConnection()
        reject(new Error(`${target}: Timed out while waiting for handshake`))
        client.destroy()
      }
      client.on('ready', () => {
        ready = true
        pauseTimer()
        logEvent('info', 'ssh', `${this.eventName}: signed in (port ${host.port})`)
        resolve(client)
      })
      client.on('banner', (text) => this.print(text.replace(/\r?\n/g, '\r\n')))
      client.on('error', (err) => {
        endConnection()
        const what =
          (err as { level?: string }).level === 'client-authentication'
            ? `Authentication failed for ${whoIs(host, target)}.`
            : `${target}: ${err.message}`
        if (ready) this.finish(what)
        else reject((err as { level?: string }).level === 'client-authentication' && savedPassword ? new AuthRefused(what) : new Error(what))
      })
      client.on('close', () => {
        endConnection()
        if (ready) this.finish('Connection closed.')
        else reject(new Error(`${target}: connection closed.`))
      })
      client.on('keyboard-interactive', (_name, instructions, _lang, prompts, respond) => {
        if (prompts.length === 0) return respond([])
        // A lone hidden prompt is almost always the password: answer it once from the vault.
        if (prompts.length === 1 && !prompts[0].echo && password && !passwordUsed) {
          passwordUsed = true
          return respond([password])
        }
        pauseTimer()
        const answered = (answers: string[]): void => {
          if (over) {
            logEvent('info', 'ssh', `${this.eventName}: the connection ended before the sign-in question was answered; the answer was ignored`)
            return
          }
          respond(answers)
          startTimer()
        }
        prompt(
          `Sign in to ${target}`,
          instructions || `${host.username}@${target}`,
          prompts.map((p) => ({ label: p.prompt.replace(/:\s*$/, ''), secret: !p.echo }))
        ).then(
          (answers) => answered(answers ?? []),
          () => answered([])
        )
      })
      startTimer()
      client.connect(cfg)
    })
  }

  // ---------------------------------------------------------------- remote desktops

  /** The SSH connection to a desktop host's jump host. Opened once, shared by every stream. */
  private jumpClient(host: HostSecrets): Promise<Client> {
    this.jump ??= (async () => {
      const jump = await this.deps.store.getHost(host.jumpHostId!)
      if (!jump) throw new Error(`The jump host for ${host.name} is no longer saved.`)
      if ((jump.protocol ?? 'ssh') !== 'ssh') throw new Error(`The jump host for ${host.name} must be an SSH host.`)
      const client = await this.connectVia(jump, 1)
      this.print(`[via ${jump.name}]`)
      return client
    })()
    return this.jump
  }

  /** Opens a TCP stream to the host's address, through its jump host if it has one. */
  private async dial(host: HostSecrets): Promise<Duplex> {
    const target = `${host.host}:${host.port}`
    if (host.jumpHostId) {
      const client = await this.jumpClient(host)
      return new Promise<Duplex>((resolve, reject) =>
        client.forwardOut('127.0.0.1', 0, host.host, host.port, (err, s) =>
          err ? reject(new Error(`The jump host could not reach ${target}: ${err.message}`)) : resolve(s)
        )
      )
    }
    return new Promise<Duplex>((resolve, reject) => {
      const sock = net.connect({ host: host.host, port: host.port })
      sock.setNoDelay(true)
      const timer = setTimeout(() => sock.destroy(new Error('no answer (timed out)')), 15000)
      sock.once('connect', () => {
        clearTimeout(timer)
        sock.removeAllListeners('error')
        resolve(sock)
      })
      sock.once('error', (err) => {
        clearTimeout(timer)
        reject(new Error(`Could not connect to ${target}: ${err.message}`))
      })
    })
  }

  private async desktopHost(hostId: string, protocol: 'vnc' | 'rdp'): Promise<HostSecrets> {
    const host = await this.deps.store.getHost(hostId)
    if (!host) throw new Error('This host is no longer saved.')
    if (host.protocol !== protocol) throw new Error(`${host.name} is not a ${protocol.toUpperCase()} host.`)
    this.host = host
    return host
  }

  /**
   * VNC: only the network connection lives here. The page speaks the protocol (noVNC) and
   * its bytes travel over IPC, so a VNC host can sit behind a jump host like any other.
   */
  async startVnc(hostId: string): Promise<void> {
    this.kind = 'vnc'
    this.status('connecting')
    try {
      const vncHost = await this.desktopHost(hostId, 'vnc')
      this.label = vncHost.name
      logEvent('info', 'vnc', `${this.eventName}: connecting (port ${vncHost.port}${vncHost.jumpHostId ? ', through a jump host' : ''})`)
      const stream = await this.dial(vncHost)
      if (this.done) return void stream.destroy()
      this.vnc = stream
      this.cleanups.push(() => stream.destroy())
      // "connected" here means the network path is open; the page signs in from now on.
      this.status('connected')
      stream.on('data', (d: Buffer) => {
        if (!this.done) this.deps.send('vnc:data', this.id, d)
      })
      stream.on('error', (err: Error) => this.finish(`Connection lost: ${err.message}`))
      stream.on('close', () => this.finish('The server closed the connection.'))
    } catch (err) {
      this.finish(err instanceof Error ? err.message : String(err))
    }
  }

  vncSend(data: Uint8Array): void {
    if (!this.done) this.vnc?.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
  }

  /**
   * Answers a VNC server's request for credentials from the vault, asking the user for
   * whatever is not saved. The page needs the values to complete the sign-in, so this is the
   * one place a saved password leaves the main process.
   */
  async vncCredentials(types: string[], fresh: boolean): Promise<VncCredentials | null> {
    const host = this.host
    if (!host || this.done) return null
    const out: VncCredentials = {}
    const keys: (keyof VncCredentials)[] = []
    const fields: PromptField[] = []
    for (const type of types) {
      const reused = !fresh && (type === 'username' || type === 'password' || type === 'target') ? this.kept?.[type] : undefined
      // What the previous session (before a tab move) signed in with comes first: it is known to work.
      if (reused !== undefined) out[type as keyof VncCredentials] = reused
      else if (type === 'username' && host.username && !fresh) out.username = host.username
      else if (type === 'password' && host.password && !fresh) out.password = host.password
      else if (type === 'username' || type === 'password' || type === 'target') {
        keys.push(type)
        fields.push({
          label: type === 'username' ? 'User name' : type === 'password' ? 'Password' : 'Target',
          secret: type === 'password',
          value: type === 'username' ? host.username : undefined
        })
      }
    }
    if (fields.length) {
      const message = `${host.host}:${host.port}${fresh ? ' refused the last sign-in. Try again.' : ''}`
      // After a refusal the new password can be kept, in the profile when the host signs in with one.
      const target = fresh && keys.includes('password') ? this.deps.store.keepTarget(host.id) : undefined
      let answers: string[] | null
      let save = false
      if (target) {
        const label = target.where === 'profile' ? this.profileWording(target.profileName ?? '', target.usedBy ?? 0) : 'Save this password for this host'
        const r = await this.deps.promptSave(this.id, `Sign in to ${host.name}`, message, fields, label)
        answers = r?.answers ?? null
        save = !!r?.save
      } else answers = await this.deps.prompt(this.id, `Sign in to ${host.name}`, message, fields)
      if (!answers) return null
      keys.forEach((key, i) => (out[key] = answers[i] ?? ''))
      // Kept only once the server has accepted it (vncAccepted): a typo must never replace a password other hosts share.
      this.pendingKeep = save && out.password ? out.password : undefined
    }
    this.kept = { ...this.kept, ...out }
    return out
  }

  /** The page's VNC sign-in succeeded: a password typed after a refusal (and ticked to keep) is saved now. */
  async vncAccepted(): Promise<void> {
    const password = this.pendingKeep
    this.pendingKeep = undefined
    if (password && this.host && !this.done) await this.keepPassword(this.host, password)
  }

  /** A listener on this PC whose connections reach the host through its jump host. */
  private async localProxy(host: HostSecrets): Promise<number> {
    // Sign in to the jump host first, so a failure there is reported as what it is.
    await this.jumpClient(host)
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => socket.destroy())
      this.dial(host).then(
        (remote) => {
          if (socket.destroyed) return void remote.destroy()
          socket.pipe(remote).pipe(socket)
          remote.on('error', () => socket.destroy())
          remote.on('close', () => socket.destroy())
        },
        (err: Error) => {
          this.print(`[${err.message}]`)
          socket.destroy()
        }
      )
    })
    this.cleanups.push(() => {
      server.close()
      for (const s of sockets) s.destroy()
    })
    return new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.on('error', () => undefined)
        resolve((server.address() as net.AddressInfo).port)
      })
    })
  }

  /** RDP: the session is drawn by a helper process in a window kept over `rect`. */
  async startRdp(hostId: string, rect: Rect, scale: number): Promise<void> {
    this.kind = 'rdp'
    this.status('connecting')
    try {
      const host = await this.desktopHost(hostId, 'rdp')
      this.label = host.name
      logEvent('info', 'rdp', `${this.eventName}: starting the RDP helper (port ${host.port}${host.jumpHostId ? ', through a jump host' : ''})`)
      const found = locateHelper('rdphost')
      if (!found.ok) return this.helperFailure('rdphost', found.fault)
      const exe = found.exe
      const parent = this.deps.windowHandle(this.id)
      if (!parent) throw new Error('The window is closing.')
      let server = host.host
      let port = host.port
      if (host.jumpHostId) {
        port = await this.localProxy(host)
        server = '127.0.0.1'
      }
      if (this.done) return
      const rdp = new RdpHost(
        exe,
        parent,
        {
          server,
          port,
          label: host.name,
          username: host.username,
          domain: host.domain ?? '',
          password: host.password ?? '',
          rect,
          scale
        },
        {
          connected: () => this.status('connected'),
          closed: (message, fault) => (fault ? this.helperFailure('rdphost', fault) : this.finish(message)),
          focus: () => {
            if (!this.done) this.deps.send('rdp:focus', this.id)
          }
        }
      )
      this.rdp = rdp
      this.cleanups.push(() => rdp.kill())
    } catch (err) {
      this.finish(err instanceof Error ? err.message : String(err))
    }
  }

  rdpBounds(rect: Rect | null): void {
    this.rdp?.bounds(rect)
  }

  rdpFocus(): void {
    this.rdp?.focus()
  }

  /** The RDP helper's window handle (for the video recording of this tab), or undefined. */
  get rdpWindow(): string | undefined {
    return this.rdp?.hwnd ?? undefined
  }

  rdpRecording(on: boolean): void {
    this.rdp?.setRecording(on)
  }

  get sessionKind(): SessionKind {
    return this.kind
  }

  /**
   * The tab is being handed to another window. RDP: its native window is hidden and stays so until
   * it is re-owned. VNC: noVNC cannot take over a running stream, so the connection is let go now
   * (nothing more is forwarded from it) and the new window dials again; the answers given at sign-in
   * are kept for that.
   */
  moveStarted(): void {
    if (this.kind === 'rdp') this.rdp?.freeze()
    else if (this.kind === 'vnc' && !this.done) this.finish('', false)
  }

  /** `handle` is the new window's native handle when the move worked, undefined when the old window keeps the tab. */
  moveEnded(handle: Buffer | undefined): void {
    if (this.kind === 'rdp') {
      if (handle) this.rdp?.setOwner(handle)
      else this.rdp?.thaw()
    } else if (this.kind === 'vnc' && !handle) {
      // The old window still shows a picture of a connection that is gone: say so, with Reconnect.
      this.deps.send('ssh:status', this.id, 'closed', 'The tab could not be moved. Reconnect to continue.')
    }
  }

  /** Pipes each X11 connection the remote side opens to the local X server. */
  private forwardX11(client: Client, display: number): void {
    client.on('x11', (_info, accept, reject) => {
      const local = net.connect(xPort(display), '127.0.0.1')
      local.once('error', (err) => {
        reject()
        // Without this note a dead local X server looks like a remote-side problem.
        this.print('\r\n' + yellow(`[X11: a remote app asked for the display, but the local X server did not answer (${err.message})]`))
        logEvent('warn', 'x11', `${this.eventName}: the local X server did not answer (${errorCode(err)})`)
      })
      local.once('connect', () => {
        local.removeAllListeners('error')
        const remote = accept()
        remote.pipe(local).pipe(remote)
        local.on('error', () => remote.close())
        local.on('close', () => remote.close())
        remote.on('error', () => local.destroy())
        remote.on('close', () => local.destroy())
      })
    })
  }

  private async openShell(client: Client, cols: number, rows: number, x11: boolean): Promise<ClientChannel> {
    const window = { term: 'xterm-256color', cols, rows }
    const open = (withX11: boolean): Promise<ClientChannel> =>
      new Promise((resolve, reject) => {
        const options = withX11
          ? {
              x11: {
                single: false,
                screen: 0,
                protocol: 'MIT-MAGIC-COOKIE-1',
                cookie: this.deps.xserver.cookie.toString('hex')
              }
            }
          : {}
        client.shell(window, options, (err, stream) => (err ? reject(err) : resolve(stream)))
      })

    if (!x11) return open(false)
    try {
      return await open(true)
    } catch {
      // The server refused X11 forwarding (X11Forwarding off, or xauth not installed).
      this.print(yellow('[The server refused X11 forwarding: GUI apps will not display]'))
      logEvent('warn', 'x11', `${this.eventName}: the server refused X11 forwarding`)
      return open(false)
    }
  }

  /** An SFTP channel on this session's own connection, opened on first use: no second login. */
  /**
   * Lets remote programs open links in the browser on this PC (see remote-open.ts).
   * Optional: servers that forbid forwarding or SFTP simply go without it.
   */
  private async setUpRemoteOpen(client: Client): Promise<void> {
    try {
      const sftp = await this.sftp()
      const ro = await enableRemoteOpen(client, sftp, (url) => {
        // Nothing about the link is logged: sign-in links carry tokens, and the host name is private.
        logEvent('info', 'open-url', `${this.eventName}: a remote program asked to open a link`)
        if (!this.done) this.deps.send('ssh:open-url', this.id, url)
      })
      if (this.done) void ro.cleanup()
      else this.remoteOpen = ro
    } catch (err) {
      // Nothing to show the user: the terminal works the same without this.
      logEvent('info', 'open-url', `${this.eventName}: remote link opening is not available (${errorCode(err)})`)
    }
  }

  sftp(): Promise<SFTPWrapper> {
    const client = this.target
    if (!client || this.done) return Promise.reject(new Error('This session is not connected.'))
    this.sftpChannel ??= new Promise<SFTPWrapper>((resolve, reject) =>
      client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)))
    ).catch((err: Error) => {
      this.sftpChannel = undefined
      throw new Error(`The server did not open an SFTP channel: ${err.message}`)
    })
    return this.sftpChannel
  }

  /**
   * Makes 127.0.0.1:port on this PC reach 127.0.0.1:port on the remote host, so a sign-in page
   * that redirects to a listener on the remote side works from the local browser.
   */
  forwardLocal(port: number): Promise<Result> {
    const client = this.target
    if (!client || this.done) return Promise.resolve({ ok: false, message: 'Not connected.' })
    if (this.forwards.has(port)) return Promise.resolve({ ok: true, message: '' })

    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => socket.destroy())
      client.forwardOut('127.0.0.1', socket.remotePort ?? 0, '127.0.0.1', port, (err, remote) => {
        if (err) return socket.destroy()
        if (socket.destroyed) return remote.close()
        socket.pipe(remote).pipe(socket)
        remote.on('error', () => socket.destroy())
        remote.on('close', () => socket.destroy())
      })
    })

    return new Promise<Result>((resolve) => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        const message =
          err.code === 'EADDRINUSE'
            ? `Port ${port} is already in use on this PC`
            : err.code === 'EACCES'
              ? `Port ${port} is not allowed on this PC`
              : err.message
        logEvent('warn', 'forward', `${this.eventName}: port ${port} could not be forwarded (${err.code === 'EADDRINUSE' ? 'already in use' : err.code === 'EACCES' ? 'not allowed' : errorCode(err)})`)
        resolve({ ok: false, message })
      })
      server.listen(port, '127.0.0.1', () => {
        // Errors after startup must not crash the main process.
        server.on('error', () => undefined)
        if (this.done) {
          server.close()
          return resolve({ ok: false, message: 'Not connected.' })
        }
        this.forwards.set(port, { server, sockets })
        logEvent('info', 'forward', `${this.eventName}: port ${port} on this PC now reaches port ${port} on the remote host`)
        resolve({ ok: true, message: '' })
      })
    })
  }

  /** Starts a session log. `pick` asks the user for the file (a dialog); without it the name is chosen here. */
  async startLog(opts: LogOptions, pick?: (suggested: string) => Promise<string | null>): Promise<Result> {
    if (!(this.stream || this.pty || this.telnet || this.serial) || this.done) return { ok: false, message: 'Not connected.' }
    if (this.log) return { ok: true, message: this.log.file }
    const folder = opts.folder || defaultLogFolder()
    const suggested = path.join(folder, defaultLogName(this.label))
    try {
      fs.mkdirSync(folder, { recursive: true })
    } catch {
      // The dialog still lets the user choose another place.
    }
    const file = pick ? await pick(suggested) : freeFileName(suggested)
    if (!file) return { ok: false, message: '' }
    // The dialog took a while: the session, or another start request, may have got there first.
    if (this.done || !(this.stream || this.pty || this.telnet || this.serial)) return { ok: false, message: 'Not connected.' }
    const raced = this.log as SessionLog | undefined
    if (raced) return { ok: true, message: raced.file }
    return this.openLog(file, opts.timestamps)
  }

  private openLog(file: string, timestamps: boolean): Result {
    try {
      this.log = SessionLog.open(file, `# TermBridge log of ${this.label} (${this.address}) started ${localStamp()}`, timestamps, PRIVATE_NOUN[this.kind] ?? this.eventName)
    } catch (err) {
      const message = `Cannot write the log file ${file}: ${err instanceof Error ? err.message : String(err)}`
      logEvent('warn', 'log', `A log file of ${PRIVATE_NOUN[this.kind] ?? this.eventName} could not be written (${errorCode(err)})`)
      return { ok: false, message }
    }
    logEvent('info', 'log', `Logging ${PRIVATE_NOUN[this.kind] ?? this.eventName} to a file${timestamps ? ' with time stamps' : ''}`)
    this.deps.send('ssh:logging', this.id, file, `Logging to ${file}`)
    return { ok: true, message: file }
  }

  async stopLog(): Promise<void> {
    const log = this.log
    if (!log) return
    this.log = undefined
    this.deps.send('ssh:logging', this.id, null, `Logging stopped. Saved to ${log.file}`)
    await log.close()
  }

  /**
   * Folder reporting (SSH tabs): the file panel follows the terminal's folder when the shell says where it is (OSC 7). Called once the prompt is up.
   * 1. A separate exec channel on the same connection asks `echo "$SHELL"`; only bash and zsh get the line, and a server that refuses
   *    the channel, answers with anything else or does not answer within 3 s gets nothing typed (a network device's command line
   *    could take any line as a command).
   * 2. The line (folder-report.ts: hookCommand) is typed. Its echo is held back until the first OSC 7 report (3 s at most, then
   *    everything held is let through: nothing real is lost); the old prompt is replaced by the new one. Input from the user
   *    meanwhile is kept and sent after.
   * The event log gets fixed words only.
   */
  async setupFolderReport(): Promise<FolderSetup> {
    const client = this.target
    const stream = this.stream
    if (!client || !stream || this.done || this.setup || this.kind !== 'ssh') return 'unavailable'
    const setup: FolderSetupState = { held: [] }
    this.setup = setup
    let shell: 'bash' | 'zsh' | undefined
    try {
      shell = await this.queryShell(client)
    } catch {
      shell = undefined
    }
    if (this.done || this.setup !== setup) return 'unavailable'
    if (!shell) {
      logEvent('info', 'folder', 'Folder reporting not set up (shell not supported)')
      this.endSetup()
      return 'unsupported'
    }
    const finished = new Promise<void>((resolve) => (setup.done = resolve))
    setup.muffler = new HookMuffler()
    // The hook is ASCII; nothing here depends on the character set.
    stream.write(hookCommand())
    setup.timer = setTimeout(() => {
      if (this.setup !== setup) return
      const rest = setup.muffler?.giveUp()
      if (rest) this.emit(rest)
      this.endSetup()
    }, 3000)
    await finished
    if (this.done) return 'unavailable'
    logEvent('info', 'folder', `Folder reporting set up (${shell})`)
    return shell
  }

  /** What `echo "$SHELL"` says on a new exec channel; undefined when the answer is not bash or zsh, or the channel is refused or silent. */
  private queryShell(client: Client): Promise<'bash' | 'zsh' | undefined> {
    return new Promise((resolve) => {
      let settled = false
      let channel: ClientChannel | undefined
      const finish = (v: 'bash' | 'zsh' | undefined): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          channel?.close()
        } catch {
          // Already gone.
        }
        resolve(v)
      }
      const timer = setTimeout(() => finish(undefined), 3000)
      client.exec(SHELL_QUERY, (err, ch) => {
        if (err) return finish(undefined)
        channel = ch
        let out = ''
        ch.on('data', (d: Buffer) => {
          if (out.length < 1000) out += d.toString('utf8')
        })
        ch.stderr.on('data', () => {})
        ch.on('error', () => finish(undefined))
        ch.on('close', (code: number | null) => finish(shellFromQuery(out, code)))
      })
    })
  }

  /** The setup is over (the first report came, the time ran out, or nothing was typed): typed input held meanwhile is sent now, in order. */
  private endSetup(): void {
    const setup = this.setup
    if (!setup) return
    this.setup = undefined
    if (setup.timer) clearTimeout(setup.timer)
    setup.done?.()
    for (const k of setup.held) this.input(k.data, k.binary)
  }

  /** Binary input (mouse reports) is raw bytes already; typed text goes out in the terminal's character set, "?" for what it cannot hold. */
  input(data: string, binary: boolean): void {
    // While the folder-reporting line is set up, what the user types waits behind it (nothing is lost, and it cannot land inside the line).
    if (this.setup) return void this.setup.held.push({ data, binary })
    if (this.pty) return this.pty.write(binary ? Buffer.from(data, 'binary') : data)
    if (this.telnet || this.serial) return this.typed(data, binary)
    if (binary) this.stream?.write(Buffer.from(data, 'binary'))
    else this.stream?.write(this.charset === 'utf-8' ? data : Buffer.from(encodeText(this.charset, data)))
  }

  /**
   * What the user typed, to a Telnet or COM port line: in the terminal's character set, Enter as the host chose, and for Telnet every 0xFF doubled.
   * A COM port with "Local echo" shows the typed text itself.
   */
  private typed(data: string, binary: boolean): void {
    const bytes = binary ? Buffer.from(data, 'binary') : this.charset === 'utf-8' ? data : encodeText(this.charset, data)
    const out = encodeInput(bytes, this.enter, !!this.telnet, !binary)
    if (this.telnet) this.telnet.write(out)
    else this.serial?.write(out)
    if (this.localEcho && !binary && !data.startsWith('\x1b')) this.emit(data.replace(/\r/g, '\r\n').replace(/\x7f/g, '\b \b'))
  }

  /** Break (250 ms), or DTR / RTS on or off, on a COM port tab. */
  serialControl(control: SerialControl, on: boolean): Result {
    const link = this.serial
    if (!link || this.done || !this.up) return { ok: false, message: 'The port is not open.' }
    if (control === 'break') {
      link.setBreak(true)
      const timer = setTimeout(() => link.setBreak(false), 250)
      this.cleanups.push(() => clearTimeout(timer))
    } else if (control === 'dtr') link.setDtr(on)
    else link.setRts(on)
    return { ok: true, message: '' }
  }

  resize(cols: number, rows: number): void {
    if (this.telnet) return this.telnet.resize(cols, rows)
    if (this.pty) return this.pty.resize(cols, rows)
    this.stream?.setWindow(rows, cols, 0, 0)
  }

  /** The protocol gives no reply to a signal request, so ok only means it was sent. */
  signal(name: string): Result {
    if (this.pty || this.telnet || this.serial) return { ok: false, message: 'That signal can only be sent over SSH. Use Ctrl+C in this tab.' }
    if (!this.stream) return { ok: false, message: 'Not connected.' }
    this.stream.signal(name)
    return { ok: true, message: '' }
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly deps: SessionDeps) {}

  connect(id: string, hostId: string, cols: number, rows: number, log?: LogOptions, charset: Charset = 'utf-8'): Promise<void> {
    const session = this.begin(id)
    session.charset = charset
    return session.start(hostId, cols, rows, log)
  }

  setCharset(id: string, charset: Charset): void {
    const session = this.sessions.get(id)
    // A local terminal always talks UTF-8 (the pseudo-console does).
    if (session && session.sessionKind !== 'local') session.charset = charset
  }

  startLog(id: string, opts: LogOptions, pick?: (suggested: string) => Promise<string | null>): Promise<Result> {
    return this.sessions.get(id)?.startLog(opts, pick) ?? Promise.resolve({ ok: false, message: 'Not connected.' })
  }

  stopLog(id: string): Promise<void> {
    return this.sessions.get(id)?.stopLog() ?? Promise.resolve()
  }

  private begin(id: string): Session {
    this.sessions.get(id)?.finish('', false)
    const session = new Session(id, this.deps)
    this.sessions.set(id, session)
    return session
  }

  /** `adopt`: this replaces the session of a tab that moved to another window, so it signs in with the same answers. */
  connectVnc(id: string, hostId: string, adopt = false): Promise<void> {
    const kept = adopt ? this.sessions.get(id)?.kept : undefined
    const session = this.begin(id)
    session.kept = kept
    return session.startVnc(hostId)
  }

  /** A tab move began for this session (see windows.ts). */
  moveStarted(id: string): void {
    this.sessions.get(id)?.moveStarted()
  }

  /** The move ended: `handle` is the new window's native handle, or undefined when it failed. */
  moveEnded(id: string, handle: Buffer | undefined): void {
    this.sessions.get(id)?.moveEnded(handle)
  }

  vncSend(id: string, data: Uint8Array): void {
    this.sessions.get(id)?.vncSend(data)
  }

  vncCredentials(id: string, types: string[], fresh: boolean): Promise<VncCredentials | null> {
    return this.sessions.get(id)?.vncCredentials(types, fresh) ?? Promise.resolve(null)
  }

  vncAccepted(id: string): Promise<void> {
    return this.sessions.get(id)?.vncAccepted() ?? Promise.resolve()
  }

  connectRdp(id: string, hostId: string, rect: Rect, scale: number): Promise<void> {
    return this.begin(id).startRdp(hostId, rect, scale)
  }

  rdpBounds(id: string, rect: Rect | null): void {
    this.sessions.get(id)?.rdpBounds(rect)
  }

  rdpFocus(id: string): void {
    this.sessions.get(id)?.rdpFocus()
  }

  /** The window handle of an RDP tab's helper window; undefined for any other session. */
  rdpWindow(id: string): string | undefined {
    return this.sessions.get(id)?.rdpWindow
  }

  rdpRecording(id: string, on: boolean): void {
    this.sessions.get(id)?.rdpRecording(on)
  }

  /** Where the session's missing or blocked helper program should be (set only by such a failure). */
  helperFolder(id: string): string | undefined {
    return this.sessions.get(id)?.helperFolder
  }

  sftp(id: string): Promise<SFTPWrapper> {
    return this.sessions.get(id)?.sftp() ?? Promise.reject(new Error('This session is not connected.'))
  }

  /** The host's name as the event log shows it. */
  label(id: string): string {
    return this.sessions.get(id)?.hostLabel ?? ''
  }

  /** What the event log calls a session ("Session 3"). */
  eventName(id: string): string {
    return this.sessions.get(id)?.eventName ?? 'a session'
  }

  forwardLocal(id: string, port: number): Promise<Result> {
    return this.sessions.get(id)?.forwardLocal(port) ?? Promise.resolve({ ok: false, message: 'Not connected.' })
  }

  input(id: string, data: string, binary: boolean): void {
    this.sessions.get(id)?.input(data, binary)
  }

  setupFolderReport(id: string): Promise<FolderSetup> {
    return this.sessions.get(id)?.setupFolderReport() ?? Promise.resolve('unavailable')
  }

  resize(id: string, cols: number, rows: number): void {
    this.sessions.get(id)?.resize(cols, rows)
  }

  serialControl(id: string, control: SerialControl, on: boolean): Result {
    return this.sessions.get(id)?.serialControl(control, on) ?? { ok: false, message: 'The port is not open.' }
  }

  signal(id: string, name: string): Result {
    return this.sessions.get(id)?.signal(name) ?? { ok: false, message: 'Not connected.' }
  }

  close(id: string): void {
    this.sessions.get(id)?.finish('', false)
    this.sessions.delete(id)
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id)
  }
}
