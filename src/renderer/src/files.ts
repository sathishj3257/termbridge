import type { Api, PromptField, Result, SftpEntry } from '../../shared/types'
import { FOLLOW_TEXT } from '../../shared/folder-report'
import { showMenu } from './menu'
import { DEFAULT_SORT, formatModified, formatSize, sortEntries, type SortKey, type SortSpec } from '../../shared/file-sort'

type Ask = (title: string, message: string, fields: PromptField[]) => Promise<string[] | null>

function join(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

function button(text: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.textContent = text
  b.title = title
  b.addEventListener('click', onClick)
  return b
}

/** A remote file browser for one session, over SFTP on the session's own connection. */
export class FilesPanel {
  readonly el = document.createElement('div')
  private readonly pathInput = document.createElement('input')
  private readonly list = document.createElement('ul')
  /** The column headers: Name, Size, Modified. Click one to sort by it, click it again to reverse. */
  private readonly head = document.createElement('div')
  private readonly heads = new Map<SortKey, HTMLButtonElement>()
  /** The last listing, as the server gave it: sorting again does not ask the server. */
  private entries: SftpEntry[] = []
  private readonly status = document.createElement('div')
  private readonly statusMain = document.createElement('span')
  /** "Following paused: the terminal is on another machine", shown after the status while it is so. */
  private readonly statusNote = document.createElement('span')
  /** The button that makes the panel follow the terminal's folder, and what it was last told. */
  private readonly followBtn = document.createElement('button')
  private followState: 'on' | 'off' | 'silent' = 'on'
  /** The user clicked the follow button (not while it is "silent"). */
  onFollowToggle: () => void = () => {}
  /** "Go to this folder in the terminal" was chosen for a folder: the tab types the cd. Returns a message when it could not. */
  onGoTerminal: ((dir: string) => string | undefined) | undefined
  private loadSeq = 0
  private cwd = ''
  private loaded = false
  private loading = false
  private noteWhileLoading = ''

  constructor(
    private readonly api: Api,
    private readonly sessionId: string,
    private readonly ask: Ask,
    private readonly editor: () => string,
    /** The panel was opened, closed or showed another folder (for the session record). */
    private readonly changed: () => void = () => {},
    /** The order of the list, shared by every tab (a setting), and what a click on a column header asks for. */
    private sort: SortSpec = DEFAULT_SORT,
    private readonly onSort: (key: SortKey) => void = () => {}
  ) {
    this.el.className = 'files'
    this.el.hidden = true

    const nav = document.createElement('div')
    nav.className = 'files-bar'
    this.pathInput.spellcheck = false
    this.pathInput.title = 'Remote folder. Type a path and press Enter'
    this.pathInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') void this.load(this.pathInput.value.trim() || '.')
    })
    this.followBtn.type = 'button'
    this.followBtn.className = 'follow-btn'
    this.followBtn.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M1.5 4.5h4l1.3 1.5h6.7v6.5h-12z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M5 9.2h4.6M8.2 7.6l1.7 1.6-1.7 1.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    this.followBtn.addEventListener('click', () => {
      if (this.followState !== 'silent') this.onFollowToggle()
    })
    this.setFollow('on')
    nav.append(
      button('↑', 'Parent folder', () => void this.load(join(this.cwd, '..'))),
      this.pathInput,
      this.followBtn,
      button('⟳', 'Refresh', () => void this.load(this.cwd || '.'))
    )

    const actions = document.createElement('div')
    actions.className = 'files-bar'
    actions.append(
      button('Upload…', 'Upload files into this folder (or drop them here)', () => void this.upload(null)),
      button('New folder', 'Create a folder here', () => void this.newFolder())
    )

    this.head.className = 'files-head'
    for (const [key, text] of [['name', 'Name'], ['size', 'Size'], ['mtime', 'Modified']] as const) {
      const h = button(text, `Sort by ${text.toLowerCase()}; click again to reverse`, () => this.onSort(key))
      h.className = `col-${key}`
      this.heads.set(key, h)
      this.head.append(h)
    }
    this.list.className = 'files-list'
    this.status.className = 'files-status'
    this.statusNote.className = 'files-note'
    this.status.append(this.statusMain, this.statusNote)
    this.el.append(nav, actions, this.head, this.list, this.status)
    this.showHeads()
    // The list's scrollbar takes room from the rows: the header keeps the same right edge, so the columns line up.
    new ResizeObserver(() => this.alignHead()).observe(this.list)

    // Right-click: a folder, or the empty part of the list (the current folder), can be sent to the terminal.
    this.list.addEventListener('contextmenu', (ev) => {
      const row = (ev.target as HTMLElement).closest('li')
      const dir = row?.classList.contains('dir') ? row.dataset['path'] : row ? undefined : this.cwd
      ev.preventDefault()
      if (!dir || !this.onGoTerminal) return
      showMenu(ev.clientX, ev.clientY, [{ label: 'Go to this folder in the terminal', action: () => this.goTerminal(dir) }])
    })

    this.el.addEventListener('dragover', (ev) => {
      ev.preventDefault()
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'
    })
    this.el.addEventListener('drop', (ev) => {
      ev.preventDefault()
      const paths = [...(ev.dataTransfer?.files ?? [])].map((f) => this.api.pathForFile(f)).filter(Boolean)
      if (paths.length) void this.upload(paths)
    })
  }

  get visible(): boolean {
    return !this.el.hidden
  }

  /** What a window that takes the tab over needs to show the same panel. */
  snapshot(): { open: boolean; cwd: string } {
    return { open: this.visible, cwd: this.cwd }
  }

  restore(s: { open: boolean; cwd: string }): void {
    this.cwd = s.cwd
    this.el.hidden = !s.open
    if (s.open) void this.load(this.cwd || '.')
  }

  /** Sets the folder and whether the panel is open without listing anything: the listing happens when the session connects (reconnected). */
  preset(s: { open: boolean; cwd?: string }): void {
    this.cwd = s.cwd ?? ''
    this.el.hidden = !s.open
  }

  /** Shows or hides the panel, loading the home folder the first time it is shown. */
  toggle(): void {
    this.el.hidden = !this.el.hidden
    this.changed()
    if (this.visible && !this.loaded) void this.load(this.cwd || '.')
  }

  /** Called when the session (re)connects: the old SFTP channel is gone. */
  reconnected(): void {
    this.loaded = false
    if (this.visible) void this.load(this.cwd || '.')
  }

  setStatus(text: string): void {
    this.statusMain.textContent = text
    this.status.title = this.statusNote.textContent ? `${text}\n${this.statusNote.textContent}` : text
  }

  private goTerminal(dir: string): void {
    const problem = this.onGoTerminal?.(dir)
    if (problem) this.setStatus(problem)
  }

  /** The state of the follow button: following, not following, or "silent" (the shell does not report its folder: the button is hollow and does nothing). */
  setFollow(state: 'on' | 'off' | 'silent'): void {
    this.followState = state
    this.followBtn.dataset['state'] = state
    this.followBtn.classList.toggle('on', state === 'on')
    this.followBtn.classList.toggle('silent', state === 'silent')
    this.followBtn.setAttribute('aria-pressed', String(state === 'on'))
    this.followBtn.setAttribute('aria-disabled', String(state === 'silent'))
    const text = FOLLOW_TEXT[state]
    this.followBtn.title = text
    this.followBtn.setAttribute('aria-label', state === 'silent' ? 'Follow terminal folder (not available)' : 'Follow terminal folder')
  }

  /** Shows or hides "Following paused: the terminal is on another machine" after the status. */
  setPaused(paused: boolean): void {
    this.statusNote.textContent = paused ? FOLLOW_TEXT.paused : ''
    this.status.title = this.statusNote.textContent ? `${this.statusMain.textContent}\n${FOLLOW_TEXT.paused}` : (this.statusMain.textContent ?? '')
  }

  /** The folder the panel shows (empty before the first listing). */
  get folder(): string {
    return this.cwd
  }

  /**
   * The terminal moved to `dir`: shows it. If it cannot be listed (no permission, gone) the listing stays as it was and the status line says so;
   * no pop-up. Nothing happens when the panel is closed or already there.
   */
  async followTo(dir: string): Promise<void> {
    if (!this.visible || dir === this.cwd) return
    const seq = ++this.loadSeq
    const r = await this.api.sftpList(this.sessionId, dir)
    if (seq !== this.loadSeq) return
    if (!r.ok) {
      // A panel that was never listed still needs a listing: the home folder.
      if (!this.loaded) return void this.load('.')
      return this.setStatus(FOLLOW_TEXT.failed)
    }
    this.show(r.path, r.entries)
  }

  /** A terminal link: lists `dir` and, if `pick` (a full path) is a row of it, marks that row and scrolls to it. Returns whether the folder could be listed. */
  async reveal(dir: string, pick?: string): Promise<boolean> {
    await this.load(dir)
    const ok = this.pathInput.value === dir || this.cwd === dir
    if (pick) {
      for (const li of this.list.querySelectorAll<HTMLElement>('li.picked')) li.classList.remove('picked')
      const row = [...this.list.querySelectorAll<HTMLElement>('li')].find((li) => li.dataset['path'] === pick)
      if (row) {
        row.classList.add('picked')
        row.scrollIntoView({ block: 'center' })
      }
    }
    return ok
  }

  /** A terminal link to a file: the same as "Edit locally", at a line when the editor can take one. */
  async editAt(remote: string, line?: number, col?: number): Promise<Result> {
    this.setStatus('Opening…')
    const r = await this.api.sftpEditLocal(this.sessionId, remote, this.editor(), line, col)
    this.setStatus(r.ok ? r.message : r.message || 'Cancelled.')
    return r
  }

  private report(r: Result): void {
    if (r.message) this.setStatus(r.message)
  }

  async load(dir: string): Promise<void> {
    this.setStatus('Loading…')
    this.loading = true
    this.noteWhileLoading = ''
    const seq = ++this.loadSeq
    const r = await this.api.sftpList(this.sessionId, dir)
    // A newer listing (the user, or the terminal's folder) has been asked for meanwhile: it wins.
    if (seq !== this.loadSeq) return
    this.loading = false
    if (!r.ok) {
      this.setStatus(r.message)
      this.pathInput.value = this.cwd
      return
    }
    this.show(r.path, r.entries)
  }

  private show(path: string, entries: SftpEntry[]): void {
    this.loaded = true
    this.loading = false
    this.cwd = path
    this.changed()
    this.pathInput.value = path
    this.entries = entries
    this.render()
    // An upload result that arrived while listing (after a reconnect) must not be wiped by the item count.
    this.setStatus(this.noteWhileLoading || `${entries.length} item${entries.length === 1 ? '' : 's'}`)
  }

  /** The order was changed (here or in another tab): the list is put in the new order, and the header shows it. */
  setSort(sort: SortSpec): void {
    if (sort.key === this.sort.key && sort.desc === this.sort.desc) return
    this.sort = sort
    this.showHeads()
    this.render()
  }

  private render(): void {
    this.list.replaceChildren(...sortEntries(this.entries, this.sort).map((e) => this.row(e)))
    this.alignHead()
  }

  /** An arrow on the column the list is sorted by. */
  private showHeads(): void {
    for (const [key, h] of this.heads) {
      const on = key === this.sort.key
      const label = key === 'name' ? 'Name' : key === 'size' ? 'Size' : 'Modified'
      h.textContent = on ? `${label} ${this.sort.desc ? '▼' : '▲'}` : label
      h.classList.toggle('sorted', on)
      h.setAttribute('aria-sort', on ? (this.sort.desc ? 'descending' : 'ascending') : 'none')
    }
  }

  private alignHead(): void {
    this.head.style.paddingRight = `${this.list.offsetWidth - this.list.clientWidth + 4}px`
  }

  /** Status of an edited file's upload, sent by the main process. */
  editStatus(text: string): void {
    if (this.loading) this.noteWhileLoading = text
    this.setStatus(text)
  }

  private row(e: SftpEntry): HTMLElement {
    const full = join(this.cwd, e.name)
    const li = document.createElement('li')
    li.className = e.dir ? 'dir' : 'file'
    li.dataset['path'] = full
    li.title = `${full}\n${e.dir ? 'Folder' : formatSize(e.size)} · ${new Date(e.mtime * 1000).toLocaleString()}`
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = e.dir ? `${e.name}/` : e.name
    const size = document.createElement('span')
    size.className = 'size'
    size.textContent = e.dir ? '' : formatSize(e.size)
    const when = document.createElement('span')
    when.className = 'mtime'
    when.textContent = formatModified(e.mtime)
    const get = button('⬇', 'Download', () => void this.download(full, e.dir))
    const del = button('✕', 'Delete', () => void this.remove(full, e))
    // The buttons appear over the right end of the row when the pointer is on it; the columns do not move.
    const acts = document.createElement('span')
    acts.className = 'acts'
    if (e.dir) acts.append(get, del)
    else acts.append(button('✎', 'Edit locally', () => void this.editLocally(full)), get, del)
    li.append(name, size, when, acts)
    li.addEventListener('dblclick', (ev) => {
      if ((ev.target as HTMLElement).closest('button')) return
      if (e.dir) void this.load(full)
      else void this.editLocally(full)
    })
    return li
  }

  private async editLocally(remote: string): Promise<void> {
    this.setStatus('Opening…')
    const r = await this.api.sftpEditLocal(this.sessionId, remote, this.editor())
    this.setStatus(r.ok ? r.message : r.message || 'Cancelled.')
  }

  private async download(remote: string, dir: boolean): Promise<void> {
    this.report(await this.api.sftpDownload(this.sessionId, remote, dir))
  }

  private async upload(paths: string[] | null): Promise<void> {
    if (!this.cwd) return
    const r = await this.api.sftpUpload(this.sessionId, this.cwd, paths)
    if (r.ok) await this.load(this.cwd)
    this.report(r)
  }

  private async newFolder(): Promise<void> {
    if (!this.cwd) return
    const answer = await this.ask('New folder', this.cwd, [{ label: 'Folder name', secret: false }])
    const name = answer?.[0]?.trim()
    if (!name) return
    const r = await this.api.sftpMkdir(this.sessionId, join(this.cwd, name))
    if (r.ok) await this.load(this.cwd)
    this.report(r)
  }

  private async remove(remote: string, e: SftpEntry): Promise<void> {
    const what = e.dir ? `the folder "${e.name}" (it must be empty)` : `"${e.name}"`
    if (!window.confirm(`Delete ${what} on the remote host? This cannot be undone.`)) return
    const r = await this.api.sftpDelete(this.sessionId, remote, e.dir)
    if (r.ok) await this.load(this.cwd)
    this.report(r)
  }
}
