// "Check for updates": asks GitHub for the latest release of this project and compares its tag with the running version.
// Nothing is downloaded or installed; "Download" only opens the release page in the browser. The event log gets fixed wording
// and the version number of a release (public), a status code or an error code: never a host, user, path or link.
import { net, shell } from 'electron'
import { autoCheckDue, isNewer, isReleaseUrl, RELEASE_API, tidyRelease, type Release, type UpdateCheck } from '../shared/update'
import { logEvent } from './events'

const TIMEOUT_MS = 10_000
const MAX_BODY = 1_000_000

export interface UpdateStore {
  updateState: { auto: boolean; lastCheck: number; skipped: string }
  setUpdateState(change: Partial<{ auto: boolean; lastCheck: number; skipped: string }>): void
}

export interface UpdaterDeps {
  store: UpdateStore
  /** The running version. */
  version: string
  /** Where the answer comes from (a test points this at a local server). */
  url?: string
  /** Tells the main window a newer version exists. */
  announce(version: string): void
}

/** A short code for the event log: the HTTP status, or the network error name. */
function failureCode(err: unknown): string {
  const text = err instanceof Error ? `${err.name} ${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err)
  if (/abort|timeout|timed out/i.test(text)) return 'timeout'
  const m = /(ERR_[A-Z_]+|E[A-Z]{3,}\b)/.exec(text)
  return m ? m[1]! : 'error'
}

export class Updater {
  private latest: Release | undefined
  private running: Promise<UpdateCheck> | undefined

  constructor(private readonly deps: UpdaterDeps) {}

  private get url(): string {
    return this.deps.url || RELEASE_API
  }

  /** The automatic check: only when switched on and not done within the last 24 hours. */
  async autoCheck(now = Date.now()): Promise<UpdateCheck | undefined> {
    const s = this.deps.store.updateState
    if (!autoCheckDue(s.auto, s.lastCheck, now)) return undefined
    return this.check(false)
  }

  /** Asks GitHub. `manual`: the user asked, so a version they skipped is offered again. Never throws. */
  check(manual: boolean): Promise<UpdateCheck> {
    this.running ??= this.run(manual).finally(() => (this.running = undefined))
    return this.running
  }

  private async run(manual: boolean): Promise<UpdateCheck> {
    const failed = (code: string): UpdateCheck => {
      logEvent('info', 'update', `Update check failed (${code})`)
      return { status: 'failed' }
    }
    try {
      this.deps.store.setUpdateState({ lastCheck: Date.now() })
    } catch {
      // Not being able to remember the time only means the next start checks again.
    }
    let raw: unknown
    try {
      const res = await net.fetch(this.url, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `TermBridge/${this.deps.version}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow'
      })
      if (!res.ok) return failed(String(res.status))
      const text = await res.text()
      if (text.length > MAX_BODY) return failed('too large')
      try {
        raw = JSON.parse(text)
      } catch {
        return failed('bad reply')
      }
    } catch (err) {
      return failed(failureCode(err))
    }
    const release = tidyRelease(raw)
    if (!release) return failed('bad reply')
    if (release.skip || !isNewer(release.version, this.deps.version)) {
      this.latest = undefined
      logEvent('info', 'update', 'Update check: up to date')
      return { status: 'current' }
    }
    this.latest = release
    logEvent('info', 'update', `Update check: ${release.version} available`)
    if (manual || this.deps.store.updateState.skipped !== release.version) this.deps.announce(release.version)
    return { status: 'available', version: release.version }
  }

  /** The release text of the version offered, plain. */
  notes(): string {
    return this.latest?.notes || 'No release notes were published for this version.'
  }

  /** Opens the release page in the browser, when it is one of this project's pages. */
  async download(): Promise<boolean> {
    const url = this.latest?.url
    if (!isReleaseUrl(url)) return false
    logEvent('info', 'update', 'Opening the release page')
    await shell.openExternal(url)
    return true
  }

  /** Remember that the user does not want to hear about the version offered. */
  skip(): void {
    if (this.latest) this.deps.store.setUpdateState({ skipped: this.latest.version })
  }
}
