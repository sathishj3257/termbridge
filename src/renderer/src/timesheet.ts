// The timesheet part of the timers panel: "Add entry" for work done without a timer, the week summary, and the folder button.
// The main process writes the files (src/main/index.ts, src/shared/timesheet.ts); this file only collects input and shows results.
import type { Api } from '../../shared/types'

const two = (n: number): string => String(n).padStart(2, '0')

/** Today as YYYY-MM-DD, local. */
function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
}

/** The summary shown first: this week, but on a Monday morning it is last week that is being added up. */
function defaultWeek(): 'this' | 'last' {
  const d = new Date()
  return d.getDay() === 1 && d.getHours() < 12 ? 'last' : 'this'
}

export function initTimesheet(api: Api, opts: { main: boolean }): void {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
  const dialog = $<HTMLDialogElement>('timers-dialog')
  const entry = $<HTMLDetailsElement>('ts-entry')
  const msg = $('ts-entry-msg')
  const weekSelect = $<HTMLSelectElement>('ts-week')
  const result = $('ts-result')
  const text = $('ts-text')
  const saved = $('ts-saved')
  const error = $('ts-error')
  const field = (id: string): HTMLInputElement => $<HTMLInputElement>(id)

  const setMessage = (message: string, bad: boolean): void => {
    msg.textContent = message
    msg.classList.toggle('tm-error', bad)
  }

  // ---------------------------------------------------------------- Add entry

  const resetDate = (): void => {
    field('ts-date').value = today()
  }
  resetDate()
  // The panel opens with today's date again each time (the app may have run over midnight).
  dialog.addEventListener('close', resetDate)
  weekSelect.value = defaultWeek()

  async function addEntry(): Promise<void> {
    const r = await api.timesheetAddEntry({
      date: field('ts-date').value,
      start: field('ts-start').value,
      end: field('ts-end').value,
      length: field('ts-length').value,
      description: field('ts-desc').value
    })
    setMessage(r.message, !r.ok)
    if (!r.ok) {
      // Put the cursor where the problem is.
      const m = r.message
      field(/^Describe/.test(m) ? 'ts-desc' : /^The date/.test(m) ? 'ts-date' : /^The start/.test(m) ? 'ts-start' : /^(Length|The length)/.test(m) ? 'ts-length' : 'ts-end').focus()
      return
    }
    for (const id of ['ts-start', 'ts-end', 'ts-length', 'ts-desc']) field(id).value = ''
    field('ts-start').focus()
  }
  $('ts-add').addEventListener('click', () => void addEntry())
  entry.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && ev.target instanceof HTMLInputElement) {
      ev.preventDefault()
      void addEntry()
    }
  })

  // ---------------------------------------------------------------- Week summary

  async function showSummary(): Promise<void> {
    error.textContent = ''
    const r = await api.timesheetSummary(weekSelect.value === 'last' ? 'last' : 'this')
    if (!r.ok) {
      error.textContent = r.message
      result.hidden = true
      return
    }
    text.textContent = r.text
    saved.textContent = `Saved as ${r.fileName} and copied to the clipboard.`
    result.hidden = false
  }
  $('ts-summary').addEventListener('click', () => void showSummary())
  weekSelect.addEventListener('change', () => {
    // A summary of the other week would be a different text: show it right away if one is showing.
    if (!result.hidden) void showSummary()
  })
  $('ts-copy').addEventListener('click', () => {
    api.clipboardWrite(text.textContent ?? '')
    saved.textContent = 'Copied to the clipboard.'
  })
  $('ts-open').addEventListener('click', () => void api.timesheetOpenFolder())
  $('ts-folder').addEventListener('click', () => void api.timesheetOpenFolder())

  // The reminder was clicked (main window only): the panel opens with this week's summary.
  if (opts.main) {
    api.onTimesheetSummary(() => {
      weekSelect.value = 'this'
      if (!dialog.open) $('timers').click()
      void showSummary()
    })
  }
}
