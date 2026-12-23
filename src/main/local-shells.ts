import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  commandLine,
  CUSTOM_SHELL,
  distroOfId,
  findGitBash,
  GIT_BASH_ARGS,
  gitBashCandidates,
  kindOfId,
  MAX_SHELL_ARGS,
  MAX_SHELL_PATH,
  MAX_START_DIR,
  OSC7_PROMPT_COMMAND,
  parseRegValue,
  parseWslList,
  pickDefaultShell,
  shellId,
  shellLabel,
  tidyShellText,
  withWslEnv,
  wslArgs,
  type ShellInfo,
  type ShellKind
} from '../shared/local-shell'

// Which shells local terminal tabs can open, and how to start each. Detection runs in the main process and is
// cached; the host editor and the "new tab" menu ask for a fresh look.

interface Detected extends ShellInfo {
  program: string
  args: string[]
}

let cache: Detected[] | undefined
let pending: Promise<Detected[]> | undefined

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}
const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** The first `name` found on PATH (extension included in `name`). */
function onPath(name: string): string | undefined {
  for (const dir of (process.env['PATH'] ?? process.env['Path'] ?? '').split(path.delimiter)) {
    if (!dir.trim()) continue
    const p = path.join(dir.trim().replace(/^"|"$/g, ''), name)
    if (isFile(p)) return p
  }
  return undefined
}

function run(file: string, args: string[], timeout = 4000): Promise<{ code: number; out: Buffer }> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { encoding: 'buffer', timeout, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => {
        const raw = err ? (err as { code?: unknown }).code : 0
        const code = typeof raw === 'number' ? raw : 1
        resolve({ code, out: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? '')) })
      })
    } catch {
      resolve({ code: 1, out: Buffer.alloc(0) })
    }
  })
}

const systemDir = (): string => path.join(process.env['SystemRoot'] ?? process.env['windir'] ?? 'C:\\Windows', 'System32')

/** Where Git for Windows says it is installed (HKLM, then HKCU). */
async function gitRegistryRoots(): Promise<string[]> {
  const out: string[] = []
  const reg = path.join(systemDir(), 'reg.exe')
  for (const hive of ['HKLM', 'HKCU']) {
    const r = await run(reg, ['query', `${hive}\\SOFTWARE\\GitForWindows`, '/v', 'InstallPath'], 3000)
    const value = r.code === 0 ? parseRegValue(r.out.toString('latin1'), 'InstallPath') : undefined
    if (value) out.push(value)
  }
  return out
}

async function detect(): Promise<Detected[]> {
  const list: Detected[] = []
  const add = (kind: Exclude<ShellKind, 'wsl' | 'custom'>, program: string | undefined, args: string[] = []): void => {
    if (program) list.push({ id: shellId(kind), kind, label: shellLabel(kind), program, args })
  }
  const env = process.env
  // PowerShell 7: on PATH (also the Store's alias), else the installer's folders.
  const pwshFolders = [env['ProgramFiles'], env['ProgramW6432'], env['ProgramFiles(x86)']]
    .filter((x): x is string => !!x)
    .flatMap((base) => ['7', '7-preview'].map((v) => path.join(base, 'PowerShell', v, 'pwsh.exe')))
  add('pwsh', onPath('pwsh.exe') ?? pwshFolders.find(isFile))
  const winPs = path.join(systemDir(), 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  add('powershell', isFile(winPs) ? winPs : undefined)
  const cmd = env['ComSpec'] && isFile(env['ComSpec']) ? env['ComSpec'] : path.join(systemDir(), 'cmd.exe')
  add('cmd', isFile(cmd) ? cmd : undefined)
  const git = findGitBash(gitBashCandidates(env, await gitRegistryRoots(), [onPath('git.exe')].filter((x): x is string => !!x)), isFile)
  add('gitbash', git, GIT_BASH_ARGS)

  // WSL: the list is UTF-16 text. The stub wsl.exe of a PC without WSL answers with a help text and an error code.
  const wsl = path.join(systemDir(), 'wsl.exe')
  if (isFile(wsl)) {
    const r = await run(wsl, ['-l', '-q'], 6000)
    if (r.code === 0) {
      for (const distro of parseWslList(r.out)) {
        list.push({ id: shellId('wsl', distro), kind: 'wsl', label: shellLabel('wsl', distro), program: wsl, args: wslArgs(distro) })
      }
    }
  }
  return list
}

/** The shells found on this PC. Cached; `refresh` looks again (the host editor and the new-tab menu do). */
export async function detectShells(refresh = false): Promise<ShellInfo[]> {
  if (refresh || !cache) {
    pending ??= detect()
      .then((found) => (cache = found))
      .finally(() => (pending = undefined))
    await pending
  }
  return (cache ?? []).map(({ id, kind, label }) => ({ id, kind, label }))
}

/** What a local host stores about its shell. */
export interface ShellSpec {
  shell?: string
  shellPath?: string
  shellArgs?: string
  startDir?: string
}

export interface LocalLaunch {
  kind: ShellKind
  commandLine: string
  /** Where the program starts ('' for a WSL distribution, which gets `--cd` instead). */
  cwd: string
  env: NodeJS.ProcessEnv
  /** The program is a bash that was handed the OSC 7 prompt hook (so the tab can learn its folder). */
  reportsFolder: boolean
  /** A note for the terminal (the start folder was not found), or ''. */
  note: string
}

/** The shell id of "Automatic": the setting's shell if it exists, else PowerShell 7, Windows PowerShell, Command Prompt. */
export async function defaultShellId(chosen?: string): Promise<string | undefined> {
  return pickDefaultShell(await detectShells(), chosen)?.id
}

/**
 * Works out how to start a local host's shell. Throws an Error with a plain message when it cannot (shell not installed,
 * program missing). The environment is the user's, plus TERM / COLORTERM; bash shells also get the folder-reporting prompt hook.
 */
export async function resolveLaunch(spec: ShellSpec): Promise<LocalLaunch> {
  const id = spec.shell || 'auto'
  let kind: ShellKind
  let distro = ''
  let program: string
  let args: string[] = []
  let raw = ''
  if (id === CUSTOM_SHELL) {
    kind = 'custom'
    const p = tidyShellText(spec.shellPath, MAX_SHELL_PATH)
    if (!p) throw new Error('No program is set for this custom shell.')
    const found = isFile(p) ? p : /[\\/]/.test(p) ? undefined : (onPath(p) ?? onPath(`${p}.exe`))
    if (!found) throw new Error('The program for this custom shell was not found.')
    program = found
    raw = tidyShellText(spec.shellArgs, MAX_SHELL_ARGS) ?? ''
  } else {
    const shells = await detectShells()
    const wanted = id === 'auto' ? pickDefaultShell(shells, undefined)?.id : id
    if (!wanted) throw new Error('No shell was found on this PC.')
    // A shell found a moment ago may have been installed since: look again before saying it is missing.
    let found = cache?.find((s) => s.id === wanted)
    if (!found) {
      await detectShells(true)
      found = cache?.find((s) => s.id === wanted)
    }
    if (!found) throw new Error(kindOfId(wanted) === 'wsl' ? 'That WSL distribution is not installed any more.' : 'That shell is not installed on this PC.')
    kind = found.kind
    program = found.program
    args = found.args
    distro = distroOfId(found.id)
  }

  const requested = tidyShellText(spec.startDir, MAX_START_DIR)
  let cwd = ''
  let note = ''
  if (kind === 'wsl') {
    // wsl.exe takes the folder itself (a Linux or a Windows path); without one the distribution's home folder.
    args = wslArgs(distro, requested)
  } else if (requested && isDir(requested)) cwd = requested
  else {
    cwd = os.homedir()
    if (requested) note = 'The start folder was not found; started in your home folder instead.'
  }

  const env: NodeJS.ProcessEnv = { ...process.env, COLORTERM: 'truecolor' }
  const bashLike = kind === 'gitbash' || kind === 'wsl'
  if (bashLike || kind === 'custom') env['TERM'] = 'xterm-256color'
  if (kind === 'gitbash') {
    // Git Bash would move to the home folder at login; the folder we start in is the one wanted.
    env['CHERE_INVOKING'] = '1'
  }
  if (bashLike) {
    // Handed over in the environment: no profile file is touched. A shell whose own startup files replace PROMPT_COMMAND just does not report its folder.
    env['PROMPT_COMMAND'] = OSC7_PROMPT_COMMAND
  }
  if (kind === 'wsl') env['WSLENV'] = withWslEnv(process.env['WSLENV'], ['COLORTERM', 'PROMPT_COMMAND'])
  return { kind, commandLine: commandLine(program, args, raw), cwd, env, reportsFolder: bashLike, note }
}
