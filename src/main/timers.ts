// Stopwatches, countdowns and Pomodoros. The main process owns them: it counts, decides when an
// alarm goes off (also while every window is minimised) and saves them. Windows only display.
//
// Free of Electron on purpose: everything it needs from outside comes in through `TimersHooks`,
// so scripts/quick-test.mts can run it with a fake clock. The only imports are types.
//
// Counting: a running timer has `accumulatedMs` (time counted so far) and `runningSince` (when it
// last started or resumed). Elapsed time is accumulatedMs + (now - runningSince). `runningSince`
// is never saved. What is saved is the total so far, and after a restart a running timer carries
// on from that total: the time TermBridge was closed is not counted (pause on close). Only a
// countdown to a clock time ("17:30") follows the wall clock, and rings on the next start if its
// time passed while the app was closed.
//
// Work log: while a stopwatch, or the work phase of a Pomodoro, is running, the timer has an open "segment":
// `segmentStart` (wall clock, epoch ms) and `lastSeen` (the last time it was saved). When the segment ends (pause, reset,
// delete, stop, skip, the work phase ringing, quitting) the `work` hook gets (start, end, description) and the segment is closed.
// Quitting writes the segment and clears `segmentStart`; after a restart a new segment starts. If `segmentStart` is still
// there at start-up the app crashed: segmentStart..lastSeen is written once and a new segment starts, so the closed gap is never logged.
import type { PomodoroPhase, Result, TimerAction, TimerInfo, TimerKind, TimersSnapshot } from '../shared/types'

// Same as TIMER_MAX and TIMER_MAX_DESC in shared/types.ts (not imported: a plain Node script runs this file).
const MAX_TIMERS = 100
const MAX_DESC = 200
/** Longest wait setTimeout accepts. */
const MAX_WAIT = 2 ** 31 - 1
/** Running timers are saved this often, so a crash loses at most this much. */
const CHECKPOINT_MS = 30000
const DEFAULT_SNOOZE_MS = 5 * 60 * 1000
const ROUNDS_BEFORE_LONG = 4
/** Same as MIN_SEGMENT_MS in shared/timesheet.ts (not imported: a plain Node script runs this file). */
const MIN_SEGMENT_MS = 60000
export const NEEDS_DESCRIPTION = 'What are you working on? Type a description first.'
export const DEFAULT_WORK_MS = 25 * 60 * 1000
export const DEFAULT_BREAK_MS = 5 * 60 * 1000
export const DEFAULT_LONG_MS = 15 * 60 * 1000

export interface TimersHooks {
  /** Epoch ms. */
  now(): number
  /** The next time the local clock shows `label` ("17:30") after `now`; undefined when the label is not a clock time. */
  nextClock(label: string, now: number): number | undefined
  load(): TimerInfo[]
  save(list: TimerInfo[]): void
  /** Something changed: every window gets the new list. */
  changed(snapshot: TimersSnapshot): void
  /** The Windows notification of an alarm. */
  notify(title: string, body: string): void
  /** Start (on) or stop the beep in the main window. */
  ring(on: boolean): void
  /** Flash the taskbar buttons (on) or stop it. */
  flash(on: boolean): void
  /** For the event log. Never pass a description. */
  log(message: string): void
  /**
   * A stretch of work ended: a stopwatch, or the work phase of a Pomodoro, ran from startMs to endMs (epoch ms).
   * The description goes to the timesheet file only, never to the event log.
   */
  work?(startMs: number, endMs: number, description: string): void
  /** Work shorter than this is not passed to `work` (default 60 s); tests make it 0. */
  minSegmentMs?: number
  /** How long "Snooze" waits (ms); tests make it short. */
  snoozeMs?: number
  /** Timer functions, replaceable in tests. */
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
}

const fail = (message: string): Result => ({ ok: false, message })
const OK: Result = { ok: true, message: '' }

/** A description as kept: no control characters, trimmed, limited. */
export function tidyDescription(text: unknown): string {
  return typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_DESC) : ''
}

/** What the next phase of a Pomodoro is: a long break after every 4th work round. */
export function nextPhase(phase: PomodoroPhase, round: number): PomodoroPhase {
  if (phase !== 'work') return 'work'
  return round % ROUNDS_BEFORE_LONG === 0 ? 'long' : 'break'
}

/** Input for a new timer, already parsed (the text the user typed is read in index.ts). */
export interface NewTimer {
  kind: TimerKind
  description: string
  /** Countdown by duration. */
  durationMs?: number
  /** Countdown to a clock time. */
  endAt?: number
  clock?: string
  workMs?: number
  breakMs?: number
  longMs?: number
}

/** Extra input of `act`, already parsed: a new description, or new Pomodoro lengths. */
export interface ActArg {
  description?: string
  workMs?: number
  breakMs?: number
  longMs?: number
}

export class Timers {
  private timers: TimerInfo[]
  private wake: unknown
  private checkpointTimer: unknown
  /** Timers whose alarm is ringing now. */
  private readonly ringing = new Set<string>()
  private disposed = false

  private readonly h: TimersHooks

  constructor(hooks: TimersHooks) {
    this.h = hooks
    const h = hooks
    const now = h.now()
    this.timers = h.load().map((t) => ({ ...t }))
    let working = false
    for (const t of this.timers) {
      // A segment still open in the saved list means the app did not quit cleanly (a quit closes it).
      const crashedStart = t.segmentStart
      const crashedEnd = t.lastSeen
      t.segmentStart = undefined
      t.lastSeen = undefined
      if (t.state !== 'running' && t.state !== 'snoozed') continue
      if (t.endAt !== undefined) {
        // Tied to the wall clock: if the time passed while closed, it rings once at start.
        if (t.endAt <= now) t.missed = true
      } else {
        t.runningSince = now
      }
      if (this.working(t)) {
        if (crashedStart !== undefined && crashedEnd !== undefined) this.writeWork(crashedStart, crashedEnd, t.description)
        this.openSegment(t, now)
        working = true
      }
    }
    // Saved at once, so the old segmentStart cannot be written a second time after another crash.
    if (working) h.save(this.persistable())
  }

  // ---------------------------------------------------------------- work segments

  /** A stopwatch, or a Pomodoro work phase, is counting. */
  private working(t: TimerInfo): boolean {
    return t.state === 'running' && (t.kind === 'stopwatch' || (t.kind === 'pomodoro' && (t.phase ?? 'work') === 'work'))
  }

  private openSegment(t: TimerInfo, now: number): void {
    t.segmentStart = now
    t.lastSeen = now
  }

  /** The open segment of `t` (if any) ends at `end`. */
  private closeSegment(t: TimerInfo, end: number): void {
    const start = t.segmentStart
    t.segmentStart = undefined
    t.lastSeen = undefined
    if (start !== undefined) this.writeWork(start, end, t.description)
  }

  private writeWork(start: number, end: number, description: string): void {
    if (!this.h.work || end <= start || end - start < (this.h.minSegmentMs ?? MIN_SEGMENT_MS)) return
    try {
      this.h.work(start, end, description)
    } catch {
      // The hook reports its own failures; the timers carry on.
    }
  }

  // ---------------------------------------------------------------- reading

  private ticking(t: TimerInfo): boolean {
    return t.state === 'running' || t.state === 'snoozed'
  }

  /** Time counted so far. */
  elapsed(t: TimerInfo, now: number): number {
    return t.accumulatedMs + (this.ticking(t) && t.runningSince !== undefined ? Math.max(0, now - t.runningSince) : 0)
  }

  /** The length of the current leg of a countdown or Pomodoro phase; undefined for a stopwatch or a clock countdown. */
  private limit(t: TimerInfo): number | undefined {
    if (t.kind === 'countdown') return t.endAt === undefined ? t.limitMs : undefined
    if (t.kind === 'pomodoro') return t.phase === 'long' ? t.longMs : t.phase === 'break' ? t.breakMs : t.workMs
    return undefined
  }

  /** Time left until the alarm; undefined when this timer has no end. */
  remaining(t: TimerInfo, now: number): number | undefined {
    if (t.kind === 'countdown' && t.endAt !== undefined) return t.endAt - now
    const limit = this.limit(t)
    return limit === undefined ? undefined : limit - this.elapsed(t, now)
  }

  isRinging(): boolean {
    return this.ringing.size > 0
  }

  snapshot(): TimersSnapshot {
    return { now: this.h.now(), timers: this.timers.map((t) => ({ ...t })) }
  }

  // ---------------------------------------------------------------- running

  /** Call once everything the hooks reach exists: arms the alarm and the saving, and rings what was ringing or missed. */
  start(): void {
    const now = this.h.now()
    for (const t of this.timers) {
      if (t.state === 'ringing') {
        // Still ringing when the app closed: ring again, without a second notification.
        this.ringing.add(t.id)
        t.ringingSince = now
      }
    }
    if (this.ringing.size) {
      this.h.ring(true)
      this.h.flash(true)
    }
    const set = this.h.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
    const tick = (): void => {
      if (this.disposed) return
      this.checkpoint()
      this.checkpointTimer = set(tick, CHECKPOINT_MS)
    }
    this.checkpointTimer = set(tick, CHECKPOINT_MS)
    this.tick()
  }

  /** Stops the timers' own scheduling (quitting, tests). Does not save. */
  dispose(): void {
    this.disposed = true
    this.clear(this.wake)
    this.clear(this.checkpointTimer)
    this.wake = undefined
  }

  private clear(handle: unknown): void {
    if (handle === undefined) return
    if (this.h.clearTimeout) this.h.clearTimeout(handle)
    else clearTimeout(handle as NodeJS.Timeout)
  }

  /** Rings what has run out, then schedules the next alarm. */
  private tick(): void {
    if (this.disposed) return
    const now = this.h.now()
    let rang = false
    for (const t of this.timers) {
      if (!this.ticking(t)) continue
      const left = this.remaining(t, now)
      if (left !== undefined && left <= 0) {
        this.ring(t, now)
        rang = true
      }
    }
    if (rang) this.publish()
    else this.arm()
  }

  /** setTimeout to the soonest end; set again after every change. */
  private arm(): void {
    this.clear(this.wake)
    this.wake = undefined
    if (this.disposed) return
    const now = this.h.now()
    let soonest = Infinity
    for (const t of this.timers) {
      if (!this.ticking(t)) continue
      const left = this.remaining(t, now)
      if (left !== undefined) soonest = Math.min(soonest, left)
    }
    if (soonest === Infinity) return
    const set = this.h.setTimeout ?? ((fn, ms) => setTimeout(fn, ms))
    this.wake = set(() => this.tick(), Math.min(MAX_WAIT, Math.max(0, Math.ceil(soonest))))
  }

  /** The alarm of one timer goes off. */
  private ring(t: TimerInfo, now: number): void {
    if (this.working(t)) {
      // The work phase ended when its length was reached, not when this ran (the PC may have slept).
      const limit = this.limit(t)
      const natural = limit !== undefined && t.runningSince !== undefined ? t.runningSince + Math.max(0, limit - t.accumulatedMs) : now
      this.closeSegment(t, Math.min(now, natural))
    }
    const missed = t.missed === true
    if (t.endAt === undefined) t.accumulatedMs = this.limit(t) ?? t.accumulatedMs
    t.state = 'ringing'
    t.runningSince = undefined
    t.ringingSince = now
    const what = t.description || (t.kind === 'pomodoro' ? 'Pomodoro' : 'Countdown')
    let title = 'Timer finished'
    if (t.kind === 'pomodoro') {
      const next = nextPhase(t.phase ?? 'work', t.round ?? 1)
      title = next === 'work' ? 'Pomodoro: time to work' : next === 'long' ? 'Pomodoro: time for a long break' : 'Pomodoro: time for a break'
    }
    this.ringing.add(t.id)
    this.h.log(t.kind === 'pomodoro' ? 'A Pomodoro phase ended' : 'A countdown ended')
    this.h.notify(title, missed ? `${what} (missed while TermBridge was closed)` : what)
    this.h.ring(true)
    this.h.flash(true)
  }

  /** The timer no longer rings (dismissed, snoozed, deleted, restarted). Stops the beep and flashing when nothing rings. */
  private silence(t: TimerInfo): void {
    if (!this.ringing.delete(t.id)) return
    t.ringingSince = undefined
    if (this.ringing.size === 0) {
      this.h.ring(false)
      this.h.flash(false)
    }
  }

  // ---------------------------------------------------------------- saving

  /** The list as saved: running timers carry the time counted so far in `accumulatedMs`, without `runningSince`. */
  private persistable(): TimerInfo[] {
    const now = this.h.now()
    return this.timers.map((t) => {
      const copy: TimerInfo = { ...t }
      if (this.ticking(t) && t.endAt === undefined) copy.accumulatedMs = this.elapsed(t, now)
      if (copy.segmentStart !== undefined) copy.lastSeen = now
      else {
        delete copy.segmentStart
        delete copy.lastSeen
      }
      delete copy.runningSince
      return copy
    })
  }

  /** Rings anything that ran out while the clock was off, and saves the running timers' progress. Writes nothing when no timer is running or snoozed. */
  checkpoint(): void {
    this.tick()
    // Self-healing: a running timer without a segment (it was flushed but the app did not quit) starts one.
    const now = this.h.now()
    for (const t of this.timers) if (this.working(t) && t.segmentStart === undefined) this.openSegment(t, now)
    if (this.timers.some((t) => this.ticking(t))) this.h.save(this.persistable())
  }

  /** For quitting: writes the current totals. */
  flush(): void {
    const now = this.h.now()
    for (const t of this.timers) if (this.working(t)) this.closeSegment(t, now)
    this.h.save(this.persistable())
  }

  /** Saves, tells every window and schedules the next alarm. After every change. */
  private publish(): void {
    this.h.save(this.persistable())
    this.arm()
    this.h.changed(this.snapshot())
  }

  // ---------------------------------------------------------------- actions

  add(spec: NewTimer): Result {
    if (this.timers.length >= MAX_TIMERS) return fail(`There can be at most ${MAX_TIMERS} timers. Delete some first.`)
    const now = this.h.now()
    const t: TimerInfo = {
      id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      kind: spec.kind,
      description: tidyDescription(spec.description),
      state: 'idle',
      createdAt: now,
      accumulatedMs: 0
    }
    if (spec.kind === 'countdown') {
      if (spec.endAt !== undefined && spec.clock) {
        t.endAt = spec.endAt
        t.clock = spec.clock
      } else if (spec.durationMs !== undefined && spec.durationMs > 0) {
        t.durationMs = t.limitMs = spec.durationMs
      } else return fail('A countdown needs a length of time or a clock time.')
    } else if (spec.kind === 'pomodoro') {
      t.phase = 'work'
      t.round = 1
      t.workMs = spec.workMs ?? DEFAULT_WORK_MS
      t.breakMs = spec.breakMs ?? DEFAULT_BREAK_MS
      t.longMs = spec.longMs ?? DEFAULT_LONG_MS
    }
    this.timers.push(t)
    this.begin(t, now)
    this.publish()
    return { ok: true, message: t.id }
  }

  /** Starts a timer from the beginning (idle, done) or resumes it (paused). */
  private begin(t: TimerInfo, now: number): void {
    if (t.state === 'idle' || t.state === 'done') {
      t.accumulatedMs = 0
      t.missed = undefined
      if (t.kind === 'countdown') {
        if (t.endAt !== undefined) t.endAt = (t.clock ? this.h.nextClock(t.clock, now) : undefined) ?? t.endAt
        else t.limitMs = t.durationMs
      } else if (t.kind === 'pomodoro') {
        t.phase = 'work'
        t.round = 1
      }
    }
    t.startedAt ??= now
    t.state = 'running'
    t.runningSince = now
    if (this.working(t)) this.openSegment(t, now)
  }

  /** Moves a Pomodoro to its next phase and starts it. */
  private advance(t: TimerInfo, now: number): void {
    const next = nextPhase(t.phase ?? 'work', t.round ?? 1)
    if (next === 'work') t.round = (t.round ?? 1) + 1
    t.phase = next
    t.accumulatedMs = 0
    t.state = 'running'
    t.runningSince = now
    if (this.working(t)) this.openSegment(t, now)
  }

  act(id: string, action: TimerAction, arg?: ActArg): Result {
    const t = this.timers.find((x) => x.id === id)
    if (!t) return fail('That timer no longer exists.')
    const now = this.h.now()
    switch (action) {
      case 'start':
        if (t.state === 'ringing') return fail('Dismiss the alarm first.')
        if (t.state === 'running' || t.state === 'snoozed') return OK
        if (t.kind === 'countdown' && t.endAt !== undefined && t.state === 'paused') return fail('A countdown to a clock time cannot be paused.')
        if (t.kind !== 'countdown' && !t.description) return fail(NEEDS_DESCRIPTION)
        this.begin(t, now)
        break
      case 'pause':
        if (t.state !== 'running') return OK
        if (t.endAt !== undefined) return fail('A countdown to a clock time cannot be paused. Cancel it instead.')
        if (this.working(t)) this.closeSegment(t, now)
        t.accumulatedMs = this.elapsed(t, now)
        t.runningSince = undefined
        t.state = 'paused'
        break
      case 'reset':
        if (this.working(t)) this.closeSegment(t, now)
        this.silence(t)
        t.accumulatedMs = 0
        t.runningSince = undefined
        t.startedAt = undefined
        t.state = 'idle'
        t.missed = undefined
        if (t.kind === 'pomodoro') {
          t.phase = 'work'
          t.round = 1
        }
        if (t.kind === 'countdown' && t.endAt === undefined) t.limitMs = t.durationMs
        break
      case 'rename':
        t.description = tidyDescription(arg?.description)
        break
      case 'delete':
        if (this.working(t)) this.closeSegment(t, now)
        this.silence(t)
        this.timers = this.timers.filter((x) => x !== t)
        break
      case 'dismiss':
        // Countdown: the alarm (or the countdown) ends, to be restarted with its original length. Pomodoro: stop.
        if (t.kind === 'stopwatch') return fail('A stopwatch has no alarm.')
        if (this.working(t)) this.closeSegment(t, now)
        this.silence(t)
        t.runningSince = undefined
        t.accumulatedMs = 0
        t.missed = undefined
        if (t.kind === 'pomodoro') {
          t.state = 'idle'
          t.phase = 'work'
          t.round = 1
        } else {
          t.state = 'done'
          if (t.endAt === undefined) t.limitMs = t.durationMs
        }
        break
      case 'snooze': {
        if (t.state !== 'ringing' || t.kind !== 'countdown') return fail('Only a ringing countdown can be snoozed.')
        this.silence(t)
        const ms = this.h.snoozeMs ?? DEFAULT_SNOOZE_MS
        if (t.endAt !== undefined) t.endAt = now + ms
        else {
          t.limitMs = ms
          t.accumulatedMs = 0
        }
        t.missed = undefined
        t.state = 'snoozed'
        t.runningSince = now
        break
      }
      case 'next':
        if (t.kind !== 'pomodoro') return fail('Only a Pomodoro has phases.')
        if (this.working(t)) this.closeSegment(t, now)
        this.silence(t)
        this.advance(t, now)
        break
      case 'lengths': {
        if (t.kind !== 'pomodoro') return fail('Only a Pomodoro has lengths.')
        if (arg?.workMs) t.workMs = arg.workMs
        if (arg?.breakMs) t.breakMs = arg.breakMs
        if (arg?.longMs) t.longMs = arg.longMs
        break
      }
      default:
        return fail('Unknown timer action.')
    }
    this.publish()
    // A shortened phase may already be over.
    this.tick()
    return OK
  }
}
