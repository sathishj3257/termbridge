import type { ISearchOptions, SearchAddon } from '@xterm/addon-search'
import type { Terminal } from '@xterm/xterm'

type Decorations = NonNullable<ISearchOptions['decorations']>

/**
 * The find box floating at the top-right of a terminal pane. It lives inside the pane, so each
 * tab has its own (with its own text and options) and split view can search several at once.
 */
export class FindBar {
  readonly el: HTMLElement
  private readonly input: HTMLInputElement
  private readonly counter: HTMLElement
  private readonly caseButton: HTMLButtonElement
  private readonly regexButton: HTMLButtonElement
  private matchCase = false
  private regex = false
  private lastSearch = -Infinity
  /** The selection the last search left behind, to tell it from text the user selected since. */
  private lastFound = ''

  constructor(
    private readonly term: Terminal,
    private readonly search: SearchAddon,
    /** Highlight colours, asked for at search time so they follow the terminal theme. */
    private readonly colors: () => Decorations
  ) {
    this.el = document.createElement('div')
    this.el.className = 'find-bar'
    this.el.hidden = true
    this.el.setAttribute('role', 'search')

    this.input = document.createElement('input')
    this.input.type = 'text'
    this.input.placeholder = 'Find'
    this.input.spellcheck = false
    this.input.autocomplete = 'off'
    this.input.setAttribute('aria-label', 'Find in terminal')

    this.counter = document.createElement('span')
    this.counter.className = 'find-count'
    this.counter.setAttribute('aria-live', 'polite')

    const button = (text: string, title: string, action: () => void): HTMLButtonElement => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = text
      b.title = title
      b.setAttribute('aria-label', title)
      // Keep the focus in the input while the buttons are used.
      b.addEventListener('mousedown', (ev) => ev.preventDefault())
      b.addEventListener('click', action)
      return b
    }
    const toggle = (text: string, title: string, flip: () => boolean): HTMLButtonElement => {
      const b = button(text, title, () => {
        const on = flip()
        b.classList.toggle('on', on)
        b.setAttribute('aria-pressed', String(on))
        this.run('incremental')
      })
      b.classList.add('toggle')
      b.setAttribute('aria-pressed', 'false')
      return b
    }
    this.caseButton = toggle('Aa', 'Match case', () => (this.matchCase = !this.matchCase))
    this.regexButton = toggle('.*', 'Regular expression', () => (this.regex = !this.regex))
    this.el.append(
      this.input,
      this.counter,
      button('↑', 'Previous match (Shift+Enter)', () => this.run('prev')),
      button('↓', 'Next match (Enter)', () => this.run('next')),
      this.caseButton,
      this.regexButton,
      button('✕', 'Close (Esc)', () => this.close())
    )

    this.input.addEventListener('input', () => this.run('incremental'))
    this.input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        this.run(ev.shiftKey ? 'prev' : 'next')
      } else if (ev.key === 'Escape') {
        ev.preventDefault()
        this.close()
      }
    })

    this.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      if (!this.input.value) return
      this.counter.textContent =
        resultCount === 0 ? 'No matches' : resultIndex >= 0 ? `${resultIndex + 1} of ${resultCount}` : `${resultCount} matches`
    })
  }

  get visible(): boolean {
    return !this.el.hidden
  }

  /** True just after a search moved the terminal's selection, which must not count as the user copying. */
  searchedRecently(): boolean {
    return performance.now() - this.lastSearch < 400
  }

  /** Shows the bar, focuses its input and searches for what is in it. */
  open(): void {
    const selected = this.term.hasSelection() ? this.term.getSelection() : ''
    // Text the user selected becomes the search; the match a search selected does not replace it.
    if (selected && selected !== this.lastFound && !/[\r\n]/.test(selected) && selected.length <= 200) this.input.value = selected
    this.el.hidden = false
    this.input.focus()
    this.input.select()
    if (this.input.value) this.run('incremental')
  }

  close(): void {
    this.el.hidden = true
    this.clear()
    this.term.focus()
  }

  private clear(): void {
    this.search.clearDecorations()
    this.search.clearActiveDecoration()
    this.counter.textContent = ''
  }

  private run(how: 'incremental' | 'next' | 'prev'): void {
    if (!this.input.value) {
      this.clear()
      this.term.clearSelection()
      this.lastFound = ''
      return
    }
    const options: ISearchOptions = {
      regex: this.regex,
      caseSensitive: this.matchCase,
      incremental: how === 'incremental',
      decorations: this.colors()
    }
    this.lastSearch = performance.now()
    let found = false
    try {
      found = how === 'prev' ? this.search.findPrevious(this.input.value, options) : this.search.findNext(this.input.value, options)
    } catch {
      // An unfinished regular expression such as "(" is not an error worth showing.
    }
    this.lastFound = this.term.hasSelection() ? this.term.getSelection() : ''
    if (!found) {
      this.search.clearDecorations()
      this.counter.textContent = 'No matches'
    }
  }
}
