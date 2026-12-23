import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { SerializeAddon } from '@xterm/addon-serialize'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import {
  DEFAULT_PORTS,
  isTerminalProtocol,
  type Api,
  type AuthType,
  type HostInfo,
  type HostInput,
  type ProfileInfo,
  type PromptField,
  type Protocol,
  SIGNALS,
  type Result,
  type SessionState,
  type Snippet,
  type MacroInfo,
  type MacroStep,
  MACRO_MAX_CHARS,
  MACRO_MAX_STEPS,
  type EventEntry,
  type LogOptions,
  type MobaScan,
  type MrngImportOptions,
  type MrngScan,
  MAIN_WINDOW,
  type MoveTarget,
  type DesktopSnapshot,
  type TabSnapshot,
  type TerminalSnapshot,
  type WindowInfo,
  type XStatus
} from '../../shared/types'
import { afterLoginSteps, type AfterStep } from '../../shared/after-login'
import { parseOsc7Report, ReportHost } from '../../shared/folder-report'
import { baseName, canMoveFolder, parentOf, planFolderMove, reparentCollapsed, withAncestors } from '../../shared/folder-move'
import { CUSTOM_SHELL, kindOfId, pickDefaultShell, shellLabel, distroOfId, type ShellInfo } from '../../shared/local-shell'
import {
  cdCommand,
  CD_MAX_WAIT_MS,
  CD_QUIET_MS,
  OSC7_BASH_LINE,
  SPLIT_CELLS,
  type RestoreRequest,
  type RestoreTab,
  type WindowReport
} from '../../shared/session'
import { effectiveUsername } from '../../shared/profiles'
import { BAUD_RATES, formatSerial, normalizePort, portLabel, tidySerial, type SerialControl, type SerialPortInfo } from '../../shared/serial'
import { tidyEnter, type EnterKey } from '../../shared/telnet'
import type { PaletteTab } from '../../shared/types'
import { RdpView, VncView, type DesktopView } from './desktop'
import { Recording, terminalSource, type FrameSource } from './recorder'
import { clockText, indicatorText, lowDiskText, RECORD_KEY, savedText, type RecordKind } from '../../shared/record'
import { FilesPanel } from './files'
import { FindBar } from './find'
import { colorValue, COLORS, defaultIconId, hostIcon, icon, ICON_CHEVRON, ICON_FOLDER, ICONS } from './icons'
import { loopbackPorts } from './links'
import { TermLinks, type LinkTarget } from './term-links'
import { showMenu, type MenuItem } from './menu'
import { initProfileManager, usedByText } from './profiles'
import { initPalette, type PaletteItem } from './palette'
import { initTimers } from './timers'
import { initTimesheet } from './timesheet'
import { describeQuick, parseQuick, type QuickTarget } from './quick'
import {
  defaults,
  SPLITS,
  type Split,
  FONT_MAX,
  FONT_MIN,
  fontStack,
  globalFont,
  keySequence,
  paintChrome,
  paintPanel,
  paintBar,
  paintTabHighlight,
  BAR_FIELDS,
  loadSettings,
  saveSettings,
  DETACH_KEY,
  MACRO_KEY,
  MULTI_KEY,
  SETTINGS_KEY,
  shortcutOf,
  shortcutProblem,
  xtermTheme,
  type Settings
} from './settings'
import { editColors, editFont } from './look-dialogs'
import { lookSummary, schemeOf, tidyColors, type TermColors, type TermFont } from '../../shared/look'
import { mix, tidyPanelColor } from '../../shared/chrome'
import type { Charset } from '../../shared/charset'
import { tidyIconSize, tidyMenuFont } from '../../shared/bar-size'
import { tabTitleOf, tidyTabTitle } from '../../shared/tab-title'
import { nextSort, type SortKey, type SortSpec } from '../../shared/file-sort'
import { clampFilesWidth, clampHostsWidth, FILES_DEFAULT, HOSTS_DEFAULT, linesOf, lineAt, gridTracks, moveLine, resetLine, type Line } from '../../shared/pane-size'
import { makeSplitter } from './splitter'
import { edgeLabel, paneNames, placeTab, splitForEdge, type Edge } from '../../shared/pane-place'
import { attachPaneDrag, type DropTarget, type PaneArea } from './pane-drag'
import { clampFloatRect, type DockSide, type FloatRect } from '../../shared/dock'
import { attachGrip, dockMenuItems, makeDockButton, makeResizeGrip, raiseOnPress, setFloatStyle } from './dock'
import './style.css'

declare global {
  interface Window {
    api: Api
  }
}

const api = window.api

// Errors in the page go to the event log, where they can be found afterwards.
window.addEventListener('error', (ev) => api.reportError(`${ev.message} (${(ev.filename || '').split('/').pop()}:${ev.lineno})`))
window.addEventListener('unhandledrejection', (ev) =>
  api.reportError(`Unhandled rejection: ${ev.reason instanceof Error ? (ev.reason.stack ?? ev.reason.message) : String(ev.reason)}`)
)
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

// The same page runs in the main window and in detached windows (tabs moved out of it). A
// detached window has no host list; its number comes from the address the main process loaded.
const pageQuery = new URLSearchParams(location.search)
const detached = pageQuery.get('window') === 'detached'
const windowNumber = detached ? Math.max(MAIN_WINDOW + 1, Number(pageQuery.get('n')) || MAIN_WINDOW + 1) : MAIN_WINDOW
if (detached) document.body.classList.add('detached')
/** The other windows, for the tab menu's "Move to window N". */
let otherWindows: WindowInfo[] = []

interface Tab {
  id: string
  host: HostInfo
  state: SessionState
  pane: HTMLElement
  tabEl: HTMLElement
  dot: HTMLElement
  /** A title the user gave this tab by hand ("Rename tab…"). Missing: the default, which follows the host (see tabTitle). */
  title?: string
  /** Colours this one tab was given by hand ("Tab colours…"): they beat the host's colours and the global ones. */
  colors?: TermColors
  /** The small colour mark in the tab, shown while `colors` is set. */
  colorMark?: HTMLElement
  /** The text of the tab in the tab bar. */
  label?: HTMLElement
  /** Terminal tabs (SSH) have these. */
  term?: Terminal
  fit?: FitAddon
  files?: FilesPanel
  find?: FindBar
  serialize?: SerializeAddon
  /** The tab is being handed to another window: it stays as it is until that has happened. */
  moving?: boolean
  /** The "REC" marker in the tab, and the file the session is being logged to (undefined when not logging). */
  rec?: HTMLElement
  logFile?: string
  /** The "MACRO" marker in the tab: shown while recording or replaying a macro. */
  macroMark?: HTMLElement
  /** Set while this tab records everything it sends to its session (see "macros" below). */
  macroRec?: { steps: MacroStep[]; chars: number; last: number }
  /** Set while a macro is being replayed into this tab. */
  macroPlay?: { id: string; name: string; timer?: number; wake?: () => void }
  /** True while xterm handles a real user input event of this tab, so its onData is the user's and not a reply. */
  userInput?: boolean
  /** Remote desktop tabs (VNC, RDP) have this instead. */
  view?: DesktopView
  /** The folder the shell last reported with OSC 7 (kept in the session record). */
  cwd?: string
  /** Links in the terminal text (OSC 8, file paths): the one under the pointer is `links.hovered`. */
  links?: TermLinks
  /** A tab reopened from the last session: the folder to return to, once, on its first connect (see "after the prompt"). */
  restoreCwd?: string
  /** What the tab types once its prompt is up, one step at a time; dropped when the user types first. */
  after?: { steps: AfterStep[]; lastOutput: number; sentLogin: boolean; timer?: number }
  /** SSH tabs: the file panel follows the terminal's folder (see "following the terminal"). */
  fol?: FolderFollow
  /** The character set last told to the session (so a change is sent once). */
  charset?: Charset
  /** Typing in several tabs: this tab is ticked (it gets what is typed in the other ticked tabs, and its typing goes to them). */
  multiTick?: boolean
  multiBox?: HTMLInputElement
  /** COM port tabs: the control lines as last set from the menu (both are asserted when the port opens; RTS is the hardware's under RTS/CTS flow control). */
  dtr?: boolean
  rts?: boolean
  /** Split view: the handle at the top of the pane (it shows on hover; drag it onto another pane to swap them) and the title in it. */
  handle?: HTMLElement
  handleLabel?: HTMLElement
  /** A missing or blocked helper program ended this tab: the bar with "Open the folder" shows while the tab is closed. */
  helper?: boolean
  helperBar?: HTMLElement
  /** Video recording of this tab (0.29.0): set while it is being recorded. `videoBusy`: it is starting. */
  video?: VideoState
  videoBusy?: boolean
  /** The red "REC 0:42" in the tab. */
  vmark?: HTMLElement
}

/** What a tab being recorded as a video shows: the recording, and the badge in the pane. */
interface VideoState {
  rec: Recording
  badge: HTMLElement
  time: HTMLElement
  pause: HTMLButtonElement
  kind: RecordKind
}

/**
 * What an SSH tab knows about its shell's folder reports. `follow`: the file panel goes where the shell goes (the tab's own switch, from the
 * Settings default). `watch` remembers the host name of the first report after login, so reports from another machine are ignored.
 * `setup`: whether the hook line was typed ('pending' until the prompt is up and the server answered).
 */
interface FolderFollow {
  follow: boolean
  watch: ReportHost
  /** A report from the shell itself (the hook, or the user's own .bashrc) has arrived. */
  seen: boolean
  setup: 'pending' | 'done' | 'skipped' | 'unsupported'
  /** The last report came from another machine: following is paused. */
  paused: boolean
  timer?: number
}

function protocolOf(h: HostInfo): Protocol {
  return h.protocol ?? 'ssh'
}

/** A host that opens a terminal tab: SSH, Telnet, a COM port, or a shell on this PC. */
function isTerminalHost(h: HostInfo): boolean {
  return isTerminalProtocol(protocolOf(h))
}

/** A shell on this PC (no connection, no file panel, no port forwarding). */
function isLocalHost(h: HostInfo): boolean {
  return protocolOf(h) === 'local'
}

function isSerialHost(h: HostInfo): boolean {
  return protocolOf(h) === 'serial'
}

/** Only SSH has a file panel, port forwarding, remote link opening and SSH signals. */
function isSshHost(h: HostInfo): boolean {
  return protocolOf(h) === 'ssh'
}

/** Hosts with no sign-in of their own to share: a shell on this PC and a COM port. */
function hasNoSignIn(h: HostInfo): boolean {
  return isLocalHost(h) || isSerialHost(h)
}

/** Whether a reopened tab may type `cd` to return to its last folder: SSH (a Linux shell) and the shells that report a Unix path (Git Bash, WSL). */
function canRestoreFolder(h: HostInfo): boolean {
  if (protocolOf(h) === 'telnet' || isSerialHost(h)) return false
  if (!isLocalHost(h)) return true
  return h.shell === 'gitbash' || !!h.shell?.startsWith('wsl:')
}

/** The name a tab shows: the title set by hand, else the host's Tab title, else the host name. */
function tabTitle(tab: Tab): string {
  return tabTitleOf(tab.title, tab.host)
}

/** Puts the tab's title on screen after it changed (the label, the window title, the typing-in-several-tabs checkbox) and into the session record. */
function showTitle(tab: Tab): void {
  if (tab.label) tab.label.textContent = tabTitle(tab)
  if (tab.handleLabel) tab.handleLabel.textContent = tabTitle(tab)
  // The tooltip always names the host, so a renamed tab can still be told apart.
  tab.tabEl.title = hostAddress(tab.host) === tab.host.name ? tab.host.name : `${tab.host.name}\n${hostAddress(tab.host)}`
  tab.multiBox?.setAttribute('aria-label', `Type in ${tabTitle(tab)} together with the other ticked tabs`)
  if (tab === active) updateTitle()
  reportSoon()
}

/** "Rename tab…": asks for a title for this one tab; empty goes back to the default. */
async function renameTab(tab: Tab): Promise<void> {
  const answers = await ask('Rename tab', 'Empty = the default name of this host.', [{ label: 'Title', secret: false, value: tabTitle(tab) }])
  if (!answers || !tabs.includes(tab)) return
  tab.title = tidyTabTitle(answers[0]) || undefined
  showTitle(tab)
}

/** Gives one open tab colours of its own (or, with undefined, takes them off): terminal, pane, file panel and the mark in the tab. */
function setTabColors(tab: Tab, colors: TermColors | undefined): void {
  tab.colors = colors
  showTabColors(tab)
  applyTo(tab)
  reportSoon()
}

/** The small mark in the tab: the tab's own background colour, ringed in its text colour. */
function showTabColors(tab: Tab): void {
  const mark = tab.colorMark
  if (!mark) return
  mark.hidden = !tab.colors
  if (tab.colors) {
    mark.style.background = tab.colors.background
    mark.style.borderColor = tab.colors.foreground
    mark.title = 'This tab has its own colours'
  }
}

/** "Tab colours…": the colours dialog for this open tab only. It starts on the host's colours (the host's own, else the global ones). Not saved to the host. */
async function tabColors(tab: Tab): Promise<void> {
  if (!tab.term) return
  const inherited = colorsOf(tab.host)
  const r = await editColors({
    title: 'Colours for this tab',
    current: tab.colors ?? inherited,
    schemes: settings.schemes,
    host: { global: inherited, own: !!tab.colors },
    inheritLabel: "Use the host's colours",
    askName
  })
  if (!r) return
  if (JSON.stringify(r.schemes) !== JSON.stringify(settings.schemes)) changeSettings({ schemes: r.schemes })
  if (tabs.includes(tab)) setTabColors(tab, r.colors ? tidyColors(r.colors) : undefined)
}

/** What takes the keyboard by itself when it is clicked: a click anywhere else in a terminal pane goes to the terminal (see addTab). */
const TAKES_FOCUS = '.xterm, input, textarea, select, button, a, [contenteditable], .splitter'

/** Gives a tab the keyboard: its terminal, or its remote desktop. */
function focusTab(tab: Tab | undefined): void {
  if (tab?.term) tab.term.focus()
  else tab?.view?.focus()
}

const tabs: Tab[] = []
// The tabs currently visible in cells, in cell order. `active` (the focused tab) is always one of them.
let shown: Tab[] = []
let active: Tab | undefined
let hosts: HostInfo[] = []
/** Password profiles (never with a password: only whether one is saved). */
let profiles: ProfileInfo[] = []
/** Folders made with "New folder"; they show even while no host is in them. */
let folders: string[] = []
/** Saved commands (the Snippets menu). */
let snippets: Snippet[] = []
/** Saved macros (recorded input), without their steps. */
let macros: MacroInfo[] = []
let settings: Settings = loadSettings()
// A detached window starts with one pane whatever the main window has: it holds the tabs moved into it.
if (detached) settings.split = 'single'
// Before the first paint, so a light scheme never flashes the dark window.
paintChrome(document.documentElement, settings.colors)
paintPanel($('sidebar'), settings.hostsBg, settings.colors.foreground)
paintBar(document.documentElement, settings)
paintTabHighlight(document.documentElement, settings)
paintSizes()
/** The settings as they were when the Settings dialog opened; null while it is closed. Cancel goes back to them. */
let settingsOnOpen: Settings | null = null
/**
 * Saves the settings for every window (localStorage is shared). While Settings is open, the toolbar, icon and menu
 * font choices are only a preview here: the saved (and so the other windows') values stay until Done.
 */
const persist = (): void => {
  const out = { ...settings }
  if (settingsOnOpen) {
    const keep = out as unknown as Record<string, unknown>
    for (const k of BAR_FIELDS) keep[k] = settingsOnOpen[k]
  }
  saveSettings(out, detached)
}
let fullScreen = false
/** Ids of quick-connect hosts: they exist in memory only, so their tabs offer "Save as host…". */
const temporaryIds = new Set<string>()
/** Typing in several tabs is on in this window (see "typing in several tabs"). */
let multiOn = false
/** Set while a paste is being copied tab by tab, so the first tab's raw bytes are not copied as well. */
let mirrorOff = false

// ---------------------------------------------------------------- notices

let noticeTimer: number | undefined
function notice(text: string): void {
  // The toast is for when the sidebar (and so #notice) is hidden.
  $('notice').textContent = text
  $('toast').textContent = text
  $('toast').classList.add('show')
  window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => {
    $('notice').textContent = ''
    $('toast').textContent = ''
    $('toast').classList.remove('show')
  }, 6000)
}

/** Forwards `port` to the remote host for `tab`; a thrown IPC error becomes a failed Result. */
async function forwardPort(tab: Tab, port: number): Promise<Result> {
  try {
    return await api.forwardLocal(tab.id, port)
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/** The last link sent to the browser: one action must never open it twice (a double delivery of the same click, a program that asks twice). */
let lastOpened: { uri: string; at: number; relay: boolean } = { uri: '', at: 0, relay: false }
/** Two clicks on the same link: a deliberate second click opens again after this. */
const SAME_LINK_MS = 800
/** When a remote program's request (the open-url relay, which can arrive late over SSH) and a click, or two requests, name the same link. */
const SAME_LINK_RELAY_MS = 5000

/** Opens a link in the system browser, first forwarding any local ports it will redirect back to. */
async function openLink(tab: Tab, uri: string, relay = false): Promise<void> {
  const now = Date.now()
  // The relay hands over the address as the URL parser writes it (a trailing slash, escapes), so compare in that form.
  let key = uri
  try {
    key = new URL(uri).href
  } catch {
    // not a URL: compared as written
  }
  if (key === lastOpened.uri && now - lastOpened.at < (relay || lastOpened.relay ? SAME_LINK_RELAY_MS : SAME_LINK_MS)) return
  lastOpened = { uri: key, at: now, relay }
  // A local terminal has no remote host to forward to: the link just opens.
  const ports = tab.state === 'connected' && isSshHost(tab.host) ? loopbackPorts(uri) : []
  const failures: string[] = []
  for (const port of ports) {
    const r = await forwardPort(tab, port)
    if (!r.ok) failures.push(`port ${port} could not be forwarded: ${r.message}`)
  }
  api.openExternal(uri)
  if (failures.length) notice(`Link opened, but ${failures.join('; ')}`)
  else if (ports.length) {
    const list = ports.join(', ')
    notice(`Sign-in link opened. Port${ports.length > 1 ? 's' : ''} ${list} on this PC now reach${ports.length > 1 ? '' : 'es'} the remote host.`)
  }
}

// A remote program (via ~/.termbridge/open-url) asked for a browser: open the link here.
api.onOpenUrl((id, url) => {
  const tab = tabs.find((t) => t.id === id)
  if (!tab) return
  notice('Opening a link requested by the remote host.')
  void openLink(tab, url, true)
})

// ---------------------------------------------------------------- links in the terminal text (0.30.0)

const remoteDir = (p: string): string => p.replace(/\/[^/]*$/, '') || '/'

/** The file panel goes to a folder (and marks `pick`, a file in it). It is opened first when it was closed. */
async function showInPanel(tab: Tab, dir: string, pick?: string): Promise<void> {
  const files = tab.files
  if (!files) return
  if (!files.visible) {
    if (active === tab) toggleFiles()
    else files.toggle()
  }
  const ok = await files.reveal(dir, pick)
  api.linkLog(ok ? 'folder' : 'missing')
  if (!ok) notice('That folder could not be opened here (it is gone, or there is no permission).')
}

/** Ctrl+click on a link, or "Open" in its menu. A web address goes to the browser; a path to the file panel or the editor. Nothing is ever run. */
function linkOpen(tab: Tab, t: LinkTarget): void {
  if (t.kind === 'url') return void openLink(tab, t.url ?? t.text)
  const path = t.path
  if (!path) return
  if (isSshHost(tab.host)) {
    if (t.kind === 'dir') return void showInPanel(tab, path)
    void tab.files?.editAt(path, t.line, t.col).then((r) => {
      if (r.ok) api.linkLog('edit')
      else if (/no such file|not found/i.test(r.message)) api.linkLog('missing')
      if (!r.ok && r.message) notice(r.message)
    })
    return
  }
  if (isLocalHost(tab.host)) {
    void api.linkOpenLocal(path, settings.editorPath.trim(), t.line, t.col).then((r) => {
      if (r.message) notice(r.message)
    })
  }
}

/** The items a right-click on a link adds to the terminal menu. */
function linkItems(tab: Tab, t: LinkTarget): MenuItem[] {
  const ssh = isSshHost(tab.host)
  const open = t.kind === 'url' ? 'Open link' : t.kind === 'dir' ? 'Open folder' : ssh || settings.editorPath.trim() ? 'Edit file' : 'Show file in its folder'
  const items: MenuItem[] = [
    { label: open, hint: 'Ctrl+click', action: () => linkOpen(tab, t) },
    { label: t.kind === 'url' ? 'Copy link' : 'Copy path', action: () => api.clipboardWrite(t.text) }
  ]
  if (ssh && t.path) {
    const path = t.path
    items.push({ label: 'Show in file panel', action: () => void (t.kind === 'dir' ? showInPanel(tab, path) : showInPanel(tab, remoteDir(path), path)) })
    if (t.kind === 'dir') {
      items.push({
        label: 'Go to this folder in the terminal',
        action: () => {
          const why = goToFolder(tab, path)
          if (why) notice(why)
        }
      })
    }
  }
  return items
}

/** The right-click "Forward a port" item: asks for a port and forwards it. */
async function forwardPrompt(tab: Tab): Promise<void> {
  const answer = await ask('Forward a port', `Make a port on this PC reach the same port on ${tab.host.name}.`, [{ label: 'Port (1024-65535)', secret: false }])
  if (!answer) return
  const text = answer[0].trim()
  const port = /^\d+$/.test(text) ? Number(text) : NaN
  if (!(port >= 1024 && port <= 65535)) return notice('Enter a port number from 1024 to 65535.')
  const r = await forwardPort(tab, port)
  notice(r.ok ? `Port ${port} on this PC now reaches the remote host.` : `Port ${port} could not be forwarded: ${r.message}`)
}

// ---------------------------------------------------------------- prompts

const promptDialog = $<HTMLDialogElement>('prompt-dialog')
let promptQueue: Promise<unknown> = Promise.resolve()

/** Shows a modal asking for one or more values. Requests are queued, never stacked. */
function ask(title: string, message: string, fields: PromptField[]): Promise<string[] | null> {
  return askSave(title, message, fields).then((r) => r?.answers ?? null)
}

/** Like `ask`, with an optional tick box (unticked at first) under the fields; also says whether it was ticked. */
function askSave(title: string, message: string, fields: PromptField[], saveLabel?: string): Promise<{ answers: string[]; save: boolean } | null> {
  const run = (): Promise<{ answers: string[]; save: boolean } | null> =>
    new Promise((resolve) => {
      $('prompt-title').textContent = title
      $('prompt-message').textContent = message
      $('prompt-save-row').hidden = !saveLabel
      $('prompt-save-label').textContent = saveLabel ?? ''
      $<HTMLInputElement>('prompt-save').checked = false
      const box = $('prompt-fields')
      box.replaceChildren()
      const inputs = fields.map((f) => {
        const label = document.createElement('label')
        label.textContent = f.label
        let input: HTMLInputElement | HTMLSelectElement
        if (f.choices) {
          // A pick-list: the answer is the value of the chosen entry.
          input = document.createElement('select')
          for (const c of f.choices) input.append(new Option(c.label, c.value))
          input.value = f.value ?? f.choices[0]?.value ?? ''
        } else {
          input = document.createElement('input')
          input.type = f.secret ? 'password' : 'text'
          input.autocomplete = 'off'
          if (f.value) input.value = f.value
        }
        label.append(input)
        box.append(label)
        return input
      })
      let result: { answers: string[]; save: boolean } | null = null
      const form = $<HTMLFormElement>('prompt-form')
      form.onsubmit = () => {
        result = { answers: inputs.map((i) => i.value), save: !!saveLabel && $<HTMLInputElement>('prompt-save').checked }
      }
      $('prompt-cancel').onclick = () => promptDialog.close()
      promptDialog.onclose = () => {
        resolve(result)
        focusTab(active)
      }
      promptDialog.showModal()
      inputs[0]?.focus()
      if (inputs[0] instanceof HTMLInputElement) inputs[0].select()
    })
  const next = promptQueue.then(run)
  promptQueue = next.catch(() => null)
  return next
}

api.onPrompt((req) => {
  void askSave(req.title, req.message, req.fields, req.save).then((r) => api.answerPrompt(req.id, r?.answers ?? null, r?.save))
})
// The main process says where a password it was told to keep went ("Saved to profile ...").
api.onSessionNote((_id, text) => notice(text))
// Sent just before the tab closes with the helper program's message: the folder button shows with it (setState).
api.onSessionHelper((id) => {
  const tab = tabs.find((t) => t.id === id)
  if (tab) tab.helper = true
})

// ---------------------------------------------------------------- terminals

async function paste(tab: Tab, term: Terminal): Promise<void> {
  pasteText(tab, term, await api.clipboardRead())
}

/**
 * Pastes `text` into the tab, and into the other ticked tabs when typing in several tabs is on. Each terminal
 * does its own paste, so each applies its own bracketed-paste mode (an editor in one tab, a plain shell in another).
 */
function pasteText(tab: Tab, term: Terminal, text: string): void {
  // term.paste honours bracketed-paste mode, so editors on the remote side see one paste.
  if (!text) return
  userTyped(tab)
  // xterm emits the paste synchronously: it is the user's. The copies are made below, one terminal at a time.
  tab.userInput = true
  mirrorOff = true
  try {
    term.paste(text)
  } finally {
    tab.userInput = false
    mirrorOff = false
  }
  for (const other of multiOthers(tab)) {
    tookOver(other)
    other.term?.paste(text)
  }
}

/** The whole buffer, scrollback included, as plain text: wrapped rows are one line again and trailing blank lines are dropped. */
function bufferText(term: Terminal): string[] {
  const buf = term.buffer.active
  const lines: string[] = []
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i)
    if (!line) continue
    // A row that continues on the next one keeps its trailing spaces: they are part of the text.
    const continues = buf.getLine(i + 1)?.isWrapped === true
    const text = line.translateToString(!continues)
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text
    else lines.push(text)
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function copyAllOutput(term: Terminal): void {
  const lines = bufferText(term)
  api.clipboardWrite(lines.join('\n'))
  notice(`Copied ${lines.length} line${lines.length === 1 ? '' : 's'}`)
}

/** A COM port tab: send a break, or switch DTR or RTS (they are asserted when the port opens). A refusal is shown like any notice. */
async function serialControl(tab: Tab, control: SerialControl, on?: boolean): Promise<void> {
  if (control === 'dtr') tab.dtr = on
  if (control === 'rts') tab.rts = on
  try {
    const r = await api.serialControl(tab.id, control, on)
    if (!r.ok && r.message) notice(r.message)
  } catch (err) {
    notice(err instanceof Error ? err.message : String(err))
  }
}

/** Clears what the screen and its scrollback show (the device is not told). */
function clearScreen(term: Terminal): void {
  term.write('\x1b[2J\x1b[3J\x1b[H')
}

/** The extra entries of a COM port tab's menu. */
function serialItems(tab: Tab): MenuItem[] {
  const ready = tab.state === 'connected'
  const dtr = tab.dtr !== false
  const rts = tab.rts !== false
  return [
    { label: 'Send Break (250 ms)', disabled: !ready, action: () => void serialControl(tab, 'break') },
    { label: dtr ? 'Turn DTR off' : 'Turn DTR on', disabled: !ready, action: () => void serialControl(tab, 'dtr', !dtr) },
    { label: rts ? 'Turn RTS off' : 'Turn RTS on', disabled: !ready, action: () => void serialControl(tab, 'rts', !rts) },
    { label: 'Clear screen', action: () => tab.term && clearScreen(tab.term) }
  ]
}

/** Clears a garbled terminal, then nudges the remote window size so full-screen programs redraw. */
function resetTerminal(tab: Tab, term: Terminal): void {
  term.reset()
  if (tab.state === 'connected' && term.cols > 1) {
    // Shrinking by one column and back makes the remote side send SIGWINCH twice.
    api.resize(tab.id, term.cols - 1, term.rows)
    window.setTimeout(() => {
      if (tab.state === 'connected') api.resize(tab.id, term.cols, term.rows)
    }, 150)
  }
  notice('Terminal reset. Press Enter if no prompt shows.')
}

async function sendSignal(tab: Tab, name: string): Promise<void> {
  const r = await api.signal(tab.id, name)
  notice(
    r.ok
      ? `Sent ${name} to the remote program. Some servers ignore this; if nothing happens, use Ctrl+C or kill the process.`
      : `Could not send ${name}: ${r.message}`
  )
}

function signalMenu(tab: Tab, x: number, y: number): void {
  // The control characters go through the shell's terminal, so they work on every server.
  const key = (label: string, seq: string): MenuItem => ({
    label,
    action: () => {
      userTyped(tab)
      sendInput(tab, seq, false, true)
    }
  })
  showMenu(
    x,
    y,
    [
      key('INT (Ctrl+C)', '\x03'),
      key('QUIT (Ctrl+\\)', '\x1c'),
      key('TSTP (Ctrl+Z)', '\x1a'),
      // The other signals are an SSH request; a local terminal has no one to deliver them.
      ...(!isSshHost(tab.host) ? [] : [{ separator: true } as MenuItem, ...SIGNALS.map((name): MenuItem => ({ label: name, action: () => void sendSignal(tab, name) }))])
    ],
    () => {
      if (!document.querySelector('dialog[open]')) focusTab(active)
    }
  )
}

// ---------------------------------------------------------------- snippets

/** Types a snippet into a terminal: line breaks are Enter, so each line runs. Not a paste. */
function sendSnippet(tab: Tab, s: Snippet): void {
  if (tab.state !== 'connected') return
  userTyped(tab)
  sendInput(tab, s.text.replace(/\r\n|\n|\r/g, '\r') + (s.enter ? '\r' : ''), false, true)
}

function snippetItems(tab: Tab | undefined): MenuItem[] {
  const usable = !!tab?.term && tab.state === 'connected'
  const mine = snippets
    .filter((s) => !s.hostId || s.hostId === tab?.host.id)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
  const idle = usable && !tab?.macroRec && !tab?.macroPlay
  return [
    ...(mine.length
      ? mine.map((s): MenuItem => ({ label: s.name, hint: s.hostId ? tab?.host.name : undefined, disabled: !usable, action: () => tab && sendSnippet(tab, s) }))
      : [{ label: 'No snippets yet', disabled: true }]),
    ...(macros.length || tab?.macroPlay
      ? [
          { separator: true },
          { label: 'Macros', disabled: true },
          ...(tab?.macroPlay ? [{ label: 'Stop macro', hint: MACRO_KEY, action: () => tab && stopReplay(tab, 'Macro stopped.') }] : []),
          ...macros.map((m): MenuItem => ({ label: m.name, hint: `${m.steps} step${m.steps === 1 ? '' : 's'}`, disabled: !idle, action: () => tab && void startReplay(tab, m) }))
        ]
      : []),
    { separator: true },
    { label: 'Manage snippets…', action: openSnippets }
  ]
}

function snippetMenu(x: number, y: number): void {
  showMenu(x, y, snippetItems(active), () => {
    if (!document.querySelector('dialog[open]')) focusTab(active)
  })
}

const snippetsDialog = $<HTMLDialogElement>('snippets-dialog')
const snList = $('sn-list')
const snName = $<HTMLInputElement>('sn-name')
const snText = $<HTMLTextAreaElement>('sn-text')
const snEnter = $<HTMLInputElement>('sn-enter')
const snHost = $<HTMLSelectElement>('sn-host')
const snDelete = $<HTMLButtonElement>('sn-delete')
const snStatus = $('sn-status')
/** The list being edited: nothing reaches the store until Save. */
let snDraft: Snippet[] = []
let snSelected = ''

const snCurrent = (): Snippet | undefined => snDraft.find((s) => s.id === snSelected)

function renderSnippetList(): void {
  snList.replaceChildren(
    ...snDraft.map((s) => {
      const li = document.createElement('li')
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = s.name.trim() || '(new snippet)'
      b.classList.toggle('sel', s.id === snSelected)
      b.addEventListener('click', () => {
        snSelected = s.id
        renderSnippetList()
        fillSnippetEditor()
      })
      li.append(b)
      return li
    })
  )
}

function fillSnippetEditor(): void {
  const s = snCurrent()
  for (const el of [snName, snText, snEnter, snHost, snDelete]) el.disabled = !s
  snName.value = s?.name ?? ''
  snText.value = s?.text ?? ''
  snEnter.checked = s?.enter ?? true
  snHost.value = s?.hostId ?? ''
  // A host that no longer exists falls back to "All hosts" on screen.
  if (snHost.value !== (s?.hostId ?? '')) snHost.value = ''
}

function openSnippets(): void {
  snDraft = snippets.map((s) => ({ ...s }))
  snSelected = snDraft[0]?.id ?? ''
  snHost.replaceChildren(new Option('All hosts', ''), ...hosts.filter(isTerminalHost).map((h) => new Option(h.name, h.id)))
  snStatus.textContent = ''
  renderSnippetList()
  fillSnippetEditor()
  renderMacroList()
  snippetsDialog.showModal()
}

snippetsDialog.addEventListener('close', () => focusTab(active))
$('sn-close').addEventListener('click', () => snippetsDialog.close())
$('sn-new').addEventListener('click', () => {
  const s: Snippet = { id: crypto.randomUUID(), name: '', text: '', enter: true }
  snDraft.push(s)
  snSelected = s.id
  snStatus.textContent = ''
  renderSnippetList()
  fillSnippetEditor()
  snName.focus()
})
snDelete.addEventListener('click', () => {
  const s = snCurrent()
  if (!s || !window.confirm(`Delete the snippet "${s.name.trim() || 'new snippet'}"?`)) return
  const i = snDraft.indexOf(s)
  snDraft.splice(i, 1)
  snSelected = (snDraft[i] ?? snDraft[i - 1])?.id ?? ''
  snStatus.textContent = 'Deleted. Save to keep this.'
  renderSnippetList()
  fillSnippetEditor()
})
snippetsDialog.addEventListener('input', () => {
  const s = snCurrent()
  if (!s) return
  s.name = snName.value
  s.text = snText.value
  s.enter = snEnter.checked
  s.hostId = snHost.value || undefined
  snStatus.textContent = ''
  renderSnippetList()
})
$('sn-save').addEventListener('click', async () => {
  const empty = snDraft.find((s) => !s.text.trim())
  if (empty) {
    snSelected = empty.id
    renderSnippetList()
    fillSnippetEditor()
    snStatus.textContent = 'A snippet needs some command text.'
    return
  }
  await api.saveSnippets(snDraft)
  snippets = await api.listSnippets()
  snDraft = snippets.map((s) => ({ ...s }))
  if (!snCurrent()) snSelected = snDraft[0]?.id ?? ''
  renderSnippetList()
  fillSnippetEditor()
  snStatus.textContent = 'Saved.'
})
$('snippets').addEventListener('click', () => {
  const r = $('snippets').getBoundingClientRect()
  snippetMenu(r.left, r.bottom + 2)
})

// ---------------------------------------------------------------- macros

// A macro is everything a terminal tab sent to its session while recording, with the pauses
// between the pieces. Every way input leaves a tab goes through sendInput, so recording sees
// typing, special keys, pastes, snippets and the signal menu's control keys alike. Replay sends
// the pieces straight to the session (not through sendInput, so it is never recorded).

/** A pause longer than this is replayed as this long, so a coffee break is not replayed. */
const MACRO_MAX_PAUSE = 2000

/** False when the user chose Ctrl+Shift+R as their full-screen key before it became the macro shortcut: that choice wins. */
function macroKeyFree(): boolean {
  return settings.fullScreenKey !== MACRO_KEY
}

const macroBusy = (tab: Tab): boolean => !!tab.macroRec || !!tab.macroPlay

/** Shows the tab's MACRO marker: orange dot while recording, a play sign while replaying. */
function showMacroMark(tab: Tab): void {
  const mark = tab.macroMark
  if (!mark) return
  const recording = !!tab.macroRec
  mark.hidden = !recording && !tab.macroPlay
  mark.classList.toggle('play', !recording)
  mark.textContent = recording ? '● MACRO' : '▶ MACRO'
  mark.title = recording
    ? `Recording a macro: everything this tab sends is captured, passwords included (${MACRO_KEY} to stop)`
    : tab.macroPlay
      ? `Replaying the macro "${tab.macroPlay.name}" (type, or ${MACRO_KEY}, to stop)`
      : ''
}

/**
 * Everything a terminal tab sends to its session goes through here. A recording takes what the
 * user did: input from a real key, text, IME or paste event (`tab.userInput` is set while xterm
 * handles one of those) and the explicit routes (`explicit`: special keys, snippets, signal keys).
 * xterm's own replies (cursor position, device attributes, focus events) and mouse reports reach
 * here too, and are sent on but never recorded: replayed later they would type garbage.
 */
function sendInput(tab: Tab, data: string, binary: boolean, explicit = false): void {
  const rec = tab.macroRec
  // A tab the user has typed in is left as it is: what it was going to type after the prompt is dropped.
  if (data && (explicit || tab.userInput)) dropAfterPrompt(tab)
  if (rec && data && (explicit || tab.userInput)) {
    if (rec.steps.length >= MACRO_MAX_STEPS || rec.chars + data.length > MACRO_MAX_CHARS) {
      // Stops and goes on to the name dialog; this piece is still sent to the session, but is not in the macro.
      void stopRecording(tab, true)
    } else {
      const now = performance.now()
      rec.steps.push({ d: rec.steps.length ? Math.round(now - rec.last) : 0, s: data, b: binary })
      rec.chars += data.length
      rec.last = now
    }
  }
  api.input(tab.id, data, binary)
  // Typing in several tabs: what the user types here goes to the other ticked tabs too (not replies, mouse reports or snippets).
  if (tab.userInput && !binary && data) mirrorInput(tab, data)
}

/** The user did something in the tab on their own: a replay running there stops (what they did still goes through). */
function userTyped(tab: Tab): void {
  if (tab.macroPlay) stopReplay(tab, 'Macro stopped: you typed in the tab.')
}

function startRecording(tab: Tab): void {
  if (!tab.term || tab.moving || macroBusy(tab)) return
  if (tab.state !== 'connected') return notice('Connect the tab before recording a macro.')
  tab.macroRec = { steps: [], chars: 0, last: performance.now() }
  showMacroMark(tab)
  notice(`Recording a macro. Everything you type in this tab is captured, passwords included. Stop with ${MACRO_KEY}.`)
}

/** Ends the recording and asks for a name; cancelling, or nothing recorded, discards it. */
async function stopRecording(tab: Tab, limit = false): Promise<void> {
  const rec = tab.macroRec
  if (!rec) return
  tab.macroRec = undefined
  showMacroMark(tab)
  if (!rec.steps.length) return notice('Nothing was recorded, so no macro was saved.')
  const total = rec.steps.reduce((sum, s) => sum + s.d, 0)
  const answer = await ask(
    'Save macro',
    `${limit ? 'The recording reached its size limit and was stopped. ' : ''}Everything typed in this tab while recording is in the macro, including any password typed at a prompt. It is stored encrypted on this PC. (${macroSummary({ id: '', name: '', steps: rec.steps.length, duration: total })})`,
    [{ label: 'Macro name', secret: false, value: `Macro ${macros.length + 1}` }]
  )
  if (!answer) return notice('Recording discarded.')
  const r = await api.saveMacro(answer[0], rec.steps)
  if (!r.ok) return notice(`The macro was not saved: ${r.message}`)
  macros = await api.listMacros()
  renderMacroList()
  notice(`Macro "${answer[0].trim() || 'Macro'}" saved. Replay it from the Snippets button or the command palette (Ctrl+K).`)
}

/** Ctrl+Shift+R and the menu item: starts or stops recording in the tab (while replaying: stops the replay). */
function toggleRecording(tab: Tab | undefined = active): void {
  if (!tab || tab.moving) return
  if (!tab.term) return notice('Macros can be recorded in SSH terminal tabs only.')
  if (tab.macroPlay) stopReplay(tab, 'Macro stopped.')
  else if (tab.macroRec) void stopRecording(tab)
  else startRecording(tab)
}

/** Replays a macro into a connected terminal tab, with the recorded pauses (each at most MACRO_MAX_PAUSE). */
async function startReplay(tab: Tab, info: MacroInfo): Promise<void> {
  if (!tab.term || tab.moving || macroBusy(tab)) return
  if (tab.state !== 'connected') return notice('Connect the tab before replaying a macro.')
  const play: NonNullable<Tab['macroPlay']> = { id: info.id, name: info.name }
  tab.macroPlay = play
  showMacroMark(tab)
  const steps = await api.getMacro(info.id)
  if (tab.macroPlay !== play) return // stopped while the steps were being fetched
  if (!steps) {
    stopReplay(tab, `The macro "${info.name}" could not be read (it may have been deleted, or saved on another PC).`)
    return
  }
  for (const step of steps) {
    const wait = Math.min(step.d, MACRO_MAX_PAUSE)
    if (wait > 0) {
      await new Promise<void>((resolve) => {
        play.wake = resolve
        play.timer = window.setTimeout(resolve, wait)
      })
    }
    if (tab.macroPlay !== play || tab.state !== 'connected' || !tabs.includes(tab)) return
    api.input(tab.id, step.s, step.b)
  }
  tab.macroPlay = undefined
  showMacroMark(tab)
  api.macroReplayed(info.id, tab.id)
  notice(`Macro "${info.name}" finished.`)
}

function stopReplay(tab: Tab, message?: string): void {
  const play = tab.macroPlay
  if (!play) return
  tab.macroPlay = undefined
  window.clearTimeout(play.timer)
  play.wake?.()
  showMacroMark(tab)
  if (message) notice(message)
}

/** The tab is going away or its session ended: a recording is thrown away and a replay stops. */
function dropMacros(tab: Tab, why: string): void {
  if (tab.macroRec) {
    tab.macroRec = undefined
    showMacroMark(tab)
    notice(`Recording discarded: ${why}.`)
  }
  stopReplay(tab, tab.macroPlay ? `Macro stopped: ${why}.` : undefined)
}

/** "12 steps, 8.4 s" for the lists: never the content. */
function macroSummary(m: MacroInfo): string {
  return `${m.steps} step${m.steps === 1 ? '' : 's'}, ${durationText(m.duration)}`
}

function durationText(ms: number): string {
  if (ms < 100) return 'under 1 s'
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`
}

// The macros in the "Manage snippets" dialog: rename and delete only, the content is never shown.
const mcList = $('mc-list')
const mcEmpty = $('mc-empty')

function renderMacroList(): void {
  mcEmpty.hidden = macros.length > 0
  mcList.replaceChildren(
    ...macros.map((m) => {
      const li = document.createElement('li')
      const name = document.createElement('span')
      name.className = 'mc-name'
      name.textContent = m.name
      const summary = document.createElement('span')
      summary.className = 'mc-sum'
      summary.textContent = macroSummary(m)
      const rename = document.createElement('button')
      rename.type = 'button'
      rename.textContent = 'Rename'
      rename.setAttribute('aria-label', `Rename macro ${m.name}`)
      rename.addEventListener('click', async () => {
        const answer = await ask('Rename macro', 'Only the name changes; the recorded steps stay as they are.', [{ label: 'Name', secret: false, value: m.name }])
        if (!answer) return
        const r = await api.renameMacro(m.id, answer[0])
        macros = await api.listMacros()
        renderMacroList()
        snStatus.textContent = r.ok ? 'Macro renamed.' : r.message
      })
      const del = document.createElement('button')
      del.type = 'button'
      del.textContent = 'Delete'
      del.setAttribute('aria-label', `Delete macro ${m.name}`)
      del.addEventListener('click', async () => {
        if (!window.confirm(`Delete the macro "${m.name}"?`)) return
        await api.deleteMacro(m.id)
        macros = await api.listMacros()
        renderMacroList()
        snStatus.textContent = 'Macro deleted.'
      })
      li.append(name, summary, rename, del)
      return li
    })
  )
}

function setState(tab: Tab, state: SessionState): void {
  tab.state = state
  // A session that ended stops its video and saves it.
  if (state === 'closed' && tab.video) void stopVideo(tab, 'session')
  if (tab === active) syncRecordButton()
  tab.dot.className = `dot ${state}`
  // The helper's folder button belongs to the closed tab that says why; trying again takes it away.
  if (state !== 'closed') tab.helper = false
  if (tab.helperBar) tab.helperBar.hidden = !(tab.helper && state === 'closed')
  if (multiOn) showMulti()
}

function connect(tab: Tab): void {
  if (tab.view) return tab.view.connect()
  if (!tab.term) return
  const h = tab.host
  setState(tab, 'connecting')
  const user = shownUser(h)
  if (isSerialHost(h)) tab.term.write(`\x1b[2mOpening ${h.serial?.port || 'the COM port'}…\x1b[0m\r\n`)
  else if (!isLocalHost(h)) tab.term.write(`\x1b[2mConnecting to ${user ? user + '@' : ''}${h.host}:${h.port}…\x1b[0m\r\n`)
  tab.dtr = tab.rts = undefined
  const charset = fontOf(h).charset
  tab.charset = charset
  void api.connect(tab.id, h.id, tab.term.cols, tab.term.rows, logOptions(), charset)
}

/** The logging settings, sent with every connect and start-logging call. */
function logOptions(): LogOptions {
  return { folder: settings.logFolder.trim(), timestamps: settings.logTimestamps }
}

async function startLogging(tab: Tab): Promise<void> {
  const r = await api.startLog(tab.id, logOptions())
  // An empty message is the user cancelling the save dialog; a started log announces itself.
  if (!r.ok && r.message) notice(r.message)
}

/** Shows or hides the tab's REC marker for the file it is logging to. */
function showRec(tab: Tab, file: string | undefined): void {
  tab.logFile = file
  if (tab.rec) {
    tab.rec.hidden = !file
    tab.rec.title = file ? `Logging to ${file}` : ''
  }
}

api.onLogging((id, file, note) => {
  const tab = tabs.find((t) => t.id === id)
  if (!tab) return
  showRec(tab, file ?? undefined)
  if (note) notice(note)
})

const CELLS = SPLIT_CELLS
const SPLIT_LABELS: Record<Split, string> = {
  single: 'Single pane',
  cols2: '2 columns',
  rows2: '2 rows',
  cols3: '3 columns',
  grid4: '4 (2 x 2 grid)'
}
let fillers: HTMLElement[] = []

/** Re-fits every visible terminal; hidden ones are fitted by their ResizeObserver when shown. */
function fitShown(): void {
  for (const t of shown) fitTab(t)
  // Remote desktops follow their pane: a hidden one must not keep drawing over the others.
  for (const t of tabs) t.view?.layout(shown.includes(t))
}

/** Brings the DOM in line with `shown` and `active`, then fits what is visible. */
function layout(): void {
  const mode: Split = tabs.length > 0 ? settings.split : 'single'
  const terms = $('terms')
  terms.className = `${mode === 'single' ? '' : 'grid '}split-${mode}${shown.length > 1 ? ' multi' : ''}`.trim()
  for (const t of tabs) {
    const i = shown.indexOf(t)
    t.pane.classList.toggle('shown', i >= 0)
    t.pane.classList.toggle('active', t === active)
    t.pane.style.order = String(i + 1)
    t.tabEl.classList.toggle('active', t === active)
    t.tabEl.classList.toggle('shown', i >= 0 && t !== active)
  }
  // Empty cells get a quiet placeholder so the dividers keep their shape.
  for (const f of fillers) f.remove()
  fillers = []
  if (mode !== 'single') {
    for (let i = shown.length; i < CELLS[mode]; i++) {
      const f = document.createElement('div')
      f.className = 'cell-empty'
      f.textContent = 'Open or click a tab to show it here'
      f.style.order = String(i + 1)
      terms.append(f)
      fillers.push(f)
    }
  }
  $('empty').hidden = tabs.length > 0
  $('toggle-files').classList.toggle('on', !!active?.files?.visible)
  $<HTMLButtonElement>('toggle-files').disabled = !active?.files
  $('split').classList.toggle('on', settings.split !== 'single')
  updateTitle()
  paintSplit(mode)
  fitShown()
  reportSoon()
}

// ---------------------------------------------------------------- dragged sizes

/** Writes the host list and file panel widths into the page (style.css reads them and keeps them inside their limits). */
function paintSizes(): void {
  const root = document.documentElement.style
  root.setProperty('--hosts-w', `${settings.hostsWidth}px`)
  root.setProperty('--files-w', `${settings.filesWidth}px`)
  paintDocks()
}

// ---------------------------------------------------------------- docked and floating panels

// A function declaration: the first applySettings runs before this part of the file is reached.
function fitToWindow(r: FloatRect): FloatRect {
  return clampFloatRect(r, window.innerWidth, window.innerHeight)
}

/** The host list and every file panel take the side (or the floating place) the settings say; a floating panel is kept inside the window. */
function paintDocks(): void {
  const body = document.body.classList
  body.toggle('hosts-right', settings.hostsDock === 'right')
  body.toggle('hosts-float', settings.hostsDock === 'float')
  setFloatStyle($('sidebar'), settings.hostsDock === 'float' ? fitToWindow(settings.hostsFloat) : null)
  for (const t of tabs) if (t.files) paintFilesDock(t.files.el)
}

function paintFilesDock(el: HTMLElement): void {
  el.classList.toggle('right', settings.filesDock === 'right')
  el.classList.toggle('floating', settings.filesDock === 'float')
  setFloatStyle(el, settings.filesDock === 'float' ? fitToWindow(settings.filesFloat) : null)
}
window.addEventListener('resize', paintDocks)

/** A panel was docked or floated: keep it, paint it, refit the terminals and remote desktops (a floating panel over a remote desktop makes it step aside, desktop.ts), and give the keyboard back. */
function dockChanged(): void {
  applySettings()
  fitShown()
  focusTab(active)
}

function dockHosts(side: DockSide, rect?: FloatRect): void {
  settings.hostsDock = side
  if (rect) settings.hostsFloat = rect
  dockChanged()
}

function dockFiles(side: DockSide, rect?: FloatRect): void {
  settings.filesDock = side
  if (rect) settings.filesFloat = rect
  dockChanged()
}

/** The menu of a panel's three-dot button. The keyboard goes back to the terminal when it closes (the choice itself does that too). */
function dockMenu(x: number, y: number, side: DockSide, set: (to: DockSide) => void): void {
  showMenu(x, y, dockMenuItems(side, set), () => {
    if (!document.querySelector('dialog[open]')) focusTab(active)
  })
}

/** The host list's header is its grip (drag it to a side or anywhere), with the three-dot menu; a floating list gets a resize grip. */
function addHostsDock(): void {
  const list = $('sidebar')
  const header = list.querySelector<HTMLElement>('header')!
  raiseOnPress(list, () => settings.hostsDock === 'float')
  header.title = 'Drag to move the host list: to the left or right edge to dock it, anywhere else to float it'
  header.querySelector('.row')?.insertBefore(
    makeDockButton('Host list position', (x, y) => dockMenu(x, y, settings.hostsDock, dockHosts)),
    $('hide-hosts')
  )
  attachGrip(header, {
    area: () => $('app').getBoundingClientRect(),
    floatRect: () => fitToWindow(settings.hostsFloat),
    floating: () => settings.hostsDock === 'float',
    preview: (r) => setFloatStyle(list, r),
    restore: () => paintDocks(),
    dock: (side) => dockHosts(side),
    float: (r) => dockHosts('float', r),
    end: () => focusTab(active)
  })
  list.append(
    makeResizeGrip({
      rect: () => fitToWindow(settings.hostsFloat),
      preview: (r) => setFloatStyle(list, r),
      commit: (r) => {
        settings.hostsFloat = r
        sizesChanged()
      },
      end: () => focusTab(active)
    })
  )
}
if (!detached) addHostsDock()

/** The grip bar at the top of a tab's file panel (drag it, or use the three dots), and the resize grip of a floating panel. */
function addFilesDock(pane: HTMLElement, el: HTMLElement): void {
  const bar = document.createElement('div')
  bar.className = 'dock-bar'
  bar.title = 'Drag to move the file panel: to the left or right edge of the tab to dock it, anywhere else to float it'
  const label = document.createElement('span')
  label.textContent = 'Files'
  bar.append(label, makeDockButton('File panel position', (x, y) => dockMenu(x, y, settings.filesDock, dockFiles)))
  attachGrip(bar, {
    area: () => pane.getBoundingClientRect(),
    floatRect: () => fitToWindow(settings.filesFloat),
    floating: () => settings.filesDock === 'float',
    preview: (r) => setFloatStyle(el, r),
    restore: () => paintDocks(),
    dock: (side) => dockFiles(side),
    float: (r) => dockFiles('float', r),
    end: () => focusTab(active)
  })
  raiseOnPress(el, () => settings.filesDock === 'float')
  el.prepend(bar)
  el.append(
    makeResizeGrip({
      rect: () => fitToWindow(settings.filesFloat),
      preview: (r) => setFloatStyle(el, r),
      commit: (r) => {
        settings.filesFloat = r
        sizesChanged()
      },
      end: () => focusTab(active)
    })
  )
}

/** A size was dragged or reset: keep it, show it, and let the terminals and remote desktops follow the new pane sizes. */
function sizesChanged(): void {
  persist()
  paintSizes()
  fitShown()
}

/** The host list's right edge: drag it, or double-click it for the default width. */
function addHostsSplitter(): void {
  const list = $('sidebar')
  let dragged: number | undefined
  $('hosts-edge').append(
    makeSplitter('x', 'Resize the host list', {
      move: (x) => {
        const r = list.getBoundingClientRect()
        dragged = clampHostsWidth(settings.hostsDock === 'right' ? r.right - x : x - r.left, window.innerWidth)
        document.documentElement.style.setProperty('--hosts-w', `${dragged}px`)
        fitShown()
      },
      end: () => {
        if (dragged !== undefined) settings.hostsWidth = dragged
        dragged = undefined
        sizesChanged()
        focusTab(active)
      },
      reset: () => {
        settings.hostsWidth = HOSTS_DEFAULT
        sizesChanged()
      }
    })
  )
}
if (!detached) addHostsSplitter()

/** The file panel's right edge, in the pane of one tab. The width is one setting for every tab. */
function filesSplitter(pane: HTMLElement): HTMLElement {
  let dragged: number | undefined
  return makeSplitter('x', 'Resize the file panel', {
    move: (x) => {
      const r = pane.getBoundingClientRect()
      dragged = clampFilesWidth(settings.filesDock === 'right' ? r.right - x : x - r.left, pane.clientWidth)
      document.documentElement.style.setProperty('--files-w', `${dragged}px`)
    },
    end: () => {
      if (dragged !== undefined) settings.filesWidth = dragged
      dragged = undefined
      sizesChanged()
      focusTab(active)
    },
    reset: () => {
      settings.filesWidth = FILES_DEFAULT
      sizesChanged()
    }
  })
}

/** The lines between panes in split view: the one or two vertical lines and the horizontal line a layout has. */
const splitLines = new Map<Line, HTMLElement>()
function addSplitLines(): void {
  const area = $('terms')
  const mode = (): Split => (tabs.length > 0 ? settings.split : 'single')
  for (const line of ['col', 'col2', 'row'] as const) {
    const el = makeSplitter(line === 'row' ? 'y' : 'x', line === 'row' ? 'Resize the panes (height)' : 'Resize the panes (width)', {
      move: (x, y) => {
        const r = area.getBoundingClientRect()
        settings.splitSizes = moveLine(settings.splitSizes, mode(), line, line === 'row' ? (y - r.top) / r.height : (x - r.left) / r.width)
        paintSplit(mode())
        fitShown()
      },
      end: () => {
        sizesChanged()
        reportSoon()
        focusTab(active)
      },
      reset: () => {
        settings.splitSizes = resetLine(settings.splitSizes, mode(), line)
        paintSplit(mode())
        sizesChanged()
        reportSoon()
      }
    })
    el.hidden = true
    splitLines.set(line, el)
    area.append(el)
  }
}
addSplitLines()

/** The pane grid follows the dragged sizes, and each drag handle sits on its line. */
function paintSplit(mode: Split): void {
  const terms = $('terms')
  const tracks = gridTracks(settings.splitSizes, mode)
  terms.style.gridTemplateColumns = mode === 'single' ? '' : tracks.columns
  terms.style.gridTemplateRows = mode === 'single' ? '' : tracks.rows
  const present = linesOf(mode)
  for (const [line, el] of splitLines) {
    el.hidden = !present.includes(line)
    if (el.hidden) continue
    const at = `${(lineAt(settings.splitSizes, mode, line) * 100).toFixed(3)}%`
    if (line === 'row') el.style.top = at
    else el.style.left = at
  }
}

// ---------------------------------------------------------------- session record and restore

let reportTimer: number | undefined
let lastReport = ''
let lastTabList = ''

/** Tells the main process what this window shows (tabs, panes, folders), soon: changes that come together go out as one. */
function reportSoon(): void {
  if (reportTimer !== undefined) return
  reportTimer = window.setTimeout(() => {
    reportTimer = undefined
    const report: WindowReport = {
      tabs: tabs.map((t) => ({
        id: t.id,
        hostId: t.host.id,
        protocol: protocolOf(t.host),
        temporary: temporaryIds.has(t.host.id),
        title: t.title,
        colors: t.colors,
        cwd: t.cwd,
        files: t.files?.snapshot()
      })),
      active: active?.id,
      shown: shown.map((t) => t.id),
      split: detached ? undefined : settings.split,
      sizes: detached ? undefined : settings.splitSizes
    }
    // The other windows' command palettes list these tabs (id and shown title only).
    const list: PaletteTab[] = tabs.map((t) => ({ id: t.id, title: tabTitle(t) }))
    const listText = JSON.stringify(list)
    if (listText !== lastTabList) {
      lastTabList = listText
      api.paletteTabs(list)
    }
    const text = JSON.stringify(report)
    if (text === lastReport) return
    lastReport = text
    api.sessionReport(report)
  }, 200)
}

// ---------------------------------------------------------------- after the prompt

/**
 * A tab has connected. Once its prompt is up (the output has been quiet for CD_QUIET_MS, at most CD_MAX_WAIT_MS)
 * it types, one step at a time and waiting for quiet again before each next one: first the change to the old folder
 * (a tab reopened from the last session, once), then the host's "Run after login" lines. If the user types before
 * a step is sent, the rest is dropped: they took over. The steps are sent like a reply, not as the user's input,
 * so they are not recorded into a macro and not copied to other tabs.
 */
/** The event-log line for a typed "Run after login": the kind of session only, never the host. */
function afterLoginNote(h: HostInfo): string {
  const p = protocolOf(h)
  if (p === 'local') return 'Ran the after-login command in a local terminal'
  if (p === 'telnet') return 'Ran the after-login command in a Telnet session'
  if (p === 'serial') return 'Ran the after-login command in a serial session'
  return 'Ran the after-login command in an SSH session'
}

function startAfterPrompt(tab: Tab): void {
  dropAfterPrompt(tab)
  // The host as saved now, so an edit made while the tab was open counts on the next connect.
  const host = hosts.find((h) => h.id === tab.host.id) ?? tab.host
  // The folder-reporting line goes first, so the restore `cd` and the host's own lines are already followed.
  const hook = !!tab.term && isSshHost(host) && reportsFolder(host)
  const steps = afterLoginSteps(tab.restoreCwd ? cdCommand(tab.restoreCwd) : undefined, tab.term ? host.loginCommand : undefined, hook)
  tab.restoreCwd = undefined
  if (!steps.length) return
  const queue = { steps, lastOutput: Date.now(), sentLogin: false, timer: 0, busy: false }
  tab.after = queue
  let waitStart = Date.now()
  /** The last step has been dealt with. */
  const finish = (): void => {
    tab.after = undefined
    if (queue.sentLogin) api.logNote(afterLoginNote(tab.host))
  }
  const poll = (): void => {
    if (tab.after !== queue) return
    if (tab.state !== 'connected' || !tabs.includes(tab)) return dropAfterPrompt(tab)
    if (!queue.busy && (Date.now() - queue.lastOutput >= CD_QUIET_MS || Date.now() - waitStart >= CD_MAX_WAIT_MS)) {
      const step = queue.steps.shift()
      if (step?.hook) {
        // The main process asks the server's shell and types the line, hidden; this waits for it to be over.
        queue.busy = true
        void api.setupFolderReport(tab.id).then((r) => {
          queue.busy = false
          if (tab.fol) tab.fol.setup = r === 'bash' || r === 'zsh' ? 'done' : 'unsupported'
          showFollow(tab)
          if (tab.after !== queue) return
          if (!queue.steps.length) return finish()
          queue.lastOutput = waitStart = Date.now()
        })
      } else {
        if (step) {
          api.input(tab.id, step.data, false)
          queue.sentLogin ||= step.login
        }
        if (!queue.steps.length) return finish()
        // What was just typed is echoed back: wait for that to settle too.
        queue.lastOutput = waitStart = Date.now()
      }
    }
    queue.timer = window.setTimeout(poll, 100)
  }
  queue.timer = window.setTimeout(poll, CD_QUIET_MS)
}

// ---------------------------------------------------------------- following the terminal

/** Whether this SSH host types the folder-reporting line after login: its own choice, else the Settings default. */
function reportsFolder(h: HostInfo): boolean {
  return h.reportFolder ?? settings.reportFolder
}

function newFollow(h: HostInfo): FolderFollow {
  return { follow: settings.followTerminal, watch: new ReportHost(), seen: false, setup: reportsFolder(h) ? 'pending' : 'skipped', paused: false }
}

/** Puts the follow button and the "paused" note of the tab's file panel in line with what the tab knows. */
function showFollow(tab: Tab): void {
  const f = tab.fol
  if (!f || !tab.files) return
  // The shell does not report: the hook was not set up (off, or not bash or zsh) and nothing came from the user's own startup file.
  const silent = !f.seen && (f.setup === 'skipped' || f.setup === 'unsupported')
  tab.files.setFollow(silent ? 'silent' : f.follow ? 'on' : 'off')
  tab.files.setPaused(f.paused)
}

/** The panel goes to the folder the shell reported, a moment after the last report (a quick series of cd commands settles on the last one). */
function scheduleFollow(tab: Tab): void {
  const f = tab.fol
  if (!f) return
  window.clearTimeout(f.timer)
  f.timer = window.setTimeout(() => {
    if (f.follow && !f.paused && tab.cwd) void tab.files?.followTo(tab.cwd)
  }, 150)
}

/** A shell report (OSC 7) arrived in the tab. A report from another machine is ignored (and pauses following); the others set the tab's folder. */
function folderReported(tab: Tab, host: string, path: string): void {
  const f = tab.fol
  if (f) {
    const same = f.watch.judge(host) === 'same'
    f.seen = true
    f.paused = !same
    showFollow(tab)
    if (!same) return
  }
  // Navigating the panel by hand leaves it where it is: it moves only for a folder the shell has not reported before.
  if (path !== tab.cwd) {
    tab.cwd = path
    reportSoon()
    scheduleFollow(tab)
  }
}

/** The tab's follow button was clicked. */
function toggleFollow(tab: Tab): void {
  const f = tab.fol
  if (!f) return
  f.follow = !f.follow
  showFollow(tab)
  if (f.follow && !f.paused && tab.cwd) void tab.files?.followTo(tab.cwd)
}

/** "Go to this folder in the terminal": types `cd` there. Returns why it was not sent, or undefined. */
function goToFolder(tab: Tab, dir: string): string | undefined {
  if (tab.state !== 'connected') return 'Not sent: the tab is not connected.'
  if (tab.macroPlay) return 'Not sent: a macro is replaying in this tab.'
  // Typed on the user's behalf: what the tab was going to type after the prompt is dropped, and it is not recorded or copied.
  dropAfterPrompt(tab)
  api.input(tab.id, cdCommand(dir), false)
  return undefined
}

/** Forgets what the tab was going to type after the prompt (the user typed, or the session ended). */
function dropAfterPrompt(tab: Tab): void {
  if (!tab.after) return
  window.clearTimeout(tab.after.timer)
  tab.after = undefined
}

// ---------------------------------------------------------------- typing in several tabs

/**
 * With this on (per window, not saved), every SSH tab shows a checkbox. What the user types or pastes in a ticked
 * tab also goes to the other ticked, connected tabs of this window. Turning it on ticks all the SSH tabs there are;
 * tabs opened later start unticked, so a new server never gets commands by surprise. Snippets, macros, terminal
 * replies and mouse reports are not copied (see sendInput). With no ticked tab left it stays on and says 0 tabs.
 */

/** The ticked tabs that would get what is typed: SSH tabs that are connected and not on their way to another window. */
function multiTargets(): Tab[] {
  return tabs.filter((t) => t.multiTick && t.term && t.state === 'connected' && !t.moving)
}

/** The other tabs that get what is typed in `tab` (none unless `tab` is ticked itself). */
function multiOthers(tab: Tab): Tab[] {
  return multiOn && tab.multiTick ? multiTargets().filter((t) => t !== tab) : []
}

/** Typing reached this tab from elsewhere, or the user typed in it: a replay there stops and its after-the-prompt steps are dropped. */
function tookOver(tab: Tab): void {
  userTyped(tab)
  dropAfterPrompt(tab)
}

/** Sends what the user typed in `from` to the other ticked tabs, as it was typed. Not recorded into their macros. */
function mirrorInput(from: Tab, data: string): void {
  if (mirrorOff) return
  for (const other of multiOthers(from)) {
    tookOver(other)
    api.input(other.id, data, false)
  }
}

/** Shows the state: the toolbar button, the bar with its count, and the ticks and outlines of the tabs. */
function showMulti(): void {
  $('multi').classList.toggle('on', multiOn)
  $('multi-bar').hidden = !multiOn
  const n = multiTargets().length
  $('multi-text').textContent = `Typing goes to ${n} tab${n === 1 ? '' : 's'}`
  for (const t of tabs) {
    const ticked = multiOn && !!t.multiTick
    t.pane.classList.toggle('multi-on', ticked)
    t.tabEl.classList.toggle('multi-on', ticked)
    if (t.multiBox) t.multiBox.checked = ticked
  }
}

/** The checkbox in an SSH tab's header (only while the mode is on). It does not switch tabs when clicked. */
function addMultiBox(tab: Tab, ticked: boolean): void {
  const box = document.createElement('input')
  box.type = 'checkbox'
  box.className = 'multi-box'
  box.title = 'Send what you type in the ticked tabs to this tab too'
  box.setAttribute('aria-label', `Type in ${tabTitle(tab)} together with the other ticked tabs`)
  for (const type of ['mousedown', 'click', 'dblclick', 'auxclick']) box.addEventListener(type, (ev) => ev.stopPropagation())
  box.addEventListener('change', () => {
    tab.multiTick = box.checked
    showMulti()
    focusTab(active)
  })
  tab.multiBox = box
  tab.multiTick = ticked
  tab.tabEl.prepend(box)
}

/** A terminal tab was made while the mode may be on: it gets a checkbox, unticked. */
function multiTabOpened(tab: Tab): void {
  if (!multiOn || !tab.term) return
  addMultiBox(tab, false)
  showMulti()
}

function setMulti(on: boolean): void {
  if (on === multiOn) return
  multiOn = on
  for (const t of tabs) {
    if (!t.term) continue
    if (on) {
      addMultiBox(t, true)
    } else {
      t.multiBox?.remove()
      t.multiBox = undefined
      t.multiTick = undefined
    }
  }
  showMulti()
  // Only the fact and the number: never what is typed.
  api.logNote(on ? `Typing in several tabs turned on (${multiTargets().length} tab${multiTargets().length === 1 ? '' : 's'})` : 'Typing in several tabs turned off')
  focusTab(active)
}

/** True unless the user chose Ctrl+Shift+M as their full-screen key before it became this shortcut: that choice wins. */
function multiKeyFree(): boolean {
  return settings.fullScreenKey !== MULTI_KEY
}

function toggleMulti(): void {
  setMulti(!multiOn)
}

$('multi').addEventListener('click', toggleMulti)
$('multi-stop').addEventListener('click', () => setMulti(false))

/** The main process asks this window to open the tabs of the last session. They are not connected yet. */
function restoreTabs(request: RestoreRequest): void {
  const fresh = tabs.length === 0
  const made: (Tab | undefined)[] = []
  for (const t of request.tabs) {
    if (isTerminalHost(t.host)) {
      openTerminalTab(t.host, undefined, t).catch((err) => api.reportError(`Reopening a tab failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`))
    } else {
      openDesktopTab(t.host, undefined, t)
    }
    made.push(tabs.find((x) => x.id === t.id))
  }
  // The saved layout is only used in a window that had nothing open: tabs the user opened themselves keep their panes.
  if (!fresh) return
  if (request.split && !detached) {
    settings.split = request.split
    // The lines between panes where they were dragged to (missing: they were in their default places).
    if (request.sizes) settings.splitSizes = request.sizes
    persist()
  }
  const cells = CELLS[settings.split]
  const next = [...new Set((request.shown ?? []).map((i) => made[i]).filter((t): t is Tab => !!t))].slice(0, cells)
  const focus = made[request.active ?? -1] ?? next[0] ?? made.find((t) => !!t)
  if (focus && !next.includes(focus)) {
    if (next.length < cells) next.push(focus)
    else next[cells - 1] = focus
  }
  for (const t of made) if (t && next.length < cells && !next.includes(t)) next.push(t)
  shown = next
  activate(focus)
}

api.onSessionRestore(restoreTabs)
api.onSessionConnect((id) => {
  const tab = tabs.find((t) => t.id === id)
  if (tab) connect(tab)
})

// The offer to reopen the last session (main window only): one click, no connection until Reopen.
const restoreBar = $('restore-bar')
function hideRestoreBar(): void {
  restoreBar.hidden = true
  fitShown()
}
api.onSessionOffer((offer) => {
  const tabsText = `${offer.tabs} tab${offer.tabs === 1 ? '' : 's'}`
  const skipped = offer.skipped ? ` (${offer.skipped} quick-connect tab${offer.skipped === 1 ? '' : 's'} can't be reopened.)` : ''
  $('restore-text').textContent = `Reopen ${tabsText} from last time?${skipped}`
  restoreBar.hidden = false
  fitShown()
})
$('restore-yes').addEventListener('click', () => {
  hideRestoreBar()
  void api.sessionReopen().then((r) => {
    if (!r.ok && r.message) notice(r.message)
  })
})
for (const id of ['restore-no', 'restore-x']) {
  $(id).addEventListener('click', () => {
    hideRestoreBar()
    api.sessionDismiss()
    focusTab(active)
  })
}

// Settings > Start-up: the line that makes bash report its folder.
$('osc7-line').textContent = OSC7_BASH_LINE
$('osc7-copy').addEventListener('click', () => {
  api.clipboardWrite(OSC7_BASH_LINE)
  $('osc7-copied').textContent = 'Copied'
  window.setTimeout(() => ($('osc7-copied').textContent = ''), 3000)
})

/** A detached window's title: its number and the host of the focused tab. */
function updateTitle(): void {
  if (!detached) return
  const title = `TermBridge (${windowNumber})${active ? ` – ${tabTitle(active)}` : ''}`
  if (document.title !== title) document.title = title
}

/** Makes a tab visible: in the first empty cell, else in place of the focused one. */
function place(tab: Tab): void {
  if (shown.includes(tab)) return
  if (shown.length < CELLS[settings.split]) shown.push(tab)
  else shown[Math.max(0, active ? shown.indexOf(active) : 0)] = tab
}

/** Focuses a tab, showing it first if needed. `focus` is false when the click already focuses it. */
function activate(tab: Tab | undefined, focus = true): void {
  active = tab
  if (tab) place(tab)
  layout()
  syncRecordButton()
  if (tab && focus) {
    focusTab(tab)
    tab.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

function setSplit(mode: Split): void {
  settings.split = mode
  const n = CELLS[mode]
  persist()
  // Keep what is shown (in order) as far as it fits, and never lose the focused tab.
  const next = shown.slice(0, n)
  if (active && !next.includes(active)) next[n - 1] = active
  for (const t of tabs) if (next.length < n && !next.includes(t)) next.push(t)
  shown = next
  layout()
  focusTab(active)
}

function splitItems(): MenuItem[] {
  return SPLITS.map((m) => ({ label: SPLIT_LABELS[m], checked: settings.split === m, action: () => setSplit(m) }))
}

// ---------------------------------------------------------------- putting a tab in a chosen pane

/** The panes of the layout in reading order with their names and areas (a pane with no tab yet is an empty cell). */
function paneAreas(): PaneArea[] {
  const names = paneNames(settings.split)
  const out: PaneArea[] = []
  for (let i = 0; i < CELLS[settings.split]; i++) {
    const el = shown[i]?.pane ?? fillers[i - shown.length]
    const r = el?.getBoundingClientRect()
    out.push({ box: r ? { left: r.left, top: r.top, width: r.width, height: r.height } : { left: 0, top: 0, width: 0, height: 0 }, name: names[i] ?? `Pane ${i + 1}`, filled: i < shown.length })
  }
  return out
}

/** Shows `tab` in pane `cell` (0-based, reading order): a tab shown elsewhere swaps with the one there, a hidden one replaces it. The tab gets the focus. */
function putInPane(tab: Tab, cell: number): void {
  if (!tabs.includes(tab) || tab.moving || settings.split === 'single') return
  const cells = CELLS[settings.split]
  if (cell < 0 || cell >= cells) return
  shown = placeTab(shown, tab, cell, cells)
  activate(tab)
}

/** Single pane: the layout that has `tab` on that side of the pane now shown (two columns or two rows). */
function splitWith(tab: Tab, edge: Edge): void {
  const other = shown[0] ?? active
  if (!other || other === tab || !tabs.includes(tab) || tab.moving || settings.split !== 'single') return
  const { mode, first } = splitForEdge(edge)
  settings.split = mode
  persist()
  shown = first ? [tab, other] : [other, tab]
  activate(tab)
}

/** What letting go of `tab` over pane `cell` does, in words; empty when nothing (it is already there). */
function describePut(tab: Tab, cell: number): string {
  const there = shown[cell]
  if (!there || there === tab) return ''
  return shown.includes(tab) ? `Swap with ${tabTitle(there)}` : `Show here instead of ${tabTitle(there)}`
}

/** The tab menu's "Show in pane" entries: the panes of the layout by position with the current one ticked (a single pane offers the four sides). */
function paneItems(tab: Tab): MenuItem[] {
  if (settings.split === 'single') {
    const alone = (shown[0] ?? active) === tab
    return (['left', 'right', 'top', 'bottom'] as Edge[]).map((edge) => ({ label: edgeLabel(edge), disabled: alone || !!tab.moving, action: () => splitWith(tab, edge) }))
  }
  return paneNames(settings.split).map((name, i) => ({
    label: name,
    checked: shown[i] === tab,
    // An empty pane has no tab to swap with; the tab can only move between panes that are in use.
    disabled: !!tab.moving || (i >= shown.length && shown.includes(tab)),
    action: () => putInPane(tab, i)
  }))
}

/** Ctrl+Alt+1..4: the active tab goes to that pane (reading order). Returns false when the key is not for this (a single pane). */
function putActiveInPane(n: number): boolean {
  if (settings.split === 'single' || !active) return false
  if (n > CELLS[settings.split]) {
    notice(`This layout has ${CELLS[settings.split]} panes.`)
    return true
  }
  putInPane(active, n - 1)
  return true
}

/** Makes `source` (a tab in the tab bar, or a pane's handle) draggable onto a pane. `begin` undoes what the press itself did. */
function dragToPane(source: HTMLElement, tab: Tab, begin: () => void): void {
  attachPaneDrag(source, {
    areas: paneAreas,
    single: () => settings.split === 'single',
    label: () => tabTitle(tab),
    describeCell: (cell) => describePut(tab, cell),
    describeEdge: (edge) => ((shown[0] ?? active) === tab ? '' : `Split: ${tabTitle(tab)} on the ${edge}`),
    begin,
    drop: (t: DropTarget) => (t.kind === 'cell' ? putInPane(tab, t.cell) : splitWith(tab, t.edge)),
    end: () => focusTab(active)
  })
}

/** Moves focus to the neighbouring visible pane, wrapping round. */
function focusPane(step: number): void {
  if (!active || shown.length < 2) return
  activate(shown[(shown.indexOf(active) + step + shown.length) % shown.length])
}

function closeTab(tab: Tab): void {
  // A tab on its way to another window is not closed from under the move.
  if (tab.moving || !tabs.includes(tab)) return
  dropMacros(tab, 'the tab was closed')
  api.close(tab.id)
  dropTab(tab)
}

/** Takes a tab out of this window. The session is NOT closed: closeTab does that, a move does not. */
function dropTab(tab: Tab): void {
  const i = tabs.indexOf(tab)
  if (i < 0) return
  // Closing (or moving) a tab that is being recorded saves the video first; the picture it ends on is the last one drawn.
  if (tab.video) void stopVideo(tab, 'tab')
  tabs.splice(i, 1)
  stopReplay(tab)
  const cell = shown.indexOf(tab)
  tab.term?.dispose()
  tab.view?.dispose()
  tab.pane.remove()
  tab.tabEl.remove()
  dropAfterPrompt(tab)
  if (multiOn) showMulti()
  let pulled: Tab | undefined
  if (cell >= 0) {
    // The freed cell takes the next hidden tab in tab-bar order, if any is left.
    const hidden = tabs.filter((t) => !shown.includes(t))
    pulled = hidden.find((t) => tabs.indexOf(t) >= i) ?? hidden[hidden.length - 1]
    if (pulled) shown[cell] = pulled
    else shown.splice(cell, 1)
  }
  if (active === tab) {
    const others = shown.filter((t) => t !== pulled)
    active = others[Math.min(Math.max(cell, 0), others.length - 1)] ?? pulled ?? tabs[i] ?? tabs[i - 1]
  }
  activate(active)
  markLiveHosts()
  // A detached window exists for its tabs: with none left it goes.
  if (detached && tabs.length === 0) api.closeWindow()
}

// ---------------------------------------------------------------- video recording (0.29.0)
// "Record video…" in a tab's menu, Ctrl+Alt+R, the toolbar button and the command palette. How each kind of tab is filmed is in recorder.ts
// (VNC: noVNC's canvas; RDP: Windows captures the helper's window; terminals: drawn from xterm's buffer). The file is written by the main process
// as the pieces arrive; the event log only gets counts (record.ts).

/** The recordings that are running, by the main process's id, so a write error finds its tab. */
const liveVideos = new Map<string, Tab>()
let lastSavedId = ''
let savedTimer = 0

function recordKindOf(tab: Tab): RecordKind {
  return tab.term ? 'terminal' : protocolOf(tab.host) === 'rdp' ? 'rdp' : 'vnc'
}

/** A tab can be recorded while its session lives (or is starting): there is nothing to film in a closed one. */
function canRecord(tab: Tab): boolean {
  return !tab.moving && tab.state !== 'closed' && !!(tab.term || tab.view)
}

function recordKeyFree(): boolean {
  return settings.fullScreenKey !== RECORD_KEY
}

/** The toolbar button shows the current tab: red with its clock while it is recorded. */
function syncRecordButton(): void {
  const btn = $<HTMLButtonElement>('record')
  const t = active
  const on = !!t?.video
  btn.classList.toggle('recording', on)
  btn.disabled = !t || (!on && (!canRecord(t) || !!t.videoBusy))
  const label = $('record-label')
  label.textContent = on && t?.video ? clockText(t.video.rec.elapsed()) : 'Record'
  const hint = recordKeyFree() ? ` (${RECORD_KEY})` : ''
  btn.title = on ? `Stop recording this tab${hint}` : `Record this tab as a video${hint}`
  btn.setAttribute('aria-label', on ? 'Stop recording this tab' : 'Record this tab as a video')
}

/** The clock in the tab, in the pane's badge and on the toolbar. */
function showVideoTime(tab: Tab, ms: number, paused: boolean): void {
  const v = tab.video
  if (!v) return
  const text = indicatorText(ms, paused)
  if (tab.vmark) {
    tab.vmark.textContent = text
    tab.vmark.classList.toggle('paused', paused)
  }
  v.time.textContent = text
  v.badge.classList.toggle('paused', paused)
  v.pause.textContent = paused ? 'Resume' : 'Pause'
  if (tab === active) syncRecordButton()
}

function makeBadge(tab: Tab): Pick<VideoState, 'badge' | 'time' | 'pause'> {
  const badge = document.createElement('div')
  badge.className = 'vbadge'
  badge.dataset['video'] = tab.id
  const dot = document.createElement('span')
  dot.className = 'vdot'
  const time = document.createElement('span')
  time.className = 'vtime'
  const pause = document.createElement('button')
  pause.type = 'button'
  pause.className = 'vpause'
  pause.textContent = 'Pause'
  pause.addEventListener('click', () => pauseVideo(tab))
  const stop = document.createElement('button')
  stop.type = 'button'
  stop.className = 'vstop'
  stop.textContent = 'Stop'
  stop.addEventListener('click', () => void stopVideo(tab, 'user'))
  badge.append(dot, time, pause, stop)
  tab.pane.append(badge)
  return { badge, time, pause }
}

async function startVideo(tab: Tab): Promise<void> {
  if (tab.video || tab.videoBusy) return
  if (!canRecord(tab)) return notice('Connect the tab first, then record it.')
  tab.videoBusy = true
  syncRecordButton()
  let source: FrameSource | undefined
  try {
    const got = tab.term ? terminalSource(tab.term) : tab.view ? await tab.view.capture(settings.recordFps) : 'This tab cannot be recorded.'
    if (typeof got === 'string') return notice(got)
    source = got
    if (!tabs.includes(tab)) return source.close()
    const start = await Recording.begin({
      api,
      source,
      title: tabTitle(tab),
      folder: settings.recordFolder.trim(),
      fps: settings.recordFps,
      quality: settings.recordQuality,
      limitMinutes: settings.recordLimit,
      tick: (ms, paused) => showVideoTime(tab, ms, paused),
      broken: (why) => {
        void stopVideo(tab, why)
      }
    })
    if (!start.recording) {
      source.close()
      return notice(start.error ?? 'Recording could not start.')
    }
    const rec = start.recording
    source = undefined
    tab.video = { rec, kind: recordKindOf(tab), ...makeBadge(tab) }
    liveVideos.set(rec.recordingId, tab)
    if (tab.vmark) tab.vmark.hidden = false
    showVideoTime(tab, 0, false)
    if (start.lowDisk !== undefined) notice(lowDiskText(start.lowDisk))
    // The tab was closed while the recording was starting: it ends at once.
    if (!tabs.includes(tab) || tab.state === 'closed') void stopVideo(tab, tabs.includes(tab) ? 'session' : 'tab')
  } catch (err) {
    source?.close()
    notice(`Recording could not start (${err instanceof Error ? err.message : 'error'}).`)
  } finally {
    tab.videoBusy = false
    syncRecordButton()
  }
}

const VIDEO_STOP_NOTES: Record<string, string> = {
  limit: ' It stopped at the time limit (Settings).',
  session: ' It stopped because the session ended.',
  space: ' It stopped because the disk is full.',
  encoder: ' It stopped because the video encoder failed.',
  capture: ' It stopped because the picture of the tab was lost.'
}

/** Ends the recording of a tab and saves it. reason: user | limit | session | tab | quit | space | encoder | capture. */
async function stopVideo(tab: Tab, reason = 'user'): Promise<void> {
  const v = tab.video
  if (!v) return
  tab.video = undefined
  liveVideos.delete(v.rec.recordingId)
  v.badge.remove()
  if (tab.vmark) {
    tab.vmark.hidden = true
    tab.vmark.textContent = ''
  }
  syncRecordButton()
  let result
  try {
    result = await v.rec.stop(reason)
  } catch {
    result = { ok: false, message: 'The recording could not be saved.' }
  }
  if (!result.ok || !result.id) return notice(result.message || 'The recording could not be saved.')
  const note = (result.partial ?? '') || VIDEO_STOP_NOTES[reason] || ''
  showSaved(`${savedText(result.ms ?? 0, result.bytes ?? 0)}.${note ? ' ' + note.trim() : ''}`, result.id)
}

function pauseVideo(tab: Tab): void {
  const rec = tab.video?.rec
  if (!rec) return
  if (rec.paused) rec.resume()
  else rec.pause()
}

/** Start, or stop, recording a tab (the current one by default). */
function toggleVideo(tab: Tab | undefined = active): void {
  if (!tab) return
  if (tab.video) void stopVideo(tab, 'user')
  else void startVideo(tab)
}

/** "Recording saved (1 min 12 s, 8.4 MB)" with Show in folder and Open, over the bottom of the window. Nothing waits for it. */
function showSaved(text: string, id: string): void {
  lastSavedId = id
  $('record-saved-text').textContent = text
  $('record-saved').hidden = false
  window.clearTimeout(savedTimer)
  savedTimer = window.setTimeout(() => ($('record-saved').hidden = true), 20000)
}
$('record-saved-show').addEventListener('click', () => api.recordShow(lastSavedId))
$('record-saved-open').addEventListener('click', () => api.recordOpen(lastSavedId))
$('record-saved-x').addEventListener('click', () => ($('record-saved').hidden = true))
$('record').addEventListener('click', () => toggleVideo())
syncRecordButton()
// The window is closing, or the app is quitting: every recording is stopped and saved now (the main process waits for it).
api.onRecordFinalize(() => {
  for (const t of [...tabs]) if (t.video) void stopVideo(t, 'quit')
})
api.onRecordFailed((id, why) => liveVideos.get(id)?.video?.rec.failed(why))

/** The tab menu's entries: start (any live tab), or Pause and Stop while it is recorded. */
function videoItems(tab: Tab): MenuItem[] {
  if (tab.video) {
    const rec = tab.video.rec
    return [
      { label: 'Stop recording video', hint: recordKeyFree() ? RECORD_KEY : undefined, action: () => void stopVideo(tab, 'user') },
      { label: rec.paused ? 'Resume recording' : 'Pause recording', action: () => pauseVideo(tab) }
    ]
  }
  return [{ label: 'Record video…', hint: recordKeyFree() ? RECORD_KEY : undefined, disabled: !canRecord(tab) || !!tab.videoBusy, action: () => void startVideo(tab) }]
}

// ---------------------------------------------------------------- settings and view

/** The colours of a terminal: the tab's own colours, else the host's, else the global ones from Settings. */
const colorsOf = (h: HostInfo, own?: TermColors): TermColors => own ?? h.termColors ?? settings.colors
const fontOf = (h: HostInfo): TermFont => h.termFont ?? globalFont(settings)

/** Fits the terminal to its pane, or, with "Force fixed rows / columns", keeps it at that size (the pane then scrolls). */
function fitTab(tab: Tab): void {
  const term = tab.term
  if (!term) return
  const f = fontOf(tab.host)
  if (!f.fixed) return tab.fit?.fit()
  if (term.cols !== f.cols || term.rows !== f.rows) term.resize(f.cols, f.rows)
}

/**
 * A tab or host with colours of its own paints its pane (the padding around the terminal, the file panel, the find bar) in them; the rest inherits the
 * window's. Only a pane without colours of its own takes the file-panel colour from Settings: the pane's colours win.
 */
function stylePane(pane: HTMLElement, host: HostInfo, own?: TermColors): void {
  const mine = own ?? host.termColors
  paintChrome(pane, mine ?? null)
  const files = pane.querySelector<HTMLElement>('.files')
  if (files) {
    paintPanel(files, mine ? '' : settings.filesBg, settings.colors.foreground)
    paintFilesDock(files)
  }
  const f = fontOf(host)
  pane.classList.toggle('no-ligatures', !f.ligatures)
  pane.classList.toggle('fixed-size', f.fixed)
}

/** Tells the session which character set the terminal speaks, when that changed. */
function sendCharset(tab: Tab, charset: Charset): void {
  if (tab.charset === charset) return
  tab.charset = charset
  api.setCharset(tab.id, charset)
}

function applyTo(tab: Tab): void {
  if (!tab.term) return
  const c = colorsOf(tab.host, tab.colors)
  const f = fontOf(tab.host)
  const o = tab.term.options
  o.fontFamily = fontStack(f.family)
  o.fontSize = f.size
  o.fontWeight = f.bold ? 'bold' : 'normal'
  o.cursorStyle = c.cursorStyle
  o.cursorBlink = c.cursorBlink
  o.drawBoldTextInBrightColors = c.boldBright
  o.scrollback = settings.scrollback
  o.theme = xtermTheme(c)
  stylePane(tab.pane, tab.host, tab.colors)
  sendCharset(tab, f.charset)
  if (f.fixed || shown.includes(tab)) fitTab(tab)
}

/** Shows the current full-screen shortcut wherever the UI names it. */
function showFullScreenKey(): void {
  const key = settings.fullScreenKey
  $('fullscreen').title = key ? `Full screen (${key})` : 'Full screen'
  $('help-fullscreen-key').textContent = key || 'No key'
  $<HTMLInputElement>('fs-key').value = key
}

/** The file panel's order (one setting for every tab). */
const fileSort = (): SortSpec => ({ key: settings.fileSort, desc: settings.fileSortDesc })

/** A click on a column header of a file panel: sort by it, or reverse it; every tab's panel follows. */
function sortFilesBy(key: SortKey): void {
  const next = nextSort(fileSort(), key)
  settings.fileSort = next.key
  settings.fileSortDesc = next.desc
  applySettings()
}

function applySettings(save = true): void {
  if (save) persist()
  // The main process writes the timesheet files and shows the reminder: it keeps its own copy of these four.
  api.timesheetConfig({ folder: settings.timesheetFolder.trim(), reminder: settings.timesheetReminder, day: settings.timesheetDay, time: settings.timesheetTime })
  api.timersConfig({ popup: settings.timerPopup })
  api.sessionConfig({ restore: settings.restoreTabs })
  api.updateConfig({ auto: settings.updateCheck })
  showFullScreenKey()
  // The whole window follows the global colours; a host's own colours are painted on its pane only (see stylePane).
  paintChrome(document.documentElement, settings.colors)
  paintPanel($('sidebar'), settings.hostsBg, settings.colors.foreground)
  paintBar(document.documentElement, settings)
  paintTabHighlight(document.documentElement, settings)
  document.body.classList.toggle('hosts-hidden', settings.hostsHidden)
  document.body.classList.toggle('fs-hide-tabs', settings.fullScreenHideTabs)
  $('toggle-hosts').classList.toggle('on', !settings.hostsHidden)
  paintSizes()
  for (const t of tabs) {
    applyTo(t)
    t.files?.setSort(fileSort())
  }
}

function setFontSize(size: number): void {
  // Text zoom changes the global size; a host with a font of its own keeps its size.
  if (active?.host.termFont) notice("This host has its own font size. Change it in the host's editor, under Terminal font.")
  settings.fontSize = Math.min(FONT_MAX, Math.max(FONT_MIN, size))
  applySettings()
  // The toolbar button was clicked: the keyboard goes back to the terminal.
  if (!document.querySelector('dialog[open]')) focusTab(active)
}

function toggleHosts(): void {
  if (detached) return // no host list here
  settings.hostsHidden = !settings.hostsHidden
  applySettings()
  focusTab(active)
}

const settingsDialog = $<HTMLDialogElement>('settings-dialog')
const settingsForm = $<HTMLFormElement>('settings-form')

function fillSettingsForm(): void {
  for (const [key, value] of Object.entries(settings)) {
    const el = settingsForm.elements.namedItem(key) as HTMLInputElement | HTMLSelectElement | null
    if (!el) continue
    if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = value as boolean
    else el.value = String(value)
  }
  for (const [id, color] of [['hosts-bg', settings.hostsBg], ['files-bg', settings.filesBg]] as const) {
    $<HTMLInputElement>(`${id}-same`).checked = !color
    const pick = $<HTMLInputElement>(id)
    pick.disabled = !color
    pick.value = color || mix(settings.colors.background, settings.colors.foreground, 0.05)
  }
  $<HTMLInputElement>('hl-auto').checked = !settings.tabHighlightColor
  $<HTMLInputElement>('hl-color').disabled = !settings.tabHighlightColor
  $<HTMLInputElement>('hl-color').value = settings.tabHighlightColor || '#4c9aff'
  $('look-summary').textContent = lookSummary({ family: settings.fontFamily, size: settings.fontSize }, settings.colors, settings.schemes)
}

// The form always mirrors the current settings, so reading it back can never lose a value.
fillSettingsForm()

/** A change made by one of the look dialogs: kept and shown in every window at once. */
function changeSettings(change: Partial<Settings>): void {
  settings = { ...settings, ...change }
  fillSettingsForm()
  applySettings()
}

/** The page's prompt box, asked for one line of text. */
async function askName(title: string, message: string, value: string): Promise<string | null> {
  const answers = await ask(title, message, [{ label: 'Name', secret: false, value }])
  return answers?.[0] ?? null
}

// Panel colours: a background for the host list and one for the file panels; "same as the window" is the empty value.
for (const [id, key] of [['hosts-bg', 'hostsBg'], ['files-bg', 'filesBg']] as const) {
  const same = $<HTMLInputElement>(`${id}-same`)
  const pick = $<HTMLInputElement>(id)
  const change = (): void => {
    pick.disabled = same.checked
    settings = { ...settings, [key]: same.checked ? '' : tidyPanelColor(pick.value) }
    applySettings()
  }
  same.addEventListener('input', change)
  pick.addEventListener('input', change)
}

// The current-tab highlight colour: Automatic (the colour scheme's accent) or a picked colour.
{
  const auto = $<HTMLInputElement>('hl-auto')
  const pick = $<HTMLInputElement>('hl-color')
  const change = (): void => {
    pick.disabled = auto.checked
    settings = { ...settings, tabHighlightColor: auto.checked ? '' : tidyPanelColor(pick.value) }
    applySettings()
  }
  auto.addEventListener('input', change)
  pick.addEventListener('input', change)
}

$('colors-open').addEventListener('click', async () => {
  const r = await editColors({ title: 'Terminal colours', current: settings.colors, schemes: settings.schemes, askName })
  if (r?.colors) changeSettings({ colors: r.colors, schemes: r.schemes })
})

$('font-open').addEventListener('click', async () => {
  const r = await editFont({ title: 'Terminal font', current: globalFont(settings), boldBright: { value: settings.colors.boldBright, editable: true }, colors: settings.colors })
  if (!r?.font) return
  const f = r.font
  changeSettings({
    fontFamily: f.family,
    fontSize: f.size,
    fontBold: f.bold,
    fontLigatures: f.ligatures,
    charset: f.charset,
    fixedSize: f.fixed,
    fixedCols: f.cols,
    fixedRows: f.rows,
    colors: r.boldBright === settings.colors.boldBright ? settings.colors : { ...settings.colors, boldBright: r.boldBright }
  })
})

function openSettings(): void {
  fillSettingsForm()
  settingsOnOpen = { ...settings }
  settingsDialog.showModal()
}

/** Done, Esc or any other way of closing keeps what was chosen: the toolbar preview is saved now. */
settingsDialog.addEventListener('close', () => {
  if (!settingsOnOpen) return
  settingsOnOpen = null
  persist()
})

/** Cancel: everything changed since Settings opened goes back (the host list and split view are per window and stay). */
$('settings-cancel').addEventListener('click', () => {
  if (settingsOnOpen) settings = { ...settingsOnOpen, hostsHidden: settings.hostsHidden, split: settings.split }
  settingsOnOpen = null
  fillSettingsForm()
  applySettings()
  settingsDialog.close()
})

// Changes apply as they are made, so the effect is visible behind the dialog.
settingsForm.addEventListener('input', () => {
  const next = { ...settings } as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(defaults)) {
    const el = settingsForm.elements.namedItem(key) as HTMLInputElement | HTMLSelectElement | null
    if (!el) continue
    if (typeof value === 'boolean') next[key] = (el as HTMLInputElement).checked
    else if (typeof value === 'number') {
      const n = Number(el.value)
      if (el.value !== '' && Number.isFinite(n)) next[key] = n
    } else if (el.value !== '' || key === 'recordFolder' || key === 'logFolder' || key === 'editorPath' || key === 'timesheetFolder' || key === 'localShell') next[key] = el.value
  }
  settings = next as unknown as Settings
  settings.fontSize = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(settings.fontSize)))
  settings.scrollback = Math.min(1_000_000, Math.max(0, Math.round(settings.scrollback)))
  // A half-typed menu font (the box shows what was typed) is used within the allowed range.
  settings.menuFont = tidyMenuFont(settings.menuFont)
  settings.iconSize = tidyIconSize(settings.iconSize)
  applySettings()
})
// The full-screen shortcut is recorded by pressing it, so it is handled apart from the form.
const fsKey = $<HTMLInputElement>('fs-key')
const fsNote = $('fs-key-note')
const FS_NOTE = 'Click the box and press the keys to use. That key no longer reaches the remote host.'
function setFullScreenKey(key: string): void {
  settings.fullScreenKey = key
  fsNote.textContent = FS_NOTE
  fsNote.classList.remove('error')
  applySettings()
}
fsKey.addEventListener('focus', () => {
  fsKey.classList.add('recording')
  fsKey.value = ''
  fsKey.placeholder = 'Press the keys…'
})
fsKey.addEventListener('blur', () => {
  fsKey.classList.remove('recording')
  fsKey.placeholder = 'None'
  fsKey.value = settings.fullScreenKey
})
fsKey.addEventListener('keydown', (ev) => {
  // Tab moves on as usual; Escape stops recording without closing the dialog.
  if (ev.key === 'Tab' && !ev.ctrlKey && !ev.altKey) return
  ev.preventDefault()
  ev.stopPropagation()
  if (ev.key === 'Escape') return fsKey.blur()
  const shortcut = shortcutOf(ev)
  if (!shortcut) return
  const problem = shortcutProblem(shortcut)
  if (problem) {
    fsNote.textContent = problem
    fsNote.classList.add('error')
    return
  }
  setFullScreenKey(shortcut)
  fsKey.blur()
})
$('fs-key-none').addEventListener('click', () => setFullScreenKey(''))
$('fs-key-default').addEventListener('click', () => setFullScreenKey(defaults.fullScreenKey))

$('settings-reset').addEventListener('click', () => {
  settings = { ...defaults, hostsHidden: settings.hostsHidden, split: settings.split, schemes: settings.schemes }
  fillSettingsForm()
  applySettings()
})
$('settings-about').addEventListener('click', () => void api.about())
settingsDialog.addEventListener('close', () => focusTab(active))
const logFolderInput = settingsForm.elements.namedItem('logFolder') as HTMLInputElement
void api.defaultLogFolder().then((p) => (logFolderInput.placeholder = p))
$('log-folder-browse').addEventListener('click', async () => {
  const picked = await api.pickLogFolder(logFolderInput.value)
  if (!picked) return
  logFolderInput.value = picked
  settingsForm.dispatchEvent(new Event('input', { bubbles: true }))
})

const recordFolderInput = settingsForm.elements.namedItem('recordFolder') as HTMLInputElement
void api.recordDefaultFolder().then((p) => (recordFolderInput.placeholder = p))
$('record-folder-browse').addEventListener('click', async () => {
  const picked = await api.recordPickFolder(recordFolderInput.value)
  if (!picked) return
  recordFolderInput.value = picked
  settingsForm.dispatchEvent(new Event('input', { bubbles: true }))
})
$('record-folder-open').addEventListener('click', () => api.recordOpenFolder(recordFolderInput.value.trim()))

const timesheetFolderInput = settingsForm.elements.namedItem('timesheetFolder') as HTMLInputElement
void api.timesheetDefaultFolder().then((p) => (timesheetFolderInput.placeholder = p))
$('ts-folder-browse').addEventListener('click', async () => {
  const picked = await api.timesheetPickFolder(timesheetFolderInput.value)
  if (!picked) return
  timesheetFolderInput.value = picked
  settingsForm.dispatchEvent(new Event('input', { bubbles: true }))
})
$('ts-folder-open').addEventListener('click', () => void api.timesheetOpenFolder())
api.onTimesheetNotice((message) => notice(message))

const editorInput = settingsForm.elements.namedItem('editorPath') as HTMLInputElement
$('editor-browse').addEventListener('click', async () => {
  const picked = await api.pickEditor(editorInput.value)
  if (!picked) return
  editorInput.value = picked
  settingsForm.dispatchEvent(new Event('input', { bubbles: true }))
})

// ---------------------------------------------------------------- event log

const eventsDialog = $<HTMLDialogElement>('events-dialog')
let eventRows: EventEntry[] = []

function visibleEvents(): EventEntry[] {
  const query = $<HTMLInputElement>('ev-filter').value.trim().toLowerCase()
  const problemsOnly = $<HTMLSelectElement>('ev-level').value === 'problems'
  return eventRows.filter(
    (e) => (!problemsOnly || e.level !== 'info') && (!query || `${e.time} ${e.level} ${e.source} ${e.message}`.toLowerCase().includes(query))
  )
}

function renderEvents(): void {
  const list = $('ev-list')
  const rows = visibleEvents()
  list.replaceChildren(
    ...rows.map((e) => {
      const row = document.createElement('div')
      row.className = `ev ${e.level}`
      for (const [cls, text] of [['t', e.time], ['l', e.level.toUpperCase()], ['s', e.source], ['m', e.message]] as const) {
        const cell = document.createElement('span')
        cell.className = cls
        cell.textContent = text
        row.append(cell)
      }
      return row
    })
  )
  $('ev-count').textContent = `${rows.length} of ${eventRows.length} events`
  // Newest at the bottom, and that is where the view starts.
  list.scrollTop = list.scrollHeight
}

async function openEventLog(): Promise<void> {
  eventRows = await api.eventLog()
  if (!eventsDialog.open) eventsDialog.showModal()
  renderEvents()
}

eventsDialog.addEventListener('close', () => focusTab(active))
$('ev-filter').addEventListener('input', renderEvents)
$('ev-level').addEventListener('change', renderEvents)
$('ev-close').addEventListener('click', () => eventsDialog.close())
$('ev-folder').addEventListener('click', () => api.openLogFolder())
$('ev-copy').addEventListener('click', () => {
  const rows = visibleEvents()
  api.clipboardWrite(rows.map((e) => `${e.time} ${e.level.toUpperCase()} ${e.source}: ${e.message}`).join('\n'))
  notice(`Copied ${rows.length} event${rows.length === 1 ? '' : 's'}`)
})

$('open-settings').addEventListener('click', openSettings)
$('toggle-hosts').addEventListener('click', toggleHosts)
$('hide-hosts').addEventListener('click', toggleHosts)
$('font-smaller').addEventListener('click', () => setFontSize(settings.fontSize - 1))
$('font-larger').addEventListener('click', () => setFontSize(settings.fontSize + 1))
$('fullscreen').addEventListener('click', () => api.toggleFullScreen())
$('split').addEventListener('click', () => {
  const r = $('split').getBoundingClientRect()
  showMenu(r.left, r.bottom + 2, splitItems(), () => {
    if (!document.querySelector('dialog[open]')) focusTab(active)
  })
})
api.onFullScreen((on) => {
  fullScreen = on
  document.body.classList.toggle('fullscreen', on)
  $('fullscreen').classList.toggle('on', on)
  fitShown()
  focusTab(active)
})

/** Highlight colours for find matches, chosen to read on the current terminal theme. */
function findColors(colors: TermColors): ReturnType<ConstructorParameters<typeof FindBar>[2]> {
  const bg = colors.background.replace('#', '')
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(bg.slice(i, i + 2), 16) || 0) as [number, number, number]
  const light = 0.299 * r + 0.587 * g + 0.114 * b > 140
  return light
    ? { matchBackground: '#ffe08a', matchOverviewRuler: '#e0a800', activeMatchBackground: '#ff9f1a', activeMatchBorder: '#8a4b00', activeMatchColorOverviewRuler: '#ff6a00' }
    : { matchBackground: '#5b4b14', matchOverviewRuler: '#a88a1c', activeMatchBackground: '#c2740c', activeMatchBorder: '#ffd27a', activeMatchColorOverviewRuler: '#ff9f1a' }
}

/** Opens the find bar of a terminal tab. Remote desktops have none, so this does nothing there. */
function openFind(tab: Tab | undefined): void {
  tab?.find?.open()
}

function viewItems(): MenuItem[] {
  return [
    { label: 'Find…', hint: 'Ctrl+Shift+S', disabled: !active?.find, action: () => openFind(active) },
    { separator: true },
    { label: 'Larger text', hint: 'Ctrl+Shift++', action: () => setFontSize(settings.fontSize + 1) },
    { label: 'Smaller text', hint: 'Ctrl+Shift+-', action: () => setFontSize(settings.fontSize - 1) },
    { label: 'Default text size', hint: 'Ctrl+Shift+0', action: () => setFontSize(defaults.fontSize) },
    { separator: true },
    { label: 'Full screen', hint: settings.fullScreenKey, checked: fullScreen, action: () => api.toggleFullScreen() },
    ...(detached ? [] : [{ label: 'Host list', hint: 'Ctrl+Shift+B', checked: !settings.hostsHidden, action: toggleHosts }]),
    { label: 'File panel', hint: 'Ctrl+Shift+F', disabled: !active?.files, checked: !!active?.files?.visible, action: toggleFiles },
    { label: 'Type in several tabs', hint: multiKeyFree() ? MULTI_KEY : undefined, checked: multiOn, action: toggleMulti },
    { separator: true },
    { label: 'Split view', disabled: true },
    ...splitItems(),
    { separator: true },
    { label: 'Event log…', action: () => void openEventLog() },
    { label: 'Settings…', action: openSettings }
  ]
}

/** False when the user chose Ctrl+Shift+D as their full-screen key before it became the detach shortcut: that choice wins. */
function detachKeyFree(): boolean {
  return settings.fullScreenKey !== DETACH_KEY
}

/** Ctrl+Shift+D: the active tab (of any kind) to a new window, or from a detached window back to the main one. */
function detachActive(): void {
  if (!active || active.moving) return
  if (macroBusy(active)) return notice('Stop the macro recording or replay before moving this tab to another window.')
  void moveTab(active, detached ? MAIN_WINDOW : 'new')
}

/** Menu entries that hand a tab to another window. */
function moveItems(tab: Tab): MenuItem[] {
  // The item the shortcut triggers in this window carries its hint (unless the key is the user's full-screen key).
  const hint = detachKeyFree() ? DETACH_KEY : undefined
  const item = (label: string, target: MoveTarget, shortcut = false): MenuItem => ({
    label,
    hint: shortcut ? hint : undefined,
    disabled: !!tab.moving || macroBusy(tab),
    action: () => void moveTab(tab, target)
  })
  return [
    ...(detached ? [item('Move to main window', MAIN_WINDOW, true)] : []),
    item('Move to new window', 'new', !detached),
    ...otherWindows.filter((w) => w.id !== windowNumber && !(detached && w.id === MAIN_WINDOW)).map((w) => item(`Move to ${w.label}`, w.id))
  ]
}

/** Macro entries of a terminal tab's menus: record or stop recording, and stop a running replay. */
function macroItems(tab: Tab): MenuItem[] {
  const hint = macroKeyFree() ? MACRO_KEY : undefined
  return [
    tab.macroRec
      ? { label: 'Stop recording macro…', hint, action: () => void stopRecording(tab) }
      : { label: 'Start recording macro', hint, disabled: tab.state !== 'connected' || !!tab.macroPlay || !!tab.moving, action: () => startRecording(tab) },
    ...(tab.macroPlay ? [{ label: 'Stop macro', action: () => stopReplay(tab, 'Macro stopped.') }] : [])
  ]
}

function tabItems(tab: Tab): MenuItem[] {
  const extra = tab.view?.menu() ?? []
  return [
    ...extra,
    ...(extra.length ? [{ separator: true }] : []),
    { label: isLocalHost(tab.host) ? 'Restart shell' : 'Reconnect', disabled: tab.state !== 'closed', action: () => connect(tab) },
    ...(tab.term
      ? [tab.logFile ? { label: 'Stop logging', action: () => void api.stopLog(tab.id) } : { label: 'Start logging…', disabled: tab.state !== 'connected', action: () => void startLogging(tab) }]
      : []),
    ...(tab.term ? macroItems(tab) : []),
    ...videoItems(tab),
    { label: 'Rename tab…', action: () => void renameTab(tab) },
    ...(tab.term
      ? [
          { label: 'Tab colours…', action: () => void tabColors(tab) },
          ...(tab.colors ? [{ label: 'Reset tab colours', action: () => setTabColors(tab, undefined) }] : [])
        ]
      : []),
    // A title and colours set by hand come along; the default follows the host anyway.
    { label: 'Duplicate tab', action: () => openTab(tab.host, tab.title, tab.colors) },
    { label: 'Show in pane', submenu: paneItems(tab) },
    ...moveItems(tab),
    ...(temporaryIds.has(tab.host.id) ? [{ label: 'Save as host…', action: () => editHost(tab.host, false, undefined, true) }] : []),
    { label: 'Close tab', hint: 'Ctrl+Shift+W', action: () => closeTab(tab) },
    {
      label: 'Close other tabs',
      disabled: tabs.length < 2,
      action: () => {
        for (const t of [...tabs]) if (t !== tab) closeTab(t)
      }
    }
  ]
}

function terminalMenu(tab: Tab, term: Terminal, x: number, y: number, link?: LinkTarget): void {
  showMenu(
    x,
    y,
    [
      ...(link ? [...linkItems(tab, link), { separator: true }] : []),
      {
        label: 'Copy',
        hint: 'Ctrl+Shift+C',
        disabled: !term.hasSelection(),
        action: () => api.clipboardWrite(term.getSelection())
      },
      { label: 'Paste', hint: 'Shift+Insert', action: () => void paste(tab, term) },
      { label: 'Select all', action: () => term.selectAll() },
      { label: 'Copy all output', action: () => copyAllOutput(term) },
      { label: 'Clear scrollback', action: () => term.clear() },
      { label: 'Reset terminal', action: () => resetTerminal(tab, term) },
      { label: 'Send signal…', disabled: tab.state !== 'connected', action: () => signalMenu(tab, x, y) },
      ...(isSerialHost(tab.host) ? serialItems(tab) : []),
      {
        label: 'Snippets…',
        action: () =>
          showMenu(x, y, snippetItems(tab), () => {
            if (!document.querySelector('dialog[open]')) term.focus()
          })
      },
      { label: 'Forward a port…', disabled: tab.state !== 'connected' || !isSshHost(tab.host), action: () => void forwardPrompt(tab) },
      { separator: true },
      ...tabItems(tab),
      { separator: true },
      ...viewItems(),
      { label: 'Check for updates…', action: () => void checkUpdates() },
      { label: 'About TermBridge', action: () => void api.about() }
    ],
    () => {
      if (!document.querySelector('dialog[open]')) term.focus()
    }
  )
}

function toggleFiles(): void {
  const files = active?.files
  if (!active || !files) return
  files.toggle()
  // A panel that was closed while the shell moved on catches up when it is shown.
  if (files.visible && active.fol?.follow && !active.fol.paused && active.cwd) void files.followTo(active.cwd)
  $('toggle-files').classList.toggle('on', files.visible)
  fitTab(active)
  // Hiding the panel, and showing it too: the next keys are for the terminal (its path box takes the focus only by a click).
  focusTab(active)
}

function cycle(step: number): void {
  if (!active || tabs.length < 2) return
  // Same rule as clicking the next tab: it replaces the focused cell unless already shown.
  activate(tabs[(tabs.indexOf(active) + step + tabs.length) % tabs.length])
}

/** Adds the tab-bar entry and the pane behaviour every kind of tab shares. */
function addTab(tab: Tab): void {
  const { pane, tabEl, dot } = tab
  const text = document.createElement('span')
  tab.label = text
  const close = document.createElement('button')
  close.textContent = '✕'
  close.title = 'Close tab (Ctrl+Shift+W)'
  tabEl.className = 'tab'
  tabEl.dataset['sessionId'] = tab.id
  pane.dataset['sessionId'] = tab.id
  // A coloured host stripes its tab and tints its icon; the stripe reads --host-color (see style.css).
  const hostColor = colorValue(tab.host.color)
  if (hostColor) {
    tabEl.classList.add('colored')
    tabEl.style.setProperty('--host-color', hostColor)
  }
  dot.className = 'dot'
  const rec = document.createElement('span')
  rec.className = 'rec'
  rec.textContent = 'REC'
  rec.hidden = true
  tab.rec = rec
  // Not the red REC of session logging: the orange MACRO marker is for macro recording and replay.
  const macro = document.createElement('span')
  macro.className = 'macro'
  macro.hidden = true
  tab.macroMark = macro
  const colorMark = document.createElement('span')
  colorMark.className = 'tab-colors'
  tab.colorMark = colorMark
  showTabColors(tab)
  // The red video marker ("REC 0:42"): only while this tab is recorded as a video (see "video recording" below).
  const vmark = document.createElement('span')
  vmark.className = 'vrec'
  vmark.hidden = true
  vmark.title = 'This tab is being recorded as a video'
  tab.vmark = vmark
  tabEl.append(dot, hostIcon(tab.host, 'tab-icon'), text, colorMark, rec, vmark, macro, close)
  $('tabs').append(tabEl)
  tabs.push(tab)
  showTitle(tab)

  // A press on a tab activates it at once (below); dragging it onto a pane first puts the panes back as they were before the press.
  let before: { shown: Tab[]; active: Tab | undefined } | undefined
  tabEl.addEventListener('pointerdown', () => {
    before = { shown: [...shown], active }
  })
  dragToPane(tabEl, tab, () => {
    if (!before) return
    shown = before.shown.filter((t) => tabs.includes(t))
    active = before.active && tabs.includes(before.active) ? before.active : active
    layout()
  })
  // The handle at the top of the pane in split view: shows on hover (style.css), drag it onto another pane to swap them.
  const handle = document.createElement('div')
  handle.className = 'pane-handle'
  handle.title = 'Drag onto another pane to swap them'
  const grip = document.createElement('span')
  grip.className = 'pane-handle-grip'
  grip.textContent = '\u22EE\u22EE'
  const handleLabel = document.createElement('span')
  handleLabel.className = 'pane-handle-title'
  handle.append(grip, handleLabel)
  pane.append(handle)
  tab.handle = handle
  tab.handleLabel = handleLabel
  dragToPane(handle, tab, () => undefined)
  // Only while the pointer is in the top strip of the pane, so the handle never covers text the user is pointing at.
  pane.addEventListener(
    'mousemove',
    (ev) => {
      const near = settings.split !== 'single' && ev.clientY - pane.getBoundingClientRect().top < 34
      if (near !== pane.classList.contains('near-top')) pane.classList.toggle('near-top', near)
    },
    true
  )
  pane.addEventListener('mouseleave', () => pane.classList.remove('near-top'))
  // The helper program that ended this tab is missing or blocked: the message is in the tab, this opens the folder it should be in.
  const helperBar = document.createElement('div')
  helperBar.className = 'helper-bar'
  helperBar.hidden = true
  const helperButton = document.createElement('button')
  helperButton.type = 'button'
  helperButton.textContent = 'Open the folder'
  helperButton.title = 'Open the folder where the helper program should be'
  helperButton.addEventListener('click', () => {
    api.openHelperFolder(tab.id)
    focusTab(tab)
  })
  helperBar.append(helperButton)
  pane.append(helperBar)
  tab.helperBar = helperBar
  showTitle(tab)

  tabEl.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || ev.target === close) return
    // The tab is no focusable element, so after this handler the browser's own click handling would drop the focus to the page and
    // undo what activate() just did: the terminal is focused, then not. Taking the default away keeps the keyboard in the terminal.
    ev.preventDefault()
    activate(tab)
  })
  // Focus follows the pane being clicked. The click itself focuses the right element (the terminal, a file panel
  // input) and keeps its drag-selection; a click on anything that cannot take the focus (the pane's padding, a row
  // of the file panel, the strip under the last line) would drop it to the page, so that goes to the terminal.
  pane.addEventListener(
    'mousedown',
    (ev) => {
      if (active !== tab) activate(tab, false)
      if (ev.button === 0 && tab.term && !(ev.target as Element).closest(TAKES_FOCUS)) {
        ev.preventDefault()
        focusTab(tab)
      }
    },
    true
  )
  // A button in the file panel keeps the focus after its click: the keyboard goes back to the terminal (unless the button opened a dialog).
  pane.addEventListener('click', (ev) => {
    if ((ev.target as Element).closest('.files button') && !document.querySelector('dialog[open]')) focusTab(tab)
  })
  pane.addEventListener('focusin', () => {
    if (active !== tab) activate(tab, false)
  })
  tabEl.addEventListener('auxclick', (ev) => {
    if (ev.button === 1) closeTab(tab)
  })
  tabEl.addEventListener('contextmenu', (ev) => {
    ev.preventDefault()
    showMenu(ev.clientX, ev.clientY, tabItems(tab), () => {
      if (!document.querySelector('dialog[open]')) focusTab(active)
    })
  })
  close.addEventListener('click', () => closeTab(tab))
}

/** Opens a VNC or RDP host in a tab of its own. */
function openDesktopTab(host: HostInfo, adopt?: { sessionId: string; snapshot: DesktopSnapshot }, restore?: RestoreTab, title?: string): void {
  const id = adopt?.sessionId ?? restore?.id ?? crypto.randomUUID()
  const pane = document.createElement('div')
  pane.className = 'term desktop-pane'
  const tab: Tab = { id, host, title: handTitle(title, adopt?.snapshot, restore), state: adopt?.snapshot.state ?? 'connecting', pane, tabEl: document.createElement('div'), dot: document.createElement('span') }
  const hooks = { state: (state: SessionState) => setState(tab, state), isActive: () => active === tab }
  const view = protocolOf(host) === 'rdp' ? new RdpView(api, id, host, hooks) : new VncView(api, id, host, hooks)
  tab.view = view
  pane.append(view.el)
  $('terms').append(pane)
  addTab(tab)
  setState(tab, tab.state)
  activate(tab)
  if (adopt) {
    if (adopt.snapshot.temporary) temporaryIds.add(host.id)
    view.adopt(adopt.snapshot.state)
  } else if (restore) view.waiting()
  else connect(tab)
  markLiveHosts()
}

/** Opens a tab for the host; `title` and `colors` are what was set by hand on the tab it copies (Duplicate tab). */
function openTab(host: HostInfo, title?: string, colors?: TermColors): void {
  if (!isTerminalHost(host)) return openDesktopTab(host, undefined, undefined, title)
  void openTerminalTab(host, undefined, undefined, title, colors)
}

/** The hand-set title a new tab starts with: the one asked for, else the one a moved tab or a restored tab carries. */
function handTitle(title: string | undefined, snapshot?: { title?: string }, restore?: RestoreTab): string | undefined {
  return tidyTabTitle(title ?? snapshot?.title ?? restore?.title) || undefined
}

/**
 * Makes a terminal tab. Normally it connects a new session. With `adopt` it takes over a session
 * another window was showing: no connection is made, and the terminal is first filled from the
 * old tab's snapshot. (Without an adopt there is no await, so the tab exists when this returns.)
 */
async function openTerminalTab(host: HostInfo, adopt?: { sessionId: string; snapshot: TerminalSnapshot }, restore?: RestoreTab, title?: string, colors?: TermColors): Promise<Tab> {
  const snapshot = adopt?.snapshot
  // Colours given to this tab by hand: from the tab it copies, the tab it was moved from or the last session (checked again, they come from outside).
  const own = tidyColors(colors ?? snapshot?.colors ?? restore?.colors)
  const look = colorsOf(host, own)
  const font = fontOf(host)
  const term = new Terminal({
    // The snapshot is written at the size it was taken at, and the terminal then fits its new pane.
    ...(snapshot ? { cols: snapshot.cols, rows: snapshot.rows } : {}),
    // A fixed size is the size from the start, so the first thing the server hears is that size.
    ...(font.fixed ? { cols: font.cols, rows: font.rows } : {}),
    fontFamily: fontStack(font.family),
    fontSize: font.size,
    fontWeight: font.bold ? 'bold' : 'normal',
    scrollback: settings.scrollback,
    cursorBlink: look.cursorBlink,
    cursorStyle: look.cursorStyle,
    drawBoldTextInBrightColors: look.boldBright,
    rightClickSelectsWord: false,
    // The search addon highlights matches with decorations, which xterm.js still marks as proposed.
    allowProposedApi: true,
    theme: xtermTheme(look)
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  const search = new SearchAddon({ highlightLimit: 10000 })
  term.loadAddon(search)
  const serialize = new SerializeAddon()
  term.loadAddon(serialize)
  // Before the terminal is opened: nothing is drawn while the old content is written back, and
  // the cursor, modes and scrollback come out as they were.
  if (snapshot) await new Promise<void>((resolve) => term.write(snapshot.screen, resolve))
  // Ctrl+click opens a link; a plain click must stay a normal terminal click. Plain web addresses come from the web-links addon,
  // OSC 8 links (http, https, file) and file paths from TermLinks (see term-links.ts); the addon is first, so a URL stays a URL.
  const links = new TermLinks(
    term,
    {
      mode: () => (isSshHost(tab.host) ? 'ssh' : isLocalHost(tab.host) ? 'local' : 'none'),
      ready: () => tab.state === 'connected',
      cwd: () => tab.cwd,
      stat: (paths) => (isSshHost(tab.host) ? api.linkStat(tab.id, paths) : api.linkStatLocal(paths)),
      open: (t) => linkOpen(tab, t)
    },
    () => !!settings.editorPath.trim()
  )
  term.options.linkHandler = links.handler
  term.loadAddon(
    new WebLinksAddon(
      (ev, uri) => {
        if (ev.ctrlKey) void openLink(tab, uri)
      },
      { hover: (ev, text) => links.urlHover(ev, text), leave: () => links.urlLeave() }
    )
  )
  term.registerLinkProvider(links.provider)

  const pane = document.createElement('div')
  pane.className = 'term'
  const id = adopt?.sessionId ?? restore?.id ?? crypto.randomUUID()
  // Only SSH has remote files (SFTP): a local, Telnet or COM port tab has no panel at all.
  const files = !isSshHost(host) ? undefined : new FilesPanel(api, id, ask, () => settings.editorPath.trim(), reportSoon, fileSort(), sortFilesBy)
  const wrap = document.createElement('div')
  wrap.className = 'term-wrap'
  const inner = document.createElement('div')
  inner.style.cssText = 'width:100%;height:100%'
  wrap.append(inner)
  const find = new FindBar(term, search, () => findColors(colorsOf(tab.host, tab.colors)))
  if (files) {
    files.el.append(filesSplitter(pane))
    addFilesDock(pane, files.el)
    pane.append(files.el)
  }
  pane.append(wrap, find.el)
  stylePane(pane, host, own)
  $('terms').append(pane)

  const tab: Tab = { id, host, links, title: handTitle(title, snapshot, restore), colors: own, state: snapshot?.state ?? 'connecting', term, fit, files, find, serialize, pane, tabEl: document.createElement('div'), dot: document.createElement('span') }
  addTab(tab)
  setState(tab, tab.state)
  multiTabOpened(tab)
  if (files) {
    tab.fol = newFollow(host)
    files.onFollowToggle = () => toggleFollow(tab)
    files.onGoTerminal = (dir) => goToFolder(tab, dir)
    showFollow(tab)
  }
  if (snapshot) {
    if (snapshot.temporary) temporaryIds.add(host.id)
    showRec(tab, snapshot.logFile)
    if (snapshot.files) files?.restore(snapshot.files)
    tab.cwd = snapshot.cwd
    // A tab that moved here keeps what it knew about its shell (it does not log in again).
    if (snapshot.folder && tab.fol) {
      tab.fol.follow = snapshot.folder.follow
      tab.fol.watch.remember(snapshot.folder.host)
      tab.fol.seen = snapshot.folder.seen
      tab.fol.paused = snapshot.folder.paused
      tab.fol.setup = (['pending', 'done', 'skipped', 'unsupported'] as const).find((s) => s === snapshot.folder?.setup) ?? 'pending'
      showFollow(tab)
    }
  }
  if (restore) {
    // Reopened from the last session: the file panel and the folder are put back once the session connects.
    if (restore.files) files?.preset(restore.files)
    tab.cwd = restore.cwd
    // Only shells that can be told `cd` in Unix words go back to their folder (a PowerShell or cmd tab starts in its start folder).
    tab.restoreCwd = canRestoreFolder(host) ? restore.cwd : undefined
  }

  term.open(inner)

  // OSC 7: the shell reports its working folder (file://host/path) after each command, if set up to (see Settings > Start-up).
  // It is kept for the session record, so a reopened tab can return to it. Consumed: nothing is shown.
  term.parser.registerOscHandler(7, (data) => {
    const report = parseOsc7Report(data)
    if (report) folderReported(tab, report.host, report.path)
    return true
  })

  // OSC 52 lets a remote program put text on the clipboard. Claude Code, tmux and vim use it
  // for their own selections, which a plain drag makes once they have taken the mouse.
  // Only writes are honoured: a request to read the clipboard ("?") is ignored.
  term.parser.registerOscHandler(52, (data) => {
    if (!settings.remoteCopy) return true
    const sep = data.indexOf(';')
    const payload = sep >= 0 ? data.slice(sep + 1) : ''
    if (!payload || payload === '?' || payload.length > 8 * 1024 * 1024) return true
    try {
      const bytes = Uint8Array.from(atob(payload.replace(/\s+/g, '')), (c) => c.charCodeAt(0))
      const text = new TextDecoder().decode(bytes)
      if (text) {
        api.clipboardWrite(text)
        if (active === tab && !settings.hostsHidden) notice('Copied to the clipboard by the remote program.')
      }
    } catch {
      // Not base64: nothing to copy.
    }
    return true
  })

  // Keys: only Ctrl+Shift combos and Shift+Insert are taken by the app. Everything else,
  // Ctrl+A included, reaches the remote side untouched so GNU screen keeps all its bindings.
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true
    const ctrlShift = ev.ctrlKey && ev.shiftKey && !ev.altKey
    // Typing in a tab that replays a macro stops the replay (the key itself still goes through).
    // Not a bare modifier, and not Copy: neither sends anything.
    if (tab.macroPlay && !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(ev.key) && !(ctrlShift && ev.code === 'KeyC')) userTyped(tab)
    // Function keys, Home/End and Backspace follow the keyboard settings (PuTTY-style modes).
    const seq = keySequence(ev, settings)
    if (seq !== null) {
      ev.preventDefault()
      if (tab.state === 'connected') sendInput(tab, seq, false, true)
      return false
    }
    if (ctrlShift && ev.code === 'KeyR' && macroKeyFree()) {
      // Normally the page-wide handler has taken this already; this keeps the key from the remote host regardless.
      ev.preventDefault()
      toggleRecording(tab)
      return false
    }
    if (ctrlShift && ev.code === 'KeyM' && multiKeyFree()) {
      ev.preventDefault()
      toggleMulti()
      return false
    }
    if (ctrlShift && ev.code === 'KeyD' && detachKeyFree()) {
      // Normally the page-wide handler has taken this already; this keeps the key from the remote host regardless.
      ev.preventDefault()
      detachActive()
      return false
    }
    if (ctrlShift && ev.code === 'KeyC') {
      ev.preventDefault()
      if (term.hasSelection()) api.clipboardWrite(term.getSelection())
      return false
    }
    if ((ctrlShift && ev.code === 'KeyV') || (ev.shiftKey && !ev.ctrlKey && !ev.altKey && ev.code === 'Insert')) {
      ev.preventDefault()
      void paste(tab, term)
      return false
    }
    return true
  })

  // Copy on select. When the remote app has mouse reporting on (screen with mousetrack,
  // vim, htop...), a plain drag belongs to that app and Shift+drag selects locally instead.
  let copyTimer: number | undefined
  let selected = ''
  const copySoon = (): void => {
    // The selection can be gone by the time the timer fires (xterm.js clears it on user
    // input, which includes mouse reports), so remember what was selected now.
    const now = term.getSelection()
    if (now) selected = now
    window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => {
      const text = term.getSelection() || selected
      selected = ''
      if (!settings.copyOnSelect) return
      // Stepping through find results moves the selection; that is not the user copying.
      if (find.searchedRecently()) return
      if (text) api.clipboardWrite(text)
    }, 100)
  }
  term.onSelectionChange(copySoon)
  // Also copy when a drag ends: re-selecting the same text raises no change event, yet the
  // clipboard may hold something else by then.
  // Capture phase, because xterm.js stops the event when Shift forces a selection. A plain
  // drag under mouse reporting belongs to the remote app and must not re-copy anything.
  inner.addEventListener(
    'mousedown',
    (ev) => {
      if (ev.button === 0 && (ev.shiftKey || term.modes.mouseTrackingMode === 'none')) {
        document.addEventListener('mouseup', copySoon, { once: true })
      }
    },
    true
  )
  // Any-motion tracking (DECSET 1003, as Claude Code uses) reports every button-less move,
  // and xterm.js sends those reports as user input, which clears the selection. Hold the
  // hover reports back while a selection is shown so it stays until a click or key.
  inner.addEventListener(
    'mousemove',
    (ev) => {
      if (!ev.buttons && term.modes.mouseTrackingMode === 'any' && term.hasSelection()) {
        ev.stopPropagation()
      }
    },
    true
  )

  // xterm.js treats Shift+click as "extend the current selection", so with no mouse
  // reporting a Shift+drag selects nothing. Replay the press without Shift so that
  // Shift+drag always starts a fresh selection, the same as it does under mouse reporting.
  inner.addEventListener(
    'mousedown',
    (ev) => {
      if (ev.button !== 0 || !ev.shiftKey || term.modes.mouseTrackingMode !== 'none') return
      ev.stopImmediatePropagation()
      ev.target?.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          view: window,
          detail: ev.detail,
          button: 0,
          buttons: ev.buttons,
          clientX: ev.clientX,
          clientY: ev.clientY,
          screenX: ev.screenX,
          screenY: ev.screenY,
          altKey: ev.altKey,
          ctrlKey: ev.ctrlKey,
          shiftKey: false
        })
      )
    },
    true
  )

  // Right-click opens the menu or pastes, as chosen in Settings. When the remote app asked
  // for mouse events the click is theirs; Shift or Ctrl + right-click then acts locally.
  wrap.addEventListener('contextmenu', (ev) => {
    ev.preventDefault()
    if (term.modes.mouseTrackingMode !== 'none' && !ev.shiftKey && !ev.ctrlKey) return
    if (settings.rightClick === 'paste' && !ev.ctrlKey) void paste(tab, term)
    else terminalMenu(tab, term, ev.clientX, ev.clientY, links.hovered)
  })

  // Which onData is the user's: xterm emits it synchronously while handling a key, text, IME or
  // paste event, so a flag held for that event (cleared in a later task) tells it from a reply.
  // Composition text is read by xterm in a timeout after compositionend: that flag lasts longer.
  // Mouse events are not listed: mouse reports are never recorded.
  const userEvent = (hold: number) => (): void => {
    tab.userInput = true
    window.setTimeout(() => (tab.userInput = false), hold)
  }
  for (const type of ['keydown', 'keypress', 'input', 'paste']) inner.addEventListener(type, userEvent(0), true)
  // With typing in several tabs on, a paste into a ticked tab is done terminal by terminal (see pasteText).
  inner.addEventListener(
    'paste',
    (ev) => {
      const text = ev.clipboardData?.getData('text/plain') ?? ''
      if (!text || !multiOthers(tab).length) return
      ev.preventDefault()
      ev.stopPropagation()
      pasteText(tab, term, text)
    },
    true
  )
  inner.addEventListener('compositionend', userEvent(60), true)

  term.onData((data) => {
    if (tab.state === 'connected') sendInput(tab, data, false)
    else if (tab.state === 'closed' && data === '\r') connect(tab)
  })
  term.onBinary((data) => {
    if (tab.state === 'connected') sendInput(tab, data, true)
  })
  term.onResize(({ cols, rows }) => api.resize(tab.id, cols, rows))
  new ResizeObserver(() => {
    if (inner.clientWidth > 0 && inner.clientHeight > 0) fitTab(tab)
  }).observe(inner)

  activate(tab)
  if (snapshot) {
    // The session is already connected: only tell it the size of this pane.
    api.resize(tab.id, term.cols, term.rows)
  } else if (restore) {
    // Its turn to connect comes from the main process (session:connect), one tab after the other.
    term.write('\x1b[2mWaiting to reconnect…\x1b[0m\r\n')
  } else {
    connect(tab)
  }
  markLiveHosts()
  return tab
}

api.onData((id, data) => {
  const tab = tabs.find((t) => t.id === id)
  if (tab?.after) tab.after.lastOutput = Date.now()
  if (tab?.term) tab.term.write(data)
  else if (tab?.view) tab.view.log(typeof data === 'string' ? data : new TextDecoder().decode(data))
})

api.onVncData((id, data) => {
  const view = tabs.find((t) => t.id === id)?.view
  if (view instanceof VncView) view.data(data)
})

// A click inside an RDP session's native window never reaches the page: the helper reports it.
api.onRdpFocus((id) => {
  const tab = tabs.find((t) => t.id === id)
  if (tab && active !== tab) activate(tab, false)
})

api.onSftpProgress((id, text) => {
  tabs.find((t) => t.id === id)?.files?.setStatus(text)
})

api.onSftpEditStatus((id, text) => {
  tabs.find((t) => t.id === id)?.files?.editStatus(text)
})

$('toggle-files').addEventListener('click', toggleFiles)

api.onStatus((id, state, message) => {
  const tab = tabs.find((t) => t.id === id)
  if (!tab) return
  // A remote desktop decides its own state: for VNC, "connected" only means the network is up.
  if (tab.view) return tab.view.status(state, message)
  if (!tab.term) return
  const was = tab.state
  setState(tab, state)
  if (state !== 'connected') {
    dropMacros(tab, 'the session ended')
    dropAfterPrompt(tab)
  }
  if (state === 'connected') {
    // The window may have been resized while the connection was being set up.
    api.resize(tab.id, tab.term.cols, tab.term.rows)
    tab.files?.reconnected()
    // Not for a tab that was already connected (one moved here from another window does not reconnect).
    if (was !== 'connected') {
      // A new login: the shell and its host name are new, the tab's own follow switch stays as it was.
      if (tab.fol) {
        tab.fol = { ...newFollow(hosts.find((h) => h.id === tab.host.id) ?? tab.host), follow: tab.fol.follow }
        showFollow(tab)
      }
      startAfterPrompt(tab)
    }
  } else if (state === 'closed') {
    // A reopened tab that could not connect is not sent to its folder by a later reconnect.
    tab.restoreCwd = undefined
    // The text of a missing helper program has the folder in it and may run over several lines.
    const again = tab.helper ? 'try again' : isLocalHost(tab.host) ? 'start the shell again' : 'reconnect'
    tab.term.write(`\r\n\x1b[33m[${(message || 'Disconnected.').replace(/\r?\n/g, ' ')}]\x1b[0m\r\n\x1b[2mPress Enter to ${again}.\x1b[0m\r\n`)
  }
})

// ---------------------------------------------------------------- moving tabs between windows

const fences = new Map<string, () => void>()
api.onMoveFence((moveId) => {
  fences.get(moveId)?.()
  fences.delete(moveId)
})

/**
 * Hands a terminal tab, with its still-connected session, to another window (the steps are
 * described in src/main/windows.ts). The tab stays in this window, unchanged, until the other
 * window has it; if the move fails it simply carries on here. Resolves true once it is gone.
 */
async function moveTab(tab: Tab, target: MoveTarget): Promise<boolean> {
  const { term, serialize, view } = tab
  if (!(term && serialize) && !view) return false
  if (tab.moving || !tabs.includes(tab)) return false
  if (macroBusy(tab)) {
    notice('Stop the macro recording or replay before moving this tab to another window.')
    return false
  }
  tab.moving = true
  tab.tabEl.classList.add('moving')
  if (multiOn) showMulti()
  const moveId = crypto.randomUUID()
  const fenced = new Promise<boolean>((resolve) => {
    fences.set(moveId, () => resolve(true))
    window.setTimeout(() => resolve(false), 20000)
  })
  let moved = false
  try {
    const begun = await api.moveBegin(moveId, tab.id, target)
    if (!begun.ok) {
      notice(begun.message || 'The tab could not be moved.')
      return false
    }
    // A remote desktop stops placing its native window (RDP) from now on.
    view?.suspend()
    const base = { host: tab.host, temporary: temporaryIds.has(tab.host.id), state: tab.state, title: tab.title, colors: tab.colors }
    let snapshot: TabSnapshot | null = null
    if (await fenced) {
      if (term && serialize) {
        // Everything the session sent before the hold is in the terminal's input: let it be parsed.
        await new Promise<void>((resolve) => term.write('', resolve))
        snapshot = {
          kind: 'terminal',
          ...base,
          cols: term.cols,
          rows: term.rows,
          screen: serialize.serialize(),
          logFile: tab.logFile,
          files: tab.files?.snapshot(),
          cwd: tab.cwd,
          folder: tab.fol && { follow: tab.fol.follow, host: tab.fol.watch.remembered, seen: tab.fol.seen, setup: tab.fol.setup, paused: tab.fol.paused }
        }
      } else {
        snapshot = { kind: protocolOf(tab.host) === 'rdp' ? 'rdp' : 'vnc', ...base }
      }
    }
    const r = await api.moveCommit(moveId, snapshot)
    if (!r.ok) {
      notice(r.message || 'The tab could not be moved.')
      return false
    }
    moved = true
    dropTab(tab)
    return true
  } finally {
    fences.delete(moveId)
    if (!moved) {
      tab.moving = false
      tab.tabEl.classList.remove('moving')
      if (multiOn) showMulti()
      view?.resume()
    }
  }
}

// This window takes a tab over from another one.
api.onTabAdopt((adopt) => {
  const done = (ok: boolean): void => api.tabAdopted(adopt.moveId, ok)
  const snapshot = adopt.snapshot
  const failed = (err: unknown): void => {
    api.reportError(`Taking over a tab failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
    done(false)
  }
  if (snapshot?.kind === 'terminal') {
    openTerminalTab(snapshot.host, { sessionId: adopt.sessionId, snapshot }).then(() => done(true), failed)
  } else if (snapshot?.kind === 'vnc' || snapshot?.kind === 'rdp') {
    try {
      openDesktopTab(snapshot.host, { sessionId: adopt.sessionId, snapshot })
      done(true)
    } catch (err) {
      failed(err)
    }
  } else done(false)
})

// A detached window that is being closed while it still has tabs: they go back to the main window first.
let evicting = false
api.onEvict(() => {
  if (evicting) return
  evicting = true
  void (async () => {
    try {
      for (const tab of [...tabs]) {
        // A window that is being closed cannot go on recording or replaying: that is dropped so the tab can move home.
        dropMacros(tab, 'its window is closing')
        if (!(await moveTab(tab, MAIN_WINDOW))) break
      }
    } finally {
      evicting = false
    }
    if (tabs.length === 0) api.closeWindow()
  })()
})

api.onWindows((list) => {
  otherWindows = list.filter((w) => w.id !== windowNumber)
})
// Hosts, folders, snippets or macros were changed in another window.
api.onDataChanged(() => void refreshHosts())
// Settings are kept in localStorage, which every window shares: a change made in another window shows here.
window.addEventListener('storage', (ev) => {
  if (ev.key !== null && ev.key !== SETTINGS_KEY) return
  const next = loadSettings()
  // Split view and the host list are per window.
  next.split = settings.split
  next.splitSizes = settings.splitSizes
  next.hostsHidden = settings.hostsHidden
  settings = next
  fillSettingsForm()
  applySettings(false)
})

window.addEventListener(
  'keydown',
  (ev) => {
    // The palette's own box handles its keys.
    if (palette.isOpen()) return
    if (document.querySelector('dialog[open]')) return
    if (ev.ctrlKey && !ev.altKey && ev.code === 'Tab') {
      cycle(ev.shiftKey ? -1 : 1)
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && (ev.code === 'ArrowLeft' || ev.code === 'ArrowUp')) {
      focusPane(-1)
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && (ev.code === 'ArrowRight' || ev.code === 'ArrowDown')) {
      focusPane(1)
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyW') {
      if (active) closeTab(active)
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyF') {
      toggleFiles()
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyS' && active?.find) {
      openFind(active)
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyD' && detachKeyFree()) {
      detachActive()
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyR' && macroKeyFree()) {
      toggleRecording()
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyM' && multiKeyFree()) {
      toggleMulti()
    } else if (ev.ctrlKey && ev.altKey && !ev.shiftKey && !ev.metaKey && !ev.getModifierState('AltGraph') && ev.code === 'KeyR' && recordKeyFree()) {
      // Ctrl+Alt+R: record the current tab as a video, or stop. (AltGr is Ctrl+Alt on Windows: a key that types a character is not a shortcut.)
      toggleVideo()
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyT') {
      void openLocalShell()
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey && ev.code === 'KeyP') {
      palette.open()
    } else if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && ev.code === 'KeyK' && settings.paletteKey) {
      palette.open()
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && ev.code === 'KeyB') {
      toggleHosts()
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && (ev.code === 'Equal' || ev.code === 'NumpadAdd')) {
      setFontSize(settings.fontSize + 1)
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && (ev.code === 'Minus' || ev.code === 'NumpadSubtract')) {
      setFontSize(settings.fontSize - 1)
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey && (ev.code === 'Digit0' || ev.code === 'Numpad0')) {
      setFontSize(defaults.fontSize)
    } else if (settings.fullScreenKey && shortcutOf(ev) === settings.fullScreenKey) {
      api.toggleFullScreen()
    } else if (
      ev.ctrlKey &&
      ev.altKey &&
      !ev.shiftKey &&
      !ev.metaKey &&
      // AltGr is Ctrl+Alt on Windows: a key that types a character (² on a German keyboard) is not a shortcut.
      !ev.getModifierState('AltGraph') &&
      /^Digit[1-4]$/.test(ev.code) &&
      putActiveInPane(Number(ev.code.slice(5)))
    ) {
      // Ctrl+Alt+1..4: the active tab goes to that pane.
    } else {
      return
    }
    ev.preventDefault()
    ev.stopPropagation()
  },
  true
)

// ---------------------------------------------------------------- command palette, updates, text box

/** A plain-text box (licence texts, release notes). The text goes in as text, never as HTML. */
const textDialog = $<HTMLDialogElement>('text-dialog')
function showText(title: string, text: string): void {
  $('text-title').textContent = title
  $('text-body').textContent = text
  $('text-body').scrollTop = 0
  if (!textDialog.open) textDialog.showModal()
}
$('text-close').addEventListener('click', () => textDialog.close())
textDialog.addEventListener('close', () => focusTab(active))
api.onShowText(showText)

/** The update bar (main window only) and the checks. */
let updateVersion = ''
const updateBar = $('update-bar')
function hideUpdateBar(): void {
  updateBar.hidden = true
  fitShown()
}
api.onUpdateAvailable((version) => {
  updateVersion = version
  $('update-text').textContent = `TermBridge ${version} is available`
  updateBar.hidden = false
  fitShown()
})
$('update-notes').addEventListener('click', async () => showText(`What's new in TermBridge ${updateVersion}`, await api.updateNotes()))
$('update-download').addEventListener('click', () => void api.updateDownload())
$('update-skip').addEventListener('click', () => {
  api.updateSkip()
  hideUpdateBar()
  notice(`TermBridge ${updateVersion} skipped. The next version will be offered.`)
  focusTab(active)
})
$('update-x').addEventListener('click', () => {
  hideUpdateBar()
  focusTab(active)
})

/** "Check for updates…": the answer is a notice (and the bar, in the main window). */
async function checkUpdates(): Promise<void> {
  const status = $('update-status')
  status.textContent = 'Checking…'
  notice('Checking for updates…')
  let text: string
  try {
    const r = await api.checkForUpdates()
    if (r.status === 'current') text = 'You have the latest version.'
    else if (r.status === 'available') text = detached ? `TermBridge ${r.version} is available. See the main window.` : `TermBridge ${r.version} is available.`
    else text = "Couldn't check for updates (offline, or the project page isn't public yet)."
  } catch {
    text = "Couldn't check for updates (offline, or the project page isn't public yet)."
  }
  status.textContent = text
  notice(text)
}
$('update-now').addEventListener('click', () => void checkUpdates())

/** The command palette (Ctrl+K, Ctrl+Shift+P). What it lists is built when it opens; the matching is shared/palette.ts. */
function paletteItems(): PaletteItem[] {
  const out: PaletteItem[] = []
  const tab = active
  const term = tab?.term && tab.state === 'connected' ? tab : undefined
  for (const t of tabs) out.push({ id: `tab:${t.id}`, kind: 'tab', title: tabTitle(t), extra: hostAddress(t.host), hint: t === tab ? 'this tab' : undefined, run: () => activate(t) })
  for (const h of hosts) {
    out.push({ id: `host:${h.id}`, kind: 'host', title: h.folder ? `${h.folder} \u203a ${h.name}` : h.name, extra: hostAddress(h), hint: hostAddress(h), remember: true, run: () => openTab(h) })
  }
  for (const sn of snippets.filter((x) => !x.hostId || x.hostId === tab?.host.id)) {
    out.push({ id: `snippet:${sn.id}`, kind: 'snippet', title: sn.name, hint: term ? 'send' : 'needs a connected terminal', disabled: !term, remember: true, run: () => term && sendSnippet(term, sn) })
  }
  const macroFree = !!term && !term.macroRec && !term.macroPlay
  for (const m of macros) {
    out.push({ id: `macro:${m.id}`, kind: 'macro', title: m.name, hint: macroFree ? macroSummary(m) : 'needs an idle connected terminal', disabled: !macroFree, remember: true, run: () => term && void startReplay(term, m) })
  }
  for (const sh of localShells) {
    out.push({ id: `shell:${sh.id}`, kind: 'shell', title: `Local terminal: ${sh.label}`, extra: 'new tab shell', hint: sh.id === defaultShell()?.id ? 'Ctrl+Shift+T' : undefined, remember: true, run: () => void openLocalShell(sh) })
  }
  const cmd = (key: string, title: string, run: () => void, o: { hint?: string; disabled?: boolean; extra?: string } = {}): void => {
    out.push({ id: `cmd:${key}`, kind: 'command', title, extra: o.extra, hint: o.hint, disabled: o.disabled, remember: true, run })
  }
  const click = (id: string) => () => $(id).click()
  const has = !!tab
  for (const m of SPLITS) cmd(`split.${m}`, `Split view: ${SPLIT_LABELS[m]}`, () => setSplit(m), { extra: 'layout panes', hint: settings.split === m ? 'current' : undefined })
  if (settings.split === 'single') {
    for (const edge of ['left', 'right', 'top', 'bottom'] as Edge[]) {
      cmd(`pane.${edge}`, `Move current tab to pane: ${edgeLabel(edge)}`, () => tab && splitWith(tab, edge), { extra: 'split show place side', disabled: !tab || (shown[0] ?? active) === tab })
    }
  } else {
    paneNames(settings.split).forEach((name, i) => {
      cmd(`pane.${i + 1}`, `Move current tab to pane: ${name}`, () => tab && putInPane(tab, i), {
        extra: 'split show place pane swap',
        hint: i < 4 ? `Ctrl+Alt+${i + 1}` : undefined,
        disabled: !tab || (i >= shown.length && shown.includes(tab))
      })
    })
  }
  if (!detached) cmd('hosts', settings.hostsHidden ? 'Show the host list' : 'Hide the host list', toggleHosts, { hint: 'Ctrl+Shift+B', extra: 'toggle sidebar' })
  cmd('files', tab?.files?.visible ? 'Hide the file panel' : 'Show the file panel', toggleFiles, { hint: 'Ctrl+Shift+F', disabled: !tab?.files, extra: 'sftp remote files toggle' })
  if (!detached) {
    for (const side of ['left', 'right', 'float'] as const) cmd(`dock.hosts.${side}`, `Host list: ${side === 'float' ? 'float' : 'dock ' + side}`, () => dockHosts(side), { extra: 'panel move' })
  }
  for (const side of ['left', 'right', 'float'] as const) cmd(`dock.files.${side}`, `File panel: ${side === 'float' ? 'float' : 'dock ' + side}`, () => dockFiles(side), { extra: 'panel move sftp' })
  cmd('record', tab?.video ? 'Stop recording this tab' : 'Start recording this tab', () => toggleVideo(tab), {
    hint: recordKeyFree() ? RECORD_KEY : undefined,
    disabled: !tab || (!tab.video && (!canRecord(tab) || !!tab.videoBusy)),
    extra: 'video record film capture screen'
  })
  if (tab?.video) cmd('record.pause', tab.video.rec.paused ? 'Resume recording' : 'Pause recording', () => pauseVideo(tab), { extra: 'video record' })
  cmd('rename', 'Rename tab…', () => tab && void renameTab(tab), { disabled: !has })
  cmd('tabcolors', 'Tab colours…', () => tab && void tabColors(tab), { disabled: !tab?.term, extra: 'colors color theme' })
  if (tab?.colors) cmd('tabcolors.reset', 'Reset tab colours', () => setTabColors(tab, undefined), { extra: 'colors' })
  cmd('duplicate', 'Duplicate tab', () => tab && openTab(tab.host, tab.title, tab.colors), { disabled: !has })
  cmd('detach', detached ? 'Move tab to the main window' : 'Move tab to a new window', detachActive, { hint: detachKeyFree() ? DETACH_KEY : undefined, disabled: !has, extra: 'detach' })
  cmd('close', 'Close tab', () => tab && closeTab(tab), { hint: 'Ctrl+Shift+W', disabled: !has })
  cmd('closeothers', 'Close other tabs', () => tab && [...tabs].forEach((t) => t !== tab && closeTab(t)), { disabled: tabs.length < 2 })
  cmd('reconnect', tab && isLocalHost(tab.host) ? 'Restart shell' : 'Reconnect', () => tab && connect(tab), { disabled: tab?.state !== 'closed' })
  if (tab && isSerialHost(tab.host)) {
    const ready = tab.state === 'connected'
    cmd('serial.break', 'Send Break (COM port, 250 ms)', () => void serialControl(tab, 'break'), { disabled: !ready, extra: 'serial com line' })
    cmd('serial.dtr', tab.dtr === false ? 'Turn DTR on (COM port)' : 'Turn DTR off (COM port)', () => void serialControl(tab, 'dtr', tab.dtr === false), { disabled: !ready, extra: 'serial com line toggle' })
    cmd('serial.rts', tab.rts === false ? 'Turn RTS on (COM port)' : 'Turn RTS off (COM port)', () => void serialControl(tab, 'rts', tab.rts === false), { disabled: !ready, extra: 'serial com line toggle' })
    cmd('serial.clear', 'Clear screen', () => tab.term && clearScreen(tab.term), { disabled: !tab.term, extra: 'serial clear terminal' })
  }
  cmd('find', 'Find in the terminal…', () => openFind(tab), { hint: 'Ctrl+Shift+S', disabled: !tab?.find, extra: 'search' })
  cmd('copyall', 'Copy all output', () => tab?.term && copyAllOutput(tab.term), { disabled: !tab?.term })
  cmd('logging', tab?.logFile ? 'Stop logging' : 'Start logging…', () => tab && (tab.logFile ? void api.stopLog(tab.id) : void startLogging(tab)), { disabled: !tab?.term || (!tab.logFile && tab.state !== 'connected'), extra: 'session log record' })
  cmd('macro', tab?.macroRec ? 'Stop recording macro' : 'Start recording macro', () => toggleRecording(), { hint: macroKeyFree() ? MACRO_KEY : undefined, disabled: !term && !tab?.macroRec })
  cmd('multi', multiOn ? 'Stop typing in several tabs' : 'Type in several tabs', toggleMulti, { hint: multiKeyFree() ? MULTI_KEY : undefined, extra: 'multi broadcast' })
  cmd('local', 'New local terminal (default shell)', () => void openLocalShell(), { hint: 'Ctrl+Shift+T', extra: 'powershell cmd bash wsl' })
  cmd('newhost', 'New host…', () => editHost(), { extra: 'add server' })
  cmd('newfolder', 'New folder…', () => void newFolder(), { extra: 'host list' })
  cmd('profiles', 'Password profiles…', () => profileManager.open(), { extra: 'user name password sign in' })
  cmd('putty', 'Import PuTTY sessions', click('putty-import'))
  cmd('moba', 'Import MobaXterm sessions', click('moba-import'))
  cmd('mrng', 'Import mRemoteNG connections', click('mrng-import'), { extra: 'confcons' })
  cmd('vault.export', 'Export hosts and passwords (vault)…', click('vault-export'), { extra: 'backup save' })
  cmd('vault.import', 'Import hosts and passwords (vault)…', click('vault-import'), { extra: 'restore load' })
  cmd('timers', 'Timers and timesheet…', click('timers'), { extra: 'stopwatch countdown pomodoro alarm week summary' })
  cmd('snippets', 'Manage snippets and macros…', openSnippets)
  cmd('settings', 'Settings…', openSettings, { extra: 'preferences options' })
  cmd('events', 'Event log…', () => void openEventLog(), { extra: 'errors history' })
  cmd('font.up', 'Larger text', () => setFontSize(settings.fontSize + 1), { hint: 'Ctrl+Shift++', extra: 'font size zoom' })
  cmd('font.down', 'Smaller text', () => setFontSize(settings.fontSize - 1), { hint: 'Ctrl+Shift+-', extra: 'font size zoom' })
  cmd('font.reset', 'Default text size', () => setFontSize(defaults.fontSize), { hint: 'Ctrl+Shift+0', extra: 'font size zoom' })
  cmd('fullscreen', 'Full screen', () => api.toggleFullScreen(), { hint: settings.fullScreenKey || undefined })
  cmd('updates', 'Check for updates…', () => void checkUpdates(), { extra: 'new version upgrade' })
  cmd('about', 'About TermBridge', () => void api.about(), { extra: 'licence license version' })
  return out
}

const palette = initPalette({
  items: paletteItems,
  more: async () => {
    try {
      const others = await api.paletteOtherTabs()
      return others.map(
        (t): PaletteItem => ({ id: `wtab:${t.windowId}:${t.id}`, kind: 'tab', title: t.title, extra: t.windowLabel, hint: t.windowLabel, run: () => api.paletteGoto(t.windowId ?? 0, t.id) })
      )
    } catch {
      return []
    }
  },
  typed: (text) => {
    const target = parseQuick(text)
    if (!target) return null
    return { id: 'connect:typed', kind: 'connect', title: `Connect to ${describeQuick(target)}`, run: () => void quickConnect(target, text) }
  },
  usage: () => settings.paletteUsage,
  setUsage: (list) => {
    settings = { ...settings, paletteUsage: list }
    persist()
  },
  closed: () => {
    if (!document.querySelector('dialog[open]')) focusTab(active)
  }
})
// Another window's palette picked one of this window's tabs.
api.onPaletteGoto((tabId) => {
  const t = tabs.find((x) => x.id === tabId)
  if (t) activate(t)
})

// ---------------------------------------------------------------- host list

// Ctrl+wheel changes the text size, as in most terminals and browsers.
window.addEventListener(
  'wheel',
  (ev) => {
    if (!ev.ctrlKey || document.querySelector('dialog[open]')) return
    if ((ev.target as Element | null)?.closest?.('.desktop')) return
    ev.preventDefault()
    ev.stopPropagation()
    if (ev.deltaY !== 0) setFontSize(settings.fontSize + (ev.deltaY < 0 ? 1 : -1))
  },
  { capture: true, passive: false }
)

const COLLAPSED_KEY = 'termbridge.collapsedFolders'
function collapsedFolders(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[])
  } catch {
    return new Set()
  }
}
function setCollapsedKeys(keys: string[]): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(keys))
  } catch {
    // The folders then reopen next time; nothing else depends on this.
  }
}
function setCollapsed(path: string, collapsed: boolean): void {
  const set = collapsedFolders()
  if (collapsed) set.add(path)
  else set.delete(path)
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set]))
  } catch {
    // The folder then reopens next time; nothing else depends on this.
  }
}

interface FolderNode {
  name: string
  path: string
  folders: Map<string, FolderNode>
  hosts: HostInfo[]
}

/** The user name a host connects with: its own, or its password profile's when that has one. */
function shownUser(h: HostInfo): string {
  return effectiveUsername(h, profiles.find((p) => p.id === h.profileId))
}

/** What a local host runs, in words: "PowerShell 7", "Ubuntu (WSL)", "Custom: tool.exe". */
function shellText(h: HostInfo): string {
  const id = h.shell ?? ''
  if (id === CUSTOM_SHELL) return `Custom: ${baseName(h.shellPath ?? '') || 'program'}`
  const known = localShells.find((s) => s.id === id)
  if (known) return known.label
  const kind = kindOfId(id)
  return kind ? shellLabel(kind, distroOfId(id)) : 'Local terminal'
}

function hostAddress(h: HostInfo): string {
  const p = protocolOf(h)
  if (p === 'local') return `Local: ${shellText(h)}`
  if (p === 'serial') return h.serial?.port ? `${h.serial.port} ${formatSerial(h.serial)}` : 'COM port (not chosen yet)'
  const name = shownUser(h)
  const user = name ? (p === 'rdp' && h.domain ? `${h.domain}\\` : '') + name + '@' : ''
  return `${p === 'ssh' ? '' : p + '://'}${user}${h.host}${h.port === DEFAULT_PORTS[p] ? '' : ':' + h.port}`
}

function inFolder(h: HostInfo, path: string): boolean {
  return h.folder === path || !!h.folder?.startsWith(path + '/')
}

/** Saves a host under another folder, leaving everything else (secrets included) as it is. */
async function saveHostFolder(h: HostInfo, folder: string): Promise<void> {
  const r = await api.saveHost({
    id: h.id,
    protocol: h.protocol,
    name: h.name,
    host: h.host,
    port: h.port,
    username: h.username,
    domain: h.domain,
    authType: h.authType,
    keyPath: h.keyPath,
    jumpHostId: h.jumpHostId,
    x11: h.x11,
    logSessions: h.logSessions,
    loginCommand: h.loginCommand,
    reportFolder: h.reportFolder,
    tabTitle: h.tabTitle,
    termColors: h.termColors,
    termFont: h.termFont,
    icon: h.icon,
    color: h.color,
    profileId: h.profileId,
    shell: h.shell,
    shellPath: h.shellPath,
    shellArgs: h.shellArgs,
    startDir: h.startDir,
    enter: h.enter,
    serial: h.serial,
    localEcho: h.localEcho,
    folder
  })
  if (!r.ok) notice(r.message)
}

const NEW_FOLDER_CHOICE = '\u0000new'

/** Every folder path that exists: made folders, folders holding hosts, and the levels above them. */
function knownFolders(): string[] {
  const all = new Set<string>()
  for (const path of [...folders, ...hosts.map((x) => x.folder ?? '')]) {
    const parts = path.split('/').filter(Boolean)
    for (let i = 1; i <= parts.length; i++) all.add(parts.slice(0, i).join('/'))
  }
  return [...all].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
}

async function moveHost(h: HostInfo): Promise<void> {
  const answer = await ask('Move to folder', `Where should "${h.name}" go?`, [
    {
      label: 'Folder',
      secret: false,
      value: h.folder ?? '',
      choices: [
        { value: '', label: '(Top level)' },
        ...knownFolders().map((path) => ({ value: path, label: path })),
        { value: NEW_FOLDER_CHOICE, label: 'New folder…' }
      ]
    }
  ])
  if (!answer) return
  let target = answer[0] ?? ''
  if (target === NEW_FOLDER_CHOICE) {
    const named = await ask('New folder', `A new folder for "${h.name}". Use / for sub-folders.`, [{ label: 'Folder name', secret: false }])
    target = tidyPath(named?.[0] ?? '')
    if (!target) return
    // Make the folder first so it exists even if the move itself fails.
    if (!knownFolders().includes(target)) await api.setFolders([...folders, target])
    const parts = target.split('/')
    for (let i = 1; i < parts.length; i++) setCollapsed(parts.slice(0, i).join('/'), false)
    setCollapsed(target, false)
  }
  await saveHostFolder(h, target)
  await refreshHosts()
}

async function deleteHost(h: HostInfo): Promise<void> {
  if (!window.confirm(`Delete "${h.name}" and its saved password?`)) return
  await api.deleteHost(h.id)
  await refreshHosts()
}

function hostMenu(h: HostInfo, x: number, y: number): void {
  showMenu(x, y, [
    { label: 'Connect', action: () => openTab(h) },
    { separator: true },
    { label: 'Edit…', action: () => editHost(h) },
    { label: 'Duplicate…', action: () => editHost(h, true) },
    { label: 'Move to folder…', action: () => void moveHost(h) },
    // A local terminal signs in to nothing: no profile.
    ...(hasNoSignIn(h) ? [] : [{ label: 'Password profile', submenu: profileItems([h]) }]),
    { separator: true },
    { label: 'Delete', action: () => void deleteHost(h) }
  ])
}

/**
 * The entries of the "Password profile" sub-menu: none (the host's own sign-in), each profile, and the manager.
 * A tick shows what every host in `targets` already has. Choosing one applies it to all of them (folders ask first).
 */
function profileItems(targets: HostInfo[], what = ''): MenuItem[] {
  const same = (id: string | undefined): boolean => targets.length > 0 && targets.every((t) => t.profileId === id)
  return [
    { label: 'None (own sign-in)', checked: same(undefined), action: () => void applyProfile(targets, null, what) },
    ...(profiles.length ? [{ separator: true } as MenuItem] : []),
    ...profiles.map((p): MenuItem => ({ label: p.name, checked: same(p.id), action: () => void applyProfile(targets, p, what) })),
    { separator: true },
    { label: 'Manage profiles…', action: () => profileManager.open() }
  ]
}

/** Makes `targets` sign in with a profile (null: their own). Several hosts, as from a folder, are confirmed first, with the count. */
async function applyProfile(targets: HostInfo[], profile: ProfileInfo | null, what: string): Promise<void> {
  if (!targets.length) return notice('There are no hosts to change.')
  const n = targets.length
  if (what) {
    const text = profile
      ? `Make ${n} host${n === 1 ? '' : 's'} in ${what} sign in with the profile "${profile.name}"?\n\nTheir own user name and password stay saved but are not used while the profile is set.`
      : `Put ${n} host${n === 1 ? '' : 's'} in ${what} back to their own sign-in?`
    if (!window.confirm(text)) return
  }
  const changedCount = await api.setHostsProfile(targets.map((t) => t.id), profile?.id ?? null)
  await refreshHosts()
  notice(
    profile
      ? `Profile "${profile.name}" applied to ${changedCount} host${changedCount === 1 ? '' : 's'}.`
      : `${changedCount} host${changedCount === 1 ? '' : 's'} back to their own sign-in.`
  )
}

/** Tidies a folder path the way the store does: "Lab / Build/" becomes "Lab/Build". */
function tidyPath(path: string): string {
  return path
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean)
    .join('/')
}

/** Moves `from` and everything under it to `to` in the list of made folders. */
function movedFolders(from: string, to: string): string[] {
  return folders.map((x) => (x === from ? to : x.startsWith(from + '/') ? tidyPath(to + x.slice(from.length)) : x)).filter(Boolean)
}

async function newFolder(parent = ''): Promise<void> {
  const answer = await ask(
    'New folder',
    parent ? `Inside "${parent}". Use / for sub-folders.` : 'Use / for sub-folders, e.g. Lab/Build servers.',
    [{ label: 'Folder name', secret: false }]
  )
  const name = tidyPath(answer?.[0] ?? '')
  if (!name) return
  const path = parent ? `${parent}/${name}` : name
  const exists = folders.includes(path) || hosts.some((h) => inFolder(h, path))
  if (exists) return notice(`The folder "${path}" already exists.`)
  await api.setFolders([...folders, path])
  // Make sure the new folder can be seen: open every folder above it.
  const parts = path.split('/')
  for (let i = 1; i < parts.length; i++) setCollapsed(parts.slice(0, i).join('/'), false)
  $<HTMLInputElement>('host-filter').value = ''
  await refreshHosts()
  notice(`Folder "${path}" made. Use "New host here…" or "Move to folder…" to fill it.`)
}

async function renameFolder(node: FolderNode): Promise<void> {
  const answer = await ask('Rename folder', 'Hosts inside move with it. Use / for sub-folders.', [
    { label: 'Folder', secret: false, value: node.path }
  ])
  const to = (answer?.[0] ?? '').trim()
  if (!answer || !to || to === node.path) return
  for (const h of hosts.filter((x) => inFolder(x, node.path))) {
    await saveHostFolder(h, to + (h.folder ?? '').slice(node.path.length))
  }
  await api.setFolders(movedFolders(node.path, tidyPath(to)))
  await refreshHosts()
}

/** Removes a folder level: its hosts and sub-folders move up to the parent. Nothing is deleted. */
async function dissolveFolder(node: FolderNode): Promise<void> {
  const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : ''
  for (const h of hosts.filter((x) => inFolder(x, node.path))) {
    await saveHostFolder(h, parent + (h.folder ?? '').slice(node.path.length))
  }
  await api.setFolders(movedFolders(node.path, parent))
  await refreshHosts()
}

/** The places a folder could be moved to: the top level and every known folder that is not it, below it or already its parent. */
function folderTargets(from: string): string[] {
  return ['', ...knownFolders()].filter((path) => canMoveFolder(from, path))
}

/**
 * Moves a folder, with its hosts and sub-folders, into another ('' = top level). One save in the main process; hosts keep their ids,
 * so open tabs go on working. A folder of the same name at the target is merged with it.
 */
async function moveFolderTo(from: string, target: string): Promise<void> {
  if (!canMoveFolder(from, target)) return
  const before = knownFolders()
  const plan = planFolderMove(from, target, before)
  if (!plan) return
  const r = await api.moveFolder(from, target)
  if (!r.ok) return notice(r.message)
  // The moved folders keep their open or closed state, and the new place is opened so the folder can be seen.
  setCollapsedKeys(reparentCollapsed(collapsedFolders(), from, r.to, before))
  for (const level of withAncestors([parentOf(r.to)])) setCollapsed(level, false)
  $<HTMLInputElement>('host-filter').value = ''
  await refreshHosts()
  notice(r.merged ? `Merged into "${r.to}".` : target ? `Moved "${baseName(from)}" into "${target}".` : `Moved "${baseName(from)}" to the top level.`)
}

async function moveFolderPrompt(node: FolderNode): Promise<void> {
  const targets = folderTargets(node.path)
  if (!targets.length) return
  const answer = await ask('Move folder', `Where should "${node.path}" go? Everything in it moves too.`, [
    {
      label: 'Folder',
      secret: false,
      choices: targets.map((path) => ({ value: path, label: path || '(Top level)' }))
    }
  ])
  if (!answer) return
  await moveFolderTo(node.path, answer[0] ?? '')
}

function folderMenu(node: FolderNode, x: number, y: number): void {
  const inside = hosts.filter((h) => inFolder(h, node.path))
  showMenu(x, y, [
    { label: 'New host here…', action: () => editHost(undefined, false, node.path) },
    { label: 'New folder inside…', action: () => void newFolder(node.path) },
    {
      label: `Connect to all (${inside.length})`,
      disabled: inside.length === 0,
      action: () => inside.forEach((h) => openTab(h))
    },
    // Local terminals in the folder have no sign-in and are left out.
    { label: 'Password profile', disabled: inside.every(hasNoSignIn), submenu: profileItems(inside.filter((h) => !hasNoSignIn(h)), `the folder "${node.path}" (and its sub-folders)`) },
    { separator: true },
    { label: 'Rename folder…', action: () => void renameFolder(node) },
    { label: 'Move to folder…', disabled: folderTargets(node.path).length === 0, action: () => void moveFolderPrompt(node) },
    { label: 'Remove folder (keep hosts)', action: () => void dissolveFolder(node) }
  ])
}

// ---- Drag and drop: a host row can be dropped on a folder, or on the empty list for the top level.

const HOST_DRAG_TYPE = 'application/x-termbridge-host'
let openTimer: number | undefined
let openTimerPath: string | undefined

function clearDropTargets(): void {
  for (const el of $('hosts').querySelectorAll('.drop-target')) el.classList.remove('drop-target')
  $('hosts').classList.remove('drop-target')
  window.clearTimeout(openTimer)
  openTimerPath = undefined
}

/** The folder a drag over `el` would drop into: a folder row, or the bare list. Undefined over a host row. */
function dropTarget(el: EventTarget | null): { path: string; el: HTMLElement } | undefined {
  const target = el as Element | null
  const row = target?.closest?.<HTMLElement>('.folder-row')
  if (row) return { path: row.dataset['path'] ?? '', el: row }
  if (target === $('hosts')) return { path: '', el: $('hosts') }
  return undefined
}

function isHostDrag(ev: DragEvent): boolean {
  return !!ev.dataTransfer && Array.from(ev.dataTransfer.types).includes(HOST_DRAG_TYPE)
}

// A folder row can be dragged too. The browser hides what is being dragged until the drop, so the folder's path is kept here.
const FOLDER_DRAG_TYPE = 'application/x-termbridge-folder'
let draggedFolder: string | undefined

function isFolderDrag(ev: DragEvent): boolean {
  return !!ev.dataTransfer && Array.from(ev.dataTransfer.types).includes(FOLDER_DRAG_TYPE)
}

$('hosts').addEventListener('dragover', (ev) => {
  const folderDrag = isFolderDrag(ev)
  if (!isHostDrag(ev) && !folderDrag) return
  const t = dropTarget(ev.target)
  // A folder is not offered a place inside itself or where it already is: no highlight, and the drop does nothing.
  if (!t || (folderDrag && !(draggedFolder !== undefined && canMoveFolder(draggedFolder, t.path)))) {
    clearDropTargets()
    return
  }
  // preventDefault is what marks this place as a valid drop target.
  ev.preventDefault()
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move'
  if (!t.el.classList.contains('drop-target')) {
    clearDropTargets()
    t.el.classList.add('drop-target')
  }
  // Resting on a closed folder opens it, so a host can be dropped into a sub-folder inside.
  const li = t.el.parentElement
  if (t.path && li?.classList.contains('folder') && !li.classList.contains('open') && openTimerPath !== t.path) {
    window.clearTimeout(openTimer)
    openTimerPath = t.path
    openTimer = window.setTimeout(() => {
      li.classList.add('open')
      setCollapsed(t.path, false)
    }, 600)
  }
})
$('hosts').addEventListener('dragleave', (ev) => {
  if (!$('hosts').contains(ev.relatedTarget as Node | null)) clearDropTargets()
})
$('hosts').addEventListener('drop', (ev) => {
  const t = dropTarget(ev.target)
  clearDropTargets()
  const folder = ev.dataTransfer?.getData(FOLDER_DRAG_TYPE)
  if (folder) draggedFolder = undefined
  if (t && folder) {
    ev.preventDefault()
    void moveFolderTo(folder, t.path)
    return
  }
  const id = ev.dataTransfer?.getData(HOST_DRAG_TYPE)
  if (!t || !id) return
  ev.preventDefault()
  const h = hosts.find((x) => x.id === id)
  if (!h || (h.folder ?? '') === t.path) return
  void saveHostFolder(h, t.path).then(refreshHosts)
})

function hostRow(h: HostInfo, indent: number): HTMLLIElement {
  const li = document.createElement('li')
  li.className = 'host'
  li.dataset['hostId'] = h.id
  li.style.paddingLeft = `${indent}px`
  const profile = profiles.find((p) => p.id === h.profileId)
  li.title = `${hostAddress(h)}${profile ? `\nProfile: ${profile.name}` : ''}\nDouble-click to connect, right-click for more`
  const info = document.createElement('div')
  info.className = 'info'
  const name = document.createElement('div')
  name.className = 'name'
  name.textContent = h.name
  info.append(name)
  if (hostAddress(h) !== h.name) {
    const addr = document.createElement('div')
    addr.className = 'addr'
    addr.textContent = hostAddress(h)
    info.append(addr)
  }
  li.append(hostIcon(h), info)
  li.addEventListener('dblclick', () => openTab(h))
  li.draggable = true
  li.addEventListener('dragstart', (ev) => {
    if (!ev.dataTransfer) return
    ev.dataTransfer.setData(HOST_DRAG_TYPE, h.id)
    ev.dataTransfer.effectAllowed = 'move'
    li.classList.add('dragging')
  })
  li.addEventListener('dragend', () => {
    li.classList.remove('dragging')
    clearDropTargets()
  })
  li.addEventListener('contextmenu', (ev) => {
    ev.preventDefault()
    hostMenu(h, ev.clientX, ev.clientY)
  })
  return li
}

function countHosts(n: FolderNode): number {
  return n.hosts.length + [...n.folders.values()].reduce((sum, c) => sum + countHosts(c), 0)
}

function folderRow(node: FolderNode, depth: number, forceOpen: boolean, collapsed: Set<string>): HTMLLIElement {
  const li = document.createElement('li')
  li.className = 'folder'
  li.classList.toggle('open', forceOpen || !collapsed.has(node.path))
  const row = document.createElement('div')
  row.className = 'folder-row'
  row.dataset['path'] = node.path
  row.style.paddingLeft = `${8 + depth * 14}px`
  const label = document.createElement('span')
  label.className = 'name grow'
  label.textContent = node.name
  const count = document.createElement('span')
  count.className = 'count'
  count.textContent = String(countHosts(node))
  row.append(icon(ICON_CHEVRON, 'chev'), icon(ICON_FOLDER, 'folder-icon'), label, count)
  row.addEventListener('click', () => setCollapsed(node.path, !li.classList.toggle('open')))
  row.draggable = true
  row.addEventListener('dragstart', (ev) => {
    if (!ev.dataTransfer) return
    ev.dataTransfer.setData(FOLDER_DRAG_TYPE, node.path)
    ev.dataTransfer.effectAllowed = 'move'
    draggedFolder = node.path
    row.classList.add('dragging')
  })
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging')
    draggedFolder = undefined
    clearDropTargets()
  })
  row.addEventListener('contextmenu', (ev) => {
    ev.preventDefault()
    folderMenu(node, ev.clientX, ev.clientY)
  })
  const children = document.createElement('ul')
  renderLevel(children, node, depth + 1, forceOpen, collapsed)
  li.append(row, children)
  return li
}

function renderLevel(
  into: HTMLElement,
  node: FolderNode,
  depth: number,
  forceOpen: boolean,
  collapsed: Set<string>
): void {
  const byName = (a: { name: string }, b: { name: string }): number =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  for (const child of [...node.folders.values()].sort(byName)) {
    into.append(folderRow(child, depth, forceOpen, collapsed))
  }
  // Hosts sit under their folder's name; top-level hosts start at the left edge.
  const indent = depth === 0 ? 8 : 8 + (depth - 1) * 14 + 20
  for (const h of [...node.hosts].sort(byName)) into.append(hostRow(h, indent))
}

function renderHosts(): void {
  const list = $('hosts')
  const query = $<HTMLInputElement>('host-filter').value.trim().toLowerCase()
  const shown = query
    ? hosts.filter((h) => `${h.name} ${h.host} ${shownUser(h)} ${h.folder ?? ''}`.toLowerCase().includes(query))
    : hosts

  const root: FolderNode = { name: '', path: '', folders: new Map(), hosts: [] }
  const nodeFor = (path: string): FolderNode => {
    let node = root
    for (const part of path.split('/').filter(Boolean)) {
      let next = node.folders.get(part)
      if (!next) {
        next = { name: part, path: node.path ? `${node.path}/${part}` : part, folders: new Map(), hosts: [] }
        node.folders.set(part, next)
      }
      node = next
    }
    return node
  }
  for (const h of shown) nodeFor(h.folder ?? '').hosts.push(h)
  // Made folders show even while empty, but not while filtering: only matches show then.
  if (!query) for (const path of folders) nodeFor(path)

  list.replaceChildren()
  // While filtering, every folder is shown open so matches are never hidden.
  renderLevel(list, root, 0, query !== '', collapsedFolders())
  const none = $('no-hosts')
  list.hidden = root.hosts.length === 0 && root.folders.size === 0
  none.hidden = !list.hidden
  none.textContent = hosts.length ? 'No hosts match the filter.' : 'No saved hosts yet. Use “+ New” to add one.'
  markLiveHosts()
  showQuickHint(shown.length)
}

/** Highlights hosts that have an open tab. */
function markLiveHosts(): void {
  const live = new Set(tabs.map((t) => t.host.id))
  for (const li of $('hosts').querySelectorAll<HTMLElement>('li.host')) {
    li.classList.toggle('live', live.has(li.dataset['hostId'] ?? ''))
  }
}

async function refreshHosts(): Promise<void> {
  ;[hosts, folders, snippets, macros, profiles] = await Promise.all([api.listHosts(), api.listFolders(), api.listSnippets(), api.listMacros(), api.listProfiles()])
  // A host's own colours and font reach its open tabs at once, in every window.
  for (const t of tabs) {
    const fresh = hosts.find((h) => h.id === t.host.id)
    if (!fresh) continue
    // The host's Tab title reaches every open tab of it (any protocol); a title set by hand is not touched (see tabTitle).
    t.host = { ...t.host, tabTitle: fresh.tabTitle, profileId: fresh.profileId }
    if (t.term) {
      t.host = { ...t.host, termColors: fresh.termColors, termFont: fresh.termFont }
      applyTo(t)
    }
    showTitle(t)
  }
  renderMacroList()
  renderHosts()
  profileManager.render()
}

/** The address typed in the filter, when Enter would connect to it: it parses and no single saved host matches. */
function quickTarget(matches: number): QuickTarget | null {
  return matches === 1 ? null : parseQuick($<HTMLInputElement>('host-filter').value)
}

function showQuickHint(matches: number): void {
  const target = quickTarget(matches)
  const hint = $('quick-hint')
  hint.hidden = !target
  hint.textContent = target ? `Enter: connect to ${describeQuick(target)}` : ''
}

/** Connects to an address typed in the filter without saving it: a temporary host that lives in memory only. */
async function quickConnect(target: QuickTarget, text: string): Promise<void> {
  const input: HostInput = {
    protocol: target.protocol,
    name: text.trim(),
    host: target.host,
    port: target.port,
    username: target.username,
    domain: target.domain,
    authType: 'password',
    x11: target.protocol === 'ssh'
  }
  let id: string
  try {
    id = await api.quickHost(input)
  } catch (err) {
    return notice(err instanceof Error ? err.message : String(err))
  }
  temporaryIds.add(id)
  $<HTMLInputElement>('host-filter').value = ''
  renderHosts()
  openTab({ ...input, profileId: undefined, id, hasPassword: false, hasPassphrase: false })
}

$('host-filter').addEventListener('input', renderHosts)
$('host-filter').addEventListener('keydown', (ev) => {
  // Enter connects when exactly one host matches, which makes the filter a quick-connect box.
  // With no single match, an address such as user@host:port connects without saving a host.
  if (ev.key !== 'Enter') return
  const rows = $('hosts').querySelectorAll<HTMLElement>('li.host')
  const h = rows.length === 1 ? hosts.find((x) => x.id === rows[0]!.dataset['hostId']) : undefined
  if (h) return openTab(h)
  const text = $<HTMLInputElement>('host-filter').value
  const target = parseQuick(text)
  if (target) void quickConnect(target, text)
})
$('hosts').addEventListener('contextmenu', (ev) => {
  if (ev.target !== ev.currentTarget) return
  ev.preventDefault()
  showMenu(ev.clientX, ev.clientY, [
    { label: 'New host…', action: () => editHost() },
    { label: 'New folder…', action: () => void newFolder() }
  ])
})

// ---------------------------------------------------------------- local terminals

/** The shells found on this PC (main process, cached there). Looked at again whenever the editor or the new-tab menu opens. */
let localShells: ShellInfo[] = []

/** Fills the Settings list of default shells (Automatic first) and keeps the chosen one selected. */
function fillShellOptions(): void {
  const select = settingsForm.elements.namedItem('localShell') as HTMLSelectElement | null
  if (!select) return
  select.replaceChildren(new Option('Automatic (PowerShell 7 if installed, else Windows PowerShell)', ''), ...localShells.map((s) => new Option(s.label, s.id)))
  select.value = localShells.some((s) => s.id === settings.localShell) ? settings.localShell : ''
}

async function refreshShells(fresh = false): Promise<void> {
  try {
    localShells = await api.localShells(fresh)
  } catch {
    // Keep what was known.
  }
  fillShellOptions()
}

/** The shell Ctrl+Shift+T opens: the one chosen in Settings if it is still there, else PowerShell 7, Windows PowerShell, Command Prompt. */
function defaultShell(): ShellInfo | undefined {
  return pickDefaultShell(localShells, settings.localShell)
}

/** Opens a local terminal without saving a host: a temporary host in memory, like quick connect ("Save as host…" keeps it). */
async function openLocalShell(shell: ShellInfo | undefined = defaultShell()): Promise<void> {
  if (!shell) {
    await refreshShells(true)
    shell = defaultShell()
    if (!shell) return notice('No shell was found on this PC.')
  }
  const input: HostInput = { protocol: 'local', name: shell.label, host: '', port: 0, username: '', authType: 'password', x11: false, shell: shell.id }
  let id: string
  try {
    id = await api.quickHost(input)
  } catch (err) {
    return notice(err instanceof Error ? err.message : String(err))
  }
  temporaryIds.add(id)
  openTab({ ...input, profileId: undefined, id, hasPassword: false, hasPassphrase: false })
}

/** The "+" button: a menu of the shells on this PC (the default one carries the shortcut). */
async function newTabMenu(): Promise<void> {
  const button = $('new-local')
  // The list is looked at again, but a slow look must not hold the menu back for long.
  await Promise.race([refreshShells(true), new Promise<void>((resolve) => window.setTimeout(resolve, 600))])
  const r = button.getBoundingClientRect()
  const def = defaultShell()
  const items: MenuItem[] = localShells.length
    ? localShells.map((shell): MenuItem => ({ label: shell.label, hint: shell.id === def?.id ? 'Ctrl+Shift+T' : undefined, action: () => void openLocalShell(shell) }))
    : [{ label: 'No shell was found on this PC', disabled: true }]
  showMenu(r.left, r.bottom + 2, items, () => {
    if (!document.querySelector('dialog[open]')) focusTab(active)
  })
}
$('new-local').addEventListener('click', () => void newTabMenu())
void refreshShells()

// ---------------------------------------------------------------- host editor

const hostDialog = $<HTMLDialogElement>('host-dialog')
const hostForm = $<HTMLFormElement>('host-form')
let editingId: string | undefined

function field<T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(name: string): T {
  return hostForm.elements.namedItem(name) as T
}

/** The radio group of the Icon field; its value is the chosen icon id, or "" for automatic. */
function iconInput(): RadioNodeList {
  return hostForm.elements.namedItem('icon') as RadioNodeList
}

/** The radio group of the Colour field; its value is the chosen colour id, or "" for none. */
function colorInput(): RadioNodeList {
  return hostForm.elements.namedItem('color') as RadioNodeList
}

/** Tints the icon buttons with the chosen colour, so the choice previews before saving. */
function syncColorPreview(): void {
  const value = colorValue(colorInput().value)
  const choices = $('icon-choices')
  if (value) choices.style.setProperty('--host-color', value)
  else choices.style.removeProperty('--host-color')
  choices.classList.toggle('tinted', !!value)
}

// One swatch per colour; the None radio is in the page already.
for (const [id, def] of Object.entries(COLORS)) {
  const label = document.createElement('label')
  label.className = 'color-opt'
  label.title = def.label
  label.style.setProperty('--swatch', def.value)
  const radio = document.createElement('input')
  radio.type = 'radio'
  radio.name = 'color'
  radio.value = id
  label.append(radio)
  $('color-choices').append(label)
}
$('color-choices').addEventListener('change', syncColorPreview)

// One radio per icon, drawn as a button. The Automatic radio is in the page already.
for (const [id, def] of Object.entries(ICONS)) {
  const label = document.createElement('label')
  label.className = 'icon-opt'
  label.title = def.label
  const radio = document.createElement('input')
  radio.type = 'radio'
  radio.name = 'icon'
  radio.value = id
  label.append(radio, icon(def.paths))
  $('icon-choices').append(label)
}

/** Shows the fields that apply to the chosen protocol and sign-in method. */
function syncAuthFields(): void {
  const protocol = field<HTMLSelectElement>('protocol').value as Protocol
  const local = protocol === 'local'
  // A COM port has no address either.
  const bare = local || protocol === 'serial'
  // A remote desktop (and Telnet) signs in with a password; keys and agents are SSH-only. A local terminal and a COM port sign in to nothing.
  const auth = bare ? 'none' : protocol === 'ssh' ? field<HTMLSelectElement>('authType').value : 'password'
  syncProfileFields()
  for (const el of hostForm.querySelectorAll<HTMLElement>('[data-for]')) {
    el.hidden = el.dataset['for'] !== auth
  }
  for (const el of hostForm.querySelectorAll<HTMLElement>('[data-proto]')) {
    el.hidden = !(el.dataset['proto'] ?? '').split(' ').includes(protocol)
  }
  // The address boxes are not needed (and must not block saving) for a shell on this PC.
  field<HTMLInputElement>('host').required = !bare
  field<HTMLInputElement>('port').required = !bare
  $('forget-row').hidden = bare || !editHasSecrets
  $('shell-custom').hidden = !local || field<HTMLSelectElement>('shell').value !== CUSTOM_SHELL
  const auto = hostForm.querySelector('.auto-icon')
  if (auto) auto.replaceChildren(icon(ICONS[defaultIconId(protocol)]!.paths))
  field<HTMLInputElement>('username').placeholder =
    protocol === 'ssh' ? 'Leave blank to be asked' : protocol === 'rdp' ? 'Leave blank to be asked by Windows' : protocol === 'telnet' ? 'Typed at the login prompt (optional)' : 'Only if the server asks for one'
}

const MANAGE_PROFILES = '\u0000manage'

/** Fills the "Sign in with" list: the host's own sign-in, each profile, and the manager. `keep` is the value to select again. */
function fillProfileChoices(keep: string): void {
  const select = field<HTMLSelectElement>('profileId')
  select.replaceChildren(new Option("This host's own user name and password", ''))
  for (const p of profiles) select.append(new Option(p.name, p.id))
  select.append(new Option('Manage profiles…', MANAGE_PROFILES))
  select.value = profiles.some((p) => p.id === keep) ? keep : ''
}

/**
 * With a profile chosen, the host's own User name and Password boxes are disabled and show what the profile gives
 * (a profile without a user name leaves the User name box usable, for a name per host). The host's own typed values are put
 * aside while they are shown over, and come back when the profile is taken off.
 */
function syncProfileFields(): void {
  const protocol = field<HTMLSelectElement>('protocol').value as Protocol
  const profile = profiles.find((p) => p.id === field<HTMLSelectElement>('profileId').value)
  const user = field<HTMLInputElement>('username')
  const pass = field<HTMLInputElement>('password')
  if (profile?.username) {
    if (!user.disabled) user.dataset['own'] = user.value
    user.value = profile.username
    user.disabled = true
  } else {
    if (user.disabled) user.value = user.dataset['own'] ?? ''
    user.disabled = false
  }
  const usesPassword = protocol !== 'ssh' || field<HTMLSelectElement>('authType').value === 'password'
  const passFromProfile = !!profile && usesPassword
  pass.disabled = passFromProfile
  if (passFromProfile) {
    pass.value = ''
    pass.placeholder = profile.hasPassword ? 'from profile' : 'from profile (it has no password: you will be asked)'
  } else {
    pass.placeholder = hostPasswordPlaceholder
  }
  const hint = $('profile-hint')
  hint.hidden = !profile
  if (profile) {
    const parts = [profile.username ? `user name ${profile.username}` : 'no user name (the host keeps its own)', profile.hasPassword ? 'password saved' : 'no password saved']
    const used = usedByText(profile.usedBy + (editingProfileId === profile.id ? 0 : 1))
    hint.textContent = `Profile "${profile.name}": ${parts.join(', ')}. ${usesPassword ? '' : 'Only the user name is used with this sign-in method. '}${used.charAt(0).toUpperCase()}${used.slice(1)}.`
  }
}

/** The host being edited has a saved password or passphrase, so "Forget the saved password" is offered. */
let editHasSecrets = false

/** What the Password box says when no profile covers it ("Saved. Leave blank to keep it" or not). */
let hostPasswordPlaceholder = 'Leave blank to be asked each time'
/** The profile the host being edited used when the editor opened (so "used by" does not count it twice). */
let editingProfileId = ''

field<HTMLSelectElement>('profileId').addEventListener('change', () => {
  const select = field<HTMLSelectElement>('profileId')
  if (select.value === MANAGE_PROFILES) {
    // Back to what was chosen; the manager may change the list, which is refilled when it closes.
    select.value = lastProfileChoice
    profileManager.open()
    return
  }
  lastProfileChoice = select.value
  syncProfileFields()
})
let lastProfileChoice = ''

/** A host with no network address: a shell on this PC and a COM port. */
function hasNoAddress(h: HostInfo): boolean {
  return isLocalHost(h) || isSerialHost(h)
}

/** The COM ports found on this PC, as last looked up (the editor's drop-down). */
let serialPortList: SerialPortInfo[] = []

function fillSerialPortList(): void {
  $('serial-port-list').replaceChildren(...serialPortList.map((p) => new Option(portLabel(p), p.name)))
  $('serial-port-hint').textContent = serialPortList.length
    ? 'Pick a port found on this PC, or type its name (COM7).'
    : 'No COM port was found on this PC. You can still type a name (COM7).'
}

/** Looks for the COM ports again (the helper answers with the names first; Windows' friendly names follow when they are ready). */
async function refreshSerialPorts(): Promise<void> {
  $('serial-port-hint').textContent = 'Looking for COM ports…'
  try {
    serialPortList = await api.serialPorts()
  } catch {
    serialPortList = []
  }
  fillSerialPortList()
}
$('serial-refresh').addEventListener('click', () => void refreshSerialPorts())

/** The COM port part of the editor: the speed list, and the boxes for the host being edited (a new COM port host starts at 115200 8N1). */
function fillSerialFields(h?: HostInfo): void {
  $('serial-baud-list').replaceChildren(...BAUD_RATES.map((b) => new Option(String(b), String(b))))
  const s = h?.serial
  field<HTMLInputElement>('serialPort').value = s?.port ?? ''
  field<HTMLInputElement>('serialBaud').value = String(s?.baud ?? 115200)
  field<HTMLSelectElement>('serialDataBits').value = String(s?.dataBits ?? 8)
  field<HTMLSelectElement>('serialParity').value = s?.parity ?? 'none'
  field<HTMLSelectElement>('serialStopBits').value = String(s?.stopBits ?? 1)
  field<HTMLSelectElement>('serialFlow').value = s?.flow ?? 'none'
  field<HTMLSelectElement>('enterSerial').value = h && isSerialHost(h) ? (h.enter ?? 'cr') : 'cr'
  field<HTMLSelectElement>('enterTelnet').value = h && protocolOf(h) === 'telnet' ? (h.enter ?? 'crlf') : 'crlf'
  field<HTMLInputElement>('localEcho').checked = h?.localEcho ?? false
  fillSerialPortList()
  // A saved port that is not plugged in now stays in the box: the list is only a suggestion.
  void refreshSerialPorts()
}

/** What the editor sends for Telnet (Enter) and for a COM port (port, line settings, Enter, local echo); nothing for other types. */
function serialInput(protocol: Protocol): Pick<HostInput, 'enter' | 'serial' | 'localEcho'> {
  if (protocol === 'telnet') return { enter: tidyEnter(field<HTMLSelectElement>('enterTelnet').value, ['crlf', 'cr', 'crnul']) }
  if (protocol !== 'serial') return {}
  const baudText = field<HTMLInputElement>('serialBaud').value.trim()
  const settings = {
    port: field<HTMLInputElement>('serialPort').value.trim(),
    // A typed speed that is not a whole number stays NaN: the main process refuses it with a message.
    baud: /^\d+$/.test(baudText) ? Number(baudText) : Number.NaN,
    dataBits: Number(field<HTMLSelectElement>('serialDataBits').value) as 5 | 6 | 7 | 8,
    parity: field<HTMLSelectElement>('serialParity').value as 'none',
    stopBits: Number(field<HTMLSelectElement>('serialStopBits').value) as 1 | 1.5 | 2,
    flow: field<HTMLSelectElement>('serialFlow').value as 'none'
  }
  const enter = tidyEnter(field<HTMLSelectElement>('enterSerial').value, ['cr', 'lf', 'crlf']) as EnterKey
  return { enter, serial: tidySerial(settings) ?? settings, localEcho: field<HTMLInputElement>('localEcho').checked }
}

let portProtocol: Protocol = 'ssh'
/** Switching protocol moves the port to the new default, unless the user typed their own. */
function syncProtocol(): void {
  const protocol = field<HTMLSelectElement>('protocol').value as Protocol
  const port = field<HTMLInputElement>('port')
  if (protocol === 'local' || protocol === 'serial') port.value = ''
  else if (port.value === '' || Number(port.value) === DEFAULT_PORTS[portProtocol]) port.value = String(DEFAULT_PORTS[protocol])
  portProtocol = protocol
  syncAuthFields()
}

/** The colours and font the host editor is working on: undefined means the host uses the global ones. Saved with the host. */
let hostColors: TermColors | undefined
let hostFont: TermFont | undefined

function showHostLook(): void {
  const colors = hostColors ? (schemeOf(hostColors, settings.schemes)?.label ?? 'custom colours') : 'global colours'
  const font = hostFont ? `${hostFont.family} ${hostFont.size}` : 'global font'
  $('host-look-summary').textContent = `Uses ${colors} and ${font}.`
}

$('host-colors-open').addEventListener('click', async () => {
  const r = await editColors({
    title: 'Terminal colours for this host',
    current: hostColors ?? settings.colors,
    schemes: settings.schemes,
    host: { global: settings.colors, own: !!hostColors },
    askName
  })
  if (!r) return
  hostColors = r.colors
  if (JSON.stringify(r.schemes) !== JSON.stringify(settings.schemes)) changeSettings({ schemes: r.schemes })
  showHostLook()
})

$('host-font-open').addEventListener('click', async () => {
  const colors = hostColors ?? settings.colors
  const r = await editFont({
    title: 'Terminal font for this host',
    current: hostFont ?? globalFont(settings),
    host: { global: globalFont(settings), own: !!hostFont },
    // "Bold as brighter colour" lives in the colours: this host can change it only when it has colours of its own.
    boldBright: { value: colors.boldBright, editable: !!hostColors },
    colors
  })
  if (!r) return
  hostFont = r.font
  if (hostColors && r.boldBright !== hostColors.boldBright) hostColors = { ...hostColors, boldBright: r.boldBright }
  showHostLook()
})

/** Fills the Shell list of the editor: each shell found here, then "Custom…". `keep` stays selected (a shell that is no longer installed is listed so the choice is not lost). */
function fillShellChoices(keep: string): void {
  const select = field<HTMLSelectElement>('shell')
  const choices = localShells.map((s) => new Option(s.label, s.id))
  if (keep && keep !== CUSTOM_SHELL && !localShells.some((s) => s.id === keep)) {
    const kind = kindOfId(keep)
    choices.push(new Option(`${kind ? shellLabel(kind, distroOfId(keep)) : keep} (not found on this PC)`, keep))
  }
  select.replaceChildren(...choices, new Option('Custom…', CUSTOM_SHELL))
  select.value = keep || defaultShell()?.id || CUSTOM_SHELL
  if (select.value === '') select.selectedIndex = 0
  $('shell-custom').hidden = field<HTMLSelectElement>('protocol').value !== 'local' || select.value !== CUSTOM_SHELL
}

function editHost(h?: HostInfo, duplicate = false, folder?: string, saveAs = false): void {
  // A duplicate starts from the same details but saves as a new host, without the secrets.
  // "Save as host" (from a quick-connect tab) is the same, keeping the name the tab was opened under.
  editingId = duplicate || saveAs ? undefined : h?.id
  $('host-dialog-title').textContent = !h ? 'New host' : saveAs ? `Save ${h.name} as a host` : duplicate ? `Duplicate ${h.name}` : `Edit ${h.name}`
  const known = [...new Set([...folders, ...hosts.map((x) => x.folder).filter((x): x is string => !!x)])].sort()
  $('folder-list').replaceChildren(...known.map((x) => new Option(x)))
  if (h && duplicate) h = { ...h, name: `${h.name} (copy)`, hasPassword: false, hasPassphrase: false }
  $('host-error').textContent = ''
  hostForm.reset()
  portProtocol = h ? protocolOf(h) : 'ssh'
  field<HTMLSelectElement>('protocol').value = portProtocol
  fillSerialFields(h)
  field<HTMLInputElement>('domain').value = h?.domain ?? ''
  field<HTMLInputElement>('name').value = h?.name ?? ''
  field<HTMLInputElement>('folder').value = h?.folder ?? folder ?? ''
  iconInput().value = h?.icon && ICONS[h.icon] ? h.icon : ''
  colorInput().value = h?.color && COLORS[h.color] ? h.color : ''
  syncColorPreview()
  const editsLocal = !!h && hasNoAddress(h)
  field<HTMLInputElement>('host').value = editsLocal ? '' : (h?.host ?? '')
  field<HTMLInputElement>('port').value = editsLocal ? '' : String(h?.port ?? 22)
  fillShellChoices(h && isLocalHost(h) ? (h.shell ?? '') : '')
  field<HTMLInputElement>('shellPath').value = h?.shellPath ?? ''
  field<HTMLInputElement>('shellArgs').value = h?.shellArgs ?? ''
  field<HTMLInputElement>('startDir').value = h?.startDir ?? ''
  // The list of shells is looked at again while the editor is open; the choice stays.
  void refreshShells(true).then(() => {
    if (hostDialog.open) fillShellChoices(field<HTMLSelectElement>('shell').value)
  })
  field<HTMLInputElement>('username').value = h?.username ?? ''
  field<HTMLSelectElement>('authType').value = h?.authType ?? 'password'
  field<HTMLInputElement>('keyPath').value = h?.keyPath ?? ''
  field<HTMLInputElement>('x11').checked = h?.x11 ?? true
  field<HTMLInputElement>('logSessions').checked = h?.logSessions ?? false
  field<HTMLTextAreaElement>('loginCommand').value = h?.loginCommand ?? ''
  field<HTMLSelectElement>('reportFolder').value = h?.reportFolder === undefined ? '' : h.reportFolder ? 'on' : 'off'
  field<HTMLInputElement>('tabTitle').value = h?.tabTitle ?? ''
  syncTabTitleHint()
  hostColors = h?.termColors
  hostFont = h?.termFont
  showHostLook()
  hostPasswordPlaceholder = h?.hasPassword ? 'Saved. Leave blank to keep it' : 'Leave blank to be asked each time'
  field<HTMLInputElement>('password').placeholder = hostPasswordPlaceholder
  editingProfileId = editingId ? (h?.profileId ?? '') : ''
  fillProfileChoices(h?.profileId ?? '')
  lastProfileChoice = field<HTMLSelectElement>('profileId').value
  // reset() leaves boxes as they were disabled: start from a clean state.
  field<HTMLInputElement>('username').disabled = false
  delete field<HTMLInputElement>('username').dataset['own']
  field<HTMLInputElement>('password').disabled = false
  field<HTMLInputElement>('passphrase').placeholder = h?.hasPassphrase
    ? 'Saved. Leave blank to keep it'
    : 'Leave blank if none, or to be asked'
  editHasSecrets = !!(h?.hasPassword || h?.hasPassphrase)

  const jump = field<HTMLSelectElement>('jumpHostId')
  jump.replaceChildren(new Option('Direct connection', ''))
  for (const other of hosts) {
    if (other.id !== h?.id && protocolOf(other) === 'ssh') jump.append(new Option(other.name, other.id))
  }
  jump.value = h?.jumpHostId ?? ''

  syncAuthFields()
  hostDialog.showModal()
}

/** The Tab title field shows the host name as its placeholder: what an empty field means. */
function syncTabTitleHint(): void {
  field<HTMLInputElement>('tabTitle').placeholder = field<HTMLInputElement>('name').value.trim() || field<HTMLInputElement>('host').value.trim()
}
field<HTMLInputElement>('name').addEventListener('input', syncTabTitleHint)
field<HTMLInputElement>('host').addEventListener('input', syncTabTitleHint)
field<HTMLSelectElement>('authType').addEventListener('change', syncAuthFields)
field<HTMLSelectElement>('shell').addEventListener('change', syncAuthFields)
field<HTMLSelectElement>('protocol').addEventListener('change', syncProtocol)
$('add-host').addEventListener('click', () => editHost())
$('add-folder').addEventListener('click', () => void newFolder())
$('host-cancel').addEventListener('click', () => hostDialog.close())
$('pick-key').addEventListener('click', async () => {
  const p = await api.pickKeyFile()
  if (p) field<HTMLInputElement>('keyPath').value = p
})
hostDialog.addEventListener('close', () => focusTab(active))

hostForm.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const forget = field<HTMLInputElement>('forget').checked
  const password = field<HTMLInputElement>('password').disabled ? '' : field<HTMLInputElement>('password').value
  const userBox = field<HTMLInputElement>('username')
  const passphrase = field<HTMLInputElement>('passphrase').value
  const protocol = field<HTMLSelectElement>('protocol').value as Protocol
  const shellBox = field<HTMLSelectElement>('shell')
  const input: HostInput = {
    id: editingId,
    protocol,
    fromEditor: true,
    domain: field<HTMLInputElement>('domain').value,
    // A local terminal left unnamed is called after its shell.
    name: field<HTMLInputElement>('name').value.trim() || (protocol === 'serial' ? normalizePort(field<HTMLInputElement>('serialPort').value) ?? '' : protocol === 'local' ? (shellBox.selectedOptions[0]?.text.replace(/ \(not found on this PC\)$/, '') ?? '') : field<HTMLInputElement>('name').value),
    ...serialInput(protocol),
    shell: protocol === 'local' ? shellBox.value : undefined,
    shellPath: protocol === 'local' ? field<HTMLInputElement>('shellPath').value : undefined,
    shellArgs: protocol === 'local' ? field<HTMLInputElement>('shellArgs').value : undefined,
    startDir: protocol === 'local' ? field<HTMLInputElement>('startDir').value : undefined,
    folder: field<HTMLInputElement>('folder').value,
    icon: iconInput().value,
    color: colorInput().value,
    host: field<HTMLInputElement>('host').value,
    port: Number(field<HTMLInputElement>('port').value),
    // While a profile's user name is shown in the box, the host keeps the one it had.
    username: userBox.disabled ? (userBox.dataset['own'] ?? '') : userBox.value,
    profileId: protocol === 'local' || protocol === 'serial' ? null : field<HTMLSelectElement>('profileId').value || null,
    authType: field<HTMLSelectElement>('authType').value as AuthType,
    keyPath: field<HTMLInputElement>('keyPath').value,
    jumpHostId: field<HTMLSelectElement>('jumpHostId').value,
    x11: field<HTMLInputElement>('x11').checked,
    logSessions: field<HTMLInputElement>('logSessions').checked,
    loginCommand: field<HTMLTextAreaElement>('loginCommand').value,
    reportFolder: ({ on: true, off: false } as Record<string, boolean | undefined>)[field<HTMLSelectElement>('reportFolder').value],
    tabTitle: field<HTMLInputElement>('tabTitle').value,
    termColors: hostColors,
    termFont: hostFont,
    password: password || (forget ? null : undefined),
    passphrase: passphrase || (forget ? null : undefined)
  }
  const result = await api.saveHost(input)
  if (!result.ok) {
    $('host-error').textContent = result.message
    return
  }
  hostDialog.close()
  await refreshHosts()
})

// ---------------------------------------------------------------- password profiles

const profileManager = initProfileManager({
  api,
  profiles: () => profiles,
  refresh: refreshHosts,
  onClose: () => {
    // Opened from the host editor: its "Sign in with" list follows the changes.
    if (hostDialog.open) {
      fillProfileChoices(lastProfileChoice)
      lastProfileChoice = field<HTMLSelectElement>('profileId').value
      syncProfileFields()
    } else focusTab(active)
  }
})
$('profiles-open').addEventListener('click', () => profileManager.open())

// ---------------------------------------------------------------- vault

$('vault-export').addEventListener('click', async () => {
  const answers = await ask(
    'Export hosts and passwords',
    'Choose a passphrase to protect the file. You need it to import on another PC.',
    [
      { label: 'Passphrase', secret: true },
      { label: 'Repeat passphrase', secret: true }
    ]
  )
  if (!answers) return
  if (!answers[0] || answers[0] !== answers[1]) return notice('Passphrases were empty or did not match.')
  const r = await api.exportVault(answers[0])
  if (r.message) notice(r.message)
})

$('vault-import').addEventListener('click', async () => {
  const answers = await ask('Import hosts and passwords', 'Enter the passphrase the file was exported with.', [
    { label: 'Passphrase', secret: true }
  ])
  if (!answers) return
  const r = await api.importVault(answers[0])
  if (r.message) notice(r.message)
  if (r.ok) await refreshHosts()
})

$('putty-import').addEventListener('click', async () => {
  const r = await api.importPutty()
  notice(r.message)
  if (r.ok) await refreshHosts()
})

// Imports from another program (MobaXterm, mRemoteNG): use its installed file or pick one, show what is in it, then import what the user ticks.
const importDialog = $<HTMLDialogElement>('import-dialog')
interface ImportSummary {
  title: string
  /** The top folder offered. */
  folder: string
  /** "sessions" or "connections". */
  noun: string
  counts: string[]
  skipped: { label: string; count: number }[]
  skippedCount: number
  duplicates: number
  /** Connections with a password that can be imported; 0 shows no box. */
  passwords: number
  note: string
}
function askImport(s: ImportSummary): Promise<MrngImportOptions | null> {
  return new Promise((resolve) => {
    $('import-title').textContent = s.title
    $('import-summary').textContent = `To import: ${s.counts.join(', ')}.`
    $('import-skipped').textContent = s.skippedCount ? `${s.skippedCount} skipped (not supported): ${s.skipped.map((k) => `${k.count} ${k.label}`).join(', ')}.` : ''
    $('import-dups').textContent = s.duplicates ? `${s.duplicates} of them are already here.` : ''
    $('import-folder-label').textContent = `Put them in a folder named ${s.folder}`
    $('import-skipdup-label').textContent = `Skip ${s.noun} that are already here`
    $('import-passwords-row').hidden = !s.passwords
    $('import-passwords-label').textContent = `Also import saved passwords (${s.passwords})`
    $('import-note').textContent = s.note
    const folder = $<HTMLInputElement>('import-folder')
    const skipdup = $<HTMLInputElement>('import-skipdup')
    const passwords = $<HTMLInputElement>('import-passwords')
    folder.checked = true
    skipdup.checked = true
    passwords.checked = false
    let result: MrngImportOptions | null = null
    $<HTMLFormElement>('import-form').onsubmit = () => {
      result = { inFolder: folder.checked, skipDuplicates: skipdup.checked, passwords: s.passwords > 0 && passwords.checked }
    }
    $('import-cancel').onclick = () => importDialog.close()
    importDialog.onclose = () => {
      resolve(result)
      focusTab(active)
    }
    importDialog.showModal()
    $('import-ok').focus()
  })
}

/** Which file to read: asked only when the program's own file is there. Null when the user cancelled. */
async function askImportSource(found: boolean, title: string, message: string, foundLabel: string): Promise<'found' | 'pick' | null> {
  if (!found) return 'pick'
  const answer = await ask(title, message, [
    {
      label: 'File',
      secret: false,
      choices: [
        { value: 'found', label: foundLabel },
        { value: 'pick', label: 'Choose a file…' }
      ]
    }
  ])
  return answer ? (answer[0] === 'pick' ? 'pick' : 'found') : null
}

/** Shows what came in: the filter is cleared and the new top folder is opened. */
async function showImported(topFolder: string | undefined): Promise<void> {
  $<HTMLInputElement>('host-filter').value = ''
  if (topFolder) setCollapsed(topFolder, false)
  await refreshHosts()
}

$('moba-import').addEventListener('click', async () => {
  const source = await askImportSource(await api.mobaFound(), 'Import MobaXterm sessions', 'Where are the sessions?', 'Found MobaXterm’s sessions file')
  if (!source) return
  const scan: MobaScan = await api.mobaScan(source)
  if (!scan.ok) {
    if (scan.message) notice(scan.message)
    return
  }
  const options = await askImport({
    title: 'Import MobaXterm sessions',
    folder: 'MobaXterm',
    noun: 'sessions',
    counts: [`${scan.ssh} SSH`, `${scan.rdp} RDP`, `${scan.vnc} VNC`],
    skipped: scan.skipped,
    skippedCount: scan.skippedCount,
    duplicates: scan.duplicates,
    passwords: 0,
    note: 'Passwords are not imported: each host asks for its password the first time you connect.'
  })
  if (!options) return
  const r = await api.mobaImport(scan.token, { inFolder: options.inFolder, skipDuplicates: options.skipDuplicates })
  notice(r.message)
  if (r.ok) await showImported(options.inFolder ? 'MobaXterm' : undefined)
})

/** The file's own master password, asked until it fits, the user gives up or chooses to do without. */
async function unlockMrng(first: MrngScan): Promise<MrngScan | null> {
  let scan = first
  while (scan.needPassword) {
    const answer = await askSave(
      'mRemoteNG master password',
      scan.message || 'This connections file is protected with its own password.',
      [{ label: 'Password', secret: true }],
      scan.canSkipPassword ? 'Import without the saved passwords' : undefined
    )
    // The typed password does not stay in the closed box.
    $('prompt-fields').replaceChildren()
    if (!answer) {
      await api.mrngCancel()
      return null
    }
    scan = await api.mrngUnlock(scan.token, answer.save ? null : answer.answers[0]!)
  }
  return scan
}

$('mrng-import').addEventListener('click', async () => {
  const source = await askImportSource(await api.mrngFound(), 'Import mRemoteNG connections', 'Where are the connections?', 'Found mRemoteNG’s connections file')
  if (!source) return
  const scan = await unlockMrng(await api.mrngScan(source))
  if (!scan) return
  if (!scan.ok) {
    if (scan.message) notice(scan.message)
    return
  }
  const options = await askImport({
    title: 'Import mRemoteNG connections',
    folder: 'mRemoteNG',
    noun: 'connections',
    counts: [`${scan.ssh} SSH`, `${scan.rdp} RDP`, `${scan.vnc} VNC`, `${scan.telnet} Telnet`],
    skipped: scan.skipped,
    skippedCount: scan.skippedCount,
    duplicates: scan.duplicates,
    passwords: scan.passwords,
    note: scan.note || (scan.passwords ? 'Without the passwords, each host asks for its password the first time you connect.' : 'No passwords are imported: each host asks for its password the first time you connect.')
  })
  if (!options) {
    await api.mrngCancel()
    return
  }
  const r = await api.mrngImport(scan.token, options)
  notice(r.message)
  if (r.ok) await showImported(options.inFolder ? 'mRemoteNG' : undefined)
})

// ---------------------------------------------------------------- X server status

function renderX(status: XStatus): void {
  const box = $('x-status')
  box.replaceChildren()
  const dot = document.createElement('span')
  dot.className = `dot ${status.state}`
  const text = document.createElement('span')
  const button = document.createElement('button')
  switch (status.state) {
    case 'running':
      text.textContent = `X display :${status.display} ready`
      break
    case 'starting':
      text.textContent = 'X server starting…'
      break
    case 'stopped':
      text.textContent = 'X server starts on connect'
      button.textContent = 'Start now'
      button.onclick = async () => renderX(await api.xStart())
      break
    case 'missing':
      text.textContent = 'X server (VcXsrv) not found'
      button.textContent = 'Locate…'
      button.onclick = async () => renderX(await api.xLocate())
      break
    case 'error':
      text.textContent = 'X server failed'
      button.textContent = 'Retry'
      button.onclick = async () => renderX(await api.xStart())
      break
  }
  box.title = status.message ?? status.path ?? ''
  box.append(dot, text)
  if (button.textContent) box.append(button)
}

api.onXStatus(renderX)
// Timers live in the main process; every window shows them, only the main window beeps.
initTimers(api, { main: !detached, onClose: () => focusTab(active) })
initTimesheet(api, { main: !detached })
applySettings()
layout()
void api.xStatus().then(renderX)
void refreshHosts()
// Last: the main process sends tabs here only once the page can take them.
api.windowReady()
