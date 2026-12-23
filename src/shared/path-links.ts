// Clickable file paths in terminal output (0.30.0): finding paths in a line of text, reading file:// links (OSC 8),
// resolving a path against the terminal's folder, and the editor argument that goes to a line. Pure: no I/O.

export type PathStyle = 'posix' | 'win'

export interface PathMatch {
  /** Where the link text starts and ends in the line (end is exclusive). The link text is the path with its :line:col suffix. */
  start: number
  end: number
  /** The path as written, without the wrapper and without the suffix. */
  path: string
  line?: number
  col?: number
}

const MAX_LINE = 4000
const MAX_MATCHES = 24

/** `:12` / `:12:3` at the end (also `#L12` and `#L12-L20`, the GitHub way). */
function splitSuffix(token: string): { path: string; line?: number; col?: number; len: number } {
  let m = /#L(\d{1,7})(?:-L?\d+)?$/.exec(token)
  if (m) return { path: token.slice(0, m.index), line: Number(m[1]), len: m[0].length }
  m = /:(\d{1,7})(?::(\d{1,7}))?$/.exec(token)
  if (m && m.index > 0) return { path: token.slice(0, m.index), line: Number(m[1]), ...(m[2] ? { col: Number(m[2]) } : {}), len: m[0].length }
  return { path: token, len: 0 }
}

const DELIMS = /[\s`'"()[\]{}<>|,;]/u

function allDigitsOrDots(seg: string): boolean {
  return /^[\d.]+$/.test(seg)
}

/** Whether `p` (no suffix) is something to offer as a path. */
function qualifies(p: string, style: PathStyle): boolean {
  if (!p || p.length > 1024) return false
  if (/[*?$\0\r\n]/.test(p) || p.includes('://')) return false
  if (style === 'win') {
    if (/^[A-Za-z]:[\\/]./.test(p)) return !/[<>"|]/.test(p.slice(2))
    if (/^\.{1,2}[\\/]./.test(p)) return !/[<>"|:]/.test(p)
    // "src\file.ts": a backslash with a name on both sides.
    if (/^[^\\/:<>"|\s]+\\[^\\/:<>"|\s]/.test(p)) return !/[<>"|:]/.test(p)
    // "src/file.ts" is common in tool output on Windows too.
    return qualifiesPosix(p, true)
  }
  return qualifiesPosix(p, false)
}

function qualifiesPosix(p: string, weak: boolean): boolean {
  if (p.startsWith('-') || /[<>"|\\:]/.test(p)) return false
  if (p.startsWith('~/')) return p.length > 2
  if (p.startsWith('/')) return !weak && /^\/[^/]/.test(p)
  if (/^\.{1,2}\/./.test(p)) return true
  if (!p.includes('/') || p.endsWith('/') && !/[^/]/.test(p)) return false
  const segs = p.split('/').filter((s) => s !== '')
  if (segs.length < 2 || p.includes('//')) return false
  // Dates, fractions, version numbers and IP ranges: 12/25/2026, 1/2, 10.0.0.1/24.
  if (segs.every(allDigitsOrDots)) return false
  // The "and/or" kind: both halves plain words with nothing path-like in them.
  if (segs.length === 2 && segs.every((s) => /^[A-Za-z]{1,6}$/.test(s))) return false
  return true
}

/** Takes the ends off a token: markdown stars, trailing punctuation, a `--flag=` in front. Returns the cleaned span of the token. */
function cleanToken(token: string, from: number): { text: string; start: number } | undefined {
  let s = token
  let start = from
  const eq = /^-{0,2}[A-Za-z_][\w-]*=(.+)$/.exec(s)
  if (eq && /^(?:\/|~\/|\.{1,2}[\\/]|[A-Za-z]:[\\/])/.test(eq[1]!)) {
    start += s.length - eq[1]!.length
    s = eq[1]!
  }
  const lead = /^\*+/.exec(s)
  if (lead) {
    s = s.slice(lead[0].length)
    start += lead[0].length
  }
  // Trailing: stars, sentence punctuation, ellipsis. Dots after a slash are part of the path ("../..").
  for (;;) {
    const before = s
    s = s.replace(/[*,;:!?…]+$/u, '').replace(/([^/\\.])\.+$/, '$1')
    if (s === before) break
  }
  return s ? { text: s, start } : undefined
}

/**
 * File paths in one line of terminal text. `style` 'posix' is for SSH tabs (/a/b, ~/a, ./a, ../a, a/b.ext),
 * 'win' for a local Windows terminal (C:\a, .\a, ..\a, a\b, and the slash forms). Quoted paths may hold spaces.
 * URLs, flags, dates, fractions and IP ranges are not paths.
 */
export function findPaths(line: string, style: PathStyle = 'posix'): PathMatch[] {
  if (!line || line.length > MAX_LINE) return []
  const out: PathMatch[] = []
  const used: Array<[number, number]> = []
  const free = (a: number, b: number): boolean => !used.some(([x, y]) => a < y && b > x)
  const push = (start: number, text: string): void => {
    if (out.length >= MAX_MATCHES) return
    const sx = splitSuffix(text)
    if (!qualifies(sx.path, style)) return
    const end = start + text.length
    if (!free(start, end)) return
    used.push([start, end])
    out.push({ start, end, path: sx.path, ...(sx.line !== undefined ? { line: sx.line } : {}), ...(sx.col !== undefined ? { col: sx.col } : {}) })
  }

  // 1. Quoted text that has spaces in it and starts like a path: the whole of it is the path.
  for (const m of line.matchAll(/(["'`])([^"'`\n]*\s[^"'`\n]*)\1/g)) {
    const inner = m[2]!
    const at = (m.index ?? 0) + 1
    const looksLike = style === 'win' ? /^(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/|~\/)/.test(inner) : /^(?:\/|~\/|\.{1,2}\/)/.test(inner)
    if (looksLike && !/\s$|^\s/.test(inner) && !inner.includes('://')) push(at, inner)
  }

  // 2. Everything else is read word by word.
  let i = 0
  while (i < line.length) {
    if (DELIMS.test(line[i]!)) {
      i++
      continue
    }
    let j = i
    while (j < line.length && !DELIMS.test(line[j]!)) j++
    const token = line.slice(i, j)
    // A drive letter or a URL scheme swallows its own colon: "https://x", "C:\x".
    if (token.includes('://') || /^[a-z][a-z0-9+.-]*:[^\\/\d]/i.test(token) && !/^[A-Za-z]:[\\/]/.test(token)) {
      i = j
      continue
    }
    const c = cleanToken(token, i)
    if (c && free(c.start, c.start + c.text.length)) push(c.start, c.text)
    i = j
  }
  return out.sort((a, b) => a.start - b.start)
}

// ------------------------------------------------------------------ resolving

function normalizePosix(p: string): string | undefined {
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length) parts.pop()
      continue
    }
    parts.push(seg)
  }
  return '/' + parts.join('/')
}

/**
 * The absolute remote path a written path means, given the terminal's folder (undefined when it is not known: a relative path is then no link).
 * `~` stays as "~/rest": the server's home folder is only known there (the main process expands it).
 */
export function resolveRemote(written: string, cwd: string | undefined): string | undefined {
  if (!written) return undefined
  if (written === '~' || written.startsWith('~/')) {
    const rest = written.slice(1)
    const norm = normalizePosix('/' + rest)
    return norm === '/' ? '~/' : '~' + norm
  }
  if (written.startsWith('/')) return normalizePosix(written)
  if (!cwd || !cwd.startsWith('/')) return undefined
  return normalizePosix(cwd + '/' + written)
}

/** A local Windows path made absolute against `cwd` (a Windows folder, or undefined). UNC and device paths are refused. */
export function resolveLocal(written: string, cwd: string | undefined): string | undefined {
  if (!written || /^[\\/]{2}/.test(written) || /^[\\/]/.test(written)) return undefined
  let full = written
  if (!/^[A-Za-z]:[\\/]/.test(written)) {
    if (!cwd || !/^[A-Za-z]:[\\/]/.test(cwd)) return undefined
    full = cwd.replace(/[\\/]+$/, '') + '\\' + written
  }
  const drive = full.slice(0, 2).toUpperCase()
  const parts: string[] = []
  for (const seg of full.slice(3).split(/[\\/]/)) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  const joined = `${drive}\\${parts.join('\\')}`
  // Reserved device names and alternate streams are not files to open.
  if (parts.some((s) => /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i.test(s) || s.includes(':') || /[<>"|?*]/.test(s))) return undefined
  return joined
}

/** The Windows folder of a terminal whose shell reported an OSC 7 path such as "/C:/Users/me": "C:\Users\me". */
export function windowsFolder(reported: string | undefined): string | undefined {
  if (!reported) return undefined
  const m = /^\/?([A-Za-z]):(?:[\\/](.*))?$/.exec(reported)
  return m ? `${m[1]!.toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\')}` : undefined
}

// ------------------------------------------------------------------ file:// links (OSC 8)

export interface FileUri {
  host: string
  path: string
  line?: number
  col?: number
}

/** `file:///a/b`, `file://host/a/b`, with percent-encoding, and a `:12`, `:12:3`, `#L12` or `#12` after it. Anything else: undefined. */
export function parseFileUri(uri: string): FileUri | undefined {
  if (typeof uri !== 'string' || uri.length > 4096) return undefined
  const m = /^file:\/\/([^/?#]*)(\/[^?#]*)?(?:\?[^#]*)?(#.*)?$/i.exec(uri)
  if (!m) return undefined
  let p = m[2] ?? ''
  const frag = m[3] ?? ''
  try {
    p = decodeURIComponent(p)
  } catch {
    return undefined
  }
  if (!p || p.includes('\0')) return undefined
  let line: number | undefined
  let col: number | undefined
  const fm = /^#L?(\d{1,7})(?:[:C,](\d{1,7}))?(?:-L?\d+(?::\d+)?)?$/i.exec(frag)
  if (fm) {
    line = Number(fm[1])
    if (fm[2]) col = Number(fm[2])
  }
  if (line === undefined) {
    const sx = /:(\d{1,7})(?::(\d{1,7}))?$/.exec(p)
    if (sx && sx.index > 0) {
      line = Number(sx[1])
      if (sx[2]) col = Number(sx[2])
      p = p.slice(0, sx.index)
    }
  }
  // "file:///C:/x" names a Windows path; it is never a remote one.
  if (/^\/[A-Za-z]:[\\/]/.test(p)) return undefined
  let host = m[1]!
  try {
    host = decodeURIComponent(host)
  } catch {
    // keep as written
  }
  return { host, path: p, ...(line !== undefined ? { line } : {}), ...(col !== undefined ? { col } : {}) }
}

// ------------------------------------------------------------------ editors

/** The editor's file name without folder and extension, lower case. */
function editorName(exe: string): string {
  const base = exe.trim().replace(/^.*[\\/]/, '').toLowerCase()
  return base.replace(/\.(?:exe|cmd|bat)$/, '')
}

/** Whether the configured editor is one that is known to open at a line. */
export function editorTakesLine(exe: string): boolean {
  return ['code', 'code-insiders', 'codium', 'vscodium', 'cursor', 'notepad++', 'sublime_text', 'subl'].includes(editorName(exe))
}

/** The arguments that open `file` (at `line`, if the editor is known to accept one). Others get just the file. */
export function editorArgs(exe: string, file: string, line?: number, col?: number): string[] {
  const ok = line !== undefined && Number.isInteger(line) && line >= 1 && line <= 9_999_999
  if (!ok) return [file]
  const c = col !== undefined && Number.isInteger(col) && col >= 1 && col <= 99_999 ? col : undefined
  switch (editorName(exe)) {
    case 'code':
    case 'code-insiders':
    case 'codium':
    case 'vscodium':
    case 'cursor':
      return ['-g', `${file}:${line}${c ? ':' + c : ''}`]
    case 'notepad++':
      return [`-n${line}`, ...(c ? [`-c${c}`] : []), file]
    case 'sublime_text':
    case 'subl':
      return [`${file}:${line}${c ? ':' + c : ''}`]
    default:
      return [file]
  }
}

/** A file whose default action on Windows would run it: never opened by a click (only an editor is ever given such a file). */
export function isRunnable(file: string): boolean {
  return /\.(?:exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|pif|lnk|url|hta|cpl|reg|jar|appx|msix|application|gadget|dll|sh|py|pl|rb)$/i.test(file.trim())
}

/** What the page and the main process agree a link click can do. */
export type LinkKind = 'dir' | 'file' | 'none'
