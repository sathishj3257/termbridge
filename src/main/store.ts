import { app, safeStorage } from 'electron'
import { tidyLoginCommand } from '../shared/after-login'
import { isInside, planFolderMove, reparent, reparentList, type FolderMovePlan } from '../shared/folder-move'
import { tidyColors, tidyFont, type TermColors, type TermFont } from '../shared/look'
import { CUSTOM_SHELL, MAX_SHELL_ARGS, MAX_SHELL_PATH, MAX_START_DIR, tidyShellId, tidyShellText } from '../shared/local-shell'
import { planProfileImport, profileNameProblem, resolveSignIn, tidyProfileName, tidyProfileUser } from '../shared/profiles'
import { isRestoreMode, type RestoreMode } from '../shared/session'
import { SERIAL_ENTER, tidySerial, type SerialSettings } from '../shared/serial'
import { tidyTabTitle } from '../shared/tab-title'
import { tidyEnter, type EnterKey } from '../shared/telnet'
import { tidyTime } from '../shared/timesheet'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  MACRO_MAX_CHARS,
  MACRO_MAX_NAME,
  MACRO_MAX_STEPS,
  isTerminalProtocol,
  TIMER_MAX,
  TIMER_MAX_DESC,
  type AuthType,
  type HostInfo,
  type HostInput,
  type MacroInfo,
  type MacroStep,
  type ProfileInfo,
  type ProfileInput,
  type ProfileSaveResult,
  type Protocol,
  type Snippet,
  type TimerInfo,
  type TimesheetConfig
} from '../shared/types'

/** The timesheet settings, kept here (not only in the page) because the main process writes the files and shows the reminder. */
export interface TimesheetSettings extends TimesheetConfig {
  /** The ISO week ("2026-W48") the reminder was last shown for. */
  shownWeek: string
}

const DEFAULT_TIMESHEET: TimesheetSettings = { folder: '', reminder: true, day: 5, time: '16:30', shownWeek: '' }

/** A recorded macro as kept in hosts.json: the steps are encrypted (they can hold a typed password), the rest is plain. */
interface StoredMacro {
  id: string
  name: string
  /** The steps as JSON, encrypted with the Windows user account (DPAPI), base64. */
  stepsEnc: string
  count: number
  duration: number
}

/** A password profile as kept in hosts.json: a name, an optional user name (plain) and an optional password (encrypted like a host's). */
interface StoredProfile {
  id: string
  name: string
  username?: string
  /** Encrypted with the Windows user account (DPAPI), base64. */
  passwordEnc?: string
}

interface StoredHost {
  id: string
  /** Missing means SSH. */
  protocol?: Protocol
  name: string
  host: string
  port: number
  username: string
  /** Windows domain, RDP only. */
  domain?: string
  authType: AuthType
  keyPath?: string
  jumpHostId?: string
  /** Folder path in the host list, e.g. "Lab/Build". Empty means top level. */
  folder?: string
  /** Id of the chosen icon; missing means automatic. */
  icon?: string
  /** Id of the chosen colour; missing means none. */
  color?: string
  x11: boolean
  /** Start a session log file on every connection (SSH only). */
  logSessions?: boolean
  /** SSH only: lines typed into the shell after login. Plain text on purpose (the editor says: no passwords). */
  loginCommand?: string
  reportFolder?: boolean
  /** Name shown on this host's tabs (any protocol); missing means the host name. */
  tabTitle?: string
  /** SSH only: this host's own terminal colours and font, whole sets (see shared/look.ts). */
  termColors?: TermColors
  termFont?: TermFont
  /** Signs in with this password profile instead of the host's own user name and password; a profile that no longer exists counts as none. */
  profileId?: string
  /** Local terminals only: the shell (see shared/local-shell.ts), for `custom` its program and arguments, and the start folder. Plain text, no secrets. */
  shell?: string
  shellPath?: string
  shellArgs?: string
  startDir?: string
  /** Telnet and COM ports: what Enter sends; COM ports: the port and its line settings, and local echo. Plain text, no secrets. */
  enter?: EnterKey
  serial?: SerialSettings
  localEcho?: boolean
  /** Encrypted with the Windows user account (DPAPI), base64. */
  passwordEnc?: string
  passphraseEnc?: string
}

interface Data {
  version: 1
  hosts: StoredHost[]
  /** "host:port" -> SHA256 fingerprint of the accepted host key. */
  knownHosts: Record<string, string>
  /** Folders made with "New folder", so they show in the host list while still empty. */
  folders: string[]
  /** Saved commands for the Snippets menu. */
  snippets: Snippet[]
  /** Recorded input, steps encrypted. */
  macros: StoredMacro[]
  /** Password profiles, passwords encrypted. */
  profiles: StoredProfile[]
  /**
   * Custom-shell local hosts this PC's user allowed to run their program: a hash of (program, arguments, start folder) each.
   * Hosts that arrive in a vault are not in it, and a host whose program was changed no longer matches.
   */
  approvals: string[]
  /** Stopwatches, countdowns and Pomodoros with their totals; plain, not secret. Not part of the vault export. */
  timers: TimerInfo[]
  settings: { xserverPath?: string; timesheet?: TimesheetSettings; alarmPopup?: boolean; restoreTabs?: RestoreMode; update?: { auto?: boolean; lastCheck?: number; skipped?: string } }
}

/** A host with its secrets decrypted. Stays in the main process. */
export interface HostSecrets extends Omit<StoredHost, 'passwordEnc' | 'passphraseEnc'> {
  /** What to sign in with. With a profile (see `profile`) these are already the profile's values: see resolveSignIn in shared/profiles.ts. */
  password?: string
  passphrase?: string
  /** Set when a password profile applies to this host (the profile exists). The name is for the user's eyes, never for the event log. */
  profile?: { id: string; name: string; passwordFromProfile: boolean }
}

/** Where a password typed after a refusal was kept. */
export interface KeptPassword {
  where: 'profile' | 'host'
  /** The profile's name and how many hosts use it (profile only). */
  profileName?: string
  usedBy?: number
}

interface VaultFile {
  format: 'termbridge-vault'
  version: 1
  salt: string
  iv: string
  tag: string
  data: string
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }

async function encrypt(text: string): Promise<string> {
  return (await safeStorage.encryptStringAsync(text)).toString('base64')
}

async function decrypt(enc: string | undefined): Promise<string | undefined> {
  if (!enc) return undefined
  try {
    return (await safeStorage.decryptStringAsync(Buffer.from(enc, 'base64'))).result
  } catch {
    // Encrypted under another Windows account or PC: unreadable here.
    return undefined
  }
}

export class Store {
  private readonly file = path.join(app.getPath('userData'), 'hosts.json')
  private data: Data = { version: 1, hosts: [], knownHosts: {}, folders: [], snippets: [], macros: [], profiles: [], approvals: [], timers: [], settings: {} }
  /** Quick-connect hosts: found by id like saved ones, but never written to disk, listed or exported. */
  private readonly temporary = new Map<string, StoredHost>()

  constructor() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Data>
      this.data = {
        version: 1,
        hosts: (parsed.hosts ?? []).map(tidyLook),
        knownHosts: parsed.knownHosts ?? {},
        folders: Array.isArray(parsed.folders) ? tidyFolders(parsed.folders) : [],
        snippets: Array.isArray(parsed.snippets) ? tidySnippets(parsed.snippets) : [],
        macros: Array.isArray(parsed.macros) ? tidyStoredMacros(parsed.macros) : [],
        profiles: Array.isArray(parsed.profiles) ? tidyStoredProfiles(parsed.profiles) : [],
        approvals: Array.isArray(parsed.approvals) ? parsed.approvals.filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)).slice(0, 2000) : [],
        timers: Array.isArray(parsed.timers) ? tidyTimers(parsed.timers) : [],
        settings: parsed.settings ?? {}
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Keep the unreadable file instead of overwriting it on the next save.
        try {
          fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`)
        } catch {
          /* nothing more we can do */
        }
      }
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2))
    fs.renameSync(tmp, this.file)
  }

  listHosts(): HostInfo[] {
    return this.data.hosts
      .map((h) => ({
        id: h.id,
        protocol: h.protocol ?? 'ssh',
        name: h.name,
        host: h.host,
        port: h.port,
        username: h.username,
        domain: h.domain,
        authType: h.authType,
        keyPath: h.keyPath,
        jumpHostId: h.jumpHostId,
        folder: h.folder,
        icon: h.icon,
        color: h.color,
        x11: h.x11,
        logSessions: h.logSessions,
        loginCommand: h.loginCommand,
        reportFolder: h.reportFolder,
        tabTitle: h.tabTitle,
        termColors: h.termColors,
        termFont: h.termFont,
        profileId: this.profileOf(h.profileId)?.id,
        shell: h.shell,
        shellPath: h.shellPath,
        shellArgs: h.shellArgs,
        startDir: h.startDir,
        enter: h.enter,
        serial: h.serial,
        localEcho: h.localEcho,
        hasPassword: !!h.passwordEnc,
        hasPassphrase: !!h.passphraseEnc
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** A host with its own secrets only: what the vault export writes. Nothing from a profile. */
  private async ownSecrets(id: string): Promise<HostSecrets | undefined> {
    const h = this.data.hosts.find((x) => x.id === id) ?? this.temporary.get(id)
    if (!h) return undefined
    const { passwordEnc, passphraseEnc, ...rest } = h
    return { ...rest, password: await decrypt(passwordEnc), passphrase: await decrypt(passphraseEnc) }
  }

  /**
   * A host as a connection needs it. The ONE place a password profile is applied: every way of connecting (SSH, SFTP, jump hosts, VNC, RDP,
   * edit locally) asks for its host here, so `username` and `password` are already what to sign in with (resolveSignIn).
   */
  async getHost(id: string): Promise<HostSecrets | undefined> {
    const host = await this.ownSecrets(id)
    if (!host) return undefined
    const profile = this.profileOf(host.profileId)
    if (!profile) return host
    const secret = { username: profile.username, password: await decrypt(profile.passwordEnc) }
    const r = resolveSignIn(host, host.password, secret)
    return { ...host, username: r.username, password: r.password, profile: { id: profile.id, name: profile.name, passwordFromProfile: r.passwordFromProfile } }
  }

  private profileOf(id: string | undefined): StoredProfile | undefined {
    return id ? this.data.profiles.find((p) => p.id === id) : undefined
  }

  listProfiles(): ProfileInfo[] {
    return this.data.profiles
      .map((p) => ({
        id: p.id,
        name: p.name,
        username: p.username ?? '',
        hasPassword: !!p.passwordEnc,
        usedBy: this.data.hosts.filter((h) => h.profileId === p.id).length
      }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
  }

  /** Creates or updates a profile. A string password sets it, null clears it, undefined keeps it. */
  async saveProfile(input: ProfileInput): Promise<ProfileSaveResult> {
    const existing = this.profileOf(typeof input.id === 'string' ? input.id : undefined)
    const problem = profileNameProblem(input.name, this.data.profiles, existing?.id)
    if (problem) return { ok: false, message: problem, id: '' }
    const profile: StoredProfile = {
      id: existing?.id ?? crypto.randomUUID(),
      name: tidyProfileName(input.name),
      username: tidyProfileUser(input.username) || undefined,
      passwordEnc: existing?.passwordEnc
    }
    if (input.password === null) profile.passwordEnc = undefined
    else if (typeof input.password === 'string' && input.password) profile.passwordEnc = await encrypt(input.password)
    // Look the slot up again: the list may have changed while the password was being encrypted.
    const slot = this.data.profiles.findIndex((p) => p.id === profile.id)
    if (slot >= 0) this.data.profiles[slot] = profile
    else this.data.profiles.push(profile)
    this.save()
    return { ok: true, message: '', id: profile.id }
  }

  /** Removes a profile; the hosts that used it go back to their own sign-in. Returns how many hosts that was. */
  deleteProfile(id: string): number {
    if (!this.profileOf(id)) return 0
    let cleared = 0
    for (const h of this.data.hosts) {
      if (h.profileId === id) {
        h.profileId = undefined
        cleared++
      }
    }
    this.data.profiles = this.data.profiles.filter((p) => p.id !== id)
    this.save()
    return cleared
  }

  /** Makes the hosts sign in with a profile (null: their own). Returns how many were changed; unknown hosts and an unknown profile change nothing. */
  setHostsProfile(hostIds: string[], profileId: string | null): number {
    if (profileId !== null && !this.profileOf(profileId)) return 0
    const wanted = new Set(hostIds)
    let changed = 0
    for (const h of this.data.hosts) {
      if (!wanted.has(h.id) || (h.profileId ?? null) === profileId) continue
      h.profileId = profileId ?? undefined
      changed++
    }
    if (changed) this.save()
    return changed
  }

  /**
   * A password the user typed after the saved one was refused, kept where the saved one lived: in the profile when the host signs in with one
   * (so every host using it gets it), else in the host. Quick-connect hosts are never saved (undefined).
   */
  async keepPassword(hostId: string, password: string): Promise<KeptPassword | undefined> {
    const h = this.data.hosts.find((x) => x.id === hostId)
    if (!h || !password) return undefined
    const profile = this.profileOf(h.profileId)
    if (profile && ((h.protocol ?? 'ssh') !== 'ssh' || h.authType === 'password')) {
      profile.passwordEnc = await encrypt(password)
      this.save()
      return { where: 'profile', profileName: profile.name, usedBy: this.data.hosts.filter((x) => x.profileId === profile.id).length }
    }
    h.passwordEnc = await encrypt(password)
    this.save()
    return { where: 'host' }
  }

  /** Whether a password typed for this host could be kept, and where (for the tick box's wording). */
  keepTarget(hostId: string): KeptPassword | undefined {
    const h = this.data.hosts.find((x) => x.id === hostId)
    if (!h) return undefined
    const profile = this.profileOf(h.profileId)
    if (profile && ((h.protocol ?? 'ssh') !== 'ssh' || h.authType === 'password')) {
      return { where: 'profile', profileName: profile.name, usedBy: this.data.hosts.filter((x) => x.profileId === profile.id).length }
    }
    return { where: 'host' }
  }

  /** Remembers a host for this run only (quick connect) and returns its id. Sign-in is by password, asked for on connect. */
  addTemporary(input: HostInput): string {
    const protocol = protocolOf(input.protocol)
    const id = crypto.randomUUID()
    const local = protocol === 'local'
    const serial = protocol === 'serial'
    const bare = local || serial
    this.temporary.set(id, {
      id,
      protocol,
      name: input.name.trim() || (local ? 'Local terminal' : serial ? serialFields(input).serial?.port || 'COM port' : input.host.trim()),
      host: local ? LOCAL_HOST : serial ? SERIAL_HOST : input.host.trim(),
      port: bare ? 0 : input.port,
      username: bare ? '' : input.username.trim(),
      domain: (protocol === 'rdp' && input.domain?.trim()) || undefined,
      authType: 'password',
      x11: protocol === 'ssh',
      ...(local ? localFields(input) : {}),
      ...(serial ? serialFields(input) : {}),
      ...(protocol === 'telnet' ? { enter: tidyEnter(input.enter, TELNET_ENTER) } : {})
    })
    return id
  }

  /** The hash an approval is kept under: what the host would run, never the host's id (an imported host with an old id gets no approval from it). */
  private launchHash(h: { shellPath?: string; shellArgs?: string; startDir?: string }): string {
    return crypto.createHash('sha256').update([h.shellPath ?? '', h.shellArgs ?? '', h.startDir ?? ''].join('\0')).digest('hex')
  }

  /** False for a custom-shell local host whose program (with arguments and folder) this PC's user has not approved. Everything else needs no approval. */
  isApproved(hostId: string): boolean {
    const h = this.data.hosts.find((x) => x.id === hostId)
    if (!h || h.protocol !== 'local' || h.shell !== CUSTOM_SHELL) return true
    return this.data.approvals.includes(this.launchHash(h))
  }

  approveHost(hostId: string): void {
    const h = this.data.hosts.find((x) => x.id === hostId)
    if (!h || h.protocol !== 'local' || h.shell !== CUSTOM_SHELL) return
    const hash = this.launchHash(h)
    if (this.data.approvals.includes(hash)) return
    this.data.approvals.push(hash)
    this.save()
  }

  /** Saves a host and returns its id. `persist` false: the caller writes the file itself, once, after many hosts. */
  async saveHost(input: HostInput, persist = true): Promise<string> {
    const existing = input.id ? this.data.hosts.find((h) => h.id === input.id) : undefined
    const protocol = protocolOf(input.protocol)
    const ssh = protocol === 'ssh'
    const local = protocol === 'local'
    const serial = protocol === 'serial'
    const bare = local || serial
    // Every kind of terminal tab shares what a terminal has: logging, "run after login", colours and font.
    const terminal = isTerminalProtocol(protocol)
    const host: StoredHost = {
      id: existing?.id ?? crypto.randomUUID(),
      protocol,
      name: input.name.trim() || (local ? 'Local terminal' : serial ? input.serial?.port || 'COM port' : input.host.trim()),
      host: local ? LOCAL_HOST : serial ? SERIAL_HOST : input.host.trim(),
      port: bare ? 0 : input.port,
      username: bare ? '' : input.username.trim(),
      domain: (protocol === 'rdp' && input.domain?.trim()) || undefined,
      // Remote desktops sign in with a password only; keys and X11 belong to SSH.
      authType: ssh ? input.authType : 'password',
      keyPath: (ssh && input.keyPath?.trim()) || undefined,
      jumpHostId: input.jumpHostId || undefined,
      folder: normalizeFolder(input.folder),
      icon: knownIcon(input.icon),
      color: knownColor(input.color),
      x11: ssh && input.x11,
      logSessions: (terminal && input.logSessions) || undefined,
      loginCommand: terminal ? tidyLoginCommand(input.loginCommand) : undefined,
      reportFolder: ssh && typeof input.reportFolder === 'boolean' ? input.reportFolder : undefined,
      tabTitle: tidyTabTitle(input.tabTitle) || undefined,
      termColors: terminal ? tidyColors(input.termColors) : undefined,
      termFont: terminal ? tidyFont(input.termFont) : undefined,
      // undefined keeps the stored profile (callers that know nothing of profiles must not drop it); null or '' clears it.
      // A local terminal signs in to nothing.
      profileId: bare ? undefined : input.profileId === undefined ? existing?.profileId : this.profileOf(input.profileId || undefined)?.id,
      ...(local ? localFields(input.shell === undefined && existing ? existing : input) : {}),
      ...(serial ? serialFields(input.serial === undefined && existing ? existing : input) : {}),
      ...(protocol === 'telnet' ? { enter: tidyEnter(input.enter === undefined ? existing?.enter : input.enter, TELNET_ENTER) } : {}),
      passwordEnc: existing?.passwordEnc,
      passphraseEnc: existing?.passphraseEnc
    }
    if (input.password === null) host.passwordEnc = undefined
    else if (input.password) host.passwordEnc = await encrypt(input.password)
    if (input.passphrase === null) host.passphraseEnc = undefined
    else if (input.passphrase) host.passphraseEnc = await encrypt(input.passphrase)

    if (host.jumpHostId === host.id) host.jumpHostId = undefined
    // Look the slot up again: the list may have changed while the secrets were being encrypted.
    const slot = this.data.hosts.findIndex((h) => h.id === host.id)
    if (slot >= 0) this.data.hosts[slot] = host
    else this.data.hosts.push(host)
    if (persist) this.save()
    return host.id
  }

  deleteHost(id: string): void {
    this.data.hosts = this.data.hosts.filter((h) => h.id !== id)
    for (const h of this.data.hosts) if (h.jumpHostId === id) h.jumpHostId = undefined
    // A snippet for this host alone has nowhere to appear any more.
    this.data.snippets = this.data.snippets.filter((s) => s.hostId !== id)
    this.save()
  }

  /**
   * Adds hosts from another program. A host whose name already exists is updated in place,
   * keeping its saved password, so importing twice never creates duplicates.
   */
  async importHosts(inputs: HostInput[]): Promise<{ added: number; updated: number }> {
    let added = 0
    let updated = 0
    for (const input of inputs) {
      const existing = this.data.hosts.find((h) => h.name === input.name)
      if (existing) updated++
      else added++
      await this.saveHost({ ...input, id: existing?.id, jumpHostId: existing?.jumpHostId, folder: existing ? existing.folder : input.folder, icon: existing ? existing.icon : input.icon, color: existing ? existing.color : input.color, logSessions: existing ? existing.logSessions : input.logSessions, loginCommand: existing ? existing.loginCommand : input.loginCommand, reportFolder: existing ? existing.reportFolder : input.reportFolder, tabTitle: existing ? existing.tabTitle : input.tabTitle, termColors: existing?.termColors, termFont: existing?.termFont })
    }
    return { added, updated }
  }

  /**
   * Adds hosts from another program as new entries (no matching by name, unlike `importHosts`). A password an input carries is saved
   * like a typed one (encrypted); pass phrases are never taken. The file is written once.
   */
  async addImportedHosts(inputs: HostInput[]): Promise<number> {
    for (const input of inputs) await this.saveHost({ ...input, id: undefined, passphrase: undefined }, false)
    this.save()
    return inputs.length
  }

  /**
   * Moves a folder, with every host and sub-folder in it, into another folder ('' = top level). One save for the whole move;
   * hosts keep their ids. A folder of the same name at the target is merged with it. Null when the move is not allowed.
   */
  moveFolder(from: string, target: string): FolderMovePlan | null {
    from = normalizeFolder(from) ?? ''
    target = normalizeFolder(target) ?? ''
    const existing = [...this.data.folders, ...this.data.hosts.map((h) => h.folder ?? '')]
    const plan = planFolderMove(from, target, existing)
    if (!plan) return null
    for (const h of this.data.hosts) {
      if (h.folder && isInside(h.folder, from)) h.folder = reparent(h.folder, from, plan.to)
    }
    this.data.folders = tidyFolders(reparentList(this.data.folders, from, plan.to))
    this.save()
    return plan
  }

  listFolders(): string[] {
    return [...this.data.folders]
  }

  setFolders(folders: string[]): void {
    this.data.folders = tidyFolders(folders)
    this.save()
  }

  listSnippets(): Snippet[] {
    return this.data.snippets.map((s) => ({ ...s }))
  }

  setSnippets(list: unknown[]): void {
    this.data.snippets = tidySnippets(list).filter((s) => !s.hostId || this.data.hosts.some((h) => h.id === s.hostId))
    this.save()
  }

  listTimers(): TimerInfo[] {
    return this.data.timers.map((t) => ({ ...t }))
  }

  setTimers(list: TimerInfo[]): void {
    this.data.timers = tidyTimers(list)
    this.save()
  }

  listMacros(): MacroInfo[] {
    return this.data.macros
      .map((m) => ({ id: m.id, name: m.name, steps: m.count, duration: m.duration }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
  }

  /** The steps of a macro; undefined when it does not exist or was encrypted under another Windows account. */
  async getMacro(id: string): Promise<MacroStep[] | undefined> {
    const m = this.data.macros.find((x) => x.id === id)
    return m ? stepsOf(await decrypt(m.stepsEnc)) : undefined
  }

  macroName(id: string): string | undefined {
    return this.data.macros.find((m) => m.id === id)?.name
  }

  /** Saves a recording as a new macro. Throws with a message for the user when the steps are not acceptable. */
  async addMacro(name: unknown, steps: unknown): Promise<MacroInfo> {
    const tidy = tidySteps(steps)
    if (!tidy) throw new Error(`A macro needs 1 to ${MACRO_MAX_STEPS} steps and at most ${MACRO_MAX_CHARS} characters in all.`)
    const macro = await this.makeMacro(crypto.randomUUID(), name, tidy)
    this.data.macros.push(macro)
    this.save()
    return { id: macro.id, name: macro.name, steps: macro.count, duration: macro.duration }
  }

  private async makeMacro(id: string, name: unknown, steps: MacroStep[]): Promise<StoredMacro> {
    return {
      id,
      name: macroNameOf(name),
      stepsEnc: await encrypt(JSON.stringify(steps)),
      count: steps.length,
      duration: steps.reduce((sum, s) => sum + s.d, 0)
    }
  }

  renameMacro(id: string, name: unknown): boolean {
    const m = this.data.macros.find((x) => x.id === id)
    if (!m) return false
    m.name = macroNameOf(name)
    this.save()
    return true
  }

  /** Removes a macro and returns its name (undefined when there was none). */
  deleteMacro(id: string): string | undefined {
    const m = this.data.macros.find((x) => x.id === id)
    if (!m) return undefined
    this.data.macros = this.data.macros.filter((x) => x !== m)
    this.save()
    return m.name
  }

  knownHost(target: string): string | undefined {
    return this.data.knownHosts[target]
  }

  trustHost(target: string, fingerprint: string): void {
    this.data.knownHosts[target] = fingerprint
    this.save()
  }

  /** The timesheet settings (folder, reminder) and the ISO week the reminder was last shown for. */
  get timesheet(): TimesheetSettings {
    // hosts.json can be edited by hand: take only values of the right kind.
    const v = (this.data.settings.timesheet ?? {}) as Partial<TimesheetSettings>
    return {
      folder: typeof v.folder === 'string' ? v.folder.trim().slice(0, 1000) : DEFAULT_TIMESHEET.folder,
      reminder: typeof v.reminder === 'boolean' ? v.reminder : DEFAULT_TIMESHEET.reminder,
      day: typeof v.day === 'number' && v.day >= 1 && v.day <= 7 ? Math.round(v.day) : DEFAULT_TIMESHEET.day,
      time: tidyTime(v.time, DEFAULT_TIMESHEET.time),
      shownWeek: typeof v.shownWeek === 'string' ? v.shownWeek.slice(0, 20) : ''
    }
  }

  set timesheet(value: TimesheetSettings) {
    this.data.settings.timesheet = { ...value }
    this.save()
  }

  /** Show the alarm pop-up window when a timer ends (on unless switched off). */
  get alarmPopup(): boolean {
    return typeof this.data.settings.alarmPopup === 'boolean' ? this.data.settings.alarmPopup : true
  }

  set alarmPopup(value: boolean) {
    this.data.settings.alarmPopup = value
    this.save()
  }

  /** What to do with the last session at start (Settings > When TermBridge starts). The main process decides before any page has loaded. */
  get restoreTabs(): RestoreMode {
    const v = this.data.settings.restoreTabs
    return isRestoreMode(v) ? v : 'ask'
  }

  set restoreTabs(value: RestoreMode) {
    this.data.settings.restoreTabs = value
    this.save()
  }

  /** The update check: whether it runs by itself, when it last ran (ms), and the version the user chose to skip. */
  get updateState(): { auto: boolean; lastCheck: number; skipped: string } {
    const v = this.data.settings.update ?? {}
    return {
      auto: typeof v.auto === 'boolean' ? v.auto : true,
      lastCheck: typeof v.lastCheck === 'number' && Number.isFinite(v.lastCheck) ? v.lastCheck : 0,
      skipped: typeof v.skipped === 'string' ? v.skipped.slice(0, 60) : ''
    }
  }

  setUpdateState(change: Partial<{ auto: boolean; lastCheck: number; skipped: string }>): void {
    this.data.settings.update = { ...this.updateState, ...change }
    this.save()
  }

  get xserverPath(): string | undefined {
    return this.data.settings.xserverPath
  }

  set xserverPath(p: string | undefined) {
    this.data.settings.xserverPath = p
    this.save()
  }

  /** Hosts with secrets in clear, encrypted under a passphrase so the file can move between PCs. */
  async exportVault(passphrase: string): Promise<string> {
    const payload = JSON.stringify({
      // The hosts' own secrets: what a profile gives them stays in `profiles` below.
      hosts: await Promise.all(this.data.hosts.map((h) => this.ownSecrets(h.id))),
      profiles: await Promise.all(
        this.data.profiles.map(async (p) => ({ id: p.id, name: p.name, username: p.username ?? '', password: (await decrypt(p.passwordEnc)) ?? undefined }))
      ),
      knownHosts: this.data.knownHosts,
      folders: this.data.folders,
      snippets: this.data.snippets,
      // Steps in clear: the whole payload is encrypted under the passphrase below.
      macros: (
        await Promise.all(
          this.data.macros.map(async (m) => {
            const steps = stepsOf(await decrypt(m.stepsEnc))
            return steps ? { id: m.id, name: m.name, steps } : undefined
          })
        )
      ).filter((m) => m !== undefined)
    })
    const salt = crypto.randomBytes(16)
    const iv = crypto.randomBytes(12)
    const key = crypto.scryptSync(passphrase, salt, 32, SCRYPT)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
    const file: VaultFile = {
      format: 'termbridge-vault',
      version: 1,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64')
    }
    return JSON.stringify(file, null, 2)
  }

  /** Merges a vault file into the store: hosts with the same id are replaced. Returns the host count. */
  async importVault(text: string, passphrase: string): Promise<number> {
    let file: VaultFile
    try {
      file = JSON.parse(text) as VaultFile
    } catch {
      throw new Error('That file is not a TermBridge vault.')
    }
    if (file.format !== 'termbridge-vault' || file.version !== 1) {
      throw new Error('That file is not a TermBridge vault.')
    }
    let payload: { hosts: HostSecrets[]; knownHosts?: Record<string, string>; folders?: string[]; snippets?: unknown[]; macros?: unknown[]; profiles?: unknown[] }
    try {
      const key = crypto.scryptSync(passphrase, Buffer.from(file.salt, 'base64'), 32, SCRYPT)
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(file.tag, 'base64'))
      const plain = Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()])
      payload = JSON.parse(plain.toString('utf8'))
    } catch {
      throw new Error('Wrong passphrase, or the vault file is damaged.')
    }
    // Profiles first: a host of the file may refer to one. The same profile (same id, else same name) is updated, never doubled.
    const profileMap = new Map<string, string>()
    if (Array.isArray(payload.profiles)) {
      const items = payload.profiles.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      for (const step of planProfileImport(this.data.profiles, items as { id: unknown; name: unknown }[])) {
        const item = items.filter((x) => x['id'] === step.sourceId).at(-1)!
        const stored: StoredProfile = {
          id: step.targetId,
          name: step.name,
          username: tidyProfileUser(item['username']) || undefined,
          passwordEnc: typeof item['password'] === 'string' && item['password'] ? await encrypt(item['password']) : undefined
        }
        const i = this.data.profiles.findIndex((x) => x.id === stored.id)
        if (i >= 0) this.data.profiles[i] = stored
        else this.data.profiles.push(stored)
        profileMap.set(step.sourceId, step.targetId)
      }
    }
    for (const h of payload.hosts) {
      const { password, passphrase: keyPass, ...rest } = h
      const stored: StoredHost = {
        ...rest,
        // A vault from outside is checked like the editor's input.
        loginCommand: isTerminal(rest.protocol) ? tidyLoginCommand(rest.loginCommand) : undefined,
        reportFolder: (rest.protocol ?? 'ssh') === 'ssh' && typeof rest.reportFolder === 'boolean' ? rest.reportFolder : undefined,
        tabTitle: tidyTabTitle(rest.tabTitle) || undefined,
        termColors: isTerminal(rest.protocol) ? tidyColors(rest.termColors) : undefined,
        termFont: isTerminal(rest.protocol) ? tidyFont(rest.termFont) : undefined,
        ...(rest.protocol === 'local' ? localFields(rest) : { shell: undefined, shellPath: undefined, shellArgs: undefined, startDir: undefined }),
        ...otherFields(rest),
        // Follows the profile to the id it has here; a profile that is neither in the file nor here is dropped.
        profileId: typeof rest.profileId === 'string' ? (profileMap.get(rest.profileId) ?? this.profileOf(rest.profileId)?.id) : undefined,
        passwordEnc: password ? await encrypt(password) : undefined,
        passphraseEnc: keyPass ? await encrypt(keyPass) : undefined
      }
      const i = this.data.hosts.findIndex((x) => x.id === stored.id)
      if (i >= 0) this.data.hosts[i] = stored
      else this.data.hosts.push(stored)
    }
    Object.assign(this.data.knownHosts, payload.knownHosts ?? {})
    if (Array.isArray(payload.folders)) this.data.folders = tidyFolders([...this.data.folders, ...payload.folders])
    if (Array.isArray(payload.snippets)) {
      // Merge by id: an imported snippet replaces the one with the same id.
      const incoming = tidySnippets(payload.snippets)
      const ids = new Set(incoming.map((s) => s.id))
      this.data.snippets = [...this.data.snippets.filter((s) => !ids.has(s.id)), ...incoming]
    }
    if (Array.isArray(payload.macros)) {
      // Merge by id too; a macro that does not pass the checks is skipped.
      for (const item of payload.macros) {
        const m = item as { id?: unknown; name?: unknown; steps?: unknown } | null
        const steps = tidySteps(m?.steps)
        if (!m || typeof m.id !== 'string' || !m.id || !steps) continue
        const stored = await this.makeMacro(m.id, m.name, steps)
        const i = this.data.macros.findIndex((x) => x.id === stored.id)
        if (i >= 0) this.data.macros[i] = stored
        else this.data.macros.push(stored)
      }
    }
    this.save()
    return payload.hosts.length
  }
}

/** A host as read from hosts.json (which can be edited by hand): its own colours and font kept only when whole and valid. */
function tidyLook(h: StoredHost): StoredHost {
  const terminal = isTerminal(h.protocol)
  const local = h.protocol === 'local' ? localFields(h) : { shell: undefined, shellPath: undefined, shellArgs: undefined, startDir: undefined }
  return { ...h, ...local, ...otherFields(h), tabTitle: tidyTabTitle(h.tabTitle) || undefined, termColors: terminal ? tidyColors(h.termColors) : undefined, termFont: terminal ? tidyFont(h.termFont) : undefined }
}

/** The protocol of input from outside: one we know, else SSH (hosts saved before VNC and RDP have none). */
function protocolOf(p: string | undefined): Protocol {
  return p === 'vnc' || p === 'rdp' || p === 'local' || p === 'telnet' || p === 'serial' ? p : 'ssh'
}

/** Terminals (SSH, Telnet, COM port and local) have a screen, colours, a font, logging and "run after login"; remote desktops do not. */
const isTerminal = isTerminalProtocol

/** What the Enter key may send on a Telnet line (a bare LF is for COM ports only). */
const TELNET_ENTER: readonly EnterKey[] = ['crlf', 'cr', 'crnul']

/** What a COM port's `host` field says (no address is connected to; the field is only kept so every host has one). */
const SERIAL_HOST = 'serial'

/** A COM port host's settings, checked as text from outside (see shared/serial.ts); bad settings are dropped (the host then asks for the port again). */
function serialFields(v: { serial?: unknown; enter?: unknown; localEcho?: unknown }): Pick<StoredHost, 'serial' | 'enter' | 'localEcho'> {
  return { serial: tidySerial(v.serial), enter: tidyEnter(v.enter, SERIAL_ENTER), localEcho: v.localEcho === true || undefined }
}

/** Telnet's and COM port's own fields for a host read from outside; other kinds of host have none. */
function otherFields(h: { protocol?: string; enter?: unknown; serial?: unknown; localEcho?: unknown }): Pick<StoredHost, 'serial' | 'enter' | 'localEcho'> {
  if (h.protocol === 'serial') return serialFields(h)
  if (h.protocol === 'telnet') return { enter: tidyEnter(h.enter, TELNET_ENTER), serial: undefined, localEcho: undefined }
  return { enter: undefined, serial: undefined, localEcho: undefined }
}

/** What a local terminal's `host` field says (nothing is connected to; the field is only kept so every host has one). */
const LOCAL_HOST = 'local'

/** A local host's shell settings, each checked as text from outside (see shared/local-shell.ts); a bad value is dropped. */
function localFields(v: { shell?: unknown; shellPath?: unknown; shellArgs?: unknown; startDir?: unknown }): Pick<StoredHost, 'shell' | 'shellPath' | 'shellArgs' | 'startDir'> {
  const shell = tidyShellId(v.shell)
  const custom = shell === CUSTOM_SHELL
  return {
    shell,
    shellPath: custom ? tidyShellText(v.shellPath, MAX_SHELL_PATH) : undefined,
    shellArgs: custom ? tidyShellText(v.shellArgs, MAX_SHELL_ARGS) : undefined,
    startDir: tidyShellText(v.startDir, MAX_START_DIR)
  }
}

/** Icon ids the host editor offers; keep in step with ICONS in the renderer's icons.ts. */
const ICON_IDS = ['terminal', 'desktop', 'windows', 'linux', 'server', 'database', 'cloud', 'network', 'router', 'chip', 'container', 'globe', 'lock', 'home', 'star', 'code']

/** Colour ids the host editor offers; keep in step with COLORS in the renderer's icons.ts. */
const COLOR_IDS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink']

/** The colour id if it is one we know, otherwise undefined (no colour). */
function knownColor(color: string | undefined): string | undefined {
  const id = color?.trim()
  return id && COLOR_IDS.includes(id) ? id : undefined
}

/** The icon id if it is one we know, otherwise undefined (automatic). */
function knownIcon(icon: string | undefined): string | undefined {
  const id = icon?.trim()
  return id && ICON_IDS.includes(id) ? id : undefined
}

/** Tidies a folder path: forward slashes, no empty or blank segments. */
function normalizeFolder(folder: string | undefined): string | undefined {
  const parts = (folder ?? '')
    .split(/[\/]/)
    .map((p) => p.trim())
    .filter(Boolean)
  return parts.length ? parts.join('/') : undefined
}

/** Snippets with every field checked, dropping broken entries and repeated ids. */
function tidySnippets(list: unknown[]): Snippet[] {
  const seen = new Set<string>()
  const out: Snippet[] = []
  for (const item of list) {
    const s = item as Partial<Snippet> | null
    if (!s || typeof s.id !== 'string' || !s.id || seen.has(s.id) || typeof s.text !== 'string') continue
    seen.add(s.id)
    out.push({
      id: s.id,
      name: (typeof s.name === 'string' && s.name.trim()) || s.text.split(/\r?\n/)[0]!.slice(0, 40) || 'Snippet',
      text: s.text,
      enter: s.enter !== false,
      hostId: typeof s.hostId === 'string' && s.hostId ? s.hostId : undefined
    })
  }
  return out
}

/** A macro name: trimmed, limited in length, never empty. */
function macroNameOf(name: unknown): string {
  return (typeof name === 'string' && name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MACRO_MAX_NAME)) || 'Macro'
}

/** Recorded steps with every field checked; null when anything is wrong or a limit is passed. */
function tidySteps(list: unknown): MacroStep[] | null {
  if (!Array.isArray(list) || list.length < 1 || list.length > MACRO_MAX_STEPS) return null
  const out: MacroStep[] = []
  let chars = 0
  for (const item of list) {
    const s = item as Partial<MacroStep> | null
    if (!s || typeof s.s !== 'string' || s.s.length === 0 || typeof s.d !== 'number' || !Number.isFinite(s.d)) return null
    chars += s.s.length
    if (chars > MACRO_MAX_CHARS) return null
    // A step recorded after a very long wait is kept with the wait cut to ten minutes; replay caps pauses at 2 s anyway.
    out.push({ d: Math.min(600000, Math.max(0, Math.round(s.d))), s: s.s, b: s.b === true })
  }
  return out
}

/** Decrypted steps JSON back to steps; undefined when it is missing or damaged. */
function stepsOf(json: string | undefined): MacroStep[] | undefined {
  if (!json) return undefined
  try {
    return tidySteps(JSON.parse(json)) ?? undefined
  } catch {
    return undefined
  }
}

/** Macros read from hosts.json, dropping broken entries and repeated ids. */
function tidyStoredMacros(list: unknown[]): StoredMacro[] {
  const seen = new Set<string>()
  const out: StoredMacro[] = []
  for (const item of list) {
    const m = item as Partial<StoredMacro> | null
    if (!m || typeof m.id !== 'string' || !m.id || seen.has(m.id) || typeof m.stepsEnc !== 'string' || !m.stepsEnc) continue
    seen.add(m.id)
    out.push({
      id: m.id,
      name: macroNameOf(m.name),
      stepsEnc: m.stepsEnc,
      count: typeof m.count === 'number' && Number.isFinite(m.count) ? m.count : 0,
      duration: typeof m.duration === 'number' && Number.isFinite(m.duration) ? m.duration : 0
    })
  }
  return out
}

/** Timers read from hosts.json, dropping broken entries and repeated ids. Nothing is trusted: the file can be edited by hand. */
function tidyTimers(list: unknown[]): TimerInfo[] {
  const kinds = ['stopwatch', 'countdown', 'pomodoro']
  const states = ['idle', 'running', 'paused', 'ringing', 'snoozed', 'done']
  const phases = ['work', 'break', 'long']
  const MAX_MS = 7 * 24 * 60 * 60 * 1000
  const num = (v: unknown, max: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : undefined)
  const pos = (v: unknown): number | undefined => {
    const n = num(v, MAX_MS)
    return n && n > 0 ? n : undefined
  }
  const seen = new Set<string>()
  const out: TimerInfo[] = []
  for (const item of list) {
    const t = item as Partial<TimerInfo> | null
    if (out.length >= TIMER_MAX) break
    if (!t || typeof t.id !== 'string' || !t.id || seen.has(t.id)) continue
    if (!kinds.includes(t.kind as string)) continue
    const kind = t.kind as TimerInfo['kind']
    const timer: TimerInfo = {
      id: t.id,
      kind,
      description: typeof t.description === 'string' ? t.description.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, TIMER_MAX_DESC) : '',
      state: states.includes(t.state as string) ? (t.state as TimerInfo['state']) : 'idle',
      createdAt: num(t.createdAt, 8.64e15) ?? Date.now(),
      accumulatedMs: num(t.accumulatedMs, 1e12) ?? 0
    }
    const startedAt = num(t.startedAt, 8.64e15)
    if (startedAt !== undefined) timer.startedAt = startedAt
    // An open work segment (see TimerInfo): only a running timer can have one.
    const segmentStart = num(t.segmentStart, 8.64e15)
    const lastSeen = num(t.lastSeen, 8.64e15)
    if (t.state === 'running' && segmentStart !== undefined && lastSeen !== undefined) {
      timer.segmentStart = segmentStart
      timer.lastSeen = lastSeen
    }
    if (kind === 'countdown') {
      const endAt = num(t.endAt, 8.64e15)
      if (endAt !== undefined && typeof t.clock === 'string' && /^\d{2}:\d{2}$/.test(t.clock)) {
        timer.endAt = endAt
        timer.clock = t.clock
      } else {
        const duration = pos(t.durationMs)
        if (!duration) continue
        timer.durationMs = duration
        timer.limitMs = pos(t.limitMs) ?? duration
      }
    } else if (kind === 'pomodoro') {
      timer.phase = phases.includes(t.phase as string) ? (t.phase as TimerInfo['phase']) : 'work'
      timer.round = Math.max(1, Math.min(100000, Math.round(num(t.round, 100000) ?? 1)))
      timer.workMs = pos(t.workMs) ?? 25 * 60000
      timer.breakMs = pos(t.breakMs) ?? 5 * 60000
      timer.longMs = pos(t.longMs) ?? 15 * 60000
    }
    // A stopwatch is never ringing or done, and only a running or snoozed timer carries on after a restart.
    if (kind === 'stopwatch' && (timer.state === 'ringing' || timer.state === 'done' || timer.state === 'snoozed')) timer.state = 'paused'
    if (kind !== 'countdown' && timer.state === 'snoozed') timer.state = 'paused'
    if (t.state === 'ringing' && num(t.ringingSince, 8.64e15) !== undefined) timer.ringingSince = t.ringingSince
    if (t.missed === true) timer.missed = true
    seen.add(t.id)
    out.push(timer)
  }
  return out
}

/** Profiles read from hosts.json, dropping broken entries and repeated ids. */
function tidyStoredProfiles(list: unknown[]): StoredProfile[] {
  const seen = new Set<string>()
  const out: StoredProfile[] = []
  for (const item of list) {
    const p = item as Partial<StoredProfile> | null
    const name = tidyProfileName(p?.name)
    if (!p || typeof p.id !== 'string' || !p.id || seen.has(p.id) || !name) continue
    seen.add(p.id)
    out.push({ id: p.id, name, username: tidyProfileUser(p.username) || undefined, passwordEnc: typeof p.passwordEnc === 'string' && p.passwordEnc ? p.passwordEnc : undefined })
  }
  return out
}

/** Folder paths tidied, without blanks or repeats, sorted. */
function tidyFolders(list: unknown[]): string[] {
  const out = new Set<string>()
  for (const item of list) {
    const path = typeof item === 'string' ? normalizeFolder(item) : undefined
    if (path) out.add(path)
  }
  return [...out].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
}
