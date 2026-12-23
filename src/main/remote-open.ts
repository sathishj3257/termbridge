// Lets programs on the remote host open links in the browser on this PC.
//
// Remote tools (Claude Code, gh, MCP sign-ins) call $BROWSER or xdg-open to show a sign-in
// page. Over SSH there is usually no usable browser there. TermBridge therefore installs a
// tiny helper, ~/.termbridge/open-url, and listens on a loopback port on the remote host
// (an SSH reverse forward). With BROWSER pointing at the helper, "open this URL" travels
// back through the SSH connection and the page opens here instead.
import type { Client, SFTPWrapper } from 'ssh2'
import crypto from 'node:crypto'

const DIR = '.termbridge'
const MAX_REQUEST = 16 * 1024

// Plain bash with /dev/tcp, so it needs nothing installed. It only talks to sessions that
// belong to this host: home directories are often shared between machines.
const HELPER = `#!/bin/bash
# Installed by TermBridge. Opens a URL in the browser on the PC you are connected from.
# Use it by adding this line to ~/.bashrc:   export BROWSER="$HOME/.termbridge/open-url"
url="$1"
[ -n "$url" ] || { echo "usage: open-url URL" >&2; exit 2; }
dir="$HOME/.termbridge"
host="$(hostname)"
for f in $(ls -t "$dir"/session-"$host"-* 2>/dev/null); do
  port="\${f##*-}"
  token="$(cat "$f" 2>/dev/null)"
  if exec 3<>"/dev/tcp/127.0.0.1/$port"; then
    printf 'OPEN %s %s\\n' "$token" "$url" >&3
    reply=""
    read -t 5 -r reply <&3
    exec 3<&- 3>&-
    [ "$reply" = "OK" ] && exit 0
  else
    rm -f "$f"   # that TermBridge session is gone
  fi
done 2>/dev/null
echo "TermBridge is not connected; open this link yourself: $url" >&2
exit 1
`

export interface RemoteOpen {
  /** Remote loopback port the helper connects to. */
  port: number
  /** Removes the session file so the helper stops using this session. Best effort. */
  cleanup(): Promise<void>
}

function sftpCall<T>(run: (cb: (err: Error | null | undefined, value?: T) => void) => void): Promise<T | undefined> {
  return new Promise((resolve, reject) => run((err, value) => (err ? reject(err) : resolve(value))))
}

function remoteHostname(client: Client): Promise<string> {
  return new Promise((resolve, reject) => {
    client.exec('hostname', (err, stream) => {
      if (err) return reject(err)
      let out = ''
      stream.on('data', (d: Buffer) => (out += d.toString('utf8')))
      stream.stderr.resume()
      stream.on('close', () => {
        // The name becomes part of a file name, so only harmless characters are kept.
        const name = (out.trim().split(/\s+/)[0] ?? '').replace(/[^A-Za-z0-9._-]/g, '')
        name ? resolve(name) : reject(new Error('The remote host did not report its name.'))
      })
    })
  })
}

/**
 * Sets up the helper and the listener for one SSH connection.
 * `onOpen` receives each http/https URL a remote program asks to open.
 * Rejects when the server does not allow port forwarding or file transfer.
 */
export async function enableRemoteOpen(
  client: Client,
  sftp: SFTPWrapper,
  onOpen: (url: string) => void
): Promise<RemoteOpen> {
  const token = crypto.randomBytes(24).toString('hex')
  const port = await new Promise<number>((resolve, reject) =>
    client.forwardIn('127.0.0.1', 0, (err, bound) => (err ? reject(err) : resolve(bound)))
  )

  client.on('tcp connection', (info, accept, reject) => {
    if (info.destPort !== port) return reject()
    const channel = accept()
    let buf = ''
    const answer = (text: string): void => {
      channel.removeAllListeners('data')
      channel.end(text + '\n')
    }
    channel.on('error', () => {})
    channel.on('data', (d: Buffer) => {
      buf += d.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) {
        if (buf.length > MAX_REQUEST) answer('NO')
        return
      }
      // Any user on the remote host can reach this port, so the request must carry the
      // token from the session file, which only the owner can read.
      const [verb, given, ...rest] = buf.slice(0, nl).trim().split(' ')
      const a = Buffer.from(given ?? '')
      const b = Buffer.from(token)
      const authorised = verb === 'OPEN' && a.length === b.length && crypto.timingSafeEqual(a, b)
      let url: URL | undefined
      try {
        url = new URL(rest.join(' '))
      } catch {
        url = undefined
      }
      if (!authorised || !url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return answer('NO')
      answer('OK')
      onOpen(url.toString())
    })
  })

  const host = await remoteHostname(client)
  const sessionFile = `${DIR}/session-${host}-${port}`
  await sftpCall((cb) => sftp.mkdir(DIR, { mode: 0o700 }, cb)).catch(() => {
    // Usually "already exists"; a real problem shows up in the writes below.
  })
  await sftpCall((cb) => sftp.writeFile(`${DIR}/open-url`, HELPER, { mode: 0o700 }, cb))
  // Some servers ignore the mode on create, so it is set again explicitly.
  await sftpCall((cb) => sftp.chmod(`${DIR}/open-url`, 0o700, cb))
  await sftpCall((cb) => sftp.writeFile(sessionFile, token + '\n', { mode: 0o600 }, cb))
  await sftpCall((cb) => sftp.chmod(sessionFile, 0o600, cb))

  return {
    port,
    cleanup: async () => {
      await Promise.race([
        sftpCall((cb) => sftp.unlink(sessionFile, cb)).catch(() => {}),
        new Promise((r) => setTimeout(r, 800))
      ])
    }
  }
}
