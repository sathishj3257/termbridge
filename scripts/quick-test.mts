// Pure checks: how the host filter text is read as an address, how timer input is read, and the timers' own logic with a fake clock.
// Run: node scripts/quick-test.mts
import { bumpUsage, matchEntry, matchWord, rankEntries, tidyUsage, usageBoost, type PaletteEntry } from '../src/shared/palette.ts'
import { autoCheckDue, CHECK_EVERY_MS, compareVersions, isNewer, isReleaseUrl, parseVersion, tidyRelease } from '../src/shared/update.ts'
import { parseQuick, type QuickTarget } from '../src/renderer/src/quick.ts'
import { AutoLogin, DO, DONT, IAC, SB, SE, TelnetState, WILL, WONT, enterBytes, encodeInput, isPasswordPrompt, isUserPrompt, lastLine, nawsFrame, tidyEnter } from '../src/shared/telnet.ts'
import { BAUD_RATES, formatSerial, mergePorts, normalizePort, openErrorText, parseDeviceName, portLabel, serialProblem, tidySerial } from '../src/shared/serial.ts'
import { classifySaveError, connectionProblem, failureLabel, failureSentence, inPlaceReason, localWriteProblem, nlinkFromLongname, saveErrorText, tempFailureAction, tempName } from '../src/shared/save-safety.ts'
import { blockedReason, classifySpawnError, forcedSpawnCode, helperLogLine, helperMessage, tidyCode, type HelperId } from '../src/shared/helper.ts'
import { cellAt, edgeZoneAt, paneCount, paneNames, placeTab, splitForEdge, swapCells } from '../src/shared/pane-place.ts'
import { clockText, durationText, extensionOf, failureLogText, fitSize, h264Level, indicatorText, kindLogName, letterBox, mimeProfile, pickMime, RECORD_DEFAULTS, RECORD_KEY, RECORD_KEYFRAME_MS, RECORD_MAX_BITRATE, RECORD_MIN_BITRATE, recordBitrate, recordMaxSize, recordMegabytesPerMinute, recordMimes, recordFileName, safeFileName, savedLogText, savedText, sizeText, stampOf, tidyRecordFps, tidyRecordLimit, tidyRecordQuality } from '../src/shared/record.ts'
import { editorArgs, editorTakesLine, findPaths, isRunnable, parseFileUri, resolveLocal, resolveRemote, windowsFolder } from '../src/shared/path-links.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatHms, parseClock, parseCountdown, parseDuration, parseEntry } from '../src/shared/timer-parse.ts'
import {
  Reminder,
  Timesheet,
  TimesheetError,
  formatTotal,
  nextReminder,
  parseWeekText,
  planLines,
  summarize,
  summaryFileName,
  tidyTime,
  weekFileName,
  weekHeader,
  weekKey,
  type TimesheetFs
} from '../src/shared/timesheet.ts'
import {
  buildRecord,
  cdCommand,
  CD_MAX_WAIT_MS,
  CD_QUIET_MS,
  clampBounds,
  isRestoreMode,
  MAX_TABS_PER_WINDOW,
  MAX_WINDOWS,
  OSC7_BASH_LINE,
  parseOsc7,
  RESTORE_STEP_MS,
  shellQuote,
  SPLITS,
  tabCount,
  tidyReport,
  validateRecord,
  type SessionRecord
} from '../src/shared/session.ts'
import { TAB_TITLE_MAX, tabTitleOf, tidyTabTitle } from '../src/shared/tab-title.ts'
import { compareNames, DEFAULT_SORT, formatModified, formatSize, isSortKey, nextSort, sortEntries, tidySort, type SortSpec } from '../src/shared/file-sort.ts'
import {
  clampFilesWidth,
  clampHostsWidth,
  DEFAULT_SPLIT,
  FILES_DEFAULT,
  FILES_MIN,
  gridTracks,
  HOSTS_DEFAULT,
  HOSTS_MIN,
  linesOf,
  lineAt,
  MIN_PANE,
  moveLine,
  resetLine,
  sameSplitSizes,
  tidySplitSizes,
  tidyWidth
} from '../src/shared/pane-size.ts'
import {
  clampFloatRect,
  DOCK_SIDES,
  dropZoneAt,
  dropZoneWidth,
  FILES_FLOAT_DEFAULT,
  FLOAT_MIN_HEIGHT,
  FLOAT_MIN_WIDTH,
  HOSTS_FLOAT_DEFAULT,
  isDockSide,
  sameFloatRect,
  tidyDockSide,
  tidyFloatRect
} from '../src/shared/dock.ts'
import { afterLoginSteps, LOGIN_MAX_CHARS, LOGIN_MAX_LINES, loginCommandProblem, loginLines, tidyLoginCommand } from '../src/shared/after-login.ts'
import { chromeColors, contrast, hexToRgb, luminance, mix, panelColors, rgbToHex, tidyPanelColor } from '../src/shared/chrome.ts'
import { barVars, DEFAULT_ICON, DEFAULT_MENU_FONT, ICON_SIZES, isToolbarSize, TOOLBAR_SIZES, tidyIconSize, tidyMenuFont } from '../src/shared/bar-size.ts'
import { CHARSETS, DEFAULT_CHARSET, decodeBytes, encodeText, isCharset } from '../src/shared/charset.ts'
import {
  BUILTIN_SCHEMES,
  DEFAULT_FONT,
  lookSummary,
  sameColors,
  sameFont,
  savedColors,
  schemeNameProblem,
  schemeOf,
  tidyColors,
  tidyFamily,
  tidyFont,
  tidyUserSchemes
} from '../src/shared/look.ts'
import {
  baseName,
  canMoveFolder,
  isInside,
  movedPath,
  parentOf,
  planFolderMove,
  reparent,
  reparentCollapsed,
  reparentList,
  withAncestors
} from '../src/shared/folder-move.ts'
import {
  decodeMobaFile,
  mobaFolder,
  mobaToHostInputs,
  parseMobaSessions,
  resolveMobaPath,
  splitMobaDuplicates
} from '../src/shared/moba.ts'
import { mrngConnections, mrngToHostInputs, parseMrngDocument } from '../src/shared/mrng.ts'
import { parseXml, XML_MAX_DEPTH, XmlError } from '../src/shared/xml-lite.ts'
import { installedMrngFiles, MRNG_MAX_BYTES, mrngDecrypt, mrngDecryptAll, openMrng, readMrngText, type MrngOpened } from '../src/main/mrng.ts'
import mrngFixture from './mrng-fixture.cjs'
import { describeError, endReason, errorCode } from '../src/shared/event-words.ts'
import { Timers, type NewTimer, type TimersHooks } from '../src/main/timers.ts'
import type { Protocol, TimerInfo } from '../src/shared/types.ts'
import { effectiveUsername, planProfileImport, profileNameProblem, resolveSignIn, signsInWithPassword, tidyProfileName, tidyProfileUser } from '../src/shared/profiles.ts'
import {
  commandLine,
  CUSTOM_SHELL,
  distroOfId,
  exitText,
  findGitBash,
  gitBashCandidates,
  kindOfId,
  OSC7_PROMPT_COMMAND,
  parseRegValue,
  parseWslList,
  pickDefaultShell,
  quoteArg,
  shellId,
  shellLabel,
  tidyShellId,
  tidyShellText,
  withWslEnv,
  wslArgs
} from '../src/shared/local-shell.ts'
import { spawnSync } from 'node:child_process'

const t = (protocol: QuickTarget['protocol'], username: string, host: string, port: number, domain?: string): QuickTarget => ({
  protocol,
  username,
  ...(domain ? { domain } : {}),
  host,
  port
})

const cases: [string, QuickTarget | null][] = [
  ['server.example.com', t('ssh', '', 'server.example.com', 22)],
  ['10.0.0.5', t('ssh', '', '10.0.0.5', 22)],
  ['user@host', t('ssh', 'user', 'host', 22)],
  ['user@host:2222', t('ssh', 'user', 'host', 2222)],
  ['host:2222', t('ssh', '', 'host', 2222)],
  ['ssh://user@host', t('ssh', 'user', 'host', 22)],
  ['SSH://host.example.com/', t('ssh', '', 'host.example.com', 22)],
  ['vnc://host', t('vnc', '', 'host', 5900)],
  ['vnc://host:5901', t('vnc', '', 'host', 5901)],
  ['rdp://win01', t('rdp', '', 'win01', 3389)],
  ['rdp://CORP\\bob@win01', t('rdp', 'bob', 'win01', 3389, 'CORP')],
  ['[fe80::1]:2222', t('ssh', '', 'fe80::1', 2222)],
  ['root@[fe80::1]', t('ssh', 'root', 'fe80::1', 22)],
  ['tester@127.0.0.1:22022', t('ssh', 'tester', '127.0.0.1', 22022)],
  ['me@example.com@host', t('ssh', 'me@example.com', 'host', 22)],
  ['build', null],
  ['two words', null],
  ['user@', null],
  ['host:99999', null],
  ['host:0', null],
  ['host:', null],
  ['host:abc', null],
  ['', null],
  ['   ', null],
  ['@host', null],
  ['CORP\\bob@win01', null],
  ['fe80::1', null],
  ['http://host', null],
  ['[fe80::1', null]
]

let failed = 0
for (const [text, want] of cases) {
  const got = parseQuick(text)
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    failed++
    console.log(`FAIL ${JSON.stringify(text)}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`)
  }
}

// ---------------------------------------------------------------- timers

const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (ok) return
  failed++
  console.log(`FAIL ${name}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`)
}

const MIN = 60000
const durations: [string, number | null][] = [
  ['25m', 25 * MIN],
  ['1h30m', 90 * MIN],
  ['90s', 90000],
  ['45', 45 * MIN],
  ['2s', 2000],
  ['1h 5m 10s', 3910000],
  ['  30M ', 30 * MIN],
  ['2h', 120 * MIN],
  ['10min', 10 * MIN],
  ['', null],
  ['   ', null],
  ['abc', null],
  ['0', null],
  ['0m', null],
  ['0s', null],
  ['-5', null],
  ['-5m', null],
  ['1.5', null],
  ['5x', null],
  ['m', null],
  ['25:99', null],
  ['17:30', null],
  ['100000', null]
]
for (const [text, want] of durations) {
  const got = parseDuration(text)
  check(`parseDuration ${JSON.stringify(text)}`, want === null ? !got.ok && got.error.length > 0 : got.ok && got.ms === want, got)
}

// Clock times: the next occurrence of the local time.
const at = new Date(2026, 10, 23, 10, 0, 0).getTime() // 23 Nov 2026, 10:00 local
const clockCases: [string, Date | null][] = [
  ['17:30', new Date(2026, 10, 23, 17, 30)],
  ['9:05', new Date(2026, 10, 24, 9, 5)], // already past today: tomorrow
  ['10:00', new Date(2026, 10, 24, 10, 0)], // exactly now counts as past
  ['00:00', new Date(2026, 10, 24, 0, 0)],
  ['23:59', new Date(2026, 10, 23, 23, 59)],
  ['25:99', null],
  ['24:00', null],
  ['12:60', null],
  ['12:5', null],
  ['1730', null],
  ['abc:de', null],
  ['-1:30', null],
  ['', null]
]
for (const [text, want] of clockCases) {
  const got = parseClock(text, at)
  check(`parseClock ${JSON.stringify(text)}`, want === null ? !got.ok : got.ok && got.endAt === want.getTime(), got)
}
check('parseClock label is zero padded', (() => { const r = parseClock('9:05', at); return r.ok && r.label === '09:05' })())
check('parseClock month rollover', (() => { const r = parseClock('08:00', new Date(2026, 10, 30, 12, 0).getTime()); return r.ok && r.endAt === new Date(2026, 11, 1, 8, 0).getTime() })())
check('parseCountdown duration', (() => { const r = parseCountdown('25m', at); return r.ok && r.kind === 'duration' && r.ms === 25 * MIN })())
check('parseCountdown clock', (() => { const r = parseCountdown('17:30', at); return r.ok && r.kind === 'clock' && r.label === '17:30' })())
check('parseCountdown invalid clock', !parseCountdown('25:99', at).ok)
check('parseCountdown empty', !parseCountdown('', at).ok)

const hms: [number, 'floor' | 'ceil', string][] = [
  [0, 'floor', '0:00:00'],
  [999, 'floor', '0:00:00'],
  [1000, 'floor', '0:00:01'],
  [1500, 'floor', '0:00:01'],
  [1500, 'ceil', '0:00:02'],
  [3725000, 'floor', '1:02:05'],
  [3600000, 'floor', '1:00:00'],
  [100 * 3600000 + 5000, 'floor', '100:00:05'],
  [-5, 'floor', '0:00:00'],
  [Number.NaN, 'floor', '0:00:00']
]
for (const [ms, mode, want] of hms) check(`formatHms ${ms} ${mode}`, formatHms(ms, mode) === want, formatHms(ms, mode))

/** The timers' logic with a fake clock and fake outside world. advance() runs scheduled timeouts in order. */
function rig(initial: TimerInfo[] = [], start = 1_000_000, snoozeMs = 1000, work?: (start: number, end: number, description: string) => void, minSegmentMs?: number) {
  const world = { now: start, saved: [] as TimerInfo[][], notes: [] as { title: string; body: string }[], rings: [] as boolean[], flashes: [] as boolean[], logs: [] as string[], changes: 0 }
  let seq = 0
  const pending = new Map<number, { at: number; fn: () => void }>()
  const hooks: TimersHooks = {
    now: () => world.now,
    nextClock: (label, now) => {
      const r = parseClock(label, now)
      return r.ok ? r.endAt : undefined
    },
    load: () => initial,
    save: (list) => world.saved.push(list),
    changed: () => world.changes++,
    notify: (title, body) => world.notes.push({ title, body }),
    ring: (on) => world.rings.push(on),
    flash: (on) => world.flashes.push(on),
    log: (m) => world.logs.push(m),
    snoozeMs,
    ...(work ? { work } : {}),
    ...(minSegmentMs !== undefined ? { minSegmentMs } : {}),
    setTimeout: (fn, ms) => {
      const id = ++seq
      pending.set(id, { at: world.now + ms, fn })
      return id
    },
    clearTimeout: (h) => void pending.delete(h as number)
  }
  const timers = new Timers(hooks)
  const advance = (ms: number): void => {
    const target = world.now + ms
    for (;;) {
      const next = [...pending.entries()].filter(([, p]) => p.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      pending.delete(next[0])
      world.now = Math.max(world.now, next[1].at)
      next[1].fn()
    }
    world.now = target
  }
  const get = (id: string): TimerInfo => timers.snapshot().timers.find((t) => t.id === id)!
  const add = (spec: NewTimer): string => {
    const r = timers.add(spec)
    if (!r.ok) throw new Error(r.message)
    return r.message
  }
  return { world, timers, advance, get, add }
}

// Stopwatch: counts, pauses, resumes.
{
  const r = rig()
  r.timers.start()
  const id = r.add({ kind: 'stopwatch', description: 'JIRA-1' })
  r.advance(5000)
  check('stopwatch counts', r.timers.elapsed(r.get(id), r.world.now) === 5000)
  r.timers.act(id, 'pause')
  r.advance(10000)
  check('stopwatch paused stands still', r.timers.elapsed(r.get(id), r.world.now) === 5000 && r.get(id).state === 'paused')
  r.timers.act(id, 'start')
  r.advance(1000)
  check('stopwatch resumes', r.timers.elapsed(r.get(id), r.world.now) === 6000)
  check('stopwatch remembers when it first ran', r.get(id).startedAt === 1_000_000)
  r.timers.act(id, 'rename', { description: '  new\ntext ' })
  check('rename tidies', r.get(id).description === 'new text', r.get(id).description)
  r.timers.act(id, 'reset')
  check('reset', r.get(id).state === 'idle' && r.get(id).accumulatedMs === 0 && r.get(id).startedAt === undefined)
  check('stopwatch never rings', r.world.notes.length === 0 && r.world.rings.length === 0)
  check('nothing about the description in the log', r.world.logs.every((l) => !l.includes('JIRA')))
}

// Pause on close: the total at quit comes back, the closed gap does not.
{
  const a = rig()
  a.timers.start()
  const id = a.add({ kind: 'stopwatch', description: 'x' })
  a.advance(7000)
  a.timers.flush()
  const saved = a.world.saved.at(-1)!
  check('saved total', saved[0]!.accumulatedMs === 7000 && saved[0]!.state === 'running' && saved[0]!.runningSince === undefined, saved[0])
  a.timers.dispose()
  const b = rig(JSON.parse(JSON.stringify(saved)), 1_000_000 + 3 * 3600 * 1000) // three hours later
  b.timers.start()
  check('relaunch: running again, same total', b.timers.elapsed(b.get(id), b.world.now) === 7000 && b.get(id).state === 'running', b.get(id))
  b.advance(3000)
  check('relaunch: carries on without the gap', b.timers.elapsed(b.get(id), b.world.now) === 10000)
}

// A paused timer stays paused over a restart; a countdown by duration keeps what is left.
{
  const a = rig()
  a.timers.start()
  const sw = a.add({ kind: 'stopwatch', description: '' })
  const cd = a.add({ kind: 'countdown', description: 'c', durationMs: 60000 })
  a.advance(20000)
  a.timers.act(sw, 'pause')
  a.timers.flush()
  const b = rig(JSON.parse(JSON.stringify(a.world.saved.at(-1))), 5_000_000)
  b.timers.start()
  check('paused stays paused', b.get(sw).state === 'paused' && b.get(sw).accumulatedMs === 20000)
  check('countdown keeps what was left', b.timers.remaining(b.get(cd), b.world.now) === 40000, b.timers.remaining(b.get(cd), b.world.now))
  b.advance(39000)
  check('countdown not rung early', b.get(cd).state === 'running')
  b.advance(1000)
  check('countdown rings after what was left', b.get(cd).state === 'ringing' && b.world.notes.length === 1)
}

// Checkpoint: running timers are saved every 30 seconds.
{
  const r = rig()
  r.timers.start()
  const id = r.add({ kind: 'stopwatch', description: 'x' })
  const before = r.world.saved.length
  r.advance(31000)
  const last = r.world.saved.at(-1)![0]!
  check('checkpoint saved', r.world.saved.length > before && last.accumulatedMs >= 30000 && last.id === id, last)
  // Nothing ticking: a checkpoint must not rewrite the store.
  r.timers.act(id, 'pause')
  const paused = r.world.saved.length
  r.advance(95000)
  check('checkpoint skips save when only paused', r.world.saved.length === paused, r.world.saved.length - paused)
  r.timers.act(id, 'reset')
  const idle = r.world.saved.length
  r.advance(65000)
  check('checkpoint skips save when only idle', r.world.saved.length === idle)
  const cd = r.add({ kind: 'countdown', description: '', durationMs: 1000 })
  r.advance(1000)
  r.timers.act(cd, 'dismiss') // done
  const done = r.world.saved.length
  r.advance(65000)
  check('checkpoint skips save when only done or idle', r.world.saved.length === done)
  r.timers.act(id, 'start')
  const running = r.world.saved.length
  r.advance(65000)
  check('checkpoint saves again with a running timer', r.world.saved.length >= running + 2, r.world.saved.length - running)
}

// Countdown: ring, snooze, ring again, dismiss, restart.
{
  const r = rig()
  r.timers.start()
  const id = r.add({ kind: 'countdown', description: 'tea', durationMs: 2000 })
  r.advance(1999)
  check('countdown not yet', r.get(id).state === 'running' && r.world.notes.length === 0)
  r.advance(1)
  check('countdown rings', r.get(id).state === 'ringing' && r.world.notes.length === 1 && r.world.notes[0]!.title === 'Timer finished' && r.world.notes[0]!.body === 'tea', r.world.notes)
  check('ring and flash on', r.world.rings.at(-1) === true && r.world.flashes.at(-1) === true && r.timers.isRinging())
  r.timers.act(id, 'snooze')
  check('snooze silences', r.get(id).state === 'snoozed' && r.world.rings.at(-1) === false && r.world.flashes.at(-1) === false && !r.timers.isRinging())
  r.advance(999)
  check('snoozed not yet', r.get(id).state === 'snoozed')
  r.advance(1)
  check('rings again after the snooze', r.get(id).state === 'ringing' && r.world.notes.length === 2)
  r.timers.act(id, 'dismiss')
  check('dismiss', r.get(id).state === 'done' && r.world.flashes.at(-1) === false && r.world.rings.at(-1) === false)
  r.timers.act(id, 'start')
  check('restart with the original duration', r.get(id).state === 'running' && r.timers.remaining(r.get(id), r.world.now) === 2000)
  r.timers.act(id, 'pause')
  r.advance(5000)
  r.timers.act(id, 'start')
  r.advance(1999)
  check('paused countdown does not run down', r.get(id).state === 'running')
  r.advance(1)
  check('and rings after the rest', r.get(id).state === 'ringing')
  r.timers.act(id, 'delete')
  check('deleting a ringing timer silences', !r.timers.isRinging() && r.world.rings.at(-1) === false && r.world.flashes.at(-1) === false)
  check('log lines carry no description', r.world.logs.length > 0 && r.world.logs.every((l) => !l.includes('tea')), r.world.logs)
}

// Two rings at once: the beep stops only when the last is dismissed.
{
  const r = rig()
  r.timers.start()
  const a = r.add({ kind: 'countdown', description: 'a', durationMs: 1000 })
  const b = r.add({ kind: 'countdown', description: 'b', durationMs: 1000 })
  r.advance(1000)
  r.timers.act(a, 'dismiss')
  check('still ringing for the other', r.timers.isRinging() && r.world.flashes.at(-1) === true)
  r.timers.act(b, 'dismiss')
  check('silent when none rings', !r.timers.isRinging() && r.world.flashes.at(-1) === false)
}

// Pomodoro: phases do not start by themselves; long break after the 4th work round.
{
  const r = rig()
  r.timers.start()
  const id = r.add({ kind: 'pomodoro', description: 'focus', workMs: 3000, breakMs: 1000, longMs: 2000 })
  check('pomodoro starts in work, round 1', r.get(id).phase === 'work' && r.get(id).round === 1 && r.get(id).state === 'running')
  const titles: string[] = []
  for (let round = 1; round <= 4; round++) {
    r.advance(3000)
    check(`round ${round}: work ends and rings`, r.get(id).state === 'ringing' && r.get(id).phase === 'work')
    r.advance(60000)
    check(`round ${round}: nothing starts by itself`, r.get(id).state === 'ringing' && r.get(id).round === round)
    titles.push(r.world.notes.at(-1)!.title)
    r.timers.act(id, 'next')
    check(`round ${round}: break begins`, r.get(id).state === 'running' && r.get(id).phase === (round === 4 ? 'long' : 'break'), r.get(id))
    r.advance(round === 4 ? 2000 : 1000)
    check(`round ${round}: break ends and rings`, r.get(id).state === 'ringing')
    check(`round ${round}: next is work`, r.world.notes.at(-1)!.title === 'Pomodoro: time to work')
    r.timers.act(id, 'next')
    check(`round ${round}: work ${round + 1} begins`, r.get(id).phase === 'work' && r.get(id).round === round + 1)
  }
  check('titles', titles.join('|') === 'Pomodoro: time for a break|Pomodoro: time for a break|Pomodoro: time for a break|Pomodoro: time for a long break', titles)
  r.timers.act(id, 'next') // skip while running
  check('skip goes to the next phase', r.get(id).phase === 'break' || r.get(id).phase === 'long')
  r.timers.act(id, 'lengths', { workMs: 10000 })
  check('lengths change', r.get(id).workMs === 10000)
  r.timers.act(id, 'dismiss')
  check('stop ends the pomodoro', r.get(id).state === 'idle' && r.get(id).round === 1 && r.get(id).phase === 'work')
}

// A clock-time countdown follows the wall clock, also over a restart.
{
  const t0 = new Date(2026, 10, 23, 10, 0, 0).getTime()
  const a = rig([], t0)
  a.timers.start()
  const id = a.add({ kind: 'countdown', description: 'standup', endAt: new Date(2026, 10, 23, 10, 30).getTime(), clock: '10:30' })
  check('clock countdown cannot be paused', !a.timers.act(id, 'pause').ok && a.get(id).state === 'running')
  a.timers.flush()
  const saved = JSON.parse(JSON.stringify(a.world.saved.at(-1)))
  a.timers.dispose()
  // Back before the time: still running, rings on time (the closed gap does count here).
  const b = rig(JSON.parse(JSON.stringify(saved)), t0 + 10 * MIN)
  b.timers.start()
  check('clock countdown still running', b.get(id).state === 'running' && b.world.notes.length === 0)
  b.advance(20 * MIN)
  check('clock countdown rings at its time', b.get(id).state === 'ringing' && b.world.notes[0]!.body === 'standup')
  // Back after the time: rings once at launch, saying it was missed.
  const c = rig(JSON.parse(JSON.stringify(saved)), t0 + 3600000)
  c.timers.start()
  check('missed clock countdown rings at launch', c.get(id).state === 'ringing' && c.world.notes.length === 1 && c.world.notes[0]!.body === 'standup (missed while TermBridge was closed)', c.world.notes)
  c.advance(10 * MIN)
  check('rings once only', c.world.notes.length === 1)
  c.timers.act(id, 'dismiss')
  c.timers.act(id, 'start')
  check('restart picks the next occurrence', c.get(id).state === 'running' && c.get(id).endAt === new Date(2026, 10, 24, 10, 30).getTime() && c.get(id).missed === undefined, c.get(id))
}

// Something that was ringing when the app closed rings again at launch, without a second notification.
{
  const ringing: TimerInfo = { id: 'r1', kind: 'countdown', description: 'x', state: 'ringing', createdAt: 1, accumulatedMs: 2000, durationMs: 2000, limitMs: 2000, ringingSince: 5 }
  const r = rig([ringing])
  r.timers.start()
  check('ringing restored', r.get('r1').state === 'ringing' && r.world.rings.at(-1) === true && r.world.flashes.at(-1) === true && r.world.notes.length === 0 && r.timers.isRinging())
}

// Limits and bad input.
{
  const r = rig()
  r.timers.start()
  for (let i = 0; i < 100; i++) r.add({ kind: 'stopwatch', description: '' })
  check('at most 100 timers', !r.timers.add({ kind: 'stopwatch', description: '' }).ok)
  check('unknown id', !r.timers.act('nope', 'start').ok)
  const long = rig()
  const id = long.add({ kind: 'stopwatch', description: 'x'.repeat(500) })
  check('description limited to 200', long.get(id).description.length === 200)
  check('countdown needs a length', !long.timers.add({ kind: 'countdown', description: '' }).ok)
}


// ---------------------------------------------------------------- timesheet: week numbers, file names, lines

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number => new Date(y, mo - 1, d, h, mi, s).getTime()

const weekNames: [string, number, string][] = [
  ['Mon 2026-11-23', local(2026, 11, 23, 9), '2026-W48 (23 Nov - 29 Nov 2026).txt'],
  ['Sun 2026-11-29', local(2026, 11, 29, 23, 59), '2026-W48 (23 Nov - 29 Nov 2026).txt'],
  ['2026-12-31', local(2026, 12, 31, 12), '2026-W53 (28 Dec - 3 Jan 2027).txt'],
  ['2027-01-01 is still 2026-W53', local(2027, 1, 1, 8), '2026-W53 (28 Dec - 3 Jan 2027).txt'],
  ['2027-01-04', local(2027, 1, 4, 8), '2027-W01 (4 Jan - 10 Jan 2027).txt'],
  ['2024-12-30 is 2025-W01', local(2024, 12, 30, 8), '2025-W01 (30 Dec - 5 Jan 2025).txt'],
  ['week over two months', local(2026, 10, 28, 8), '2026-W44 (26 Oct - 1 Nov 2026).txt'],
  ['2026-01-01 (Thursday) is W01', local(2026, 1, 1, 8), '2026-W01 (29 Dec - 4 Jan 2026).txt'],
  ['2021-01-03 (Sunday) is 2020-W53', local(2021, 1, 3, 8), '2020-W53 (28 Dec - 3 Jan 2021).txt'],
  ['leap day 2028-02-29', local(2028, 2, 29, 8), '2028-W09 (28 Feb - 5 Mar 2028).txt']
]
for (const [name, ms, want] of weekNames) check(`week file name ${name}`, weekFileName(ms) === want, weekFileName(ms))

check('weekKey', weekKey(local(2026, 11, 25)) === '2026-W48')
check('summary file name', summaryFileName(local(2026, 11, 25)) === '2026-W48 (23 Nov - 29 Nov 2026) summary.txt')
check('week header', JSON.stringify(weekHeader(local(2026, 11, 25))) === JSON.stringify([
  '# TermBridge timesheet, week 48 (23 Nov - 29 Nov 2026)',
  '# Lines are tab-separated. You may edit this file by hand. The Duration column (h:mm) is what the week summary counts.',
  'Date\tDay\tStart\tEnd\tDuration\tDescription'
]), weekHeader(local(2026, 11, 25)))

// A line: the example of the task. 09:12:40 to 11:40:10 is 2 h 27 min 30 s, which rounds to 2:28.
{
  const l = planLines(local(2026, 11, 23, 9, 12, 40), local(2026, 11, 23, 11, 40, 10), 'JIRA-123 login fails')
  check('line format', l.length === 1 && l[0]!.line === '2026-11-23\tMon\t09:12\t11:40\t2:28\tJIRA-123 login fails' && l[0]!.fileName === '2026-W48 (23 Nov - 29 Nov 2026).txt', l)
  const dur = (sec: number): string => planLines(local(2026, 11, 24, 10), local(2026, 11, 24, 10) + sec * 1000, 'x')[0]!.line.split('\t')[4]!
  check('rounding to the nearest minute', dur(89) === '0:01' && dur(90) === '0:02' && dur(29) === '0:00' && dur(30) === '0:01' && dur(3600) === '1:00' && dur(36000 + 29 * 60 + 29) === '10:29', [dur(89), dur(90), dur(29), dur(30)])
  const desc = (d: string): string => planLines(local(2026, 11, 24, 10), local(2026, 11, 24, 11), d)[0]!.line.split('\t').slice(5).join('|')
  check('tabs and newlines in a description', desc('a\tb\nc\r\nd') === 'a b c  d' && !planLines(local(2026, 11, 24, 10), local(2026, 11, 24, 11), 'a\tb\nc')[0]!.line.includes('\n') && planLines(local(2026, 11, 24, 10), local(2026, 11, 24, 11), 'a\tb')[0]!.line.split('\t').length === 6, desc('a\tb\nc\r\nd'))
  check('empty description', desc('') === '(no description)' && desc('  \t\n ') === '(no description)')
}

// Splitting at midnight, across the Sunday, and the short-part rule.
{
  const l = planLines(local(2026, 11, 23, 23, 30), local(2026, 11, 24, 0, 45), 'late')
  check('midnight split', l.length === 2 && l[0]!.line === '2026-11-23\tMon\t23:30\t24:00\t0:30\tlate' && l[1]!.line === '2026-11-24\tTue\t00:00\t00:45\t0:45\tlate' && l[0]!.fileName === l[1]!.fileName, l)
  const w = planLines(local(2026, 11, 29, 23, 0), local(2026, 11, 30, 1, 0), 'overnight')
  check('Sunday to Monday: two files', w.length === 2 && w[0]!.fileName === '2026-W48 (23 Nov - 29 Nov 2026).txt' && w[1]!.fileName === '2026-W49 (30 Nov - 6 Dec 2026).txt' && w[0]!.line.startsWith('2026-11-29\tSun\t23:00\t24:00\t1:00') && w[1]!.line.startsWith('2026-11-30\tMon\t00:00\t01:00\t1:00'), w)
  const y = planLines(local(2026, 12, 31, 22), local(2027, 1, 1, 2), 'new year')
  check('year end split', y.length === 2 && y[0]!.fileName === y[1]!.fileName && y[1]!.line.startsWith('2027-01-01\tFri'), y)
  check('three days', planLines(local(2026, 11, 23, 12), local(2026, 11, 25, 12), 'long').length === 3)
  check('exactly one day', planLines(local(2026, 11, 23, 0), local(2026, 11, 24, 0), 'full').length === 1)
  const short = planLines(local(2026, 11, 23, 23, 59, 30), local(2026, 11, 24, 0, 30), 'edge', 60000)
  check('a part under a minute is left out', short.length === 1 && short[0]!.line.startsWith('2026-11-24'), short)
  check('empty range', planLines(local(2026, 11, 23, 9), local(2026, 11, 23, 9), 'none').length === 0)
}

// Reading a week file and the summary.
const handEdited = [
  '# TermBridge timesheet, week 48 (23 Nov - 29 Nov 2026)',
  '# note',
  'Date\tDay\tStart\tEnd\tDuration\tDescription',
  '2026-11-23\tMon\t09:00\t10:30\t1:30\tJIRA-1',
  '2026-11-23\tMon\t11:00\t11:45\t0:45\tJIRA-1',
  '',
  '2026-11-24\tTue\t09:00\t10:00\t1:00\t  JIRA-1  ',
  '2026-11-24\tTue\t10:00\t12:00\t2:00\tWeekly call',
  'this is not a line',
  '2026-11-25\tWed\t09:00\t10:00\tabc\tbad duration',
  '2026-11-26\tThu\t\t\t0:20\tTyped by hand, no times',
  '2026-12-30\tWed\t09:00\t10:00\t1:00\tIn another week',
  '2026-11-27\tFri\t09:00\t09:30\t0:30\t',
  ''
].join('\r\n')
{
  const p = parseWeekText(handEdited)
  check('parse: rows and malformed', p.rows.length === 7 && p.malformed === 2, p)
  check('parse: trims the description, fills an empty one', p.rows[2]!.description === 'JIRA-1' && p.rows.at(-1)!.description === '(no description)', p.rows)
  const s = summarize(handEdited, new Date(local(2026, 11, 25)))
  const lines = s.text.split('\n')
  check('summary: counts', s.totalMinutes === 90 + 45 + 60 + 120 + 20 + 30 && s.malformed === 3, s)
  check('summary: title and no weekend columns', lines[0] === 'Timesheet summary, 2026-W48 (23 Nov - 29 Nov 2026)' && /Mon +Tue +Wed +Thu +Fri +Total$/.test(lines[2]!) && !/Sat|Sun/.test(lines[2]!), lines[2])
  const jira = lines.find((l) => l.startsWith('JIRA-1'))!
  check('summary: JIRA-1 row', /^JIRA-1 +2:15 +1:00 +- +- +- +3:15 \(3\.25 h\)$/.test(jira), jira)
  check('summary: day total row', lines.some((l) => /^Day total +2:15 +3:00 +- +0:20 +0:30 +6:05 \(6\.08 h\)$/.test(l)), lines)
  check('summary: grand total', lines.includes('Grand total: 6:05 (6.08 h)'), lines)
  check('summary: malformed reported', lines.at(-1) === '3 lines could not be read and were left out.', lines.at(-1))
  check('summary: sorted by total, largest first', lines.findIndex((l) => l.startsWith('JIRA-1')) < lines.findIndex((l) => l.startsWith('Weekly call')) && lines.findIndex((l) => l.startsWith('Weekly call')) < lines.findIndex((l) => l.startsWith('Typed by hand')), lines)
  check('summary: rows align', (() => {
    const rows = lines.slice(2).filter((l) => !l.startsWith('Grand') && /\d:\d\d \(/.test(l))
    return rows.length >= 4 && new Set(rows.map((r) => r.length)).size === 1
  })(), lines)
  const weekend = summarize(handEdited + '2026-11-28\tSat\t10:00\t11:00\t1:00\tJIRA-1\n2026-11-29\tSun\t10:00\t10:30\t0:30\tWeekly call\n', new Date(local(2026, 11, 25)))
  check('summary: weekend columns appear with weekend time', /Fri +Sat +Sun +Total$/.test(weekend.text.split('\n')[2]!) && weekend.totalMinutes === s.totalMinutes + 90, weekend.text)
  check('summary: decimal hours', formatTotal(283) === '4:43 (4.72 h)' && formatTotal(0) === '0:00 (0.00 h)' && formatTotal(1) === '0:01 (0.02 h)')
  const long = summarize('2026-11-23\tMon\t09:00\t10:00\t1:00\t' + 'x'.repeat(80) + '\n', new Date(local(2026, 11, 23)))
  check('summary: long descriptions are cut to 40 characters', long.text.split('\n').some((l) => l.startsWith('x'.repeat(39) + '…  ')), long.text)
  const none = summarize('', new Date(local(2026, 11, 23)))
  check('summary: empty week', none.totalMinutes === 0 && none.text.includes('No time has been logged') && !none.text.includes('could not be read'), none.text)
  check('summary: one malformed line says "line"', summarize('junk\n', new Date(local(2026, 11, 23))).text.endsWith('1 line could not be read and was left out.'))
  if (process.env['QUICK_VERBOSE']) console.log('--- example summary ---\n' + weekend.text + '\n---')
}

// Add entry: the checks.
{
  const today = new Date(local(2026, 11, 23, 15))
  const base = { date: '2026-11-23', start: '09:00', end: '10:30', length: '', description: 'Weekly call' }
  const ok = (e: Partial<typeof base>): ReturnType<typeof parseEntry> => parseEntry({ ...base, ...e }, today)
  const good = ok({}) as { ok: true; startMs: number; endMs: number; description: string }
  check('entry: end time', good.ok && good.startMs === local(2026, 11, 23, 9) && good.endMs === local(2026, 11, 23, 10, 30) && good.description === 'Weekly call')
  const byLength = ok({ end: '', length: '1h' }) as typeof good
  check('entry: length', byLength.ok && byLength.endMs === local(2026, 11, 23, 10) && (ok({ end: '', length: '45m' }) as typeof good).endMs === local(2026, 11, 23, 9, 45))
  check('entry: empty date is today', (ok({ date: '' }) as typeof good).startMs === local(2026, 11, 23, 9))
  check('entry: bad date', !ok({ date: '23/11/2026' }).ok && !ok({ date: '2026-02-30' }).ok)
  check('entry: bad start', !ok({ start: '' }).ok && !ok({ start: '25:00' }).ok && !ok({ start: '9' }).ok)
  check('entry: end must follow start', !ok({ end: '09:00' }).ok && !ok({ end: '08:00' }).ok)
  check('entry: end or length, not both or none', !ok({ length: '1h' }).ok && !ok({ end: '' }).ok)
  check('entry: length limits', !ok({ end: '', length: '0m' }).ok && !ok({ end: '', length: 'abc' }).ok && !ok({ end: '', length: '25h' }).ok && ok({ end: '', length: '24h' }).ok)
  check('entry: description needed', !ok({ description: '' }).ok && !ok({ description: '  \t ' }).ok)
  const cross = ok({ start: '23:00', end: '', length: '2h' }) as typeof good
  check('entry: crossing midnight splits', cross.ok && planLines(cross.startMs, cross.endMs, cross.description).length === 2)
  check('entry: 24:00 ends at midnight', (ok({ start: '22:00', end: '24:00' }) as typeof good).endMs === local(2026, 11, 24, 0))
}

// The files: header once, only appending, a file without a final line break, a failing disk.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-quick-'))
  const folder = path.join(dir, 'sheets', 'nested')
  const real: TimesheetFs = {
    join: (...p) => path.join(...p),
    mkdir: (d) => void fs.mkdirSync(d, { recursive: true }),
    read: (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : undefined),
    append: (f, t) => fs.appendFileSync(f, t),
    write: (f, t) => fs.writeFileSync(f, t)
  }
  const sheet = new Timesheet(real, () => folder)
  const names = sheet.append(local(2026, 11, 23, 9, 12), local(2026, 11, 23, 11, 40), 'JIRA-123 login fails')
  const file = path.join(folder, names[0]!)
  const first = fs.readFileSync(file, 'utf8')
  check('writer: creates the folder and the file with its header', names.length === 1 && first.startsWith('# TermBridge timesheet, week 48') && first.split('\r\n').filter((l) => l.startsWith('Date\tDay')).length === 1 && first.endsWith('\t2:28\tJIRA-123 login fails\r\n'), first)
  sheet.append(local(2026, 11, 24, 9), local(2026, 11, 24, 10), 'Second')
  const second = fs.readFileSync(file, 'utf8')
  check('writer: appends only, one header', second.startsWith(first) && second.split('\r\n').filter((l) => l.startsWith('Date\tDay')).length === 1 && second.split('\r\n').filter((l) => l && !l.startsWith('#') && !l.startsWith('Date')).length === 2, second)
  // The user edits the file and saves it without a final line break.
  fs.writeFileSync(file, second.replace(/\r\n$/, ''))
  sheet.append(local(2026, 11, 25, 9), local(2026, 11, 25, 9, 30), 'Third')
  const third = fs.readFileSync(file, 'utf8')
  check('writer: a missing final line break is added, nothing else changes', third.startsWith(second.replace(/\r\n$/, '')) && third.split('\r\n').filter((l) => l && !l.startsWith('#') && !l.startsWith('Date')).length === 3, third)
  const both = sheet.append(local(2026, 11, 29, 23), local(2026, 11, 30, 1), 'Overnight')
  check('writer: a Sunday to Monday entry goes to two files', both.length === 2 && fs.existsSync(path.join(folder, both[1]!)) && fs.readFileSync(path.join(folder, both[1]!), 'utf8').startsWith('# TermBridge timesheet, week 49'), both)
  const s = sheet.summary(local(2026, 11, 25))
  const summaryFile = path.join(folder, s.fileName)
  check('writer: summary is written next to the week file and replaced', fs.readFileSync(summaryFile, 'utf8') === s.text.split('\n').join('\r\n') + '\r\n' && s.totalMinutes === 148 + 60 + 30 + 60, s)
  sheet.append(local(2026, 11, 26, 9), local(2026, 11, 26, 10), 'Fourth')
  check('writer: summary overwritten', sheet.summary(local(2026, 11, 25)).totalMinutes === s.totalMinutes + 60 && fs.readFileSync(summaryFile, 'utf8').includes('Fourth'))
  check('writer: summary of a week without a file', sheet.summary(local(2026, 3, 4)).totalMinutes === 0)
  const broken = new Timesheet({ ...real, append: () => { throw Object.assign(new Error('EPERM: C:\\secret\\place'), { code: 'EPERM' }) } }, () => folder)
  let err: unknown
  try {
    broken.append(local(2026, 11, 23, 9), local(2026, 11, 23, 10), 'private words')
  } catch (e) {
    err = e
  }
  check('writer: failure carries the file name and code only', err instanceof TimesheetError && err.fileName === '2026-W48 (23 Nov - 29 Nov 2026).txt' && err.code === 'EPERM' && !err.message.includes('secret') && !err.message.includes('private'), err)
  fs.rmSync(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------- timesheet: the timers' work segments (fake clock)

interface Work {
  start: number
  end: number
  desc: string
}

function workRig(initial: TimerInfo[] = [], start = local(2026, 11, 23, 9), minSegmentMs?: number) {
  const works: Work[] = []
  const r = rig(initial, start, 1000, (s, e, d) => works.push({ start: s, end: e, desc: d }), minSegmentMs)
  return { ...r, works }
}
const MINUTE = 60000

{
  // Pause writes one line; resume starts a new segment; the description at the end counts.
  const r = workRig()
  r.timers.start()
  const t0 = r.world.now
  const id = r.add({ kind: 'stopwatch', description: 'first' })
  r.advance(5 * MINUTE)
  r.timers.act(id, 'rename', { description: 'renamed' })
  r.timers.act(id, 'pause')
  check('pause writes one line', r.works.length === 1 && r.works[0]!.start === t0 && r.works[0]!.end === t0 + 5 * MINUTE && r.works[0]!.desc === 'renamed', r.works)
  r.advance(10 * MINUTE)
  check('nothing while paused', r.works.length === 1)
  r.timers.act(id, 'pause')
  check('pausing a paused timer writes nothing', r.works.length === 1)
  r.timers.act(id, 'start')
  r.advance(2 * MINUTE)
  r.timers.act(id, 'reset')
  check('reset while running writes one line, from the resume', r.works.length === 2 && r.works[1]!.start === t0 + 15 * MINUTE && r.works[1]!.end === t0 + 17 * MINUTE, r.works)
  r.timers.act(id, 'reset')
  check('reset while idle writes nothing', r.works.length === 2)
  r.timers.act(id, 'start')
  r.advance(3 * MINUTE)
  r.timers.act(id, 'delete')
  check('delete while running writes one line', r.works.length === 3 && r.works[2]!.end - r.works[2]!.start === 3 * MINUTE, r.works)
  check('no description in the log', r.world.logs.every((l) => !l.includes('renamed') && !l.includes('first')), r.world.logs)

  const d = workRig()
  d.timers.start()
  const sw = d.add({ kind: 'stopwatch', description: 'gone' })
  d.advance(2 * MINUTE)
  d.timers.act(sw, 'pause')
  d.timers.act(sw, 'delete')
  check('delete while paused writes nothing more', d.works.length === 1)
}

{
  // Under 60 seconds is skipped, 60 seconds counts; the hook can lower the limit.
  const r = workRig()
  r.timers.start()
  const id = r.add({ kind: 'stopwatch', description: 'blip' })
  r.advance(59000)
  r.timers.act(id, 'pause')
  check('59 s is skipped', r.works.length === 0)
  r.timers.act(id, 'start')
  r.advance(60000)
  r.timers.act(id, 'pause')
  check('60 s is written', r.works.length === 1 && r.works[0]!.end - r.works[0]!.start === 60000)
  const z = workRig([], local(2026, 11, 23, 9), 0)
  z.timers.start()
  const q = z.add({ kind: 'stopwatch', description: 'tiny' })
  z.advance(2000)
  z.timers.act(q, 'pause')
  check('minSegmentMs 0 writes a 2 s segment', z.works.length === 1 && z.works[0]!.end - z.works[0]!.start === 2000)
}

{
  // Pomodoro: the work phase writes a line when it rings; breaks write nothing; skip and stop end a work segment.
  const r = workRig()
  r.timers.start()
  const t0 = r.world.now
  const id = r.add({ kind: 'pomodoro', description: 'focus', workMs: 10 * MINUTE, breakMs: 5 * MINUTE, longMs: 15 * MINUTE })
  r.advance(10 * MINUTE - 1)
  check('work phase not over yet', r.works.length === 0)
  r.advance(1)
  check('work phase ending writes one line', r.works.length === 1 && r.works[0]!.start === t0 && r.works[0]!.end === t0 + 10 * MINUTE && r.works[0]!.desc === 'focus', r.works)
  r.advance(3 * MINUTE)
  check('ringing time is not work', r.works.length === 1)
  r.timers.act(id, 'next') // break
  r.advance(5 * MINUTE)
  check('a break phase writes nothing', r.works.length === 1 && r.get(id).state === 'ringing')
  r.timers.act(id, 'next') // work, round 2
  const w2 = r.world.now
  r.advance(4 * MINUTE)
  r.timers.act(id, 'next') // skip
  check('skip ends the work segment', r.works.length === 2 && r.works[1]!.start === w2 && r.works[1]!.end === w2 + 4 * MINUTE, r.works)
  r.advance(2 * MINUTE) // in the break
  r.timers.act(id, 'pause')
  r.timers.act(id, 'start')
  r.advance(MINUTE)
  r.timers.act(id, 'dismiss')
  check('stopping during a break writes nothing', r.works.length === 2)
  r.timers.act(id, 'start') // work, round 1
  const w3 = r.world.now
  r.advance(6 * MINUTE)
  r.timers.act(id, 'pause')
  r.advance(5 * MINUTE)
  r.timers.act(id, 'start')
  r.advance(MINUTE)
  r.timers.act(id, 'dismiss')
  check('pause and stop in work: one line each', r.works.length === 4 && r.works[2]!.start === w3 && r.works[2]!.end === w3 + 6 * MINUTE && r.works[3]!.end - r.works[3]!.start === MINUTE, r.works)
  // A shorter work length can end the phase at once.
  const l = workRig()
  l.timers.start()
  const lid = l.add({ kind: 'pomodoro', description: 'short', workMs: 10 * MINUTE, breakMs: MINUTE, longMs: MINUTE })
  l.advance(4 * MINUTE)
  l.timers.act(lid, 'lengths', { workMs: 3 * MINUTE })
  check('shortening the phase ends it and writes the time worked up to the new length', l.works.length === 1 && l.works[0]!.end - l.works[0]!.start === 3 * MINUTE && l.get(lid).state === 'ringing', l.works)
  check('no description in the log (pomodoro)', r.world.logs.every((m) => !m.includes('focus')) && l.world.logs.every((m) => !m.includes('short')))
  // The PC slept through the end of a work phase: the line ends when the phase was due, not when the clock came back.
  const s = workRig()
  s.timers.start()
  const s0 = s.world.now
  s.add({ kind: 'pomodoro', description: 'slept', workMs: 10 * MINUTE, breakMs: MINUTE, longMs: MINUTE })
  s.world.now = s0 + 3 * 3600 * 1000
  s.timers.checkpoint()
  check('a late ring ends the line when the phase was due', s.works.length === 1 && s.works[0]!.end === s0 + 10 * MINUTE, s.works)
}

{
  // Countdowns never write; a stopwatch with no description is refused when started.
  const r = workRig()
  r.timers.start()
  const id = r.add({ kind: 'countdown', description: 'tea', durationMs: 3 * MINUTE })
  r.advance(3 * MINUTE)
  r.timers.act(id, 'dismiss')
  r.timers.act(id, 'start')
  r.advance(MINUTE)
  r.timers.act(id, 'pause')
  r.timers.act(id, 'start')
  r.timers.act(id, 'reset')
  r.timers.act(id, 'delete')
  check('countdowns write nothing', r.works.length === 0)
  const e = workRig()
  e.timers.start()
  const sw = e.add({ kind: 'stopwatch', description: '' })
  e.advance(2 * MINUTE)
  e.timers.act(sw, 'pause')
  check('the first segment of an unnamed stopwatch is written as "(no description)" later', e.works.length === 1 && e.works[0]!.desc === '')
  const res = e.timers.act(sw, 'start')
  check('starting without a description is refused', !res.ok && res.message.startsWith('What are you working on?') && e.get(sw).state === 'paused', res)
  e.timers.act(sw, 'rename', { description: 'now named' })
  check('and works once it has one', e.timers.act(sw, 'start').ok && e.get(sw).state === 'running')
  const p = workRig()
  p.timers.start()
  const pid = p.add({ kind: 'pomodoro', description: '', workMs: MINUTE, breakMs: MINUTE, longMs: MINUTE })
  p.timers.act(pid, 'dismiss')
  check('an unnamed Pomodoro is not started either', !p.timers.act(pid, 'start').ok && p.get(pid).state === 'idle')
}

{
  // Quit (flush) writes the running segment once and clears it; the relaunch starts a new segment without the closed gap.
  const a = workRig()
  a.timers.start()
  const t0 = a.world.now
  const id = a.add({ kind: 'stopwatch', description: 'across quit' })
  a.advance(7 * MINUTE)
  a.timers.flush()
  check('quit writes one line', a.works.length === 1 && a.works[0]!.start === t0 && a.works[0]!.end === t0 + 7 * MINUTE && a.works[0]!.desc === 'across quit', a.works)
  const saved = JSON.parse(JSON.stringify(a.world.saved.at(-1)!)) as TimerInfo[]
  check('quit clears the open segment in the saved list', saved[0]!.segmentStart === undefined && saved[0]!.lastSeen === undefined && saved[0]!.state === 'running', saved[0])
  a.timers.flush()
  check('a second flush (before-quit runs twice) writes nothing', a.works.length === 1)
  a.timers.dispose()
  const gap = 3 * 3600 * 1000
  const b = workRig(saved, t0 + 7 * MINUTE + gap)
  b.timers.start()
  check('relaunch writes nothing and the timer runs again', b.works.length === 0 && b.get(id).state === 'running')
  check('relaunch opens a new segment at launch time, saved at once', b.get(id).segmentStart === t0 + 7 * MINUTE + gap && b.world.saved.at(-1)![0]!.segmentStart === t0 + 7 * MINUTE + gap)
  b.advance(4 * MINUTE)
  b.timers.act(id, 'pause')
  check('the new segment does not include the closed gap', b.works.length === 1 && b.works[0]!.start === t0 + 7 * MINUTE + gap && b.works[0]!.end === b.works[0]!.start + 4 * MINUTE, b.works)
  check('and the timer total is still the counted time', b.timers.elapsed(b.get(id), b.world.now) === 11 * MINUTE)
}

{
  // A crash: no flush. The saved list still has the open segment; start-up writes segmentStart..lastSeen exactly once.
  const a = workRig()
  a.timers.start()
  const t0 = a.world.now
  const id = a.add({ kind: 'stopwatch', description: 'crashed work' })
  a.advance(95000) // checkpoints at 30, 60 and 90 s
  const crashed = JSON.parse(JSON.stringify(a.world.saved.at(-1)!)) as TimerInfo[]
  check('the checkpoint keeps the segment open with lastSeen', crashed[0]!.segmentStart === t0 && crashed[0]!.lastSeen === t0 + 90000, crashed[0])
  a.timers.dispose() // the process is gone: no flush
  const t1 = t0 + 3600 * 1000
  const b = workRig(crashed, t1)
  check('crash recovery writes segmentStart to lastSeen, once', b.works.length === 1 && b.works[0]!.start === t0 && b.works[0]!.end === t0 + 90000 && b.works[0]!.desc === 'crashed work', b.works)
  check('and starts a new segment, saved at once', b.get(id).segmentStart === t1 && b.world.saved.at(-1)![0]!.segmentStart === t1 && b.world.saved.at(-1)![0]!.lastSeen === t1)
  b.timers.start()
  check('start() writes nothing more', b.works.length === 1)
  // Crash again at once: the first line is not written a second time, and there is no gap line.
  const again = JSON.parse(JSON.stringify(b.world.saved.at(-1)!)) as TimerInfo[]
  const c = workRig(again, t1 + 2 * 3600 * 1000)
  check('a second crash does not write the first line again and logs no gap', c.works.length === 0, c.works)
  // Crash after two minutes of the new segment.
  b.advance(2 * MINUTE + 5000)
  const later = JSON.parse(JSON.stringify(b.world.saved.at(-1)!)) as TimerInfo[]
  const d = workRig(later, t1 + 5 * 3600 * 1000)
  check('a later crash writes only its own segment', d.works.length === 1 && d.works[0]!.start === t1 && d.works[0]!.end === t1 + 2 * MINUTE, d.works)
  // A saved list from a clean paused timer (no segment) writes nothing on start.
  const e = workRig(JSON.parse(JSON.stringify(a.world.saved.at(0)!)).map((t: TimerInfo) => ({ ...t, state: 'paused', segmentStart: undefined, lastSeen: undefined })), t1)
  check('a paused timer has no segment to recover', e.works.length === 0 && e.get(id).segmentStart === undefined)
  // A crashed segment under a minute is skipped like any other.
  const f = workRig([{ ...crashed[0]!, lastSeen: crashed[0]!.segmentStart! + 30000 }], t1)
  check('a crashed segment under 60 s is skipped', f.works.length === 0)
}

{
  // Pomodoro in a work phase also recovers; a Pomodoro in a break does not.
  const a = workRig()
  a.timers.start()
  const t0 = a.world.now
  a.add({ kind: 'pomodoro', description: 'pomo crash', workMs: 20 * MINUTE, breakMs: 5 * MINUTE, longMs: 5 * MINUTE })
  a.advance(125000)
  const crashed = JSON.parse(JSON.stringify(a.world.saved.at(-1)!)) as TimerInfo[]
  const b = workRig(crashed, t0 + 3600000)
  check('a Pomodoro work phase recovers after a crash', b.works.length === 1 && b.works[0]!.start === t0 && b.works[0]!.end === t0 + 120000, b.works)
  const inBreak = crashed.map((t) => ({ ...t, phase: 'break' as const }))
  const c = workRig(inBreak, t0 + 3600000)
  check('a break has no segment to recover', c.works.length === 0 && c.get(inBreak[0]!.id).segmentStart === undefined)
}

// ---------------------------------------------------------------- timesheet: the reminder

{
  const cfg = { enabled: true, day: 5, time: '16:30' }
  const next = (now: number, shown: string, launch: boolean, c = cfg): { at: number; week: string } | undefined => nextReminder(c, shown, now, launch)
  const eq = (x: { at: number; week: string } | undefined, ms: number, week: string): boolean => !!x && x.at === ms && x.week === week
  check('reminder: Wednesday waits for Friday', eq(next(local(2026, 11, 25, 10), '', false), local(2026, 11, 27, 16, 30), '2026-W48'))
  check('reminder: Friday before the time', eq(next(local(2026, 11, 27, 15), '', false), local(2026, 11, 27, 16, 30), '2026-W48'))
  check('reminder: Friday at the minute is due now at launch', eq(next(local(2026, 11, 27, 16, 30), '', true), local(2026, 11, 27, 16, 30), '2026-W48'))
  check('reminder: missed on Friday evening, launch shows it now', eq(next(local(2026, 11, 27, 17, 10), '', true), local(2026, 11, 27, 17, 10), '2026-W48'))
  check('reminder: missed, a settings change does not show it now', eq(next(local(2026, 11, 27, 17, 10), '', false), local(2026, 12, 4, 16, 30), '2026-W49'))
  check('reminder: missed, launched on the weekend (same week)', eq(next(local(2026, 11, 29, 20), '', true), local(2026, 11, 29, 20), '2026-W48'))
  check('reminder: missed, launched next Monday (next week): wait for that Friday', eq(next(local(2026, 11, 30, 9), '2026-W47', true), local(2026, 12, 4, 16, 30), '2026-W49'))
  check('reminder: already shown this week, even after the time', eq(next(local(2026, 11, 27, 17, 10), '2026-W48', true), local(2026, 12, 4, 16, 30), '2026-W49'))
  check('reminder: already shown, earlier in the week too', eq(next(local(2026, 11, 24, 9), '2026-W48', true), local(2026, 12, 4, 16, 30), '2026-W49'))
  check('reminder: switched off', next(local(2026, 11, 25, 10), '', true, { ...cfg, enabled: false }) === undefined)
  check('reminder: another day and time', eq(next(local(2026, 11, 25, 10), '', false, { enabled: true, day: 3, time: '08:15' }), local(2026, 12, 2, 8, 15), '2026-W49'))
  check('reminder: Monday setting', eq(next(local(2026, 11, 25, 10), '', false, { enabled: true, day: 1, time: '09:00' }), local(2026, 11, 30, 9), '2026-W49'))
  check('reminder: Sunday setting', eq(next(local(2026, 11, 25, 10), '', false, { enabled: true, day: 7, time: '18:00' }), local(2026, 11, 29, 18), '2026-W48'))
  check('reminder: over the year end', eq(next(local(2026, 12, 31, 10), '2026-W52', false), local(2027, 1, 1, 16, 30), '2026-W53') && eq(next(local(2027, 1, 1, 17), '2026-W53', true), local(2027, 1, 8, 16, 30), '2027-W01'))
  check('reminder: a bad time falls back to 16:30', eq(next(local(2026, 11, 25, 10), '', false, { enabled: true, day: 5, time: 'soon' }), local(2026, 11, 27, 16, 30), '2026-W48'))

  // The reminder time kept in the settings (the push from the page and the load from hosts.json both use tidyTime; a missing backslash once made it always 16:30).
  check('reminder time: 17:05 kept', tidyTime('17:05', '16:30') === '17:05')
  check('reminder time: 8:15, 00:00 and 23:59 kept', tidyTime('8:15', 'x') === '8:15' && tidyTime('00:00', 'x') === '00:00' && tidyTime('23:59', 'x') === '23:59')
  check('reminder time: bad values fall back', ['24:00', '12:60', 'soon', '1705', '17:5', '', 5, null, undefined].every((v) => tidyTime(v, '16:30') === '16:30'))

  // The scheduler with a fake clock and fake timeouts.
  const world = { now: local(2026, 11, 25, 10), shown: '', fired: 0, cfg: { ...cfg }, seq: 0, pending: new Map<number, { at: number; fn: () => void }>() }
  const mk = (): Reminder =>
    new Reminder({
      now: () => world.now,
      config: () => world.cfg,
      shownWeek: () => world.shown,
      markShown: (w) => (world.shown = w),
      fire: () => world.fired++,
      setTimeout: (fn, ms) => {
        world.pending.set(++world.seq, { at: world.now + ms, fn })
        return world.seq
      },
      clearTimeout: (h) => void world.pending.delete(h as number)
    })
  const run = (to: number): void => {
    for (;;) {
      const n = [...world.pending.entries()].filter(([, p]) => p.at <= to).sort((a, b) => a[1].at - b[1].at)[0]
      if (!n) break
      world.pending.delete(n[0])
      world.now = Math.max(world.now, n[1].at)
      n[1].fn()
    }
    world.now = to
  }
  const rem = mk()
  rem.arm(true)
  check('scheduler: one timeout pending', world.pending.size === 1)
  run(local(2026, 11, 27, 16, 29))
  check('scheduler: nothing before the time', world.fired === 0)
  run(local(2026, 11, 27, 16, 31))
  check('scheduler: fires once at the time, marks the week, arms next week', world.fired === 1 && world.shown === '2026-W48' && world.pending.size === 1, world)
  run(local(2026, 12, 4, 16, 29))
  check('scheduler: not again this week', world.fired === 1)
  run(local(2026, 12, 4, 16, 31))
  check('scheduler: fires the week after', world.fired === 2 && world.shown === '2026-W49')
  // Settings change: switched off cancels, switched on arms again.
  world.cfg = { ...cfg, enabled: false }
  rem.arm(false)
  check('scheduler: switched off cancels', world.pending.size === 0)
  world.cfg = { ...cfg, enabled: true, time: '17:00' }
  rem.arm(false)
  run(local(2026, 12, 11, 16, 59))
  check('scheduler: a new time is used', world.fired === 2)
  run(local(2026, 12, 11, 17, 1))
  check('scheduler: fires at the new time', world.fired === 3)
  rem.dispose()
  check('scheduler: dispose cancels', world.pending.size === 0)
  // A missed reminder at launch fires at once, once.
  world.now = local(2026, 12, 18, 18)
  world.shown = '2026-W50'
  world.fired = 0
  const late = mk()
  late.arm(true)
  run(world.now + 1)
  check('scheduler: missed at launch fires at once and only once', world.fired === 1 && world.shown === '2026-W51' && world.pending.size === 1, world)
  late.dispose()
  // The PC slept past a week change: the stale moment is not shown for the old week.
  world.now = local(2026, 12, 21, 9)
  world.shown = '2026-W51'
  world.fired = 0
  const sleeper = mk()
  sleeper.arm(true) // armed for Friday 25 Dec 16:30
  world.now = local(2026, 12, 29, 9) // the PC slept through it and woke up in the next ISO week
  const [key, stale] = [...world.pending.entries()][0]!
  world.pending.delete(key)
  stale.fn()
  check('scheduler: waking in a later week shows nothing for the old one, and arms for the new one', world.fired === 0 && world.shown === '2026-W51' && world.pending.size === 1 && [...world.pending.values()][0]!.at === local(2027, 1, 1, 17), world)
  sleeper.dispose()
}

// ---------------------------------------------------------------- session restore (src/shared/session.ts)
{
  // OSC 7: file://<host>/<percent-encoded path>
  const osc: [string, string | undefined][] = [
    ['file://h/tmp/a%20b', '/tmp/a b'],
    ['file:///home/user', '/home/user'],
    ['file://localhost/', '/'],
    ['FILE://Host/Srv/Data', '/Srv/Data'],
    ['file://h/tmp/caf%C3%A9', '/tmp/café'],
    ['file://h/tmp/a b', '/tmp/a b'], // bash's printf does not encode: taken as it is
    ['file://h/tmp/50%off', '/tmp/50%off'], // not valid percent-encoding: taken as it is
    ['file://h/tmp/it%27s', "/tmp/it's"],
    ['file://h/tmp/x%0Ay', undefined], // encoded newline
    ['file://h/tmp/x%00y', undefined],
    ['file://h/tmp/x\ny', undefined],
    ['file://h/tmp/x\x1by', undefined],
    ['file://h', undefined], // no path
    ['file://h/', '/'],
    ['http://h/tmp', undefined],
    ['/tmp/x', undefined],
    ['', undefined],
    ['file:/tmp/x', undefined],
    ['file://h/' + 'a'.repeat(4096), undefined], // 4097 characters with the slash
    ['file://h/' + 'a'.repeat(4095), '/' + 'a'.repeat(4095)],
    ['file://h/' + '%61'.repeat(4096), undefined] // decodes to more than 4096
  ]
  for (const [data, want] of osc) check(`parseOsc7 ${JSON.stringify(data.length > 60 ? data.slice(0, 30) + '…' : data)}`, parseOsc7(data) === want, parseOsc7(data))
  check('parseOsc7: not a string', parseOsc7(undefined as unknown as string) === undefined)

  // Shell quoting: one word for a POSIX shell.
  check('shellQuote plain', shellQuote('/tmp/a b') === "'/tmp/a b'")
  check('shellQuote single quote', shellQuote("/tmp/it's") === "'/tmp/it'\\''s'")
  check('shellQuote two quotes', shellQuote("''") === "''\\'''\\'''")
  check('shellQuote leaves $ ` ! \\ alone (single quotes make them literal)', shellQuote('/t/$HOME/`x`/a!b\\c') === "'/t/$HOME/`x`/a!b\\c'")
  check('cdCommand: leading space, --, quoted, Enter', cdCommand("/tmp/a b's") === " cd -- '/tmp/a b'\\''s'\r")
  // Round trip through a real POSIX shell, if one is there (Git for Windows has bash): the quoted word comes back unchanged.
  {
    const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', '/bin/bash'].find((p) => fs.existsSync(p))
    if (bash) {
      const samples = ["/tmp/a b", "/tmp/it's", "/t/$HOME/`echo x`/a!b", '/t/"dq"/*/?', "/t/ünï/名前"]
      const ok = samples.every((p) => execFileSync(bash, ['-c', `printf %s ${shellQuote(p)}`], { encoding: 'utf8' }) === p)
      check('shellQuote round trip through bash', ok)
      // The line for ~/.bashrc prints the OSC 7 sequence that parseOsc7 reads back.
      const out = execFileSync(bash, ['-c', `HOSTNAME=h; cd /tmp; ${OSC7_BASH_LINE}; eval "$PROMPT_COMMAND"`], { encoding: 'utf8' })
      check('OSC7_BASH_LINE prints ESC ] 7 ; file://host/path ESC \\', out === '\x1b]7;file://h/tmp\x1b\\', JSON.stringify(out))
      check('OSC7_BASH_LINE keeps an existing PROMPT_COMMAND', execFileSync(bash, ['-c', `PROMPT_COMMAND='echo prev'; ${OSC7_BASH_LINE}; eval "$PROMPT_COMMAND"`], { encoding: 'utf8' }).endsWith('prev\n'))
    } else console.log('(no bash found: round trips skipped)')
  }
  check('OSC7_BASH_LINE is one line', !/[\r\n]/.test(OSC7_BASH_LINE) && OSC7_BASH_LINE.startsWith('PROMPT_COMMAND='))

  // clampBounds
  const screen1 = { x: 0, y: 0, width: 1920, height: 1040 }
  const screen2 = { x: 1920, y: 0, width: 1280, height: 1000 }
  check('clampBounds: inside stays', JSON.stringify(clampBounds({ x: 100, y: 100, width: 900, height: 600 }, [screen1])) === JSON.stringify({ x: 100, y: 100, width: 900, height: 600 }))
  check('clampBounds: off a removed display moves onto the one left', JSON.stringify(clampBounds({ x: 2500, y: 200, width: 900, height: 600 }, [screen1])) === JSON.stringify({ x: 1020, y: 200, width: 900, height: 600 }))
  check('clampBounds: larger than the display shrinks', JSON.stringify(clampBounds({ x: -50, y: -50, width: 5000, height: 4000 }, [screen1])) === JSON.stringify(screen1))
  check('clampBounds: the display it overlaps most', clampBounds({ x: 2000, y: 100, width: 800, height: 500 }, [screen1, screen2])?.x === 2000)
  check('clampBounds: far above-left', JSON.stringify(clampBounds({ x: -9000, y: -9000, width: 800, height: 500 }, [screen1])) === JSON.stringify({ x: 0, y: 0, width: 800, height: 500 }))
  check('clampBounds: no display', clampBounds({ x: 0, y: 0, width: 800, height: 500 }, []) === undefined)
  check('clampBounds: tiny grows to the minimum', clampBounds({ x: 0, y: 0, width: 200, height: 150 }, [screen1])?.width === 720)

  // The record is read from untrusted text.
  const known: Record<string, Protocol> = { a: 'ssh', b: 'ssh', v: 'vnc', r: 'rdp' }
  const ctx = { hostProtocol: (id: string) => known[id], areas: [screen1] }
  const good = {
    version: 1,
    temporary: 2,
    windows: [
      { main: false, maximized: true, bounds: { x: 5000, y: 5000, width: 900, height: 600 }, tabs: [{ hostId: 'b', protocol: 'ssh', cwd: '/srv' }], password: 'x' },
      {
        main: true,
        maximized: false,
        split: 'cols2',
        bounds: { x: 10, y: 10, width: 1200, height: 800 },
        active: 2,
        shown: [0, 2, 9],
        tabs: [
          { hostId: 'a', protocol: 'ssh', cwd: '/tmp/a b', files: { open: true, cwd: '/home/u' }, typed: 'secret', extra: 1 },
          { hostId: 'gone', protocol: 'ssh', cwd: '/x' },
          { hostId: 'v', protocol: 'vnc', cwd: '/ignored' },
          { hostId: 'r', protocol: 'rdp' }
        ]
      }
    ]
  }
  const rec = validateRecord(JSON.parse(JSON.stringify(good)), ctx)
  const main = rec.windows[0]!
  check('validate: main window first', rec.windows.length === 2 && main.main && !rec.windows[1]!.main)
  check('validate: a deleted host is dropped and the indexes follow', main.tabs.map((x) => x.hostId).join() === 'a,v,r' && main.active === 1 && JSON.stringify(main.shown) === '[0,1]', main)
  check('validate: split, cwd and files kept', main.split === 'cols2' && main.tabs[0]!.cwd === '/tmp/a b' && JSON.stringify(main.tabs[0]!.files) === '{"open":true,"cwd":"/home/u"}')
  check('validate: unknown fields dropped', JSON.stringify(rec).includes('secret') === false && JSON.stringify(rec).includes('password') === false && !('extra' in main.tabs[0]!))
  check('validate: a folder only for SSH tabs', main.tabs[1]!.cwd === undefined)
  check('validate: detached bounds put on a visible display', JSON.stringify(rec.windows[1]!.bounds) === JSON.stringify({ x: 1020, y: 440, width: 900, height: 600 }) && rec.windows[1]!.maximized, rec.windows[1]!.bounds)
  check('validate: temporary count kept', rec.temporary === 2 && tabCount(rec) === 4)
  const bad = (change: (r: any) => void): SessionRecord => {
    const r = JSON.parse(JSON.stringify(good))
    change(r)
    return validateRecord(r, ctx)
  }
  check('validate: unknown split dropped', bad((r) => (r.windows[1].split = 'grid9')).windows[0]!.split === undefined)
  check('validate: all five splits accepted', SPLITS.every((s) => bad((r) => (r.windows[1].split = s)).windows[0]!.split === s))
  check('validate: path with a control character dropped', bad((r) => (r.windows[1].tabs[0].cwd = '/tmp/a\nb')).windows[0]!.tabs[0]!.cwd === undefined)
  check('validate: path with ESC dropped', bad((r) => (r.windows[1].tabs[0].cwd = '/tmp/\x1b[31m')).windows[0]!.tabs[0]!.cwd === undefined)
  check('validate: path over 4096 dropped', bad((r) => (r.windows[1].tabs[0].cwd = '/' + 'a'.repeat(4096))).windows[0]!.tabs[0]!.cwd === undefined)
  check('validate: path of 4096 kept', bad((r) => (r.windows[1].tabs[0].cwd = '/' + 'a'.repeat(4095))).windows[0]!.tabs[0]!.cwd?.length === 4096)
  check('validate: relative path dropped', bad((r) => (r.windows[1].tabs[0].cwd = 'tmp')).windows[0]!.tabs[0]!.cwd === undefined)
  check('validate: path that is not a string dropped', bad((r) => (r.windows[1].tabs[0].cwd = { a: 1 })).windows[0]!.tabs[0]!.cwd === undefined)
  check('validate: files cwd checked too', bad((r) => (r.windows[1].tabs[0].files.cwd = '/x\ty\u0000')).windows[0]!.tabs[0]!.files?.cwd === undefined)
  check('validate: bad bounds ignored', bad((r) => (r.windows[1].bounds = { x: 'a', y: 0, width: 900, height: 600 })).windows[0]!.bounds === undefined)
  check('validate: NaN-like bounds ignored', bad((r) => (r.windows[1].bounds = { x: null, y: 0, width: 900, height: 600 })).windows[0]!.bounds === undefined)
  check('validate: a detached window whose hosts are gone is dropped', bad((r) => (r.windows[0].tabs[0].hostId = 'gone')).windows.length === 1)
  check('validate: the main window is kept without tabs (its bounds)', bad((r) => (r.windows[1].tabs = [])).windows.some((w) => w.main))
  check('validate: two main windows: the second is detached', bad((r) => (r.windows[0].main = true)).windows.filter((w) => w.main).length === 1)
  check('validate: unknown protocol string drops the tab', bad((r) => (r.windows[1].tabs[0].protocol = 'gopher')).windows[0]!.tabs.length === 2)
  check('validate: not a record', [null, 5, 'x', [], {}, { version: 2, windows: [] }, { version: 1 }, { version: 1, windows: 'x' }].every((v) => validateRecord(v, ctx).windows.length === 0))
  check('validate: too many windows and tabs are cut', (() => {
    const many = { version: 1, windows: Array.from({ length: 40 }, () => ({ main: false, tabs: Array.from({ length: 200 }, () => ({ hostId: 'a', protocol: 'ssh' })) })) }
    const r = validateRecord(many, ctx)
    return r.windows.length === MAX_WINDOWS && r.windows.every((w) => w.tabs.length === MAX_TABS_PER_WINDOW)
  })())
  check('validate: temporary count is a number in range', validateRecord({ version: 1, windows: [], temporary: -5 }, ctx).temporary === 0 && validateRecord({ version: 1, windows: [], temporary: 'x' }, ctx).temporary === 0 && validateRecord({ version: 1, windows: [], temporary: 1e9 }, ctx).temporary === 9999)
  check('validate: output is plain JSON that validates to itself', JSON.stringify(validateRecord(JSON.parse(JSON.stringify(rec)), ctx)) === JSON.stringify(rec))

  // What a window's page reports, and the record built from the windows.
  const report = tidyReport({
    tabs: [
      { id: 't1', hostId: 'a', protocol: 'ssh', temporary: false, cwd: '/srv', files: { open: true, cwd: '' }, typed: 'x' },
      { id: 't2', hostId: 'q', protocol: 'ssh', temporary: true },
      { id: 't3', hostId: 'b', protocol: 'ssh', temporary: false, cwd: '/bad\npath' },
      { id: 5, hostId: 'a' }
    ],
    active: 't3',
    shown: ['t2', 't3', 't1'],
    split: 'rows2'
  })!
  check('report: bad entries dropped, cwd checked', report.tabs.length === 3 && report.tabs[0]!.cwd === '/srv' && report.tabs[2]!.cwd === undefined && !('typed' in report.tabs[0]!))
  check('report: empty folder of the file panel is not kept', JSON.stringify(report.tabs[0]!.files) === '{"open":true}')
  check('report: junk is not a report', tidyReport(null) === undefined && tidyReport({ tabs: 'x' }) === undefined)
  const built = buildRecord([
    { main: true, report, bounds: { x: 1, y: 2, width: 1000, height: 700 }, maximized: false },
    { main: false, report: { tabs: [{ id: 'd1', hostId: 'q', protocol: 'ssh', temporary: true }], shown: [] }, maximized: false },
    { main: false, report: { tabs: [{ id: 'd2', hostId: 'b', protocol: 'vnc', temporary: false }], active: 'd2', shown: ['d2'] }, bounds: { x: 3, y: 4, width: 800, height: 600 }, maximized: true }
  ])
  check('build: quick-connect tabs are counted, not stored', built.temporary === 2 && !JSON.stringify(built).includes('"q"'))
  check('build: indexes follow the stored tabs', built.windows[0]!.tabs.length === 2 && built.windows[0]!.active === 1 && JSON.stringify(built.windows[0]!.shown) === '[1,0]' && built.windows[0]!.split === 'rows2', built.windows[0])
  check('build: a detached window with only quick-connect tabs is left out; the other is kept with its bounds', built.windows.length === 2 && built.windows[1]!.maximized && built.windows[1]!.bounds?.x === 3 && !built.windows[1]!.split)
  check('build: nothing open leaves just the main window', JSON.stringify(buildRecord([{ main: true, maximized: false }])) === JSON.stringify({ version: 1, windows: [{ main: true, maximized: false, tabs: [] }], temporary: 0 }))
  check('build: nothing in it is offered next time', tabCount(buildRecord([{ main: true, maximized: false }])) === 0)
  check('build: validates', JSON.stringify(validateRecord(built, { hostProtocol: (id) => (id === 'vnc-host' ? 'vnc' : known[id]), areas: [screen1] }).windows[0]!.tabs.map((x) => x.hostId)) === '["a","b"]')
  check('constants: the cd wait is a short pause with a cap', CD_QUIET_MS === 600 && CD_MAX_WAIT_MS === 10000 && RESTORE_STEP_MS === 20000)
  check('restore modes', isRestoreMode('ask') && isRestoreMode('always') && isRestoreMode('never') && !isRestoreMode('yes') && !isRestoreMode(undefined))
}

// ---------------------------------------------------------------- "Run after login" (src/shared/after-login.ts)
{
  const twenty = Array.from({ length: 20 }, () => 'x').join('\n')
  check('tidy: plain lines are kept as they are', tidyLoginCommand('cd /srv\nls -la') === 'cd /srv\nls -la')
  check('tidy: CRLF and CR become a line feed', tidyLoginCommand('a\r\nb\rc') === 'a\nb\nc')
  check('tidy: leading and trailing blanks of a line are kept', tidyLoginCommand('  indented  \nx') === '  indented  \nx')
  check('tidy: trailing blank lines go, blank lines in the middle stay', tidyLoginCommand('a\n\nb\n\n  \n') === 'a\n\nb')
  check('tidy: nothing but blanks is nothing', tidyLoginCommand('') === undefined && tidyLoginCommand(' \n\r\n  ') === undefined && tidyLoginCommand(undefined) === undefined && tidyLoginCommand(42) === undefined && tidyLoginCommand(null) === undefined)
  check('tidy: control characters are stripped', tidyLoginCommand('a\u0000b\u001bc\td\u007fe\nf') === 'abcde\nf')
  check('tidy: more than 20 lines are cut to 20', tidyLoginCommand(Array.from({ length: 30 }, (_, i) => 'l' + i).join('\n'))!.split('\n').length === LOGIN_MAX_LINES)
  check('tidy: more than 4096 characters are cut', tidyLoginCommand('x'.repeat(5000))!.length === LOGIN_MAX_CHARS)
  check('tidy: is idempotent', ['a\r\nb', 'x\n\ny', '  z  '].every((v) => tidyLoginCommand(tidyLoginCommand(v)) === tidyLoginCommand(v)))

  check('problem: ok values', loginCommandProblem(undefined) === null && loginCommandProblem('') === null && loginCommandProblem('a\nb') === null && loginCommandProblem('a\r\nb\r\n') === null)
  check('problem: exactly 20 lines is fine, 21 is not', loginCommandProblem(twenty) === null && /20 lines/.test(loginCommandProblem(twenty + '\nx') ?? ''))
  check('problem: trailing blank lines are not counted', loginCommandProblem(twenty + '\n\n\n') === null)
  check('problem: too long', /4096/.test(loginCommandProblem('x'.repeat(4097)) ?? '') && loginCommandProblem('x'.repeat(4096)) === null)
  check('problem: tab, escape and NUL are refused', ['a\tb', 'a\u001bb', 'a\u0000b'].every((v) => /control/.test(loginCommandProblem(v) ?? '')))
  check('problem: not text', loginCommandProblem(5) !== null && loginCommandProblem({}) !== null)

  check('lines: blank lines are skipped, the rest kept as typed', JSON.stringify(loginLines('a\n\n  b  \n \nc\n')) === JSON.stringify(['a', '  b  ', 'c']))
  check('lines: nothing', loginLines(undefined).length === 0 && loginLines('').length === 0 && loginLines('\n \n').length === 0)

  // The order a tab types after its prompt: the old folder first (a reopened tab), then the host's lines, each with Enter.
  const steps = afterLoginSteps(cdCommand('/srv/a b'), 'first\nsecond')
  check('steps: folder first, then each line with Enter', steps.length === 3 && steps[0]!.data === cdCommand('/srv/a b') && !steps[0]!.login && steps[1]!.data === 'first\r' && steps[2]!.data === 'second\r' && steps[1]!.login && steps[2]!.login, steps)
  check('steps: no folder and no lines is nothing', afterLoginSteps(undefined, undefined).length === 0 && afterLoginSteps(undefined, ' \n').length === 0)
  check('steps: only the folder, only the lines', afterLoginSteps(cdCommand('/tmp'), undefined).length === 1 && afterLoginSteps(undefined, 'ls').map((x) => x.data).join() === 'ls\r')
}

// ---------------------------------------------------------------- terminal colours, font, window colours, character sets (src/shared/look.ts, chrome.ts, charset.ts)
{
  const good = BUILTIN_SCHEMES[0]!.colors
  const bad = (change: Record<string, unknown>): unknown => ({ ...good, ...change })

  // Window colours: every built-in scheme gives readable text, and light schemes switch native controls to light.
  for (const s of BUILTIN_SCHEMES) {
    const { vars, scheme } = chromeColors(s.colors.background, s.colors.foreground)
    const surfaces = [vars['bg']!, vars['panel']!, vars['panel-2']!]
    check(`chrome ${s.id}: --bg is the terminal background`, vars['bg'] === s.colors.background)
    check(`chrome ${s.id}: text has contrast 4.5 on every surface`, surfaces.every((b) => contrast(vars['text']!, b) >= 4.5), surfaces.map((b) => contrast(vars['text']!, b).toFixed(2)))
    check(`chrome ${s.id}: dim text has contrast 3 on every surface`, surfaces.every((b) => contrast(vars['dim']!, b) >= 3), surfaces.map((b) => contrast(vars['dim']!, b).toFixed(2)))
    for (const name of ['accent', 'ok', 'warn', 'bad', 'macro', 'multi'])
      check(`chrome ${s.id}: ${name} has contrast 3`, surfaces.every((b) => contrast(vars[name]!, b) >= 3), contrast(vars[name]!, vars['bg']!).toFixed(2))
    check(`chrome ${s.id}: text on the accent button reads`, contrast(vars['on-accent']!, vars['accent']!) >= 4.5, contrast(vars['on-accent']!, vars['accent']!).toFixed(2))
    check(`chrome ${s.id}: panels step away from the background`, vars['panel'] !== vars['bg'] && vars['panel-2'] !== vars['panel'] && vars['line'] !== vars['bg'])
    check(`chrome ${s.id}: colour-scheme follows the background`, scheme === (s.id === 'light' || s.id === 'onehalflight' ? 'light' : 'dark'), scheme)
  }
  // A scheme whose foreground nearly equals its background is still made readable, and mid greys pick one side.
  const faint = chromeColors('#202020', '#262626')
  check('chrome: a foreground too close to the background is pushed until it reads', contrast(faint.vars['text']!, '#202020') >= 4.5 && faint.scheme === 'dark')
  check('chrome: the same on a light background', contrast(chromeColors('#f0f0f0', '#eaeaea').vars['text']!, '#f0f0f0') >= 4.5)
  check('chrome: luminance and contrast of black and white', luminance('#000000') === 0 && luminance('#ffffff') === 1 && Math.round(contrast('#000000', '#ffffff')) === 21)
  check('chrome: mix', mix('#000000', '#ffffff', 0.5) === '#808080' && mix('#102030', '#102030', 0.7) === '#102030' && rgbToHex(hexToRgb('#a1b2c3')) === '#a1b2c3')

  // The built-in schemes: ids kept, 16 colours each, the old four first.
  check('schemes: the four old ids are kept, in order', BUILTIN_SCHEMES.slice(0, 4).map((s) => s.id).join() === 'dark,black,solarized,light')
  check('schemes: the five new ones are there', ['campbell', 'tango', 'dracula', 'gruvbox', 'onehalflight'].every((id) => BUILTIN_SCHEMES.some((s) => s.id === id)))
  check('schemes: every built-in scheme is a valid whole set', BUILTIN_SCHEMES.every((s) => tidyColors(s.colors) !== undefined && s.colors.ansi.length === 16))
  check('schemes: ids and labels are unique', new Set(BUILTIN_SCHEMES.map((s) => s.id)).size === BUILTIN_SCHEMES.length && new Set(BUILTIN_SCHEMES.map((s) => s.label)).size === BUILTIN_SCHEMES.length)
  check('schemes: the old dark scheme keeps its colours', good.background === '#14161b' && good.foreground === '#d7dae0' && good.selection === '#3a5f95')

  // What a host file may hold: a whole valid set or nothing.
  check('colors: a valid set is kept', JSON.stringify(tidyColors(good)) === JSON.stringify(good))
  check('colors: upper case hex is made lower case', tidyColors(bad({ background: '#ABCDEF' }))?.background === '#abcdef')
  check('colors: not an object', tidyColors(undefined) === undefined && tidyColors(null) === undefined && tidyColors('dark') === undefined && tidyColors(5) === undefined && tidyColors([]) === undefined)
  for (const [what, change] of [
    ['short hex', { background: '#fff' }],
    ['no hash', { foreground: 'd7dae0' }],
    ['a colour name', { cursor: 'red' }],
    ['css function', { selection: 'rgb(1,2,3)' }],
    ['hex with a letter past f', { background: '#14161g' }],
    ['8 digits', { background: '#14161bff' }],
    ['a number', { background: 0x14161b }],
    ['injection', { background: '#000000;}body{display:none' }],
    ['15 colours', { ansi: good.ansi.slice(0, 15) }],
    ['17 colours', { ansi: [...good.ansi, '#000000'] }],
    ['one bad colour of 16', { ansi: good.ansi.map((c, i) => (i === 9 ? 'nope' : c)) }],
    ['ansi not a list', { ansi: 'x' }],
    ['unknown cursor type', { cursorStyle: 'beam' }],
    ['cursor type in capitals', { cursorStyle: 'Block' }],
    ['blink as text', { cursorBlink: 'true' }],
    ['bold-bright as number', { boldBright: 1 }],
    ['missing blink', { cursorBlink: undefined }]
  ] as [string, Record<string, unknown>][])
    check(`colors: ${what} drops the whole set`, tidyColors(bad(change)) === undefined)

  const font = { ...DEFAULT_FONT }
  const badFont = (change: Record<string, unknown>): unknown => ({ ...font, ...change })
  check('font: a valid set is kept', JSON.stringify(tidyFont(font)) === JSON.stringify(font) && tidyFont(badFont({ family: ' Fira Code ', charset: 'iso-8859-15', fixed: true, cols: 132, rows: 43 }))?.family === 'Fira Code')
  for (const [what, change] of [
    ['empty family', { family: '  ' }],
    ['quote in the family', { family: "Mono'; x" }],
    ['braces in the family', { family: 'a{b}' }],
    ['family too long', { family: 'x'.repeat(81) }],
    ['family not text', { family: 7 }],
    ['size too small', { size: 7 }],
    ['size too big', { size: 41 }],
    ['size fractional', { size: 12.5 }],
    ['size as text', { size: '14' }],
    ['unknown charset', { charset: 'koi8-r' }],
    ['charset in capitals', { charset: 'UTF-8' }],
    ['cols too few', { cols: 19 }],
    ['cols too many', { cols: 501 }],
    ['rows too few', { rows: 4 }],
    ['rows too many', { rows: 201 }],
    ['bold as text', { bold: 'yes' }],
    ['ligatures missing', { ligatures: undefined }],
    ['fixed as number', { fixed: 1 }]
  ] as [string, Record<string, unknown>][])
    check(`font: ${what} drops the whole set`, tidyFont(badFont(change)) === undefined)
  check('font: the limits themselves are fine', tidyFont(badFont({ size: 8, cols: 20, rows: 5 })) !== undefined && tidyFont(badFont({ size: 40, cols: 500, rows: 200 })) !== undefined)
  check('font: not an object', tidyFont(undefined) === undefined && tidyFont('Consolas') === undefined && tidyFont([]) === undefined)
  check('family: names with spaces and digits are fine', tidyFamily('Cascadia Code PL') === 'Cascadia Code PL' && tidyFamily('IBM Plex Mono 2') === 'IBM Plex Mono 2' && tidyFamily('a\u0007b') === undefined)

  // Settings migration: 0.14 and before saved a scheme id, the cursor, the font family and size.
  const dark = BUILTIN_SCHEMES[0]!.colors
  const solar = BUILTIN_SCHEMES.find((s) => s.id === 'solarized')!.colors
  const moved = savedColors({ theme: 'solarized', cursorStyle: 'bar', cursorBlink: false, fontFamily: 'Consolas', fontSize: 18 })
  check('migrate: the old theme id becomes its scheme', moved.background === solar.background && moved.ansi.join() === solar.ansi.join())
  check('migrate: the old cursor settings are kept', moved.cursorStyle === 'bar' && moved.cursorBlink === false)
  check('migrate: an old light theme', savedColors({ theme: 'light' }).background === '#ffffff')
  check('migrate: black', savedColors({ theme: 'black' }).background === '#000000')
  check('migrate: an unknown or missing theme is Dark', sameColors(savedColors({ theme: 'nope' }), dark) && sameColors(savedColors({}), dark))
  check('migrate: bad cursor values fall back to the scheme', savedColors({ theme: 'dark', cursorStyle: 'x', cursorBlink: 'no' }).cursorStyle === 'block')
  check('migrate: new colours win over the old fields', savedColors({ colors: solar, theme: 'light' }).background === solar.background)
  check('migrate: new colours that are not valid fall back to the old fields', savedColors({ colors: { ...solar, ansi: [] }, theme: 'light' }).background === '#ffffff')
  check('migrate: the result is a copy, never the built-in object', savedColors({ theme: 'dark' }) !== dark && savedColors({ theme: 'dark' }).ansi !== dark.ansi)

  // Schemes of the user.
  const mine = { name: 'Mine', colors: solar }
  check('user schemes: a good list is kept', tidyUserSchemes([mine]).length === 1)
  check('user schemes: not a list', tidyUserSchemes(undefined).length === 0 && tidyUserSchemes({}).length === 0)
  check('user schemes: bad colours, empty, long, control or built-in names and repeats (any case) are dropped', tidyUserSchemes([{ name: 'x', colors: { ...solar, ansi: [] } }, { name: ' ', colors: solar }, { name: 'n'.repeat(41), colors: solar }, { name: 'a\u0001', colors: solar }, { name: 'dracula', colors: solar }, mine, { name: 'MINE', colors: dark }, null, 5]).map((s) => s.name).join() === 'Mine')
  check('user schemes: name problems', schemeNameProblem('') !== null && schemeNameProblem('Light') !== null && schemeNameProblem('My scheme') === null)
  check('scheme of: a built-in set, a user set, a custom set', schemeOf(dark, [])?.label === 'Dark' && schemeOf(solar, [mine])?.id === 'solarized' && schemeOf({ ...dark, background: '#010203' }, [])?.id === undefined && schemeOf({ ...dark, background: '#010203' }, [{ name: 'Mine', colors: { ...dark, background: '#010203' } }])?.id === 'user:Mine')
  check('summary: font and scheme in one line', lookSummary({ family: 'Cascadia Mono', size: 14 }, dark, []) === 'Cascadia Mono 14, Dark' && lookSummary({ family: 'Consolas', size: 11 }, { ...dark, foreground: '#010101' }, []) === 'Consolas 11, custom colours')
  check('same colours / same font', sameColors(dark, { ...dark, ansi: [...dark.ansi] }) && !sameColors(dark, { ...dark, cursorBlink: false }) && sameFont(font, { ...font }) && !sameFont(font, { ...font, cols: 81 }))

  // Character sets: every byte round-trips, the known characters are right, and what cannot be held becomes "?".
  const all = Uint8Array.from({ length: 256 }, (_, i) => i)
  for (const cs of ['iso-8859-1', 'iso-8859-15', 'windows-1252'] as const) {
    const text = decodeBytes(cs, all)
    check(`charset ${cs}: 256 bytes are 256 characters`, text.length === 256)
    check(`charset ${cs}: every byte survives decode and encode`, Buffer.from(encodeText(cs, text)).equals(Buffer.from(all)))
    check(`charset ${cs}: ASCII is ASCII`, decodeBytes(cs, Buffer.from('plain text 123\r\n\x1b[0m')) === 'plain text 123\r\n\x1b[0m' && Buffer.from(encodeText(cs, 'ls -la\r')).toString() === 'ls -la\r')
  }
  check('charset latin1: 0xE9 is e-acute and back', decodeBytes('iso-8859-1', Uint8Array.of(0xe9)) === 'é' && encodeText('iso-8859-1', 'é')[0] === 0xe9)
  check('charset latin1: euro and CJK become ?', Buffer.from(encodeText('iso-8859-1', '€日')).toString('latin1') === '??')
  check('charset latin1: bytes 0x80-0x9F are controls', decodeBytes('iso-8859-1', Uint8Array.of(0x80, 0x99)) === '\u0080\u0099')
  check('charset latin9: 0xA4 is the euro sign, the currency sign cannot be sent', decodeBytes('iso-8859-15', Uint8Array.of(0xa4)) === '€' && encodeText('iso-8859-15', '€')[0] === 0xa4 && encodeText('iso-8859-15', '¤')[0] === 0x3f)
  check('charset latin9: the eight changed places', decodeBytes('iso-8859-15', Uint8Array.of(0xa6, 0xa8, 0xb4, 0xb8, 0xbc, 0xbd, 0xbe)) === 'ŠšŽžŒœŸ')
  check('charset latin9: the rest is Latin 1', decodeBytes('iso-8859-15', Uint8Array.of(0xe9, 0xfc, 0xdf)) === 'éüß')
  check('charset 1252: euro, quotes, dashes, trade mark', decodeBytes('windows-1252', Uint8Array.of(0x80, 0x93, 0x94, 0x96, 0x97, 0x99)) === '€“”–—™' && encodeText('windows-1252', '€™')[0] === 0x80 && encodeText('windows-1252', '€™')[1] === 0x99)
  check('charset 1252: A4 is the currency sign, as in Latin 1', decodeBytes('windows-1252', Uint8Array.of(0xa4, 0xe9)) === '¤é')
  check('charset: a character outside the BMP is one ?', Buffer.from(encodeText('iso-8859-1', 'a\u{1f600}b')).toString('latin1') === 'a?b' && Buffer.from(encodeText('windows-1252', '\u{1f600}')).length === 1)
  check('charset: text outside the set mixed with text inside', Buffer.from(encodeText('iso-8859-1', 'café → ok')).toString('latin1') === 'café ? ok')
  check('charset: empty input', encodeText('iso-8859-1', '').length === 0 && decodeBytes('windows-1252', new Uint8Array()) === '')
  check('charset: a big chunk is decoded', decodeBytes('iso-8859-1', new Uint8Array(300000).fill(0xe9)).length === 300000)
  check('charset utf-8: bytes and text are UTF-8', decodeBytes('utf-8', Buffer.from('héllo €')) === 'héllo €' && Buffer.from(encodeText('utf-8', '€')).equals(Buffer.from([0xe2, 0x82, 0xac])))
  check('charset: names', isCharset('utf-8') && isCharset('iso-8859-15') && !isCharset('UTF-8') && !isCharset(undefined) && !isCharset('latin1') && CHARSETS.length === 4 && DEFAULT_CHARSET === 'utf-8')
}

// ---------------------------------------------------------------- toolbar size, icon size, menu font (src/shared/bar-size.ts)
{
  check('bar: sizes', TOOLBAR_SIZES.join() === 'small,medium,large' && isToolbarSize('large') && !isToolbarSize('huge') && !isToolbarSize(undefined) && !isToolbarSize(2))
  check('bar: icon size keeps the offered sizes', ICON_SIZES.every((n) => tidyIconSize(n) === n))
  check('bar: icon size unknown gives the default (16)', [15, 0, -4, 33, 16.5, '20', null, undefined, NaN].every((v) => tidyIconSize(v) === DEFAULT_ICON) && DEFAULT_ICON === 16)
  check('bar: menu font is kept inside 11-20 and rounded', tidyMenuFont(5) === 11 && tidyMenuFont(99) === 20 && tidyMenuFont(14.4) === 14 && tidyMenuFont(15.5) === 16 && tidyMenuFont(11) === 11 && tidyMenuFont(20) === 20)
  check('bar: menu font that is no number gives the default (13)', [undefined, null, '15', NaN, Infinity].every((v) => tidyMenuFont(v) === DEFAULT_MENU_FONT) && DEFAULT_MENU_FONT === 13)
  const [s, m, l] = TOOLBAR_SIZES.map((t) => barVars(t, 16, 13))
  check('bar: Medium is the look of before (34 / 26 / 7 px, 16 px icons, 13 px menus)', m!['tb-h'] === '34px' && m!['tb-btn-h'] === '26px' && m!['tb-pad'] === '7px' && m!['icon'] === '16px' && m!['menu-font'] === '13px' && m!['menu-hint'] === '11px')
  check('bar: Small < Medium < Large in every measure', ['tb-h', 'tb-btn-h', 'tb-pad', 'tab-pad-y', 'tb-label'].every((k) => parseInt(s![k]!) < parseInt(m![k]!) && parseInt(m![k]!) < parseInt(l![k]!)))
  check('bar: icon and menu font follow the choice, the hint is 2 px smaller but never under 10', barVars('small', 32, 20)['icon'] === '32px' && barVars('small', 32, 20)['menu-font'] === '20px' && barVars('small', 32, 20)['menu-hint'] === '18px' && barVars('small', 14, 11)['menu-hint'] === '10px')
}

// ---------------------------------------------------------------- tab titles (src/shared/tab-title.ts, and the title in the session record)
{
  check('title: trimmed', tidyTabTitle('  web 1  ') === 'web 1' && tidyTabTitle('\t a b \n') === 'a b')
  check('title: control characters removed (line breaks, tab, ESC, NUL, DEL, C1)', tidyTabTitle('a\u0000b\u0001c\td\ne\rf\u001bg\u007fh\u0085i') === 'abcdefghi')
  check('title: inner spaces and text kept', tidyTabTitle('Prod - db (eu)  2') === 'Prod - db (eu)  2' && tidyTabTitle('Ünï ✓ 日本') === 'Ünï ✓ 日本')
  check('title: exactly 80 kept, 81 cut to 80', tidyTabTitle('x'.repeat(80)).length === 80 && tidyTabTitle('x'.repeat(81)) === 'x'.repeat(80) && TAB_TITLE_MAX === 80)
  check('title: cut by characters, an emoji is never split', Array.from(tidyTabTitle('\u{1F600}'.repeat(100))).length === 80 && Array.from(tidyTabTitle('\u{1F600}'.repeat(100))).every((c) => c === '\u{1F600}'))
  check('title: spaces at the cut are trimmed', tidyTabTitle('x'.repeat(79) + '   y') === 'x'.repeat(79))
  check('title: blank or not text gives empty', ['', '   ', '\u0001\u0002', undefined, null, 5, {}, ['a']].every((v) => tidyTabTitle(v) === ''))
  check('title: order is hand-set, host title, host name', tabTitleOf('Mine', { name: 'srv', tabTitle: 'Prod' }) === 'Mine' && tabTitleOf(undefined, { name: 'srv', tabTitle: 'Prod' }) === 'Prod' && tabTitleOf(undefined, { name: 'srv' }) === 'srv')
  check('title: empty or blank levels are skipped', tabTitleOf('  ', { name: 'srv', tabTitle: ' Prod ' }) === 'Prod' && tabTitleOf('', { name: 'srv', tabTitle: '\n' }) === 'srv' && tabTitleOf(null, { name: 'srv', tabTitle: '' }) === 'srv')
  check('title: a hand-set title is cleaned too', tabTitleOf('a\u0001b', { name: 'srv' }) === 'ab')
  // What is stored for a host: the same tidy, and an empty result means "not set".
  const hostField = (v: unknown): string | undefined => tidyTabTitle(v) || undefined
  check('host field: cleaned, cut, empty means not set', hostField('  Prod\u0001 web ') === 'Prod web' && hostField('y'.repeat(200)) === 'y'.repeat(80) && hostField('   ') === undefined && hostField(undefined) === undefined && hostField(7) === undefined)

  // In the session record.
  const tctx: ValidateContext = { hostProtocol: (id) => (id === 'a' ? 'ssh' : id === 'v' ? 'vnc' : id === 'r' ? 'rdp' : undefined), areas: [{ x: 0, y: 0, width: 1920, height: 1040 }] }
  const withTitles = {
    version: 1,
    windows: [
      {
        main: true,
        maximized: false,
        tabs: [
          { hostId: 'a', protocol: 'ssh', title: '  Web\u0001 one ' },
          { hostId: 'v', protocol: 'vnc', title: 'Desk' },
          { hostId: 'r', protocol: 'rdp', title: 'z'.repeat(200) },
          { hostId: 'a', protocol: 'ssh', title: 12 },
          { hostId: 'a', protocol: 'ssh', title: '\u0001 ' },
          { hostId: 'a', protocol: 'ssh' }
        ]
      }
    ]
  }
  const kept = validateRecord(JSON.parse(JSON.stringify(withTitles)), tctx).windows[0]!.tabs
  check('record: titles kept for every protocol and cleaned', kept[0]!.title === 'Web one' && kept[1]!.title === 'Desk' && kept[2]!.title === 'z'.repeat(80))
  check('record: a title that is no text or empty after cleaning is left out', !('title' in kept[3]!) && !('title' in kept[4]!) && !('title' in kept[5]!))
  check('record: titles survive being validated again', JSON.stringify(validateRecord(JSON.parse(JSON.stringify({ version: 1, windows: [{ main: true, maximized: false, tabs: kept }] })), tctx).windows[0]!.tabs) === JSON.stringify(kept))
  const rep = tidyReport({
    tabs: [
      { id: 't1', hostId: 'a', protocol: 'ssh', temporary: false, title: ' Mine\u0007 ' },
      { id: 't2', hostId: 'a', protocol: 'ssh', temporary: false, title: 'q'.repeat(300) },
      { id: 't3', hostId: 'a', protocol: 'ssh', temporary: false, title: { x: 1 } },
      { id: 't4', hostId: 'a', protocol: 'ssh', temporary: false }
    ],
    shown: []
  })!
  check('report: titles cleaned like the record, bad ones left out', rep.tabs[0]!.title === 'Mine' && rep.tabs[1]!.title === 'q'.repeat(80) && !('title' in rep.tabs[2]!) && !('title' in rep.tabs[3]!))
  const rebuilt = buildRecord([{ main: true, report: rep, maximized: false }])
  check('record built from a report carries the titles (and none where there is none)', rebuilt.windows[0]!.tabs[0]!.title === 'Mine' && !('title' in rebuilt.windows[0]!.tabs[3]!) && Object.keys(rebuilt.windows[0]!.tabs[3]!).sort().join() === 'hostId,protocol')
}

// ---- 0.18.0: the file panel's sort and what it shows, the dragged sizes, the split sizes in the session record
{
  const E = (name: string, dir: boolean, size = 0, mtime = 0) => ({ name, dir, size, mtime })
  const names = (spec: SortSpec, list: ReturnType<typeof E>[]): string => sortEntries(list, spec).map((e) => e.name).join(',')
  const list = [E('file10.txt', false, 10, 300), E('File2.txt', false, 2048, 100), E('alpha.txt', false, 600, 200), E('Beta.txt', false, 3145728, 50), E('zdir', true, 4096, 70), E('adir', true, 4096, 90), E('Mdir', true, 4096, 10)]
  check('sort: by name, folders first, case ignored, numbers by value', names(DEFAULT_SORT, list) === 'adir,Mdir,zdir,alpha.txt,Beta.txt,File2.txt,file10.txt')
  check('sort: name reversed keeps folders above files', names({ key: 'name', desc: true }, list) === 'zdir,Mdir,adir,file10.txt,File2.txt,Beta.txt,alpha.txt')
  check('sort: size ascending (folders by name)', names({ key: 'size', desc: false }, list) === 'adir,Mdir,zdir,file10.txt,alpha.txt,File2.txt,Beta.txt')
  check('sort: size descending (folders by name)', names({ key: 'size', desc: true }, list) === 'adir,Mdir,zdir,Beta.txt,File2.txt,alpha.txt,file10.txt')
  check('sort: modified ascending, each group on its own', names({ key: 'mtime', desc: false }, list) === 'Mdir,zdir,adir,Beta.txt,File2.txt,alpha.txt,file10.txt')
  check('sort: modified descending', names({ key: 'mtime', desc: true }, list) === 'adir,zdir,Mdir,file10.txt,alpha.txt,File2.txt,Beta.txt')
  const ties = [E('b', false, 5, 5), E('a', false, 5, 5), E('B', false, 5, 5), E('c', false, 1, 5)]
  check('sort: equal values fall back to the name, whichever way round (stable)', names({ key: 'size', desc: true }, ties) === 'a,B,b,c' && names({ key: 'size', desc: false }, ties) === 'c,a,B,b' && names({ key: 'mtime', desc: true }, ties) === 'a,B,b,c')
  check('sort: the same result whatever order the server lists in', names(DEFAULT_SORT, [...list].reverse()) === names(DEFAULT_SORT, list) && names({ key: 'size', desc: false }, [...list].reverse()) === names({ key: 'size', desc: false }, list))
  check('sort: the input is not changed', list[0]!.name === 'file10.txt' && sortEntries([], DEFAULT_SORT).length === 0)
  check('sort: unknown size or time counts as 0', names({ key: 'size', desc: false }, [E('b', false, NaN, 0), E('a', false, 5, 0)]) === 'b,a' && names({ key: 'mtime', desc: false }, [E('b', false, 0, NaN), E('a', false, 0, 3)]) === 'b,a')
  check('names: file2 before file10, case-insensitive, accents do not matter', compareNames('file2', 'file10') < 0 && compareNames('File2', 'file10') < 0 && compareNames('a', 'B') < 0 && compareNames('B', 'a') > 0 && compareNames('a', 'a') === 0 && compareNames('é', 'f') < 0)
  check('names: A and a are never equal (a stable order)', compareNames('A', 'a') !== 0 && compareNames('A', 'a') === -compareNames('a', 'A'))
  check('click on a header: the same column reverses, another starts ascending', JSON.stringify(nextSort(DEFAULT_SORT, 'name')) === '{"key":"name","desc":true}' && JSON.stringify(nextSort({ key: 'name', desc: true }, 'name')) === '{"key":"name","desc":false}' && JSON.stringify(nextSort({ key: 'name', desc: true }, 'size')) === '{"key":"size","desc":false}')
  check('saved sort: only known columns and a real true', JSON.stringify(tidySort('size', true)) === '{"key":"size","desc":true}' && JSON.stringify(tidySort('colour', 'yes')) === '{"key":"name","desc":false}' && isSortKey('mtime') && !isSortKey('Mtime') && !isSortKey(3))
  check('size: B, KB, MB, GB', formatSize(0) === '0 B' && formatSize(1023) === '1023 B' && formatSize(1024) === '1.0 KB' && formatSize(2048) === '2.0 KB' && formatSize(1536) === '1.5 KB' && formatSize(10 * 1024) === '10 KB' && formatSize(3 * 1024 * 1024) === '3.0 MB' && formatSize(5 * 1024 ** 3) === '5.0 GB' && formatSize(2 * 1024 ** 4) === '2.0 TB')
  check('size: nonsense gives 0 B', formatSize(NaN) === '0 B' && formatSize(-5) === '0 B' && formatSize(Infinity) === '0 B')
  check('modified: local YYYY-MM-DD HH:MM', formatModified(new Date(2026, 10, 25, 9, 5).getTime() / 1000) === '2026-11-25 09:05' && formatModified(new Date(2026, 0, 1, 0, 0).getTime() / 1000) === '2026-01-01 00:00' && formatModified(new Date(2025, 11, 31, 23, 59, 59).getTime() / 1000) === '2025-12-31 23:59')
  check('modified: no time known gives nothing', formatModified(0) === '' && formatModified(NaN) === '' && formatModified(-1) === '' && formatModified(1e20) === '')

  // widths
  check('host list width: 160 px to half the window', clampHostsWidth(50, 1280) === HOSTS_MIN && clampHostsWidth(300, 1280) === 300 && clampHostsWidth(9999, 1280) === 640 && clampHostsWidth(240.4, 1000) === 240)
  check('host list width: a tiny window keeps the minimum', clampHostsWidth(240, 200) === HOSTS_MIN)
  check('file panel width: 180 px to 60 % of the area', clampFilesWidth(10, 1000) === FILES_MIN && clampFilesWidth(400, 1000) === 400 && clampFilesWidth(9999, 1000) === 600 && clampFilesWidth(300, 250) === FILES_MIN)
  check('saved widths: numbers in range, the rest is the default', tidyWidth(300, FILES_MIN, FILES_DEFAULT) === 300 && tidyWidth(50, FILES_MIN, FILES_DEFAULT) === FILES_MIN && tidyWidth(1e9, FILES_MIN, FILES_DEFAULT) === 4000 && tidyWidth('300', FILES_MIN, FILES_DEFAULT) === FILES_DEFAULT && tidyWidth(NaN, HOSTS_MIN, HOSTS_DEFAULT) === HOSTS_DEFAULT && tidyWidth(undefined, HOSTS_MIN, HOSTS_DEFAULT) === HOSTS_DEFAULT && tidyWidth(200.6, HOSTS_MIN, HOSTS_DEFAULT) === 201)

  // split sizes
  const [d1, d2] = DEFAULT_SPLIT.col3
  check('split sizes: the default is the middle', DEFAULT_SPLIT.col === 0.5 && DEFAULT_SPLIT.row === 0.5 && sameSplitSizes(tidySplitSizes(undefined), DEFAULT_SPLIT) && sameSplitSizes(tidySplitSizes(null), DEFAULT_SPLIT))
  const sane = tidySplitSizes({ col: 0.3, row: 0.7, col3: [0.2, 0.6] })
  check('split sizes: good values are kept', sane.col === 0.3 && sane.row === 0.7 && sane.col3[0] === 0.2 && sane.col3[1] === 0.6)
  check('split sizes: a bad part goes back to its default, the rest stays', JSON.stringify(tidySplitSizes({ col: 0.05, row: 0.4, col3: [0.5, 0.55] })) === JSON.stringify({ col: 0.5, row: 0.4, col3: [d1, d2] }) && JSON.stringify(tidySplitSizes({ col: 'x', row: NaN, col3: 'no' })) === JSON.stringify(DEFAULT_SPLIT) && tidySplitSizes({ col: 0.97 }).col === 0.5 && tidySplitSizes([1, 2]).col === 0.5 && tidySplitSizes({ col3: [0.2, 0.9] }).col3[1] === d2)
  check('split sizes: rounded to 4 places', tidySplitSizes({ col: 0.123456789 }).col === 0.5 && tidySplitSizes({ col: 0.234567891 }).col === 0.2346)
  check('split lines of each layout', linesOf('single').join() === '' && linesOf('cols2').join() === 'col' && linesOf('rows2').join() === 'row' && linesOf('cols3').join() === 'col,col2' && linesOf('grid4').join() === 'col,row')
  check('move a line: kept 15 % from the edges', moveLine(DEFAULT_SPLIT, 'cols2', 'col', 0.01).col === MIN_PANE && moveLine(DEFAULT_SPLIT, 'cols2', 'col', 0.99).col === 1 - MIN_PANE && moveLine(DEFAULT_SPLIT, 'rows2', 'row', 0.3).row === 0.3 && moveLine(DEFAULT_SPLIT, 'grid4', 'row', 2).row === 1 - MIN_PANE && moveLine(DEFAULT_SPLIT, 'cols2', 'col', NaN).col === 0.5)
  const three = (a: number, b: number) => ({ ...DEFAULT_SPLIT, col3: [a, b] as [number, number] })
  check('move a line: in 3 columns the lines keep 15 % apart', moveLine(three(0.3, 0.6), 'cols3', 'col', 0.9).col3[0] === 0.45 && moveLine(three(0.3, 0.6), 'cols3', 'col2', 0.1).col3[1] === 0.45 && moveLine(three(0.3, 0.6), 'cols3', 'col2', 0.99).col3[1] === 0.85 && moveLine(three(0.3, 0.6), 'cols3', 'col', 0).col3[0] === MIN_PANE)
  check('move a line: only that line moves', JSON.stringify(moveLine(three(0.3, 0.6), 'cols3', 'col', 0.4)) === JSON.stringify({ col: 0.5, row: 0.5, col3: [0.4, 0.6] }) && JSON.stringify(moveLine({ col: 0.3, row: 0.6, col3: [0.2, 0.7] }, 'grid4', 'col', 0.4)) === JSON.stringify({ col: 0.4, row: 0.6, col3: [0.2, 0.7] }))
  check('move a line: the input is not changed', (() => { const s = three(0.3, 0.6); moveLine(s, 'cols3', 'col', 0.4); return s.col3[0] === 0.3 })())
  check('reset a line: 2 columns, rows, 3 columns', resetLine({ col: 0.3, row: 0.8, col3: [0.2, 0.9] }, 'cols2', 'col').col === 0.5 && resetLine({ col: 0.3, row: 0.8, col3: [0.2, 0.9] }, 'rows2', 'row').row === 0.5 && lineAt(resetLine(three(0.2, 0.7), 'cols3', 'col2'), 'cols3', 'col2') === d2 && lineAt(resetLine(three(0.2, 0.5), 'cols3', 'col'), 'cols3', 'col') === d1 && lineAt(resetLine(three(0.2, 0.4), 'cols3', 'col'), 'cols3', 'col') === 0.25)
  check('reset all three lines gives the default again', sameSplitSizes(resetLine(resetLine(resetLine({ col: 0.3, row: 0.8, col3: [0.2, 0.9] }, 'cols3', 'col2'), 'cols3', 'col'), 'grid4', 'row'), { col: 0.3, row: 0.5, col3: [d1, d2] }))
  check('line position', lineAt({ col: 0.4, row: 0.6, col3: [0.25, 0.7] }, 'cols2', 'col') === 0.4 && lineAt({ col: 0.4, row: 0.6, col3: [0.25, 0.7] }, 'grid4', 'row') === 0.6 && lineAt({ col: 0.4, row: 0.6, col3: [0.25, 0.7] }, 'cols3', 'col') === 0.25 && lineAt({ col: 0.4, row: 0.6, col3: [0.25, 0.7] }, 'cols3', 'col2') === 0.7)
  const tr = gridTracks({ col: 0.25, row: 0.6, col3: [0.2, 0.7] }, 'grid4')
  check('grid tracks: fractions of the free space', tr.columns === 'minmax(0, 250.0fr) minmax(0, 750.0fr)' && tr.rows === 'minmax(0, 600.0fr) minmax(0, 400.0fr)' && gridTracks(DEFAULT_SPLIT, 'cols3').columns.split(' minmax').length === 3 && gridTracks(DEFAULT_SPLIT, 'cols2').rows === 'minmax(0, 1000.0fr)' && gridTracks(DEFAULT_SPLIT, 'rows2').columns === 'minmax(0, 1000.0fr)')

  // in the session record and the page's report
  const sctx = { hostProtocol: (id: string): Protocol | undefined => (id === 'a' ? 'ssh' : undefined), areas: [{ x: 0, y: 0, width: 1920, height: 1040 }] }
  const rawRecord = (extra: Record<string, unknown>) => ({ version: 1, windows: [{ main: true, maximized: false, split: 'grid4', tabs: [{ hostId: 'a', protocol: 'ssh' }], ...extra }] })
  const sized = validateRecord(rawRecord({ sizes: { col: 0.3, row: 0.7, col3: [0.2, 0.6], junk: 1 } }), sctx).windows[0]!
  check('record: dragged sizes are kept, unknown fields dropped', JSON.stringify(sized.sizes) === JSON.stringify({ col: 0.3, row: 0.7, col3: [0.2, 0.6] }))
  check('record: sizes in their default places are not kept', validateRecord(rawRecord({ sizes: { col: 0.5, row: 0.5, col3: [d1, d2] } }), sctx).windows[0]!.sizes === undefined && validateRecord(rawRecord({}), sctx).windows[0]!.sizes === undefined)
  check('record: bad sizes are tidied part by part, nonsense is dropped', JSON.stringify(validateRecord(rawRecord({ sizes: { col: 3, row: 0.4 } }), sctx).windows[0]!.sizes) === JSON.stringify({ col: 0.5, row: 0.4, col3: [d1, d2] }) && ['x', 5, null, [1], true].every((v) => validateRecord(rawRecord({ sizes: v }), sctx).windows[0]!.sizes === undefined))
  const detachedRecord = validateRecord({ version: 1, windows: [{ main: true, maximized: false, tabs: [] }, { main: false, maximized: false, sizes: { col: 0.3 }, tabs: [{ hostId: 'a', protocol: 'ssh' }] }] }, sctx)
  check('record: only the main window has sizes', detachedRecord.windows.length === 2 && detachedRecord.windows.every((w) => w.sizes === undefined))
  check('record: sizes survive being validated again', JSON.stringify(validateRecord(JSON.parse(JSON.stringify({ version: 1, windows: [sized] })), sctx).windows[0]!.sizes) === JSON.stringify(sized.sizes))
  const rep = tidyReport({ tabs: [{ id: 't1', hostId: 'a', protocol: 'ssh', temporary: false }], shown: ['t1'], split: 'cols3', sizes: { col3: [0.25, 0.8], col: 'x', row: 9 } })!
  check('report: sizes tidied like the record', JSON.stringify(rep.sizes) === JSON.stringify({ col: 0.5, row: 0.5, col3: [0.25, 0.8] }) && tidyReport({ tabs: [], shown: [], sizes: { col: 0.5 } })!.sizes === undefined && tidyReport({ tabs: [], shown: [], sizes: 'big' })!.sizes === undefined)
  const built = buildRecord([{ main: true, report: rep, maximized: false }, { main: false, report: { tabs: [{ id: 't2', hostId: 'a', protocol: 'ssh', temporary: false }], shown: ['t2'], sizes: { col: 0.2, row: 0.5, col3: [0.25, 0.8] } }, maximized: false }])
  check('record built from reports: the main window carries the sizes, a detached one never', JSON.stringify(built.windows[0]!.sizes) === JSON.stringify(rep.sizes) && built.windows[1]!.sizes === undefined)
  check('record built without sizes has none', buildRecord([{ main: true, report: { tabs: [], shown: [] }, maximized: false }]).windows[0]!.sizes === undefined)
}

// ---- 0.19.0: panel colours (host list, file panel) and the colours of one tab
{
  check('panel colour: #rrggbb kept in lower case', tidyPanelColor('#AbCdEf') === '#abcdef' && tidyPanelColor('#000000') === '#000000')
  check('panel colour: empty, short, long, no hash, names, other types all mean "same as the window"', ['', '#fff', '#fffffff', 'ffffff', 'red', '#gggggg', ' #ffffff', '#ffffff ', 'rgb(1,2,3)', 5, null, undefined, {}, ['#ffffff'], true].every((v) => tidyPanelColor(v) === ''))
  const backgrounds = ['#ffffff', '#fafad2', '#f0f0f0', '#ffff00', '#00ffff', '#ff00ff', '#ff0000', '#00ff00', '#0000ff', '#808080', '#7f7f7f', '#777777', '#999999', '#bbbbbb', '#555555', '#000000', '#101820', '#203040', '#40302a', '#102a18', '#0000aa', '#ffa500', '#8b4513']
  const windowFg = ['#d7dae0', '#1f2328', '#ff00ff', '#808080']
  let worst = { text: 99, dim: 99, signal: 99, onAccent: 99 }
  let bad: string[] = []
  for (const bg of backgrounds) {
    for (const fg of windowFg) {
      const { vars, scheme } = panelColors(bg, fg)
      // The surfaces the panel paints: its own colour, the step above it (hover), and the input boxes in it.
      const surfaces = [vars['panel']!, vars['panel-2']!, vars['bg']!]
      const text = Math.min(...surfaces.map((b) => contrast(vars['text']!, b)))
      const dim = Math.min(...surfaces.map((b) => contrast(vars['dim']!, b)))
      const signal = Math.min(...['accent', 'ok', 'warn', 'bad', 'macro', 'multi'].flatMap((n) => surfaces.map((b) => contrast(vars[n]!, b))))
      const onAccent = contrast(vars['on-accent']!, vars['accent']!)
      worst = { text: Math.min(worst.text, text), dim: Math.min(worst.dim, dim), signal: Math.min(worst.signal, signal), onAccent: Math.min(worst.onAccent, onAccent) }
      if (vars['panel'] !== bg || text < 4.5 || dim < 3 || signal < 3 || onAccent < 4.5 || scheme !== (luminance(bg) > 0.179 ? 'light' : 'dark')) bad.push(`${bg}/${fg}`)
    }
  }
  check('panel colours: --panel is the chosen colour and text, dim text and signal colours keep their contrast on every surface, for light, dark, grey and saturated backgrounds', bad.length === 0, { bad, worst })
  const dark = panelColors('#203040', '#d7dae0').vars
  const light = panelColors('#fafad2', '#d7dae0').vars
  check('panel colours: a window foreground that reads on the panel is kept, one that does not is replaced', dark['text'] === '#d7dae0' && contrast(light['text']!, '#fafad2') >= 7 && light['text'] !== '#d7dae0')
  check('panel colours: lines and hover step away from the panel', dark['line'] !== dark['panel'] && dark['panel-2'] !== dark['panel'] && dark['bg'] !== dark['panel'])
  check('panel colours: the window own colours are untouched by asking for a panel', chromeColors('#14161b', '#d7dae0').vars['panel'] !== '#203040')

  // Colours given to one tab in the record: a whole set or nothing.
  const set = { ...BUILTIN_SCHEMES.find((x) => x.id === 'dracula')!.colors }
  const ctx19: ValidateContext = { hostProtocol: (id) => (id === 'a' ? 'ssh' : id === 'v' ? 'vnc' : undefined), areas: [{ x: 0, y: 0, width: 1920, height: 1040 }] }
  const rec19 = (colors: unknown, hostId = 'a', protocol = 'ssh') => validateRecord(JSON.parse(JSON.stringify({ version: 1, windows: [{ main: true, maximized: false, tabs: [{ hostId, protocol, colors }] }] })), ctx19).windows[0]!.tabs[0]!
  check('tab colours in the record: a whole set is kept as it is', JSON.stringify(rec19(set).colors) === JSON.stringify(set))
  check('tab colours in the record: upper case colours are lowered', rec19({ ...set, background: '#282A36' }).colors?.background === '#282a36')
  const brokenSets: unknown[] = [
    { ...set, background: 'red' }, { ...set, foreground: '#fff' }, { ...set, cursor: 5 }, { ...set, selection: undefined }, { ...set, ansi: set.ansi.slice(1) }, { ...set, ansi: [...set.ansi.slice(1), 'nope'] },
    { ...set, ansi: [...set.ansi, '#000000'] }, { ...set, cursorStyle: 'star' }, { ...set, cursorBlink: 'yes' }, { ...set, boldBright: 1 }, 'dracula', 5, [], null, true, { background: '#000000' }
  ]
  check('tab colours in the record: any wrong part drops the whole set (never guessed at)', brokenSets.every((c) => rec19(c).colors === undefined))
  check('tab colours in the record: unknown fields in the set are dropped', JSON.stringify(rec19({ ...set, junk: 'x', secret: 'y' }).colors) === JSON.stringify(set))
  check('tab colours in the record: only SSH tabs keep them', rec19(set, 'v', 'vnc').colors === undefined && !('colors' in rec19(undefined)))
  check('tab colours in the record: survive being validated again', (() => { const t = rec19(set); return JSON.stringify(validateRecord(JSON.parse(JSON.stringify({ version: 1, windows: [{ main: true, maximized: false, tabs: [t] }] })), ctx19).windows[0]!.tabs[0]) === JSON.stringify(t) })())
  const rep19 = tidyReport({
    tabs: [
      { id: 't1', hostId: 'a', protocol: 'ssh', temporary: false, colors: set },
      { id: 't2', hostId: 'a', protocol: 'ssh', temporary: false, colors: { ...set, background: 'x' } },
      { id: 't3', hostId: 'a', protocol: 'ssh', temporary: false },
      { id: 't4', hostId: 'v', protocol: 'vnc', temporary: false, colors: set }
    ],
    shown: []
  })!
  check('report: tab colours checked like the record', JSON.stringify(rep19.tabs[0]!.colors) === JSON.stringify(set) && rep19.tabs[1]!.colors === undefined && !('colors' in rep19.tabs[2]!) && rep19.tabs[3]!.colors === undefined)
  const built19 = buildRecord([{ main: true, report: rep19, maximized: false }])
  check('record built from a report carries the tab colours (and nothing where there are none)', JSON.stringify(built19.windows[0]!.tabs[0]!.colors) === JSON.stringify(set) && !('colors' in built19.windows[0]!.tabs[1]!) && Object.keys(built19.windows[0]!.tabs[2]!).sort().join() === 'hostId,protocol')
  check('tab colours: tidyColors gives the same set back for a stored one (the page re-checks it on a move, a copy and a restore)', JSON.stringify(tidyColors(JSON.parse(JSON.stringify(set)))) === JSON.stringify(set) && tidyColors({ ...set, ansi: 'x' }) === undefined)
}

// ---- Dockable panels (0.20.0): which side, and a floating rectangle that is always usable.
{
  const D = FILES_FLOAT_DEFAULT
  check('dock side: the three sides are kept, anything else is the fallback', tidyDockSide('left') === 'left' && tidyDockSide('right') === 'right' && tidyDockSide('float') === 'float' && ['top', '', 'LEFT', 5, null, undefined, {}, ['left']].every((v) => tidyDockSide(v) === 'left' && tidyDockSide(v, 'right') === 'right'))
  check('dock side: isDockSide', DOCK_SIDES.every(isDockSide) && !isDockSide('bottom') && !isDockSide(0))
  check('floating rectangle: a sane one is kept as it is', JSON.stringify(tidyFloatRect({ x: 10, y: 20, width: 300, height: 250 }, D)) === JSON.stringify({ x: 10, y: 20, width: 300, height: 250 }))
  check('floating rectangle: not an object (or missing parts) gives the default, part by part', JSON.stringify(tidyFloatRect(undefined, D)) === JSON.stringify(D) && JSON.stringify(tidyFloatRect(null, D)) === JSON.stringify(D) && JSON.stringify(tidyFloatRect('x', D)) === JSON.stringify(D) && JSON.stringify(tidyFloatRect([1, 2, 3, 4], D)) === JSON.stringify(D) && tidyFloatRect({ x: 5 }, D).y === D.y && tidyFloatRect({ x: 5 }, D).x === 5)
  const nan = tidyFloatRect({ x: NaN, y: Infinity, width: -Infinity, height: 'big' }, D)
  check('floating rectangle: NaN, infinity and text are the default', JSON.stringify(nan) === JSON.stringify(D))
  const small = tidyFloatRect({ x: 1, y: 1, width: 3, height: 0 }, D)
  check('floating rectangle: too small becomes the minimum', small.width === FLOAT_MIN_WIDTH && small.height === FLOAT_MIN_HEIGHT)
  const big = tidyFloatRect({ x: 99999, y: -50, width: 1e9, height: 1e9 }, D)
  check('floating rectangle: huge or negative values are limited, never negative', big.x <= 8000 && big.y === 0 && big.width <= 8000 && big.height <= 8000 && tidyFloatRect({ x: -5, y: -5 }, D).x === 0)
  check('floating rectangle: rounded to whole pixels', JSON.stringify(tidyFloatRect({ x: 10.6, y: 20.4, width: 300.5, height: 250.2 }, D)) === JSON.stringify({ x: 11, y: 20, width: 301, height: 250 }))
  const inside = (r: { x: number; y: number; width: number; height: number }, w: number, h: number) => r.x >= 0 && r.y >= 0 && r.x + r.width <= w && r.y + r.height <= h
  check('clamp: a rectangle inside the window is not changed', JSON.stringify(clampFloatRect({ x: 50, y: 60, width: 300, height: 250 }, 1280, 800)) === JSON.stringify({ x: 50, y: 60, width: 300, height: 250 }))
  check('clamp: one past the right or bottom edge is moved back in', JSON.stringify(clampFloatRect({ x: 1200, y: 780, width: 300, height: 250 }, 1280, 800)) === JSON.stringify({ x: 980, y: 550, width: 300, height: 250 }))
  check('clamp: one off the left or top (or off-screen) is moved in', JSON.stringify(clampFloatRect({ x: -400, y: -9, width: 300, height: 250 }, 1280, 800)) === JSON.stringify({ x: 0, y: 0, width: 300, height: 250 }) && inside(clampFloatRect({ x: 5000, y: 5000, width: 300, height: 250 }, 1280, 800), 1280, 800))
  check('clamp: larger than the window shrinks to the window', JSON.stringify(clampFloatRect({ x: 0, y: 0, width: 5000, height: 5000 }, 900, 600)) === JSON.stringify({ x: 0, y: 0, width: 900, height: 600 }))
  check('clamp: smaller than the minimum grows to it', clampFloatRect({ x: 10, y: 10, width: 5, height: 5 }, 1280, 800).width === FLOAT_MIN_WIDTH && clampFloatRect({ x: 10, y: 10, width: 5, height: 5 }, 1280, 800).height === FLOAT_MIN_HEIGHT)
  const tiny = clampFloatRect({ x: 50, y: 50, width: 300, height: 300 }, 100, 80)
  check('clamp: a window smaller than the minimum keeps the minimum, at the top left', tiny.width === FLOAT_MIN_WIDTH && tiny.height === FLOAT_MIN_HEIGHT && tiny.x === 0 && tiny.y === 0)
  const junk = clampFloatRect({ x: NaN, y: Infinity, width: NaN, height: -Infinity }, 1280, 800)
  check('clamp: NaN and infinity still give a usable rectangle inside the window', Number.isFinite(junk.x + junk.y + junk.width + junk.height) && inside(junk, 1280, 800) && junk.width >= FLOAT_MIN_WIDTH)
  check('clamp: a window of NaN size does not produce NaN', Object.values(clampFloatRect(D, NaN, NaN)).every(Number.isFinite))
  check('clamp: does not change its input', (() => { const r = { x: -5, y: 9999, width: 1, height: 1 }; clampFloatRect(r, 800, 600); return r.x === -5 && r.y === 9999 && r.width === 1 })())
  check('clamp: the result is stable (clamping twice changes nothing)', (() => { const a = clampFloatRect({ x: 1100, y: -3, width: 700, height: 90 }, 1000, 500); return sameFloatRect(a, clampFloatRect(a, 1000, 500)) })())
  check('defaults are usable rectangles', sameFloatRect(tidyFloatRect(HOSTS_FLOAT_DEFAULT, D), HOSTS_FLOAT_DEFAULT) && sameFloatRect(tidyFloatRect(FILES_FLOAT_DEFAULT, D), FILES_FLOAT_DEFAULT) && inside(HOSTS_FLOAT_DEFAULT, 1280, 720) && inside(FILES_FLOAT_DEFAULT, 1280, 720))
  check('drop zones: a fifth of the area between 80 and 200 px', dropZoneWidth(1000) === 200 && dropZoneWidth(600) === 120 && dropZoneWidth(200) === 80 && dropZoneWidth(5000) === 200)
  check('drop zones: left strip, right strip, middle is none', dropZoneAt(5, 0, 1000) === 'left' && dropZoneAt(199, 0, 1000) === 'left' && dropZoneAt(500, 0, 1000) === null && dropZoneAt(995, 0, 1000) === 'right' && dropZoneAt(801, 0, 1000) === 'right' && dropZoneAt(-5, 0, 1000) === null && dropZoneAt(1100, 0, 1000) === null)
  check('drop zones: follow the area (a tab area that starts at 300)', dropZoneAt(310, 300, 1000) === 'left' && dropZoneAt(290, 300, 1000) === null && dropZoneAt(1290, 300, 1000) === 'right')
}

// ---------------------------------------------------------------- moving a folder into another (0.21.0)
{
  check('folder paths: base name and parent', baseName('A/B/C') === 'C' && baseName('A') === 'A' && parentOf('A/B/C') === 'A/B' && parentOf('A') === '')
  check('folder paths: inside means itself or below, not a name that merely starts the same', isInside('A', 'A') && isInside('A/B', 'A') && !isInside('AB', 'A') && !isInside('A', 'A/B') && !isInside('A/Bc', 'A/B'))
  check('moved path: under the target, or at the top level', movedPath('A/B', 'X/Y') === 'X/Y/B' && movedPath('A/B', '') === 'B' && movedPath('B', 'A') === 'A/B')
  check('can move: into another folder, to the top level, into a sibling', canMoveFolder('A/B', 'X') && canMoveFolder('A/B', '') && canMoveFolder('A', 'B') && canMoveFolder('A/B', 'A/C'))
  check('can move: never into itself or its own descendant', !canMoveFolder('A', 'A') && !canMoveFolder('A', 'A/B') && !canMoveFolder('A', 'A/B/C') && !canMoveFolder('A/B', 'A/B/C'))
  check('can move: a name that only starts the same is fine', canMoveFolder('A', 'AB') && canMoveFolder('A/B', 'A/Bc'))
  check('can move: not to where it already is (its parent, or the top level for a top folder)', !canMoveFolder('A/B', 'A') && !canMoveFolder('A', '') && !canMoveFolder('', 'A'))
  check('re-parent: the folder, its sub-folders and nothing else', reparent('A/B', 'A/B', 'X/B') === 'X/B' && reparent('A/B/C/D', 'A/B', 'X/B') === 'X/B/C/D' && reparent('A/Bc', 'A/B', 'X/B') === 'A/Bc' && reparent('A', 'A/B', 'X/B') === 'A' && reparent('Z/B', 'A/B', 'X/B') === 'Z/B')
  check('ancestors: every level above, once', JSON.stringify([...withAncestors(['A/B/C', 'A/D', ''])].sort()) === JSON.stringify(['A', 'A/B', 'A/B/C', 'A/D']))
  const plain = planFolderMove('Lab/Build', 'Prod', ['Lab', 'Lab/Build', 'Prod'])
  check('plan: a plain move has the new path and no merge', plain?.to === 'Prod/Build' && plain.merged === false)
  const merge = planFolderMove('Lab/Build', 'Prod', ['Lab/Build', 'Prod/Build/Sub'])
  check('plan: a folder of that name at the target is merged (also when only a deeper level exists)', merge?.to === 'Prod/Build' && merge.merged === true)
  check('plan: a name that exists elsewhere is not a merge', planFolderMove('Lab/Build', 'Prod', ['Build', 'Other/Build'])?.merged === false)
  check('plan: refused into itself, into a descendant, and where it is', planFolderMove('A', 'A/B', ['A', 'A/B']) === null && planFolderMove('A', 'A', ['A']) === null && planFolderMove('A/B', 'A', ['A/B']) === null)
  check('plan: to the top level can merge too', planFolderMove('Lab/Build', '', ['Lab/Build', 'Build'])?.merged === true)
  check('list: the moved folders are re-parented, the rest stays, repeats are dropped', JSON.stringify(reparentList(['Lab/Build', 'Lab/Build/Sub', 'Lab/Other', 'Prod/Build'], 'Lab/Build', 'Prod/Build')) === JSON.stringify(['Prod/Build', 'Prod/Build/Sub', 'Lab/Other']))
  check('list: to the top level', JSON.stringify(reparentList(['A/B', 'A/B/C', 'A'], 'A/B', 'B')) === JSON.stringify(['B', 'B/C', 'A']))
  const keys = ['Lab/Build', 'Lab/Build/Sub', 'Lab', 'Z']
  check('collapsed: keys of the moved folder follow it, others stay', JSON.stringify(reparentCollapsed(keys, 'Lab/Build', 'Prod/Build', ['Lab/Build', 'Lab/Build/Sub', 'Prod'])) === JSON.stringify(['Prod/Build', 'Prod/Build/Sub', 'Lab', 'Z']))
  check('collapsed: on a merge the folder that was there keeps its own state', JSON.stringify(reparentCollapsed(['Lab/Build', 'Lab/Build/Sub'], 'Lab/Build', 'Prod/Build', ['Lab/Build', 'Prod/Build'])) === JSON.stringify(['Prod/Build/Sub']))
}

// ---------------------------------------------------------------- MobaXterm sessions (0.21.0)
{
  const SSH = (name: string, rest: string): string => `${name}=#109#0%${rest}#MobaFont%10%0%0%-1%15%236,236,236%30,30,30%180,180,192%0%-1%0%%xterm%-1%-1%_Std_Colors_0_%80%24%0%1%-1%<none>%%0#0# #-1`
  const plainSsh = '10.0.0.5%22%deploy%%-1%-1%%%%%0%0%0%%%-1%0%0%0%%1080%%0%0%1'
  const text = ['[Bookmarks]', 'SubRep=', 'ImgNum=42', SSH('Web server', plainSsh), ''].join('\r\n')
  const one = parseMobaSessions(text)
  check('moba: one SSH session with host, port, user, folder, no key, X11 on', one.sessions.length === 1 && JSON.stringify(one.sessions[0]) === JSON.stringify({ name: 'Web server', folder: '', protocol: 'ssh', host: '10.0.0.5', port: 22, username: 'deploy', keyPath: '', x11: true }) && one.skippedCount === 0)

  // The fixture file: all three types, folders, skipped types, decoy passwords.
  const fixtureBytes = fs.readFileSync(new URL('./fixtures/moba-sessions.ini', import.meta.url))
  const fx = parseMobaSessions(decodeMobaFile(fixtureBytes), { drive: 'C:', profile: 'C:\\Users\\tester', documents: 'C:\\Users\\tester\\Documents' })
  const by = (name: string) => fx.sessions.find((s) => s.name === name)
  check('moba fixture: 4 SSH, 2 RDP, 2 VNC', fx.sessions.filter((s) => s.protocol === 'ssh').length === 4 && fx.sessions.filter((s) => s.protocol === 'rdp').length === 2 && fx.sessions.filter((s) => s.protocol === 'vnc').length === 2, fx.sessions.map((s) => s.name))
  check('moba fixture: skipped by kind (telnet, no host, SFTP, browser)', fx.skippedCount === 4 && JSON.stringify(fx.skipped.map((s) => s.label).sort()) === JSON.stringify(['Browser', 'No host name', 'Other (type 1)', 'SFTP']) && fx.skipped.every((s) => s.count === 1), fx.skipped)
  check('moba fixture: SSH fields', JSON.stringify(by('Web server')) === JSON.stringify({ name: 'Web server', folder: '', protocol: 'ssh', host: '10.0.0.5', port: 22, username: 'deploy', keyPath: '', x11: true }))
  check('moba fixture: SSH with a key, port and X11 off; the drive placeholder is resolved', JSON.stringify(by('Jump key')) === JSON.stringify({ name: 'Jump key', folder: '', protocol: 'ssh', host: '10.0.0.6', port: 2222, username: 'root', keyPath: 'C:\\Users\\tester\\.ssh\\id_ed25519.ppk', x11: false }))
  check('moba fixture: RDP fields', JSON.stringify(by('Remote desktop')) === JSON.stringify({ name: 'Remote desktop', folder: '', protocol: 'rdp', host: '10.0.0.20', port: 3389, username: 'administrator', keyPath: '', x11: false }))
  check('moba fixture: VNC fields (no user name)', JSON.stringify(by('Console')) === JSON.stringify({ name: 'Console', folder: '', protocol: 'vnc', host: 'example.test', port: 5900, username: '', keyPath: '', x11: false }))
  check('moba fixture: folders from SubRep, backslash becomes slash', by('Build box')?.folder === 'Lab/Build' && by('Acme prod')?.folder === 'Customers/Acme' && by('Gateway view')?.folder === 'Customers/Acme' && by('Console')?.folder === '')
  check('moba fixture: ports come from the file (RDP 3390, VNC 5901)', by('Acme prod')?.port === 3390 && by('Gateway view')?.port === 5901)
  check('moba fixture: escapes in names are undone', !!by('Odd #1 name') && by('Odd #1 name')?.folder === 'Lab')
  const all = JSON.stringify(fx)
  check('moba fixture: nothing from the password sections comes out', !all.includes('DECOY') && !all.includes('Sessionpasswords') && fx.sessions.every((s) => !('password' in s)))
  const inputs = mobaToHostInputs(fx.sessions, true)
  check('moba hosts: folder MobaXterm on top of the session folder', inputs.find((h) => h.name === 'Build box')?.folder === 'MobaXterm/Lab/Build' && inputs.find((h) => h.name === 'Web server')?.folder === 'MobaXterm')
  check('moba hosts: without the top folder', mobaToHostInputs(fx.sessions, false).find((h) => h.name === 'Build box')?.folder === 'Lab/Build' && mobaToHostInputs(fx.sessions, false).find((h) => h.name === 'Web server')?.folder === '')
  check('moba hosts: key auth only with a key, protocols kept, x11 only for SSH, never a password', inputs.find((h) => h.name === 'Jump key')?.authType === 'key' && inputs.find((h) => h.name === 'Web server')?.authType === 'password' && inputs.find((h) => h.name === 'Console')?.protocol === 'vnc' && inputs.find((h) => h.name === 'Console')?.x11 === false && inputs.every((h) => h.password === undefined && h.passphrase === undefined))

  // Line endings, byte order mark, character sets.
  const lf = parseMobaSessions(text.replace(/\r\n/g, '\n'))
  check('moba: LF and CRLF read the same', JSON.stringify(lf) === JSON.stringify(one))
  check('moba: old Mac line ends (CR) too', JSON.stringify(parseMobaSessions(text.replace(/\r\n/g, '\r'))) === JSON.stringify(one))
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])
  check('moba: a UTF-8 byte order mark is dropped', decodeMobaFile(withBom).startsWith('[Bookmarks]') && parseMobaSessions(decodeMobaFile(withBom)).sessions.length === 1)
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  check('moba: UTF-16 with a BOM is read', parseMobaSessions(decodeMobaFile(utf16)).sessions.length === 1)
  const ansi = Buffer.from(SSH('Café Düsseldorf', plainSsh).replace(/^/, '[Bookmarks]\r\nSubRep=Größe\\Süd\r\n'), 'latin1')
  const ansiText = decodeMobaFile(ansi)
  const ansiParsed = parseMobaSessions(ansiText)
  check('moba: Windows-1252 bytes (not valid UTF-8) are decoded as Windows-1252', ansiParsed.sessions[0]?.name === 'Café Düsseldorf' && ansiParsed.sessions[0]?.folder === 'Größe/Süd', ansiParsed.sessions[0])
  const cp = Buffer.from([...Buffer.from('[Bookmarks]\r\nSubRep=\r\nDash ', 'latin1'), 0x96, ...Buffer.from(` price=#109#0%10.0.0.9%22%u%%-1%-1#x`, 'latin1')])
  check('moba: Windows-1252 only characters (0x96 en dash) are right', parseMobaSessions(decodeMobaFile(cp)).sessions[0]?.name === 'Dash \u2013 price')
  const utf8Text = Buffer.from(SSH('Café', plainSsh).replace(/^/, '[Bookmarks]\nSubRep=\n'), 'utf8')
  check('moba: valid UTF-8 without a BOM stays UTF-8', parseMobaSessions(decodeMobaFile(utf8Text)).sessions[0]?.name === 'Café')

  // Odd and broken input.
  check('moba: empty text, no sessions, no throw', parseMobaSessions('').sessions.length === 0 && parseMobaSessions('\r\n\r\n').skippedCount === 0)
  const junk = ['[Bookmarks]', 'SubRep=', 'not a session', '=#109#0%host%22%u', 'Broken=just text', 'NoHash=109#0%host', 'BadType=#109#x%host%22%u', ';comment=#109#0%host%22%u', 'Fine=#109#0%10.1.1.1%22%u'].join('\n')
  const jp = parseMobaSessions(junk)
  check('moba: malformed lines are ignored, the good one kept, nothing counted as skipped', jp.sessions.length === 1 && jp.sessions[0]!.name === 'Fine' && jp.skippedCount === 0, jp)
  check('moba: sections other than Bookmarks are ignored', parseMobaSessions('[Misc]\nSomething=#109#0%10.1.1.1%22%u\n[Bookmarks_x]\nA=#109#0%10.1.1.2%22%u\n[Bookmarks_2]\nB=#109#0%10.1.1.3%22%u').sessions.map((s) => s.name).join() === 'B')
  check('moba: a session before any section is ignored; section names are not case sensitive', parseMobaSessions('A=#109#0%10.1.1.1%22%u').sessions.length === 0 && parseMobaSessions('[BOOKMARKS_3]\nA=#109#0%10.1.1.1%22%u').sessions.length === 1)
  check('moba: empty SubRep is the top level, SubRep applies only to its own section', (() => {
    const p = parseMobaSessions('[Bookmarks]\nSubRep=\nA=#109#0%10.1.1.1%22%u\n[Bookmarks_1]\nSubRep=X\\Y\nB=#109#0%10.1.1.2%22%u\n[Bookmarks_2]\nC=#109#0%10.1.1.3%22%u')
    return p.sessions.map((s) => s.folder).join('|') === '|X/Y|'
  })())
  check('moba: SubRep tidy (stray slashes, blanks, dots)', mobaFolder('\\A\\\\B \\ ..\\.\\C/D\\') === 'A/B/C/D' && mobaFolder('') === '' && mobaFolder('Lab__DIEZE__1\\x') === 'Lab#1/x')
  check('moba: bad or missing port gets the default of the type', (() => {
    const p = parseMobaSessions(['[Bookmarks]', 'a=#109#0%h1%x%u', 'b=#91#4%h2%0%u', 'c=#128#5%h3%99999%', 'd=#109#0%h4'].join('\n'))
    return p.sessions.map((s) => s.port).join() === '22,3389,5900,22'
  })())
  check('moba: a short SSH line (no flags) gets X11 on, no key, no user', (() => {
    const s = parseMobaSessions('[Bookmarks]\na=#109#0%h1').sessions[0]!
    return s.x11 === true && s.keyPath === '' && s.username === ''
  })())
  check('moba: <default> as user name means none', parseMobaSessions('[Bookmarks]\na=#109#0%h1%22%<default>').sessions[0]?.username === '')
  check('moba: the "; logout" prefix and blanks before the icon are accepted', parseMobaSessions('[Bookmarks]\na=; logout#109#0%h1%22%u\nb= #109#0%h2%22%u').sessions.length === 2)
  check('moba: a session without a name uses its host; control characters are removed; long names cut', (() => {
    const p = parseMobaSessions(`[Bookmarks]\nx=#109#0%h1\u0007x%22%u\n${'n'.repeat(300)}=#109#0%h2%22%u`)
    return p.sessions[0]!.host === 'h1x' && p.sessions[1]!.name.length === 120
  })())
  check('moba: skipped types are counted by kind', (() => {
    const p = parseMobaSessions(['[Bookmarks]', 'a=#98#1%h%23', 'b=#98#1%h%23', 'c=#131#8%COM1', 'd=#140#7%h%22', 'e=#313#11%h', 'f=#109#0%'].join('\n'))
    const m = new Map(p.skipped.map((s) => [s.label, s.count]))
    return p.skippedCount === 6 && m.get('Other (type 1)') === 2 && m.get('Other (type 8)') === 1 && m.get('SFTP') === 1 && m.get('Browser') === 1 && m.get('No host name') === 1 && p.sessions.length === 0
  })())

  // Key paths.
  const env = { drive: 'C:', profile: 'C:\\Users\\me', documents: 'D:\\Docs' }
  check('moba key: drive, profile and documents placeholders', resolveMobaPath('_CurrentDrive_\\k\\id.ppk', env) === 'C:\\k\\id.ppk' && resolveMobaPath('_ProfileDir_\\.ssh\\id', env) === 'C:\\Users\\me\\.ssh\\id' && resolveMobaPath('_MyDocuments_\\id.ppk', env) === 'D:\\Docs\\id.ppk')
  check('moba key: an unknown placeholder or a missing value leaves no path', resolveMobaPath('_SomethingDir_\\id', env) === '' && resolveMobaPath('_CurrentDrive_\\id', {}) === '' && resolveMobaPath('', env) === '' && resolveMobaPath('   ', env) === '')
  check('moba key: a plain path stays; underscores inside names are not placeholders', resolveMobaPath('E:\\keys\\my_key_file.ppk', {}) === 'E:\\keys\\my_key_file.ppk' && resolveMobaPath('C:\\a_b_\\c', {}) === 'C:\\a_b_\\c')

  // Duplicates against saved hosts.
  const saved = [{ name: 'Web server', host: '10.0.0.5', port: 22, username: 'deploy' }, { name: 'Jump key', host: '10.0.0.6', port: 22, username: 'root' }]
  const split = splitMobaDuplicates(fx.sessions, saved)
  check('moba duplicates: same name, host, port and user is skipped; a different port is not', split.duplicates === 1 && split.fresh.length === fx.sessions.length - 1 && split.fresh.some((s) => s.name === 'Jump key'))
  check('moba duplicates: host compared without case; repeats inside the file count', (() => {
    const s = parseMobaSessions('[Bookmarks]\na=#109#0%HOST.example.test%22%u\n[Bookmarks_1]\na=#109#0%host.example.test%22%u').sessions
    const r = splitMobaDuplicates(s, [])
    return r.fresh.length === 1 && r.duplicates === 1 && splitMobaDuplicates(s, [{ name: 'a', host: 'Host.Example.Test', port: 22, username: 'u' }]).fresh.length === 0
  })())
}

// ---------------------------------------------------------------- password profiles (0.22.0, src/shared/profiles.ts)
{
  const own = { username: 'own-user', authType: 'password' as const }
  const prof = { username: 'prof-user', password: 'prof-pass' }
  // No profile, or one that is gone: the host's own sign-in.
  const none = resolveSignIn({ ...own }, 'own-pass', undefined)
  check('profile: no profile id means the host\'s own sign-in', none.username === 'own-user' && none.password === 'own-pass' && !none.profileApplied && !none.passwordFromProfile)
  const gone = resolveSignIn({ ...own, profileId: 'p1' }, 'own-pass', undefined)
  check('profile: a profile id that no longer exists behaves as no profile', gone.username === 'own-user' && gone.password === 'own-pass' && !gone.profileApplied)
  check('profile: a profile without an id on the host is not applied', resolveSignIn({ ...own }, 'own-pass', prof).username === 'own-user')
  // Applied.
  const full = resolveSignIn({ ...own, profileId: 'p1' }, 'own-pass', prof)
  check('profile: user name and password come from the profile', full.username === 'prof-user' && full.password === 'prof-pass' && full.profileApplied && full.passwordFromProfile)
  const noUser = resolveSignIn({ ...own, profileId: 'p1' }, 'own-pass', { password: 'prof-pass' })
  check('profile: without a user name the host keeps its own', noUser.username === 'own-user' && noUser.password === 'prof-pass')
  const blankUser = resolveSignIn({ ...own, profileId: 'p1' }, 'own-pass', { username: '   ', password: 'x' })
  check('profile: a blank user name counts as none', blankUser.username === 'own-user')
  const noPass = resolveSignIn({ ...own, profileId: 'p1' }, 'own-pass', { username: 'prof-user' })
  check('profile: a profile without a password gives none (the host\'s own is not used; the user is asked)', noPass.password === undefined && noPass.username === 'prof-user' && noPass.passwordFromProfile)
  // Sign-in methods without a password.
  for (const authType of ['key', 'agent', 'pageant'] as const) {
    const r = resolveSignIn({ username: 'own-user', authType, profileId: 'p1' }, 'own-pass', prof)
    check(`profile: ${authType} sign-in takes the user name but not the password`, r.username === 'prof-user' && r.password === 'own-pass' && r.profileApplied && !r.passwordFromProfile && !signsInWithPassword({ authType }))
  }
  const vnc = resolveSignIn({ protocol: 'vnc', username: '', authType: 'password', profileId: 'p1' }, undefined, { password: 'vnc-pass' })
  check('profile: a VNC host takes the password and keeps an empty user name', vnc.username === '' && vnc.password === 'vnc-pass')
  const rdp = resolveSignIn({ protocol: 'rdp', username: 'x', authType: 'key' as never, profileId: 'p1' }, 'own', prof)
  check('profile: a remote desktop always signs in with a password, whatever authType says', rdp.password === 'prof-pass' && signsInWithPassword({ protocol: 'rdp', authType: 'key' }))
  // Display.
  check('profile: effectiveUsername follows the same rule', effectiveUsername({ username: 'own-user', profileId: 'p1' }, { username: 'prof-user' }) === 'prof-user' && effectiveUsername({ username: 'own-user', profileId: 'p1' }, { username: '' }) === 'own-user' && effectiveUsername({ username: 'own-user' }, { username: 'prof-user' }) === 'own-user' && effectiveUsername({ username: 'own-user', profileId: 'p1' }, undefined) === 'own-user')
  // Names.
  check('profile: names are trimmed, control characters dropped, limited to 60 characters', tidyProfileName('  Lab\u0000 servers\n ') === 'Lab  servers' && tidyProfileName('x'.repeat(100)).length === 60 && tidyProfileName(5) === '' && [...tidyProfileName('😀'.repeat(70))].length === 60)
  check('profile: user names are trimmed and may be empty', tidyProfileUser('  bob ') === 'bob' && tidyProfileUser(undefined) === '' && tidyProfileUser('a\u0007b') === 'ab')
  const others = [{ id: 'a', name: 'Lab' }, { id: 'b', name: 'Prod' }]
  check('profile: a name is required', profileNameProblem('   ', others) !== null && profileNameProblem(undefined, others) !== null)
  check('profile: a name must be unique, ignoring case; the profile itself may keep its name', profileNameProblem('lab', others) !== null && profileNameProblem(' Lab ', others, 'b') !== null && profileNameProblem('Lab', others, 'a') === null && profileNameProblem('New', others) === null)
  // Importing a vault: same id or same name is the same profile, never doubled.
  const here = [{ id: 'a', name: 'Lab' }, { id: 'b', name: 'Prod' }]
  const same = planProfileImport(here, [{ id: 'a', name: 'Lab' }, { id: 'b', name: 'Prod' }])
  check('profile import: the same profiles again change nothing but their data', same.length === 2 && same.every((s) => s.sourceId === s.targetId))
  const otherPc = planProfileImport(here, [{ id: 'zz1', name: 'lab' }, { id: 'zz2', name: 'Staging' }])
  check('profile import: a profile with the same name (other id) maps to the local one; a new name keeps its id', otherPc[0]!.targetId === 'a' && otherPc[0]!.name === 'Lab' && otherPc[1]!.targetId === 'zz2' && otherPc[1]!.name === 'Staging')
  const renamed = planProfileImport(here, [{ id: 'a', name: 'Prod' }, { id: 'b', name: 'Production' }])
  check('profile import: a changed name that clashes with another local profile keeps the local name', renamed[0]!.name === 'Lab' && renamed[1]!.name === 'Production')
  const dup = planProfileImport([], [{ id: 'x', name: 'Same' }, { id: 'y', name: 'same' }, { id: 5, name: 'bad' }, { id: 'z', name: '  ' }, { id: '', name: 'empty id' }])
  check('profile import: two with one name in the file become one; broken entries are skipped', dup.length === 2 && dup[0]!.targetId === 'x' && dup[1]!.targetId === 'x' && dup[1]!.sourceId === 'y')
}


// ---------------------------------------------------------------- local terminals (0.23.0)
{
  // `wsl.exe -l -q` prints UTF-16 little endian text.
  const utf16 = (text: string, bom = true): Buffer => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(text, 'utf16le')])
  check('wsl list: UTF-16 with a byte order mark', JSON.stringify(parseWslList(utf16('Ubuntu\r\nDebian\r\n'))) === '["Ubuntu","Debian"]')
  check('wsl list: UTF-16 without a byte order mark, no final line break', JSON.stringify(parseWslList(utf16('Ubuntu-22.04\r\nkali-linux', false))) === '["Ubuntu-22.04","kali-linux"]')
  check('wsl list: names with spaces and non-Latin letters', JSON.stringify(parseWslList(utf16('My Distro\r\n\u30c7\u30a3\u30b9\u30c8\u30ed\r\n'))) === JSON.stringify(['My Distro', '\u30c7\u30a3\u30b9\u30c8\u30ed']))
  check('wsl list: Docker Desktop internals are left out', JSON.stringify(parseWslList(utf16('docker-desktop\r\nUbuntu\r\ndocker-desktop-data\r\n'))) === '["Ubuntu"]')
  check('wsl list: plain text, blank lines, duplicates, "(Default)" and control characters', JSON.stringify(parseWslList('Ubuntu (Default)\nDebian\n\nUbuntu\nbad\u0007name\n')) === '["Ubuntu","Debian"]')
  check('wsl list: already decoded text with stray NULs', JSON.stringify(parseWslList('U\u0000b\u0000u\u0000n\u0000t\u0000u\u0000\r\n\u0000')) === '["Ubuntu"]')
  check('wsl list: nothing, or a help text from a PC without WSL, gives a list the caller ignores by exit code (empty text gives none)', parseWslList(Buffer.alloc(0)).length === 0 && parseWslList(utf16('')).length === 0)
  check('wsl list: a name over the limit is dropped', parseWslList('x'.repeat(200)).length === 0 && parseWslList('x'.repeat(100)).length === 1)

  // Command lines: the program is quoted; arguments follow the Windows rules (checked against a real C runtime below).
  check('quoteArg: plain, empty, spaces, quotes, trailing backslashes', quoteArg('plain') === 'plain' && quoteArg('') === '""' && quoteArg('a b') === '"a b"' && quoteArg('a"b') === '"a\\"b"' && quoteArg('C:\\dir with space\\') === '"C:\\dir with space\\\\"' && quoteArg('C:\\dir\\file') === 'C:\\dir\\file' && quoteArg('a\\"b') === '"a\\\\\\"b"')
  const odd = ['a b', 'q"uote', 'C:\\dir with space\\', '', 'tail\\\\', 'two  spaces', '\\"', 'caf\u00e9 \u2713', '--cd', '~']
  const echo = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...odd.map((x) => x)], { encoding: 'utf8' })
  // Sent as one verbatim command line built by our own quoting: node's runtime must read the same arguments back.
  const line = [quoteArg(process.execPath), '-e', quoteArg('console.log(JSON.stringify(process.argv.slice(1)))'), ...odd.map(quoteArg)].join(' ')
  const verbatim = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { encoding: 'utf8', windowsVerbatimArguments: true })
  let back: unknown
  try {
    back = JSON.parse(verbatim.stdout.trim())
  } catch {
    back = verbatim.stdout + verbatim.stderr
  }
  check('quoteArg: a C runtime reads the arguments back unchanged', echo.status === 0 && JSON.stringify(back) === JSON.stringify(odd), back)
  check('commandLine: the program is always quoted, arguments and raw text follow', commandLine('C:\\Program Files\\Git\\bin\\bash.exe', ['--login', '-i']) === '"C:\\Program Files\\Git\\bin\\bash.exe" --login -i' && commandLine('C:\\x\\a.exe', [], ' /k echo hi ') === 'C:\\x\\a.exe /k echo hi')

  // Registry text of `reg query HKLM\SOFTWARE\GitForWindows /v InstallPath`.
  const reg = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows\r\n    InstallPath    REG_SZ    C:\\Program Files\\Git\r\n\r\n'
  check('registry value: read from reg.exe output', parseRegValue(reg, 'InstallPath') === 'C:\\Program Files\\Git' && parseRegValue(reg, 'Other') === undefined && parseRegValue('ERROR: The system was unable to find the specified registry key or value.', 'InstallPath') === undefined)

  // Git Bash: where bash.exe can be.
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LocalAppData: 'C:\\Users\\me\\AppData\\Local' }
  const guess = gitBashCandidates(env, ['D:\\Tools\\Git'], [])
  check('git bash: registry first, then Program Files, 32 bit, per-user', guess[0] === 'D:\\Tools\\Git\\bin\\bash.exe' && guess[1] === 'C:\\Program Files\\Git\\bin\\bash.exe' && guess[2] === 'C:\\Program Files (x86)\\Git\\bin\\bash.exe' && guess[3] === 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe', guess)
  const fromGit = (exe: string): string => gitBashCandidates({}, [], [exe])[0]!
  check('git bash: found from git.exe in cmd, bin, mingw64\\bin or usr\\bin', fromGit('E:\\Dev\\Git\\cmd\\git.exe') === 'E:\\Dev\\Git\\bin\\bash.exe' && fromGit('E:\\Dev\\Git\\bin\\git.exe') === 'E:\\Dev\\Git\\bin\\bash.exe' && fromGit('E:\\Dev\\Git\\mingw64\\bin\\git.exe') === 'E:\\Dev\\Git\\bin\\bash.exe' && fromGit('E:\\Dev\\Git\\usr\\bin\\git.exe') === 'E:\\Dev\\Git\\bin\\bash.exe')
  check('git bash: no duplicates (same place, any case) and the first existing one wins', gitBashCandidates({ ProgramFiles: 'C:\\Program Files', ProgramW6432: 'c:\\program files' }, [], []).length === 1 && findGitBash(guess, (p) => p.startsWith('C:\\Program Files (x86)')) === 'C:\\Program Files (x86)\\Git\\bin\\bash.exe' && findGitBash(guess, () => false) === undefined)

  // Shell ids and the text fields of a local host, read from outside.
  check('shell id: kinds, wsl with a name, nothing else', kindOfId('cmd') === 'cmd' && kindOfId('gitbash') === 'gitbash' && kindOfId('wsl:Ubuntu') === 'wsl' && kindOfId('wsl:') === undefined && kindOfId('wsl') === undefined && kindOfId('bash') === undefined && kindOfId('') === undefined && kindOfId(undefined) === undefined && kindOfId(CUSTOM_SHELL) === 'custom')
  check('shell id: ids are made and taken apart', shellId('pwsh') === 'pwsh' && shellId('wsl', 'Ubuntu') === 'wsl:Ubuntu' && distroOfId('wsl:Ubuntu-22.04') === 'Ubuntu-22.04' && distroOfId('cmd') === '')
  check('shell id: tidy keeps good ones and drops bad ones', tidyShellId('wsl:My Distro') === 'wsl:My Distro' && tidyShellId(' cmd ') === 'cmd' && tidyShellId('wsl:a\u0000b') === undefined && tidyShellId('wsl: x') === undefined && tidyShellId('wsl:' + 'x'.repeat(200)) === undefined && tidyShellId(5) === undefined && tidyShellId('rm -rf') === undefined)
  check('shell text: trimmed, control characters and over-long text refused', tidyShellText('  C:\\a b\\c.exe ', 100) === 'C:\\a b\\c.exe' && tidyShellText('a\nb', 100) === undefined && tidyShellText('x'.repeat(101), 100) === undefined && tidyShellText('   ', 100) === undefined && tidyShellText(3, 100) === undefined)
  check('wsl arguments: the distribution, then the start folder or home', JSON.stringify(wslArgs('Ubuntu')) === '["-d","Ubuntu","--cd","~"]' && JSON.stringify(wslArgs('Ubuntu', ' /srv/app ')) === '["-d","Ubuntu","--cd","/srv/app"]' && JSON.stringify(wslArgs('A B', 'C:\\Users\\me')) === '["-d","A B","--cd","C:\\\\Users\\\\me"]')
  check('WSLENV: names are added once, existing entries and their flags kept', withWslEnv(undefined, ['COLORTERM', 'PROMPT_COMMAND']) === 'COLORTERM:PROMPT_COMMAND' && withWslEnv('PATH/l:COLORTERM/u', ['COLORTERM', 'PROMPT_COMMAND']) === 'PATH/l:COLORTERM/u:PROMPT_COMMAND')
  check('labels and exit text', shellLabel('pwsh') === 'PowerShell 7' && shellLabel('powershell') === 'Windows PowerShell' && shellLabel('cmd') === 'Command Prompt' && shellLabel('gitbash') === 'Git Bash' && shellLabel('wsl', 'Ubuntu') === 'Ubuntu (WSL)' && shellLabel('custom') === 'Custom\u2026' && exitText(3) === 'Process exited with code 3' && exitText(-1073741510) === 'Process exited with code -1073741510')

  // The default shell.
  const all = [{ id: 'powershell', kind: 'powershell' as const, label: 'Windows PowerShell' }, { id: 'cmd', kind: 'cmd' as const, label: 'Command Prompt' }]
  const withPwsh = [{ id: 'pwsh', kind: 'pwsh' as const, label: 'PowerShell 7' }, ...all]
  check('default shell: PowerShell 7, else Windows PowerShell, else Command Prompt; the setting wins when it exists', pickDefaultShell(withPwsh, undefined)?.id === 'pwsh' && pickDefaultShell(all, '')?.id === 'powershell' && pickDefaultShell([all[1]!], undefined)?.id === 'cmd' && pickDefaultShell(all, 'cmd')?.id === 'cmd' && pickDefaultShell(all, 'wsl:Gone')?.id === 'powershell' && pickDefaultShell([], 'cmd') === undefined)

  // The prompt hook that reports the folder (OSC 7) is handed to bash in the environment: run in a real bash, it prints what parseOsc7 reads.
  const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', '/bin/bash'].find((p) => fs.existsSync(p))
  if (bash) {
    const out = execFileSync(bash, ['-c', `HOSTNAME=h; cd /tmp; eval "$PROMPT_COMMAND"`], { encoding: 'utf8', env: { ...process.env, PROMPT_COMMAND: OSC7_PROMPT_COMMAND } })
    check('OSC7_PROMPT_COMMAND prints a folder report that parseOsc7 reads back', parseOsc7(out.replace(/^\u001b\]7;/, '').replace(/(\u001b\\|\u0007)$/, '')) === '/tmp', out)
  } else console.log('(no bash found: the folder hook check was skipped)')

  // Local tabs in the session record: the folder and colours are kept (like SSH), the file panel is not (a local tab has none).
  const ctxLocal = { hostProtocol: (id: string): Protocol | undefined => (id === 'L' ? 'local' : id === 'S' ? 'ssh' : undefined), areas: [{ x: 0, y: 0, width: 1920, height: 1080 }] }
  const rawRecord = { version: 1, windows: [{ main: true, maximized: false, tabs: [{ hostId: 'L', protocol: 'local', cwd: '/tmp', title: 'Shell', colors: undefined }, { hostId: 'S', protocol: 'ssh', cwd: '/srv' }, { hostId: 'L', protocol: 'bogus' }, { hostId: 'gone', protocol: 'local' }] }] }
  const rec = validateRecord(JSON.parse(JSON.stringify(rawRecord)), ctxLocal)
  check('session record: a local tab is kept with its folder and title; an unknown protocol or host is dropped', rec.windows[0]!.tabs.length === 2 && rec.windows[0]!.tabs[0]!.protocol === 'local' && rec.windows[0]!.tabs[0]!.cwd === '/tmp' && rec.windows[0]!.tabs[0]!.title === 'Shell', rec)
  const rep = tidyReport({ tabs: [{ id: 'a', hostId: 'L', protocol: 'local', temporary: false, cwd: '/tmp' }, { id: 'b', hostId: 'L', protocol: 'nonsense', temporary: true }], shown: ['a'] })
  check('session report: the local protocol is read as it is, an unknown one falls back to SSH', rep?.tabs[0]?.protocol === 'local' && rep.tabs[0].cwd === '/tmp' && rep.tabs[1]?.protocol === 'ssh')
}


// ---- Command palette: matching and ranking
{
  const e = (id: string, title: string, extra?: string, kind: PaletteEntry['kind'] = 'host'): PaletteEntry => ({ id, kind, title, extra })
  const hostsList = [
    e('h1', 'Lab/Build \u203a db-server-01', 'admin@10.0.0.5'),
    e('h2', 'Lab/Build \u203a web-01', 'admin@10.0.0.6'),
    e('h3', 'Prod \u203a database-main', 'root@db.example.com'),
    e('h4', 'Home \u203a nas', 'me@192.168.1.2'),
    e('c1', 'Split view: 2 columns', 'layout panes', 'command'),
    e('c2', 'Settings\u2026', 'preferences', 'command'),
    e('c3', 'Rename tab\u2026', undefined, 'command')
  ]
  const top = (q: string, usage: Parameters<typeof rankEntries>[2] = []) => rankEntries(hostsList, q, usage, 1_000_000).map((r) => r.entry.id)
  check('palette: a subsequence matches, a missing letter does not', matchWord('dbs', 'db-server-01') !== null && matchWord('dbz', 'db-server-01') === null && matchWord('', 'x')?.score === 0)
  check('palette: case is ignored', matchWord('LAB', 'lab/build') !== null && matchWord('lab', 'LAB/BUILD') !== null)
  check('palette: "lab db" finds the host in its folder, not the other folder host', top('lab db')[0] === 'h1' && !top('lab db').includes('h4') && !top('lab db').includes('h3'))
  check('palette: the folder path counts (words in either order)', top('db lab')[0] === 'h1' && top('build web')[0] === 'h2')
  check('palette: word starts beat scattered letters ("sv" -> Split view, not Settings)', top('sv')[0] === 'c1' && matchWord('sv', 'Split view')!.score > matchWord('sv', 'Observation servers')!.score)
  check('palette: consecutive letters beat spread ones', matchWord('abc', 'xabcx')!.score > matchWord('abc', 'xaxbxcx')!.score)
  check('palette: the extra text (user@host) is searched, worth less than the title', top('root')[0] === 'h3' && matchEntry(e('x', 'root', 'a'), 'root')!.score > matchEntry(e('x', 'zzz', 'root'), 'root')!.score)
  check('palette: positions point at the matched title letters', JSON.stringify(matchWord('lb', 'Lab/Build')!.positions) === '[0,4]' && matchEntry(hostsList[0]!, 'dbs')!.positions.length === 3)
  check('palette: an exact title and a prefix rank first', top('nas')[0] === 'h4' && rankEntries([e('a', 'Settings long name here'), e('b', 'Set')], 'set', [], 0)[0]!.entry.id === 'b')
  check('palette: an empty query lists everything in the given order', top('').join() === 'h1,h2,h3,h4,c1,c2,c3')
  check('palette: used items come first, the most used first', top('', [{ id: 'c3', n: 5, t: 1_000_000 }, { id: 'h4', n: 1, t: 1_000_000 }]).slice(0, 2).join() === 'c3,h4')
  check('palette: usage lifts an item in a tied search ("web" vs "db" words)', top('01').join() === 'h2,h1' && top('01', [{ id: 'h1', n: 3, t: 1_000_000 }])[0] === 'h1')
  check('palette: recent use is worth more than old use', usageBoost({ id: 'a', n: 2, t: 1_000_000 }, 1_000_000) > usageBoost({ id: 'a', n: 2, t: 0 }, 1_000_000 + 40 * 86_400_000) && usageBoost(undefined, 5) === 0)
  check('palette: disabled entries sort after enabled ones', rankEntries([{ ...e('d', 'Send it'), disabled: true }, e('x', 'Send it too')], 'send', [], 0).map((r) => r.entry.id).join() === 'x,d')
  check('palette: usage counts grow, are capped and keep ids only', (() => {
    let u = bumpUsage([], 'host:1', 10)
    u = bumpUsage(u, 'host:1', 20)
    for (let i = 0; i < 150; i++) u = bumpUsage(u, `cmd:${i}`, 30 + i)
    return u.length === 100 && u.every((x) => typeof x.id === 'string' && Object.keys(x).sort().join() === 'id,n,t')
  })() && bumpUsage([], 'a', 5)[0]!.n === 1 && bumpUsage(bumpUsage([], 'a', 5), 'a', 6)[0]!.n === 2)
  check('palette: a saved usage list read back from outside is cleaned', JSON.stringify(tidyUsage([{ id: 'a', n: 2, t: 5 }, { id: '', n: 1, t: 1 }, { id: 'b', n: 'x', t: 1 }, null, 'z', { id: 'c', n: 99999, t: -4 }])) === '[{"id":"a","n":2,"t":5},{"id":"c","n":1000,"t":0}]' && tidyUsage('no').length === 0)
  check('palette: 1000 entries are ranked fast enough to type into', (() => {
    const many = Array.from({ length: 1000 }, (_, i) => e(`m${i}`, `Folder${i % 20}/Sub \u203a server-${i}-name`, `user@10.0.${i % 255}.${i % 200}`))
    const t0 = Date.now()
    rankEntries(many, 'fol srv 7', [], 0)
    return Date.now() - t0 < 400
  })())
}

// ---- Check for updates: versions and the answer from GitHub
{
  check('version: v prefix, pre-release and build parts are read', parseVersion('v0.24.0')?.minor === 24 && parseVersion('1.2.3-beta.1')?.pre.join('.') === 'beta.1' && parseVersion('1.2.3+abc')?.patch === 3 && parseVersion('latest') === null && parseVersion('1.2') === null && parseVersion(5) === null && parseVersion('1.2.3.4') === null)
  check('version: newer is newer, same and older are not', isNewer('v0.24.0', '0.23.0') && isNewer('0.23.1', '0.23.0') && isNewer('1.0.0', '0.99.99') && !isNewer('0.23.0', '0.23.0') && !isNewer('0.22.9', '0.23.0'))
  check('version: numbers are compared as numbers, not text (0.10.0 > 0.9.0)', isNewer('0.10.0', '0.9.0') && !isNewer('0.9.0', '0.10.0') && isNewer('0.23.10', '0.23.9'))
  check('version: a pre-release is below its release and ordered by its parts', !isNewer('1.0.0-rc.1', '1.0.0') && isNewer('1.0.0', '1.0.0-rc.1') && isNewer('1.0.0-rc.2', '1.0.0-rc.1') && isNewer('1.0.0-rc.10', '1.0.0-rc.9') && isNewer('1.0.0-rc.1', '1.0.0-beta.9') && compareVersions(parseVersion('1.0.0-alpha')!, parseVersion('1.0.0-alpha.1')!) < 0)
  check('version: garbage is never newer', !isNewer('garbage', '0.23.0') && !isNewer('0.24.0', 'garbage') && !isNewer('', ''))
  const good = { tag_name: 'v0.24.0', html_url: 'https://github.com/sathishj3257/termbridge/releases/tag/v0.24.0', body: 'Line 1\r\nLine 2 <b>x</b>', draft: false, prerelease: false }
  check('release: the tag, page and plain text notes are taken', tidyRelease(good)?.version === '0.24.0' && tidyRelease(good)?.url === good.html_url && tidyRelease(good)?.notes === 'Line 1\nLine 2 <b>x</b>' && tidyRelease(good)?.skip === false)
  check('release: drafts and pre-releases are marked to skip', tidyRelease({ ...good, prerelease: true })?.skip === true && tidyRelease({ ...good, draft: true })?.skip === true)
  check('release: garbage answers are refused', tidyRelease(null) === null && tidyRelease('x') === null && tidyRelease({}) === null && tidyRelease({ tag_name: 'nightly' }) === null && tidyRelease([1]) === null)
  check('release: a page outside the project is replaced by the project releases page', tidyRelease({ ...good, html_url: 'https://evil.example/x' })?.url === 'https://github.com/sathishj3257/termbridge/releases' && !isReleaseUrl('https://github.com/sathishj3257/termbridge-evil/x') && !isReleaseUrl('http://github.com/sathishj3257/termbridge/x') && !isReleaseUrl('https://github.com/sathishj3257/termbridge/x y') && isReleaseUrl('https://github.com/sathishj3257/termbridge/releases/tag/v1'))
  check('release: very long notes are cut', (tidyRelease({ ...good, body: 'x'.repeat(100000) })?.notes.length ?? 0) <= 20000)
  const day = CHECK_EVERY_MS
  check('automatic check: only when on, never twice in 24 hours, again after that', autoCheckDue(true, 0, 5) && !autoCheckDue(false, 0, 5) && !autoCheckDue(true, 1000, 1000 + day - 1) && autoCheckDue(true, 1000, 1000 + day) && autoCheckDue(true, 5000, 1000) && autoCheckDue(true, NaN, 10))
}

// ---- Telnet: the state machine, escaping, NAWS, Enter, and the sign-in prompts
{
  const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex')
  const bytes = (...n: number[]): Buffer => Buffer.from(n)
  check('telnet: a typed 0xFF is doubled (IAC) and other bytes are not', hex(encodeInput(Buffer.from([0x61, 0xff, 0x62]), 'crlf', true)) === '61ffff62' && hex(encodeInput(Buffer.from([0xff]), 'crlf', false)) === 'ff')
  check('telnet: Enter is CR LF by default, CR only, CR NUL, or LF', hex(encodeInput('a\r', 'crlf', true)) === '610d0a' && hex(encodeInput('a\r', 'cr', true)) === '610d' && hex(encodeInput('a\r', 'crnul', true)) === '610d00' && hex(encodeInput('a\r', 'lf', false)) === '610a' && enterBytes('crlf').join() === '13,10')
  check('telnet: a CR already followed by LF is left alone, binary input keeps its CR', hex(encodeInput('a\r\nb', 'crnul', true)) === '610d0a62' && hex(encodeInput(Buffer.from([0x0d]), 'crlf', true, false)) === '0d')
  check('telnet: UTF-8 text goes out as UTF-8 bytes (0xFF never appears inside it)', hex(encodeInput('é€\r', 'crlf', true)) === 'c3a9e282ac0d0a')
  check('NAWS: 80x24 is IAC SB 31 0 80 0 24 IAC SE', hex(nawsFrame(80, 24)) === 'fffa1f0050' + '0018fff0')
  check('NAWS: a size byte of 255 is doubled (255 columns, 255 rows)', hex(nawsFrame(255, 255)) === 'fffa1f00ffff00fffffff0' && hex(nawsFrame(511, 24)) === 'fffa1f01ffff0018fff0')
  check('NAWS: sizes are kept in 1..65535', hex(nawsFrame(0, 0)) === 'fffa1f00010001fff0' && hex(nawsFrame(70000, 5)) === 'fffa1fffffffff0005fff0')

  // What we offer first, and the server's answers to it: no second reply, so two sides never loop.
  const t = new TelnetState({ cols: 100, rows: 30 })
  check('telnet: the opening offers TERMINAL-TYPE, NAWS, SGA (us) and asks for SGA', hex(t.start()) === 'fffb18' + 'fffb1f' + 'fffb03' + 'fffd03')
  let r = t.receive(bytes(IAC, DO, 31))
  check('telnet: DO NAWS after our offer sends the size and nothing else', hex(r.reply) === hex(nawsFrame(100, 30)) && t.nawsOn)
  r = t.receive(bytes(IAC, DO, 24))
  check('telnet: DO TERMINAL-TYPE after our offer needs no reply', r.reply.length === 0)
  const send = bytes(IAC, SB, 24, 1, IAC, SE)
  const is1 = Buffer.concat([bytes(IAC, SB, 24, 0), Buffer.from('xterm-256color'), bytes(IAC, SE)])
  const is2 = Buffer.concat([bytes(IAC, SB, 24, 0), Buffer.from('xterm'), bytes(IAC, SE)])
  check('telnet: TERMINAL-TYPE SEND is answered with xterm-256color, then xterm, and xterm again (the end of the list)', hex(t.receive(send).reply) === hex(is1) && hex(t.receive(send).reply) === hex(is2) && hex(t.receive(send).reply) === hex(is2))
  r = t.receive(bytes(IAC, WILL, 3))
  check('telnet: WILL SGA after our request needs no reply; DO SGA after our offer neither', r.reply.length === 0 && t.receive(bytes(IAC, DO, 3)).reply.length === 0)
  r = t.receive(bytes(IAC, WILL, 1))
  check('telnet: WILL ECHO (the server echoes) is accepted with DO ECHO, once', hex(r.reply) === 'fffd01' && t.serverEchoes && t.receive(bytes(IAC, WILL, 1)).reply.length === 0)
  check('telnet: WONT ECHO is acknowledged with DONT ECHO and the echo flag drops', hex(t.receive(bytes(IAC, WONT, 1)).reply) === 'fffe01' && !t.serverEchoes)
  const fresh = new TelnetState({ cols: 80, rows: 24 })
  check('telnet: without an offer, DO NAWS is answered WILL NAWS and the size', hex(fresh.receive(bytes(IAC, DO, 31)).reply) === 'fffb1f' + hex(nawsFrame(80, 24)))
  check('telnet: DO ECHO (we echo) is refused', hex(fresh.receive(bytes(IAC, DO, 1)).reply) === 'fffc01')
  check('telnet: every other option is refused (DO -> WONT, WILL -> DONT)', hex(fresh.receive(bytes(IAC, DO, 39, IAC, WILL, 5, IAC, DO, 200)).reply) === 'fffc27' + 'fffe05' + 'fffcc8')
  check('telnet: DONT / WONT for an option that is off are not answered (no loops)', fresh.receive(bytes(IAC, DONT, 39, IAC, WONT, 5, IAC, DONT, 31)).reply.length === 0 || hex(fresh.receive(bytes(IAC, DONT, 39)).reply) === '')
  check('telnet: DONT NAWS after it was on turns it off with WONT and stops the size reports', hex(fresh.receive(bytes(IAC, DONT, 31)).reply) === '' || !fresh.nawsOn)
  const sized = new TelnetState({ cols: 80, rows: 24 })
  check('telnet: a resize before NAWS is agreed sends nothing; after it, the new size', sized.setSize(90, 25).length === 0 && (sized.receive(bytes(IAC, DO, 31)), hex(sized.setSize(120, 40)) === hex(nawsFrame(120, 40))))
  check('telnet: the size sent at agreement is the latest one', hex(new TelnetState({ cols: 80, rows: 24 }).receive(bytes(IAC, DO, 31)).reply).endsWith(hex(nawsFrame(80, 24))))

  // The data stream: IAC IAC is one 0xFF, commands vanish, chunks can end anywhere, CR NUL is a CR.
  const p = new TelnetState({ cols: 80, rows: 24 })
  check('telnet: IAC IAC in the data is one 0xFF byte', hex(p.receive(bytes(0x41, IAC, IAC, 0x42)).data) === '41ff42')
  check('telnet: negotiation is taken out of the text and answered in the same call', (() => { const x = p.receive(Buffer.concat([Buffer.from('hi'), bytes(IAC, DO, 24), Buffer.from('!')])); return x.data.toString() === 'hi!' && hex(x.reply) === 'fffb18' })())
  const q = new TelnetState({ cols: 80, rows: 24 })
  const parts = [bytes(0x61, IAC), bytes(DO), bytes(31, 0x62, IAC, SB, 24), bytes(1, IAC), bytes(SE, 0x63)]
  q.receive(bytes(IAC, DO, 24))
  let text = ''
  let replies = ''
  for (const c of parts) { const x = q.receive(c); text += x.data.toString('latin1'); replies += hex(x.reply) }
  check('telnet: sequences split over chunks (inside IAC DO, inside SB ... IAC SE) work', text === 'abc' && replies.startsWith('fffb1f') && replies.includes(hex(is1)))
  check('telnet: a CR NUL is a CR (the NUL is dropped), a CR LF stays, a lone NUL stays', (() => { const x = new TelnetState({ cols: 1, rows: 1 }); return hex(x.receive(bytes(0x0d, 0x00, 0x0d, 0x0a, 0x00)).data) === '0d0d0a00' })())
  check('telnet: a CR at the end of one chunk and its NUL at the start of the next', (() => { const x = new TelnetState({ cols: 1, rows: 1 }); return hex(x.receive(bytes(0x41, 0x0d)).data) === '410d' && hex(x.receive(bytes(0x00, 0x42)).data) === '42' })())
  check('telnet: IAC NOP / IAC GA and similar are ignored; a doubled IAC inside a subnegotiation does not end it', (() => { const x = new TelnetState({ cols: 1, rows: 1 }); return hex(x.receive(bytes(0x41, IAC, 241, IAC, 249, 0x42, IAC, SB, 99, 1, IAC, IAC, 2, IAC, SE, 0x43)).data) === '414243' })())
  check('telnet: an endless subnegotiation cannot grow without limit', (() => { const x = new TelnetState({ cols: 1, rows: 1 }); x.receive(bytes(IAC, SB, 99)); for (let i = 0; i < 100; i++) x.receive(Buffer.alloc(1000, 7)); return hex(x.receive(bytes(IAC, SE, 0x5a)).data) === '5a' })())
  check('telnet: Enter settings read from outside are limited to the allowed ones', tidyEnter('crnul', ['crlf', 'cr', 'crnul']) === 'crnul' && tidyEnter('lf', ['crlf', 'cr', 'crnul']) === undefined && tidyEnter(5, ['cr']) === undefined)

  // Sign-in prompts
  const T0 = 1_000_000
  const lg = (): AutoLogin => new AutoLogin('alice', 'secret', T0)
  let a = lg()
  check('login: "login:" is answered with the user name, then "Password:" with the password, once each', (() => {
    const s1 = a.feed('Welcome to Box\r\n\r\nbox login: ', T0 + 100)
    const s2 = a.feed('alice\r\nPassword: ', T0 + 200)
    const s3 = a.feed('\r\nlogin: ', T0 + 300)
    return s1?.kind === 'user' && s1.text === 'alice' && s2?.kind === 'password' && s2.text === 'secret' && s3 === null && a.finished
  })())
  a = lg()
  check('login: a prompt split over two chunks is found', a.feed('Debian GNU/Linux\r\nhost log', T0) === null && a.feed('in: ', T0 + 10)?.kind === 'user')
  a = lg()
  check('login: "Last login: ..." (printed after signing in) is not a prompt, and a password prompt is not answered before the user name', a.feed('Last login: Mon Dec  1 10:00:00 2026 from 10.0.0.2\r\n', T0) === null && a.feed('Last login:', T0) === null && a.feed('\r\nPassword: ', T0) === null)
  a = lg()
  check('login: nothing is typed after 30 seconds, or when the prompt is not at the end of the text', a.feed('login: ', T0 + 30_001) === null && lg().feed('login: root\r\nsomething else\r\n', T0) === null)
  a = lg()
  check('login: only the last 200 characters count (a long banner before the prompt is fine, and old prompts fall out)', a.feed('x'.repeat(5000) + '\r\nUsername: ', T0)?.kind === 'user')
  a = lg()
  check('login: colour codes around a prompt are ignored, any letter case, "User Name:" too', a.feed('\x1b[1;32mLogin:\x1b[0m ', T0)?.kind === 'user' && lg().feed('USER NAME: ', T0)?.kind === 'user' && lg().feed('Enter your user name: ', T0)?.kind === 'user')
  check('login: only a user name saved: nothing typed at the password prompt; only a password saved: typed at the first password prompt', (() => {
    const u = new AutoLogin('bob', undefined, T0)
    const first = u.feed('login: ', T0)
    const second = u.feed('Password: ', T0)
    const p2 = new AutoLogin(undefined, 'pw', T0)
    return first?.text === 'bob' && second === null && u.finished && p2.feed('Password: ', T0)?.text === 'pw'
  })())
  check('login: no user name and no password: never types', (() => { const n = new AutoLogin(undefined, undefined, T0); return n.finished && n.feed('login: ', T0) === null })())
  check('login: prompt words', isUserPrompt('login:') && isUserPrompt('username:') && isUserPrompt('user:') && !isUserPrompt('last login:') && !isUserPrompt('please login now') && isPasswordPrompt('password:') && isPasswordPrompt('alice\'s password:') && isPasswordPrompt('password for alice:') && !isPasswordPrompt('password incorrect') && lastLine('a\r\nb\x1b[0m') === 'b')
}

// ---- Quick connect: telnet://
{
  const t1 = parseQuick('telnet://10.0.0.5')
  const t2 = parseQuick('TELNET://admin@switch.lab:2323/')
  check('quick connect: telnet:// uses port 23 unless one is given, user and port are read', t1?.protocol === 'telnet' && t1.port === 23 && t1.host === '10.0.0.5' && t1.username === '' && t2?.protocol === 'telnet' && t2.port === 2323 && t2.username === 'admin' && t2.host === 'switch.lab')
  check('quick connect: telnet:// with no host, a bad port or a domain user is not an address', parseQuick('telnet://') === null && parseQuick('telnet://host:0') === null && parseQuick('telnet://dom\\user@host') === null)
}

// ---- COM ports: settings, names, messages
{
  check('serial: COM names are read case-insensitively and nothing else is accepted', normalizePort('com3') === 'COM3' && normalizePort(' COM12 ') === 'COM12' && normalizePort('COM0') === undefined && normalizePort('COM257') === undefined && normalizePort('\\\\.\\COM3') === undefined && normalizePort('COM3:') === undefined && normalizePort('LPT1') === undefined && normalizePort('C:\\x') === undefined && normalizePort(3) === undefined)
  const ok = { port: 'COM3', baud: 115200, dataBits: 8 as const, parity: 'none' as const, stopBits: 1 as const, flow: 'none' as const }
  check('serial: the format is speed, data bits, parity letter, stop bits', formatSerial(ok) === '115200 8N1' && formatSerial({ ...ok, baud: 9600, dataBits: 7, parity: 'even', stopBits: 2 }) === '9600 7E2' && formatSerial({ ...ok, baud: 300, dataBits: 5, parity: 'odd', stopBits: 1.5 }) === '300 5O1.5' && formatSerial({ ...ok, parity: 'mark' }) === '115200 8M1' && formatSerial({ ...ok, parity: 'space' }) === '115200 8S1')
  check('serial: good settings pass', serialProblem(ok) === null && serialProblem({ ...ok, baud: 921600 }) === null && serialProblem({ ...ok, dataBits: 5, stopBits: 1.5 }) === null && serialProblem({ ...ok, baud: 12345 }) === null && BAUD_RATES.every((b) => serialProblem({ ...ok, baud: b }) === null))
  check('serial: bad speed, data bits, parity, stop bits and flow are refused', serialProblem({ ...ok, baud: 0 }) !== null && serialProblem({ ...ok, baud: 1.5 }) !== null && serialProblem({ ...ok, baud: Number.NaN }) !== null && serialProblem({ ...ok, baud: 9_000_000 }) !== null && serialProblem({ ...ok, dataBits: 9 as 8 }) !== null && serialProblem({ ...ok, parity: 'x' as 'none' }) !== null && serialProblem({ ...ok, stopBits: 3 as 1 }) !== null && serialProblem({ ...ok, flow: 'dsr' as 'none' }) !== null)
  check('serial: 1.5 stop bits only with 5 data bits, 2 never with 5', serialProblem({ ...ok, stopBits: 1.5 }) !== null && serialProblem({ ...ok, dataBits: 5, stopBits: 2 }) !== null && serialProblem({ ...ok, dataBits: 7, stopBits: 2 }) === null)
  check('serial: settings read from outside must be whole and valid (an empty port is allowed: not chosen yet)', tidySerial(ok)?.port === 'COM3' && tidySerial({ ...ok, port: 'com4' })?.port === 'COM4' && tidySerial({ ...ok, port: '' })?.port === '' && tidySerial({ ...ok, port: '\\\\.\\pipe\\x' }) === undefined && tidySerial({ ...ok, baud: '9600' }) === undefined && tidySerial(null) === undefined && tidySerial([]) === undefined && tidySerial({}) === undefined && tidySerial({ ...ok, flow: 'none', extra: 1 })?.baud === 115200)
  check('serial: Windows names are split into the port and its text', JSON.stringify(parseDeviceName('USB Serial Port (COM3)')) === '{"name":"COM3","label":"USB Serial Port"}' && parseDeviceName('Communications Port (COM1)')?.label === 'Communications Port' && parseDeviceName('Intel(R) Active Management Technology - SOL (COM4)')?.name === 'COM4' && parseDeviceName('Something else') === undefined && parseDeviceName('Thing (COMX)') === undefined)
  check('serial: ports are listed in number order, with names where Windows gave them', JSON.stringify(mergePorts(['COM10', 'COM2', 'com3', 'junk', 'COM2'], [{ name: 'COM3', label: 'USB Serial Port' }])) === '[{"name":"COM2","label":""},{"name":"COM3","label":"USB Serial Port"},{"name":"COM10","label":""}]' && portLabel({ name: 'COM3', label: 'USB Serial Port' }) === 'COM3 - USB Serial Port' && portLabel({ name: 'COM4', label: '' }) === 'COM4')
  check('serial: the words for a busy or missing port', openErrorText('busy', 'COM3') === 'COM3 is in use by another program.' && openErrorText('missing', 'COM9').includes('COM9 was not found') && openErrorText('settings', 'COM1', 'x').includes('does not accept') && openErrorText('other', 'COM1').includes('could not be opened'))
}

// ---- Saving an edited file safely (0.26.0): failure categories, when to rename and when to write in place, the pop-up words
{
  const sftpErr = (code: number, message: string): Error => Object.assign(new Error(message), { code })
  const kind = (err: unknown, stage: 'write' | 'other' = 'other'): string => classifySaveError(err, stage).kind
  check('save: permission denied by code, by message and by errno', kind(sftpErr(3, 'Permission denied')) === 'permission' && kind(sftpErr(4, 'Permission denied')) === 'permission' && kind(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })) === 'permission')
  check('save: no space by code 14 and 15 and by message', kind(sftpErr(14, 'No space')) === 'space' && kind(sftpErr(15, 'Quota')) === 'space' && kind(sftpErr(4, 'No space left on device')) === 'space' && kind(sftpErr(4, 'Disk quota exceeded')) === 'space')
  check('save: the generic Failure (4) means no space only while writing', kind(sftpErr(4, 'Failure'), 'write') === 'space' && kind(sftpErr(4, 'Failure'), 'other') === 'other')
  check('save: read-only file system (code 12 and message)', kind(sftpErr(12, 'Write protected')) === 'readonly' && kind(sftpErr(4, 'Read-only file system')) === 'readonly')
  check('save: file or folder gone (code 2)', kind(sftpErr(2, 'No such file')) === 'gone' && kind(new Error('No such file or directory')) === 'gone')
  check('save: connection problems keep waiting for a reconnect', kind(new Error('Not connected')) === 'connection' && kind(new Error('Channel closed')) === 'connection' && kind(sftpErr(7, 'Connection lost')) === 'connection' && connectionProblem(new Error('timed out')) && !connectionProblem(sftpErr(3, 'Permission denied')) && !connectionProblem(sftpErr(14, 'No space')))
  check('save: anything else is "other" and keeps the code', kind(sftpErr(5, 'Bad message')) === 'other' && classifySaveError(sftpErr(5, 'Bad message')).code === '5' && kind('weird') === 'other')
  check('save: the log label has no message, only a category (and a code)', failureLabel(classifySaveError(sftpErr(3, 'Permission denied: /home/bob/secret.txt'))) === 'permission denied' && failureLabel(classifySaveError(sftpErr(5, '/home/bob/secret.txt bad'))) === 'other, code 5' && !failureLabel(classifySaveError(sftpErr(1, '/home/bob/x'))).includes('bob'))
  const text = saveErrorText('a.txt', 'box', classifySaveError(sftpErr(3, 'Permission denied')), false)
  check('save: pop-up words for permission', text.title === "Couldn't save a.txt to box" && text.message === "You don't have permission to write this file on the server." && text.detail === 'Your changes are safe in the local copy.')
  check('save: pop-up words for space, read-only, gone', failureSentence(classifySaveError(sftpErr(14, 'x'))) === 'The server is out of disk space (or your quota is full).' && failureSentence(classifySaveError(sftpErr(12, 'x'))) === "The server's file system is read-only." && failureSentence(classifySaveError(sftpErr(2, 'x'))) === 'The file or its folder no longer exists on the server.')
  check('save: other failures show the server message; an incomplete file is warned about', failureSentence(classifySaveError(sftpErr(5, 'Bad message'))) === 'The server refused the save: Bad message' && saveErrorText('a', 'h', classifySaveError(sftpErr(14, 'x')), true).detail === 'Your changes are safe in the local copy.\n\nThe file on the server may now be incomplete.')
  check('save: rename is safe for our own file with one link', inPlaceReason({ uid: 1000, gid: 1000, nlink: 1 }, { uid: 1000, gid: 1000 }) === null && inPlaceReason({ uid: 1000, gid: 1000 }, { uid: 1000, gid: 1000 }) === null)
  check('save: another owner, another group or other hard links mean writing in place', inPlaceReason({ uid: 0, gid: 1000 }, { uid: 1000, gid: 1000 }) !== null && inPlaceReason({ uid: 1000, gid: 50 }, { uid: 1000, gid: 1000 }) !== null && inPlaceReason({ uid: 1000, gid: 1000, nlink: 2 }, { uid: 1000, gid: 1000 }) !== null)
  check('save: unknown owners or link counts are not a reason by themselves', inPlaceReason({}, {}) === null && inPlaceReason({ uid: 5 }, {}) === null)
  check('save: only a folder that refuses new files falls back to writing in place', tempFailureAction('permission') === 'in-place' && tempFailureAction('space') === 'fail' && tempFailureAction('readonly') === 'fail' && tempFailureAction('gone') === 'fail' && tempFailureAction('other') === 'fail')
  check('save: hard-link count is read from an ls -l line', nlinkFromLongname('-rw-r--r--    2 user  group        12 Dec  1 10:00 a.txt') === 2 && nlinkFromLongname('-rw-r--r-- 1 u g 1 Jan 1 a') === 1 && nlinkFromLongname('drwxr-xr-x 12 u g 0 Jan 1 d') === 12 && nlinkFromLongname('garbage') === undefined && nlinkFromLongname(undefined) === undefined)
  check('save: the temporary name is hidden, next to the file, and short', tempName('a.txt', 'ab12cd34') === '.a.txt.tb-ab12cd34.tmp' && tempName('x'.repeat(300), 'ab').length < 130 && tempName('a', 'b', 'bak').endsWith('.bak'))
  check('save: local copy problems', localWriteProblem(Object.assign(new Error('x'), { code: 'ENOSPC' })) === 'The disk on this PC is full.' && localWriteProblem(Object.assign(new Error('x'), { code: 'EACCES' }))?.includes('permission') === true && localWriteProblem(sftpErr(2, 'No such file')) === undefined && localWriteProblem(new Error('x')) === undefined)
}

// ---------------------------------------------------------------- 0.27.0: the file panel follows the terminal's folder
{
  const { hookLine, hookCommand, HookMuffler, OSC7_MARK, parseOsc7Report, ReportHost, shellFromQuery, SHELL_QUERY, FOLLOW_TEXT } = await import('../src/shared/folder-report.ts')

  // Which login shells get the line.
  check('shell query: the exec channel asks for $SHELL', SHELL_QUERY === 'echo "$SHELL"')
  check('shell query: bash and zsh, as a path or a bare name, with any line ending', shellFromQuery('/bin/bash\n', 0) === 'bash' && shellFromQuery('/usr/bin/zsh\r\n', 0) === 'zsh' && shellFromQuery('/usr/local/bin/bash', 0) === 'bash' && shellFromQuery('bash\n', 0) === 'bash' && shellFromQuery('/opt/homebrew/bin/zsh\n', 0) === 'zsh')
  check('shell query: sh, dash, ksh, fish, csh, tcsh, rbash and nologin get nothing', ['/bin/sh', '/bin/dash', '/bin/ksh', '/usr/bin/fish', '/bin/csh', '/bin/tcsh', '/bin/rbash', '/usr/sbin/nologin', '/bin/false', '/usr/bin/pwsh'].every((s) => shellFromQuery(s + '\n', 0) === undefined))
  check('shell query: a device answering with an error, help text, a prompt or nothing gets nothing', shellFromQuery("% Invalid input detected at '^' marker.\n", 0) === undefined && shellFromQuery('', 0) === undefined && shellFromQuery('\n', 0) === undefined && shellFromQuery('Router> ', 0) === undefined && shellFromQuery('% Unknown command', 0) === undefined)
  check('shell query: a failed command is no answer, even when the text looks right', shellFromQuery('/bin/bash\n', 1) === undefined && shellFromQuery('/bin/bash\n', null) === undefined && shellFromQuery('/bin/bash\n', undefined) === undefined)
  check('shell query: several lines, spaces in the path, control characters or a long text are refused', shellFromQuery('/bin/bash\n/bin/sh\n', 0) === undefined && shellFromQuery('/my shells/bash\n', 0) === undefined && shellFromQuery('/bin/bash\x1b[0m\n', 0) === undefined && shellFromQuery('x'.repeat(500) + '/bash', 0) === undefined && shellFromQuery(5 as unknown as string, 0) === undefined)

  // The line itself.
  const line = hookLine()
  check('hook line: one line, starts with a space, no control characters, does not end with Enter', line.startsWith(' ') && !/[\x00-\x1f\x7f]/.test(line) && !line.endsWith('\r') && line.length < 1000, line.length)
  check('hook line: hookCommand adds only Enter', hookCommand() === line + '\r')
  check('hook line: only evaluated when BASH_VERSION or ZSH_VERSION is set, covers bash arrays and zsh', line.includes('[ -n "$BASH_VERSION$ZSH_VERSION" ] && eval ') && line.includes('declare -a') && line.includes('precmd_functions+=(__tb_osc7)') && line.includes('chpwd_functions+=(__tb_osc7)'))
  check('hook line: holds no password-like or host data', !/password|passw|secret|token|key/i.test(line))

  const gitBash = ['C:\\Program Files\\Git\\bin\\bash.exe', '/bin/bash'].find((p) => fs.existsSync(p))
  if (gitBash) {
    const runBash = (script: string, args: string[] = [], env: Record<string, string> = {}): { out: string; err: string; code: number } => {
      const r = spawnSync(gitBash, ['-c', script, 'tb', ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
      return { out: r.stdout, err: r.stderr, code: r.status ?? -1 }
    }
    const reports = (out: string): { host: string; path: string }[] => [...out.matchAll(/\x1b\]7;([^\x1b]*)\x1b\\/g)].map((m) => parseOsc7Report(m[1]!)!)
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-hook-'))
    try {
      const names = ['plain', 'a b', 'ünï cödé 日本', "it's 100% 50%41 [x] (y) #z", 'tab~dot.dash-under_score']
      for (const n of names) fs.mkdirSync(path.join(base, n))
      // The hook reports each folder, percent-encoded, and parseOsc7 reads exactly the folder bash is in.
      const bad: string[] = []
      for (const n of names) {
        const r = runBash(`export HOSTNAME=box.example; ${line}\ncd "$1" || exit 9; eval "$PROMPT_COMMAND"; printf '\\n%s' "$PWD"`, [path.join(base, n)])
        const [first, second] = reports(r.out)
        const pwd = r.out.slice(r.out.lastIndexOf('\n') + 1)
        if (r.code !== 0 || r.err || !first || !second || second.path !== pwd || second.host !== 'box.example') bad.push(`${n}: ${JSON.stringify(r.out)} ${r.err}`)
      }
      check('hook in real bash: folders with spaces, unicode, quotes and % are reported and read back exactly', bad.length === 0, bad.join('\n'))
      const wire = runBash(`${line}\ncd "$1"; eval "$PROMPT_COMMAND"`, [path.join(base, 'a b')]).out
      check('hook in real bash: no raw space, quote or non-ASCII character in the URL', !/file:\/\/[^\x1b]*[ '\u0080-\uffff]/.test(wire) && wire.includes('%20b'), JSON.stringify(wire))
      const first = runBash(`export HOSTNAME=h; ${line}`)
      check('hook in real bash: the line reports the folder once at once, silently otherwise', reports(first.out).length === 1 && first.err === '' && first.out.startsWith('\x1b]7;file://h/') && first.code === 0, JSON.stringify(first))
      // It coexists with what is already there.
      const prev = runBash(`PROMPT_COMMAND='echo prev1; echo prev2'; ${line}\neval "$PROMPT_COMMAND"`)
      check('hook in real bash: an existing PROMPT_COMMAND still runs, after the report', prev.out.endsWith('prev1\nprev2\n') && reports(prev.out).length === 2 && prev.err === '', JSON.stringify(prev))
      const own = runBash(`PROMPT_COMMAND='printf "\\033]7;file://own/tmp\\033\\\\\\\\"'; ${line}\neval "$PROMPT_COMMAND"`)
      check('hook in real bash: the user\'s own OSC 7 hook keeps working next to it', reports(own.out).some((r) => r.host === 'own') && own.err === '', JSON.stringify(own))
      const arr = runBash(`PROMPT_COMMAND=('echo one' 'echo two'); ${line}\nfor c in "\${PROMPT_COMMAND[@]}"; do eval "$c"; done; declare -p PROMPT_COMMAND`)
      check('hook in real bash 5.1+: an array PROMPT_COMMAND keeps every element, ours in front', /\[0\]="__tb_osc7 2>\/dev\/null" \[1\]="echo one" \[2\]="echo two"/.test(arr.out) && arr.out.includes('one\ntwo\n') && arr.err === '', JSON.stringify(arr))
      const status = runBash(`${line}\nfalse; eval "$PROMPT_COMMAND"; echo "status=$?"`)
      check('hook in real bash: the exit status of the last command survives the hook', status.out.endsWith('status=1\n'), JSON.stringify(status.out))
      const inherited = runBash(`${line}\nexport PROMPT_COMMAND; bash -c 'eval "$PROMPT_COMMAND"; echo done'`)
      check('hook in real bash: a sub-shell that inherited the exported hook without the function stays quiet', inherited.err === '' && inherited.out.endsWith('done\n'), JSON.stringify(inherited))
      // Another shell: the same line does nothing at all (BASH_VERSION / ZSH_VERSION unset stands in for sh, dash, ksh, fish...).
      const other = runBash(`unset BASH_VERSION ZSH_VERSION; ${line}\necho end`)
      check('hook line in a shell that is neither bash nor zsh: prints and changes nothing, no error', other.out === 'end\n' && other.err === '', JSON.stringify(other))
      // The cd line of "Go to this folder in the terminal" is read back as the same word.
      const cdOut = runBash(`${cdCommand(path.join(base, "it's 100% 50%41 [x] (y) #z")).trim()}; printf %s "$PWD"`)
      check('go to folder: the cd line with quotes, spaces and % lands in the folder', cdOut.out.endsWith("it's 100% 50%41 [x] (y) #z") && cdOut.err === '', JSON.stringify(cdOut))
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  } else console.log('(no bash found: the hook checks in a real bash were skipped)')

  // Hiding the line: output is held until the first report, then the old prompt line is cleared and the report and the prompt follow.
  const bytes = (s: string): Buffer => Buffer.from(s, 'latin1')
  const m1 = new HookMuffler()
  check('muffler: starts active; the echo of the hook line is not passed on', m1.active && m1.feed(bytes(' [ -n "$BASH_VERSION')) === null && m1.feed(bytes('..." ] && eval ...\r\n')) === null && m1.active)
  const r1 = m1.feed(bytes(`\x1b]7;file://h/home\x1b\\user@h:~$ `))
  check('muffler: the first report releases it: clear line, the report, the prompt; nothing before it', r1?.toString('latin1') === `\r\x1b[K\x1b]7;file://h/home\x1b\\user@h:~$ ` && !m1.active)
  check('muffler: after that everything passes unchanged', m1.feed(bytes('ls\r\n'))?.toString('latin1') === 'ls\r\n')
  const m2 = new HookMuffler()
  m2.feed(bytes('echo...\r\n\x1b]7'))
  const r2 = m2.feed(bytes(';file://h/x\x1b\\$ '))
  check('muffler: a report split between two chunks is found', r2?.toString('latin1') === '\r\x1b[K\x1b]7;file://h/x\x1b\\$ ', r2?.toString('latin1'))
  const m3 = new HookMuffler()
  m3.feed(bytes('part one '))
  m3.feed(bytes('part two'))
  check('muffler: giving up (the time ran out) hands back everything held, in order', m3.giveUp()?.toString('latin1') === 'part one part two' && !m3.active && m3.giveUp() === null)
  const m4 = new HookMuffler()
  check('muffler: giving up with nothing held gives nothing', m4.giveUp() === null)
  const m5 = new HookMuffler()
  const big = m5.feed(Buffer.alloc(70 * 1024, 0x61))
  check('muffler: a flood of output is let through rather than held for ever', big?.length === 70 * 1024 && !m5.active)
  const m6 = new HookMuffler()
  const utf = Buffer.from('é日\x1b]7;file://h/ü\x1b\\')
  check('muffler: bytes survive unchanged (any character set)', Buffer.compare(m6.feed(utf)!, Buffer.concat([Buffer.from('\r\x1b[K'), utf.subarray(utf.indexOf(0x1b))])) === 0)
  check('muffler: the mark is ESC ] 7 ;', OSC7_MARK === '\x1b]7;')

  // Reports and which machine they come from.
  check('report: host and folder are both read, % decoded', JSON.stringify(parseOsc7Report('file://web1/srv/a%20b')) === '{"host":"web1","path":"/srv/a b"}' && JSON.stringify(parseOsc7Report('file:///tmp')) === '{"host":"","path":"/tmp"}' && parseOsc7Report('http://x/tmp') === undefined && parseOsc7Report('file://h/%0Aevil') === undefined && parseOsc7Report('file://h') === undefined)
  const w = new ReportHost()
  check('hosts: the first name is remembered, the same name again is the same machine', w.judge('web1') === 'same' && w.judge('web1') === 'same' && w.judge('WEB1.') === 'same')
  check('hosts: another name is another machine, the original name brings following back', w.judge('db2') === 'other' && w.judge('db2') === 'other' && w.judge('web1') === 'same')
  check('hosts: an empty name counts as the same machine, before and after', w.judge('') === 'same' && new ReportHost().judge('') === 'same')
  const w2 = new ReportHost()
  w2.judge('')
  check('hosts: an empty first report does not become the remembered name', w2.judge('app') === 'same' && w2.judge('other') === 'other' && w2.remembered === 'app')
  const w3 = new ReportHost()
  w3.judge('web1')
  check('hosts: a short name and its full name are one machine, a longer look-alike is not', w3.judge('web1.corp.example') === 'same' && w3.judge('web10') === 'other' && w3.judge('web1x.corp') === 'other')
  const w4 = new ReportHost()
  w4.remember('Box.Example')
  check('hosts: a name given back by a moved tab is used', w4.judge('box.example') === 'same' && w4.judge('x') === 'other')
  check('texts: the silent tooltip is the one the user was promised', FOLLOW_TEXT.silent === "This shell doesn't report its folder. Turn on 'Report the terminal folder automatically' for this host, or add the line from Settings › Session restore to your shell's startup file." && FOLLOW_TEXT.paused === 'Following paused: the terminal is on another machine')

  // The queue order: the hook, then the restore cd, then the host's lines.
  const withHook = afterLoginSteps(cdCommand('/srv'), 'ls', true)
  check('steps: the hook comes first, then the folder, then the lines', withHook.length === 3 && withHook[0]!.hook === true && withHook[0]!.data === '' && withHook[1]!.data === cdCommand('/srv') && withHook[2]!.data === 'ls\r' && afterLoginSteps(undefined, undefined, true).length === 1 && afterLoginSteps(cdCommand('/srv'), 'ls').every((s) => !s.hook))
}

{
  // ---- 0.28.0: pane names, drop zones and placement (src/shared/pane-place.ts)
  check('panes: names by position for every layout', paneNames('cols2').join() === 'Left,Right' && paneNames('rows2').join() === 'Top,Bottom' && paneNames('cols3').join() === 'Left,Middle,Right' && paneNames('grid4').join() === 'Top left,Top right,Bottom left,Bottom right' && paneNames('single').length === 1)
  check('panes: one name per pane of the layout', SPLITS.every((m) => paneNames(m).length === paneCount(m)))
  const boxes = [
    { left: 0, top: 0, width: 100, height: 50 },
    { left: 100, top: 0, width: 100, height: 50 },
    { left: 0, top: 50, width: 100, height: 50 },
    { left: 100, top: 50, width: 100, height: 50 }
  ]
  check('cellAt: the pane under the point, in reading order', cellAt(boxes, 10, 10) === 0 && cellAt(boxes, 150, 10) === 1 && cellAt(boxes, 10, 60) === 2 && cellAt(boxes, 199, 99) === 3)
  check('cellAt: a line between two panes goes to the later one; outside is -1', cellAt(boxes, 100, 10) === 1 && cellAt(boxes, 10, 50) === 2 && cellAt(boxes, 200, 10) === -1 && cellAt(boxes, -1, 10) === -1 && cellAt([], 1, 1) === -1)
  const one = { left: 10, top: 10, width: 400, height: 200 }
  check('edge zones: the outer quarter of each side', edgeZoneAt(one, 20, 110) === 'left' && edgeZoneAt(one, 400, 110) === 'right' && edgeZoneAt(one, 210, 15) === 'top' && edgeZoneAt(one, 210, 205) === 'bottom')
  check('edge zones: the middle, just inside the quarter and outside are none', edgeZoneAt(one, 210, 110) === null && edgeZoneAt(one, 10 + 100.5, 110) === null && edgeZoneAt(one, 10 + 99, 110) === 'left' && edgeZoneAt(one, 5, 110) === null && edgeZoneAt(one, 210, 300) === null)
  check('edge zones: in a corner the side it is nearer to (by share of the size) wins', edgeZoneAt(one, 12, 100) === 'left' && edgeZoneAt(one, 150, 12) === 'top' && edgeZoneAt({ left: 0, top: 0, width: 0, height: 10 }, 0, 0) === null)
  check('edge drop: left and right make two columns, top and bottom two rows; left and top come first', JSON.stringify([splitForEdge('left'), splitForEdge('right'), splitForEdge('top'), splitForEdge('bottom')]) === JSON.stringify([{ mode: 'cols2', first: true }, { mode: 'cols2', first: false }, { mode: 'rows2', first: true }, { mode: 'rows2', first: false }]))
  const base = ['a', 'b', 'c', 'd']
  check('placeTab: a hidden tab replaces the one in the pane', placeTab(base, 'e', 2, 4).join() === 'a,b,e,d' && base.join() === 'a,b,c,d')
  check('placeTab: a shown tab swaps with the one in the pane', placeTab(base, 'a', 3, 4).join() === 'd,b,c,a' && placeTab(base, 'd', 0, 4).join() === 'd,b,c,a')
  check('placeTab: into its own pane changes nothing', placeTab(base, 'c', 2, 4).join() === 'a,b,c,d')
  check('placeTab: a pane with no tab yet takes the next free place; a shown tab moves to the last used one', placeTab(['a', 'b'], 'e', 3, 4).join() === 'a,b,e' && placeTab(['a', 'b'], 'a', 3, 4).join() === 'b,a' && placeTab(['a'], 'e', 1, 2).join() === 'a,e')
  check('placeTab: a pane number out of range is kept inside the layout', placeTab(['a', 'b'], 'e', 9, 2).join() === 'a,e' && placeTab(['a', 'b'], 'e', -3, 2).join() === 'e,b')
  check('swapCells: two panes swap; a missing pane or the same pane does nothing', swapCells(base, 0, 3).join() === 'd,b,c,a' && swapCells(base, 1, 1).join() === 'a,b,c,d' && swapCells(['a'], 0, 1).join() === 'a' && swapCells(base, -1, 2).join() === 'a,b,c,d')

  // ---- 0.28.0: why a helper program does not run (src/shared/helper.ts)
  const dir = 'C:\\Users\\someone\\AppData\\Local\\Programs\\TermBridge\\resources\\ptyhost'
  const cls = (code: unknown, errno?: unknown, message?: unknown) => classifySpawnError(dir, code, errno, message)
  check('spawn error: ENOENT is a missing file', cls('ENOENT', -4058).kind === 'no-file')
  check('spawn error: EPERM and EACCES are blocked, with the code', JSON.stringify(cls('EPERM', -4048)) === JSON.stringify({ kind: 'blocked', folder: dir, code: 'EPERM' }) && (cls('EACCES') as { code: string }).code === 'EACCES')
  check('spawn error: Windows numbers 225, 1260, 4551, 4552, 5 are blocked', ['225', 225, '1260', 1260, '4551', '4552', 5].every((c) => cls(c).kind === 'blocked') && (cls(225) as { code: string }).code === '225')
  check('spawn error: the virus text and "error 1260" in a message are read', (cls('UNKNOWN', -4094, 'spawn C:\\x\\ptyhost.exe Operation did not complete successfully because the file contains a virus or potentially unwanted software.') as { code: string }).code === '225' && (cls(undefined, undefined, 'spawn failed, error 1260') as { code: string }).code === '1260')
  check('spawn error: an unknown error is "could not start" with what was said (short)', cls('UNKNOWN', -4094, 'spawn C:\\x\\ptyhost.exe UNKNOWN').kind === 'no-start' && (cls('E2BIG', undefined, 'x'.repeat(500)) as { detail: string }).detail === 'E2BIG' && (cls(undefined, undefined, 'y'.repeat(500)) as { detail: string }).detail.length <= 200 && (cls(undefined) as { detail: string }).detail === 'unknown error')
  check('spawn error: a number that is not a block (193 bad image) is "could not start"', cls(193).kind === 'no-start' && cls(2).kind === 'no-start')
  const ids: HelperId[] = ['ptyhost', 'serialhost', 'rdphost']
  const faults = [{ kind: 'no-folder', folder: dir }, { kind: 'no-file', folder: dir }, { kind: 'blocked', folder: dir, code: '225' }, { kind: 'no-start', folder: dir, detail: 'it ended at once' }] as const
  check('helper log: fixed words only, never the folder or a path', ids.every((id) => faults.every((f) => { const t = helperLogLine(id, f); return !t.includes('\\') && !t.includes('Users') && !t.includes('.exe') && !t.includes('someone') })))
  check('helper log: the wording the user was promised', helperLogLine('ptyhost', faults[0]) === 'Local terminal helper missing (folder absent)' && helperLogLine('ptyhost', faults[1]) === 'Local terminal helper missing (file absent)' && helperLogLine('ptyhost', faults[2]) === 'Local terminal helper blocked (225)' && helperLogLine('serialhost', faults[3]) === 'Serial port helper could not be started' && helperLogLine('rdphost', faults[0]) === 'RDP helper missing (folder absent)')
  check('helper log: an odd code is not copied', helperLogLine('ptyhost', { kind: 'blocked', folder: dir, code: 'C:\\Users\\me' }) === 'Local terminal helper blocked (other)' && tidyCode('EPERM') === 'EPERM' && tidyCode('') === 'other')
  const msgs = ids.flatMap((id) => faults.map((f) => helperMessage(id, f)))
  check('helper message: names the program, its folder and what to do, in every variant', ids.every((id) => faults.every((f) => { const t = helperMessage(id, f); return t.includes(`${id}.exe`) && t.includes(dir) })))
  check('helper message: the four variants are different and plain (no line breaks, no emoji)', new Set(faults.map((f) => helperMessage('ptyhost', f))).size === 4 && msgs.every((t) => !t.includes('\n') && /^[\x20-\x7e]+$/.test(t.replace(dir, ''))))
  check('helper message: folder missing says incomplete install; file missing says antivirus and quarantine', /incomplete/.test(helperMessage('ptyhost', faults[0])) && /zip/.test(helperMessage('ptyhost', faults[0])) && /antivirus/i.test(helperMessage('ptyhost', faults[1])) && /quarantine/.test(helperMessage('ptyhost', faults[1])) && /reinstall TermBridge/.test(helperMessage('ptyhost', faults[1])))
  check('helper message: a blocked helper names the error; it fails to start says what Windows said', /error 225/.test(helperMessage('ptyhost', faults[2])) && /virus/.test(helperMessage('ptyhost', faults[2])) && /AppLocker/.test(helperMessage('ptyhost', faults[2])) && /ended at once/.test(helperMessage('ptyhost', faults[3])))
  check('helper message: each helper says what it is for', /Local terminals need/.test(helperMessage('ptyhost', faults[1])) && /COM port tabs need/.test(helperMessage('serialhost', faults[1])) && /Remote Desktop \(RDP\) tabs need/.test(helperMessage('rdphost', faults[1])))
  check('blocked reasons: 1260 policy, 4551 WDAC / Smart App Control, 225 virus', /group policy/.test(blockedReason('1260')) && /Smart App Control/.test(blockedReason('4551')) && /virus/.test(blockedReason('225')) && blockedReason('77') === 'error 77')
  check('test hook: the forced spawn code is read from the environment, blank is none', forcedSpawnCode({ TERMBRIDGE_TEST_HELPER_SPAWN_ERROR: ' 225 ' }) === '225' && forcedSpawnCode({ TERMBRIDGE_TEST_HELPER_SPAWN_ERROR: '  ' }) === undefined && forcedSpawnCode({}) === undefined)
}

  // ---- 0.29.0: recording a tab as a video (src/shared/record.ts)
  check('record: MP4 first, WebM when MP4 is not supported, none when nothing is', pickMime(() => true) === 'video/mp4;codecs=avc1.640028' && pickMime((m) => m.startsWith('video/webm')) === 'video/webm;codecs=vp9' && pickMime((m) => m === 'video/webm') === 'video/webm' && pickMime(() => false) === '' && pickMime(() => { throw new Error('x') }) === '')
  check('record: the extension follows the format', extensionOf('video/mp4;codecs=avc1') === 'mp4' && extensionOf('video/webm;codecs=vp9') === 'webm' && extensionOf('') === 'webm')
  check('record: a title becomes a safe file name (forbidden characters, dots, spaces, long, reserved, empty)', safeFileName('prod: db/01 <main>?') === 'prod db 01 main' && safeFileName('  ..hidden.. ') === 'hidden' && safeFileName('a'.repeat(100)).length === 60 && safeFileName('CON') === 'Recording' && safeFileName('com1') === 'Recording' && safeFileName('') === 'Recording' && safeFileName('???') === 'Recording' && safeFileName('tab\u0000\u001fname') === 'tab name' && safeFileName('Ünï côde 日本') === 'Ünï côde 日本')
  const when = new Date(2026, 11, 18, 14, 5, 33)
  check('record: the time stamp is local time as 2026-12-18_14-05-33', stampOf(when) === '2026-12-18_14-05-33' && stampOf(new Date(2026, 0, 2, 3, 4, 5)) === '2026-01-02_03-04-05')
  check('record: the file name is title, stamp, extension', recordFileName('smoke box', when, 'video/mp4;codecs=avc1') === 'smoke box-2026-12-18_14-05-33.mp4' && recordFileName('a/b', when, 'video/webm') === 'a b-2026-12-18_14-05-33.webm' && recordFileName('', when, 'video/mp4') === 'Recording-2026-12-18_14-05-33.mp4')
  check('record: the clock reads 0:42, 12:05, 1:02:03 and never goes below 0', clockText(42_000) === '0:42' && clockText(725_000) === '12:05' && clockText(3_723_000) === '1:02:03' && clockText(-5) === '0:00' && clockText(999) === '0:00')
  check('record: durations read in plain words', durationText(8_000) === '8 s' && durationText(72_000) === '1 min 12 s' && durationText(120_000) === '2 min' && durationText(3_720_000) === '1 h 2 min' && durationText(3_600_000) === '1 h' && durationText(0) === '0 s')
  check('record: sizes read as KB, MB, GB (an empty file is 1 KB, not 0)', sizeText(8.4 * 1024 * 1024) === '8.4 MB' && sizeText(312 * 1024) === '312 KB' && sizeText(5) === '1 KB' && sizeText(1.2 * 1024 ** 3) === '1.2 GB')
  check('record: the saved sentence', savedText(72_000, 8.4 * 1024 * 1024) === 'Recording saved (1 min 12 s, 8.4 MB)')
  check('record: the event log wording is counts only', savedLogText(72_400, 8.4 * 1024 * 1024) === 'Recording saved (72 s, 8 MB)' && failureLogText('encoder') === 'Recording failed (encoder)' && kindLogName('vnc') === 'VNC' && kindLogName('rdp') === 'RDP' && kindLogName('terminal') === 'terminal')
  check('record: the indicator says REC or PAUSED with the clock', indicatorText(42_000, false) === 'REC 0:42' && indicatorText(42_000, true) === 'PAUSED 0:42')
  check('record: settings defaults are Medium, 15 fps, 2 hours; bad values go back to them', RECORD_DEFAULTS.quality === 'medium' && RECORD_DEFAULTS.fps === 15 && RECORD_DEFAULTS.limitMinutes === 120 && tidyRecordQuality('ultra') === 'medium' && tidyRecordQuality('high') === 'high' && tidyRecordFps(60) === 15 && tidyRecordFps(30) === 30 && tidyRecordFps('15') === 15 && tidyRecordLimit(-1) === 120 && tidyRecordLimit(0) === 0 && tidyRecordLimit(60) === 60 && tidyRecordLimit(Number.NaN) === 120 && tidyRecordLimit(99999) === 120)
  check('record: higher quality means more bits, more frames a second means more bits', recordBitrate('low', 15) < recordBitrate('medium', 15) && recordBitrate('medium', 15) < recordBitrate('high', 15) && recordBitrate('medium', 30) > recordBitrate('medium', 15) && recordBitrate('medium', 10) < recordBitrate('medium', 15))
  {
    const M = (q: 'low' | 'medium' | 'high' | 'best', fps = 15, w = 1920, h = 1080): number => recordBitrate(q, fps, w, h) / 1e6
    check('record: at 1080p and 15 fps the targets are Low 2-3, Medium 4.5-5.5, High 9-11, Best 16-20 Mbit/s (screen text needs far more than the old 0.6 / 1.5 / 4)', M('low') >= 2 && M('low') <= 3 && M('medium') >= 4.5 && M('medium') <= 5.5 && M('high') >= 9 && M('high') <= 11 && M('best') >= 16 && M('best') <= 20, JSON.stringify([M('low'), M('medium'), M('high'), M('best')]))
    check('record: the target grows with the pixels (720p < 1080p < 1440p) and with the frame rate, and has a floor and a ceiling', M('medium', 15, 1280, 720) < M('medium') && M('medium') < M('medium', 15, 2560, 1440) && M('medium', 10) < M('medium') && M('medium', 30) > M('medium') && M('medium', 30) < 2 * M('medium') && recordBitrate('low', 15, 320, 200) === RECORD_MIN_BITRATE && recordBitrate('best', 30, 3840, 2160) === RECORD_MAX_BITRATE && Number.isFinite(recordBitrate('medium', Number.NaN, 0, -1)))
    check('record: Best is a quality of its own and a saved one is kept; the default stays Medium', tidyRecordQuality('best') === 'best' && RECORD_DEFAULTS.quality === 'medium')
    check('record: the size shown in Settings is the target per minute (Medium at 1080p 15 fps: about 36 MB)', recordMegabytesPerMinute('medium', 15) >= 32 && recordMegabytesPerMinute('medium', 15) <= 40)
    check('record: the video size limit per quality (Low 1080p, Medium 1440p, High and Best 4K) and a 1440p screen is not shrunk at Medium', JSON.stringify(recordMaxSize('low')) === '{"width":1920,"height":1080}' && JSON.stringify(recordMaxSize('medium')) === '{"width":2560,"height":1440}' && JSON.stringify(recordMaxSize('high')) === '{"width":3840,"height":2160}' && JSON.stringify(recordMaxSize('best')) === '{"width":3840,"height":2160}' && JSON.stringify(fitSize(2560, 1440, recordMaxSize('medium').width, recordMaxSize('medium').height)) === '{"width":2560,"height":1440}' && JSON.stringify(fitSize(2560, 1440, recordMaxSize('low').width, recordMaxSize('low').height)) === '{"width":1920,"height":1080}' && JSON.stringify(fitSize(1920, 1012, 1920, 1080)) === '{"width":1920,"height":1012}')
    check('record: H.264 High profile first, then Main, then Baseline, then plain MP4, then WebM', recordMimes(1920, 1080).join() === ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.4D4028', 'video/mp4;codecs=avc1.42E028', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].join() && !recordMimes().some((m) => m.includes('42E01E')))
    check('record: the level follows the size (4.0 up to 1080p, 5.0 to 1440p, 5.1 above)', h264Level(1920, 1080) === '28' && h264Level(1920, 1012) === '28' && h264Level(2560, 1440) === '32' && h264Level(3840, 2160) === '33' && pickMime(() => true, 3840, 2160) === 'video/mp4;codecs=avc1.640033')
    check('record: when High is not supported Main is used, then Baseline', pickMime((m) => !m.includes('avc1.6400')) === 'video/mp4;codecs=avc1.4D4028' && pickMime((m) => m.includes('avc1.42E0')) === 'video/mp4;codecs=avc1.42E028' && mimeProfile(pickMime(() => true)) === 'high' && mimeProfile('video/mp4;codecs=avc1.4D4028') === 'main' && mimeProfile('video/mp4;codecs=avc1.42E01E') === 'baseline' && mimeProfile('video/webm;codecs=vp9') === '')
    check('record: a full picture every few seconds (seeking)', RECORD_KEYFRAME_MS >= 2000 && RECORD_KEYFRAME_MS <= 10000 && RECORD_MIN_BITRATE < RECORD_MAX_BITRATE)
  }
  check('record: the video size keeps the shape, shrinks to 1920 x 1080, is even and not tiny', JSON.stringify(fitSize(3840, 2160)) === '{"width":1920,"height":1080}' && JSON.stringify(fitSize(1024, 768)) === '{"width":1024,"height":768}' && JSON.stringify(fitSize(1001, 601)) === '{"width":1000,"height":600}' && JSON.stringify(fitSize(10, 10)) === '{"width":320,"height":200}' && JSON.stringify(fitSize(0, 0)) === '{"width":1280,"height":720}')
  check('record: a picture of another shape gets bars at the sides or at the top', JSON.stringify(letterBox(800, 600, 1600, 900)) === '{"x":200,"y":0,"width":1200,"height":900}' && JSON.stringify(letterBox(1600, 400, 1600, 900)) === '{"x":0,"y":250,"width":1600,"height":400}' && JSON.stringify(letterBox(0, 0, 100, 50)) === '{"x":0,"y":0,"width":100,"height":50}')
  check('record: the shortcut is Ctrl+Alt+R (not the macro key Ctrl+Shift+R)', RECORD_KEY === 'Ctrl+Alt+R')

  // ---- 0.30.0: clickable file paths in terminals (src/shared/path-links.ts)
  {
    const P = (s: string, st: 'posix' | 'win' = 'posix'): string => JSON.stringify(findPaths(s, st).map((m) => [m.path, m.line, m.col]))
    const texts = (s: string, st: 'posix' | 'win' = 'posix'): string[] => findPaths(s, st).map((m) => s.slice(m.start, m.end))
    check('links: absolute path', P('Interacted with /root/sol_dump_validation') === '[["/root/sol_dump_validation",null,null]]', P('Interacted with /root/sol_dump_validation'))
    check('links: backticks, quotes, parentheses are not part of the path', P('see `/root/a.txt`, "/etc/hosts" and (/var/log/x.log).') === '[["/root/a.txt",null,null],["/etc/hosts",null,null],["/var/log/x.log",null,null]]', P('see `/root/a.txt`, "/etc/hosts" and (/var/log/x.log).'))
    check('links: home, dot and dot-dot', P('~/proj/a.c ./b.c ../c/d.c') === '[["~/proj/a.c",null,null],["./b.c",null,null],["../c/d.c",null,null]]')
    check('links: relative path with a slash', P('edit src/main/index.ts now') === '[["src/main/index.ts",null,null]]')
    check('links: :line and :line:col, the link text includes them', P('/a/b.ts:12 /a/c.ts:7:3') === '[["/a/b.ts",12,null],["/a/c.ts",7,3]]' && texts('at /a/b.ts:12:5.')[0] === '/a/b.ts:12:5')
    check('links: #L12 and a trailing sentence dot', P('/a/b.ts#L40-L50') === '[["/a/b.ts",40,null]]' && P('Saved to /root/out.txt.') === '[["/root/out.txt",null,null]]')
    check('links: a path in backticks with a line inside', P('`src/a.ts:9`') === '[["src/a.ts",9,null]]')
    check('links: spaces only when quoted and starting like a path', P('"/root/my dir/a b.txt" and /root/my dir') === '[["/root/my dir/a b.txt",null,null],["/root/my",null,null]]', P('"/root/my dir/a b.txt" and /root/my dir'))
    check('links: a flag value is the path', P('--out=/tmp/x.log') === '[["/tmp/x.log",null,null]]' && P('-rf /tmp/x') === '[["/tmp/x",null,null]]')
    check('links: URLs are not paths', P('https://example.com/a/b ftp://h/x git@github.com:me/r.git http://localhost:3000/a/b') === '[["me/r.git",null,null]]' || P('https://example.com/a/b ftp://h/x http://localhost:3000/a/b') === '[]', P('https://example.com/a/b ftp://h/x http://localhost:3000/a/b'))
    check('links: flags, dates, fractions, IP ranges, and/or, bare words are not paths', P('-v --verbose/x 2026/12/18 1/2 10.0.0.1/24 and/or km/h hello world') === '[]', P('-v --verbose/x 2026/12/18 1/2 10.0.0.1/24 and/or km/h hello world'))
    check('links: globs and variables are not paths', P('$HOME/x /tmp/*.log') === '[]', P('$HOME/x /tmp/*.log'))
    check('links: a lone slash or slash-word is not a link to anything odd', P('a / b // c') === '[]')
    check('links: unicode names', P('/home/ü/日本語.txt') === '[["/home/ü/日本語.txt",null,null]]')
    check('links: markdown stars are taken off', P('**/root/a.txt**') === '[["/root/a.txt",null,null]]')
    check('links: two dots at the end stay for ../..', P('cd ../..') === '[["../..",null,null]]')
    check('links: Windows paths in a local tab', P('C:\\Users\\me\\a.txt:5 .\\src\\b.ts ..\\c.ts src\\d.ts C:/x/y.txt', 'win') === '[["C:\\\\Users\\\\me\\\\a.txt",5,null],[".\\\\src\\\\b.ts",null,null],["..\\\\c.ts",null,null],["src\\\\d.ts",null,null],["C:/x/y.txt",null,null]]', P('C:\\Users\\me\\a.txt:5 .\\src\\b.ts ..\\c.ts src\\d.ts C:/x/y.txt', 'win'))
    check('links: Windows quoted path with spaces, UNC and flags are handled', P('"C:\\Program Files\\a b.txt"', 'win') === '[["C:\\\\Program Files\\\\a b.txt",null,null]]' && P('/s /? /c', 'win') === '[]')
    check('links: a Windows path is not a path in an SSH tab', P('C:\\Users\\me\\a.txt') === '[]')
    check('links: absurdly long lines give nothing', findPaths('/a/b '.repeat(2000)).length === 0)
    check('links: match offsets point at the link text', (() => { const s = 'x `/a/b.ts:3` y'; const m = findPaths(s)[0]!; return s.slice(m.start, m.end) === '/a/b.ts:3' })())
    // resolving
    check('resolve: relative against the folder, dots collapse, no folder = no link', resolveRemote('src/a.ts', '/root/p') === '/root/p/src/a.ts' && resolveRemote('../x', '/root/p') === '/root/x' && resolveRemote('./x', '/') === '/x' && resolveRemote('x/y', undefined) === undefined && resolveRemote('/a/../b/./c', undefined) === '/b/c')
    check('resolve: home is kept as ~ for the main process', resolveRemote('~/a/../b', '/x') === '~/b' && resolveRemote('~', '/x') === '~/' && resolveRemote('../../..', '/a') === '/')
    check('resolve: local Windows paths, UNC and device paths refused', resolveLocal('.\\a\\..\\b.txt', 'C:\\Users\\me') === 'C:\\Users\\me\\b.txt' && resolveLocal('d:/x/y', undefined) === 'D:\\x\\y' && resolveLocal('\\\\server\\share\\a', 'C:\\') === undefined && resolveLocal('C:\\x\\nul', undefined) === undefined && resolveLocal('C:\\x\\a:stream', undefined) === undefined && resolveLocal('a.txt', undefined) === undefined)
    check('resolve: the Windows folder from an OSC 7 path', windowsFolder('/C:/Users/me') === 'C:\\Users\\me' && windowsFolder('/home/me') === undefined)
    // file URIs
    const U = (s: string): string => JSON.stringify(parseFileUri(s) ?? null)
    check('file uri: no host, a host, percent-decoding', U('file:///root/a%20b.txt') === '{"host":"","path":"/root/a b.txt"}' && U('file://box/root/x') === '{"host":"box","path":"/root/x"}' && U('file://localhost/etc/hosts') === '{"host":"localhost","path":"/etc/hosts"}')
    check('file uri: :line, :line:col, #L12 and #L12-L20', U('file:///a/b.ts:12') === '{"host":"","path":"/a/b.ts","line":12}' && U('file:///a/b.ts:12:5') === '{"host":"","path":"/a/b.ts","line":12,"col":5}' && U('file:///a/b.ts#L12') === '{"host":"","path":"/a/b.ts","line":12}' && U('file:///a/b.ts#L12-L20') === '{"host":"","path":"/a/b.ts","line":12}' && U('file:///a/b.ts#12') === '{"host":"","path":"/a/b.ts","line":12}')
    check('file uri: other schemes, Windows drives, bad escapes, empty path are refused', U('http://a/b') === 'null' && U('javascript:alert(1)') === 'null' && U('file:///C:/x/y') === 'null' && U('file:///a/%zz') === 'null' && U('file://host') === 'null' && U('file:///a%00b') === 'null' && parseFileUri('x'.repeat(5000)) === undefined)
    // editors
    check('editor args: VS Code -g, Notepad++ -n, Sublime file:line, others just the file', JSON.stringify(editorArgs('C:\\Program Files\\Microsoft VS Code\\Code.exe', 'C:\\t\\a.ts', 12)) === '["-g","C:\\\\t\\\\a.ts:12"]' && JSON.stringify(editorArgs('C:\\n\\notepad++.exe', 'f.txt', 7, 2)) === '["-n7","-c2","f.txt"]' && JSON.stringify(editorArgs('C:\\s\\sublime_text.exe', 'f', 3)) === '["f:3"]' && JSON.stringify(editorArgs('C:\\Windows\\notepad.exe', 'f', 3)) === '["f"]' && JSON.stringify(editorArgs('code.cmd', 'f', 3, 4)) === '["-g","f:3:4"]')
    check('editor args: no line, or a silly line, gives just the file; known editors listed', JSON.stringify(editorArgs('code.exe', 'f')) === '["f"]' && JSON.stringify(editorArgs('code.exe', 'f', 0)) === '["f"]' && JSON.stringify(editorArgs('code.exe', 'f', -2)) === '["f"]' && JSON.stringify(editorArgs('code.exe', 'f', 1.5)) === '["f"]' && editorTakesLine('C:\\x\\Code.exe') && !editorTakesLine('notepad.exe'))
    check('runnable files are never opened by a click', isRunnable('a.exe') && isRunnable('x.PS1') && isRunnable('a.lnk') && isRunnable('b.bat') && !isRunnable('a.txt') && !isRunnable('notes.md'))
  }

// ---------------------------------------------------------------- mRemoteNG connections (0.32.0)
{
  // Values written by mRemoteNG itself, from the test files in its public repository (GPL-2.0; data only, no code): the only checks
  // here that do not rest on this repository's own encryption.
  const aead = { legacy: false, engine: 'AES', mode: 'GCM', iterations: 1000 } as const
  check('mrng real: an old AES-CBC value of mRemoteNG decrypts', (await mrngDecrypt({ legacy: true }, 'mR3m', 'RmV7zw/a7ZRRzZdcTkrLDgBfyEmeh8OFMgg2OKFJnwg=')) === 'MySecret!')
  check('mrng real: the marker of an old file', (await mrngDecrypt({ legacy: true }, 'mR3m', '95syzRuZ4mRxpNkZQzoyX8SDpQXLyMq3GncO8o4SyTBoYvn3TAWgn05ZEU2DrjkM')) === 'ThisIsNotProtected')
  check('mrng real: the AES-GCM marker with the default password', (await mrngDecrypt(aead, 'mR3m', '8LmIO3+MWBY0zTmfjfOEdCGxhTAwnlohb1veTGNZFt6lAYvY2UOzWyjVzkx6V93smpbP0ZOuexN15u7rvwJEjawC')) === 'ThisIsNotProtected')
  check('mrng real: the AES-GCM marker with a custom password', (await mrngDecrypt(aead, 'Password', 'e/T6ajrPtNNlHreSeD4QBqToTuiqtNACKiPJv7vU+l6TWCu9JNsmL+Y8lJ4aTl5YVcstXpQjxsZ9i8+YV4Gs')) === 'ThisIsProtected')

  const rejects = async (p: Promise<unknown>): Promise<string> => p.then(() => '', (e: Error) => (e instanceof XmlError ? e.problem : e.message))
  const ready = (o: MrngOpened): Extract<MrngOpened, { status: 'ready' }> => {
    if (o.status !== 'ready') throw new Error('not ready')
    return o
  }
  const names = (o: MrngOpened): string => JSON.stringify(ready(o).connections.sessions.map((s) => [s.folder, s.name, s.protocol, s.host, s.port, s.username, s.domain]))
  const WANT = JSON.stringify([
    ['Lab', 'Lab desktop', 'rdp', '192.0.2.10', 3390, 'labadmin', 'EXAMPLE'],
    ['Lab/Inner', 'Deep shell', 'ssh', '192.0.2.11', 22, 'labadmin', ''],
    ['Lab/Inner', 'Own shell', 'ssh', 'host.example.com', 2222, 'tester', ''],
    ['Lab/Inner', 'Old shell', 'ssh', '192.0.2.12', 22, '', ''],
    ['', 'Top screen', 'vnc', '192.0.2.20', 5901, '', ''],
    ['', 'Switch', 'telnet', '192.0.2.30', 23, 'admin', '']
  ])
  const passwordsOf = async (o: MrngOpened): Promise<string> => {
    const r = ready(o)
    const map = await mrngDecryptAll(r.cipher, r.password!, r.connections.sessions.map((s) => s.secret))
    return r.connections.sessions.map((s) => (s.secret ? (map.get(s.secret) ?? '?') : '-')).join()
  }
  const PASSWORDS = 'fake-lab-pass,fake-lab-pass,fake-own-pass,-,fake-vnc-pass,-'

  for (const [label, options] of [
    ['GCM', {}],
    ['GCM, no namespace, 5000 iterations', { namespace: false, iterations: 5000 }],
    ['CCM', { mode: 'CCM' }],
    ['GCM, fully encrypted', { fullFile: true }],
    ['old CBC', { legacy: true }],
    ['old CBC, fully encrypted', { legacy: true, fullFile: true }]
  ] as const) {
    const opened = await openMrng(mrngFixture.sampleFile(options))
    check(`mrng ${label}: connections, folders and inherited values`, names(opened) === WANT, names(opened))
    check(`mrng ${label}: passwords, inherited ones included`, (await passwordsOf(opened)) === PASSWORDS)
  }

  // A master password of the user's own.
  for (const [label, options] of [['GCM', {}], ['old CBC', { legacy: true }]] as const) {
    const text = mrngFixture.sampleFile({ ...options, password: 'not-a-real-master-ü' })
    const first = await openMrng(text)
    const wrong = await openMrng(text, 'wrong-password')
    const right = await openMrng(text, 'not-a-real-master-ü')
    const without = await openMrng(text, undefined, true)
    check(`mrng ${label} custom password: asked for, may be skipped`, first.status === 'password' && first.canSkip && wrong.status === 'password')
    check(`mrng ${label} custom password: the right one opens the passwords`, (await passwordsOf(right)) === PASSWORDS)
    check(`mrng ${label} custom password: without it everything but passwords`, names(without) === WANT && ready(without).password === undefined && ready(without).note !== '')
    const full = mrngFixture.sampleFile({ ...options, fullFile: true, password: 'not-a-real-master' })
    const fullFirst = await openMrng(full)
    const fullSkip = await openMrng(full, undefined, true)
    check(`mrng ${label} custom password, fully encrypted: cannot be skipped`, fullFirst.status === 'password' && !fullFirst.canSkip && fullSkip.status === 'password' && !fullSkip.canSkip)
    check(`mrng ${label} custom password, fully encrypted: wrong again, right opens`, (await openMrng(full, 'nope')).status === 'password' && names(await openMrng(full, 'not-a-real-master')) === WANT)
  }

  // Encryption TermBridge does not read.
  for (const [label, engine, mode] of [['Serpent', 'Serpent', 'GCM'], ['Twofish', 'Twofish', 'GCM'], ['EAX', 'AES', 'EAX']] as const) {
    const plain = mrngFixture.confCons(mrngFixture.sampleNodes(mrngFixture.encryptor()), {}).replace('EncryptionEngine="AES" BlockCipherMode="GCM"', `EncryptionEngine="${engine}" BlockCipherMode="${mode}"`)
    const o = ready(await openMrng(plain))
    check(`mrng ${label}: imported without passwords, and said so`, o.password === undefined && o.note.includes('not imported') && o.connections.sessions.length === 6)
    check(`mrng ${label} fully encrypted: refused`, (await rejects(openMrng(plain.replace('FullFileEncryption="False"', 'FullFileEncryption="True"')))) === 'encryption not supported')
  }
  const greedy = mrngFixture.sampleFile().replace('KdfIterations="1000"', 'KdfIterations="999999999"')
  check('mrng: a huge KdfIterations is not worked on', ready(await openMrng(greedy)).password === undefined)
  check('mrng: nor is one that is not a number', ready(await openMrng(mrngFixture.sampleFile().replace('KdfIterations="1000"', 'KdfIterations="1e9"'))).password === undefined)
  check('mrng: too much total work leaves the passwords out', (await mrngDecryptAll({ ...aead, iterations: 1_000_000 }, 'x', Array.from({ length: 101 }, (_, i) => `v${i}`))).size === 0)
  const damaged = mrngFixture.confCons([mrngFixture.node('Connection', 'x', { Hostname: '192.0.2.1', Password: 'AAAAnotreallyencrypted' })])
  const dm = ready(await openMrng(damaged))
  check('mrng: a damaged password value is just not there', (await mrngDecryptAll(dm.cipher, dm.password!, dm.connections.sessions.map((s) => s.secret))).size === 0)
  const noSecrets = await openMrng(mrngFixture.confCons([mrngFixture.node('Connection', 'x', { Hostname: '192.0.2.1' })], { password: 'own' }))
  check('mrng: a custom password is not asked for when the file holds no password', noSecrets.status === 'ready' && noSecrets.password === undefined)

  // Hosts.
  const all = ready(await openMrng(mrngFixture.sampleFile()))
  const map = await mrngDecryptAll(all.cipher, all.password!, all.connections.sessions.map((s) => s.secret))
  check('mrng: skipped by type', all.connections.skippedCount === 5 && JSON.stringify(all.connections.skipped.map((s) => `${s.count} ${s.label}`).sort()) === JSON.stringify(['1 HTTP', '1 HTTPS', '1 IntApp', '1 No host name', '1 RAW']), all.connections.skipped)
  const without = mrngToHostInputs(all.connections.sessions, true)
  const withThem = mrngToHostInputs(all.connections.sessions, false, map)
  check('mrng hosts: no password unless asked for', without.every((h) => h.password === undefined))
  check('mrng hosts: with passwords, and only where there is one', withThem.map((h) => h.password ?? '-').join() === PASSWORDS)
  check('mrng hosts: top folder or not', without[1]!.folder === 'mRemoteNG/Lab/Inner' && without[5]!.folder === 'mRemoteNG' && withThem[1]!.folder === 'Lab/Inner' && withThem[5]!.folder === '')
  check('mrng hosts: nothing that could run a program', !JSON.stringify(without).match(/calc|evil|ProxyCommand/) && without.every((h) => !h.shell && !h.shellPath && !h.shellArgs && !h.loginCommand && !h.keyPath && !h.jumpHostId))
  check('mrng hosts: RDP domain, x11 for SSH only', without[0]!.domain === 'EXAMPLE' && without[1]!.domain === undefined && without[1]!.x11 === true && without[0]!.x11 === false)
  const dup = splitMobaDuplicates(all.connections.sessions, [{ name: 'Switch', host: '192.0.2.30', port: 23, username: 'admin' }])
  check('mrng: duplicates are found like the MobaXterm ones', dup.duplicates === 1 && dup.fresh.length === 5)

  const conv = (inner: string): ReturnType<typeof mrngConnections> => mrngConnections(parseMrngDocument(`<Connections ConfVersion="1.2">${inner}</Connections>`).nodes)
  const old = conv('<Node Type="Container" Name="F/1" Username="u" Protocol="SSH2" Port="0"><Node Type="Connection" Name="" Hostname=" h.example.com " Inherit="True" Username="other"/></Node>')
  check('mrng very old file: one Inherit flag, a "/" in a folder name, a bad port, no name', JSON.stringify(old.sessions[0]) === JSON.stringify({ name: 'h.example.com', folder: 'F-1', protocol: 'ssh', host: 'h.example.com', port: 22, username: 'u', domain: '', secret: '' }), old.sessions[0])
  const odd = conv('<Node Type="Container" Name=".."><Node Name="a" Hostname="h" Protocol="Gopher&#xA;secret"/><Node Name="b&#x9;c" Hostname="h" Port="70000" Protocol="rdp"/></Node>')
  check('mrng: an unknown type is counted as Other (never the file’s text), dot folders dropped, control characters removed', odd.skipped[0]!.label === 'Other' && odd.sessions[0]!.name === 'bc' && odd.sessions[0]!.folder === '' && odd.sessions[0]!.port === 3389, odd)

  // Hostile and broken files.
  const bad = async (text: string): Promise<string> => rejects(openMrng(text))
  check('mrng refused: a DTD', (await bad('<?xml version="1.0"?><!DOCTYPE Connections SYSTEM "file:///c:/x"><Connections/>')) === 'dtd')
  check('mrng refused: an entity bomb', (await bad('<!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><Connections Name="&b;"/>')) === 'dtd')
  check('mrng refused: an undefined entity', (await bad('<Connections Name="&xxe;"/>')) === 'malformed')
  for (const [label, text] of [['unclosed', '<Connections><Node>'], ['crossed', '<Connections><a></b></Connections>'], ['two roots', '<Connections/><Connections/>'], ['half a tag', '<Connections Name="x'], ['text outside', '<Connections/>tail']] as const) {
    check(`mrng refused: ${label}`, (await bad(text)) === 'malformed')
  }
  check('mrng refused: too deep', (await bad(`<Connections>${'<Node>'.repeat(XML_MAX_DEPTH + 1)}${'</Node>'.repeat(XML_MAX_DEPTH + 1)}</Connections>`)) === 'too deep')
  check('mrng refused: too many elements', (await bad(`<Connections>${'<a/>'.repeat(100_001)}</Connections>`)) === 'too large')
  check('mrng refused: XML of something else, and text that is not XML', (await bad('<html/>')) === 'not an mRemoteNG connections file' && (await bad('Name;Protocol;Hostname')) === 'not an mRemoteNG connections file')
  const started = Date.now()
  await bad(`<Connections ${' '.repeat(2_000_000)}`)
  await bad(`<Connections ${'a="1" '.repeat(100_000)}>`)
  check('mrng: pathological input is read in linear time', Date.now() - started < 3000, Date.now() - started)
  check('mrng XML: entities, numeric references, comments, CDATA', (() => {
    const r = parseXml('<?xml version="1.0"?><!-- <x> --><a n="&lt;&amp;&quot;&#65;&#x42;"><![CDATA[<b>]]></a>')
    return r.attrs.get('n') === '<&"AB' && r.text === '<b>' && r.children.length === 0
  })())

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mrng-'))
  try {
    check('mrng: no installed file, then one', installedMrngFiles(dir).length === 0 && (fs.mkdirSync(path.join(dir, 'mRemoteNG')), fs.writeFileSync(path.join(dir, 'mRemoteNG', 'confCons.xml'), '﻿' + mrngFixture.sampleFile()), installedMrngFiles(dir).length === 1))
    check('mrng: a file with a byte order mark is read', names(await openMrng(readMrngText(installedMrngFiles(dir)[0]!))) === WANT)
    const big = path.join(dir, 'big.xml')
    fs.writeFileSync(big, '')
    fs.truncateSync(big, MRNG_MAX_BYTES + 1)
    let why = ''
    try {
      readMrngText(big)
    } catch (e) {
      why = e instanceof XmlError ? e.problem : 'other'
    }
    check('mrng refused: an oversized file', why === 'too large')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------- event log wording: nothing of an error message (0.32.0)
{
  const secretish = Object.assign(new TypeError("ENOENT: open 'C:\\Users\\someone\\host.example.com.txt'"), { code: 'ENOENT' })
  secretish.stack = `TypeError: ${secretish.message}\n    at save (C:\\Users\\someone\\app\\out\\main\\index.js:12:5)\n    at node:internal/process:1:2`
  check('events: an error is its type, code and code lines only', describeError(secretish) === 'TypeError ENOENT at index.js:12', describeError(secretish))
  check('events: a report from a window keeps the code line, not the words', describeError('Connecting to host.example.com failed (main-abc.js:44)') === 'error at main-abc.js:44' && describeError('admin@192.0.2.1 is not reachable') === 'error')
  check('events: a code only when it looks like one', errorCode({ code: 'host.example.com' }) === 'error' && errorCode({ code: 4 }) === '4' && errorCode(undefined) === 'error')
  const ends = ['', 'The remote shell exited.', 'Authentication failed for admin@192.0.2.1:22.', 'host.example.com:22: Timed out while waiting for handshake', 'connect ECONNREFUSED 192.0.2.1:22', 'The jump host for Lab is no longer saved.', 'Lab is not an SSH host.', 'host.example.com:22: connection closed.'].map(endReason)
  check('events: why a session ended, in fixed words', JSON.stringify(ends) === JSON.stringify(['closed by you', 'The remote shell exited.', 'authentication failed', 'timed out', 'ECONNREFUSED', 'jump host problem', 'other', 'connection closed']), ends)
}

console.log(failed ? `QUICK FAIL (${failed})` : 'QUICK PASS')
process.exit(failed ? 1 : 0)
