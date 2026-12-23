// The "ui.links" section of scripts/smoke.cjs (0.30.0): clickable links and file paths in terminals.
// Run by smoke.cjs inside its app, against its throwaway profile. Never touched: the real profile, a real browser, editor, Explorer, dialog or notification:
//   - openExternal is replaced by a recorder, edit-locally runs under TERMBRIDGE_TEST_EDITOR=record (launches recorded in globalThis.__termbridgeEditLaunches),
//   - TERMBRIDGE_TEST_HELPER_OPEN=record records local opens in globalThis.__termbridgeLinks.
// Its own fake SSH server (random port) prints Codex-like output: OSC 8 links (file://, http, ftp) and plain paths; SFTP is a real sftp-server rooted in a throwaway folder.
// The mouse is the real one (webContents.sendInputEvent).
const net = require('node:net')
const { spawn } = require('node:child_process')

const q = JSON.stringify
const GREETING = 'fake-links-greeting'
const SFTP_SERVER = 'C:\\Program Files\\Git\\usr\\lib\\ssh\\sftp-server.exe'
const enc = (p) =>
  [...Buffer.from(p, 'utf8')].map((b) => (/[A-Za-z0-9/._~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : '%' + b.toString(16).toUpperCase().padStart(2, '0'))).join('')
const OSC8 = (uri, text) => `\x1b]8;;${uri}\x1b\\${text}\x1b]8;;\x1b\\`

module.exports = async function links(t) {
  const { wc, win, js, waitFor, sleep, fs, path, os, profile, shotDir } = t
  const { Server, utils } = require('ssh2')
  const electron = require('electron')
  const { dialog } = electron
  const f = { ok: false, failed: [] }
  const ck = (name, cond, detail) => {
    f[name] = !!cond
    if (!cond) f.failed.push(detail === undefined ? name : `${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }

  // ------------------------------------------------------------------ the fake server
  let hostKey
  do hostKey = utils.generateKeyPairSync('ed25519')
  while (utils.parseKey(hostKey.private) instanceof Error)
  const remote = path.join(profile, 'links-remote')
  for (const d of ['src/lib', 'docs', 'dir with space']) fs.mkdirSync(path.join(remote, d), { recursive: true })
  fs.writeFileSync(path.join(remote, 'src', 'app.ts'), 'app\n')
  fs.writeFileSync(path.join(remote, 'src', 'lib', 'util.ts'), 'util\n')
  fs.writeFileSync(path.join(remote, 'docs', 'readme.md'), 'readme\n')
  fs.writeFileSync(path.join(remote, 'dir with space', 'a b.txt'), 'spaced\n')
  fs.writeFileSync(path.join(remote, 'gone.txt'), 'gone\n')
  fs.writeFileSync(path.join(remote, 'tool.exe'), 'not a program\n')
  fs.writeFileSync(path.join(remote, 'notes.txt'), 'notes\n')

  const fake = { conns: [] }
  const sockets = new Set()
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', () => {})
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'secret' ? ctx.accept() : ctx.reject(['password'])))
    client.on('ready', () => {
      client.on('session', (acceptSession) => {
        const session = acceptSession()
        session.on('pty', (accept) => accept && accept())
        session.on('window-change', (accept) => accept && accept())
        session.on('subsystem', (accept, reject, info) => {
          if (info.name !== 'sftp' || !fs.existsSync(SFTP_SERVER)) return reject()
          const channel = accept()
          const proc = spawn(SFTP_SERVER, [], { cwd: remote, stdio: ['pipe', 'pipe', 'ignore'] })
          channel.pipe(proc.stdin)
          proc.stdout.pipe(channel)
          channel.on('close', () => proc.kill())
          proc.on('exit', () => channel.end())
        })
        session.on('exec', (accept, reject) => reject())
        session.on('shell', (accept) => {
          const stream = accept()
          const conn = { stream, rx: '' }
          fake.conns.push(conn)
          stream.write(`${GREETING}\r\nsim$ `)
          stream.on('data', (d) => {
            conn.rx += d.toString('utf8')
            // Echo, so a typed `cd` shows up; Enter ends the line.
            stream.write(d.toString('utf8').replace(/\r/g, '\r\nsim$ '))
          })
        })
      })
    })
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const PORT = server.address().port

  // ------------------------------------------------------------------ helpers
  const events = () => js(`window.api.eventLog()`)
  const shot = async (name) => {
    if (!shotDir) return
    fs.mkdirSync(shotDir, { recursive: true })
    await sleep(300)
    fs.writeFileSync(path.join(shotDir, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const tabIds = () => js(`[...document.querySelectorAll('#tabs .tab')].map(t => t.dataset.sessionId)`)
  const connectedTab = (id) => js(`!!document.querySelector('.tab[data-session-id=${q(id)}] .dot.connected')`)
  const rows = (id) => js(`(document.querySelector('.term[data-session-id=${q(id)}] .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
  const rowOf = (name) => `[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${q(name)})`
  const refreshHosts = async () => {
    wc.send('data:changed')
    await sleep(600)
  }
  const panel = (id) =>
    js(`(() => {
      const p = document.querySelector('.term[data-session-id=${q(id)}] .files')
      return { open: !p.hidden, path: p.querySelector('.files-bar input').value, names: [...p.querySelectorAll('.files-list li .name')].map(n => n.textContent), picked: [...p.querySelectorAll('.files-list li.picked')].map(li => li.dataset.path), status: p.querySelector('.files-status').textContent }
    })()`)
  const openPanel = async (id) => {
    await js(`document.querySelector('.tab[data-session-id=${q(id)}]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(250)
    if (!(await panel(id)).open) await js(`document.querySelector('#toggle-files').click()`)
    await waitFor(async () => (await panel(id)).names.length > 0, 15000, 'the file panel listing')
  }
  const closePanel = async (id) => {
    if ((await panel(id)).open) await js(`document.querySelector('#toggle-files').click()`)
    await sleep(200)
  }
  const setSetting = (name, value) =>
    js(`(() => { const f = document.querySelector('#settings-form'); const el = f.elements.namedItem(${q(name)}); if (el.type === 'checkbox') el.checked = ${q(value)}; else el.value = ${q(value)}; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const setEditor = async (exe) => {
    await js(`document.querySelector('#open-settings').click()`)
    await sleep(300)
    await setSetting('editorPath', exe)
    await js(`document.querySelector('#settings-dialog').close()`)
    await sleep(250)
  }
  // The pixel position of the character `skip` places after "<label> " in the screen row that holds the label.
  const posOf = (id, label, skip) =>
    js(`(() => {
      const rows = [...document.querySelectorAll('.term[data-session-id=${q(id)}] .xterm-rows > div')]
      const norm = (r) => r.textContent.replace(/\\u00a0/g, ' ')
      const row = rows.find((r) => norm(r).includes(${q(label)}))
      if (!row) return null
      const idx = norm(row).indexOf(${q(label)}) + ${q(label)}.length + 1 + ${skip}
      const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      let acc = 0
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const len = n.textContent.length
        if (idx < acc + len) {
          const r = document.createRange(); r.setStart(n, idx - acc); r.setEnd(n, idx - acc + 1)
          const b = r.getBoundingClientRect()
          return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }
        }
        acc += len
      }
      return null
    })()`)
  const tip = () => js(`(() => { const t = document.querySelector('.link-tip'); return t && !t.hidden ? t.textContent : null })()`)
  const hover = async (pos, ctrl = false) => {
    const modifiers = ctrl ? ['control'] : []
    win.focus()
    wc.focus()
    wc.sendInputEvent({ type: 'mouseMove', x: pos.x - 25, y: pos.y + 40, modifiers })
    await sleep(80)
    wc.sendInputEvent({ type: 'mouseMove', x: pos.x - 6, y: pos.y, modifiers })
    await sleep(80)
    wc.sendInputEvent({ type: 'mouseMove', x: pos.x, y: pos.y, modifiers })
    await sleep(120)
    wc.sendInputEvent({ type: 'mouseMove', x: pos.x + 1, y: pos.y, modifiers })
  }
  const away = async () => {
    wc.sendInputEvent({ type: 'mouseMove', x: 400, y: 700 })
    await sleep(250)
  }
  const click = (pos, ctrl) => {
    const modifiers = ctrl ? ['control'] : []
    wc.sendInputEvent({ type: 'mouseDown', x: pos.x, y: pos.y, button: 'left', clickCount: 1, modifiers })
    wc.sendInputEvent({ type: 'mouseUp', x: pos.x, y: pos.y, button: 'left', clickCount: 1, modifiers })
  }
  const menuLabels = () => js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label')?.textContent)`)
  const rightClick = async (pos) => {
    await js(`(() => { const el = document.elementFromPoint(${pos.x}, ${pos.y}); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: ${pos.x}, clientY: ${pos.y} })) })()`)
    await sleep(250)
  }
  const pickItem = (label) => js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === ${q(label)})?.click()`)
  const closeMenu = async () => {
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await sleep(150)
  }
  const edits = () => globalThis.__termbridgeEditLaunches ?? []
  const notice = () => js(`document.querySelector('#toast').textContent`)

  const opened = []
  const prevOpenExternal = electron.shell.openExternal
  electron.shell.openExternal = async (u) => void opened.push(u)
  const boxes = []
  const prevBox = dialog.showMessageBox
  const prevEnv = process.env.TERMBRIDGE_TEST_HELPER_OPEN
  process.env.TERMBRIDGE_TEST_HELPER_OPEN = 'record'
  let tabId
  const stamp = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  const started = stamp(new Date())

  try {
    const r = await js(`window.api.saveHost(${q({ name: 'links box', authType: 'password', x11: false, username: 'tester', password: 'secret', host: '127.0.0.1', port: PORT, reportFolder: false })})`)
    if (!r.ok) throw new Error(`saving the host: ${r.message}`)
    await refreshHosts()
    await js(`document.querySelector('#restore-no, #restore-dismiss')?.click()`).catch(() => {})
    await setEditor('C:\\Program Files\\Microsoft VS Code\\Code.exe')

    const before = await tabIds()
    await js(`(${rowOf('links box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await tabIds()).length === before.length + 1, 8000, 'the tab')
    tabId = (await tabIds()).find((x) => !before.includes(x))
    await waitFor(() => connectedTab(tabId), 20000, 'connected')
    await waitFor(() => fake.conns.length === 1, 10000, 'the shell')
    await waitFor(async () => (await rows(tabId)).includes(GREETING), 10000, 'the greeting')
    const conn = fake.conns[0]
    await openPanel(tabId)
    // From here on any message box is counted (the unknown-host-key question came before).
    dialog.showMessageBox = async (...a) => (boxes.push(a.at(-1)), prevBox(...a))
    const H = (await panel(tabId)).path
    ck('homeKnown', H.startsWith('/'), H)
    const send = (s) => conn.stream.write(s.replace(/\n/g, '\r\n'))
    // The shell reports its folder (OSC 7) as the user's own .bashrc would.
    const report = (dir) => send(`\x1b]7;file://fakebox${enc(dir)}\x1b\\`)
    report(H)

    // Codex-like output. Every line starts with a label so the test finds it on screen.
    send(
      [
        `[A] Interacted with ${OSC8('file://' + enc(H + '/src'), H + '/src')}`,
        `[B] ${OSC8('file://fakebox' + enc(H + '/docs/readme.md') + '#L12', 'the readme')} and ${OSC8('https://example.com/docs?x=1', 'the docs')}`,
        `[C] ${OSC8('ftp://files.example.net/y', 'ftp link')} ${OSC8('javascript:alert(1)', 'script link')}`,
        `[D] \`${H}/src/app.ts:42:7\``,
        `[E] \`${H}/nope/missing.txt\``,
        `[F] https://example.org/plain/url`,
        `[G] "${H}/dir with space/a b.txt"`,
        `[H] ${H}/gone.txt`,
        `[I] ${H}/tool.exe`,
        `[J] ${H}/src/lib/util.ts`,
        `[X] ${H}/notes.txt:3`,
        ''
      ].join('\n')
    )
    await waitFor(async () => (await rows(tabId)).includes('[X]'), 8000, 'the first output')
    await sleep(300)
    await shot('links-output')

    // ---- 1. A path that exists is a link; one that does not is not. The hint says what a click does.
    f.pD = await posOf(tabId, '[D]', 6)
    ck('foundD', !!f.pD)
    await hover(f.pD)
    await waitFor(async () => (await tip()) !== null, 5000, 'the hint over an existing file').catch(() => {})
    f.tipFile = await tip()
    ck('tipFile', f.tipFile === 'Ctrl+click to edit the file', f.tipFile)
    await shot('links-hover-path')
    await away()
    ck('tipGoes', (await tip()) === null)
    const pE = await posOf(tabId, '[E]', 6)
    await hover(pE)
    await sleep(900)
    ck('missingNotLinked', (await tip()) === null, await tip())
    await away()

    // ---- 2. Plain click does nothing; a drag still selects; the hint and links do not change that.
    const edits0 = edits().length
    const panelBefore = await panel(tabId)
    click(f.pD, false)
    await sleep(500)
    ck('plainClickNothing', edits().length === edits0 && opened.length === 0 && (await panel(tabId)).path === panelBefore.path)
    const pStart = await posOf(tabId, '[G]', 1)
    const pEnd = await posOf(tabId, '[F]', 12)
    wc.sendInputEvent({ type: 'mouseMove', x: pStart.x, y: pStart.y })
    wc.sendInputEvent({ type: 'mouseDown', x: pStart.x, y: pStart.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= 6; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(pStart.x + ((pEnd.x - pStart.x) * i) / 6), y: Math.round(pStart.y + ((pEnd.y - pStart.y) * i) / 6), button: 'left', modifiers: ['leftButtonDown'] })
      await sleep(40)
    }
    wc.sendInputEvent({ type: 'mouseUp', x: pEnd.x, y: pEnd.y, button: 'left', clickCount: 1 })
    await sleep(300)
    f.selectionDivs = await js(`document.querySelectorAll('.term[data-session-id=${q(tabId)}] .xterm-selection div').length`)
    ck('dragStillSelects', f.selectionDivs > 0, f.selectionDivs)
    await js(`document.querySelector('.term[data-session-id=${q(tabId)}] .xterm-helper-textarea').focus()`)
    await away()
    ck('dragOpenedNothing', edits().length === edits0 && opened.length === 0)

    // ---- 3. Ctrl+click on a file with :line:col goes to Edit locally, with the line for a known editor.
    await hover(f.pD, true)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint').catch(() => {})
    click(f.pD, true)
    await waitFor(() => edits().length === edits0 + 1, 15000, 'Edit locally from a path link')
    const e1 = edits().at(-1)
    f.edit1 = e1
    ck('editRemote', e1.remote.endsWith('/src/app.ts') && e1.line === 42, e1)
    ck('editArgsVsCode', e1.args.length === 2 && e1.args[0] === '-g' && /app\.ts:42:7$/.test(e1.args[1]), e1.args)
    await away()
    // Another editor: only the file. No editor: the file too (a text file is opened with the default program, as Edit locally always did).
    await setEditor('C:\\Windows\\notepad.exe')
    const pJ = await posOf(tabId, '[J]', 6)
    await hover(pJ, true)
    click(pJ, true)
    await waitFor(() => edits().length === edits0 + 2, 15000, 'a second edit')
    ck('editArgsNotepad', edits().at(-1).args.length === 1 && /util\.ts$/.test(edits().at(-1).args[0]) && edits().at(-1).line === null, edits().at(-1))
    await away()
    await setEditor('C:\\Program Files\\Notepad++\\notepad++.exe')
    const pX = await posOf(tabId, '[X]', 6)
    await hover(pX, true)
    click(pX, true)
    await waitFor(() => edits().length === edits0 + 3, 15000, 'a third edit')
    ck('editArgsNotepadPlusPlus', JSON.stringify(edits().at(-1).args.slice(0, 1)) === '["-n3"]', edits().at(-1).args)
    await away()
    await setEditor('')

    // ---- 4. A program is never opened by a click: with no editor a .exe is refused; no edit starts.
    const pI = await posOf(tabId, '[I]', 6)
    await hover(pI, true)
    click(pI, true)
    await sleep(2500)
    ck('exeRefused', edits().length === edits0 + 3, edits().slice(edits0))
    ck('exeSaidSo', /not opened without an editor/.test(await notice()), await notice())
    await away()
    // With an editor set, the editor is given the file (it opens it as text).
    await setEditor('C:\\Program Files\\Microsoft VS Code\\Code.exe')

    // ---- 5. A file that vanished after it was underlined: the edit fails, said in words, logged without the name.
    const pH = await posOf(tabId, '[H]', 6)
    await hover(pH, true)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint on the file to be removed')
    fs.rmSync(path.join(remote, 'gone.txt'))
    const edits1 = edits().length
    click(pH, true)
    await sleep(2500)
    ck('vanishedNoEdit', edits().length === edits1)
    await away()

    // ---- 6. Paths with spaces in quotes work, and a wrapped path is one link.
    const pG = await posOf(tabId, '[G]', 3)
    await hover(pG)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint on the quoted path with spaces')
    ck('spacedPathLinked', (await tip()) === 'Ctrl+click to edit the file')
    await away()

    // ---- 7. Ctrl+click on a folder (an OSC 8 file:// link): the file panel goes there. Hint says folder.
    const pA = await posOf(tabId, '[A]', 'Interacted with '.length + 4)
    await hover(pA)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint on the OSC 8 folder link')
    f.tipDir = await tip()
    ck('tipFolder', f.tipDir === 'Ctrl+click to open the folder', f.tipDir)
    click(pA, true)
    await waitFor(async () => (await panel(tabId)).path === H + '/src', 8000, 'the panel at the folder')
    ck('folderMovesPanel', (await panel(tabId)).names.includes('lib/'), await panel(tabId))
    await shot('links-folder-panel')
    await away()
    // A closed panel is opened for it.
    await closePanel(tabId)
    await hover(pA)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint again')
    click(pA, true)
    await waitFor(async () => (await panel(tabId)).open, 8000, 'the panel opening')
    ck('closedPanelOpens', (await panel(tabId)).path === H + '/src', await panel(tabId))
    await away()

    // ---- 8. OSC 8 file link with #L12: edit with the line. The http link: openExternal, once. ftp and javascript: nothing.
    const edits2 = edits().length
    const pB1 = await posOf(tabId, '[B]', 2)
    await hover(pB1, true)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint on the readme link')
    click(pB1, true)
    await waitFor(() => edits().length === edits2 + 1, 15000, 'edit from the OSC 8 file link')
    ck('osc8FileLine', edits().at(-1).remote.endsWith('/docs/readme.md') && edits().at(-1).line === 12 && edits().at(-1).args[0] === '-g', edits().at(-1))
    await away()
    const pB2 = await posOf(tabId, '[B]', 'the readme and '.length + 3)
    await hover(pB2, true)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint on the web link')
    ck('tipUrl', (await tip()) === 'Ctrl+click to open', await tip())
    click(pB2, false)
    await sleep(400)
    ck('plainClickOnUrlNothing', opened.length === 0)
    click(pB2, true)
    await waitFor(() => opened.length === 1, 5000, 'the browser launch')
    ck('urlOpened', opened[0] === 'https://example.com/docs?x=1', opened)
    await away()
    const pC1 = await posOf(tabId, '[C]', 2)
    const pC2 = await posOf(tabId, '[C]', 'ftp link '.length + 2)
    for (const p of [pC1, pC2]) {
      await hover(p, true)
      await sleep(400)
      click(p, true)
      await sleep(400)
      await away()
    }
    ck('otherSchemesIgnored', opened.length === 1 && edits().length === edits2 + 1, { opened, edits: edits().length - edits2 })
    // A plain web address in the text (the web-links addon) also opens.
    const pF = await posOf(tabId, '[F]', 12)
    await hover(pF, true)
    await sleep(300)
    f.tipPlainUrl = await tip()
    click(pF, true)
    await waitFor(() => opened.length === 2, 5000, 'the plain URL launch')
    ck('plainUrlOpened', opened[1] === 'https://example.org/plain/url' && f.tipPlainUrl === 'Ctrl+click to open', { opened, tip: f.tipPlainUrl })
    await away()

    // ---- 8b. Each Ctrl+click opens the browser exactly once, whatever kind of link it is (a plain URL, an OSC 8 link whose text is the URL,
    // one with other text, a URL wrapped over two rows, a URL in backticks) and from the right-click menu. Counted after a pause, so a late second launch is seen.
    const URL_SAME = 'https://example.com/same/text?a=1'
    const URL_BTICK = 'https://example.org/in/ticks'
    const URL_WRAP = 'https://example.net/wrapped/' + 'x'.repeat(170) + '/end'
    const URL_OTHER = 'https://example.com/other/text'
    send([`[R] ${OSC8(URL_SAME, URL_SAME)}`, `[S] ${OSC8(URL_OTHER, 'the other text')}`, `[T] \`${URL_BTICK}\``, `[U] ${URL_WRAP}`, `[V] see ${URL_BTICK}, and more`, ''].join('\n'))
    await waitFor(async () => (await rows(tabId)).includes('[V]'), 8000, 'the link-count lines')
    await sleep(300)
    const once = async (name, pos, expect) => {
      const n0 = opened.length
      await hover(pos, true)
      await sleep(400)
      click(pos, true)
      await sleep(900)
      const got = opened.slice(n0)
      ck(name, got.length === 1 && got[0] === expect, got)
      await away()
    }
    await once('onceOscSameText', await posOf(tabId, '[R]', 12), URL_SAME)
    await once('onceOscOtherText', await posOf(tabId, '[S]', 5), URL_OTHER)
    await once('onceBackticks', await posOf(tabId, '[T]', 12), URL_BTICK)
    await once('onceInSentence', await posOf(tabId, '[V]', 'see https://'.length + 4), URL_BTICK)
    const pU = await posOf(tabId, '[U]', 12)
    await once('onceWrappedFirstRow', pU, URL_WRAP)
    const rowH = await js(`(() => { const r = [...document.querySelectorAll('.term[data-session-id=${q(tabId)}] .xterm-rows > div')]; return r[1].getBoundingClientRect().top - r[0].getBoundingClientRect().top })()`)
    await once('onceWrappedSecondRow', { x: pU.x, y: Math.round(pU.y + rowH) }, URL_WRAP)
    // A full-screen program that asked for mouse reports (Codex and other TUIs): the link still opens once.
    send(`\x1b[?1000h\x1b[?1006h\n[W] ${OSC8(URL_SAME, URL_SAME)} and ${URL_BTICK}\n`)
    await waitFor(async () => (await rows(tabId)).includes('[W]'), 8000, 'the mouse-reporting line')
    await sleep(300)
    await once('onceMouseReportingOsc', await posOf(tabId, '[W]', 10), URL_SAME)
    await once('onceMouseReportingPlain', await posOf(tabId, '[W]', URL_SAME.length + 8), URL_BTICK)
    send(`\x1b[?1000l\x1b[?1006l`)
    // The same web address twice within a moment (a doubled click, a program asking twice) opens once; a later click opens again.
    {
      const pos = await posOf(tabId, '[R]', 12)
      const n0 = opened.length
      await hover(pos, true)
      await sleep(400)
      click(pos, true)
      click(pos, true)
      await sleep(900)
      ck('quickRepeatOnce', opened.length === n0 + 1, opened.slice(n0))
      await sleep(900)
      click(pos, true)
      await sleep(900)
      ck('laterClickOpensAgain', opened.length === n0 + 2, opened.slice(n0))
      await away()
    }
    // A full-screen program that handles the click itself and asks for the browser through the remote open-url relay: the click and the relay
    // (which can arrive seconds later over SSH) name the same link, in either order: once. Another link from the relay still opens.
    {
      const relay = (u) => wc.send('ssh:open-url', tabId, u)
      const URL_R1 = 'https://example.com/relay/one'
      const URL_R2 = 'https://example.com/relay/two'
      const URL_R3 = 'https://example.com/relay/three'
      send(`[Y] ${OSC8(URL_R1, URL_R1)} ${URL_R2}\n`)
      await waitFor(async () => (await rows(tabId)).includes('[Y]'), 8000, 'the relay lines')
      await sleep(300)
      // click, then the relay 2 s later
      let n0 = opened.length
      const pY1 = await posOf(tabId, '[Y]', 8)
      await hover(pY1, true)
      await sleep(400)
      click(pY1, true)
      await sleep(2000)
      relay(URL_R1)
      await sleep(1000)
      ck('clickThenRelayOnce', opened.length === n0 + 1 && opened.at(-1) === URL_R1, opened.slice(n0))
      await away()
      // the relay first, the click 2 s later
      n0 = opened.length
      relay(URL_R2)
      await sleep(2000)
      const pY2 = await posOf(tabId, '[Y]', URL_R1.length + 12)
      await hover(pY2, true)
      await sleep(400)
      click(pY2, true)
      await sleep(900)
      ck('relayThenClickOnce', opened.length === n0 + 1 && opened.at(-1) === URL_R2, opened.slice(n0))
      await away()
      // a different link from the relay opens
      n0 = opened.length
      relay(URL_R3)
      await sleep(700)
      ck('relayOtherLinkOpens', opened.length === n0 + 1 && opened.at(-1) === URL_R3, opened.slice(n0))
      await sleep(5200)
    }
    // "Open link" in the right-click menu.
    for (const [name, label, skip, expect] of [['onceMenuPlain', '[V]', 'see https://'.length + 4, URL_BTICK], ['onceMenuOsc', '[R]', 12, URL_SAME]]) {
      const pos = await posOf(tabId, label, skip)
      const n0 = opened.length
      await hover(pos)
      await sleep(400)
      await rightClick(pos)
      await pickItem('Open link')
      await sleep(900)
      ck(name, opened.length === n0 + 1 && opened.at(-1) === expect, opened.slice(n0))
      await away()
    }
    opened.length = 2

    // ---- 9. Relative paths follow the folder the shell reported.
    send(`cd src\n`)
    report(H + '/src')
    send([`[K] ./app.ts:5`, `[L] lib/util.ts`, `[M] ../docs`, `[N] ../nothing/x.txt`, `[O] ../notes.txt`, ''].join('\n'))
    await waitFor(async () => (await rows(tabId)).includes('[O]'), 8000, 'the relative output')
    await sleep(300)
    const rel = {}
    for (const [label, skip] of [['[K]', 3], ['[L]', 3], ['[M]', 3], ['[N]', 4], ['[O]', 4]]) {
      const p = await posOf(tabId, label, skip)
      await hover(p)
      await sleep(900)
      rel[label] = await tip()
      await away()
    }
    f.rel = rel
    ck('relativeFile', rel['[K]'] === 'Ctrl+click to edit the file' && rel['[L]'] === 'Ctrl+click to edit the file', rel)
    ck('relativeDotDotDir', rel['[M]'] === 'Ctrl+click to open the folder', rel)
    ck('relativeMissing', rel['[N]'] === null, rel)
    ck('relativeParentFile', rel['[O]'] === 'Ctrl+click to edit the file', rel)
    // Without a known folder a relative path is no link (a new tab that never reported one).
    // (checked in the quick test: resolveRemote(x, undefined) is undefined; here, a tab that reports nothing)

    // ---- 10. Right-click on a link: Open, Copy path, Show in file panel, Go to this folder in the terminal.
    send(`\n[P] ${H}/src\n[Q] ${H}/docs/readme.md\n`)
    await waitFor(async () => (await rows(tabId)).includes('[Q]'), 8000, 'the menu test lines')
    await sleep(300)
    const pP = await posOf(tabId, '[P]', 4)
    await hover(pP)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint on the folder path')
    await rightClick(pP)
    const dirMenu = await menuLabels()
    f.dirMenu = dirMenu
    ck('menuFolder', ['Open folder', 'Copy path', 'Show in file panel', 'Go to this folder in the terminal', 'Copy', 'Paste'].every((l) => dirMenu.includes(l)), dirMenu)
    ck('menuLinkFirst', dirMenu[0] === 'Open folder', dirMenu)
    await shot('links-rightclick-menu')
    t.resetCopy()
    await pickItem('Copy path')
    await sleep(300)
    ck('copyPath', t.lastCopy() === H + '/src', t.lastCopy())
    await away()
    // Go to this folder in the terminal: the shell is sent a cd.
    await hover(pP)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint')
    await rightClick(pP)
    const rx0 = conn.rx.length
    await pickItem('Go to this folder in the terminal')
    await waitFor(() => conn.rx.length > rx0, 5000, 'the cd line').catch(() => {})
    ck('goToFolderSendsCd', conn.rx.slice(rx0).includes(`cd -- '${H}/src'`), conn.rx.slice(rx0))
    await away()
    // A file: Edit file, and Show in file panel selects it in its folder.
    const pQ = await posOf(tabId, '[Q]', 4)
    await hover(pQ)
    await waitFor(async () => (await tip()) !== null, 5000, 'hint on the file path')
    await rightClick(pQ)
    const fileMenu = await menuLabels()
    ck('menuFile', ['Edit file', 'Copy path', 'Show in file panel'].every((l) => fileMenu.includes(l)) && !fileMenu.includes('Go to this folder in the terminal'), fileMenu)
    await pickItem('Show in file panel')
    await waitFor(async () => (await panel(tabId)).path === H + '/docs', 8000, 'the panel at the file folder')
    await sleep(300)
    const pn = await panel(tabId)
    ck('showInPanelSelects', pn.picked.length === 1 && pn.picked[0] === H + '/docs/readme.md', pn)
    await away()
    // Right-click on a web link: Open link, Copy link, no panel items.
    const pF2 = await posOf(tabId, '[F]', 12)
    await hover(pF2)
    await sleep(400)
    await rightClick(pF2)
    const urlMenu = await menuLabels()
    ck('menuUrl', urlMenu[0] === 'Open link' && urlMenu.includes('Copy link') && !urlMenu.includes('Show in file panel'), urlMenu)
    await closeMenu()
    await away()
    // Right-click off a link: the usual menu, no link items.
    const plain = await posOf(tabId, '[J]', -2)
    await rightClick(plain || { x: 300, y: 300 })
    const usual = await menuLabels()
    ck('menuNoLink', usual.includes('Copy') && !usual.includes('Copy path') && !usual.includes('Open folder'), usual)
    await closeMenu()

    // ---- 11. Local helper (the IPC behind a local tab): drive paths only, nothing run.
    const local = path.join(profile, 'links-local')
    fs.mkdirSync(path.join(local, 'a folder'), { recursive: true })
    fs.writeFileSync(path.join(local, 'note.txt'), 'x')
    fs.writeFileSync(path.join(local, 'run.bat'), 'echo should never run\r\n')
    const st = await js(`window.api.linkStatLocal(${q([path.join(local, 'a folder'), path.join(local, 'note.txt'), path.join(local, 'nope.txt'), '\\\\localhost\\c$\\Windows', 'relative\\x.txt',path.join(local, 'note.txt') + ':stream'])})`)
    f.localStat = st.map((x) => x.kind)
    ck('localStat', JSON.stringify(f.localStat) === '["dir","file","none","none","none","none"]', f.localStat)
    globalThis.__termbridgeLinks = []
    const links0 = () => globalThis.__termbridgeLinks
    await js(`window.api.linkOpenLocal(${q(path.join(local, 'a folder'))}, '', 0, 0)`)
    await js(`window.api.linkOpenLocal(${q(path.join(local, 'note.txt'))}, '', 0, 0)`)
    await js(`window.api.linkOpenLocal(${q(path.join(local, 'run.bat'))}, '', 0, 0)`)
    await js(`window.api.linkOpenLocal(${q(path.join(local, 'note.txt'))}, ${q('C:\\Windows\\System32\\notepad.exe')}, 7, 0)`)
    const bad = await js(`window.api.linkOpenLocal(${q('\\\\server\\share\\a.txt')}, '', 0, 0)`)
    const gone = await js(`window.api.linkOpenLocal(${q(path.join(local, 'nope.txt'))}, '', 0, 0)`)
    f.localOpens = links0().map((x) => `${x.action}:${path.basename(x.path)}`)
    ck('localOpens', JSON.stringify(f.localOpens) === '["open-folder:a folder","reveal:note.txt","reveal:run.bat","edit:note.txt"]', f.localOpens)
    ck('localBatNeverRun', !links0().some((x) => x.action !== 'reveal' && /run\.bat$/.test(x.path)))
    ck('localRefusals', !bad.ok && !gone.ok, { bad, gone })

    // ---- 11b. A local tab: the same single launch for a plain web address (the shell's own echo of it is on screen twice; either is a link).
    {
      const beforeL = await tabIds()
      await js(`document.querySelector('#new-local').click()`)
      await waitFor(() => js(`[...document.querySelectorAll('.menu button')].some(b => b.querySelector('.label')?.textContent === 'Command Prompt')`), 8000, 'the new-tab menu')
      await pickItem('Command Prompt')
      await waitFor(async () => (await tabIds()).length === beforeL.length + 1, 8000, 'the local tab')
      const localTab = (await tabIds()).find((x) => !beforeL.includes(x))
      await waitFor(() => connectedTab(localTab), 20000, 'the local tab connected')
      await sleep(800)
      const URL_LOCAL = 'https://example.org/local/url'
      await js(`window.api.input(${q(localTab)}, ${q(`echo [LU] ${URL_LOCAL}\r`)})`)
      await waitFor(async () => ((await rows(localTab)).match(/\[LU\]/g) ?? []).length >= 2, 10000, 'the echoed line')
      await sleep(300)
      const pL = await posOf(localTab, '[LU]', 8)
      const nL = opened.length
      await hover(pL, true)
      await sleep(400)
      click(pL, true)
      await sleep(900)
      ck('onceLocalTab', opened.length === nL + 1 && opened.at(-1) === URL_LOCAL, opened.slice(nL))
      await away()
      await js(`document.querySelector('.tab[data-session-id=${q(localTab)}] > button').click()`).catch(() => {})
      await sleep(400)
    }

    // ---- 12. Nothing private in the event log: no paths, file names, hosts or URLs; the fixed sentences are there.
    // Only what this section did (the log is shared with every other section of the run).
    const all = (await events()).filter((e) => e.time >= started)
    const text = all.map((e) => `${e.source}: ${e.message}`).join('\n')
    f.linkEvents = [...new Set(all.filter((e) => e.source === 'link').map((e) => e.message))]
    ck('eventsFixedWords', f.linkEvents.length > 0 && f.linkEvents.every((m) => ['Opened a remote folder from a terminal link', 'Editing a remote file from a terminal link', 'Terminal link: path not found', 'Opened a local folder from a terminal link', 'Opened a local file from a terminal link'].includes(m)), f.linkEvents)
    ck('eventsHaveFolderAndEdit', f.linkEvents.includes('Opened a remote folder from a terminal link') && f.linkEvents.includes('Editing a remote file from a terminal link'), f.linkEvents)
    ck('eventsHaveMissing', f.linkEvents.includes('Terminal link: path not found'), f.linkEvents)
    ck('eventsHaveNoPrivate', !/example\.(com|org|net)|links-remote|links-local|app\.ts|readme|notes\.txt|util\.ts|gone\.txt|tool\.exe|fakebox|run\.bat|note\.txt|a folder|dir with space/i.test(text), text.match(/.*(example\.|links-remote|links-local|app\.ts|readme|gone\.txt|fakebox).*/i)?.[0])
    ck('browserEventFixed', all.some((e) => e.message === 'Opening a link in the browser') && !all.some((e) => /Opening a link on/.test(e.message)))
    ck('noPopUps', boxes.length === 0, boxes.length)
  } catch (err) {
    f.failed.push(`error: ${err.message}`)
    f.lastRows = tabId ? (await rows(tabId).catch(() => '')).slice(-600) : ''
    f.lastTip = await tip().catch(() => null)
    f.edits = edits().slice(-3)
  } finally {
    dialog.showMessageBox = prevBox
    electron.shell.openExternal = prevOpenExternal
    if (prevEnv === undefined) delete process.env.TERMBRIDGE_TEST_HELPER_OPEN
    else process.env.TERMBRIDGE_TEST_HELPER_OPEN = prevEnv
    await setEditor('').catch(() => {})
    if (tabId) {
      await js(`document.querySelector('.tab[data-session-id=${q(tabId)}] > button').click()`).catch(() => {})
      await sleep(400)
    }
    for (const s of sockets) s.destroy()
    server.close()
  }
  f.ok = f.failed.length === 0
  return f
}
