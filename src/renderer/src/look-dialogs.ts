// The "Terminal colours" and "Terminal font" dialogs. The same two dialogs serve Settings (the global look) and
// a host's editor (that host's own look, with a "Use the global ..." box in front). Each is asked with the values
// to start from and answers with the new ones, or null when cancelled: nothing changes until OK.
import { CHARSETS, type Charset } from '../../shared/charset'
import {
  ANSI_NAMES,
  BUILTIN_SCHEMES,
  COLS_MAX,
  COLS_MIN,
  CURSOR_STYLES,
  FONT_MAX,
  FONT_MIN,
  ROWS_MAX,
  ROWS_MIN,
  sameColors,
  schemeNameProblem,
  schemeOf,
  tidyFamily,
  type TermColors,
  type TermFont,
  type UserScheme
} from '../../shared/look'
import { fontStack } from './settings'

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

/** Asks for a line of text (the page's own prompt box); null when cancelled. */
export type AskName = (title: string, message: string, value: string) => Promise<string | null>

/** Shows the dialog as a modal on top of whatever is open (Settings, the host editor) and calls `done` when it closes, by OK, Cancel or Esc. */
function show(dialog: HTMLDialogElement, done: () => void): void {
  dialog.addEventListener('close', done, { once: true })
  dialog.showModal()
}

// ---------------------------------------------------------------- colours

export interface ColorsRequest {
  title: string
  current: TermColors
  schemes: UserScheme[]
  /** In a host's editor: the global colours, and whether the host has colours of its own. */
  host?: { global: TermColors; own: boolean }
  /** Words of the tick box in front, "Use the global colours" unless said otherwise (one open tab: "Use the host's colours"). */
  inheritLabel?: string
  askName: AskName
}

export interface ColorsResult {
  /** The colours to use; undefined when the host is to use the global ones. */
  colors: TermColors | undefined
  /** The user's saved schemes after any "Save as scheme" / "Delete scheme" made in the dialog. */
  schemes: UserScheme[]
}

const clone = (c: TermColors): TermColors => ({ ...c, ansi: [...c.ansi] })

/** The preview: a few lines drawn the way the terminal would draw them, from the colours as they are being edited. */
function drawColorPreview(el: HTMLElement, c: TermColors): void {
  el.style.background = c.background
  el.style.color = c.foreground
  const line = (...parts: (string | HTMLElement)[]): HTMLElement => {
    const row = document.createElement('div')
    row.append(...parts)
    return row
  }
  const span = (text: string, style: Partial<CSSStyleDeclaration> = {}): HTMLElement => {
    const s = document.createElement('span')
    s.textContent = text
    Object.assign(s.style, style)
    return s
  }
  const cursor = span(' ', { background: c.cursor })
  cursor.className = `cursor ${c.cursorStyle}${c.cursorBlink ? ' blinking' : ''}`
  if (c.cursorStyle === 'underline') Object.assign(cursor.style, { background: 'none', borderBottom: `2px solid ${c.cursor}` })
  if (c.cursorStyle === 'bar') Object.assign(cursor.style, { background: 'none', borderLeft: `2px solid ${c.cursor}` })
  const swatches = (from: number): HTMLElement =>
    line(...c.ansi.slice(from, from + 8).map((color, i) => span(String(from + i).padStart(2, ' '), { background: color, color: c.background, padding: '0 3px' })))
  // Bold text is drawn in the bright colour when that is switched on.
  const boldRed = c.boldBright ? c.ansi[9]! : c.ansi[1]!
  el.replaceChildren(
    line(span('user@host', { color: c.ansi[10]! }), ':', span('~/project', { color: c.ansi[12]! }), '$ ls --color ', cursor),
    line(span('notes.txt  '), span('build/  ', { color: c.ansi[4]! }), span('run.sh  ', { color: c.ansi[2]! }), span('error.log', { color: c.ansi[1]! })),
    line('normal ', span('red', { color: c.ansi[1]! }), '  bold ', span('red', { color: boldRed, fontWeight: 'bold' }), '  ', span('selected text', { background: c.selection })),
    swatches(0),
    swatches(8)
  )
}

let colorsWired = false

export function editColors(req: ColorsRequest): Promise<ColorsResult | null> {
  const dialog = $<HTMLDialogElement>('colors-dialog')
  const form = $<HTMLFormElement>('colors-form')
  const fields = $<HTMLFieldSetElement>('col-fields')
  const global = $<HTMLInputElement>('col-global')
  const pick = $<HTMLSelectElement>('col-scheme')
  const note = $('col-note')
  const ansiBox = $('col-ansi')
  const color = (id: string): HTMLInputElement => $<HTMLInputElement>(id)

  let work = clone(req.current)
  let users = req.schemes.map((s) => ({ name: s.name, colors: clone(s.colors) }))
  /** The scheme the pickers started from ("" when the colours match none): "(modified)" is shown when they have moved off it. */
  let base = schemeOf(work, users)?.id ?? ''
  const globalColors = req.host?.global

  const colorsOf = (id: string): TermColors | undefined =>
    id.startsWith('user:') ? users.find((s) => `user:${s.name}` === id)?.colors : BUILTIN_SCHEMES.find((s) => s.id === id)?.colors
  const shown = (): TermColors => (req.host && global.checked ? globalColors! : work)

  const fillSchemes = (): void => {
    const modified = base !== '' && !!colorsOf(base) && !sameColors(work, colorsOf(base)!)
    const option = (id: string, label: string): HTMLOptionElement => new Option(id === base && modified ? `${label} (modified)` : label, id)
    const groups: HTMLElement[] = []
    const builtin = document.createElement('optgroup')
    builtin.label = 'Built-in'
    builtin.append(...BUILTIN_SCHEMES.map((s) => option(s.id, s.label)))
    groups.push(builtin)
    if (users.length) {
      const mine = document.createElement('optgroup')
      mine.label = 'Your schemes'
      mine.append(...users.map((s) => option(`user:${s.name}`, s.name)))
      groups.push(mine)
    }
    pick.replaceChildren(...(base === '' ? [new Option('Custom colours', '')] : []), ...groups)
    pick.value = base
    $<HTMLButtonElement>('col-delete').disabled = !base.startsWith('user:') || (!!req.host && global.checked)
    $<HTMLButtonElement>('col-save').disabled = !!req.host && global.checked
  }

  /** Puts `shown()` into the inputs and the preview. */
  const fill = (): void => {
    const c = shown()
    color('col-background').value = c.background
    color('col-foreground').value = c.foreground
    color('col-selection').value = c.selection
    color('col-cursor').value = c.cursor
    $<HTMLSelectElement>('col-cursor-style').value = c.cursorStyle
    $<HTMLInputElement>('col-blink').checked = c.cursorBlink
    $<HTMLInputElement>('col-bold-bright').checked = c.boldBright
    ansiBox.querySelectorAll<HTMLInputElement>('input').forEach((input, i) => (input.value = c.ansi[i]!))
    fields.disabled = !!req.host && global.checked
    fillSchemes()
    drawColorPreview($('col-preview'), c)
  }

  /** Reads the inputs back into `work`. */
  const read = (): void => {
    work = {
      background: color('col-background').value,
      foreground: color('col-foreground').value,
      selection: color('col-selection').value,
      cursor: color('col-cursor').value,
      cursorStyle: CURSOR_STYLES.find((s) => s === $<HTMLSelectElement>('col-cursor-style').value) ?? 'block',
      cursorBlink: $<HTMLInputElement>('col-blink').checked,
      boldBright: $<HTMLInputElement>('col-bold-bright').checked,
      ansi: [...ansiBox.querySelectorAll<HTMLInputElement>('input')].map((i) => i.value)
    }
  }

  if (!colorsWired) {
    colorsWired = true
    for (let i = 0; i < 16; i++) {
      const input = document.createElement('input')
      input.type = 'color'
      const name = `${i >= 8 ? 'Bright ' : ''}${ANSI_NAMES[i % 8]!.toLowerCase()}`
      input.title = name.charAt(0).toUpperCase() + name.slice(1)
      input.setAttribute('aria-label', input.title)
      input.id = `col-ansi-${i}`
      if (i === 8) input.className = 'gap'
      ansiBox.append(input)
    }
  }

  // The handlers belong to this opening only: they are replaced on every call.
  form.oninput = (ev) => {
    const target = ev.target as HTMLElement
    if (target === global) {
      fill()
      return
    }
    if (target === pick) {
      const chosen = colorsOf(pick.value)
      if (!chosen) return
      base = pick.value
      work = clone(chosen)
      fill()
      return
    }
    read()
    fillSchemes()
    drawColorPreview($('col-preview'), work)
  }
  $('col-save').onclick = async () => {
    read()
    const current = base.startsWith('user:') ? base.slice(5) : ''
    const name = await req.askName('Save colour scheme', 'Name for this scheme. An existing scheme of your own with the same name is replaced.', current)
    if (name === null) return
    const problem = schemeNameProblem(name)
    note.textContent = problem ?? ''
    if (problem) return
    const trimmed = name.trim()
    const entry = { name: trimmed, colors: clone(work) }
    const i = users.findIndex((s) => s.name.toLowerCase() === trimmed.toLowerCase())
    if (i >= 0) users[i] = entry
    else users.push(entry)
    users.sort((a, b) => a.name.localeCompare(b.name))
    base = `user:${trimmed}`
    fill()
  }
  $('col-delete').onclick = () => {
    if (!base.startsWith('user:')) return
    users = users.filter((s) => `user:${s.name}` !== base)
    // The colours stay as they are; they just no longer belong to a scheme.
    base = ''
    fill()
  }
  $('col-cancel').onclick = () => dialog.close()

  $('colors-title').textContent = req.title
  $('col-global-row').hidden = !req.host
  global.checked = !!req.host && !req.host.own
  $('col-global-text').textContent = req.inheritLabel ?? 'Use the global colours'
  note.textContent = ''
  fill()

  return new Promise((resolve) => {
    let result: ColorsResult | null = null
    form.onsubmit = () => {
      if (!(req.host && global.checked)) read()
      result = { colors: req.host && global.checked ? undefined : work, schemes: users }
    }
    show(dialog, () => resolve(result))
  })
}

// ---------------------------------------------------------------- fonts

/** What the dialog offers when the installed fonts cannot be listed. */
const FALLBACK_FONTS = ['Cascadia Mono', 'Cascadia Code', 'Consolas', 'Lucida Console', 'Courier New']

/** Symbol fonts have equal-width glyphs too, but are no use for a terminal. */
const SYMBOL_FONTS = /^(marlett|webdings|wingdings|symbol)/i

interface LocalFont {
  family: string
}

/** True when a family draws "iiiiiiii" as wide as "WWWWWWWW": a monospace font. A font that is not installed falls back to a serif one, which is not. */
function monospaceTest(): (family: string) => boolean {
  const ctx = document.createElement('canvas').getContext('2d')!
  return (family) => {
    ctx.font = `32px '${family}', serif`
    const w = (text: string): number => ctx.measureText(text).width
    return Math.abs(w('iiiiiiii') - w('WWWWWWWW')) < 0.5 && Math.abs(w('i') - w('m')) < 0.1
  }
}

export interface InstalledFonts {
  names: string[]
  /** False when the list is the fixed fallback (the API is missing, was refused or found no monospace font). */
  fromSystem: boolean
}

let installed: Promise<InstalledFonts> | undefined

/**
 * The monospace fonts installed on this PC (Chromium's Local Font Access; the main process allows it for our own pages only).
 * Asked for from a click, which the API needs, and kept for the rest of the run. A failure is not kept: the next opening tries again.
 */
export function installedFonts(): Promise<InstalledFonts> {
  installed ??= (async (): Promise<InstalledFonts> => {
    try {
      const query = (window as unknown as { queryLocalFonts?: () => Promise<LocalFont[]> }).queryLocalFonts
      if (!query) throw new Error('Local Font Access is not available')
      const isMono = monospaceTest()
      const names = [...new Set((await query.call(window)).map((f) => f.family))]
        .filter((n) => tidyFamily(n) && !SYMBOL_FONTS.test(n) && isMono(n))
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
      if (names.length) return { names, fromSystem: true }
    } catch {
      // Falls through to the fixed list.
    }
    return { names: FALLBACK_FONTS, fromSystem: false }
  })()
  void installed.then((r) => {
    if (!r.fromSystem) installed = undefined
  })
  return installed
}

export interface FontRequest {
  title: string
  current: TermFont
  /** In a host's editor: the global font, and whether the host has a font of its own. */
  host?: { global: TermFont; own: boolean }
  /** "Show bold font as brighter colour" is a colour setting shown in both dialogs; `editable` is false when the host has no colours of its own to put it in. */
  boldBright: { value: boolean; editable: boolean }
  /** The colours the preview is drawn in. */
  colors: TermColors
}

export interface FontResult {
  /** The font to use; undefined when the host is to use the global one. */
  font: TermFont | undefined
  boldBright: boolean
}

const whole = (input: HTMLInputElement, min: number, max: number, fallback: number): number => {
  const n = Math.round(Number(input.value))
  return input.value !== '' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

let fontWired = false

export function editFont(req: FontRequest): Promise<FontResult | null> {
  // First, before anything is awaited: the font list needs the click that opened the dialog.
  const fonts = installedFonts()
  const dialog = $<HTMLDialogElement>('font-dialog')
  const form = $<HTMLFormElement>('font-form')
  const fields = $<HTMLFieldSetElement>('fnt-fields')
  const global = $<HTMLInputElement>('fnt-global')
  const family = $<HTMLSelectElement>('fnt-family')
  const field = (id: string): HTMLInputElement => $<HTMLInputElement>(id)

  let work: TermFont = { ...req.current }
  let list: string[] = []
  const globalFont = req.host?.global
  const useGlobal = (): boolean => !!req.host && global.checked
  const shown = (): TermFont => (useGlobal() ? globalFont! : work)

  const fillFamilies = (current: string): void => {
    const names = list.includes(current) ? list : [current, ...list]
    family.replaceChildren(
      ...names.map((n) => {
        const o = new Option(n, n)
        o.style.fontFamily = fontStack(n)
        return o
      })
    )
    family.value = current
  }

  const drawPreview = (f: TermFont): void => {
    const box = $('fnt-preview')
    Object.assign(box.style, {
      background: req.colors.background,
      color: req.colors.foreground,
      fontFamily: fontStack(f.family),
      fontSize: `${f.size}px`,
      fontWeight: f.bold ? 'bold' : 'normal',
      fontVariantLigatures: f.ligatures ? 'normal' : 'none'
    })
    box.textContent = 'The quick brown fox 0123456789\n-> => != <= >= == === www\nÀéîõü ñ ß € £ ¥ ©'
    $('fnt-note').textContent =
      (f.charset === 'utf-8' ? '' : 'Characters the character set cannot hold are sent to the server as ?. ') +
      (f.fixed ? `The terminal keeps ${f.cols} × ${f.rows} and scrolls inside its pane when that does not fit.` : '')
  }

  const fill = (): void => {
    const f = shown()
    fillFamilies(f.family)
    field('fnt-size').value = String(f.size)
    field('fnt-bold').checked = f.bold
    field('fnt-ligatures').checked = f.ligatures
    $<HTMLSelectElement>('fnt-charset').value = f.charset
    field('fnt-fixed').checked = f.fixed
    field('fnt-cols').value = String(f.cols)
    field('fnt-rows').value = String(f.rows)
    field('fnt-cols').disabled = !f.fixed
    field('fnt-rows').disabled = !f.fixed
    fields.disabled = useGlobal()
    field('fnt-bold-bright').disabled = !req.boldBright.editable
    drawPreview(f)
  }

  const read = (): void => {
    const fixed = field('fnt-fixed').checked
    work = {
      family: tidyFamily(family.value) ?? work.family,
      size: whole(field('fnt-size'), FONT_MIN, FONT_MAX, work.size),
      bold: field('fnt-bold').checked,
      ligatures: field('fnt-ligatures').checked,
      charset: (CHARSETS.find((c) => c.id === $<HTMLSelectElement>('fnt-charset').value)?.id ?? 'utf-8') as Charset,
      fixed,
      cols: whole(field('fnt-cols'), COLS_MIN, COLS_MAX, work.cols),
      rows: whole(field('fnt-rows'), ROWS_MIN, ROWS_MAX, work.rows)
    }
  }

  if (!fontWired) {
    fontWired = true
    $<HTMLSelectElement>('fnt-charset').replaceChildren(...CHARSETS.map((c) => new Option(c.label, c.id)))
  }

  form.oninput = (ev) => {
    if (ev.target === global) return fill()
    if (ev.target === field('fnt-bold-bright')) return
    read()
    field('fnt-cols').disabled = !work.fixed
    field('fnt-rows').disabled = !work.fixed
    drawPreview(work)
  }
  $('fnt-cancel').onclick = () => dialog.close()

  $('font-title').textContent = req.title
  $('fnt-global-row').hidden = !req.host
  global.checked = !!req.host && !req.host.own
  field('fnt-bold-bright').checked = req.boldBright.value
  $('fnt-source').textContent = 'Looking for the fonts installed on this PC…'
  list = FALLBACK_FONTS
  fill()
  void fonts.then((r) => {
    list = r.names
    // Rebuilt around what is chosen now, which the user may already have changed.
    fillFamilies(useGlobal() ? globalFont!.family : (tidyFamily(family.value) ?? work.family))
    dialog.dataset['fonts'] = r.fromSystem ? 'installed' : 'fallback'
    $('fnt-source').textContent = r.fromSystem ? `${r.names.length} monospace fonts are installed on this PC.` : 'The installed fonts could not be listed, so this is a short list of common ones.'
  })

  return new Promise((resolve) => {
    let result: FontResult | null = null
    form.onsubmit = () => {
      if (!useGlobal()) read()
      result = { font: useGlobal() ? undefined : work, boldBright: field('fnt-bold-bright').checked }
    }
    show(dialog, () => resolve(result))
  })
}
