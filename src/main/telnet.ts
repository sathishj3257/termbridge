import net from 'node:net'
import { TelnetState } from '../shared/telnet'

// A Telnet connection: a plain TCP socket plus the option negotiation of shared/telnet.ts. Nothing here is encrypted (that is Telnet).

export interface TelnetEvents {
  /** The TCP connection is up. */
  connected(): void
  /** What the terminal shows (negotiation removed). */
  data(chunk: Buffer): void
  /** The connection ended. `error` is set when it was not the server closing it in a normal way. Called once. */
  closed(error?: { text: string; kind: ConnectionFailure }): void
}

/** The only description of a failed connection that reaches the event log (a system message would carry the address). */
export type ConnectionFailure = 'refused' | 'not found' | 'timeout' | 'unreachable' | 'reset' | 'other'

/** What a failed connection says: words for the tab (never the address) and a fixed kind for the event log. */
export function connectionError(err: NodeJS.ErrnoException): { text: string; kind: ConnectionFailure } {
  switch (err.code) {
    case 'ECONNREFUSED':
      return { text: 'The connection was refused (nothing is listening on that port).', kind: 'refused' }
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return { text: 'The host name was not found.', kind: 'not found' }
    case 'ETIMEDOUT':
      return { text: 'The connection timed out.', kind: 'timeout' }
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return { text: 'The host cannot be reached.', kind: 'unreachable' }
    case 'ECONNRESET':
      return { text: 'The connection was reset by the host.', kind: 'reset' }
    default:
      return { text: 'The connection failed.', kind: 'other' }
  }
}

const CONNECT_TIMEOUT_MS = 15_000

export class TelnetLink {
  private readonly socket: net.Socket
  private readonly state: TelnetState
  private open = false
  private finished = false

  constructor(
    host: string,
    port: number,
    size: { cols: number; rows: number },
    private readonly events: TelnetEvents
  ) {
    this.state = new TelnetState(size)
    this.socket = net.connect({ host, port })
    this.socket.setNoDelay(true)
    this.socket.setKeepAlive(true, 30_000)
    this.socket.setTimeout(CONNECT_TIMEOUT_MS)
    this.socket.once('timeout', () => {
      if (!this.open) this.end({ text: 'The connection timed out.', kind: 'timeout' })
    })
    this.socket.once('connect', () => {
      this.open = true
      this.socket.setTimeout(0)
      this.socket.write(this.state.start())
      this.events.connected()
    })
    this.socket.on('data', (chunk: Buffer) => {
      const r = this.state.receive(chunk)
      if (r.reply.length) this.socket.write(r.reply)
      if (r.data.length) this.events.data(r.data)
    })
    this.socket.on('error', (err: NodeJS.ErrnoException) => this.end(connectionError(err)))
    this.socket.once('close', () => this.end())
  }

  private end(error?: { text: string; kind: ConnectionFailure }): void {
    if (this.finished) return
    this.finished = true
    this.socket.destroy()
    this.events.closed(error)
  }

  /** Bytes already encoded for the wire (IAC doubled, Enter translated: see encodeInput). */
  write(data: Buffer): void {
    if (this.finished || !this.open || !data.length) return
    this.socket.write(data)
  }

  /** The terminal was resized: the server hears about it when it asked for NAWS. */
  resize(cols: number, rows: number): void {
    if (this.finished || !this.open) return
    const frame = this.state.setSize(cols, rows)
    if (frame.length) this.socket.write(frame)
  }

  /** Closes the connection without reporting it (the caller knows). */
  kill(): void {
    this.finished = true
    this.socket.destroy()
  }
}
