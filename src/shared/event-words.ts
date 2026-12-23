// Turns errors and end-of-session messages into what the event log may hold: fixed words and error codes. An error message can carry a
// host name, a user name, an address or a file path, so none of its text is ever passed on. Pure.

const NETWORK_CODES = /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|EACCES|EPERM|ENOENT|EADDRINUSE)\b/

/** An error's code ("ENOENT", "ERR_X", an SFTP status number), else "error". Never its message. */
export function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'number' && Number.isInteger(code)) return String(code)
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(code) ? code : 'error'
}

const FRAME = /([A-Za-z0-9_-]+\.(?:cjs|mjs|js|ts)):(\d+)(?::\d+)?\)?\s*$/

/** For an unexpected error: its type, code and the places in the code (file name and line), from the error or from text holding a stack. */
export function describeError(err: unknown): string {
  const text = typeof err === 'string' ? err : err instanceof Error ? (err.stack ?? '') : ''
  const type = err instanceof Error ? /^[A-Za-z]{0,40}Error$/.exec(err.name)?.[0] : /\b(?:Type|Range|Reference|Syntax|URI|Eval)?Error\b/.exec(text)?.[0]
  const places: string[] = []
  // The first line is the message (it may look like anything): only lines of a stack, and the "(file.js:12)" at the end of a one-line report.
  const lines = text.split('\n')
  for (const line of lines) {
    if (!/^\s+at /.test(line) && !(lines.length === 1 && line.endsWith(')'))) continue
    const m = FRAME.exec(line)
    if (m && places.length < 6) places.push(`${m[1]}:${m[2]}`)
  }
  const code = errorCode(err)
  return [type ?? 'error', ...(code === 'error' ? [] : [code]), ...(places.length ? [`at ${places.join(', ')}`] : [])].join(' ')
}

/** Why a session ended, from the message its tab shows. */
export function endReason(message: string): string {
  if (!message) return 'closed by you'
  if (['The remote shell exited.', 'Connection closed.', 'The server closed the connection.', 'The RDP component stopped unexpectedly.', 'Cancelled.'].includes(message)) return message
  if (/^Authentication failed/.test(message)) return 'authentication failed'
  if (/Timed out/i.test(message)) return 'timed out'
  const code = NETWORK_CODES.exec(message)?.[1]
  if (code) return code
  if (/jump host/i.test(message)) return 'jump host problem'
  if (/connection closed/i.test(message)) return 'connection closed'
  if (/^Connection lost/.test(message)) return 'connection lost'
  if (/no longer saved/.test(message)) return 'host no longer saved'
  return 'other'
}
