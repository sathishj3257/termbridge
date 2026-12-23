// Password profiles: a named user name + password that several hosts can sign in with.
// Pure rules only (no Electron, no file access), so the main process, the page and the quick test share them.

import type { AuthType, Protocol } from './types'

export const PROFILE_NAME_MAX = 60
export const PROFILE_USER_MAX = 200

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

/** A profile name: control characters removed, trimmed, at most PROFILE_NAME_MAX characters (whole characters, never half an emoji). */
export function tidyProfileName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return [...value.replace(CONTROL, ' ').trim()].slice(0, PROFILE_NAME_MAX).join('').trim()
}

/** A profile's user name: control characters removed, trimmed, limited. Empty is fine (VNC has none). */
export function tidyProfileUser(value: unknown): string {
  if (typeof value !== 'string') return ''
  return [...value.replace(CONTROL, '').trim()].slice(0, PROFILE_USER_MAX).join('')
}

const nameKey = (name: string): string => name.toLocaleLowerCase()

/** Why `name` cannot be used for the profile `selfId` (a new profile has none); null when it can. Names are unique, ignoring case. */
export function profileNameProblem(name: unknown, others: { id: string; name: string }[], selfId?: string): string | null {
  const tidy = tidyProfileName(name)
  if (!tidy) return 'A profile needs a name.'
  if (others.some((p) => p.id !== selfId && nameKey(p.name) === nameKey(tidy))) return 'There is already a profile with that name.'
  return null
}

export interface SignInHost {
  protocol?: Protocol
  username: string
  authType: AuthType
  profileId?: string
}

/** What a profile gives a host. Either part can be missing. */
export interface ProfileSecret {
  username?: string
  password?: string
}

export interface SignIn {
  username: string
  password: string | undefined
  /** The profile was found and applies (its user name and, for password sign-in, its password). */
  profileApplied: boolean
  /** The password comes from the profile (not the host's own one). */
  passwordFromProfile: boolean
}

/** Does this host sign in with a password (so a profile's password applies)? Remote desktops always do; SSH only with authType password. */
export function signsInWithPassword(host: Pick<SignInHost, 'protocol' | 'authType'>): boolean {
  return (host.protocol ?? 'ssh') !== 'ssh' || host.authType === 'password'
}

/**
 * The user name and password a host connects with.
 * - No profile (the host has none, or it was deleted: pass undefined): the host's own.
 * - The profile's user name replaces the host's when it is not empty, else the host's own is used.
 * - The profile's password replaces the host's own, but only for password sign-in; with a key, agent or Pageant the host's own
 *   (unused) password stays and only the user name is taken from the profile.
 */
export function resolveSignIn(host: SignInHost, hostPassword: string | undefined, profile: ProfileSecret | undefined): SignIn {
  if (!host.profileId || !profile) return { username: host.username, password: hostPassword, profileApplied: false, passwordFromProfile: false }
  const user = tidyProfileUser(profile.username)
  const fromProfile = signsInWithPassword(host)
  return {
    username: user || host.username,
    password: fromProfile ? profile.password || undefined : hostPassword,
    profileApplied: true,
    passwordFromProfile: fromProfile
  }
}

/** The user name shown for a host: what resolveSignIn would use (the page only knows the profile's user name, never its password). */
export function effectiveUsername(host: Pick<SignInHost, 'username' | 'profileId'>, profile: { username?: string } | undefined): string {
  if (!host.profileId || !profile) return host.username
  return tidyProfileUser(profile.username) || host.username
}

// ---------------------------------------------------------------- importing profiles from a vault file

export interface ProfileImportStep {
  /** The id the profile had in the file (hosts in the file refer to it). */
  sourceId: string
  /** The id it has here: the same profile when the id or the name is already here, else a new one with the file's id. */
  targetId: string
  /** The name it ends up with. */
  name: string
}

/**
 * Decides where each profile of a vault file goes, so that importing the same file twice never doubles a profile:
 * the same id is the same profile; else the same name (ignoring case) is the same profile (it keeps its local id and name);
 * else it is new and keeps the id it had. A name clash from a changed name keeps the local name.
 */
export function planProfileImport(existing: { id: string; name: string }[], incoming: { id: unknown; name: unknown }[]): ProfileImportStep[] {
  const names = new Map<string, string>() // name key -> id
  const byId = new Map<string, string>() // id -> name
  for (const e of existing) {
    byId.set(e.id, e.name)
    names.set(nameKey(e.name), e.id)
  }
  const steps: ProfileImportStep[] = []
  for (const item of incoming) {
    const name = tidyProfileName(item.name)
    if (typeof item.id !== 'string' || !item.id || !name) continue
    let targetId: string
    let finalName: string
    if (byId.has(item.id)) {
      targetId = item.id
      const clash = names.get(nameKey(name))
      finalName = clash === undefined || clash === targetId ? name : byId.get(targetId)!
    } else if (names.has(nameKey(name))) {
      targetId = names.get(nameKey(name))!
      finalName = byId.get(targetId)!
    } else {
      targetId = item.id
      finalName = name
    }
    const old = byId.get(targetId)
    if (old !== undefined && names.get(nameKey(old)) === targetId) names.delete(nameKey(old))
    byId.set(targetId, finalName)
    names.set(nameKey(finalName), targetId)
    steps.push({ sourceId: item.id, targetId, name: finalName })
  }
  return steps
}
