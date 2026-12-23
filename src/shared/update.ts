// The "Check for updates" rules: pure, so the quick test can check them. The network part is src/main/updates.ts.

export const RELEASE_API = 'https://api.github.com/repos/sathishj3257/termbridge/releases/latest'
/** The only place "Download" may open: this project's pages on GitHub. */
export const RELEASE_PAGE_PREFIX = 'https://github.com/sathishj3257/termbridge/'
/** Automatic checks run at most this often. */
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000
export const NOTES_MAX = 20000

export interface Version {
  major: number
  minor: number
  patch: number
  /** Dot-separated pre-release identifiers (empty for a release). */
  pre: string[]
}

/** "v0.24.0", "0.24.0-beta.1": the numbers, or null when the text is not a version. */
export function parseVersion(text: unknown): Version | null {
  if (typeof text !== 'string') return null
  const m = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,50}))?(?:\+[0-9A-Za-z.-]*)?$/.exec(text.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] }
}

/** Semver order: negative when a < b, 0 when equal, positive when a > b. A pre-release is below its release. */
export function compareVersions(a: Version, b: Version): number {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

/** Whether tag `latest` is a newer version than `current`; false when either is not a version. */
export function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest)
  const b = parseVersion(current)
  return !!a && !!b && compareVersions(a, b) > 0
}

export interface Release {
  /** The version without a leading v. */
  version: string
  /** The release page (always under RELEASE_PAGE_PREFIX). */
  url: string
  /** The release text, plain. */
  notes: string
  /** A draft or pre-release: never offered. */
  skip: boolean
}

/** Whether a link may be opened by "Download". */
export function isReleaseUrl(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith(RELEASE_PAGE_PREFIX) && url.length < 500 && !/[\s\u0000-\u001f]/.test(url)
}

/** What GitHub's "latest release" answer says, checked: null when it is not a usable answer. */
export function tidyRelease(raw: unknown): Release | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const v = parseVersion(r['tag_name'])
  if (!v) return null
  const version = `${v.major}.${v.minor}.${v.patch}${v.pre.length ? '-' + v.pre.join('.') : ''}`
  const url = isReleaseUrl(r['html_url']) ? r['html_url'] : `${RELEASE_PAGE_PREFIX}releases`
  const notes = typeof r['body'] === 'string' ? r['body'].replace(/\r\n?/g, '\n').slice(0, NOTES_MAX) : ''
  return { version, url, notes, skip: r['draft'] === true || r['prerelease'] === true }
}

/** Whether the automatic check is due: switched on, and not done in the last 24 hours (a clock that went backwards counts as due). */
export function autoCheckDue(enabled: boolean, lastCheck: number, now: number): boolean {
  if (!enabled) return false
  if (!Number.isFinite(lastCheck) || lastCheck <= 0) return true
  return now < lastCheck || now - lastCheck >= CHECK_EVERY_MS
}

export type UpdateStatus = 'available' | 'current' | 'failed'

export interface UpdateCheck {
  status: UpdateStatus
  /** The newer version, for 'available'. */
  version?: string
}
