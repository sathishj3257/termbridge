// COM port (serial) tabs: the settings of a port, how they are checked and shown, and the frames spoken with serialhost.exe
// (native/serialhost/serialhost.cs). Pure, so the quick test can run it. Type imports only: a plain Node script loads this file.

import type { EnterKey } from './telnet'

export type Parity = 'none' | 'odd' | 'even' | 'mark' | 'space'
export type StopBits = 1 | 1.5 | 2
export type FlowControl = 'none' | 'rtscts' | 'xonxoff'

export const BAUD_RATES: readonly number[] = [300, 600, 1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400, 460800, 921600]
export const PARITIES: readonly Parity[] = ['none', 'odd', 'even', 'mark', 'space']
export const STOP_BITS: readonly StopBits[] = [1, 1.5, 2]
export const FLOWS: readonly FlowControl[] = ['none', 'rtscts', 'xonxoff']
/** What the Enter key may send on a serial line (CR is what most devices want). */
export const SERIAL_ENTER: readonly EnterKey[] = ['cr', 'lf', 'crlf']
export const DEFAULT_SERIAL_ENTER: EnterKey = 'cr'

export const BAUD_MIN = 50
export const BAUD_MAX = 4_000_000

export interface SerialSettings {
  /** "COM3" (upper case). */
  port: string
  baud: number
  dataBits: 5 | 6 | 7 | 8
  parity: Parity
  stopBits: StopBits
  flow: FlowControl
}

export const DEFAULT_SERIAL: SerialSettings = { port: '', baud: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' }

/** What `serialPorts` lists for the editor's drop-down. */
export interface SerialPortInfo {
  /** "COM3". */
  name: string
  /** "USB Serial Port", or empty when Windows gave no friendly name. */
  label: string
}

/** The lines of device control the tab menu can switch. */
export type SerialControl = 'break' | 'dtr' | 'rts'

/** "COM3" from what was typed ("com3", " COM3 "); undefined when it is not a COM port name. Only COM1-COM256: no other device path is ever opened. */
export function normalizePort(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const m = /^COM(\d{1,3})$/i.exec(v.trim())
  if (!m) return undefined
  const n = Number(m[1])
  return n >= 1 && n <= 256 ? `COM${n}` : undefined
}

/** Why these settings cannot be used, or null. The port itself is checked by the caller when it is required. */
export function serialProblem(s: SerialSettings): string | null {
  if (!Number.isInteger(s.baud) || s.baud < BAUD_MIN || s.baud > BAUD_MAX) return `The speed must be a whole number between ${BAUD_MIN} and ${BAUD_MAX}.`
  if (![5, 6, 7, 8].includes(s.dataBits)) return 'Data bits must be 5, 6, 7 or 8.'
  if (!PARITIES.includes(s.parity)) return 'Parity must be none, odd, even, mark or space.'
  if (!STOP_BITS.includes(s.stopBits)) return 'Stop bits must be 1, 1.5 or 2.'
  if (!FLOWS.includes(s.flow)) return 'Flow control must be none, RTS/CTS or XON/XOFF.'
  // What Windows' serial driver accepts: 1.5 stop bits only with 5 data bits, and 2 only with 6 to 8.
  if (s.stopBits === 1.5 && s.dataBits !== 5) return '1.5 stop bits can only be used with 5 data bits.'
  if (s.stopBits === 2 && s.dataBits === 5) return '2 stop bits cannot be used with 5 data bits (use 1.5).'
  return null
}

/** "115200 8N1": speed, data bits, parity letter, stop bits. */
export function formatSerial(s: Pick<SerialSettings, 'baud' | 'dataBits' | 'parity' | 'stopBits'>): string {
  const letter = { none: 'N', odd: 'O', even: 'E', mark: 'M', space: 'S' }[s.parity]
  return `${s.baud} ${s.dataBits}${letter}${s.stopBits}`
}

/** Settings read from outside (hosts.json, a vault, the page): whole and valid, or undefined. The port may be empty (not chosen yet). */
export function tidySerial(v: unknown): SerialSettings | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined
  const r = v as Record<string, unknown>
  const rawPort = typeof r['port'] === 'string' ? r['port'].trim() : ''
  const port = rawPort === '' ? '' : normalizePort(rawPort)
  if (port === undefined) return undefined
  const s: SerialSettings = {
    port,
    baud: typeof r['baud'] === 'number' ? r['baud'] : Number.NaN,
    dataBits: r['dataBits'] as SerialSettings['dataBits'],
    parity: r['parity'] as Parity,
    stopBits: r['stopBits'] as StopBits,
    flow: r['flow'] as FlowControl
  }
  return serialProblem(s) === null ? s : undefined
}

// ---------------------------------------------------------------- friendly names

/**
 * Windows device names look like "USB Serial Port (COM3)". Returns the COM name and the text before it, or undefined.
 * (A name may hold several: "Communications Port (COM1)".)
 */
export function parseDeviceName(text: string): SerialPortInfo | undefined {
  const m = /^(.*?)\s*\((COM\d{1,3})\)\s*$/i.exec(text.trim())
  if (!m) return undefined
  const name = normalizePort(m[2])
  return name ? { name, label: m[1]!.trim() } : undefined
}

/** Merges the port names with their friendly names, in port-number order. */
export function mergePorts(names: string[], friendly: SerialPortInfo[]): SerialPortInfo[] {
  const byName = new Map(friendly.map((p) => [p.name, p.label]))
  const all = new Set<string>()
  for (const n of names) {
    const c = normalizePort(n)
    if (c) all.add(c)
  }
  return [...all]
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
    .map((name) => ({ name, label: byName.get(name) ?? '' }))
}

/** "COM3 - USB Serial Port" for the drop-down. */
export function portLabel(p: SerialPortInfo): string {
  return p.label ? `${p.name} - ${p.label}` : p.name
}

// ---------------------------------------------------------------- the helper's frames

/** What the helper's 'E' (error) frame says went wrong. */
export type SerialErrorKind = 'busy' | 'missing' | 'settings' | 'other'

/** The words shown in the tab for an open failure. The port name is the user's own; the event log never gets it. */
export function openErrorText(kind: SerialErrorKind, port: string, detail = ''): string {
  if (kind === 'busy') return `${port} is in use by another program.`
  if (kind === 'missing') return `${port} was not found. Is the device plugged in?`
  if (kind === 'settings') return `${port} does not accept these settings${detail ? ` (${detail})` : ''}.`
  return `${port} could not be opened${detail ? ` (${detail})` : ''}.`
}

/** The text of the tab after the device went away. */
export const REMOVED_TEXT = 'Port closed: device removed'
