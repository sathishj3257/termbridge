import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifySpawnError, forcedSpawnCode, HELPERS, type HelperFault, type HelperId } from '../shared/helper'

// One way to find, start and explain the helper programs (ptyhost.exe, serialhost.exe, rdphost.exe): src/shared/helper.ts holds the words.

export type HelperLookup = { ok: true; exe: string } | { ok: false; fault: HelperFault }

/**
 * Where a helper may be: next to the app when installed, under vendor/ when run from source.
 * Test hook: TERMBRIDGE_TEST_HELPER_DIR makes `<that folder>\<helper>\<helper>.exe` the only place looked at.
 */
function candidates(id: HelperId): string[] {
  const { exe } = HELPERS[id]
  const test = process.env['TERMBRIDGE_TEST_HELPER_DIR']
  if (test !== undefined) return [path.join(test, id, exe)]
  return [path.join(process.resourcesPath ?? '', id, exe), path.join(__dirname, '..', '..', 'vendor', id, exe)]
}

/** The helper's path, or what is wrong: no folder at all, a folder without the program, or a program that cannot even be opened. */
export function locateHelper(id: HelperId): HelperLookup {
  const places = candidates(id)
  let unreadable: HelperFault | undefined
  for (const exe of places) {
    if (!fs.existsSync(exe)) continue
    try {
      fs.accessSync(exe, fs.constants.R_OK)
      return { ok: true, exe }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'EACCES'
      unreadable ??= { kind: 'blocked', folder: path.dirname(exe), code }
    }
  }
  if (unreadable) return { ok: false, fault: unreadable }
  // The folder that is there (the program is not), else the first place it should have been.
  const folder = places.map((p) => path.dirname(p)).find((d) => fs.existsSync(d))
  return { ok: false, fault: folder ? { kind: 'no-file', folder } : { kind: 'no-folder', folder: path.dirname(places[0]!) } }
}

/** Starts a helper. Test hook: with TERMBRIDGE_TEST_HELPER_SPAWN_ERROR set, a program that does not exist is started instead, so the start really fails. */
export function startHelper(exe: string, args: string[], options: SpawnOptions): ChildProcess {
  if (forcedSpawnCode(process.env)) return spawn(path.join(os.tmpdir(), 'termbridge-test-no-such-helper', 'helper.exe'), args, options)
  return spawn(exe, args, options)
}

/** What the failed start of the program at `exe` was ('error' event of the child). */
export function spawnFault(exe: string, err: NodeJS.ErrnoException): HelperFault {
  const folder = path.dirname(exe)
  const forced = forcedSpawnCode(process.env)
  return forced ? classifySpawnError(folder, forced) : classifySpawnError(folder, err.code, err.errno, err.message)
}

/** What it means when the program started and ended before it said anything. */
export function earlyExitFault(exe: string, code: number | null): HelperFault {
  return { kind: 'no-start', folder: path.dirname(exe), detail: `it ended at once${code === null ? '' : `, exit code ${code}`}` }
}

/** The nearest folder at or above `folder` that exists (a missing helper folder opens its parent). */
export function nearestFolder(folder: string): string {
  let dir = folder
  for (let i = 0; i < 8 && !fs.existsSync(dir); i++) {
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return dir
}
