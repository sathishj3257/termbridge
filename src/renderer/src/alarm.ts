// The timer alarm pop-up: a small always-on-top window, opened by the main process while a timer rings (src/main/windows.ts).
// It lists the timers ringing now with the same buttons as the timers panel, and reports the height it needs so the window fits.
// Everything is text (textContent): descriptions are the user's own text but are never put into markup.
import type { PomodoroPhase, TimerInfo, TimersSnapshot } from '../../shared/types'

const api = window.api
const list = document.getElementById('list') as HTMLElement
const box = document.getElementById('box') as HTMLElement

const nextPhase = (t: TimerInfo): PomodoroPhase => ((t.phase ?? 'work') !== 'work' ? 'work' : (t.round ?? 1) % 4 === 0 ? 'long' : 'break')

/** The one-line detail of a ringing timer. */
function detail(t: TimerInfo): string {
  if (t.kind === 'pomodoro') {
    const next = nextPhase(t)
    if (next === 'work') return 'Break over, time to work'
    return `Pomodoro: round ${t.round ?? 1} done, time for a ${next === 'long' ? 'long break' : 'break'}`
  }
  if (t.missed) return 'Missed while TermBridge was closed'
  return t.clock ? `Countdown to ${t.clock} finished` : 'Countdown finished'
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.textContent = label
  b.addEventListener('click', onClick)
  return b
}

const act = (id: string, action: 'dismiss' | 'snooze' | 'next'): void => void api.timersAct(id, action)

function row(t: TimerInfo): HTMLLIElement {
  const li = document.createElement('li')
  li.className = 'row'
  li.dataset['id'] = t.id
  const what = document.createElement('div')
  what.className = 'what'
  what.textContent = t.description || (t.kind === 'pomodoro' ? 'Pomodoro' : 'Countdown')
  const more = document.createElement('div')
  more.className = 'detail'
  more.textContent = detail(t)
  const buttons = document.createElement('div')
  buttons.className = 'buttons'
  if (t.kind === 'pomodoro') {
    const next = nextPhase(t)
    buttons.append(button(next === 'work' ? 'Start work' : next === 'long' ? 'Start long break' : 'Start break', () => act(t.id, 'next')), button('Stop', () => act(t.id, 'dismiss')))
  } else {
    buttons.append(button('Dismiss', () => act(t.id, 'dismiss')), button('Snooze 5 min', () => act(t.id, 'snooze')))
  }
  li.append(what, more, buttons)
  return li
}

function apply(s: TimersSnapshot): void {
  const ringing = s.timers.filter((t) => t.state === 'ringing').sort((a, b) => (a.ringingSince ?? 0) - (b.ringingSince ?? 0))
  list.replaceChildren(...ringing.map(row))
  // The window fits the content (up to about five rows, then the list scrolls). The first report makes the window appear.
  api.alarmResize(Math.ceil(box.getBoundingClientRect().height))
}

document.getElementById('open')!.addEventListener('click', () => api.timersOpenPanel())
// Esc and the like do nothing: the window goes away through its buttons only.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') e.preventDefault()
})
api.onTimers(apply)
void api.timersList().then(apply)
