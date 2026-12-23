// Builds made-up mRemoteNG connections files for the quick test and the smoke test, encrypting the fake passwords the way the
// format does. Invented names, example addresses and obviously fake passwords only.
const crypto = require('node:crypto')

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** enc(text) for a file: { password, mode: 'GCM' | 'CCM', iterations, legacy }. */
function encryptor({ password = 'mR3m', mode = 'GCM', iterations = 1000, legacy = false } = {}) {
  return (text) => {
    if (legacy) {
      const iv = crypto.randomBytes(16)
      const c = crypto.createCipheriv('aes-128-cbc', crypto.createHash('md5').update(password, 'utf8').digest(), iv)
      return Buffer.concat([iv, c.update(text, 'utf8'), c.final()]).toString('base64')
    }
    const salt = crypto.randomBytes(16)
    const nonce = crypto.randomBytes(mode === 'CCM' ? 11 : 16)
    const key = crypto.pbkdf2Sync(Buffer.from(password, 'latin1'), salt, iterations, 32, 'sha1')
    const data = Buffer.from(text, 'utf8')
    const c = crypto.createCipheriv(`aes-256-${mode.toLowerCase()}`, key, nonce, { authTagLength: 16 })
    c.setAAD(salt, { plaintextLength: data.length })
    const body = Buffer.concat([c.update(data), c.final()])
    return Buffer.concat([salt, nonce, body, c.getAuthTag()]).toString('base64')
  }
}

/** A <Node>. `inherit`: names without the "Inherit" prefix. */
function node(type, name, attrs = {}, inherit = [], children = []) {
  const all = { Name: name, Type: type, Descr: '', Protocol: 'RDP', Hostname: '', Port: '3389', Username: '', Domain: '', Password: '', PuttySession: 'Default Settings', ...attrs }
  for (const what of inherit) all[`Inherit${what}`] = 'True'
  const open = `<Node ${Object.entries(all).map(([k, v]) => `${k}="${xml(v)}"`).join(' ')}`
  return children.length ? `${open}>\r\n${children.join('\r\n')}\r\n</Node>` : `${open} />`
}

/** The test tree. Passwords: fake-lab-pass (folder, inherited twice), fake-own-pass, fake-vnc-pass. */
function sampleNodes(enc) {
  return [
    node('Container', 'Lab', { Protocol: 'RDP', Port: '3390', Username: 'labadmin', Domain: 'EXAMPLE', Password: enc('fake-lab-pass') }, [], [
      node('Connection', 'Lab desktop', { Hostname: '192.0.2.10', Protocol: 'VNC', Port: '1', Username: 'ignored', Descr: 'a note' }, ['Username', 'Password', 'Domain', 'Port', 'Protocol']),
      node('Container', 'Inner', { Protocol: 'SSH2', Port: '22' }, ['Username', 'Password'], [
        node('Connection', 'Deep shell', { Hostname: '192.0.2.11', Protocol: 'HTTP', Port: '80' }, ['Username', 'Password', 'Protocol', 'Port']),
        node('Connection', 'Own shell', { Hostname: 'host.example.com', Protocol: 'SSH2', Port: '2222', Username: 'tester', Password: enc('fake-own-pass') }),
        node('Connection', 'Old shell', { Hostname: '192.0.2.12', Protocol: 'SSH1', Port: '22', PuttySession: 'evil', PreExtApp: 'calc', ExtApp: 'calc', SSHOptions: '-o ProxyCommand=calc' })
      ])
    ]),
    node('Connection', 'Top screen', { Hostname: '192.0.2.20', Protocol: 'VNC', Port: '5901', Username: 'nobody', Password: enc('fake-vnc-pass') }, ['Username', 'Password']),
    node('Connection', 'Switch', { Hostname: '192.0.2.30', Protocol: 'Telnet', Port: '23', Username: 'admin' }),
    node('Connection', 'Web page', { Hostname: 'www.example.com', Protocol: 'HTTP', Port: '80' }),
    node('Connection', 'Secure page', { Hostname: 'www.example.com', Protocol: 'HTTPS', Port: '443' }),
    node('Connection', 'Raw thing', { Hostname: '192.0.2.40', Protocol: 'RAW' }),
    node('Connection', 'Tool', { Hostname: '192.0.2.41', Protocol: 'IntApp' }),
    node('Connection', 'Nameless target', { Protocol: 'SSH2' })
  ]
}

/** A whole connections file around the given nodes. */
function confCons(nodes, { password = 'mR3m', mode = 'GCM', iterations = 1000, legacy = false, fullFile = false, engine = 'AES', namespace = true, custom = false, version } = {}) {
  const enc = encryptor({ password, mode, iterations, legacy })
  const tag = namespace && !legacy ? 'mrng:Connections' : 'Connections'
  const marker = enc(custom || password !== 'mR3m' ? 'ThisIsProtected' : 'ThisIsNotProtected')
  const head = legacy
    ? `Name="Connections" Export="False" Protected="${marker}" ConfVersion="${version ?? '2.5'}"`
    : `Name="Connections" Export="False" EncryptionEngine="${engine}" BlockCipherMode="${mode}" KdfIterations="${iterations}" FullFileEncryption="${fullFile ? 'True' : 'False'}" Protected="${marker}" ConfVersion="${version ?? '2.6'}"`
  const inner = nodes.join('\r\n')
  const ns = tag.startsWith('mrng:') ? ' xmlns:mrng="http://mremoteng.org"' : ''
  return `<?xml version="1.0" encoding="utf-8"?>\r\n<${tag}${ns} ${head}>\r\n${fullFile && !legacy ? enc(inner) : inner}\r\n</${tag}>\r\n`
}

/** The test file with the sample tree. Options as for `confCons`. An old (legacy) fully encrypted file is one value. */
function sampleFile(options = {}) {
  const enc = encryptor(options)
  const text = confCons(sampleNodes(enc), options)
  return options.legacy && options.fullFile ? enc(text) : text
}

module.exports = { encryptor, node, sampleNodes, confCons, sampleFile }
