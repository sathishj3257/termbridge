// "The file panel follows the terminal's folder" (SSH tabs): the line that makes bash and zsh report their folder (OSC 7), how to
// decide whether a login shell is one of those, what to drop from the output while that line is typed, and which reports to follow.
// Pure, so the quick test can run all of it (the hook itself in a real bash) without Electron.
//
// Nothing here ever holds a secret, a host name or a folder: the hook only reports the folder the shell is in.
import { cleanPath, shellQuote } from './session.ts'

/** What the separate exec channel is asked: the user's login shell, as the server knows it. */
export const SHELL_QUERY = 'echo "$SHELL"'

/** Longest answer to SHELL_QUERY that is looked at (a device's help text or error is longer and is not a path). */
const SHELL_ANSWER_MAX = 200

/**
 * Whether the login shell is bash or zsh, from what SHELL_QUERY printed. Anything else (sh, dash, ksh, fish, csh, a device's
 * command line, an error message, nothing at all) gives undefined, and then nothing is typed into the tab.
 * The exit code must be 0 (a refused or failed command is not an answer).
 */
export function shellFromQuery(output: string, exitCode: number | null | undefined): 'bash' | 'zsh' | undefined {
  if (exitCode !== 0) return undefined
  if (typeof output !== 'string' || output.length > SHELL_ANSWER_MAX) return undefined
  const lines = output.split(/\r?\n/).filter((l) => l.trim() !== '')
  if (lines.length !== 1) return undefined
  const word = lines[0]!.trim()
  // A path (or a bare name) with no spaces or control characters: "/bin/bash", "/usr/local/bin/zsh", "bash".
  if (!/^[A-Za-z0-9_./+-]+$/.test(word)) return undefined
  const name = word.slice(word.lastIndexOf('/') + 1)
  return name === 'bash' || name === 'zsh' ? name : undefined
}

/**
 * The function that prints the folder as OSC 7, percent-encoded as parseOsc7 decodes it, and puts it into the shell's prompt hooks:
 * bash gets it in front of PROMPT_COMMAND (a plain string or, from bash 5.1, an array: what is there stays), zsh in precmd_functions and
 * chpwd_functions. `$?` is kept for the prompt. The last word runs it once, so the folder is reported at once.
 * It is plain text with no line breaks; single quotes are allowed here (hookLine quotes the whole body).
 * "2>/dev/null" keeps a sub-shell that inherited an exported PROMPT_COMMAND (without the function) quiet.
 */
const HOOK_BODY =
  '__tb_osc7(){ local s=$? o=$PWD; case $o in *[!a-zA-Z0-9/._~-]*) o=$(export LC_ALL=C; p=$PWD; o=; i=0; ' +
  'while [ $i -lt ${#p} ]; do c=${p:$i:1}; case $c in [a-zA-Z0-9/._~-]) o=$o$c;; *) o=$o$(printf "%%%02X" "\'$c");; esac; i=$((i+1)); done; ' +
  'printf %s "$o");; esac; printf "\\033]7;file://%s%s\\033\\\\" "${HOSTNAME:-$HOST}" "$o"; return $s; }; ' +
  'if [ -n "$BASH_VERSION" ]; then case $(declare -p PROMPT_COMMAND 2>/dev/null) in ' +
  '"declare -a"*) PROMPT_COMMAND=("__tb_osc7 2>/dev/null" "${PROMPT_COMMAND[@]}");; ' +
  '*) PROMPT_COMMAND="__tb_osc7 2>/dev/null${PROMPT_COMMAND:+;$PROMPT_COMMAND}";; esac; ' +
  'else precmd_functions+=(__tb_osc7); chpwd_functions+=(__tb_osc7); fi; __tb_osc7'

/**
 * The one line typed to set the hook up. It starts with a space (bash and zsh keep such a line out of the history when they are set to).
 * The test in front means any other shell that gets it (sh, dash, ksh, fish, csh) runs nothing: the body is only evaluated when
 * BASH_VERSION or ZSH_VERSION is set. It does not end with Enter (see hookCommand).
 */
export function hookLine(): string {
  return ` [ -n "$BASH_VERSION$ZSH_VERSION" ] && eval ${shellQuote(HOOK_BODY)}`
}

/** What is typed into the tab: the hook line and Enter. */
export function hookCommand(): string {
  return hookLine() + '\r'
}

// ---------------------------------------------------------------- hiding the hook line

/** The start of an OSC 7 report. */
export const OSC7_MARK = '\x1b]7;'

/** What is shown in place of what was held back: the cursor goes to the start of the line, which is cleared (the old prompt), then the new prompt follows. */
const CLEAR_LINE = '\r\x1b[K'

/** At most this much output is held back; more than that is let through (something other than a prompt is arriving). */
const HOLD_MAX = 64 * 1024

/**
 * Output of a tab after the hook line was typed. Nothing is passed on until the first OSC 7 report arrives (the hook's own first
 * report, at the end of its line): what came before it, the echo of the line and the new line, is dropped, and what follows
 * (the report and the prompt) is let through after a "clear this line", so the prompt appears once, clean.
 * `give up()` (a timeout) lets through everything that was held back, nothing is lost. Bytes are kept as latin1 text, so any
 * character set survives unchanged.
 */
export class HookMuffler {
  private held = ''
  private over = false

  /** True until the first report arrived, the limit was passed or `giveUp` ran. */
  get active(): boolean {
    return !this.over
  }

  /**
   * More output. Returns what to pass on now (a Buffer), or null to keep holding.
   * After it returned something the muffler is finished: pass everything later straight on.
   */
  feed(chunk: Buffer): Buffer | null {
    if (this.over) return chunk
    this.held += chunk.toString('latin1')
    const at = this.held.indexOf(OSC7_MARK)
    if (at >= 0) {
      const out = CLEAR_LINE + this.held.slice(at)
      this.finish()
      return Buffer.from(out, 'latin1')
    }
    if (this.held.length > HOLD_MAX) return this.giveUp()
    return null
  }

  /** Everything held back, as it was (null when nothing was held). */
  giveUp(): Buffer | null {
    const out = this.held
    this.finish()
    return out ? Buffer.from(out, 'latin1') : null
  }

  private finish(): void {
    this.over = true
    this.held = ''
  }
}

// ---------------------------------------------------------------- following the reports

/** One OSC 7 report: the host name it carries (maybe empty) and the folder. */
export interface FolderReport {
  host: string
  path: string
}

/** Reads `file://<host>/<path>` like parseOsc7 does, but keeps the host name. Undefined for anything else. */
export function parseOsc7Report(data: string): FolderReport | undefined {
  if (typeof data !== 'string' || data.length > 4096 * 3 + 300) return undefined
  const m = /^file:\/\/([^/]*)(\/.*)$/is.exec(data)
  if (!m) return undefined
  let path = m[2]!
  try {
    path = decodeURIComponent(path)
  } catch {
    // Not percent-encoded after all: keep the text.
  }
  const clean = cleanPath(path)
  return clean === undefined ? undefined : { host: m[1]!, path: clean }
}

function hostKey(h: string): string {
  return h.trim().toLowerCase().replace(/\.$/, '')
}

/** The same machine, written as a short name in one report and as a full name in another ("web1" and "web1.corp.example"). */
function sameHost(a: string, b: string): boolean {
  if (a === b) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return long.startsWith(short + '.')
}

/**
 * Remembers the host name of the first report after login. Later reports from that host are "same", from another one "other"
 * (the user went on to another machine or a container). An empty host name counts as the same machine and is never remembered.
 */
export class ReportHost {
  private first = ''

  judge(host: string): 'same' | 'other' {
    const h = hostKey(host)
    if (!h) return 'same'
    if (!this.first) {
      this.first = h
      return 'same'
    }
    return sameHost(this.first, h) ? 'same' : 'other'
  }

  /** For a tab that moved to another window: the remembered name. */
  get remembered(): string {
    return this.first
  }

  remember(host: string): void {
    this.first = hostKey(host)
  }
}

/** Tooltips and status words of the follow button and the file panel. */
export const FOLLOW_TEXT = {
  on: 'Following the terminal folder: this panel goes to the folder the shell is in. Click to stop.',
  off: 'Not following the terminal folder. Click to follow it again.',
  silent:
    "This shell doesn't report its folder. Turn on 'Report the terminal folder automatically' for this host, or add the line from Settings › Session restore to your shell's startup file.",
  paused: 'Following paused: the terminal is on another machine',
  failed: "Couldn't open the terminal's folder here (no permission, or it is gone). Showing the previous folder."
} as const
