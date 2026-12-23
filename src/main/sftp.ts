import type { FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import fs from 'node:fs'
import path from 'node:path'
import type { SftpEntry } from '../shared/types'

type Progress = (text: string) => void

function call<T>(fn: (cb: (err: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((err, value) => (err ? reject(err) : resolve(value))))
}

function run(fn: (cb: (err?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => fn((err) => (err ? reject(err) : resolve())))
}

/** Joins remote (POSIX) path segments. */
export function rjoin(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

async function isDir(sftp: SFTPWrapper, dir: string, entry: FileEntryWithStats): Promise<boolean> {
  if (!entry.attrs.isSymbolicLink()) return entry.attrs.isDirectory()
  // Follow the link; a dangling link is listed as a plain file.
  return call<Stats>((cb) => sftp.stat(rjoin(dir, entry.filename), cb)).then(
    (s) => s.isDirectory(),
    () => false
  )
}

export async function list(sftp: SFTPWrapper, dir: string): Promise<{ path: string; entries: SftpEntry[] }> {
  const abs = await call<string>((cb) => sftp.realpath(dir || '.', cb))
  const raw = await call<FileEntryWithStats[]>((cb) => sftp.readdir(abs, cb))
  const entries = await Promise.all(
    raw.map(async (e) => ({
      name: e.filename,
      dir: await isDir(sftp, abs, e),
      size: e.attrs.size,
      mtime: e.attrs.mtime
    }))
  )
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
  return { path: abs, entries }
}

function transferOptions(label: string, progress: Progress): { step: (done: number, chunk: number, total: number) => void } {
  let last = 0
  return {
    step: (done, _chunk, total) => {
      const now = Date.now()
      if (now - last < 200 && done < total) return
      last = now
      progress(`${label} ${total ? Math.floor((done / total) * 100) : 100}%`)
    }
  }
}

/** Downloads a remote file, or a whole directory tree. Returns the number of files copied. */
export async function download(
  sftp: SFTPWrapper,
  remote: string,
  local: string,
  dir: boolean,
  progress: Progress
): Promise<number> {
  if (!dir) {
    const opts = transferOptions(`Downloading ${path.posix.basename(remote)}`, progress)
    await run((cb) => sftp.fastGet(remote, local, opts, cb))
    return 1
  }
  await fs.promises.mkdir(local, { recursive: true })
  let count = 0
  for (const e of await call<FileEntryWithStats[]>((cb) => sftp.readdir(remote, cb))) {
    const child = rjoin(remote, e.filename)
    // Names come from the server: never let one escape the folder being written.
    const safe = path.basename(e.filename)
    if (!safe || safe === '.' || safe === '..') continue
    count += await download(sftp, child, path.join(local, safe), await isDir(sftp, remote, e), progress)
  }
  return count
}

/** Uploads a local file, or a whole directory tree. Returns the number of files copied. */
export async function upload(sftp: SFTPWrapper, local: string, remote: string, progress: Progress): Promise<number> {
  const stat = await fs.promises.stat(local)
  if (!stat.isDirectory()) {
    const opts = transferOptions(`Uploading ${path.basename(local)}`, progress)
    await run((cb) => sftp.fastPut(local, remote, opts, cb))
    return 1
  }
  if (!(await exists(sftp, remote))) await run((cb) => sftp.mkdir(remote, cb))
  let count = 0
  for (const name of await fs.promises.readdir(local)) {
    count += await upload(sftp, path.join(local, name), rjoin(remote, name), progress)
  }
  return count
}

export function exists(sftp: SFTPWrapper, remote: string): Promise<boolean> {
  return call<Stats>((cb) => sftp.stat(remote, cb)).then(
    () => true,
    () => false
  )
}

export function stat(sftp: SFTPWrapper, remote: string): Promise<Stats> {
  return call<Stats>((cb) => sftp.stat(remote, cb))
}

/** Writes over an existing file (no rename), so its owner and permissions stay as they are. */
export function writeInPlace(sftp: SFTPWrapper, remote: string, data: Buffer): Promise<void> {
  return run((cb) => sftp.writeFile(remote, data, cb))
}

/** The folder an SFTP session starts in: the user's home folder on the server. */
export function home(sftp: SFTPWrapper): Promise<string> {
  return call<string>((cb) => sftp.realpath('.', cb))
}

export function mkdir(sftp: SFTPWrapper, remote: string): Promise<void> {
  return run((cb) => sftp.mkdir(remote, cb))
}

/** Deletes a file or an EMPTY directory; the server refuses a directory that has content. */
export function remove(sftp: SFTPWrapper, remote: string, dir: boolean): Promise<void> {
  return run((cb) => (dir ? sftp.rmdir(remote, cb) : sftp.unlink(remote, cb)))
}

/** Picks `name`, or `name (2)`, `name (3)`... so a download never overwrites a local file. */
export function freeLocalPath(dir: string, name: string): string {
  const ext = path.extname(name)
  const base = path.basename(name, ext)
  let candidate = path.join(dir, name)
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(dir, `${base} (${n})${ext}`)
  return candidate
}
