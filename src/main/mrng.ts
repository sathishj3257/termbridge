// Finding and reading mRemoteNG connections files, and their encryption. No Electron, so the quick test runs it under plain Node.
// Passwords (the file's and the master password) stay in the main process: nothing here logs, and no error carries a value.
//
// Encryption, as mRemoteNG's public source shows it (none of its code is used):
//   ConfVersion 2.6+: AES-256, GCM by default: base64 of salt(16) | nonce(16) | ciphertext | tag(16); the salt is the associated data;
//                     key = PBKDF2-HMAC-SHA1(password, salt, KdfIterations). CCM: the same with an 11-byte nonce.
//                     The password bytes are the low byte of each character (Java-style PKCS#5), not UTF-8.
//   Older:            AES-128-CBC, key = MD5 of the password (UTF-8), base64 of IV(16) | ciphertext. A fully encrypted old file is
//                     one such value and nothing else.
//   Serpent, Twofish and EAX are not supported: those files import without passwords (not at all when fully encrypted).
// Electron's crypto (BoringSSL) has no CCM, so CCM is done here from the AES block cipher (RFC 3610).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { decodeMobaFile } from '../shared/moba.ts'
import { MrngFormatError, mrngConnections, parseMrngDocument, parseMrngFragment, XmlError, type MrngCipher, type MrngConnections } from '../shared/mrng.ts'

export const MRNG_MAX_BYTES = 32 * 1024 * 1024
export const MRNG_DEFAULT_PASSWORD = 'mR3m'
/** mRemoteNG's own range is 1,000 up; a file asking for more than this is not worked on. */
export const MRNG_MAX_ITERATIONS = 1_000_000
/** Iterations times values: past this the passwords are left out rather than keeping the PC busy for minutes. */
const MAX_WORK = 100_000_000
const MARKERS = ['ThisIsProtected', 'ThisIsNotProtected']

const pbkdf2 = promisify(crypto.pbkdf2)

/** Where an installed mRemoteNG keeps its connections. Portable installs keep the file beside the program: those are picked by hand. */
export function installedMrngFiles(appData: string): string[] {
  const file = path.join(appData, 'mRemoteNG', 'confCons.xml')
  try {
    return fs.statSync(file).isFile() ? [file] : []
  } catch {
    return []
  }
}

export function readMrngText(file: string): string {
  const stat = fs.statSync(file)
  if (!stat.isFile()) throw new MrngFormatError('not a file')
  if (stat.size > MRNG_MAX_BYTES) throw new XmlError('too large')
  return decodeMobaFile(fs.readFileSync(file))
}

function ccmDecrypt(key: Buffer, nonce: Buffer, aad: Buffer, data: Buffer): Buffer {
  const aes = crypto.createCipheriv('aes-256-ecb', key, null).setAutoPadding(false)
  const length = data.length - 16
  const lengthBytes = 15 - nonce.length
  const counter = (n: number): Buffer => {
    const block = Buffer.alloc(16)
    block[0] = lengthBytes - 1
    nonce.copy(block, 1)
    block.writeUInt32BE(n, 12)
    return block
  }
  // The key stream for block 1 up, computed in one go.
  const counters = Buffer.alloc(Math.ceil(length / 16) * 16)
  for (let i = 0; i < counters.length / 16; i++) counter(i + 1).copy(counters, i * 16)
  const stream = aes.update(counters)
  const plain = Buffer.alloc(length)
  for (let i = 0; i < length; i++) plain[i] = data[i]! ^ stream[i]!

  // The check value: CBC-MAC over B0, the associated data (short form) and the plain text.
  const b0 = counter(length)
  b0[0] = 0x40 | (7 << 3) | (lengthBytes - 1)
  const head = Buffer.alloc(Math.ceil((2 + aad.length) / 16) * 16)
  head.writeUInt16BE(aad.length, 0)
  aad.copy(head, 2)
  const body = Buffer.alloc(Math.ceil(length / 16) * 16)
  plain.copy(body)
  let mac: Buffer = Buffer.alloc(16)
  for (const part of [b0, head, body]) {
    for (let at = 0; at < part.length; at += 16) {
      const block = Buffer.alloc(16)
      for (let i = 0; i < 16; i++) block[i] = mac[i]! ^ part[at + i]!
      mac = aes.update(block)
    }
  }
  const s0 = aes.update(counter(0))
  const tag = Buffer.alloc(16)
  for (let i = 0; i < 16; i++) tag[i] = mac[i]! ^ s0[i]!
  if (!crypto.timingSafeEqual(tag, data.subarray(length))) throw new Error('wrong key')
  return plain
}

export function mrngCipherSupported(cipher: MrngCipher): boolean {
  return cipher.legacy || (cipher.engine === 'AES' && (cipher.mode === 'GCM' || cipher.mode === 'CCM') && cipher.iterations >= 1 && cipher.iterations <= MRNG_MAX_ITERATIONS)
}

/** One encrypted value in clear. Throws on a wrong password or a damaged value. */
export async function mrngDecrypt(cipher: MrngCipher, password: string, value: string): Promise<string> {
  const bytes = Buffer.from(value, 'base64')
  if (cipher.legacy) {
    if (bytes.length < 32 || bytes.length % 16 !== 0) throw new Error('bad value')
    const key = crypto.createHash('md5').update(password, 'utf8').digest()
    const d = crypto.createDecipheriv('aes-128-cbc', key, bytes.subarray(0, 16))
    return Buffer.concat([d.update(bytes.subarray(16)), d.final()]).toString('utf8')
  }
  if (!mrngCipherSupported(cipher)) throw new Error('unsupported')
  const nonceLength = cipher.mode === 'CCM' ? 11 : 16
  if (bytes.length < 16 + nonceLength + 16) throw new Error('bad value')
  const salt = bytes.subarray(0, 16)
  const nonce = bytes.subarray(16, 16 + nonceLength)
  const data = bytes.subarray(16 + nonceLength)
  const key = await pbkdf2(Buffer.from(password, 'latin1'), salt, cipher.iterations, 32, 'sha1')
  if (cipher.mode === 'CCM') return ccmDecrypt(key, nonce, salt, data).toString('utf8')
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  d.setAAD(salt)
  d.setAuthTag(data.subarray(data.length - 16))
  return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]).toString('utf8')
}

async function attempt(cipher: MrngCipher, password: string, value: string): Promise<string | undefined> {
  try {
    return await mrngDecrypt(cipher, password, value)
  } catch {
    return undefined
  }
}

/** The passwords behind the given encrypted values (each worked on once). Values that cannot be read are simply missing. */
export async function mrngDecryptAll(cipher: MrngCipher, password: string, values: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(values.filter(Boolean))]
  const found = new Map<string, string>()
  if (!mrngCipherSupported(cipher) || (!cipher.legacy && unique.length * cipher.iterations > MAX_WORK)) return found
  // A few at a time, on Node's thread pool, so the app stays responsive.
  for (let i = 0; i < unique.length; i += 4) {
    await Promise.all(
      unique.slice(i, i + 4).map(async (value) => {
        const clear = await attempt(cipher, password, value)
        if (clear) found.set(value, clear)
      })
    )
  }
  return found
}

export type MrngOpened =
  /** The file has its own master password. `canSkip`: it can still be imported without passwords. */
  | { status: 'password'; canSkip: boolean }
  | {
      status: 'ready'
      connections: MrngConnections
      cipher: MrngCipher
      /** The password that opens the passwords; undefined when they are not to be had. */
      password: string | undefined
      /** Why no password can be imported, for the user; '' otherwise. */
      note: string
    }

const NOTE_UNSUPPORTED = 'Its passwords use an encryption TermBridge cannot read (only AES with GCM or CCM, or the old AES format), so they are not imported.'
const NOTE_SKIPPED = 'The saved passwords are left out: the file’s password was not given.'

/**
 * Opens a connections file's text. `password` is the master password the user typed (undefined: try mRemoteNG's default);
 * `withoutPasswords`: the user chose to import without the saved passwords. Throws XmlError or MrngFormatError.
 */
export async function openMrng(text: string, password?: string, withoutPasswords = false): Promise<MrngOpened> {
  const key = password ?? MRNG_DEFAULT_PASSWORD
  let source = text.replace(/^﻿/, '').trim()
  // An old fully encrypted file is one base64 value.
  if (!source.startsWith('<')) {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(source)) throw new MrngFormatError('not an mRemoteNG connections file')
    const clear = await attempt({ legacy: true }, key, source)
    if (!clear?.replace(/^﻿/, '').startsWith('<')) return { status: 'password', canSkip: false }
    source = clear
  }
  const doc = parseMrngDocument(source)
  const { cipher } = doc
  const ready = (connections: MrngConnections, use: string | undefined, note: string): MrngOpened => ({ status: 'ready', connections, cipher, password: use, note })

  if (!mrngCipherSupported(cipher)) {
    if (doc.fullFile) throw new MrngFormatError('encryption not supported')
    return ready(mrngConnections(doc.nodes), undefined, NOTE_UNSUPPORTED)
  }
  if (!doc.fullFile) {
    const connections = mrngConnections(doc.nodes)
    const secrets = connections.sessions.filter((s) => s.secret)
    // Nothing to read: no reason to ask for a password.
    if (secrets.length === 0) return ready(connections, undefined, '')
    if (withoutPasswords) return ready(connections, undefined, NOTE_SKIPPED)
    const clear = await attempt(cipher, key, doc.protectedValue || secrets[0]!.secret)
    const right = clear !== undefined && (!doc.protectedValue || MARKERS.includes(clear))
    return right ? ready(connections, key, '') : { status: 'password', canSkip: true }
  }
  const inner = await attempt(cipher, key, doc.content)
  if (inner === undefined) return { status: 'password', canSkip: false }
  return ready(mrngConnections(parseMrngFragment(inner)), key, '')
}
