// Reads the sessions of a MobaXterm settings file (MobaXterm.ini, or an exported .mxtsessions file). Pure: no Electron, no disk.
//
// MobaXterm documents no format; what follows comes from public reverse-engineering notes (the "sessionator" project's
// notes on the session line, and examples of real MobaXterm.ini files) and has not been checked against every MobaXterm version.
//
//   [Bookmarks]            the top level; [Bookmarks_1], [Bookmarks_2]... one section per folder
//   SubRep=Lab\Build       the folder of the sessions in this section (backslash-separated, empty = top level)
//   ImgNum=41              the folder's icon: ignored
//   Name=#109#0%host%22%user%...#<terminal fields>#<start mode>#<comment>#<tab colour>
//
// A session line is  Name=  [optional "; logout"]  #<icon>#<fields>  and then more "#" groups. The first "#" group is the connection
// group: its fields are separated by "%", field 0 is the session type, and the rest depend on the type (index = position after splitting
// on "%", the type itself being index 0):
//   SSH  (type 0): 1 host, 2 port (22), 3 user name, 5 X11 forwarding (-1 on, 0 off), 14 private key file
//   RDP  (type 4): 1 host, 2 port (3389), 3 user name
//   VNC  (type 5): 1 host, 2 port (5900)               (no user name is stored)
// Other types (Telnet, FTP, SFTP, serial, shell, browser, WSL...) are not imported. Only SFTP (7) and Browser (11) are named in the summary:
// the other type numbers are not known for certain, so they show as "Other (type N)".
// Booleans in the file are -1 (true) and 0 (false). Text fields escape ; " | # % as __PTVIRG__ __DBLQUO__ __PIPE__ __DIEZE__ __PERCENT__.
// Paths use the placeholders _CurrentDrive_ (the drive MobaXterm runs from), _ProfileDir_ (the Windows user profile, assumed) and
// _MyDocuments_ (the Documents folder, assumed); a path that still holds a placeholder after that is left out, never guessed.
// The file is Windows-1252 with CRLF; a newer one may be UTF-8 (with or without a BOM). Passwords are not in these sections (MobaXterm
// keeps them encrypted in other sections) and are never read here.
import { decodeBytes } from './charset.ts'
import type { HostInput } from './types'

export type MobaProtocol = 'ssh' | 'rdp' | 'vnc'

export interface MobaSession {
  name: string
  /** TermBridge folder path ("Lab/Build"), '' = top level. */
  folder: string
  protocol: MobaProtocol
  host: string
  port: number
  username: string
  /** SSH private key file, '' when none or not resolvable. */
  keyPath: string
  x11: boolean
}

export interface MobaSkipped {
  label: string
  count: number
}

export interface MobaParse {
  sessions: MobaSession[]
  skipped: MobaSkipped[]
  /** Sum of `skipped`. */
  skippedCount: number
}

/** Where the placeholders in a path point on this PC. A missing entry leaves paths with that placeholder unresolved. */
export interface MobaEnv {
  /** "C:" */
  drive?: string
  /** The Windows user profile folder. */
  profile?: string
  /** The Documents folder. */
  documents?: string
}

const TYPE_SSH = '0'
const TYPE_RDP = '4'
const TYPE_VNC = '5'
const KNOWN_TYPE_NAMES: Record<string, string> = { '7': 'SFTP', '11': 'Browser' }
const DEFAULT_PORT: Record<MobaProtocol, number> = { ssh: 22, rdp: 3389, vnc: 5900 }
const MAX_NAME = 120

/** Text of a settings file: UTF-8 (with or without BOM) or UTF-16 with a BOM, otherwise the Windows ANSI code page (Windows-1252). */
export function decodeMobaFile(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return decodeBytes('windows-1252', bytes)
  }
}

const ESCAPES: [string, string][] = [
  ['__PTVIRG__', ';'],
  ['__DBLQUO__', '"'],
  ['__PIPE__', '|'],
  ['__DIEZE__', '#'],
  ['__PERCENT__', '%']
]

/** MobaXterm's text escapes undone. */
export function mobaUnescape(text: string): string {
  let out = text
  for (const [from, to] of ESCAPES) out = out.split(from).join(to)
  return out
}

function tidyText(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return mobaUnescape(text).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

/** "Lab\Build" -> "Lab/Build" (a stray slash also separates; blank parts and "." / ".." are dropped). */
export function mobaFolder(subRep: string): string {
  return mobaUnescape(subRep)
    .split(/[\\/]/)
    .map((p) => p.replace(/[\u0000-\u001f\u007f]/g, '').trim())
    .filter((p) => p && p !== '.' && p !== '..')
    .join('/')
}

/** A key file path with the placeholders replaced; '' when one is left over or the path is blank. */
export function resolveMobaPath(raw: string, env: MobaEnv = {}): string {
  let p = mobaUnescape(raw).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!p) return ''
  const map: [string, string | undefined][] = [
    ['_CurrentDrive_', env.drive],
    ['_ProfileDir_', env.profile],
    ['_MyDocuments_', env.documents]
  ]
  for (const [placeholder, value] of map) if (value) p = p.split(placeholder).join(value.replace(/[\\/]+$/, ''))
  // A placeholder we do not know (a whole path part like _SomethingDir_) cannot be turned into a real path.
  if (/(^|[\\/])_[A-Za-z]+_(?=[\\/]|$)/.test(p)) return ''
  return p
}

function portOf(text: string | undefined, protocol: MobaProtocol): number {
  const n = Number((text ?? '').trim())
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT[protocol]
}

function userOf(text: string | undefined): string {
  const u = tidyText(text ?? '', 200)
  return u === '<default>' || u === '<none>' ? '' : u
}

/** Reads the sessions of a settings file's text. Never throws: lines that do not look like sessions are ignored. */
export function parseMobaSessions(text: string, env: MobaEnv = {}): MobaParse {
  const sessions: MobaSession[] = []
  const skipped = new Map<string, number>()
  const skip = (label: string): void => void skipped.set(label, (skipped.get(label) ?? 0) + 1)

  let inBookmarks = false
  let folder = ''
  let pending: { name: string; value: string }[] = []
  const flush = (): void => {
    for (const { name, value } of pending) {
      const s = sessionOf(name, value, folder, env)
      if (s === null) continue
      if ('skip' in s) skip(s.skip)
      else sessions.push(s)
    }
    pending = []
  }

  for (const rawLine of text.replace(/^﻿/, '').split(/\r\n|\n|\r/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith(';')) continue
    const section = /^\[(.*)\]$/.exec(line)
    if (section) {
      flush()
      inBookmarks = /^bookmarks(_\d+)?$/i.test(section[1]!.trim())
      folder = ''
      continue
    }
    if (!inBookmarks) continue
    const eq = rawLine.indexOf('=')
    if (eq <= 0) continue
    const key = rawLine.slice(0, eq).trim()
    const value = rawLine.slice(eq + 1)
    if (/^subrep$/i.test(key)) folder = mobaFolder(value)
    else if (/^imgnum$/i.test(key)) continue
    else pending.push({ name: key, value })
  }
  flush()

  const list = [...skipped].map(([label, count]) => ({ label, count }))
  return { sessions, skipped: list, skippedCount: list.reduce((n, s) => n + s.count, 0) }
}

export interface SavedHostKey {
  name: string
  host: string
  port: number
  username: string
}

/** What makes a session "the same" as a saved host: name, host (any case), port and user name. */
export function mobaDuplicateKey(h: SavedHostKey): string {
  return JSON.stringify([h.name, h.host.toLowerCase(), h.port, h.username])
}

/** The sessions not yet saved (a repeat inside the file counts as already there), and how many were left out. */
export function splitMobaDuplicates<T extends SavedHostKey>(sessions: T[], saved: SavedHostKey[]): { fresh: T[]; duplicates: number } {
  const seen = new Set(saved.map(mobaDuplicateKey))
  const fresh: T[] = []
  let duplicates = 0
  for (const s of sessions) {
    const key = mobaDuplicateKey(s)
    if (seen.has(key)) duplicates++
    else {
      seen.add(key)
      fresh.push(s)
    }
  }
  return { fresh, duplicates }
}

/** TermBridge hosts for the sessions; no password is ever set (those ask on first connect). */
export function mobaToHostInputs(sessions: MobaSession[], inFolder: boolean): HostInput[] {
  return sessions.map((s) => ({
    protocol: s.protocol,
    name: s.name,
    host: s.host,
    port: s.port,
    username: s.username,
    authType: s.keyPath ? 'key' : 'password',
    keyPath: s.keyPath || undefined,
    x11: s.protocol === 'ssh' && s.x11,
    folder: [inFolder ? 'MobaXterm' : '', s.folder].filter(Boolean).join('/')
  }))
}

/** One "Name=value" line of a section; null when it is not a session line, `{ skip }` for a session that is not imported. */
function sessionOf(rawName: string, value: string, folder: string, env: MobaEnv): MobaSession | { skip: string } | null {
  const m = /^\s*(?:;\s*logout\s*)?#(\d+)#(.*)$/.exec(value)
  if (!m) return null
  const fields = m[2]!.split('#')[0]!.split('%')
  const type = fields[0]!.trim()
  if (!/^\d+$/.test(type)) return null
  const protocol: MobaProtocol | undefined = type === TYPE_SSH ? 'ssh' : type === TYPE_RDP ? 'rdp' : type === TYPE_VNC ? 'vnc' : undefined
  if (!protocol) return { skip: KNOWN_TYPE_NAMES[type] ?? `Other (type ${type})` }
  const host = tidyText(fields[1] ?? '', 255)
  if (!host) return { skip: 'No host name' }
  const name = tidyText(rawName, MAX_NAME) || host
  const session: MobaSession = {
    name,
    folder,
    protocol,
    host,
    port: portOf(fields[2], protocol),
    username: protocol === 'vnc' ? '' : userOf(fields[3]),
    keyPath: '',
    x11: false
  }
  if (protocol === 'ssh') {
    session.keyPath = resolveMobaPath(fields[14] ?? '', env)
    // A line without the flag (an old, short one) gets TermBridge's default, X11 on.
    session.x11 = fields[5] === undefined || fields[5].trim() === '' ? true : fields[5].trim() === '-1'
  }
  return session
}
