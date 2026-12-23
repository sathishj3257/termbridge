// The "ui.mrng" section of scripts/smoke.cjs (0.32.0): "Import mRemoteNG connections". Run inside the app, against its throwaway
// profile. Never touched: the real mRemoteNG file or a real dialog (TERMBRIDGE_TEST_MRNG_FILE / _PICK point at made-up files).

const { confCons, encryptor, sampleFile, sampleNodes } = require('./mrng-fixture.cjs')

const q = JSON.stringify
const MASTER = 'not-a-real-master'
const FAKE_PASSWORDS = ['fake-lab-pass', 'fake-own-pass', 'fake-vnc-pass', MASTER, 'mistyped-master']
// Words of the fixture that must not reach the event log or the log files.
const PRIVATE = ['Lab desktop', 'Deep shell', 'Own shell', 'Old shell', 'Top screen', 'Switch', 'Nameless', 'labadmin', 'tester', 'EXAMPLE', '192.0.2.', 'host.example.com', 'confCons', 'missing.xml']

module.exports = async function mrng(t) {
  const { wc, js, waitFor, sleep, fs, path, profile, shotDir } = t
  const mr = { ok: false, failed: [], checks: {} }
  const check = (name, cond, detail) => {
    mr.checks[name] = !!cond
    if (!cond) mr.failed.push(detail === undefined ? name : `${name}: ${q(detail)}`)
  }
  const refresh = async () => {
    wc.send('data:changed')
    await sleep(500)
  }
  const shot = async (name) => {
    if (!shotDir) return
    wc.invalidate()
    await sleep(600)
    fs.mkdirSync(shotDir, { recursive: true })
    fs.writeFileSync(path.join(shotDir, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const hostsBefore = (await js('window.api.listHosts()')).map((h) => h.id)
  const foldersBefore = await js('window.api.listFolders()')
  const collapsedBefore = await js(`localStorage.getItem('termbridge.collapsedFolders')`)
  const hosts = async () => (await js('window.api.listHosts()')).filter((h) => !hostsBefore.includes(h.id))
  const removeImported = async () => {
    for (const h of await hosts()) await js(`window.api.deleteHost(${q(h.id)})`)
    await refresh()
  }
  const open = (id) => js(`document.querySelector('#${id}').open`)
  const text = (id) => js(`document.querySelector('#${id}').textContent`)
  const notice = () => text('notice')
  const clearNotice = () => js(`document.querySelector('#notice').textContent = ''`)
  const start = () => js(`document.querySelector('#mrng-import').click()`)
  const dialog = () => waitFor(() => open('import-dialog'), 10000, 'mrng summary dialog')
  const cancel = async () => {
    await js(`document.querySelector('#import-cancel').click()`)
    await sleep(300)
  }
  const submit = async (opts = {}) => {
    const { folder = true, skip = true, passwords = false } = opts
    await clearNotice()
    await js(`(() => { document.querySelector('#import-folder').checked = ${folder}; document.querySelector('#import-skipdup').checked = ${skip}; document.querySelector('#import-passwords').checked = ${passwords}; document.querySelector('#import-form').requestSubmit() })()`)
    await waitFor(async () => (await notice()).startsWith('Imported'), 15000, 'mrng import notice')
    await sleep(400)
  }
  const promptInfo = async () => {
    await waitFor(() => open('prompt-dialog'), 10000, 'mrng prompt')
    return js(`(() => { const d = document.querySelector('#prompt-dialog'); return { title: d.querySelector('#prompt-title').textContent, message: d.querySelector('#prompt-message').textContent, type: d.querySelector('#prompt-fields input')?.type ?? '', tick: !d.querySelector('#prompt-save-row').hidden, tickLabel: d.querySelector('#prompt-save-label').textContent } })()`)
  }
  const answer = async (password, without = false) => {
    await js(`(() => { document.querySelector('#prompt-fields input').value = ${q(password)}; document.querySelector('#prompt-save').checked = ${without}; document.querySelector('#prompt-form').requestSubmit() })()`)
    await sleep(600)
  }

  const tmp = fs.mkdtempSync(path.join(profile, 'mrng-'))
  const file = (name, content) => {
    const p = path.join(tmp, name)
    fs.writeFileSync(p, content)
    return p
  }
  // Everything the page gets back from the import calls, to be searched for passwords.
  const seen = []
  try {
    const main = file('confCons.xml', sampleFile())
    process.env.TERMBRIDGE_TEST_MRNG_FILE = main
    process.env.TERMBRIDGE_TEST_MRNG_PICK = ''
    await js(`window.api.saveHost({ protocol: 'telnet', name: 'Switch', host: '192.0.2.30', port: 23, username: 'admin', authType: 'password', x11: false })`)
    hostsBefore.push(...(await js('window.api.listHosts()')).map((h) => h.id))
    const base = (await js('window.api.listHosts()')).length
    await refresh()
    check('the button is under the host list', await js(`document.querySelector('#mrng-import')?.textContent.trim() === 'Import mRemoteNG connections' && !!document.querySelector('#moba-import')`))

    // 1. The found file: choice, summary, cancel.
    await start()
    const choice = await promptInfo()
    const options = await js(`[...document.querySelector('#prompt-fields select').options].map(o => o.textContent)`)
    check('choice: found file or choose a file', choice.title === 'Import mRemoteNG connections' && options[0].startsWith('Found mRemoteNG') && options[1] === 'Choose a file…', options)
    await js(`document.querySelector('#prompt-form').requestSubmit()`)
    await dialog()
    check('summary: title and counts by protocol', (await text('import-title')) === 'Import mRemoteNG connections' && (await text('import-summary')) === 'To import: 3 SSH, 1 RDP, 1 VNC, 1 Telnet.', await text('import-summary'))
    const skipped = await text('import-skipped')
    check('summary: skipped by type', skipped.startsWith('5 skipped') && ['1 HTTP,', '1 HTTPS', '1 RAW', '1 IntApp', '1 No host name'].every((s) => skipped.includes(s)), skipped)
    check('summary: one is already here', (await text('import-dups')) === '1 of them are already here.')
    check('summary: folder and duplicate options ticked', await js(`document.querySelector('#import-folder').checked && document.querySelector('#import-skipdup').checked`))
    check('summary: password box shown, OFF, with a count', await js(`!document.querySelector('#import-passwords-row').hidden && !document.querySelector('#import-passwords').checked`) && (await text('import-passwords-label')) === 'Also import saved passwords (4)', await text('import-passwords-label'))
    await shot('mrng-import-summary')
    await cancel()
    check('cancel: nothing imported', !(await open('import-dialog')) && (await js('window.api.listHosts()')).length === base)

    // 2. Import without passwords (the default).
    await start()
    await promptInfo()
    await js(`document.querySelector('#prompt-form').requestSubmit()`)
    await dialog()
    await submit()
    let imp = await hosts()
    const by = (n) => imp.find((h) => h.name === n)
    check('import: 5 new, the duplicate left out', imp.length === 5 && !by('Switch'), imp.map((h) => h.name))
    check('import: notice', (await notice()) === 'Imported 5 connections from mRemoteNG (6 skipped).', await notice())
    check('import: nested folders under mRemoteNG', by('Lab desktop')?.folder === 'mRemoteNG/Lab' && by('Deep shell')?.folder === 'mRemoteNG/Lab/Inner' && by('Top screen')?.folder === 'mRemoteNG', imp.map((h) => `${h.name}:${h.folder}`))
    check('import: inherited protocol, port, user and domain', by('Lab desktop')?.protocol === 'rdp' && by('Lab desktop')?.port === 3390 && by('Lab desktop')?.username === 'labadmin' && by('Lab desktop')?.domain === 'EXAMPLE' && by('Deep shell')?.protocol === 'ssh' && by('Deep shell')?.port === 22 && by('Deep shell')?.username === 'labadmin')
    check('import: no passwords while the box is off', imp.every((h) => !h.hasPassword && !h.hasPassphrase))
    check('import: the folder is shown, open', await js(`!!document.querySelector('#hosts li.folder.open > .folder-row[data-path="mRemoteNG"]') && !!document.querySelector('#hosts .folder-row[data-path="mRemoteNG/Lab/Inner"]')`))
    await shot('mrng-import-list')
    await removeImported()

    // 3. With passwords, without the top folder, duplicates not skipped.
    await start()
    await promptInfo()
    await js(`document.querySelector('#prompt-form').requestSubmit()`)
    await dialog()
    await submit({ folder: false, skip: false, passwords: true })
    imp = await hosts()
    check('with passwords: 6 added, 4 with a password', imp.length === 6 && imp.filter((h) => h.hasPassword).map((h) => h.name).sort().join() === 'Deep shell,Lab desktop,Own shell,Top screen', imp.map((h) => `${h.name}:${h.hasPassword}`))
    check('with passwords: notice with the count', (await notice()) === 'Imported 6 connections from mRemoteNG (5 skipped). 4 passwords saved.', await notice())
    check('with passwords: folders of the file itself', by('Deep shell')?.folder === 'Lab/Inner' && !by('Switch')?.folder)
    const vault = fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')
    check('with passwords: saved encrypted, never in clear', FAKE_PASSWORDS.every((p) => !vault.includes(p)))
    // The saved values really are the passwords (decrypted here, in the main process, the way a connection would).
    const { safeStorage } = require('electron')
    const stored = JSON.parse(vault).hosts
    const right = []
    for (const [name, want] of [['Lab desktop', 'fake-lab-pass'], ['Deep shell', 'fake-lab-pass'], ['Own shell', 'fake-own-pass'], ['Top screen', 'fake-vnc-pass']]) {
      const enc = stored.find((h) => h.name === name)?.passwordEnc
      right.push(!!enc && (await safeStorage.decryptStringAsync(Buffer.from(enc, 'base64'))).result === want)
    }
    check('with passwords: each host got its own (inherited ones too)', right.every(Boolean), right)
    check('with passwords: nothing about them in what the page lists', FAKE_PASSWORDS.every((p) => !JSON.stringify(imp).includes(p)))
    await removeImported()

    // 4. What the page receives from the calls themselves.
    const scan = await js(`window.api.mrngScan('found')`)
    seen.push(scan)
    const done = await js(`window.api.mrngImport(${q(scan.token)}, { inFolder: true, skipDuplicates: true, passwords: true })`)
    seen.push(done)
    check('api: counts only, a token, and the import answers once', scan.ok && scan.passwords === 4 && !!scan.token && done.ok && !(await js(`window.api.mrngImport(${q(scan.token)}, {})`)).ok)
    await removeImported()

    // 5. A file with its own master password: wrong, then right.
    process.env.TERMBRIDGE_TEST_MRNG_FILE = ''
    process.env.TERMBRIDGE_TEST_MRNG_PICK = file('custom.xml', sampleFile({ password: MASTER }))
    await start()
    const first = await promptInfo()
    check('master password: asked in a password box, may be skipped', first.title === 'mRemoteNG master password' && first.type === 'password' && first.tick && first.tickLabel === 'Import without the saved passwords', first)
    await shot('mrng-password-prompt')
    await answer('mistyped-master')
    const again = await promptInfo()
    check('master password: a wrong one is asked again', again.message === 'That password did not open the file.' && !(await open('import-dialog')), again)
    check('master password: the box starts empty', (await js(`document.querySelector('#prompt-fields input').value`)) === '')
    await answer(MASTER)
    await dialog()
    check('master password: the right one gives the summary', (await text('import-passwords-label')) === 'Also import saved passwords (4)')
    check('master password: not left in the page', !(await js(`document.documentElement.outerHTML.includes(${q(MASTER)}) || [...document.querySelectorAll('input')].some(i => i.value === ${q(MASTER)})`)))
    await submit({ passwords: true })
    check('master password: passwords imported', (await hosts()).filter((h) => h.hasPassword).length === 4, await notice())
    await removeImported()

    // ... without the passwords ...
    await start()
    await promptInfo()
    await answer('', true)
    await dialog()
    check('without passwords: no box, and the reason is said', (await js(`document.querySelector('#import-passwords-row').hidden`)) && (await text('import-note')).includes('left out'), await text('import-note'))
    await submit({ passwords: true })
    check('without passwords: imported with none', (await hosts()).length === 5 && (await hosts()).every((h) => !h.hasPassword))
    await removeImported()

    // ... or cancelled at the prompt.
    await start()
    await promptInfo()
    await js(`document.querySelector('#prompt-cancel').click()`)
    await sleep(400)
    check('master password: cancel imports nothing', !(await open('import-dialog')) && (await hosts()).length === 0)

    // 6. Fully encrypted with its own password: no way past without it.
    process.env.TERMBRIDGE_TEST_MRNG_PICK = file('full.xml', sampleFile({ password: MASTER, fullFile: true }))
    await start()
    const full = await promptInfo()
    check('fully encrypted: asked, and it cannot be skipped', full.title === 'mRemoteNG master password' && !full.tick, full)
    await answer(MASTER)
    await dialog()
    check('fully encrypted: opens with the password', (await text('import-summary')).includes('3 SSH'))
    await cancel()

    // 7. Cipher TermBridge does not read; broken and hostile files.
    process.env.TERMBRIDGE_TEST_MRNG_PICK = file('serpent.xml', confCons(sampleNodes(encryptor()), {}).replace('EncryptionEngine="AES"', 'EncryptionEngine="Serpent"'))
    await start()
    await dialog()
    check('unsupported cipher: no password box, said plainly', (await js(`document.querySelector('#import-passwords-row').hidden`)) && (await text('import-note')).includes('cannot read'), await text('import-note'))
    await cancel()
    for (const [name, content, say] of [
      ['dtd.xml', '<!DOCTYPE x [<!ENTITY a "Lab desktop">]><Connections Name="&a;"/>', 'document type definition'],
      ['bad.xml', '<Connections><Node Name="Lab desktop" Hostname="192.0.2.10"', 'not an mRemoteNG connections file'],
      [null, '', 'could not be read']
    ]) {
      process.env.TERMBRIDGE_TEST_MRNG_PICK = name ? file(name, content) : path.join(tmp, 'missing.xml')
      await clearNotice()
      await start()
      await waitFor(async () => (await notice()).includes(say), 5000, `notice ${say}`)
      check(`refused (${say}): a notice with nothing of the file, no dialog`, !(await open('import-dialog')) && !/Lab desktop|192\.0|missing/.test(await notice()), await notice())
    }
    process.env.TERMBRIDGE_TEST_MRNG_PICK = ''
    await clearNotice()
    await start()
    await sleep(500)
    check('no file chosen: nothing happens', !(await open('import-dialog')) && (await notice()) === '')

    // 8. What was logged and what reached the page.
    const events = (await js(`window.api.eventLog()`)).filter((e) => e.source === 'mrng').map((e) => e.message)
    const logDir = path.join(profile, 'logs')
    const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir).map((n) => fs.readFileSync(path.join(logDir, n), 'utf8')).join('\n') : ''
    const allEvents = JSON.stringify(await js(`window.api.eventLog()`))
    check('event log: counts and categories', events.some((m) => m === 'mRemoteNG file read: 3 SSH, 1 RDP, 1 VNC, 1 Telnet, 5 skipped') && events.some((m) => m === 'mRemoteNG import: 6 added, 5 skipped, 4 passwords saved') && events.includes('mRemoteNG password was refused') && events.includes('mRemoteNG file could not be read (dtd)'), events)
    const logged = events.join('\n') + logs.split('\n').filter((l) => / mrng: /.test(l)).join('\n')
    check('event log: no names, hosts, users, domains or paths', PRIVATE.concat(tmp).every((s) => !logged.includes(s)), events)
    check('no password anywhere in the logs, the answers or the page', FAKE_PASSWORDS.every((p) => !allEvents.includes(p) && !logs.includes(p) && !JSON.stringify(seen).includes(p)) && !(await js(`${q(FAKE_PASSWORDS)}.some(p => document.documentElement.outerHTML.includes(p))`)))
  } catch (err) {
    mr.error = err.stack
  }
  try {
    process.env.TERMBRIDGE_TEST_MRNG_FILE = ''
    process.env.TERMBRIDGE_TEST_MRNG_PICK = ''
    for (const id of ['import-cancel', 'prompt-cancel']) await js(`document.querySelector('#${id}').closest('dialog').open && document.querySelector('#${id}').click()`)
    for (const h of await js('window.api.listHosts()')) if (!hostsBefore.includes(h.id) || (h.name === 'Switch' && h.host === '192.0.2.30')) await js(`window.api.deleteHost(${q(h.id)})`)
    await js(`window.api.setFolders(${q(foldersBefore)})`)
    await js(collapsedBefore === null ? `localStorage.removeItem('termbridge.collapsedFolders')` : `localStorage.setItem('termbridge.collapsedFolders', ${q(collapsedBefore)})`)
    await refresh()
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch (err) {
    mr.cleanupError = err.message
  }
  mr.ok = mr.failed.length === 0 && !mr.error && !mr.cleanupError
  return mr
}
