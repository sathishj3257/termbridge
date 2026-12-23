// Reads what is typed in the host filter as an address, so Enter can connect without a saved host.
// Pure and DOM-free, so scripts/quick-test.mts can run it directly.

import type { Protocol } from '../../shared/types'

// Same as DEFAULT_PORTS in shared/types.ts. Not imported: a plain Node script runs this file
// (scripts/quick-test.mts) and cannot resolve that extensionless import.
const DEFAULT_PORTS: Record<Protocol, number> = { ssh: 22, vnc: 5900, rdp: 3389, local: 0, telnet: 23, serial: 0 }

export interface QuickTarget {
  protocol: Protocol
  username: string
  /** Windows domain, RDP only (DOMAIN\user@host). */
  domain?: string
  host: string
  port: number
}

const SCHEME = /^(ssh|vnc|rdp|telnet):\/\//i
// Letters, digits, dots, dashes and underscores: names and IPv4 addresses. IPv6 comes in brackets.
const HOST_NAME = /^[A-Za-z0-9._-]+$/

/** The address in `text`, or null when it is just a filter. [scheme://][user@]host[:port] */
export function parseQuick(text: string): QuickTarget | null {
  let rest = text.trim()
  if (!rest || /\s/.test(rest)) return null

  let protocol: Protocol = 'ssh'
  const scheme = SCHEME.exec(rest)
  if (scheme) {
    protocol = scheme[1]!.toLowerCase() as Protocol
    rest = rest.slice(scheme[0].length)
    // A pasted URL may end in a slash.
    if (rest.endsWith('/')) rest = rest.slice(0, -1)
  }

  // The last @ separates the user, so a user name that is itself an e-mail address still works.
  let user = ''
  const at = rest.lastIndexOf('@')
  const hadAt = at >= 0
  if (hadAt) {
    user = rest.slice(0, at)
    rest = rest.slice(at + 1)
  }
  let domain: string | undefined
  if (user.includes('\\')) {
    // A domain only means something to RDP.
    if (protocol !== 'rdp') return null
    const slash = user.indexOf('\\')
    domain = user.slice(0, slash)
    user = user.slice(slash + 1)
    if (!domain || !user || domain.includes('\\') || user.includes('\\')) return null
  }
  if (hadAt && !user) return null
  if (/[/:]/.test(user)) return null

  let host: string
  let portText: string | undefined
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']')
    if (close < 0) return null
    host = rest.slice(1, close)
    const after = rest.slice(close + 1)
    if (after) {
      if (!after.startsWith(':')) return null
      portText = after.slice(1)
    }
    if (!host.includes(':') || !/^[0-9A-Fa-f:.]+$/.test(host)) return null
  } else {
    const colon = rest.indexOf(':')
    host = colon >= 0 ? rest.slice(0, colon) : rest
    if (colon >= 0) portText = rest.slice(colon + 1)
    if (!HOST_NAME.test(host)) return null
  }

  // A bare word ("build") is a filter, not an address. Anything with a scheme, user, port or dot is one.
  if (!scheme && !hadAt && portText === undefined && !host.includes('.') && !rest.startsWith('[')) return null

  let port = DEFAULT_PORTS[protocol]
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) return null
    port = Number(portText)
    if (port < 1 || port > 65535) return null
  }
  return { protocol, username: user, ...(domain ? { domain } : {}), host, port }
}

/** The address as a short line for the hint under the filter, e.g. "tester@10.0.0.5:22 (SSH)". */
export function describeQuick(t: QuickTarget): string {
  const user = t.username ? (t.domain ? `${t.domain}\\` : '') + t.username + '@' : ''
  const host = t.host.includes(':') ? `[${t.host}]` : t.host
  return `${user}${host}:${t.port} (${t.protocol.toUpperCase()})`
}
