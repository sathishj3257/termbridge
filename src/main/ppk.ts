// Reads PuTTY version 3 private key files (.ppk) and re-encodes them as an unencrypted
// OpenSSH private key held only in memory, which ssh2 can use. (ssh2 itself reads v2 only.)
import crypto from 'node:crypto'
import { argon2dAsync, argon2iAsync, argon2idAsync } from '@noble/hashes/argon2.js'

/** The key is encrypted and the passphrase is missing or wrong. */
export class PpkPassphraseError extends Error {}

export function isPpk3(data: Buffer): boolean {
  return data.subarray(0, 32).toString('latin1').startsWith('PuTTY-User-Key-File-3:')
}

function sshString(data: Buffer | string): Buffer {
  const body = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length)
  return Buffer.concat([len, body])
}

/** Splits a blob made of length-prefixed fields. */
function fields(blob: Buffer, count: number): Buffer[] {
  const out: Buffer[] = []
  let pos = 0
  for (let i = 0; i < count; i++) {
    if (pos + 4 > blob.length) throw new Error('The key file is damaged (truncated key data).')
    const len = blob.readUInt32BE(pos)
    pos += 4
    if (pos + len > blob.length) throw new Error('The key file is damaged (truncated key data).')
    out.push(blob.subarray(pos, pos + len))
    pos += len
  }
  return out
}

interface Parsed {
  algorithm: string
  encryption: string
  comment: string
  publicBlob: Buffer
  privateBlob: Buffer
  mac: string
  kdf: Record<string, string>
}

function parseFile(data: Buffer): Parsed {
  const lines = data.toString('utf8').split(/\r?\n/)
  let i = 0
  const header = (name: string): string => {
    const line = lines[i] ?? ''
    if (!line.startsWith(name + ': ')) throw new Error(`The key file is damaged (expected "${name}").`)
    i++
    return line.slice(name.length + 2)
  }
  const block = (name: string): Buffer => {
    const n = Number(header(name))
    if (!Number.isInteger(n) || n < 0 || n > 10000) throw new Error('The key file is damaged.')
    const text = lines.slice(i, i + n).join('')
    i += n
    return Buffer.from(text, 'base64')
  }

  const algorithm = header('PuTTY-User-Key-File-3')
  const encryption = header('Encryption')
  const comment = header('Comment')
  const publicBlob = block('Public-Lines')
  const kdf: Record<string, string> = {}
  if (encryption !== 'none') {
    for (const name of ['Key-Derivation', 'Argon2-Memory', 'Argon2-Passes', 'Argon2-Parallelism', 'Argon2-Salt']) {
      kdf[name] = header(name)
    }
  }
  const privateBlob = block('Private-Lines')
  const mac = header('Private-MAC').trim().toLowerCase()
  return { algorithm, encryption, comment, publicBlob, privateBlob, mac, kdf }
}

async function deriveKeys(kdf: Record<string, string>, passphrase: string): Promise<Buffer> {
  const fn = { Argon2id: argon2idAsync, Argon2i: argon2iAsync, Argon2d: argon2dAsync }[kdf['Key-Derivation'] ?? '']
  if (!fn) throw new Error(`Unsupported key derivation "${kdf['Key-Derivation']}".`)
  const m = Number(kdf['Argon2-Memory'])
  const t = Number(kdf['Argon2-Passes'])
  const p = Number(kdf['Argon2-Parallelism'])
  const okInt = (n: number, max: number): boolean => Number.isInteger(n) && n >= 1 && n <= max
  // Limits keep a hostile file from asking for gigabytes of memory or hours of work.
  if (!okInt(m, 1 << 20) || !okInt(t, 1000) || !okInt(p, 64)) {
    throw new Error('The key file asks for unusual Argon2 settings; refusing to load it.')
  }
  const salt = Buffer.from(kdf['Argon2-Salt'] ?? '', 'hex')
  const out = await fn(Buffer.from(passphrase, 'utf8'), salt, { t, m, p, dkLen: 80, asyncTick: 20 })
  return Buffer.from(out)
}

/** Builds the private-key section of an OpenSSH key from PuTTY's public and private blobs. */
function opensshPrivateFields(algorithm: string, pub: Buffer, priv: Buffer): Buffer {
  if (algorithm === 'ssh-rsa') {
    const [, e, n] = fields(pub, 3)
    const [d, p, q, iqmp] = fields(priv, 4)
    return Buffer.concat([n!, e!, d!, iqmp!, p!, q!].map(sshString))
  }
  if (algorithm === 'ssh-ed25519') {
    const [, pk] = fields(pub, 2)
    const [sk] = fields(priv, 1)
    return Buffer.concat([sshString(pk!), sshString(Buffer.concat([sk!, pk!]))])
  }
  if (algorithm.startsWith('ecdsa-sha2-')) {
    const [, curve, q] = fields(pub, 3)
    const [d] = fields(priv, 1)
    return Buffer.concat([curve!, q!, d!].map(sshString))
  }
  if (algorithm === 'ssh-dss') {
    const [, p, q, g, y] = fields(pub, 5)
    const [x] = fields(priv, 1)
    return Buffer.concat([p!, q!, g!, y!, x!].map(sshString))
  }
  throw new Error(`Unsupported key type "${algorithm}".`)
}

/**
 * Converts a PuTTY v3 key to an unencrypted OpenSSH private key (PEM text in a Buffer).
 * Throws PpkPassphraseError when a passphrase is needed or the one given is wrong.
 */
export async function ppk3ToOpenSsh(data: Buffer, passphrase?: string): Promise<Buffer> {
  const key = parseFile(data)
  let plain = key.privateBlob
  let macKey: Buffer = Buffer.alloc(0)

  if (key.encryption === 'aes256-cbc') {
    if (!passphrase) throw new PpkPassphraseError('This key is protected by a passphrase.')
    const derived = await deriveKeys(key.kdf, passphrase)
    macKey = derived.subarray(48, 80)
    if (plain.length === 0 || plain.length % 16 !== 0) throw new Error('The key file is damaged.')
    const decipher = crypto.createDecipheriv('aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48))
    decipher.setAutoPadding(false)
    plain = Buffer.concat([decipher.update(plain), decipher.final()])
  } else if (key.encryption !== 'none') {
    throw new Error(`Unsupported key encryption "${key.encryption}".`)
  }

  const mac = crypto
    .createHmac('sha256', macKey)
    .update(
      Buffer.concat([key.algorithm, key.encryption, key.comment, key.publicBlob, plain].map(sshString))
    )
    .digest()
  const expected = Buffer.from(key.mac, 'hex')
  if (expected.length !== mac.length || !crypto.timingSafeEqual(mac, expected)) {
    if (key.encryption !== 'none') throw new PpkPassphraseError('Wrong passphrase for this key.')
    throw new Error('The key file is damaged (integrity check failed).')
  }

  const check = crypto.randomBytes(4)
  let section = Buffer.concat([
    check,
    check,
    sshString(key.algorithm),
    opensshPrivateFields(key.algorithm, key.publicBlob, plain),
    sshString(key.comment)
  ])
  const pad: number[] = []
  while ((section.length + pad.length) % 8 !== 0) pad.push(pad.length + 1)
  section = Buffer.concat([section, Buffer.from(pad)])

  const count = Buffer.alloc(4)
  count.writeUInt32BE(1)
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    sshString('none'),
    sshString('none'),
    sshString(''),
    count,
    sshString(key.publicBlob),
    sshString(section)
  ])
  const b64 = body.toString('base64').replace(/(.{70})/g, '$1\n')
  return Buffer.from(`-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`)
}
