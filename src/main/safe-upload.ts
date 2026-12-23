// Uploads an edited file so that a failure can never damage the server's copy.
//
// The old way (`sftp.writeFile` over the file) truncates it first: a full disk or a quota in the middle of the write left half a file.
// Now the new content goes to a temporary file in the same folder, is flushed, gets the original's permissions, and then replaces the
// original in one step (posix-rename@openssh.com when the server has it). Anything that goes wrong removes the temporary file and leaves
// the original untouched. The rename gives the file a new inode, so when we could not give it back (another owner, other hard links, a
// read-only original) the old in-place write is used instead; so it is when the folder does not let us create files at all.
import crypto from 'node:crypto'
import path from 'node:path'
import type { SFTPWrapper, Stats } from 'ssh2'
import { classifySaveError, inPlaceReason, nlinkFromLongname, SFTP, tempFailureAction, tempName, type RemoteIds } from '../shared/save-safety'
import { rjoin, writeInPlace } from './sftp'

export type UploadMethod = 'replace' | 'in-place'

export interface UploadOutcome {
  method: UploadMethod
  /** Why the file was written in place, when it was (for the event log: fixed wording only). */
  fallback?: 'folder' | 'owner' | 'links' | 'group' | 'mode' | 'unreadable'
}

/** An upload that failed. `stage` is where; `inPlace` says the server's file was being written over (it may be left incomplete). */
export class UploadError extends Error {
  constructor(readonly error: unknown, readonly stage: 'write' | 'other', readonly inPlace: boolean) {
    super(error instanceof Error ? error.message : String(error))
    ;(this as { code?: unknown }).code = (error as { code?: unknown } | null)?.code
  }
}

const done = <T>(fn: (cb: (err: Error | null | undefined, value?: T) => void) => void): Promise<T> =>
  new Promise((resolve, reject) => fn((err, value) => (err ? reject(err) : resolve(value as T))))

const MODE_BITS = 0o7777

/** Test/debug aid: the extension names the server told us about. */
function hasExtension(sftp: SFTPWrapper, name: string): boolean {
  return (sftp as unknown as { _extensions?: Record<string, string> })._extensions?.[name] === '1'
}

/** Writes `data` at offset 0, several requests at a time. */
function writeAll(sftp: SFTPWrapper, handle: Buffer, data: Buffer): Promise<void> {
  const CHUNK = 32768
  const WINDOW = 16
  return new Promise((resolve, reject) => {
    let next = 0
    let inflight = 0
    let failure: Error | null = null
    let finished = false
    const pump = (): void => {
      if (finished) return
      while (!failure && inflight < WINDOW && next < data.length) {
        const off = next
        const len = Math.min(CHUNK, data.length - off)
        next += len
        inflight++
        sftp.write(handle, data, off, len, off, (err) => {
          inflight--
          if (err && !failure) failure = err
          pump()
        })
      }
      if (inflight === 0 && (failure || next >= data.length)) {
        finished = true
        if (failure) reject(failure)
        else resolve()
      }
    }
    pump()
  })
}

async function removeQuietly(sftp: SFTPWrapper, remote: string): Promise<void> {
  await done<void>((cb) => sftp.unlink(remote, cb)).catch(() => {})
}

/** The hard-link count of `name` in `dir`, read from the directory listing's `ls -l` text; undefined when the server does not give it. */
async function linkCount(sftp: SFTPWrapper, dir: string, name: string): Promise<number | undefined> {
  try {
    const list = await done<Array<{ filename: string; longname: string }>>((cb) => sftp.readdir(dir, cb as never))
    return nlinkFromLongname(list.find((f) => f.filename === name)?.longname)
  } catch {
    return undefined
  }
}

/** Puts the temporary file in the original's place. posix-rename replaces in one step; a plain rename may refuse an existing target. */
async function replaceWith(sftp: SFTPWrapper, tmp: string, remote: string): Promise<void> {
  if (hasExtension(sftp, 'posix-rename@openssh.com')) {
    try {
      await done<void>((cb) => sftp.ext_openssh_rename(tmp, remote, cb as never))
      return
    } catch (err) {
      // "Operation unsupported" means the server lied about the extension: carry on with a plain rename. Anything else is final.
      if ((err as { code?: unknown }).code !== SFTP.OP_UNSUPPORTED) throw err
    }
  }
  try {
    await done<void>((cb) => sftp.rename(tmp, remote, cb))
    return
  } catch (err) {
    // The target exists and this server will not replace it. Move the original aside (never delete it first), put the new one
    // in its place, and put the original back if that fails.
    const exists = await done<Stats>((cb) => sftp.stat(remote, cb)).then(() => true, () => false)
    if (!exists) throw err
  }
  const aside = rjoin(path.posix.dirname(remote), tempName(path.posix.basename(remote), crypto.randomBytes(4).toString('hex'), 'bak'))
  await done<void>((cb) => sftp.rename(remote, aside, cb))
  try {
    await done<void>((cb) => sftp.rename(tmp, remote, cb))
  } catch (err) {
    await done<void>((cb) => sftp.rename(aside, remote, cb)).catch(() => {})
    throw err
  }
  await removeQuietly(sftp, aside)
}

/**
 * Uploads `data` as `remote`. `createIfMissing` lets it make a file that is not there yet (a copy saved to another folder); without
 * it a vanished file is an error. Throws `UploadError`; the server's file is then as it was, unless `inPlace` is set.
 */
export async function safeUpload(sftp: SFTPWrapper, remote: string, data: Buffer, createIfMissing = false): Promise<UploadOutcome> {
  const fail = (err: unknown, stage: 'write' | 'other' = 'other', inPlace = false): never => {
    throw err instanceof UploadError ? err : new UploadError(err, stage, inPlace)
  }
  const inPlaceNow = async (fallback: UploadOutcome['fallback']): Promise<UploadOutcome> => {
    try {
      await writeInPlace(sftp, remote, data)
    } catch (err) {
      return fail(err, 'write', true)
    }
    return { method: 'in-place', fallback }
  }

  let orig: Stats | null = null
  try {
    orig = await done<Stats>((cb) => sftp.stat(remote, cb))
  } catch (err) {
    if (!(createIfMissing && classifySaveError(err).kind === 'gone')) return fail(err)
  }
  const dir = path.posix.dirname(remote)
  const name = path.posix.basename(remote)

  if (orig) {
    // Only a file we could write in place may be replaced by rename: otherwise a file marked read-only (or ours only by the folder) would be
    // replaced against its own permissions. Opening it for writing, without truncating, is the exact test.
    try {
      const probe = await done<Buffer>((cb) => sftp.open(remote, 'r+', cb as never))
      await done<void>((cb) => sftp.close(probe, cb)).catch(() => {})
    } catch (err) {
      return fail(err)
    }
  }
  // A link to the real file: replacing the link by rename would turn it into a plain file. Write through it instead.
  if (orig && (await done<Stats>((cb) => sftp.lstat(remote, cb)).then((l) => l.isSymbolicLink(), () => false))) return inPlaceNow('links')
  const nlink = orig ? await linkCount(sftp, dir, name) : undefined

  const tmp = rjoin(dir, tempName(name, crypto.randomBytes(4).toString('hex')))
  let handle: Buffer
  try {
    handle = await done<Buffer>((cb) => sftp.open(tmp, 'wx', 0o600, cb as never))
  } catch (err) {
    // The folder does not let us create files: the only way to save is to write the file itself.
    if (tempFailureAction(classifySaveError(err).kind) === 'in-place' && orig) return inPlaceNow('folder')
    return fail(err)
  }
  let closed = false
  const abandon = async (): Promise<void> => {
    if (!closed) await done<void>((cb) => sftp.close(handle, cb)).catch(() => {})
    closed = true
    await removeQuietly(sftp, tmp)
  }
  try {
    if (orig) {
      let mine = await done<Stats>((cb) => sftp.fstat(handle, cb))
      if (typeof orig.gid === 'number' && mine.gid !== orig.gid) {
        // The folder may hand new files to its own group: try to give the file back to the original's group.
        await done<void>((cb) => sftp.fchown(handle, mine.uid, orig!.gid, cb)).catch(() => {})
        mine = await done<Stats>((cb) => sftp.fstat(handle, cb)).catch(() => mine)
      }
      const ids = (s: Stats): RemoteIds => ({ uid: s.uid, gid: s.gid })
      const why = inPlaceReason({ ...ids(orig), nlink }, ids(mine))
      if (why) {
        await abandon()
        return await inPlaceNow(why.includes('link') ? 'links' : why.includes('group') ? 'group' : 'owner')
      }
    }
    try {
      await writeAll(sftp, handle, data)
      if (hasExtension(sftp, 'fsync@openssh.com')) await done<void>((cb) => sftp.ext_openssh_fsync(handle, cb as never)).catch(() => {})
    } catch (err) {
      await abandon()
      return fail(err, 'write')
    }
    let modeOk = true
    try {
      await done<void>((cb) => sftp.fchmod(handle, (orig ? orig.mode & MODE_BITS : 0o644), cb))
    } catch {
      modeOk = false
    }
    await done<void>((cb) => sftp.close(handle, cb))
    closed = true
    if (!modeOk && orig) {
      // Its permissions cannot be copied: a rename would change them.
      await removeQuietly(sftp, tmp)
      return await inPlaceNow('mode')
    }
    await replaceWith(sftp, tmp, remote)
    return { method: 'replace' }
  } catch (err) {
    if (err instanceof UploadError) throw err
    await abandon()
    return fail(err)
  }
}
