// Reads the connections of an mRemoteNG connections file (confCons.xml, or an XML export). Pure: no Electron, no disk, no crypto
// (that is src/main/mrng.ts). Written from the format as mRemoteNG's public source and test files show it; none of its code is used.
//
//   <Connections ...> (newer: <mrng:Connections>)  EncryptionEngine, BlockCipherMode, KdfIterations, FullFileEncryption (2.6 and later),
//                                                   Protected (an encrypted marker), ConfVersion
//     <Node Type="Container|Connection" Name Descr Protocol Hostname Port Username Domain Password InheritX...> (nested)
//
// InheritUsername / InheritPassword / InheritDomain / InheritPort / InheritProtocol = "True": the value is the parent container's
// (again resolved the same way). At the top level there is no parent, so the node's own value counts. Newer versions write only the
// flags that are true. Very old files (before ConfVersion 1.3) have one "Inherit" flag for everything. There is no notes field on a
// TermBridge host, so descriptions are not kept. Nothing that names a program to run (external tools, PuTTY sessions, before/after
// connect applications, SSH options) is read.
import { parseXml, XmlError, type XmlElement } from './xml-lite.ts'
import type { HostInput } from './types'

export type MrngProtocol = 'ssh' | 'rdp' | 'vnc' | 'telnet'

export interface MrngSession {
  name: string
  /** TermBridge folder path ("Lab/Build"), '' = top level. */
  folder: string
  protocol: MrngProtocol
  host: string
  port: number
  username: string
  /** RDP only. */
  domain: string
  /** The password as the file holds it (still ENCRYPTED, base64); '' when none. */
  secret: string
}

export interface MrngConnections {
  sessions: MrngSession[]
  /** Connections that are not imported, by type. The labels are fixed words, never text from the file. */
  skipped: { label: string; count: number }[]
  skippedCount: number
}

/** How the values of a file are encrypted. `legacy` = AES-128-CBC with MD5 of the password (before ConfVersion 2.6). */
export type MrngCipher = { legacy: true } | { legacy: false; engine: string; mode: string; iterations: number }

export interface MrngDocument {
  cipher: MrngCipher
  /** Everything under the root is one encrypted value (`content`). */
  fullFile: boolean
  content: string
  /** The `Protected` marker, encrypted; '' when the file has none. */
  protectedValue: string
  nodes: XmlElement[]
}

export class MrngFormatError extends Error {}

/** The root of a connections file. Throws XmlError (bad XML) or MrngFormatError (XML of something else). */
export function parseMrngDocument(text: string): MrngDocument {
  const root = parseXml(text)
  if (root.name.replace(/^.*:/, '') !== 'Connections') throw new MrngFormatError('not an mRemoteNG connections file')
  const at = (name: string): string => root.attrs.get(name) ?? ''
  const version = Number(at('ConfVersion').replace(',', '.')) || 0
  const engine = at('EncryptionEngine')
  const mode = at('BlockCipherMode')
  const iterations = at('KdfIterations')
  const cipher: MrngCipher =
    version >= 2.6 && engine && mode ? { legacy: false, engine: engine.toUpperCase(), mode: mode.toUpperCase(), iterations: /^\d{1,12}$/.test(iterations) ? Number(iterations) : 0 } : { legacy: true }
  const fullFile = at('FullFileEncryption').toLowerCase() === 'true'
  return { cipher, fullFile, content: fullFile ? root.text.trim() : '', protectedValue: at('Protected'), nodes: root.children }
}

/** The nodes inside a fully encrypted file, once decrypted: a run of <Node> elements with no root of their own. */
export function parseMrngFragment(text: string): XmlElement[] {
  return parseXml(`<x>${text.replace(/^﻿/, '').replace(/^\s*<\?xml[^>]*\?>/, '')}</x>`).children
}

const PROTOCOLS: Record<string, MrngProtocol> = { ssh2: 'ssh', ssh1: 'ssh', rdp: 'rdp', vnc: 'vnc', telnet: 'telnet' }
const DEFAULT_PORT: Record<MrngProtocol, number> = { ssh: 22, rdp: 3389, vnc: 5900, telnet: 23 }
const OTHER_PROTOCOLS = ['Rlogin', 'RAW', 'HTTP', 'HTTPS', 'ICA', 'PowerShell', 'IntApp']
const MAX_NAME = 120
const MAX_FOLDER_PART = 80
const MAX_SECRET = 8192

function tidy(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
}

interface Effective {
  protocol: string
  port: string
  username: string
  domain: string
  password: string
}

const FIELDS: [keyof Effective, string, string][] = [
  ['protocol', 'Protocol', 'InheritProtocol'],
  ['port', 'Port', 'InheritPort'],
  ['username', 'Username', 'InheritUsername'],
  ['domain', 'Domain', 'InheritDomain'],
  ['password', 'Password', 'InheritPassword']
]

function effective(node: XmlElement, parent: Effective | undefined): Effective {
  const flag = (name: string): boolean => (node.attrs.get(name) ?? '').toLowerCase() === 'true'
  const everything = flag('Inherit') && !FIELDS.some(([, , inherit]) => node.attrs.has(inherit))
  const out = {} as Effective
  for (const [key, attr, inherit] of FIELDS) out[key] = parent && (everything || flag(inherit)) ? parent[key] : (node.attrs.get(attr) ?? '')
  return out
}

/** The connections under the given nodes, containers as folders, inheritance resolved. Never throws. */
export function mrngConnections(nodes: XmlElement[]): MrngConnections {
  const sessions: MrngSession[] = []
  const skipped = new Map<string, number>()
  const skip = (label: string): void => void skipped.set(label, (skipped.get(label) ?? 0) + 1)

  const walk = (list: XmlElement[], folder: string[], parent: Effective | undefined, depth: number): void => {
    if (depth > 100) return
    for (const node of list) {
      if (node.name !== 'Node') continue
      const values = effective(node, parent)
      const name = tidy(node.attrs.get('Name') ?? '', MAX_NAME)
      const type = (node.attrs.get('Type') ?? 'Connection').toLowerCase()
      if (type === 'container') {
        // A "/" in a name would make two folders.
        const part = tidy(name.replace(/[\\/]/g, '-'), MAX_FOLDER_PART)
        walk(node.children, part && part !== '.' && part !== '..' ? [...folder, part] : folder, values, depth + 1)
        continue
      }
      if (type !== 'connection') continue
      const raw = values.protocol.trim() || 'RDP'
      const key = raw.toLowerCase()
      const protocol = Object.hasOwn(PROTOCOLS, key) ? PROTOCOLS[key] : undefined
      if (!protocol) {
        skip(OTHER_PROTOCOLS.find((p) => p.toLowerCase() === key) ?? 'Other')
        continue
      }
      const host = tidy(node.attrs.get('Hostname') ?? '', 255)
      if (!host) {
        skip('No host name')
        continue
      }
      const port = Number(values.port.trim())
      sessions.push({
        name: name || host,
        folder: folder.join('/'),
        protocol,
        host,
        port: Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT[protocol],
        username: protocol === 'vnc' ? '' : tidy(values.username, 200),
        domain: protocol === 'rdp' ? tidy(values.domain, 200) : '',
        secret: values.password.length <= MAX_SECRET ? values.password.trim() : ''
      })
    }
  }
  walk(nodes, [], undefined, 0)

  const list = [...skipped].map(([label, count]) => ({ label, count }))
  return { sessions, skipped: list, skippedCount: list.reduce((n, s) => n + s.count, 0) }
}

/** TermBridge hosts for the connections. `passwords` maps a file's encrypted value to the password; without it none is set. */
export function mrngToHostInputs(sessions: MrngSession[], inFolder: boolean, passwords?: Map<string, string>): HostInput[] {
  return sessions.map((s) => ({
    protocol: s.protocol,
    name: s.name,
    host: s.host,
    port: s.port,
    username: s.username,
    domain: s.domain || undefined,
    authType: 'password' as const,
    x11: s.protocol === 'ssh',
    folder: [inFolder ? 'mRemoteNG' : '', s.folder].filter(Boolean).join('/'),
    password: (s.secret && passwords?.get(s.secret)) || undefined
  }))
}

export { XmlError }
