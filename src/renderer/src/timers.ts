// The timers panel, the chip in the tab bar and the alarm beep. The main process owns the timers
// (src/main/timers.ts) and sends the full list on every change; this file only displays it and
// sends actions back. Times shown here are computed from the list and the main process's clock,
// so a window that was hidden for a while is right again as soon as it draws.
import { formatHms } from '../../shared/timer-parse'
import type { Api, PomodoroPhase, TimerAction, TimerArg, TimerInfo, TimersSnapshot } from '../../shared/types'

const KIND_LABEL = { stopwatch: 'Stopwatch', countdown: 'Countdown', pomodoro: 'Pomodoro' } as const
const PHASE_LABEL: Record<PomodoroPhase, string> = { work: 'Work', break: 'Break', long: 'Long break' }
const STATE_LABEL = { idle: 'Ready', running: 'Running', paused: 'Paused', ringing: 'Ringing', snoozed: 'Snoozed', done: 'Done' } as const
/** The beep pattern repeats this often, for at most this long. */
const BEEP_EVERY_MS = 2000
const BEEP_FOR_MS = 60000

const ticking = (t: TimerInfo): boolean => t.state === 'running' || t.state === 'snoozed'
const nextPhase = (t: TimerInfo): PomodoroPhase => ((t.phase ?? 'work') !== 'work' ? 'work' : (t.round ?? 1) % 4 === 0 ? 'long' : 'break')

/** Time counted so far (the same sum the main process makes). */
function elapsed(t: TimerInfo, now: number): number {
  return t.accumulatedMs + (ticking(t) && t.runningSince !== undefined ? Math.max(0, now - t.runningSince) : 0)
}

/** Time left; undefined for a stopwatch. */
function remaining(t: TimerInfo, now: number): number | undefined {
  if (t.kind === 'countdown' && t.endAt !== undefined) return t.state === 'ringing' ? 0 : t.state === 'running' || t.state === 'snoozed' ? t.endAt - now : undefined
  const limit = t.kind === 'countdown' ? t.limitMs : t.kind === 'pomodoro' ? (t.phase === 'long' ? t.longMs : t.phase === 'break' ? t.breakMs : t.workMs) : undefined
  return limit === undefined ? undefined : Math.max(0, limit - elapsed(t, now))
}

/** The text of a length of time as the length fields take it: "25m" or "90s". */
function lengthText(ms: number | undefined): string {
  if (!ms) return ''
  return ms % 60000 === 0 ? `${ms / 60000}m` : `${Math.round(ms / 1000)}s`
}

function startedText(t: TimerInfo): string {
  if (!t.startedAt) return 'not started'
  const d = new Date(t.startedAt)
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date().toDateString() ? `started ${time}` : `started ${d.toLocaleDateString()} ${time}`
}

const nameOf = (t: TimerInfo): string => t.description || `(${KIND_LABEL[t.kind].toLowerCase()} without description)`

export function initTimers(api: Api, opts: { main: boolean; onClose: () => void }): void {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
  const dialog = $<HTMLDialogElement>('timers-dialog')
  const list = $('tm-list')
  const empty = $('tm-empty')
  const errorBox = $('tm-error')
  const chip = $<HTMLButtonElement>('timer-chip')
  let timers: TimerInfo[] = []
  let skew = 0
  let dirty = false
  /** Pomodoros whose length editor is open. */
  const editing = new Set<string>()
  /** Rows that asked for a description (stopwatch or Pomodoro started without one), until the next edit. */
  const needsDescription = new Set<string>()
  const ASK = 'What are you working on? Type a description first.'
  const now = (): number => Date.now() + skew

  // ---------------------------------------------------------------- chip

  const chipIcon = document.createElement('span')
  chipIcon.className = 'tc-icon'
  chipIcon.textContent = '⏱'
  const chipDesc = document.createElement('span')
  chipDesc.className = 'tc-desc'
  const chipTime = document.createElement('span')
  chipTime.className = 'tc-time'
  const chipMore = document.createElement('span')
  chipMore.className = 'tc-more'
  chip.append(chipIcon, ' ', chipDesc, ' ', chipTime, chipMore)

  /** The timer the chip shows: a ringing one, else the countdown or Pomodoro ending soonest, else the stopwatch started last. */
  function chipTimer(at: number): TimerInfo | undefined {
    const ringing = timers.filter((t) => t.state === 'ringing').sort((a, b) => (a.ringingSince ?? 0) - (b.ringingSince ?? 0))
    if (ringing[0]) return ringing[0]
    const ending = timers
      .filter((t) => t.kind !== 'stopwatch' && ticking(t))
      .sort((a, b) => (remaining(a, at) ?? Infinity) - (remaining(b, at) ?? Infinity))
    if (ending[0]) return ending[0]
    return timers.filter((t) => t.kind === 'stopwatch' && t.state === 'running').sort((a, b) => (b.runningSince ?? 0) - (a.runningSince ?? 0))[0]
  }

  const timeText = (t: TimerInfo, at: number): string => {
    if (t.kind === 'stopwatch') return formatHms(elapsed(t, at))
    return formatHms(remaining(t, at) ?? 0, 'ceil')
  }

  function renderChip(): void {
    const at = now()
    const active = timers.filter((t) => ticking(t) || t.state === 'ringing')
    const t = chipTimer(at)
    chip.hidden = !t
    if (!t) return
    chip.classList.toggle('ringing', t.state === 'ringing')
    chipDesc.textContent = nameOf(t)
    chipTime.textContent = timeText(t, at)
    chipMore.textContent = active.length > 1 ? ` +${active.length - 1}` : ''
    chip.title = `${nameOf(t)} (${KIND_LABEL[t.kind].toLowerCase()}, ${STATE_LABEL[t.state].toLowerCase()})${active.length > 1 ? `; ${active.length - 1} more running` : ''}`
  }

  // ---------------------------------------------------------------- panel

  const showError = (message: string): void => {
    errorBox.textContent = message
  }

  function act(id: string, action: TimerAction, arg?: TimerArg): void {
    void api.timersAct(id, action, arg).then((r) => showError(r.ok ? '' : r.message))
  }

  /** Starts or resumes a stopwatch or Pomodoro, but only with a description: otherwise its field is focused and says why. */
  function startOrAsk(t: TimerInfo): void {
    const row = [...list.children].find((li) => (li as HTMLElement).dataset['id'] === t.id)
    const field = row?.querySelector<HTMLInputElement>('.tm-desc')
    if (field && field.value.trim() === '') {
      needsDescription.add(t.id)
      showError('')
      const hint = row?.querySelector<HTMLElement>('.tm-hint')
      if (hint) {
        hint.textContent = ASK
        hint.hidden = false
      }
      field.focus()
      return
    }
    act(t.id, 'start')
  }

  function button(label: string, onClick: () => void, title?: string): HTMLButtonElement {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    if (title) b.title = title
    b.addEventListener('click', onClick)
    return b
  }

  function infoText(t: TimerInfo): string {
    if (t.kind === 'stopwatch') return `Stopwatch, ${startedText(t)}`
    if (t.kind === 'countdown') {
      const what = t.clock ? `until ${t.clock}${t.missed ? ', ended while TermBridge was closed' : ''}` : lengthText(t.durationMs)
      return `Countdown, ${what}`
    }
    return `Pomodoro, ${PHASE_LABEL[t.phase ?? 'work']}, round ${t.round ?? 1}, ${lengthText(t.workMs)} / ${lengthText(t.breakMs)} / ${lengthText(t.longMs)}`
  }

  /** The buttons of a row, by kind and state. */
  function buttonsOf(t: TimerInfo): HTMLElement[] {
    const id = t.id
    const out: HTMLElement[] = []
    const del = button('Delete', () => act(id, 'delete'), 'Delete this timer')
    if (t.kind === 'stopwatch') {
      if (t.state === 'running') out.push(button('Pause', () => act(id, 'pause')))
      else out.push(button(t.state === 'paused' ? 'Resume' : 'Start', () => startOrAsk(t)))
      if (t.accumulatedMs > 0 || t.state === 'running') out.push(button('Reset', () => act(id, 'reset'), 'Set the time back to zero'))
    } else if (t.kind === 'countdown') {
      if (t.state === 'ringing') {
        out.push(button('Dismiss', () => act(id, 'dismiss')), button('Snooze 5 min', () => act(id, 'snooze')))
      } else if (t.state === 'running') {
        if (t.endAt === undefined) out.push(button('Pause', () => act(id, 'pause')))
        out.push(button('Cancel', () => act(id, 'dismiss'), 'Stop this countdown'))
      } else if (t.state === 'snoozed') {
        out.push(button('Dismiss', () => act(id, 'dismiss')))
      } else {
        out.push(button(t.state === 'paused' ? 'Resume' : 'Start', () => act(id, 'start')))
        if (t.state === 'paused') out.push(button('Cancel', () => act(id, 'dismiss')))
      }
    } else if (t.state === 'ringing') {
      const next = nextPhase(t)
      out.push(button(next === 'work' ? 'Start work' : next === 'long' ? 'Start long break' : 'Start break', () => act(id, 'next')), button('Stop', () => act(id, 'dismiss'), 'End this Pomodoro'))
    } else {
      if (t.state === 'running') out.push(button('Pause', () => act(id, 'pause')))
      else out.push(button(t.state === 'paused' ? 'Resume' : 'Start', () => startOrAsk(t)))
      if (t.state === 'running' || t.state === 'paused') out.push(button('Skip', () => act(id, 'next'), 'Skip to the next phase'), button('Stop', () => act(id, 'dismiss'), 'End this Pomodoro'))
    }
    if (t.kind === 'pomodoro') {
      out.push(
        button('Lengths', () => {
          if (!editing.delete(id)) editing.add(id)
          renderList(true)
        }, 'Change the length of work, break and long break')
      )
    }
    out.push(del)
    return out
  }

  function buildRow(t: TimerInfo): HTMLLIElement {
    const li = document.createElement('li')
    li.className = `tm-row ${t.kind} ${t.state}`
    li.dataset['id'] = t.id
    li.dataset['kind'] = t.kind
    li.dataset['state'] = t.state

    const desc = document.createElement('input')
    desc.className = 'tm-desc'
    desc.value = t.description
    desc.maxLength = 200
    desc.placeholder = 'Description'
    desc.setAttribute('aria-label', 'Description')
    desc.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') desc.blur()
    })
    desc.addEventListener('change', () => act(t.id, 'rename', { description: desc.value }))
    const hint = document.createElement('span')
    hint.className = 'tm-hint'
    hint.setAttribute('role', 'alert')
    hint.hidden = !needsDescription.has(t.id)
    hint.textContent = hint.hidden ? '' : ASK
    desc.addEventListener('input', () => {
      needsDescription.delete(t.id)
      hint.hidden = true
    })

    const time = document.createElement('span')
    time.className = 'tm-time'
    time.textContent = timeText(t, now())
    const state = document.createElement('span')
    state.className = 'tm-state'
    state.textContent = t.kind === 'pomodoro' && t.state !== 'idle' ? `${PHASE_LABEL[t.phase ?? 'work']}, ${STATE_LABEL[t.state].toLowerCase()}` : STATE_LABEL[t.state]
    const info = document.createElement('span')
    info.className = 'tm-info'
    info.textContent = infoText(t)
    const buttons = document.createElement('div')
    buttons.className = 'tm-buttons'
    buttons.append(...buttonsOf(t))
    li.append(desc, time, state, hint, info, buttons)

    if (t.kind === 'pomodoro' && editing.has(t.id)) {
      const box = document.createElement('div')
      box.className = 'tm-lengths'
      const fields = (['work', 'break', 'long'] as const).map((key) => {
        const label = document.createElement('label')
        label.textContent = key === 'long' ? 'Long break ' : key === 'work' ? 'Work ' : 'Break '
        const input = document.createElement('input')
        input.dataset['len'] = key
        input.value = lengthText(key === 'work' ? t.workMs : key === 'break' ? t.breakMs : t.longMs)
        label.append(input)
        return input
      })
      const save = button('Save lengths', () => {
        const arg: TimerArg = {}
        for (const f of fields) arg[f.dataset['len'] as 'work' | 'break' | 'long'] = f.value
        void api.timersAct(t.id, 'lengths', arg).then((r) => {
          showError(r.ok ? '' : r.message)
          if (r.ok) {
            editing.delete(t.id)
            renderList(true)
          }
        })
      })
      box.append(...fields.map((f) => f.parentElement as HTMLElement), save)
      li.append(box)
    }
    return li
  }

  function renderList(force = false): void {
    const a = document.activeElement
    if (!force && a instanceof HTMLInputElement && list.contains(a)) {
      // Someone is typing in a row: the list is redrawn when they leave it.
      dirty = true
      return
    }
    dirty = false
    list.replaceChildren(...timers.map(buildRow))
    empty.hidden = timers.length > 0
  }

  /** Once a second: the times of the rows, without redrawing them. */
  function tickRows(): void {
    const at = now()
    for (const li of list.children) {
      const t = timers.find((x) => x.id === (li as HTMLElement).dataset['id'])
      const el = li.querySelector('.tm-time')
      if (t && el) el.textContent = timeText(t, at)
    }
  }

  list.addEventListener('focusout', () => {
    if (dirty) setTimeout(() => dialog.open && renderList(), 0)
  })

  function openTimers(): void {
    if (dialog.open) return
    showError('')
    renderList(true)
    dialog.showModal()
  }

  dialog.addEventListener('close', opts.onClose)
  $('tm-close').addEventListener('click', () => dialog.close())
  $('timers').addEventListener('click', openTimers)
  chip.addEventListener('click', openTimers)
  api.onTimersOpen(openTimers)

  const input = (id: string): HTMLInputElement => $<HTMLInputElement>(id)
  async function add(kind: 'stopwatch' | 'countdown' | 'pomodoro'): Promise<void> {
    // Work is logged by description: a stopwatch or Pomodoro is not created without one.
    if (kind !== 'countdown' && input('tm-desc').value.trim() === '') {
      showError(ASK)
      input('tm-desc').focus()
      return
    }
    const r = await api.timersAdd({
      kind,
      description: input('tm-desc').value,
      countdown: input('tm-count').value,
      work: input('tm-work').value,
      break: input('tm-break').value,
      long: input('tm-long').value
    })
    showError(r.ok ? '' : r.message)
    if (r.ok) input('tm-desc').value = ''
  }
  $('tm-new-stopwatch').addEventListener('click', () => void add('stopwatch'))
  $('tm-new-countdown').addEventListener('click', () => void add('countdown'))
  $('tm-new-pomodoro').addEventListener('click', () => void add('pomodoro'))

  // ---------------------------------------------------------------- alarm beep (main window only)

  let beepTimer: ReturnType<typeof setInterval> | undefined
  let beepStopTimer: ReturnType<typeof setTimeout> | undefined
  let audio: AudioContext | undefined

  /** One short pattern: three quick beeps. In test mode (mute) nothing is played, only counted in the page's data attributes. */
  function beepOnce(mute: boolean): void {
    const count = Number(document.body.dataset['timerBeeps'] ?? 0) + 1
    document.body.dataset['timerBeeps'] = String(count)
    if (mute) return
    try {
      audio ??= new AudioContext()
      void audio.resume()
      const start = audio.currentTime
      for (let i = 0; i < 3; i++) {
        const osc = audio.createOscillator()
        const gain = audio.createGain()
        osc.type = 'sine'
        osc.frequency.value = 880
        gain.gain.setValueAtTime(0.0001, start + i * 0.22)
        gain.gain.exponentialRampToValueAtTime(0.25, start + i * 0.22 + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + i * 0.22 + 0.15)
        osc.connect(gain).connect(audio.destination)
        osc.start(start + i * 0.22)
        osc.stop(start + i * 0.22 + 0.17)
      }
    } catch {
      // No sound device: the flashing and the notification still tell.
    }
  }

  function stopBeep(): void {
    clearInterval(beepTimer)
    clearTimeout(beepStopTimer)
    beepTimer = beepStopTimer = undefined
    document.body.dataset['timerBeeping'] = 'false'
  }

  function startBeep(mute: boolean): void {
    stopBeep()
    document.body.dataset['timerBeeping'] = 'true'
    beepOnce(mute)
    beepTimer = setInterval(() => beepOnce(mute), BEEP_EVERY_MS)
    beepStopTimer = setTimeout(stopBeep, BEEP_FOR_MS)
  }

  if (opts.main) {
    document.body.dataset['timerBeeps'] = '0'
    document.body.dataset['timerBeeping'] = 'false'
    api.onTimerRing((ring) => (ring.on ? startBeep(ring.mute) : stopBeep()))
  }

  // ---------------------------------------------------------------- data

  function apply(s: TimersSnapshot): void {
    timers = s.timers
    skew = s.now - Date.now()
    renderChip()
    if (dialog.open) renderList()
  }
  api.onTimers(apply)
  void api.timersList().then(apply)
  // Once a second: the chip, and the panel's times while it is open. Only the main process decides when anything rings.
  setInterval(() => {
    renderChip()
    if (dialog.open) tickRows()
  }, 1000)
}
