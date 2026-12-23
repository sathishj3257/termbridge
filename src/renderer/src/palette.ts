// The command palette: a search box at the top centre of the window with a ranked list under it (see shared/palette.ts for the matching).
// This file is the box, the list and the keys. What the entries are and what they do comes from main.ts.
import { bumpUsage, rankEntries, type PaletteEntry, type PaletteKind, type Ranked, type UsageEntry } from '../../shared/palette'

export interface PaletteItem extends PaletteEntry {
  /** Runs after the palette has closed and given the keyboard back. */
  run: () => void
  /** Counts toward "used often" (hosts, commands, snippets...): false for tabs and typed addresses. */
  remember?: boolean
}

export interface PaletteHooks {
  /** The entries as they are now. */
  items(): PaletteItem[]
  /** Entries that take longer to get (the tabs of other windows): added when they arrive, if the palette is still open. */
  more(): Promise<PaletteItem[]>
  /** What typing an address offers, or null. */
  typed(text: string): PaletteItem | null
  usage(): UsageEntry[]
  setUsage(list: UsageEntry[]): void
  /** The palette closed: the keyboard goes back to the active tab. */
  closed(): void
}

const KIND_LABEL: Record<PaletteKind, string> = {
  host: 'Host',
  tab: 'Tab',
  snippet: 'Snippet',
  macro: 'Macro',
  command: 'Command',
  shell: 'Shell',
  connect: 'Connect'
}

/** Rows shown at once; more scroll. */
export const PALETTE_ROWS = 12
/** At most this many rows are built (a long empty-query list stays cheap). */
const BUILD_MAX = 300

export interface Palette {
  open(): void
  close(): void
  toggle(): void
  isOpen(): boolean
}

export function initPalette(hooks: PaletteHooks): Palette {
  const root = document.getElementById('palette') as HTMLElement
  const input = document.getElementById('palette-input') as HTMLInputElement
  const list = document.getElementById('palette-list') as HTMLElement
  const empty = document.getElementById('palette-empty') as HTMLElement
  let items: PaletteItem[] = []
  let shownRows: Ranked[] = []
  let selected = 0
  let session = 0

  const isOpen = (): boolean => !root.hidden

  const byId = (): Map<string, PaletteItem> => new Map(items.map((i) => [i.id, i]))

  function highlighted(text: string, positions: number[]): DocumentFragment {
    const frag = document.createDocumentFragment()
    const marks = new Set(positions)
    let run = ''
    let inMark = false
    const flush = (): void => {
      if (!run) return
      if (inMark) {
        const m = document.createElement('mark')
        m.textContent = run
        frag.append(m)
      } else frag.append(document.createTextNode(run))
      run = ''
    }
    for (let i = 0; i < text.length; i++) {
      const on = marks.has(i)
      if (on !== inMark) {
        flush()
        inMark = on
      }
      run += text[i]
    }
    flush()
    return frag
  }

  function select(i: number, scroll = true): void {
    if (!shownRows.length) return
    selected = Math.max(0, Math.min(shownRows.length - 1, i))
    const rows = list.children
    for (let k = 0; k < rows.length; k++) {
      const on = k === selected
      rows[k]!.classList.toggle('sel', on)
      rows[k]!.setAttribute('aria-selected', String(on))
    }
    if (scroll) rows[selected]?.scrollIntoView({ block: 'nearest' })
    input.setAttribute('aria-activedescendant', `palette-row-${selected}`)
  }

  function render(): void {
    const query = input.value
    const typed = hooks.typed(query)
    const ranked = rankEntries(
      items.map((i) => i),
      query,
      hooks.usage(),
      Date.now()
    ).slice(0, BUILD_MAX)
    const lookup = byId()
    const rows: Ranked[] = []
    if (typed) rows.push({ entry: typed, score: Infinity, positions: [] })
    rows.push(...ranked.filter((r) => lookup.has(r.entry.id)))
    shownRows = rows
    list.replaceChildren(
      ...rows.map((r, k) => {
        const li = document.createElement('li')
        li.id = `palette-row-${k}`
        li.setAttribute('role', 'option')
        li.className = `row k-${r.entry.kind}${r.entry.disabled ? ' disabled' : ''}`
        const kind = document.createElement('span')
        kind.className = 'kind'
        kind.textContent = KIND_LABEL[r.entry.kind]
        const title = document.createElement('span')
        title.className = 'title'
        title.append(highlighted(r.entry.title, r.positions))
        li.append(kind, title)
        if (r.entry.hint) {
          const hint = document.createElement('span')
          hint.className = 'hint'
          hint.textContent = r.entry.hint
          li.append(hint)
        }
        li.addEventListener('mousedown', (ev) => ev.preventDefault())
        li.addEventListener('mousemove', () => {
          if (selected !== k) select(k, false)
        })
        li.addEventListener('click', () => choose(k))
        return li
      })
    )
    empty.hidden = rows.length > 0
    selected = 0
    select(0)
  }

  function choose(k: number): void {
    const row = shownRows[k]
    if (!row) return
    const item = row.entry as PaletteItem
    if (item.disabled) return
    if (item.remember) hooks.setUsage(bumpUsage(hooks.usage(), item.id, Date.now()))
    close()
    // After the box is gone and the keyboard is back: an action that opens a dialog or a tab then takes the focus itself.
    window.setTimeout(item.run, 0)
  }

  function close(): void {
    if (!isOpen()) return
    session++
    root.hidden = true
    input.value = ''
    list.replaceChildren()
    shownRows = []
    items = []
    hooks.closed()
  }

  function open(): void {
    if (isOpen()) return
    const mine = ++session
    items = hooks.items()
    root.hidden = false
    input.value = ''
    render()
    input.focus()
    void hooks.more().then((extra) => {
      if (session !== mine || !isOpen() || !extra.length) return
      items = [...items, ...extra]
      // Keep what the user typed and which row is under the pointer or cursor: only the list underneath grows.
      const keep = shownRows[selected]?.entry.id
      render()
      const again = keep ? shownRows.findIndex((r) => r.entry.id === keep) : -1
      if (again > 0) select(again)
    })
  }

  list.addEventListener('mousedown', (ev) => ev.preventDefault())
  input.addEventListener('input', render)
  input.addEventListener('keydown', (ev) => {
    const plain = !ev.ctrlKey && !ev.altKey && !ev.metaKey
    if (ev.key === 'Escape' || (ev.ctrlKey && !ev.altKey && (ev.code === 'KeyK' || (ev.shiftKey && ev.code === 'KeyP')))) {
      ev.preventDefault()
      ev.stopPropagation()
      close()
    } else if (ev.key === 'ArrowDown' && plain) {
      ev.preventDefault()
      select(selected + 1 >= shownRows.length ? 0 : selected + 1)
    } else if (ev.key === 'ArrowUp' && plain) {
      ev.preventDefault()
      select(selected === 0 ? shownRows.length - 1 : selected - 1)
    } else if (ev.key === 'PageDown') {
      ev.preventDefault()
      select(selected + PALETTE_ROWS - 1)
    } else if (ev.key === 'PageUp') {
      ev.preventDefault()
      select(selected - (PALETTE_ROWS - 1))
    } else if (ev.key === 'Enter') {
      ev.preventDefault()
      choose(selected)
    } else if (ev.key === 'Tab') {
      ev.preventDefault()
    } else return
    ev.stopPropagation()
  })
  // A click outside the box (on the clear overlay) closes it; the click does nothing else.
  root.addEventListener('mousedown', (ev) => {
    if (ev.target === root) {
      ev.preventDefault()
      close()
    }
  })
  // The window lost the focus to something else (another app, a dialog): the palette goes.
  input.addEventListener('blur', () => {
    window.setTimeout(() => {
      if (isOpen() && document.activeElement !== input) close()
    }, 0)
  })

  return { open, close, toggle: () => (isOpen() ? close() : open()), isOpen }
}
