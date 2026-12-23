import type { Charset } from './charset'
import type { TermColors, TermFont } from './look'
import type { ShellInfo } from './local-shell'
import type { SerialControl, SerialPortInfo, SerialSettings } from './serial'
import type { EnterKey } from './telnet'
import type { RestoreMode, RestoreRequest, WindowReport } from './session'
import type { UpdateCheck } from './update'
import type { RecordKind } from './record'

export type AuthType = 'password' | 'key' | 'agent' | 'pageant'

/** What a saved host opens: a terminal (SSH or Telnet), a shell on this PC (local), a COM port (serial), or a remote desktop (VNC, RDP). */
export type Protocol = 'ssh' | 'vnc' | 'rdp' | 'local' | 'telnet' | 'serial'

export const DEFAULT_PORTS: Record<Protocol, number> = { ssh: 22, vnc: 5900, rdp: 3389, local: 0, telnet: 23, serial: 0 }

/** Protocols that open a terminal tab (a screen, colours, a font, logging, "run after login"); remote desktops do not. A host saved before VNC existed has no protocol: SSH. */
export function isTerminalProtocol(p: string | undefined): boolean {
  return p === undefined || p === 'ssh' || p === 'local' || p === 'telnet' || p === 'serial'
}

/** Protocols whose host has a network address (host and port). */
export function hasAddress(p: string | undefined): boolean {
  return !(p === 'local' || p === 'serial')
}

/** A saved host as the UI sees it: secrets are never sent to the renderer. */
export interface HostInfo {
  id: string
  /** Missing means SSH: hosts saved before VNC and RDP existed have no value. */
  protocol?: Protocol
  name: string
  host: string
  port: number
  username: string
  /** Windows domain, RDP only. */
  domain?: string
  authType: AuthType
  keyPath?: string
  jumpHostId?: string
  /** Folder path in the host list, e.g. "Lab/Build". Empty means top level. */
  folder?: string
  /** Id of the icon chosen for this host. Missing means automatic: the type's default icon. */
  icon?: string
  /** Id of the colour chosen for this host (a palette id, not a CSS colour). Missing means none. */
  color?: string
  x11: boolean
  /** Start a new session log file on every connection of this host (SSH only). */
  logSessions?: boolean
  /** SSH only: lines typed into the shell once the prompt appears, on every connect (see shared/after-login.ts). Plain text, no secrets. */
  loginCommand?: string
  /** SSH only: type a line once the prompt appears that makes bash and zsh report their folder (OSC 7), so the file panel can follow it. Missing: the Settings default (on). */
  reportFolder?: boolean
  /** Name shown on this host's tabs (any protocol); missing means the host name. Plain text, see shared/tab-title.ts. */
  tabTitle?: string
  /** SSH only: this host's own terminal colours / font. Missing means the global ones from Settings. A full set, never a scheme name. */
  termColors?: TermColors
  termFont?: TermFont
  /** Signs in with this password profile (see shared/profiles.ts) instead of the host's own user name and password. Missing: the host's own. */
  profileId?: string
  /** Local terminals only: which shell (`pwsh`, `powershell`, `cmd`, `gitbash`, `wsl:<distribution>` or `custom`), for `custom` the program and its arguments, and the folder to start in (empty: the home folder). */
  shell?: string
  shellPath?: string
  shellArgs?: string
  startDir?: string
  /** Telnet and COM ports: what the Enter key sends. Missing means the default (Telnet: CR LF, COM port: CR). */
  enter?: EnterKey
  /** COM ports only: the port and its line settings. */
  serial?: SerialSettings
  /** COM ports only: show what is typed (the device may not echo it). */
  localEcho?: boolean
  hasPassword: boolean
  hasPassphrase: boolean
}

/** A password profile as the UI sees it: the password itself never leaves the main process. */
export interface ProfileInfo {
  id: string
  name: string
  /** Empty for a profile without a user name (VNC). */
  username: string
  hasPassword: boolean
  /** How many saved hosts sign in with it. */
  usedBy: number
}

/** Saving a profile: a string password sets it, null clears it, undefined keeps what is stored (like HostInput). */
export interface ProfileInput {
  id?: string
  name: string
  username?: string
  password?: string | null
}

export interface ProfileSaveResult extends Result {
  /** The saved profile's id (when ok). */
  id: string
}

/** Secrets: a string sets the value, null clears it, undefined keeps what is stored. */
export interface HostInput {
  id?: string
  protocol?: Protocol
  name: string
  host: string
  port: number
  username: string
  domain?: string
  authType: AuthType
  keyPath?: string
  jumpHostId?: string
  /** Folder path in the host list, e.g. "Lab/Build". Empty means top level. */
  folder?: string
  /** Id of the icon chosen for this host. Missing or blank means automatic. */
  icon?: string
  /** Id of the colour chosen for this host. Missing or blank means none. */
  color?: string
  x11: boolean
  logSessions?: boolean
  loginCommand?: string
  reportFolder?: boolean
  tabTitle?: string
  termColors?: TermColors
  termFont?: TermFont
  /** A profile id signs in with that profile; null or '' goes back to the host's own sign-in; undefined keeps what is stored. */
  profileId?: string | null
  shell?: string
  shellPath?: string
  shellArgs?: string
  startDir?: string
  enter?: EnterKey
  serial?: SerialSettings
  localEcho?: boolean
  /** Set by the host editor only: a custom-shell host saved there is approved to run its program on this PC (see Store.isApproved). */
  fromEditor?: boolean
  password?: string | null
  passphrase?: string | null
}

export interface XStatus {
  state: 'stopped' | 'starting' | 'running' | 'missing' | 'error'
  display?: number
  path?: string
  message?: string
}

export interface FolderMoveResult extends Result {
  /** The moved folder's new path (when ok). */
  to: string
  /** A folder of that name was already there: the two were combined. */
  merged: boolean
}

export interface MobaScan extends Result {
  /** Names the scan for `mobaImport`. Empty when nothing can be imported. */
  token: string
  ssh: number
  rdp: number
  vnc: number
  /** Sessions that are not imported, by kind. */
  skipped: { label: string; count: number }[]
  skippedCount: number
  /** Sessions that match a host already saved (name, host, port and user). */
  duplicates: number
}

export interface MobaImportOptions {
  /** Put everything under a top folder named MobaXterm. */
  inFolder: boolean
  /** Leave out sessions already saved (same name, host, port and user). */
  skipDuplicates: boolean
}

export interface MrngScan extends Result {
  /** Names the scan for `mrngUnlock` / `mrngImport`. Empty when there is nothing to go on with. */
  token: string
  /** The file has its own master password: ask for it (`mrngUnlock`). `canSkipPassword`: it can be imported without passwords. */
  needPassword: boolean
  canSkipPassword: boolean
  ssh: number
  rdp: number
  vnc: number
  telnet: number
  /** Connections that are not imported, by type. */
  skipped: { label: string; count: number }[]
  skippedCount: number
  /** Connections that match a host already saved (name, host, port and user). */
  duplicates: number
  /** Connections whose saved password can be imported (a count; the passwords never leave the main process). */
  passwords: number
  /** Why passwords cannot be imported, when that needs saying; '' otherwise. */
  note: string
}

export interface MrngImportOptions {
  /** Put everything under a top folder named mRemoteNG. */
  inFolder: boolean
  skipDuplicates: boolean
  /** Also import the saved passwords (encrypted as TermBridge saves passwords). */
  passwords: boolean
}

export interface PromptField {
  label: string
  secret: boolean
  /** Starting text for the field. */
  value?: string
  /** When set, the field is a drop-down list of these choices instead of a text box. */
  choices?: { value: string; label: string }[]
}

export interface PromptRequest {
  id: string
  title: string
  message: string
  fields: PromptField[]
  /** When set, the box has a tick box with this text; the answer says whether it was ticked. */
  save?: string
}

export type SessionState = 'connecting' | 'connected' | 'closed'

/** How setting up folder reporting ended: the shell it was set up for, or why nothing was typed. */
export type FolderSetup = 'bash' | 'zsh' | 'unsupported' | 'unavailable'

export interface Result {
  ok: boolean
  message: string
}

/** A rectangle inside the window, in physical pixels. */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** Answers to a VNC server's request for credentials. Only the fields it asked for are set. */
export interface VncCredentials {
  username?: string
  password?: string
  target?: string
}

export interface SftpEntry {
  name: string
  dir: boolean
  size: number
  /** Seconds since the Unix epoch. */
  mtime: number
}

export interface SftpListing extends Result {
  /** Absolute remote path that was listed. */
  path: string
  entries: SftpEntry[]
}

/** A saved command that can be sent to a terminal tab. */
export interface Snippet {
  id: string
  name: string
  /** The command; line breaks are sent as Enter. */
  text: string
  /** Send one more Enter after the text, so it runs. */
  enter: boolean
  /** Only offered in tabs of this host. Missing means every host. */
  hostId?: string
}

/** One thing a recorded tab sent to its session: the data, whether it went as binary input, and the pause before it (ms). */
export interface MacroStep {
  d: number
  s: string
  b: boolean
}

/** What the lists show of a saved macro: never its steps (they can hold a typed password). */
export interface MacroInfo {
  id: string
  name: string
  steps: number
  /** Recorded length in ms, pauses included. */
  duration: number
}

/** Limits on a macro, checked when recording and again by the main process. */
export const MACRO_MAX_STEPS = 10000
export const MACRO_MAX_CHARS = 1_000_000
export const MACRO_MAX_NAME = 80

/** Where session logs go and how lines look. These are the renderer's settings, sent along with each connect or start-logging call. */
export interface LogOptions {
  /** Empty means the default folder (Documents\TermBridge logs). */
  folder: string
  /** Prefix each line with the local time. */
  timestamps: boolean
}

export type EventLevel = 'info' | 'warn' | 'error'

/** One line of TermBridge's own event log (never terminal content or secrets). */
export interface EventEntry {
  /** Local time, "YYYY-MM-DD HH:mm:ss". */
  time: string
  level: EventLevel
  source: string
  message: string
}

/** Signals sent as an SSH "signal" request; the Ctrl+C family goes as keystrokes instead. */
export const SIGNALS = ['HUP', 'TERM', 'KILL', 'USR1', 'USR2'] as const

/** The id of the main window. Detached windows are numbered 2, 3, ... */
export const MAIN_WINDOW = 1

/** A window of the app, as another window's tab menu lists it ("Move to window 2"). */
export interface WindowInfo {
  id: number
  label: string
}

/** Where a tab can be moved: a window of its own (made on demand) or an existing window by number. */
export type MoveTarget = 'new' | number

/**
 * Everything the receiving window needs to carry on with a terminal tab. The session itself
 * stays in the main process; this is the page-side state. New kinds of tab (VNC, RDP) add
 * their own fields here and are told apart by `kind`.
 */
export interface TabSnapshotBase {
  host: HostInfo
  /** A quick-connect host that lives in memory only (the tab offers "Save as host…"). */
  temporary: boolean
  state: SessionState
  /** A title the user gave this tab by hand ("Rename tab…"); missing means the default. */
  title?: string
  /** Colours this one tab was given by hand ("Tab colours…"); missing means the host's or the global ones. */
  colors?: TermColors
}

/**
 * A VNC or RDP tab has nothing to carry but its state: the picture is the server's (VNC draws it
 * again after a reconnect, RDP's native window is simply re-owned and re-placed).
 */
export interface DesktopSnapshot extends TabSnapshotBase {
  kind: 'vnc' | 'rdp'
}

export type TabSnapshot = TerminalSnapshot | DesktopSnapshot

export interface TerminalSnapshot extends TabSnapshotBase {
  kind: 'terminal'
  cols: number
  rows: number
  /** The terminal's scrollback, screen, modes and cursor as escape sequences (xterm.js serialize addon). */
  screen: string
  /** The session log file, while logging. */
  logFile?: string
  /** The file panel: open or closed, and the folder it shows. */
  files?: { open: boolean; cwd: string }
  /** The folder the shell last reported (OSC 7). */
  cwd?: string
  /** SSH: what the tab knows about folder reporting and following (see "following the terminal" in main.ts). */
  folder?: { follow: boolean; host: string; seen: boolean; setup: string; paused: boolean }
}

/** Sent to the window that takes a tab over. */
export interface TabAdopt {
  moveId: string
  sessionId: string
  snapshot: TabSnapshot
}

export interface Api {
  listHosts(): Promise<HostInfo[]>
  saveHost(input: HostInput): Promise<Result>
  /** Makes a temporary host (quick connect) that lives in memory only, and returns its id. */
  quickHost(input: HostInput): Promise<string>
  deleteHost(id: string): Promise<void>
  /** Folders made with "New folder", which show in the host list even while empty. */
  listFolders(): Promise<string[]>
  setFolders(folders: string[]): Promise<void>
  /** Moves a folder with everything in it into another folder ('' = top level) in one save; `to` is its new path. */
  moveFolder(from: string, target: string): Promise<FolderMoveResult>
  /** Password profiles. Passwords never come back: only whether one is saved. */
  listProfiles(): Promise<ProfileInfo[]>
  saveProfile(input: ProfileInput): Promise<ProfileSaveResult>
  /** Hosts that used the profile go back to their own sign-in. Resolves with how many. */
  deleteProfile(id: string): Promise<number>
  /** Makes these hosts sign in with the profile (null: back to their own). Resolves with how many hosts were changed. */
  setHostsProfile(hostIds: string[], profileId: string | null): Promise<number>
  listSnippets(): Promise<Snippet[]>
  saveSnippets(list: Snippet[]): Promise<void>
  /** Saved macros (recorded input), without their steps. */
  listMacros(): Promise<MacroInfo[]>
  /** The steps of a macro for replay; null when it is gone or cannot be decrypted on this PC. */
  getMacro(id: string): Promise<MacroStep[] | null>
  saveMacro(name: string, steps: MacroStep[]): Promise<Result>
  renameMacro(id: string, name: string): Promise<Result>
  deleteMacro(id: string): Promise<void>
  /** A macro ran to its end in this session: for the event log. */
  macroReplayed(id: string, sessionId: string): void
  pickKeyFile(): Promise<string | null>
  /** The shells local terminal tabs can open on this PC. `refresh` looks again instead of using what was found before. */
  localShells(refresh?: boolean): Promise<ShellInfo[]>
  exportVault(passphrase: string): Promise<Result>
  importVault(passphrase: string): Promise<Result>
  importPutty(): Promise<Result>
  /** True when MobaXterm's own settings file is on this PC. */
  mobaFound(): Promise<boolean>
  /** Reads a MobaXterm sessions file (the installed one, or one picked in a dialog) and counts what could be imported. Nothing is saved yet. */
  mobaScan(source: 'found' | 'pick'): Promise<MobaScan>
  /** Imports what the last scan found. */
  mobaImport(token: string, options: MobaImportOptions): Promise<Result>
  /** True when mRemoteNG's own connections file is on this PC. */
  mrngFound(): Promise<boolean>
  /** Reads a connections file (the installed one, or one picked in a dialog) and counts what could be imported. Nothing is saved yet. */
  mrngScan(source: 'found' | 'pick'): Promise<MrngScan>
  /** The master password of the scanned file; null = go on without the saved passwords. */
  mrngUnlock(token: string, password: string | null): Promise<MrngScan>
  mrngImport(token: string, options: MrngImportOptions): Promise<Result>
  /** The user gave up: forget the scan. */
  mrngCancel(): Promise<void>

  /** `log` carries the logging settings, used when the host has "Log every session" on. */
  connect(sessionId: string, hostId: string, cols: number, rows: number, log?: LogOptions, charset?: Charset): Promise<void>
  /** The character set the terminal talks in (UTF-8 unless a host or Settings says otherwise); takes effect for what is sent and received from now on. */
  setCharset(sessionId: string, charset: Charset): void
  input(sessionId: string, data: string, binary: boolean): void
  resize(sessionId: string, cols: number, rows: number): void
  /** Asks the remote shell to deliver a signal (name without "SIG"). Many servers ignore it. */
  signal(sessionId: string, name: string): Promise<Result>
  close(sessionId: string): void
  /** The COM ports on this PC with their Windows names (the host editor's drop-down). The names come first; the friendly names may be missing when Windows was slow. */
  serialPorts(): Promise<SerialPortInfo[]>
  /** COM port tabs: send a break (250 ms), or switch DTR / RTS (`on`). Resolves with what happened. */
  serialControl(sessionId: string, control: SerialControl, on?: boolean): Promise<Result>
  /** Makes 127.0.0.1:port on this PC reach 127.0.0.1:port on the session's remote host. */
  forwardLocal(sessionId: string, port: number): Promise<Result>
  onData(cb: (sessionId: string, data: Uint8Array | string) => void): void
  onStatus(cb: (sessionId: string, state: SessionState, message: string) => void): void
  /** A program on the remote host asked to open a link in a browser. */
  onOpenUrl(cb: (sessionId: string, url: string) => void): void
  /** Asks where to save (a dialog) and starts writing the session's output to that file. Not ok with an empty message means cancelled; on success the message is the file. */
  startLog(sessionId: string, log: LogOptions): Promise<Result>
  stopLog(sessionId: string): Promise<void>
  /** The session's log file changed: a path while logging, null when it stopped. `note` is something to tell the user, or empty. */
  onLogging(cb: (sessionId: string, file: string | null, note: string) => void): void
  /** The folder logs go to when the setting is empty. */
  defaultLogFolder(): Promise<string>
  pickLogFolder(current: string): Promise<string | null>

  /** TermBridge's own event log, oldest first. */
  eventLog(): Promise<EventEntry[]>
  /** Shows the About box (version, contact) over the calling window. */
  about(): Promise<void>
  openLogFolder(): void
  /** An error in the page, for the event log. */
  reportError(message: string): void
  /** A plain note for the event log (info level): fixed wording only, never typed text, commands or output. */
  logNote(message: string): void
  /**
   * Once the prompt is up: asks the server's shell over a separate exec channel, and when it is bash or zsh types the folder-reporting line
   * (hidden: its echo is held back until the first report, and what is typed meanwhile follows it). Resolves when that is over.
   */
  setupFolderReport(sessionId: string): Promise<FolderSetup>

  /** Opens the network connection for a VNC tab; the VNC protocol itself runs in the page. */
  /** `adopt`: the tab was moved from another window; the sign-in answers the old session had are reused. */
  vncConnect(sessionId: string, hostId: string, adopt?: boolean): Promise<void>
  vncSend(sessionId: string, data: Uint8Array): void
  onVncData(cb: (sessionId: string, data: Uint8Array) => void): void
  /** `fresh` skips the saved password, for the attempt after it was refused. Null means cancelled. */
  vncCredentials(sessionId: string, types: string[], fresh: boolean): Promise<VncCredentials | null>
  /** The VNC server accepted the sign-in: the main process may now keep a password the user typed after a refusal. */
  vncAccepted(sessionId: string): void

  /** Starts an RDP session whose native window covers `rect` of this window. `scale` is the display scale in percent. */
  rdpConnect(sessionId: string, hostId: string, rect: Rect, scale: number): Promise<void>
  /** Moves the session's native window; null hides it (tab not shown, or a menu is open). */
  rdpBounds(sessionId: string, rect: Rect | null): void
  rdpFocus(sessionId: string): void
  /** A missing or blocked helper program (ptyhost.exe, serialhost.exe, rdphost.exe) ended the session: the page shows "Open the folder". */
  onSessionHelper(cb: (sessionId: string) => void): void
  /** Opens the folder where that helper should be (the main process knows which; nothing is passed). */
  openHelperFolder(sessionId: string): void
  /** The user clicked inside an RDP session's native window. */
  onRdpFocus(cb: (sessionId: string) => void): void

  // Video recording of a tab (0.29.0). The page encodes; the main process writes the file piece by piece (src/main/record.ts).
  recordStart(req: { kind: RecordKind; mime: string; title: string; folder: string }): Promise<RecordStarted>
  /** One piece of the video; sent as it comes so nothing piles up in memory. */
  recordChunk(id: string, data: Uint8Array): void
  /** Closes the file. `reason`: user | limit | session | tab | quit | space. `failure`: encoder | capture when the recording broke. */
  recordEnd(id: string, ms: number, reason: string, failure?: string): Promise<RecordEnded>
  /** "Show in folder" / "Open" for a finished recording (the main process knows the file; the page only names the recording). */
  recordShow(id: string): void
  recordOpen(id: string): void
  recordDefaultFolder(): Promise<string>
  recordPickFolder(current: string): Promise<string | null>
  recordOpenFolder(folder: string): void
  /** Asks the main process to let this page capture the RDP helper's window of that tab (the window of no other program). False when it has none. */
  recordRdpSource(sessionId: string): Promise<boolean>
  /** Tells an RDP tab's helper that it is being recorded: it keeps its window drawn (off the screen) instead of hiding it. */
  recordRdpFlag(sessionId: string, on: boolean): void
  /** The window is closing or the app quitting: stop and save every recording now. */
  onRecordFinalize(cb: () => void): void
  /** The file could not be written: the recording must stop. */
  onRecordFailed(cb: (id: string, why: string) => void): void

  sftpList(sessionId: string, dir: string): Promise<SftpListing>
  sftpDownload(sessionId: string, remote: string, dir: boolean): Promise<Result>
  /** Pass null to let the user pick files in a dialog. */
  sftpUpload(sessionId: string, remoteDir: string, localPaths: string[] | null): Promise<Result>
  /** Downloads the file to a temp folder, opens it in the editor (empty = Windows default) and uploads every save. */
  sftpEditLocal(sessionId: string, remote: string, editor: string, line?: number, col?: number): Promise<Result>
  /** Clickable paths (0.30.0): whether each path exists and is a folder. Remote paths may start with "~/"; the answer has the home folder filled in. */
  linkStat(sessionId: string, paths: string[]): Promise<Array<{ kind: 'dir' | 'file' | 'none'; path: string }>>
  linkStatLocal(paths: string[]): Promise<Array<{ kind: 'dir' | 'file' | 'none'; path: string }>>
  /** A click on a local path: a folder opens in Explorer, a file in the editor (or is shown in its folder). Never executes anything. */
  linkOpenLocal(path: string, editor: string, line?: number, col?: number): Promise<Result>
  /** Logs one of three fixed sentences ("folder", "edit", "missing"); nothing else can be logged from a link. */
  linkLog(what: 'folder' | 'edit' | 'missing'): void
  /** Progress of edited files: "Uploaded x 14:02", failures, conflicts. */
  onSftpEditStatus(cb: (sessionId: string, text: string) => void): void
  pickEditor(current: string): Promise<string | null>
  sftpMkdir(sessionId: string, remote: string): Promise<Result>
  sftpDelete(sessionId: string, remote: string, dir: boolean): Promise<Result>
  onSftpProgress(cb: (sessionId: string, text: string) => void): void
  /** Disk path of a file dropped onto the window. */
  pathForFile(file: File): string

  onPrompt(cb: (req: PromptRequest) => void): void
  answerPrompt(id: string, answers: string[] | null, save?: boolean): void
  /** A short note from the main process about a session (e.g. a password that was saved); shown like any notice. */
  onSessionNote(cb: (sessionId: string, text: string) => void): void

  clipboardRead(): Promise<string>
  clipboardWrite(text: string): void
  openExternal(url: string): void

  xStatus(): Promise<XStatus>
  xStart(): Promise<XStatus>
  xLocate(): Promise<XStatus>
  onXStatus(cb: (status: XStatus) => void): void

  toggleFullScreen(): void
  onFullScreen(cb: (on: boolean) => void): void

  /**
   * Moving a tab to another window (see windows.ts). Step 1: the main process starts holding back
   * the session's messages and sends `onMoveFence` back, so everything sent earlier has arrived.
   */
  moveBegin(moveId: string, sessionId: string, target: MoveTarget): Promise<Result>
  onMoveFence(cb: (moveId: string) => void): void
  /** Step 2: hands over the tab's state (null cancels). Resolves once the other window has the tab, or says why not. */
  moveCommit(moveId: string, snapshot: TabSnapshot | null): Promise<Result>
  /** The receiving side: a tab arrives, and the answer says it is ready for the session's output. */
  onTabAdopt(cb: (adopt: TabAdopt) => void): void
  tabAdopted(moveId: string, ok: boolean): void
  /** The windows that exist, sent whenever they change. */
  onWindows(cb: (list: WindowInfo[]) => void): void
  /** A detached window is being closed with tabs in it: move them to the main window, then call closeWindow. */
  onEvict(cb: () => void): void
  /** The page has loaded and can receive tabs. */
  windowReady(): void
  closeWindow(): void
  /** Hosts, folders, snippets or macros were changed in another window. */
  onDataChanged(cb: () => void): void

  /** Timers live in the main process; every window shows the same ones. */
  timersList(): Promise<TimersSnapshot>
  /** Adds a timer and starts it. The message of a successful result is the new id; a failure says what is wrong with the input. */
  timersAdd(spec: TimerSpec): Promise<Result>
  timersAct(id: string, action: TimerAction, arg?: TimerArg): Promise<Result>
  /** Any timer changed (also sent after every action, to the window that made it too). */
  onTimers(cb: (snapshot: TimersSnapshot) => void): void
  /** Only the main window gets this: play or stop the alarm beep. */
  onTimerRing(cb: (ring: TimerRing) => void): void
  /** A timer notification was clicked: show the timer panel. */
  onTimersOpen(cb: () => void): void
  /** The alarm pop-up setting of the Settings dialog; the main process keeps it (it opens the pop-up, also before any page has loaded). */
  timersConfig(config: { popup: boolean }): void
  /** The alarm pop-up's "Open timers": shows the main window with the timer panel. */
  timersOpenPanel(): void
  /** The alarm pop-up reports the height its content needs (px), so the window can fit it. The first report shows the window. */
  alarmResize(height: number): void

  /** The timesheet settings, sent whenever the settings change (the main process keeps them: it writes the files and shows the reminder). */
  timesheetConfig(config: TimesheetConfig): void
  timesheetDefaultFolder(): Promise<string>
  timesheetPickFolder(current: string): Promise<string | null>
  /** Opens the timesheet folder in Explorer (creating it first). */
  timesheetOpenFolder(): Promise<void>
  /** Adds a line by hand. The message of a successful result says where it went. */
  timesheetAddEntry(entry: TimesheetEntry): Promise<Result>
  /** Builds the summary of a week, writes it next to the week file and copies it to the clipboard. */
  timesheetSummary(week: 'this' | 'last'): Promise<TimesheetSummary>
  /** The Friday reminder was clicked: show the timer panel with this week's summary. */
  onTimesheetSummary(cb: () => void): void
  /** A message for the toast (a failed write). */
  onTimesheetNotice(cb: (message: string) => void): void

  /** The "When TermBridge starts" setting; the main process keeps a copy (it decides what to do before any page has loaded). */
  sessionConfig(config: { restore: RestoreMode }): void
  /** This window's tabs and layout, sent after every change (the main process records them, see shared/session.ts). */
  sessionReport(report: WindowReport): void
  /** The main window only: the last session can be reopened (`tabs` of them, `skipped` quick-connect tabs that cannot be). */
  onSessionOffer(cb: (offer: SessionOffer) => void): void
  /** "Reopen" on the offer bar. */
  sessionReopen(): Promise<Result>
  /** "No" or the close button on the offer bar: forgets the last session. */
  sessionDismiss(): void
  /** Open these tabs (not connected yet), then connect them one at a time as `onSessionConnect` says. */
  onSessionRestore(cb: (request: RestoreRequest) => void): void
  /** Connect this restored tab now. */
  onSessionConnect(cb: (sessionId: string) => void): void

  /** This window's tabs (id and shown title), for the command palettes of the other windows. Sent after every change. */
  paletteTabs(list: PaletteTab[]): void
  /** The tabs of the OTHER windows. */
  paletteOtherTabs(): Promise<PaletteTab[]>
  /** Bring window `windowId` to the front and show its tab `tabId`. */
  paletteGoto(windowId: number, tabId: string): void
  /** Another window's palette asked this window to show a tab. */
  onPaletteGoto(cb: (tabId: string) => void): void

  /** Checks for a newer version now (the "Check for updates…" entries). Never throws. */
  checkForUpdates(): Promise<UpdateCheck>
  /** Settings > "Check for updates automatically"; the main process keeps a copy (it runs the check). */
  updateConfig(config: { auto: boolean }): void
  /** The main window only: a newer version exists. */
  onUpdateAvailable(cb: (version: string) => void): void
  /** The release text of the version on the update bar, plain text. */
  updateNotes(): Promise<string>
  /** Opens the release page of that version in the browser. */
  updateDownload(): Promise<boolean>
  /** "Skip this version": the bar does not come back for it. */
  updateSkip(): void
  /** The main process wants a plain-text box shown (licence texts). */
  onShowText(cb: (title: string, text: string) => void): void
}

/** A tab as another window's command palette lists it. */
export interface PaletteTab {
  id: string
  title: string
  /** Set by the main process for the tabs of other windows. */
  windowId?: number
  windowLabel?: string
}

/** The offer bar's text: how many tabs can be reopened, and how many quick-connect tabs could not be kept. */
export interface SessionOffer {
  tabs: number
  skipped: number
}

/** The timesheet settings of the Settings dialog. */
export interface TimesheetConfig {
  /** Empty means Documents\TermBridge timesheets. */
  folder: string
  reminder: boolean
  /** 1 = Monday ... 7 = Sunday. */
  day: number
  /** "HH:MM". */
  time: string
}

/** The "Add entry" fields (see parseEntry in shared/timer-parse.ts). */
export interface TimesheetEntry {
  date: string
  start: string
  end: string
  length: string
  description: string
}

export interface TimesheetSummary {
  ok: boolean
  /** The error when not ok. */
  message: string
  text: string
  /** Name of the summary file written next to the week file. */
  fileName: string
}

// ---------------------------------------------------------------- timers

export type TimerKind = 'stopwatch' | 'countdown' | 'pomodoro'
/** `snoozed`: a countdown whose alarm was snoozed; it is running again towards its next ring. */
export type TimerState = 'idle' | 'running' | 'paused' | 'ringing' | 'snoozed' | 'done'
export type PomodoroPhase = 'work' | 'break' | 'long'

/**
 * One timer. The main process owns these (src/main/timers.ts); windows only display them.
 * Counting time is `accumulatedMs` plus, while the timer is running or snoozed, the time since
 * `runningSince`. `runningSince` is never stored: after a restart a running timer carries on
 * from `accumulatedMs`, so the time TermBridge was closed is not counted.
 */
export interface TimerInfo {
  id: string
  kind: TimerKind
  description: string
  state: TimerState
  createdAt: number
  /** When it was first started (epoch ms). */
  startedAt?: number
  accumulatedMs: number
  /** Epoch ms of the last start or resume; only while `running` or `snoozed`. */
  runningSince?: number
  /** Countdown by duration: the length set by the user, and the length of the current leg (a snooze shortens it). */
  durationMs?: number
  limitMs?: number
  /** Countdown to a clock time: the wall-clock moment it ends, and the text the user typed ("17:30"). */
  endAt?: number
  clock?: string
  /** Pomodoro: the phase, the work round (from 1), and the three lengths. */
  phase?: PomodoroPhase
  round?: number
  workMs?: number
  breakMs?: number
  longMs?: number
  /** Epoch ms when the alarm started ringing. */
  ringingSince?: number
  /** A clock-time countdown that ended while TermBridge was closed. */
  missed?: boolean
  /**
   * The open work segment of a running stopwatch or Pomodoro work phase (the timesheet): when it began (epoch ms), and the last time
   * the timer was saved. A segment still open at start-up means a crash. Cleared when the segment is written.
   */
  segmentStart?: number
  lastSeen?: number
}

/** All timers with the main process's clock, so windows can show them without clock skew. */
export interface TimersSnapshot {
  now: number
  timers: TimerInfo[]
}

export interface RecordStarted {
  ok: boolean
  message?: string
  id?: string
  /** Free bytes on the disk of the recordings folder, when known; `low` says it is little. */
  freeBytes?: number
  low?: boolean
}

export interface RecordEnded {
  ok: boolean
  message?: string
  id?: string
  bytes?: number
  ms?: number
  /** A recording that broke on the way but left a playable file: what went wrong. */
  partial?: string
}

/** What the panel's "add" area sends: the countdown and Pomodoro lengths are the text the user typed. */
export interface TimerSpec {
  kind: TimerKind
  description: string
  /** Countdown: "25m", "1h30m", "90s", "45" or a clock time such as "17:30". */
  countdown?: string
  /** Pomodoro lengths; empty means the default. */
  work?: string
  break?: string
  long?: string
}

export type TimerAction = 'start' | 'pause' | 'reset' | 'rename' | 'delete' | 'dismiss' | 'snooze' | 'next' | 'lengths'

/** Extra input for `rename` (description) and `lengths` (work, break, long). */
export interface TimerArg {
  description?: string
  work?: string
  break?: string
  long?: string
}

/** Sent to the main window to start or stop the alarm beep. `mute`: test mode, record instead of playing. */
export interface TimerRing {
  on: boolean
  mute: boolean
}

export const TIMER_MAX = 100
export const TIMER_MAX_DESC = 200
