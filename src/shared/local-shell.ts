// Local terminal tabs: which shells there are and how each one is started. Pure functions (no Electron, no disk) so the
// quick test can check them; the main process does the looking around (src/main/local-shells.ts).

/** What kind of program a local tab runs. These words are also the ONLY description of a shell that reaches the event log. */
export type ShellKind = 'pwsh' | 'powershell' | 'cmd' | 'gitbash' | 'wsl' | 'custom'

export const SHELL_KINDS: readonly ShellKind[] = ['pwsh', 'powershell', 'cmd', 'gitbash', 'wsl', 'custom']

/** A shell the page can offer: the id is what a host stores (`pwsh`, `powershell`, `cmd`, `gitbash`, `wsl:<distribution>`, `custom`). */
export interface ShellInfo {
  id: string
  kind: ShellKind
  /** For menus: "PowerShell 7", "Ubuntu (WSL)". */
  label: string
}

/** The id of the "Custom…" choice in the host editor (the program is the host's `shellPath`). */
export const CUSTOM_SHELL = 'custom'

export const KIND_LABELS: Record<Exclude<ShellKind, 'wsl' | 'custom'>, string> = {
  pwsh: 'PowerShell 7',
  powershell: 'Windows PowerShell',
  cmd: 'Command Prompt',
  gitbash: 'Git Bash'
}

/** The longest distribution name, shell path and argument text taken. */
export const MAX_DISTRO = 120
export const MAX_SHELL_PATH = 1024
export const MAX_SHELL_ARGS = 2048
export const MAX_START_DIR = 1024

const CONTROL = /[\u0000-\u001f\u007f]/

export function isShellKind(v: unknown): v is ShellKind {
  return typeof v === 'string' && (SHELL_KINDS as readonly string[]).includes(v)
}

/** The id for a shell kind (a WSL distribution has its name in it). */
export function shellId(kind: ShellKind, distro?: string): string {
  return kind === 'wsl' ? `wsl:${distro ?? ''}` : kind
}

/** The kind an id stands for, or undefined when it is none we know (an empty id is "no choice yet", also undefined). */
export function kindOfId(id: string | undefined): ShellKind | undefined {
  if (!id) return undefined
  if (id.startsWith('wsl:')) return id.length > 4 ? 'wsl' : undefined
  return isShellKind(id) && id !== 'wsl' ? id : undefined
}

/** The distribution a `wsl:` id names. */
export function distroOfId(id: string): string {
  return id.startsWith('wsl:') ? id.slice(4) : ''
}

/** A shell id read from outside (hosts.json, a vault, the page): a known kind, or `wsl:` with a sane name; anything else is dropped. */
export function tidyShellId(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const id = v.trim()
  if (!kindOfId(id)) return undefined
  if (id.startsWith('wsl:')) {
    const name = id.slice(4)
    if (name.length > MAX_DISTRO || CONTROL.test(name) || name !== name.trim()) return undefined
  }
  return id
}

/** Plain text field (program path, arguments, folder) read from outside: a string without line breaks or control characters, within the limit. */
export function tidyShellText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const text = v.trim()
  if (!text || text.length > max || CONTROL.test(text)) return undefined
  return text
}

/**
 * The list `wsl.exe -l -q` prints: UTF-16 little endian (a byte order mark, and NUL after every letter when read as bytes),
 * one distribution per line. Docker's two internal distributions cannot be used interactively and are left out.
 * Accepts the raw bytes, or text that was already decoded (then any stray NULs are removed too).
 */
export function parseWslList(raw: Uint8Array | string): string[] {
  let text: string
  if (typeof raw === 'string') text = raw
  else {
    const b = Buffer.from(raw)
    // UTF-16LE with or without a BOM. A buffer without any NUL is plain text (a wsl that printed in the console code page).
    const bom = b.length >= 2 && b[0] === 0xff && b[1] === 0xfe
    text = bom || b.includes(0) ? b.toString('utf16le') : b.toString('utf8')
  }
  const out: string[] = []
  for (const line of text.replace(/\u0000/g, '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    // "-l -q" prints names only; "(Default)" can appear in the verbose list, so tolerate it.
    const name = line.replace(/^\uFEFF/, '').replace(/\s*\(Default\)\s*$/i, '').trim()
    if (!name || name.length > MAX_DISTRO || CONTROL.test(name)) continue
    if (/^docker-desktop(-data)?$/i.test(name)) continue
    if (!out.includes(name)) out.push(name)
  }
  return out
}

/** One argument as the Windows command line wants it (the rules CommandLineToArgvW reads back): quoted only when it needs it. */
export function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg
  let out = '"'
  let slashes = 0
  for (const ch of arg) {
    if (ch === '\\') slashes++
    else if (ch === '"') {
      out += '\\'.repeat(slashes * 2 + 1) + '"'
      slashes = 0
    } else {
      out += '\\'.repeat(slashes) + ch
      slashes = 0
    }
  }
  return out + '\\'.repeat(slashes * 2) + '"'
}

/** The command line for a program and its arguments. The program is always quoted, so a path with spaces is safe. */
export function commandLine(program: string, args: string[] = [], rawArgs = ''): string {
  return [quoteArg(program), ...args.map(quoteArg), ...(rawArgs.trim() ? [rawArgs.trim()] : [])].join(' ')
}

/** What `reg query <key> /v <name>` printed, as the value (REG_SZ / REG_EXPAND_SZ only), or undefined. */
export function parseRegValue(text: string, name: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/.exec(line)
    if (m && m[1]!.toLowerCase() === name.toLowerCase() && m[2]) return m[2]
  }
  return undefined
}

function joinWin(...parts: string[]): string {
  return parts.join('\\').replace(/[\\/]+/g, '\\').replace(/\\\.(?=\\|$)/g, '')
}

/** The folder above `p` (Windows paths, either slash). */
function parentWin(p: string): string {
  const cut = p.replace(/[\\/]+$/, '')
  const i = Math.max(cut.lastIndexOf('\\'), cut.lastIndexOf('/'))
  return i > 0 ? cut.slice(0, i) : cut
}

/**
 * Where Git for Windows' bash.exe could be, best guesses first: an install path from the registry, the usual Program Files
 * folders (all users, 32 bit, the per-user install of the installer's "Only for me"), then next to git.exe if that is on PATH
 * (<root>\cmd\git.exe, <root>\bin\git.exe, <root>\mingw64\bin\git.exe all belong to <root>\bin\bash.exe).
 */
export function gitBashCandidates(env: Record<string, string | undefined>, registryRoots: string[], gitExes: string[]): string[] {
  const roots: string[] = [...registryRoots]
  for (const base of [env['ProgramFiles'], env['ProgramW6432'], env['ProgramFiles(x86)']]) if (base) roots.push(joinWin(base, 'Git'))
  if (env['LocalAppData']) roots.push(joinWin(env['LocalAppData'], 'Programs', 'Git'))
  for (const exe of gitExes) {
    // Step up until a folder named cmd / bin / mingw64 / usr is left behind: the Git root is what is above them.
    let dir = parentWin(exe)
    for (let i = 0; i < 4; i++) {
      const base = dir.slice(Math.max(dir.lastIndexOf('\\'), dir.lastIndexOf('/')) + 1).toLowerCase()
      if (!['cmd', 'bin', 'mingw64', 'mingw32', 'usr'].includes(base)) break
      dir = parentWin(dir)
    }
    roots.push(dir)
  }
  const out: string[] = []
  for (const root of roots) {
    const p = joinWin(root, 'bin', 'bash.exe')
    if (!out.some((x) => x.toLowerCase() === p.toLowerCase())) out.push(p)
  }
  return out
}

/** The first candidate that exists. */
export function findGitBash(candidates: string[], exists: (p: string) => boolean): string | undefined {
  return candidates.find((p) => exists(p))
}

/** The arguments that start a WSL distribution in `startDir` (a Linux or Windows path), or in the user's home folder. */
export function wslArgs(distro: string, startDir?: string): string[] {
  return ['-d', distro, '--cd', startDir && startDir.trim() ? startDir.trim() : '~']
}

/** Git Bash is started as a login, interactive shell (as its own shortcut does), so the profile scripts run and the prompt appears. */
export const GIT_BASH_ARGS = ['--login', '-i']

/** The bash prompt hook that reports the working folder to the terminal (OSC 7). Handed to bash shells in the environment, never written to a file. */
export const OSC7_PROMPT_COMMAND = 'printf "\\033]7;file://%s%s\\033\\\\" "$HOSTNAME" "$PWD"'

/** `WSLENV` with these names added (so a variable set on Windows reaches the Linux side), keeping what was there. */
export function withWslEnv(current: string | undefined, names: string[]): string {
  const have = (current ?? '').split(':').filter(Boolean)
  for (const n of names) if (!have.some((h) => h.split('/')[0]!.toLowerCase() === n.toLowerCase())) have.push(n)
  return have.join(':')
}

/** The label a menu shows for a detected shell. */
export function shellLabel(kind: ShellKind, distro?: string): string {
  if (kind === 'wsl') return `${distro ?? 'WSL'} (WSL)`
  return kind === 'custom' ? 'Custom…' : KIND_LABELS[kind]
}

/**
 * What to start when no shell is chosen ("Automatic"): PowerShell 7 if it is installed, else Windows PowerShell, else Command Prompt.
 * `chosen` (the setting) wins when it is among the detected shells.
 */
export function pickDefaultShell(shells: ShellInfo[], chosen: string | undefined): ShellInfo | undefined {
  const own = chosen ? shells.find((s) => s.id === chosen) : undefined
  if (own) return own
  return shells.find((s) => s.id === 'pwsh') ?? shells.find((s) => s.id === 'powershell') ?? shells.find((s) => s.id === 'cmd') ?? shells[0]
}

/** The exit text the tab shows. */
export function exitText(code: number): string {
  return `Process exited with code ${code}`
}
