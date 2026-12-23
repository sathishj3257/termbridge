// Saving an edited remote file (0.26.0): what a failed save means, whether a file may be replaced by a new one (rename)
// instead of being written over, and the words of the pop-up. Pure functions, no I/O, so quick-test.mts can check them.
//
// The event log never gets file names, host names, paths or user names: it gets `failureLabel()` (a fixed word) at most.

export type SaveFailure = 'permission' | 'space' | 'readonly' | 'gone' | 'connection' | 'other'

export interface Classified {
  kind: SaveFailure
  /** The SFTP status code or system error code, when the error carries one. */
  code?: string
  /** The server's own words, trimmed; for the pop-up only (it may contain a path), never for the event log. */
  message: string
}

/** SFTP status codes (the protocol's own numbers; ssh2 puts them in `err.code`). */
export const SFTP = { NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4, NO_CONNECTION: 6, CONNECTION_LOST: 7, OP_UNSUPPORTED: 8, WRITE_PROTECT: 12, NO_SPACE: 14, QUOTA: 15 } as const

/** True when the failure means "no usable connection", so the upload should wait for a reconnect. */
export function connectionProblem(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (code === SFTP.NO_CONNECTION || code === SFTP.CONNECTION_LOST) return true
  return /not connected|did not open an SFTP|closed|ended|not writable|No response|ECONN|socket|Channel|timed out/i.test(err instanceof Error ? err.message : String(err))
}

/**
 * Sorts a failure into a category. `stage` says where it happened: SFTP's generic "Failure" (4) while data is being written
 * is how most servers report a full disk, so it counts as "no space" there and as "other" anywhere else.
 */
export function classifySaveError(err: unknown, stage: 'write' | 'other' = 'other'): Classified {
  const raw = err instanceof Error ? err.message : String(err)
  const message = raw.replace(/\s+/g, ' ').trim().slice(0, 300)
  const c = (err as { code?: unknown } | null)?.code
  const code = typeof c === 'number' ? String(c) : typeof c === 'string' && /^[A-Za-z0-9_]{1,20}$/.test(c) ? c : undefined
  const done = (kind: SaveFailure): Classified => ({ kind, message, ...(code ? { code } : {}) })
  if (connectionProblem(err)) return done('connection')
  // The server's words first: they are more exact than the status code (many servers answer "Failure" to everything).
  if (/No space left|ENOSPC|quota|EDQUOT|disk full|not enough space/i.test(raw)) return done('space')
  if (/Read-only file system|EROFS/i.test(raw)) return done('readonly')
  if (/Permission denied|EACCES|EPERM|Operation not permitted/i.test(raw)) return done('permission')
  if (c === SFTP.NO_SPACE || c === SFTP.QUOTA) return done('space')
  if (c === SFTP.WRITE_PROTECT) return done('readonly')
  if (c === SFTP.PERMISSION_DENIED) return done('permission')
  if (c === SFTP.NO_SUCH_FILE || /No such file/i.test(raw)) return done('gone')
  if (c === SFTP.FAILURE && stage === 'write') return done('space')
  return done('other')
}

/** The words for the event log: fixed, no names. */
export function failureLabel(c: Classified): string {
  switch (c.kind) {
    case 'permission': return 'permission denied'
    case 'space': return 'no space or quota'
    case 'readonly': return 'read-only file system'
    case 'gone': return 'file or folder gone'
    case 'connection': return 'connection problem'
    default: return c.code ? `other, code ${c.code}` : 'other'
  }
}

/** The sentence at the top of the pop-up. */
export function failureSentence(c: Classified): string {
  switch (c.kind) {
    case 'permission': return "You don't have permission to write this file on the server."
    case 'space': return 'The server is out of disk space (or your quota is full).'
    case 'readonly': return "The server's file system is read-only."
    case 'gone': return 'The file or its folder no longer exists on the server.'
    case 'connection': return 'The connection to the server was lost.'
    default: return `The server refused the save: ${c.message || 'no reason given'}`
  }
}

export const SAFE_LINE = 'Your changes are safe in the local copy.'
export const INCOMPLETE_LINE = 'The file on the server may now be incomplete.'

/** The whole pop-up: title (names allowed here, they are shown to the user only), the sentence, and the detail under it. */
export function saveErrorText(name: string, host: string, c: Classified, incomplete: boolean): { title: string; message: string; detail: string } {
  return {
    title: `Couldn't save ${name} to ${host}`,
    message: failureSentence(c),
    detail: incomplete ? `${SAFE_LINE}\n\n${INCOMPLETE_LINE}` : SAFE_LINE
  }
}

export interface RemoteIds {
  uid?: number
  gid?: number
  /** Hard links to the file (from the `ls -l` text of a directory listing; ssh2's attributes do not have it). */
  nlink?: number
}

/**
 * Replacing a file by rename gives it a new inode: hard links, another owner's file, ACLs would be lost. Returns why the file
 * must be written in place instead, or null when the rename is safe. `tmp` is the temporary file we just created (it is owned by
 * whoever we log in as, so comparing owners tells whether we could give the file back to its owner).
 */
export function inPlaceReason(orig: RemoteIds, tmp: RemoteIds): string | null {
  if (typeof orig.nlink === 'number' && orig.nlink > 1) return 'the file has other hard links'
  if (typeof orig.uid === 'number' && typeof tmp.uid === 'number' && orig.uid !== tmp.uid) return 'the file belongs to another user'
  if (typeof orig.gid === 'number' && typeof tmp.gid === 'number' && orig.gid !== tmp.gid) return 'the file belongs to another group'
  return null
}

/** What to do when the temporary file could not be created or written. Only "the folder is not writable" falls back to writing in place. */
export function tempFailureAction(kind: SaveFailure): 'in-place' | 'fail' {
  return kind === 'permission' ? 'in-place' : 'fail'
}

/** The hard-link count from an `ls -l` style line (the "longname" of an SFTP directory entry), or undefined. */
export function nlinkFromLongname(longname: string | undefined): number | undefined {
  const m = /^[-dlcbps?][-rwxsStT?]{9}[.+@]?\s+(\d+)\s/.exec(longname ?? '')
  return m ? Number(m[1]) : undefined
}

/** Name of the temporary file next to the original: `.<name>.tb-<random>.tmp`, short enough for any file system. */
export function tempName(name: string, random: string, ext = 'tmp'): string {
  const base = name.length > 100 ? name.slice(0, 100) : name
  return `.${base}.tb-${random}.${ext}`
}

/** What a failure to write the local copy (the first download) means, in words; undefined when it is not a local-disk problem. */
export function localWriteProblem(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return undefined
  switch (code) {
    case 'ENOSPC':
    case 'EDQUOT': return 'The disk on this PC is full.'
    case 'EACCES':
    case 'EPERM': return "You don't have permission to write to the folder for local copies."
    case 'EROFS': return 'The folder for local copies is read-only.'
    case 'ENOENT':
    case 'ENOTDIR':
    case 'ENAMETOOLONG':
    case 'EMFILE':
    case 'EBUSY':
    case 'EIO': return 'The folder for local copies could not be used.'
    default: return undefined
  }
}
