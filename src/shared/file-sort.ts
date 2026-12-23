// How the file panel orders and shows its list: sort by name, size or modified time, folders always above files.
// Pure (no page, no Electron), so the quick test can check it.

export const SORT_KEYS = ['name', 'size', 'mtime'] as const
export type SortKey = (typeof SORT_KEYS)[number]

export interface SortSpec {
  key: SortKey
  /** True: the reverse order of the chosen column. */
  desc: boolean
}

export const DEFAULT_SORT: SortSpec = { key: 'name', desc: false }

export function isSortKey(v: unknown): v is SortKey {
  return typeof v === 'string' && (SORT_KEYS as readonly string[]).includes(v)
}

/** A saved sort: anything that is not a known column or a boolean falls back to the default. */
export function tidySort(key: unknown, desc: unknown): SortSpec {
  return { key: isSortKey(key) ? key : DEFAULT_SORT.key, desc: desc === true }
}

/** The sort after a click on a column header: the same column again reverses it, another column starts ascending. */
export function nextSort(current: SortSpec, key: SortKey): SortSpec {
  return current.key === key ? { key, desc: !current.desc } : { key, desc: false }
}

/** What a listing row needs to be ordered (the file panel's SftpEntry has more). */
export interface Sortable {
  name: string
  dir: boolean
  size: number
  /** Seconds since the Unix epoch; 0 when the server did not say. */
  mtime: number
}

// Digits count as numbers (file2 before file10) and case and accents do not matter: how a person expects names to be ordered.
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Names in the order a person expects: case-insensitive, numbers by value. Names the collator calls equal (A and a) are ordered by their characters so the result never depends on the input order. */
export function compareNames(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)
}

const num = (v: number): number => (Number.isFinite(v) ? v : 0)

/**
 * The listing in the order of `spec`. Folders stay above files whatever the column and the direction; each group is
 * ordered by the column, and equal values fall back to the name (always ascending, so the order is stable). A folder's
 * own size means nothing, so by size the folders are in name order.
 */
export function sortEntries<T extends Sortable>(entries: readonly T[], spec: SortSpec): T[] {
  const sign = spec.desc ? -1 : 1
  return [...entries].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1
    let by = 0
    if (spec.key === 'name') by = compareNames(a.name, b.name) * sign
    else if (spec.key === 'mtime') by = (num(a.mtime) - num(b.mtime)) * sign
    else if (!a.dir) by = (num(a.size) - num(b.size)) * sign
    return by || compareNames(a.name, b.name)
  })
}

/** A size for people: 0 B, 1.5 KB, 12 MB, 3.2 GB. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`
}

const two = (n: number): string => String(n).padStart(2, '0')

/** A modified time (seconds since the epoch) as local `YYYY-MM-DD HH:MM`; empty when the server gave none. */
export function formatModified(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const d = new Date(seconds * 1000)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}
