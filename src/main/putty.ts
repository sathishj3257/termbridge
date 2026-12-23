import { execFile } from 'node:child_process'
import type { HostInput } from '../shared/types'

const SESSIONS_KEY = 'HKCU\\Software\\SimonTatham\\PuTTY\\Sessions'

/** PuTTY stores session names with %XX escapes for anything outside a small safe set. */
function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    // Older PuTTY escaped bytes of the local code page, which is not valid UTF-8.
    return raw.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  }
}

/** Parses `reg query <key> /s` output into one value map per sub-key. */
export function parseRegOutput(text: string): Map<string, Map<string, string>> {
  const keys = new Map<string, Map<string, string>>()
  let current: Map<string, string> | undefined
  for (const line of text.split(/\r?\n/)) {
    if (/^HKEY_/.test(line)) {
      current = new Map()
      keys.set(line.trim(), current)
      continue
    }
    const m = /^ {4}(.+?) {4}(REG_\w+)(?: {4}(.*))?$/.exec(line)
    if (!m || !current) continue
    const value = m[3] ?? ''
    current.set(m[1], m[2] === 'REG_DWORD' ? String(parseInt(value, 16)) : value)
  }
  return keys
}

export interface PuttyImport {
  hosts: HostInput[]
  /** Saved sessions that are not SSH (serial, telnet...) or have no host name. */
  skipped: number
}

export function sessionsFromReg(text: string): PuttyImport {
  const hosts: HostInput[] = []
  let skipped = 0
  for (const [key, values] of parseRegOutput(text)) {
    const rawName = key.split('\\Sessions\\')[1]
    if (!rawName) continue // the Sessions key itself
    let host = (values.get('HostName') ?? '').trim()
    const protocol = values.get('Protocol') ?? 'ssh'
    if (!host || protocol !== 'ssh') {
      if (rawName !== 'Default%20Settings') skipped++
      continue
    }
    // PuTTY accepts "user@host" in the host name field.
    let username = (values.get('UserName') ?? '').trim()
    const at = host.lastIndexOf('@')
    if (at > 0) {
      username ||= host.slice(0, at)
      host = host.slice(at + 1)
    }
    const keyPath = (values.get('PublicKeyFile') ?? '').trim()
    const port = Number(values.get('PortNumber') ?? '22')
    hosts.push({
      name: decodeName(rawName),
      host,
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22,
      username,
      authType: keyPath ? 'key' : 'password',
      keyPath: keyPath || undefined,
      // X11 display is the point of this app, so it is on even where PuTTY had it off.
      x11: true,
      folder: 'PuTTY sessions'
    })
  }
  return { hosts, skipped }
}

/** Reads every saved session of the PuTTY installed for the current Windows user. */
export function readPuttySessions(): Promise<PuttyImport> {
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', SESSIONS_KEY, '/s'],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout) => resolve(err ? { hosts: [], skipped: 0 } : sessionsFromReg(stdout))
    )
  })
}
