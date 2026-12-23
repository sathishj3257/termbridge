// Checks the PuTTY v3 key reader: writes v3 keys (plain and encrypted), converts them, and
// confirms ssh2 accepts the result. With PuTTY installed, plink also logs in using a written
// key, which proves the file layout matches what PuTTY itself reads.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { argon2id } from '@noble/hashes/argon2.js'
import { ppk3ToOpenSsh, isPpk3, PpkPassphraseError } from '../src/main/ppk.ts'

const require = createRequire(import.meta.url)
const { utils, Server } = require('ssh2')

type Blobs = { alg: string; pub: Buffer; priv: Buffer }

const str = (d: Buffer | string): Buffer => {
  const b = typeof d === 'string' ? Buffer.from(d) : d
  const l = Buffer.alloc(4)
  l.writeUInt32BE(b.length)
  return Buffer.concat([l, b])
}
const mpint = (b64url: string): Buffer => {
  let b = Buffer.from(b64url, 'base64url')
  while (b.length > 1 && b[0] === 0) b = b.subarray(1)
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
  return str(b)
}

function blobs(kind: string): Blobs {
  if (kind === 'ed25519') {
    const j = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })
    return {
      alg: 'ssh-ed25519',
      pub: Buffer.concat([str('ssh-ed25519'), str(Buffer.from(j.x!, 'base64url'))]),
      priv: str(Buffer.from(j.d!, 'base64url'))
    }
  }
  if (kind === 'rsa') {
    const j = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' })
    return {
      alg: 'ssh-rsa',
      pub: Buffer.concat([str('ssh-rsa'), mpint(j.e!), mpint(j.n!)]),
      priv: Buffer.concat([mpint(j.d!), mpint(j.p!), mpint(j.q!), mpint(j.qi!)])
    }
  }
  const j = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' })
  const q = Buffer.concat([Buffer.from([4]), Buffer.from(j.x!, 'base64url'), Buffer.from(j.y!, 'base64url')])
  return {
    alg: 'ecdsa-sha2-nistp256',
    pub: Buffer.concat([str('ecdsa-sha2-nistp256'), str('nistp256'), str(q)]),
    priv: mpint(j.d!)
  }
}

function writePpk(k: Blobs, comment: string, passphrase?: string): string {
  const lines = (b: Buffer): string[] => b.toString('base64').match(/.{1,64}/g) ?? []
  const enc = passphrase ? 'aes256-cbc' : 'none'
  const kdf: string[] = []
  let plain = k.priv
  let stored = k.priv
  let macKey: Buffer = Buffer.alloc(0)
  if (passphrase) {
    const salt = crypto.randomBytes(16)
    const d = Buffer.from(argon2id(Buffer.from(passphrase), salt, { t: 13, m: 8192, p: 1, dkLen: 80 }))
    macKey = d.subarray(48)
    plain = Buffer.concat([plain, crypto.randomBytes((16 - (plain.length % 16)) % 16)])
    kdf.push(
      'Key-Derivation: Argon2id',
      'Argon2-Memory: 8192',
      'Argon2-Passes: 13',
      'Argon2-Parallelism: 1',
      'Argon2-Salt: ' + salt.toString('hex')
    )
    const c = crypto.createCipheriv('aes-256-cbc', d.subarray(0, 32), d.subarray(32, 48))
    c.setAutoPadding(false)
    stored = Buffer.concat([c.update(plain), c.final()])
  }
  const mac = crypto
    .createHmac('sha256', macKey)
    .update(Buffer.concat([k.alg, enc, comment, k.pub, plain].map(str)))
    .digest('hex')
  const pl = lines(k.pub)
  const vl = lines(stored)
  return [
    'PuTTY-User-Key-File-3: ' + k.alg,
    'Encryption: ' + enc,
    'Comment: ' + comment,
    'Public-Lines: ' + pl.length,
    ...pl,
    ...kdf,
    'Private-Lines: ' + vl.length,
    ...vl,
    'Private-MAC: ' + mac,
    ''
  ].join('\r\n')
}

let failed = false
const check = (name: string, ok: boolean): void => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name)
  if (!ok) failed = true
}

for (const kind of ['ed25519', 'rsa', 'ecdsa']) {
  const k = blobs(kind)
  for (const pass of [undefined, 'correct horse']) {
    const file = Buffer.from(writePpk(k, 'test key', pass))
    const label = kind + (pass ? ' encrypted' : ' plain')
    check(label + ': detected as v3', isPpk3(file))
    const parsed = utils.parseKey(await ppk3ToOpenSsh(file, pass))
    const good = !(parsed instanceof Error)
    check(label + ': ssh2 accepts converted key' + (good ? '' : ' - ' + parsed.message), good)
    if (good) {
      check(label + ': public key matches', parsed.getPublicSSH().equals(k.pub))
      const data = Buffer.from('hello')
      check(label + ': signature verifies', parsed.verify(data, parsed.sign(data)) === true)
    }
    if (pass) {
      const wrong = await ppk3ToOpenSsh(file, 'nope').catch((e: unknown) => e)
      check(label + ': wrong passphrase reported', wrong instanceof PpkPassphraseError)
      const none = await ppk3ToOpenSsh(file).catch((e: unknown) => e)
      check(label + ': missing passphrase reported', none instanceof PpkPassphraseError)
    } else {
      const bad = Buffer.from(file.toString().replace(/Private-MAC: ../, 'Private-MAC: 00'))
      const err = await ppk3ToOpenSsh(bad).catch((e: unknown) => e)
      check(label + ': tampered file rejected', err instanceof Error && !(err instanceof PpkPassphraseError))
    }
  }
}

// Cross-check with PuTTY's own plink, if installed.
const plink = 'C:\\Program Files\\PuTTY\\plink.exe'
if (fs.existsSync(plink)) {
  const k = blobs('ed25519')
  const keyFile = path.join(os.tmpdir(), 'ppk-test-' + process.pid + '.ppk')
  fs.writeFileSync(keyFile, writePpk(k, 'plink check'))
  let hostKey: string
  for (;;) {
    hostKey = utils.generateKeyPairSync('ed25519').private
    if (!(utils.parseKey(hostKey) instanceof Error)) break
  }
  const fp =
    'SHA256:' +
    crypto.createHash('sha256').update(utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '')
  let offered = false
  const server = new Server({ hostKeys: [hostKey] }, (client: any) => {
    client
      .on('authentication', (ctx: any) => {
        if (ctx.method === 'publickey' && ctx.key.data.equals(k.pub)) {
          offered = true
          if (!ctx.signature) return ctx.accept()
          const pk = utils.parseKey('ssh-ed25519 ' + k.pub.toString('base64'))
          return pk.verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject()
        }
        ctx.reject(['publickey'])
      })
      .on('ready', () => {
        client.on('session', (accept: any) =>
          accept().on('exec', (acc: any) => {
            const s = acc()
            s.write('PLINK-OK\n')
            s.exit(0)
            s.end()
          })
        )
      })
      .on('error', () => {})
  })
  await new Promise<void>((r) => server.listen(22023, '127.0.0.1', r))
  const out = await new Promise<string>((r) =>
    execFile(
      plink,
      ['-batch', '-ssh', '-P', '22023', '-hostkey', fp, '-i', keyFile, 'tester@127.0.0.1', 'x'],
      { timeout: 20000 },
      (_e, so, se) => r(so + se)
    )
  )
  server.close()
  fs.rmSync(keyFile, { force: true })
  const ok = offered && out.includes('PLINK-OK')
  check('plink logs in with a key in this layout' + (ok ? '' : ' - ' + out.trim()), ok)
} else console.log('skip plink cross-check (PuTTY not installed)')

console.log(failed ? 'PPK FAIL' : 'PPK PASS')
process.exit(failed ? 1 : 0)
