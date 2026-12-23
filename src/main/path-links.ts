// Clickable file paths in terminals (0.30.0), main-process side: asking whether a path exists (remote over SFTP, local with fs)
// and opening a local path from a click. A file is NEVER executed or handed to the shell: only an editor gets it (or Explorer shows where it is).
import type { SFTPWrapper } from 'ssh2'
import fs from 'node:fs'
import path from 'node:path'
import { shell } from 'electron'
import { spawn } from 'node:child_process'
import { editorArgs, resolveLocal, type LinkKind } from '../shared/path-links'
import type { Result } from '../shared/types'
import { logEvent } from './events'
import * as files from './sftp'

export interface Found {
  kind: LinkKind
  /** The absolute path, with the server's home folder filled in for "~". */
  path: string
}

const MAX_PATHS = 16
const STAT_MS = 4000

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      }
    )
  })
}

/** Whether each remote path exists, and whether it is a folder (links are followed). `~` is the server's home folder. */
export async function statRemote(getSftp: () => Promise<SFTPWrapper>, paths: unknown): Promise<Found[]> {
  const list = (Array.isArray(paths) ? paths : []).filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 1100).slice(0, MAX_PATHS)
  if (!list.length) return []
  let sftp: SFTPWrapper
  try {
    sftp = await withTimeout(getSftp(), STAT_MS)
  } catch {
    return list.map((p) => ({ kind: 'none', path: p }))
  }
  let home: string | undefined
  return Promise.all(
    list.map(async (p): Promise<Found> => {
      try {
        let full = p
        if (p === '~' || p.startsWith('~/')) {
          home ??= await withTimeout(files.home(sftp), STAT_MS)
          full = home.replace(/\/+$/, '') + p.slice(1)
        }
        if (!full.startsWith('/')) return { kind: 'none', path: p }
        const st = await withTimeout(files.stat(sftp, full), STAT_MS)
        return { kind: st.isDirectory() ? 'dir' : 'file', path: full.length > 1 ? full.replace(/\/+$/, '') : full }
      } catch {
        return { kind: 'none', path: p }
      }
    })
  )
}

/** Whether each local Windows path exists. Only drive paths: no UNC or device names (a lookup on a server name could leak a sign-in). */
export async function statLocal(paths: unknown): Promise<Found[]> {
  const list = (Array.isArray(paths) ? paths : []).filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 1100).slice(0, MAX_PATHS)
  return Promise.all(
    list.map(async (p): Promise<Found> => {
      const full = resolveLocal(p, undefined)
      if (!full) return { kind: 'none', path: p }
      try {
        const st = await withTimeout(fs.promises.stat(full), STAT_MS)
        return { kind: st.isDirectory() ? 'dir' : 'file', path: full }
      } catch {
        return { kind: 'none', path: p }
      }
    })
  )
}

/** Test hook: with TERMBRIDGE_TEST_HELPER_OPEN=record nothing is opened; what would have been is in globalThis.__termbridgeLinks. */
function recorded(what: Record<string, unknown>): boolean {
  if (process.env['TERMBRIDGE_TEST_HELPER_OPEN'] !== 'record') return false
  const g = globalThis as { __termbridgeLinks?: Array<Record<string, unknown>> }
  ;(g.__termbridgeLinks ??= []).push(what)
  return true
}

/**
 * A click on a local path: a folder opens in Explorer; a file opens in the configured editor (at the line, for editors that take one),
 * or, with no editor set, Explorer shows where it is. Nothing is ever executed: the kind is checked again here, and a file is never
 * given to the shell to open.
 */
export async function openLocal(rawPath: unknown, editor: unknown, line: unknown, col: unknown): Promise<Result> {
  const full = typeof rawPath === 'string' ? resolveLocal(rawPath, undefined) : undefined
  if (!full) return { ok: false, message: 'That path cannot be opened.' }
  let isDir: boolean
  try {
    isDir = (await fs.promises.stat(full)).isDirectory()
  } catch {
    logEvent('info', 'link', 'Terminal link: path not found')
    return { ok: false, message: 'That path no longer exists.' }
  }
  const exe = typeof editor === 'string' ? editor.trim() : ''
  const n = typeof line === 'number' && Number.isInteger(line) ? line : undefined
  const c = typeof col === 'number' && Number.isInteger(col) ? col : undefined
  if (isDir) {
    logEvent('info', 'link', 'Opened a local folder from a terminal link')
    if (recorded({ action: 'open-folder', path: full })) return { ok: true, message: '' }
    const problem = await shell.openPath(full)
    return problem ? { ok: false, message: problem } : { ok: true, message: '' }
  }
  logEvent('info', 'link', 'Opened a local file from a terminal link')
  if (!exe || !path.isAbsolute(exe) || !fs.existsSync(exe)) {
    if (recorded({ action: 'reveal', path: full })) return { ok: true, message: '' }
    shell.showItemInFolder(full)
    return { ok: true, message: 'No editor is set (Settings), so the file is shown in its folder.' }
  }
  const args = editorArgs(exe, full, n, c)
  if (recorded({ action: 'edit', path: full, editor: exe, args })) return { ok: true, message: '' }
  return new Promise<Result>((resolve) => {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
    child.once('error', (err) => resolve({ ok: false, message: `Could not start the editor: ${err.message}` }))
    child.once('spawn', () => {
      child.unref()
      resolve({ ok: true, message: '' })
    })
  })
}

/** The fixed words the page may ask to be logged (never a path, name, host or link). */
export const LINK_LOG: Record<string, string> = {
  folder: 'Opened a remote folder from a terminal link',
  edit: 'Editing a remote file from a terminal link',
  missing: 'Terminal link: path not found'
}
