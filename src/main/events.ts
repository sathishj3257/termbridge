// TermBridge's own event log, for finding out what happened when something goes wrong.
//
// Lines are fixed wording plus counts, categories, ports and error codes. NEVER log: passwords, passphrases, keys, typed input or
// terminal output, clipboard contents, snippet text, URLs, VNC credentials, host names or addresses, user names, tab titles, paths,
// file names, or an error's message (it can hold any of those; see shared/event-words.ts). Sessions are told apart by number
// ("Session 3"). Callers must check what they pass in; nothing here can tell.
// Documented exception: the timesheet's own week file names.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { EventEntry, EventLevel } from '../shared/types'

const KEEP_DAYS = 14
const KEEP_IN_MEMORY = 1000
const MAX_MESSAGE = 1500

const recent: EventEntry[] = []
let folderReady = false

/** Where the daily log files live. */
export function logsDir(): string {
  return path.join(app.getPath('userData'), 'logs')
}

const two = (n: number): string => String(n).padStart(2, '0')

/** Local time as "YYYY-MM-DD HH:mm:ss". */
export function localStamp(d = new Date()): string {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

/** Adds one event. Never throws: a log that cannot be written must not break what is being logged. */
export function logEvent(level: EventLevel, source: string, message: string): void {
  try {
    // One line per event, so line breaks in an error message become spaces.
    const text = String(message)
      .replace(/\s*[\r\n]+\s*/g, ' | ')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .slice(0, MAX_MESSAGE)
    const entry: EventEntry = { time: localStamp(), level, source, message: text }
    recent.push(entry)
    if (recent.length > KEEP_IN_MEMORY) recent.splice(0, recent.length - KEEP_IN_MEMORY)
    const dir = logsDir()
    if (!folderReady) {
      fs.mkdirSync(dir, { recursive: true })
      folderReady = true
    }
    fs.appendFileSync(path.join(dir, `termbridge-${entry.time.slice(0, 10)}.log`), `${entry.time} ${level.toUpperCase().padEnd(5)} ${source}: ${text}\n`)
  } catch {
    // Nothing sensible to do: the entry is still in memory for the viewer.
  }
}

/** The last events, oldest first. */
export function recentEvents(): EventEntry[] {
  return recent.map((e) => ({ ...e }))
}

/** Deletes log files older than two weeks. Run once at start-up. */
export function pruneOldLogs(): void {
  try {
    const dir = logsDir()
    const limit = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000
    for (const name of fs.readdirSync(dir)) {
      if (!/^termbridge-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue
      const file = path.join(dir, name)
      if (fs.statSync(file).mtimeMs < limit) fs.unlinkSync(file)
    }
  } catch {
    // No folder yet, or a file in use: try again next start.
  }
}
