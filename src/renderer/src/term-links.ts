// Clickable links in a terminal tab (0.30.0): OSC 8 hyperlinks (http, https and file://) and plain file paths in the text.
// A path is underlined only after it was found to exist (one stat per path, cached, asked for only while the pointer is on its line).
// Ctrl+click acts; a plain click stays a normal terminal click. What a click does is the tab's business (LinkHost.open).
import type { IBufferRange, ILink, ILinkHandler, ILinkProvider, Terminal } from '@xterm/xterm'
import { findPaths, parseFileUri, type PathMatch, resolveLocal, resolveRemote, windowsFolder, type LinkKind } from '../../shared/path-links'

export interface Found {
  kind: LinkKind
  path: string
}

/** What a link stands for. `path` is absolute (the server's home filled in) and known to exist when `kind` is dir or file. */
export interface LinkTarget {
  kind: 'url' | 'dir' | 'file'
  /** What "Copy" puts on the clipboard: the link, or the path. */
  text: string
  url?: string
  path?: string
  line?: number
  col?: number
}

export interface LinkHost {
  /** ssh: remote paths over SFTP; local: Windows paths; none (Telnet, COM port): no path links. */
  mode(): 'ssh' | 'local' | 'none'
  /** Whether the session is up (a path is not looked up before). */
  ready(): boolean
  /** The folder the shell last reported (OSC 7). */
  cwd(): string | undefined
  stat(paths: string[]): Promise<Found[]>
  /** Ctrl+click. */
  open(target: LinkTarget): void
}

const TTL_MS = 10_000
const MAX_PER_LINE = 8
const MAX_BATCHES = 30
const WINDOW_MS = 10_000

/** The small hint near the pointer. One for the page. */
class Tip {
  private el: HTMLElement | undefined
  show(text: string, x: number, y: number): void {
    if (!this.el) {
      this.el = document.createElement('div')
      this.el.className = 'link-tip'
      this.el.setAttribute('role', 'tooltip')
      document.body.append(this.el)
    }
    this.el.textContent = text
    this.el.hidden = false
    const w = this.el.offsetWidth || 160
    this.el.style.left = `${Math.max(4, Math.min(x + 12, window.innerWidth - w - 8))}px`
    this.el.style.top = `${Math.max(4, Math.min(y + 18, window.innerHeight - 30))}px`
  }
  hide(): void {
    if (this.el) this.el.hidden = true
  }
}
const tip = new Tip()

export function tipText(t: LinkTarget, local: boolean, editorSet: boolean): string {
  if (t.kind === 'url') return 'Ctrl+click to open'
  if (t.kind === 'dir') return 'Ctrl+click to open the folder'
  return local && !editorSet ? 'Ctrl+click to show the file' : 'Ctrl+click to edit the file'
}

interface Hit {
  m: PathMatch
  full: string
}

interface Cell {
  row: number
  col: number
  w: number
}

export class TermLinks {
  private readonly cache = new Map<string, { at: number; found: Found }>()
  private chain: Promise<unknown> = Promise.resolve()
  private batches: number[] = []
  /** The link the pointer is on right now (for the right-click menu and the hint). */
  hovered: LinkTarget | undefined
  readonly provider: ILinkProvider
  readonly handler: ILinkHandler

  constructor(
    private readonly term: Terminal,
    private readonly host: LinkHost,
    private readonly editorSet: () => boolean
  ) {
    this.provider = { provideLinks: (y, cb) => void this.provide(y, cb) }
    this.handler = {
      // The terminal's own OSC 8 links also handle other schemes: they are listed, but a click does nothing with them.
      allowNonHttpProtocols: true,
      activate: (ev, text) => {
        if (!ev.ctrlKey) return
        void this.fromUri(text).then((t) => t && this.host.open(t))
      },
      hover: (ev, text) => {
        this.hovered = undefined
        void this.fromUri(text).then((t) => {
          if (!t) return
          this.hovered = t
          this.showTip(t, ev)
        })
        // A first hint at once; replaced when the kind is known.
        if (/^https?:\/\//i.test(text)) tip.show('Ctrl+click to open', ev.clientX, ev.clientY)
      },
      leave: () => this.clear()
    }
  }

  /** For the web-links addon (plain URLs): the same hint and right-click target. */
  urlHover = (ev: MouseEvent, text: string): void => {
    this.hovered = { kind: 'url', text, url: text }
    this.showTip(this.hovered, ev)
  }
  urlLeave = (): void => this.clear()

  clear(): void {
    this.hovered = undefined
    tip.hide()
  }

  private showTip(t: LinkTarget, ev: MouseEvent): void {
    tip.show(tipText(t, this.host.mode() === 'local', this.editorSet()), ev.clientX, ev.clientY)
  }

  /** An OSC 8 link's target: http(s) as it is, a file link looked up like a plain path. Anything else: nothing. */
  private async fromUri(uri: string): Promise<LinkTarget | undefined> {
    if (/^https?:\/\//i.test(uri)) return { kind: 'url', text: uri, url: uri }
    const mode = this.host.mode()
    if (!/^file:/i.test(uri) || mode === 'none' || !this.host.ready()) return undefined
    let written: string | undefined
    let line: number | undefined
    let col: number | undefined
    if (mode === 'local') {
      const m = /^file:\/\/\/?([A-Za-z]:[^?#]*)/i.exec(uri)
      if (!m) return undefined
      try {
        written = resolveLocal(decodeURIComponent(m[1]!), undefined)
      } catch {
        return undefined
      }
    } else {
      const f = parseFileUri(uri)
      if (!f) return undefined
      written = resolveRemote(f.path, undefined)
      line = f.line
      col = f.col
    }
    if (!written) return undefined
    const found = (await this.lookup([written])).get(written)
    if (!found || found.kind === 'none') return undefined
    return { kind: found.kind, text: found.path, path: found.path, ...(line !== undefined ? { line } : {}), ...(col !== undefined ? { col } : {}) }
  }

  /** Whether each (absolute, resolved) path exists. Cached for a few seconds, one request at a time, and rate limited. */
  lookup(paths: string[]): Promise<Map<string, Found>> {
    const now = Date.now()
    const out = new Map<string, Found>()
    const want: string[] = []
    for (const p of paths) {
      const c = this.cache.get(p)
      if (c && now - c.at < TTL_MS) out.set(p, c.found)
      else if (!want.includes(p) && want.length < MAX_PER_LINE) want.push(p)
    }
    if (!want.length) return Promise.resolve(out)
    this.batches = this.batches.filter((t) => now - t < WINDOW_MS)
    if (this.batches.length >= MAX_BATCHES) return Promise.resolve(out)
    this.batches.push(now)
    const run = async (): Promise<Map<string, Found>> => {
      // Another line may have asked for the same paths meanwhile.
      const todo = want.filter((p) => {
        const c = this.cache.get(p)
        return !(c && Date.now() - c.at < TTL_MS)
      })
      if (todo.length) {
        let answer: Found[] = []
        try {
          answer = await this.host.stat(todo)
        } catch {
          answer = todo.map((p) => ({ kind: 'none' as const, path: p }))
        }
        const at = Date.now()
        todo.forEach((p, i) => this.cache.set(p, { at, found: answer[i] ?? { kind: 'none', path: p } }))
        if (this.cache.size > 400) for (const k of [...this.cache.keys()].slice(0, 200)) this.cache.delete(k)
      }
      for (const p of want) {
        const c = this.cache.get(p)
        if (c) out.set(p, c.found)
      }
      return out
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  /** The text of the line a row belongs to (rows joined when the line wrapped), and where each character of it is on screen. */
  private rows(y: number): { text: string; cells: Cell[] } | undefined {
    const buf = this.term.buffer.active
    let first = y - 1
    while (first > 0 && buf.getLine(first)?.isWrapped) first--
    let last = y - 1
    while (buf.getLine(last + 1)?.isWrapped) last++
    if (last - first > 8) return undefined
    let text = ''
    const cells: Cell[] = []
    for (let r = first; r <= last; r++) {
      const line = buf.getLine(r)
      if (!line) return undefined
      const len = line.length
      for (let x = 0; x < len; x++) {
        const cell = line.getCell(x)
        if (!cell) break
        const w = cell.getWidth()
        if (w === 0) continue
        const chars = cell.getChars() || ' '
        for (let k = 0; k < chars.length; k++) {
          text += chars[k]
          cells.push({ row: r, col: x, w })
        }
      }
    }
    while (text.endsWith(' ')) {
      text = text.slice(0, -1)
      cells.pop()
    }
    return { text, cells }
  }

  private async provide(y: number, callback: (links: ILink[] | undefined) => void): Promise<void> {
    const mode = this.host.mode()
    if (mode === 'none' || !this.host.ready()) return callback(undefined)
    const rows = this.rows(y)
    if (!rows) return callback(undefined)
    const style = mode === 'local' ? 'win' : 'posix'
    const cwd = mode === 'local' ? windowsFolder(this.host.cwd()) : this.host.cwd()
    const found = findPaths(rows.text, style)
      .map((m) => ({ m, full: mode === 'local' ? resolveLocal(m.path, cwd) : resolveRemote(m.path, cwd) }))
      .filter((x): x is Hit => !!x.full)
      // Only matches that touch the row asked for.
      .filter((x) => rows.cells[x.m.start]!.row <= y - 1 && rows.cells[x.m.end - 1]!.row >= y - 1)
    if (!found.length) return callback(undefined)
    const looked = await this.lookup(found.map((x) => x.full))
    const links: ILink[] = []
    for (const { m, full } of found) {
      const hit = looked.get(full)
      if (!hit || hit.kind === 'none') continue
      const a = rows.cells[m.start]!
      const b = rows.cells[m.end - 1]!
      const range: IBufferRange = { start: { x: a.col + 1, y: a.row + 1 }, end: { x: b.col + b.w, y: b.row + 1 } }
      const target: LinkTarget = { kind: hit.kind, text: hit.path, path: hit.path, ...(m.line !== undefined ? { line: m.line } : {}), ...(m.col !== undefined ? { col: m.col } : {}) }
      links.push({
        range,
        text: rows.text.slice(m.start, m.end),
        activate: (ev) => {
          if (ev.ctrlKey) this.host.open(target)
        },
        hover: (ev) => {
          this.hovered = target
          this.showTip(target, ev)
        },
        leave: () => this.clear()
      })
    }
    callback(links.length ? links : undefined)
  }
}
