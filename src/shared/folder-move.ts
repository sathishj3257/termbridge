// Moving a whole folder (with everything in it) into another folder: the path arithmetic, with no Electron or page code,
// so the store, the host list and the quick test all use the same rules.
// A folder path is "A/B/C" (forward slashes, no blank parts); the empty string is the top level.

/** The last part of a path: "A/B" -> "B". */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The folder above: "A/B" -> "A", "A" -> "" (top level). */
export function parentOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}

/** True when `path` is `of` itself or lies below it. */
export function isInside(path: string, of: string): boolean {
  return path === of || path.startsWith(of + '/')
}

/** Where `from` ends up when it is dropped into `target` ('' = top level): its own name under the target. */
export function movedPath(from: string, target: string): string {
  return target ? `${target}/${baseName(from)}` : baseName(from)
}

/** A folder cannot go into itself or one of its own sub-folders, and moving it where it already is changes nothing. */
export function canMoveFolder(from: string, target: string): boolean {
  if (!from) return false
  if (isInside(target, from)) return false
  return movedPath(from, target) !== from
}

/** Every path in the list and every level above each of them. */
export function withAncestors(paths: Iterable<string>): Set<string> {
  const all = new Set<string>()
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean)
    for (let i = 1; i <= parts.length; i++) all.add(parts.slice(0, i).join('/'))
  }
  return all
}

/** The path a folder or host folder gets when `from` is moved to `to`; paths outside `from` stay as they are. */
export function reparent(path: string, from: string, to: string): string {
  return isInside(path, from) ? to + path.slice(from.length) : path
}

export interface FolderMovePlan {
  /** The new path of the moved folder. */
  to: string
  /** The target already had a folder of that name: the two are combined. */
  merged: boolean
}

/** Plans moving `from` into `target`; null when that is not allowed. `existing` = every folder path that exists now (levels above need not be listed). */
export function planFolderMove(from: string, target: string, existing: Iterable<string>): FolderMovePlan | null {
  if (!canMoveFolder(from, target)) return null
  const to = movedPath(from, target)
  return { to, merged: withAncestors(existing).has(to) }
}

/** A list of folder paths after the move, each once, in the old order. */
export function reparentList(paths: string[], from: string, to: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of paths) {
    const next = reparent(p, from, to)
    if (next && !seen.has(next)) {
      seen.add(next)
      out.push(next)
    }
  }
  return out
}

/**
 * The closed-folder keys after the move. A moved folder keeps its open or closed state; when it was merged into a
 * folder that existed, that folder's own state wins (`existing` = the folder paths before the move).
 */
export function reparentCollapsed(keys: Iterable<string>, from: string, to: string, existing: Iterable<string>): string[] {
  const before = withAncestors(existing)
  const out = new Set<string>()
  for (const key of keys) {
    if (!isInside(key, from)) {
      out.add(key)
      continue
    }
    const next = reparent(key, from, to)
    if (!before.has(next)) out.add(next)
  }
  return [...out]
}
