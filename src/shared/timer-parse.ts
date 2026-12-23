// Reads what is typed for a timer ("25m", "1h30m", "90s", "45", "17:30") and formats times.
// Pure and free of imports, so scripts/quick-test.mts can run it directly.

/** The longest countdown or Pomodoro phase: a week. */
export const MAX_TIMER_MS = 7 * 24 * 60 * 60 * 1000

export type Parsed<T> = ({ ok: true } & T) | { ok: false; error: string }

/**
 * A length of time: "25m", "1h30m", "90s", "1h 5m 10s", or a bare number meaning minutes ("45").
 * Zero, negative, fractional and longer-than-a-week values are errors.
 */
export function parseDuration(text: string): Parsed<{ ms: number }> {
  const s = String(text ?? '')
    .trim()
    .toLowerCase()
  if (!s) return { ok: false, error: 'Enter a time, for example 25m, 1h30m, 90s or 17:30.' }
  let ms: number
  if (/^\d+$/.test(s)) {
    ms = Number(s) * 60000
  } else {
    const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s(?:ec)?)?$/.exec(s)
    if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) {
      return { ok: false, error: `"${s.slice(0, 20)}" is not a time. Use 25m, 1h30m, 90s, a number of minutes, or a clock time such as 17:30.` }
    }
    ms = (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000
  }
  if (!Number.isFinite(ms) || ms <= 0) return { ok: false, error: 'The time must be more than zero.' }
  if (ms > MAX_TIMER_MS) return { ok: false, error: 'The time can be at most 7 days.' }
  return { ok: true, ms }
}

/** The next moment (epoch ms) at which the local clock shows hours:minutes: today if still ahead, else tomorrow. */
export function nextClockTime(hours: number, minutes: number, now: number): number {
  const d = new Date(now)
  d.setHours(hours, minutes, 0, 0)
  if (d.getTime() <= now) d.setDate(d.getDate() + 1)
  return d.getTime()
}

/** A clock time "H:MM" or "HH:MM" (24 hours, local time): the next time the clock shows it. */
export function parseClock(text: string, now: number): Parsed<{ endAt: number; label: string }> {
  const s = String(text ?? '').trim()
  const m = /^(\d{1,2}):(\d{2})$/.exec(s)
  if (!m) return { ok: false, error: `"${s.slice(0, 20)}" is not a clock time. Use HH:MM, for example 17:30.` }
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return { ok: false, error: `${s} is not a valid clock time (hours 0-23, minutes 00-59).` }
  return { ok: true, endAt: nextClockTime(h, min, now), label: `${String(h).padStart(2, '0')}:${m[2]}` }
}

/** What a countdown field holds: a clock time when it has a colon, otherwise a length of time. */
export function parseCountdown(text: string, now: number): Parsed<{ kind: 'duration'; ms: number } | { kind: 'clock'; endAt: number; label: string }> {
  const s = String(text ?? '').trim()
  if (s.includes(':')) {
    const c = parseClock(s, now)
    return c.ok ? { ok: true, kind: 'clock', endAt: c.endAt, label: c.label } : c
  }
  const d = parseDuration(s)
  return d.ok ? { ok: true, kind: 'duration', ms: d.ms } : d
}

/** "h:mm:ss". Counting up shows whole seconds passed (`floor`); counting down shows whole seconds still to go (`ceil`), so 0:00:00 means the end. */
export function formatHms(ms: number, mode: 'floor' | 'ceil' = 'floor'): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math[mode === 'ceil' ? 'ceil' : 'floor'](ms / 1000) : 0
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** What the "Add entry" form sends: the date as YYYY-MM-DD, times as HH:MM, a length as parseDuration reads it. */
export interface EntryInput {
  date: string
  start: string
  end?: string
  length?: string
  description: string
}

const MAX_ENTRY_MS = 24 * 60 * 60 * 1000

function entryTime(text: string): { h: number; m: number } | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!m) return undefined
  const h = Number(m[1])
  const min = Number(m[2])
  return (h < 24 || (h === 24 && min === 0)) && min < 60 ? { h, m: min } : undefined
}

/** Checks the fields of "Add entry". An empty date means `today`. An end of 24:00 means midnight at the end of the day. */
export function parseEntry(
  input: EntryInput,
  today: Date
): { ok: true; startMs: number; endMs: number; description: string } | { ok: false; error: string } {
  const dateText = String(input.date ?? '').trim()
  let y = today.getFullYear()
  let mo = today.getMonth()
  let d = today.getDate()
  if (dateText) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText)
    const check = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : undefined
    if (!m || !check || check.getFullYear() !== Number(m[1]) || check.getMonth() !== Number(m[2]) - 1 || check.getDate() !== Number(m[3])) {
      return { ok: false, error: 'The date must look like 2026-11-23.' }
    }
    ;[y, mo, d] = [check.getFullYear(), check.getMonth(), check.getDate()]
  }
  const start = entryTime(String(input.start ?? ''))
  if (!start || start.h === 24) return { ok: false, error: 'The start must be a time such as 09:00.' }
  const endText = String(input.end ?? '').trim()
  const lengthText = String(input.length ?? '').trim()
  if (endText && lengthText) return { ok: false, error: 'Give an end time or a length, not both.' }
  if (!endText && !lengthText) return { ok: false, error: 'Give an end time or a length.' }
  const startMs = new Date(y, mo, d, start.h, start.m).getTime()
  let endMs: number
  if (endText) {
    const end = entryTime(endText)
    if (!end) return { ok: false, error: 'The end must be a time such as 10:30.' }
    endMs = new Date(y, mo, d, end.h, end.m).getTime()
    if (endMs <= startMs) return { ok: false, error: 'The end must be after the start.' }
  } else {
    const len = parseDuration(lengthText)
    if (!len.ok) return { ok: false, error: `Length: ${len.error}` }
    if (len.ms > MAX_ENTRY_MS) return { ok: false, error: 'The length can be at most 24 hours.' }
    endMs = startMs + len.ms
  }
  const description = String(input.description ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
  if (!description) return { ok: false, error: 'Describe what you worked on.' }
  return { ok: true, startMs, endMs, description: description.slice(0, 200) }
}
