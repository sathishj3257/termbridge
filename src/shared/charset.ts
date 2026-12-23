// The terminal character sets a host can use besides UTF-8, as plain tables (no TextDecoder: the web
// standard names ISO-8859-1 as Windows-1252, and a table is the same in the main process and the page).
// Pure, so the quick test can check it without Electron.

export const CHARSETS = [
  { id: 'utf-8', label: 'UTF-8' },
  { id: 'iso-8859-1', label: 'ISO-8859-1 (Latin 1)' },
  { id: 'iso-8859-15', label: 'ISO-8859-15 (Latin 9)' },
  { id: 'windows-1252', label: 'Windows-1252' }
] as const

export type Charset = (typeof CHARSETS)[number]['id']

export const DEFAULT_CHARSET: Charset = 'utf-8'

export function isCharset(value: unknown): value is Charset {
  return CHARSETS.some((c) => c.id === value)
}

/** ISO-8859-15 is Latin 1 with these eight places changed (byte -> character). */
const LATIN9: Record<number, number> = {
  0xa4: 0x20ac,
  0xa6: 0x0160,
  0xa8: 0x0161,
  0xb4: 0x017d,
  0xb8: 0x017e,
  0xbc: 0x0152,
  0xbd: 0x0153,
  0xbe: 0x0178
}

/**
 * Windows-1252 bytes 0x80-0x9F as characters. The five bytes it leaves unused (0x81, 0x8D, 0x8F, 0x90, 0x9D)
 * map to the control character with the same number, as browsers do, so every byte has a character and back.
 */
const CP1252_HIGH = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f,
  0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178
]

/** The character a byte stands for in a single-byte character set. */
function charOf(charset: Charset, byte: number): number {
  if (charset === 'iso-8859-15') return LATIN9[byte] ?? byte
  if (charset === 'windows-1252' && byte >= 0x80 && byte <= 0x9f) return CP1252_HIGH[byte - 0x80]!
  return byte
}

/** Character -> byte for each single-byte character set, built once from the decode side so the two cannot disagree. */
const REVERSE = new Map<Charset, Map<number, number>>()
function reverse(charset: Charset): Map<number, number> {
  let map = REVERSE.get(charset)
  if (!map) {
    map = new Map()
    for (let b = 0; b < 256; b++) map.set(charOf(charset, b), b)
    REVERSE.set(charset, map)
  }
  return map
}

/** What the server sent, as text. Single-byte sets are stateless, so a chunk can be decoded on its own. */
export function decodeBytes(charset: Charset, bytes: Uint8Array): string {
  if (charset === 'utf-8') return new TextDecoder().decode(bytes)
  // Built in slices: String.fromCharCode(...bytes) overflows the call stack for big chunks.
  let out = ''
  for (let i = 0; i < bytes.length; i += 4096) {
    const part = bytes.subarray(i, i + 4096)
    out += String.fromCharCode(...Array.from(part, (b) => charOf(charset, b)))
  }
  return out
}

/** What goes to the server for typed text. A character the set cannot hold becomes one "?" (also for characters outside the BMP). */
export function encodeText(charset: Charset, text: string): Uint8Array {
  if (charset === 'utf-8') return new TextEncoder().encode(text)
  const map = reverse(charset)
  const out: number[] = []
  for (const ch of text) out.push(map.get(ch.codePointAt(0)!) ?? 0x3f)
  return Uint8Array.from(out)
}
