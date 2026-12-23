// The "Run after login" command of a host, and the small queue of what a tab types once its prompt is up.
// Pure, so the quick test can check it without Electron.

/** At most this many characters and lines are kept in a host's "Run after login" field. */
export const LOGIN_MAX_CHARS = 4096
export const LOGIN_MAX_LINES = 20

/** Every control character except the line break: they would reach the shell as keys (Tab completes, Esc is a prefix...). */
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/

/** Line endings made \n (a form field gives \r\n on some platforms). */
function newlines(text: string): string {
  return text.replace(/\r\n|\r/g, '\n')
}

/** The lines as saved: trailing blank lines are not counted. */
function savedLines(text: string): string[] {
  const lines = newlines(text).split('\n')
  while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop()
  return lines
}

/** Why `value` cannot be saved as a login command, or null when it can. Shown in the host editor. */
export function loginCommandProblem(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') return 'The after-login command must be text.'
  const text = newlines(value)
  if (CONTROL_EXCEPT_NEWLINE.test(text)) return 'The after-login command may not contain tabs or other control characters.'
  if (savedLines(text).length > LOGIN_MAX_LINES) return `The after-login command may have at most ${LOGIN_MAX_LINES} lines.`
  if (text.length > LOGIN_MAX_CHARS) return `The after-login command may have at most ${LOGIN_MAX_CHARS} characters.`
  return null
}

/**
 * What is stored: line endings as \n, control characters dropped, cut to the limits, trailing blank lines
 * removed, undefined when nothing but blank lines is left. (The editor refuses what is too long; this is
 * for data that did not come through the editor, such as an imported vault.)
 */
export function tidyLoginCommand(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = newlines(value).replace(new RegExp(CONTROL_EXCEPT_NEWLINE.source, 'g'), '')
  const text = savedLines(clean).slice(0, LOGIN_MAX_LINES).join('\n').slice(0, LOGIN_MAX_CHARS)
  return text.trim() === '' ? undefined : text
}

/** The lines to type: blank ones skipped, everything else exactly as written. */
export function loginLines(value: string | undefined): string[] {
  if (!value) return []
  return newlines(value)
    .split('\n')
    .filter((line) => line.trim() !== '')
}

/** One thing to type after the prompt appears. `login` marks the host's own lines (the folder change is not one). */
export interface AfterStep {
  data: string
  login: boolean
  /** The folder-reporting hook (see folder-report.ts): the main process checks the shell and types it; `data` is empty. */
  hook?: boolean
}

/**
 * In order: the folder-reporting hook (when asked for), the change to the old folder (a reopened tab; `cd` is what to type, from cdCommand),
 * then the host's lines, each ended with Enter. The hook comes first so the folder changes after it are reported (and followed).
 */
export function afterLoginSteps(cd: string | undefined, loginCommand: string | undefined, hook = false): AfterStep[] {
  return [
    ...(hook ? [{ data: '', login: false, hook: true }] : []),
    ...(cd ? [{ data: cd, login: false }] : []),
    ...loginLines(loginCommand).map((line) => ({ data: line + '\r', login: true }))
  ]
}
