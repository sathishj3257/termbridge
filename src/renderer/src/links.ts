// Finds local ports a clicked link will send the browser back to. Sign-in flows started on a
// remote host (Claude Code, gh, MCP servers) redirect to http://localhost:PORT/... where PORT
// is listening on the remote side, so those ports must be forwarded before the link opens.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

function parse(text: string): URL | undefined {
  try {
    const u = new URL(text)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : undefined
  } catch {
    return undefined
  }
}

/** The port of a loopback http(s) URL, or undefined. Ports below 1024 are not forwarded. */
function loopbackPort(u: URL | undefined): number | undefined {
  if (!u || !LOOPBACK.has(u.hostname.toLowerCase())) return undefined
  // An empty port means the scheme default (80 or 443), which is privileged anyway.
  if (!/^\d+$/.test(u.port)) return undefined
  const port = Number(u.port)
  return port >= 1024 && port <= 65535 ? port : undefined
}

/** Unique forwardable loopback ports in a link: its own host, and one level of query/fragment values. */
export function loopbackPorts(url: string): number[] {
  const ports = new Set<number>()
  const add = (u: URL | undefined): void => {
    const port = loopbackPort(u)
    if (port !== undefined) ports.add(port)
  }
  try {
    const u = parse(url)
    if (!u) return []
    add(u)
    const fragment = u.hash.slice(1)
    // "#a=b&c=d" is a query string; "#/route?a=b" has its query after the first "?".
    const q = fragment.indexOf('?')
    const eq = fragment.indexOf('=')
    const fragmentQuery = eq < 0 ? '' : q >= 0 && q < eq ? fragment.slice(q + 1) : fragment
    for (const query of [u.search, fragmentQuery]) {
      for (const value of new URLSearchParams(query).values()) add(parse(value))
    }
  } catch {
    // Malformed input just means nothing to forward.
  }
  return [...ports]
}
