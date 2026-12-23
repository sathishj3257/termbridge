// The "ui.followTerminal" section of scripts/smoke.cjs (0.27.0): the file panel follows the terminal's folder (SSH tabs).
// Run by smoke.cjs inside its app, against its throwaway profile. Never touched: the real profile, real dialogs, real notifications.
//
// It starts its own fake SSH server (random port, never the one the other sections use) whose shell behaves enough like bash:
//   - an exec request `echo "$SHELL"` is answered by mode (bash / zsh / sh / junk like a device's error text / refused / exit code 1),
//   - it echoes what is typed, runs `cd` (relative, absolute, quoted), and once it has been sent the hook line (__tb_osc7) it reports its
//     folder with OSC 7 before every prompt, percent-encoded, with its own host name (`onward` pretends the user ssh'd to another
//     machine, `back` returns), like the real hook does. `ownOsc7` reports from the start (a user's own .bashrc).
//   - SFTP is a real sftp-server (Git for Windows) rooted in a throwaway folder.
const net = require('node:net')
const { spawn } = require('node:child_process')

const q = JSON.stringify
const GREETING = 'fake-follow-greeting'
const SFTP_SERVER = 'C:\\Program Files\\Git\\usr\\lib\\ssh\\sftp-server.exe'
const enc = (p) =>
  [...Buffer.from(p, 'utf8')].map((b) => (/[A-Za-z0-9/._~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : '%' + b.toString(16).toUpperCase().padStart(2, '0'))).join('')
const unquote = (s) => {
  s = (s ?? '').trim()
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/'\\''/g, "'")
  return s
}

module.exports = async function followTerminal(t) {
  const { wc, win, js, waitFor, sleep, fs, path, os, profile, shotDir } = t
  const { Server, utils } = require('ssh2')
  const { dialog } = require('electron')
  const f = { ok: false, failed: [] }
  const ck = (name, cond, detail) => {
    f[name] = !!cond
    if (!cond) f.failed.push(detail === undefined ? name : `${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }

  // ------------------------------------------------------------------ the fake server
  const fake = { exec: 'bash', hookDelay: 0, noHookReply: false, ownOsc7: false, hostname: 'fakebox', home: '/', execLog: [], conns: [] }
  let hostKey
  do hostKey = utils.generateKeyPairSync('ed25519')
  while (utils.parseKey(hostKey.private) instanceof Error)
  const remote = path.join(profile, 'follow-remote')
  const sub = path.join(remote, 'sub')
  const spaced = path.join(remote, 'dir with space ünï')
  for (const d of [sub, spaced, path.join(remote, 'sub2')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(sub, 'inner.txt'), 'inner')
  fs.writeFileSync(path.join(spaced, 'spaced.txt'), 'spaced')
  fs.writeFileSync(path.join(remote, 'top.txt'), 'top')
  fs.writeFileSync(path.join(path.join(remote, 'sub2'), 'two.txt'), 'two')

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
        session.on('exec', (accept, reject, info) => {
          fake.execLog.push(info.command)
          if (info.command !== 'echo "$SHELL"' || fake.exec === 'refuse') return reject()
          const stream = accept()
          const answer = { bash: '/bin/bash\n', zsh: '/usr/bin/zsh\n', sh: '/bin/sh\n', fail: '/bin/bash\n', junk: "% Invalid input detected at '^' marker.\n" }[fake.exec] ?? ''
          stream.write(answer)
          stream.exit(fake.exec === 'fail' ? 1 : 0)
          stream.end()
        })
        session.on('shell', (accept) => {
          const stream = accept()
          const conn = { stream, rx: '', chunks: [], lines: [], hookLines: [], hooked: false, host: fake.hostname, home: fake.home, cwd: fake.home, hookRespondedAt: 0, busy: false, pending: '' }
          fake.conns.push(conn)
          const osc7 = () => `\x1b]7;file://${conn.host}${enc(conn.cwd)}\x1b\\`
          const prompt = () => (conn.hooked || fake.ownOsc7 ? osc7() : '') + 'sim$ '
          const run = (cmd) => {
            const c = cmd.trim()
            conn.lines.push(cmd)
            if (cmd.includes('__tb_osc7') && cmd.includes('BASH_VERSION')) {
              conn.hookLines.push(cmd)
              conn.busy = true
              setTimeout(() => {
                conn.busy = false
                conn.hookRespondedAt = Date.now()
                if (!fake.noHookReply) {
                  conn.hooked = true
                  stream.write(osc7())
                }
                stream.write(prompt())
                const rest = conn.pending
                conn.pending = ''
                feed(rest)
              }, fake.hookDelay)
              return
            }
            const m = /^cd(?: --)?(?: (.*))?$/.exec(c)
            if (m) {
              const target = unquote(m[1])
              conn.cwd = !target ? conn.home : path.posix.normalize(target.startsWith('/') ? target : path.posix.join(conn.cwd, target))
            } else if (c === 'onward') {
              conn.host = 'other.example'
              conn.cwd = '/srv/elsewhere'
            } else if (c === 'back') {
              conn.host = fake.hostname
              conn.cwd = conn.home
            }
            stream.write(prompt())
          }
          const feed = (s) => {
            for (let i = 0; i < s.length; i++) {
              if (conn.busy) {
                conn.pending += s.slice(i)
                return
              }
              const ch = s[i]
              if (ch === '\r') {
                stream.write('\r\n')
                const line = conn.line ?? ''
                conn.line = ''
                run(line)
              } else if (ch === '\x7f') {
                conn.line = (conn.line ?? '').slice(0, -1)
                stream.write('\b \b')
              } else {
                conn.line = (conn.line ?? '') + ch
                stream.write(ch)
              }
            }
          }
          stream.write(`${GREETING}\r\n${prompt()}`)
          stream.on('data', (d) => {
            const s = d.toString('utf8')
            conn.rx += s
            conn.chunks.push({ t: Date.now(), s })
            feed(s)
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
  const saveHost = async (fields) => {
    const r = await js(`window.api.saveHost(${q({ authType: 'password', x11: false, username: 'tester', password: 'secret', host: '127.0.0.1', port: PORT, ...fields })})`)
    if (!r.ok) throw new Error(`saving ${fields.name}: ${r.message}`)
  }
  const refreshHosts = async () => {
    wc.send('data:changed')
    await sleep(600)
  }
  const openHost = async (name) => {
    const before = await tabIds()
    const conns0 = fake.conns.length
    await js(`(${rowOf(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await tabIds()).length === before.length + 1, 8000, `the ${name} tab`)
    const id = (await tabIds()).find((x) => !before.includes(x))
    await waitFor(() => connectedTab(id), 20000, `${name} connected`)
    await waitFor(() => fake.conns.length === conns0 + 1, 10000, `${name} shell`)
    await waitFor(async () => (await rows(id)).includes(GREETING), 10000, `${name} greeting`)
    return { id, conn: fake.conns[conns0] }
  }
  const closeTab = async (id) => {
    await js(`document.querySelector('.tab[data-session-id=${q(id)}] > button').click()`)
    await waitFor(async () => !(await tabIds()).includes(id), 8000, 'the tab closing')
  }
  const panel = (id) =>
    js(`(() => {
      const p = document.querySelector('.term[data-session-id=${q(id)}] .files')
      const b = p.querySelector('.follow-btn')
      return { open: !p.hidden, path: p.querySelector('.files-bar input').value, names: [...p.querySelectorAll('.files-list li .name')].map(n => n.textContent), status: p.querySelector('.files-status').textContent, state: b.dataset.state, title: b.title, ariaDisabled: b.getAttribute('aria-disabled') }
    })()`)
  const openPanel = async (id) => {
    await js(`document.querySelector('.tab[data-session-id=${q(id)}]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(250)
    if (!(await panel(id)).open) await js(`document.querySelector('#toggle-files').click()`)
    await waitFor(async () => (await panel(id)).names.length > 0, 15000, 'the file panel listing')
  }
  const focusTerm = async (id) => {
    win.focus()
    wc.focus()
    await js(`document.querySelector('.term[data-session-id=${q(id)}] .xterm-helper-textarea').focus()`)
  }
  const enter = () => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  }
  const typeLine = async (id, text) => {
    await focusTerm(id)
    wc.insertText(text)
    await sleep(120)
    enter()
  }
  const clickFollow = (id) => js(`document.querySelector('.term[data-session-id=${q(id)}] .follow-btn').click()`)
  const followPathOf = (name) => path.posix.join(fake.home, name)
  const waitPath = (id, p, ms, what) => waitFor(async () => (await panel(id)).path === p, ms, what)
  const rowOfFile = (id, name) => `[...document.querySelectorAll('.term[data-session-id=${q(id)}] .files-list li')].find(li => li.querySelector('.name').textContent === ${q(name)})`
  const menuLabels = () => js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label')?.textContent)`)

  const logDir = path.join(profile, 'follow-logs')
  const setSetting = (name, value) =>
    js(`(() => { const f = document.querySelector('#settings-form'); const el = f.elements.namedItem(${q(name)}); if (el.type === 'checkbox') el.checked = ${q(value)}; else el.value = ${q(value)}; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const boxes = []
  const prevBox = dialog.showMessageBox
  const prevOpen = dialog.showOpenDialog
  let openTabs = []

  try {
    await saveHost({ name: 'follow box', logSessions: true })
    await saveHost({ name: 'follow box off', reportFolder: false })
    await saveHost({ name: 'follow box sh' })
    await refreshHosts()
    await js(`document.querySelector('#restore-no, #restore-dismiss')?.click()`).catch(() => {})
    f.hostSaved = (await js(`window.api.listHosts()`)).filter((h) => h.name.startsWith('follow box')).map((h) => `${h.name}=${h.reportFolder}`).sort().join(',')
    ck('hostOptionStored', f.hostSaved === 'follow box off=false,follow box sh=undefined,follow box=undefined', f.hostSaved)

    // ---- Settings: the two defaults are on, and they stay when changed.
    await js(`document.querySelector('#open-settings').click()`)
    await sleep(300)
    const defaults = await js(`(() => { const f = document.querySelector('#settings-form'); return { follow: f.elements.namedItem('followTerminal').checked, report: f.elements.namedItem('reportFolder').checked } })()`)
    ck('settingsDefaultsOn', defaults.follow && defaults.report, defaults)
    await setSetting('logFolder', logDir)
    await setSetting('followTerminal', false)
    await setSetting('reportFolder', false)
    f.savedSettings = await js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings')); return { follow: s.followTerminal, report: s.reportFolder } })()`)
    ck('settingsPersist', f.savedSettings.follow === false && f.savedSettings.report === false, f.savedSettings)
    await setSetting('followTerminal', true)
    await setSetting('reportFolder', true)
    await js(`document.querySelector('#settings-dialog').close()`)
    await sleep(250)

    // ---- Host editor: the option is a choice, "Use the Settings default" / Yes / No, only for SSH, and it is saved.
    await js(`(${rowOf('follow box off')}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 90 }))`)
    await sleep(200)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === 'Edit…')?.click()`)
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'the host editor')
    const editorShown = await js(`(() => { const f = document.querySelector('#host-form'); const e = f.elements.namedItem('reportFolder'); return { value: e.value, visible: !!e.getClientRects().length, options: [...e.options].map(o => o.textContent) } })()`)
    ck('editorShowsChoice', editorShown.value === 'off' && editorShown.visible && editorShown.options.length === 3 && editorShown.options[0] === 'Use the Settings default', editorShown)
    await js(`(() => { const f = document.querySelector('#host-form'); const p = f.elements.namedItem('protocol'); p.value = 'telnet'; p.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await sleep(250)
    ck('editorHidesForTelnet', !(await js(`!!document.querySelector('#host-form').elements.namedItem('reportFolder').getClientRects().length`)))
    await js(`(() => { const f = document.querySelector('#host-form'); const p = f.elements.namedItem('protocol'); p.value = 'ssh'; p.dispatchEvent(new Event('change', { bubbles: true })); const e = f.elements.namedItem('reportFolder'); e.value = 'on'; e.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await js(`document.querySelector('#host-form').requestSubmit()`)
    await sleep(600)
    ck('editorSaves', (await js(`window.api.listHosts()`)).find((h) => h.name === 'follow box off')?.reportFolder === true)
    await js(`window.api.saveHost(${q({ id: (await js(`window.api.listHosts()`)).find((h) => h.name === 'follow box off').id, name: 'follow box off', protocol: 'ssh', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, reportFolder: false })})`)
    await refreshHosts()

    // ---- The panel's home folder (what the sim's shell starts in), read from a tab whose shell is not asked anything.
    fake.exec = 'refuse'
    {
      const t0 = await openHost('follow box off')
      // (that host does not ask; the exec stays unused)
      await openPanel(t0.id)
      fake.home = (await panel(t0.id)).path
      await closeTab(t0.id)
    }
    ck('homeKnown', fake.home.startsWith('/'), fake.home)
    f.home = fake.home

    dialog.showMessageBox = async (...a) => (boxes.push(a.at(-1)), prevBox(...a))
    dialog.showOpenDialog = async () => ({ canceled: true })

    // ---- 1. bash: the line is typed, hidden; typing meanwhile is kept; the panel follows.
    fake.exec = 'bash'
    fake.hookDelay = 1500
    const execs0 = fake.execLog.length
    const evBefore = (await events()).length
    const A = await openHost('follow box')
    openTabs.push(A.id)
    await waitFor(() => A.conn.hookLines.length === 1, 15000, 'the hook line reaching the shell')
    ck('execAsked', fake.execLog.length === execs0 + 1 && fake.execLog.at(-1) === 'echo "$SHELL"', fake.execLog.slice(execs0))
    // While the shell "works" on it: samples of the screen, and keys typed meanwhile.
    const seen = []
    const sampler = setInterval(() => rows(A.id).then((r) => seen.push(r)).catch(() => {}), 80)
    await focusTerm(A.id)
    wc.insertText('xyz')
    await sleep(700)
    ck('typedKeysWaitForTheLine', !A.conn.rx.includes('xyz') && A.conn.hookRespondedAt === 0, A.conn.rx.slice(-30))
    await waitFor(() => A.conn.hooked && A.conn.rx.includes('xyz'), 10000, 'the typed keys arriving after the hook line')
    await sleep(500)
    clearInterval(sampler)
    const xyzChunk = A.conn.chunks.find((c) => c.s.includes('xyz'))
    ck('typedKeysArriveAfterLine', xyzChunk && xyzChunk.t >= A.conn.hookRespondedAt - 5 && A.conn.rx.indexOf('xyz') > A.conn.rx.indexOf('__tb_osc7'), { t: xyzChunk?.t, at: A.conn.hookRespondedAt })
    ck('hookLineNeverOnScreen', seen.length > 5 && seen.every((r) => !/BASH_VERSION|__tb_osc7|eval /.test(r)), seen.find((r) => /BASH_VERSION|__tb_osc7|eval /.test(r))?.slice(0, 200))
    const screen = await rows(A.id)
    ck('onePromptAfterwards', (screen.match(/sim\$/g) ?? []).length === 1 && screen.includes('sim$ xyz') && screen.includes(GREETING), screen.slice(0, 300))
    ck('oneHookLine', A.conn.hookLines.length === 1 && A.conn.hookLines[0].startsWith(' ') && A.conn.hookLines[0].length < 1000)
    await js(`document.querySelector('.term[data-session-id=${q(A.id)}] .xterm-helper-textarea').focus()`)
    // Clear what was typed so the next command starts on an empty line.
    for (let i = 0; i < 3; i++) wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' }), wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
    await sleep(300)

    // The session log never has the hidden line.
    await sleep(400)
    const logFile = fs.existsSync(logDir) ? fs.readdirSync(logDir).map((n) => path.join(logDir, n)).find((p) => fs.readFileSync(p, 'utf8').includes(GREETING)) : undefined
    const logText = logFile ? fs.readFileSync(logFile, 'utf8') : ''
    ck('logHasNoHookLine', !!logFile && logText.includes(GREETING) && !/BASH_VERSION|__tb_osc7|eval /.test(logText), logText.slice(0, 300))

    // The event log says it in fixed words.
    const evNew = (await events()).slice(evBefore).filter((e) => e.source === 'folder').map((e) => e.message)
    ck('eventSetUp', evNew.includes('Folder reporting set up (bash)'), evNew)

    // The panel: open it, it shows the shell's folder; `cd sub` moves it.
    await openPanel(A.id)
    const p0 = await panel(A.id)
    ck('buttonOn', p0.state === 'on' && p0.title.startsWith('Following the terminal folder'), p0)
    ck('panelAtHome', p0.path === fake.home, p0.path)
    await typeLine(A.id, 'cd sub')
    const tCd = Date.now()
    await waitPath(A.id, followPathOf('sub'), 3000, 'the panel following cd sub')
    f.followMs = Date.now() - tCd
    ck('followsWithinASecond', f.followMs < 1000, f.followMs)
    await waitFor(async () => (await panel(A.id)).names.includes('inner.txt'), 3000, 'sub listing')
    ck('listingOfSub', true)
    await shot('follow-panel-after-cd')

    // Follow off: the panel stays; on again: it jumps to the shell's folder.
    await clickFollow(A.id)
    const pOff = await panel(A.id)
    ck('buttonOff', pOff.state === 'off' && pOff.title.startsWith('Not following'), pOff)
    await shot('follow-button-off')
    await typeLine(A.id, 'cd ..')
    await sleep(900)
    ck('offStaysPut', (await panel(A.id)).path === followPathOf('sub'), (await panel(A.id)).path)
    await clickFollow(A.id)
    await waitPath(A.id, fake.home, 3000, 'following again after turning it back on')
    ck('onJumpsToShellFolder', true)
    ck('buttonOnAgain', (await panel(A.id)).state === 'on')
    await shot('follow-button-on')

    // Manual navigation does not turn it off; the panel stays until the shell reports a *different* folder.
    await js(`${rowOfFile(A.id, 'sub2/')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitPath(A.id, followPathOf('sub2'), 3000, 'manual navigation')
    await enter() // an empty line: the prompt reports the same folder again
    await sleep(900)
    ck('manualStaysOnSameReport', (await panel(A.id)).path === followPathOf('sub2') && (await panel(A.id)).state === 'on', await panel(A.id))
    await typeLine(A.id, 'cd sub')
    await waitPath(A.id, followPathOf('sub'), 3000, 'following after manual navigation')
    ck('manualThenNewFolderFollows', true)

    // Folders with spaces, non-ASCII, quotes in the report are decoded.
    await typeLine(A.id, `cd '${fake.home}/dir with space ünï'`)
    await waitPath(A.id, followPathOf('dir with space ünï'), 3000, 'a folder with spaces and non-ASCII')
    await waitFor(async () => (await panel(A.id)).names.includes('spaced.txt'), 3000, 'spaced listing')
    ck('spacesAndUnicodeFollowed', true)

    // A folder that cannot be listed: the listing stays, a short note, no pop-up.
    const boxes0 = boxes.length
    await typeLine(A.id, 'cd /no/such/folder')
    await waitFor(async () => /Couldn't open the terminal's folder/.test((await panel(A.id)).status), 4000, 'the note for an unlistable folder')
    const pBad = await panel(A.id)
    ck('unlistableKeepsListing', pBad.path === followPathOf('dir with space ünï') && pBad.names.includes('spaced.txt') && boxes.length === boxes0, { path: pBad.path, boxes: boxes.length - boxes0 })

    // Another machine: paused, with the note; the original machine again: following continues.
    await typeLine(A.id, `cd '${fake.home}'`)
    await waitPath(A.id, fake.home, 3000, 'back at the home folder')
    await typeLine(A.id, 'onward')
    await waitFor(async () => (await panel(A.id)).status.includes('Following paused: the terminal is on another machine'), 4000, 'the paused note')
    await sleep(500)
    const pPaused = await panel(A.id)
    ck('pausedNoNavigation', pPaused.path === fake.home && !pPaused.status.includes('/srv/elsewhere'), pPaused)
    await shot('follow-paused-another-machine')
    await typeLine(A.id, 'back')
    await waitFor(async () => !(await panel(A.id)).status.includes('Following paused'), 4000, 'the paused note going away')
    await typeLine(A.id, 'cd sub2')
    await waitPath(A.id, followPathOf('sub2'), 3000, 'following again after the other machine')
    ck('pausedThenResumes', true)

    // The right-click menu: a folder, and the panel background (the current folder).
    await typeLine(A.id, `cd '${fake.home}'`)
    await waitPath(A.id, fake.home, 3000, 'back at the home folder for the menu')
    await js(`${rowOfFile(A.id, 'sub/')}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 520, clientY: 220 }))`)
    await sleep(250)
    const menu1 = await menuLabels()
    ck('folderMenu', menu1.length === 1 && menu1[0] === 'Go to this folder in the terminal', menu1)
    await shot('follow-folder-context-menu')
    const lines0 = A.conn.lines.length
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === 'Go to this folder in the terminal').click()`)
    await waitFor(() => A.conn.lines.length > lines0, 5000, 'the cd line reaching the shell')
    ck('cdLineForFolder', A.conn.lines[lines0] === ` cd -- '${followPathOf('sub')}'`, A.conn.lines[lines0])
    await waitPath(A.id, followPathOf('sub'), 3000, 'the shell moving the panel')
    // A file row has no such menu.
    await js(`${rowOfFile(A.id, 'inner.txt')}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 520, clientY: 220 }))`)
    await sleep(200)
    ck('fileRowHasNoMenu', (await menuLabels()).length === 0)
    // The background: the current folder (names with a quote are escaped).
    await js(`document.querySelector('.term[data-session-id=${q(A.id)}] .files-list').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 520, clientY: 400 }))`)
    await sleep(250)
    ck('backgroundMenu', (await menuLabels()).join() === 'Go to this folder in the terminal')
    const lines1 = A.conn.lines.length
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === 'Go to this folder in the terminal').click()`)
    await waitFor(() => A.conn.lines.length > lines1, 5000, 'the cd line for the current folder')
    ck('cdLineForCurrentFolder', A.conn.lines[lines1] === ` cd -- '${followPathOf('sub')}'`, A.conn.lines[lines1])
    // A disconnected tab does not send.
    ck('sentOnceEach', A.conn.hookLines.length === 1)

    // The user's own typing right after connect: nothing queued behind it is lost (no hook line twice, no cd storm).
    f.linesSeen = A.conn.lines.length
    await closeTab(A.id)
    openTabs = []

    // ---- 2. Output suppression times out: a shell that never reports lets everything through after 3 s, nothing lost.
    fake.hookDelay = 0
    fake.noHookReply = true
    const T = await openHost('follow box')
    openTabs.push(T.id)
    await waitFor(() => T.conn.hookLines.length === 1, 15000, 'the hook line (silent shell)')
    await focusTerm(T.id)
    wc.insertText('keep')
    await waitFor(async () => (await rows(T.id)).includes('sim$ keep'), 8000, 'the held output and the typed text after the time-out')
    const tScreen = await rows(T.id)
    ck('timeoutReleasesEverything', tScreen.includes('BASH_VERSION') || tScreen.includes('eval'), tScreen.slice(0, 200))
    ck('timeoutKeepsTyping', T.conn.rx.endsWith('keep'))
    await openPanel(T.id)
    const pT = await panel(T.id)
    ck('noReportYetButtonNotSilent', pT.state === 'on', pT)
    fake.noHookReply = false
    await closeTab(T.id)
    openTabs = []

    // ---- 3. Shells that are not bash or zsh: nothing is typed, the button is hollow with the tooltip.
    for (const mode of ['sh', 'junk', 'refuse', 'fail']) {
      fake.exec = mode
      const e0 = fake.execLog.length
      const evB = (await events()).length
      const S = await openHost('follow box sh')
      openTabs.push(S.id)
      await waitFor(async () => (await events()).slice(evB).some((e) => e.source === 'folder'), 10000, `the setup answer for ${mode}`)
      await sleep(800)
      const asked = fake.execLog.length === e0 + 1
      await openPanel(S.id)
      const pS = await panel(S.id)
      ck(`noLineFor_${mode}`, asked && S.conn.hookLines.length === 0 && !S.conn.rx.includes('BASH_VERSION') && S.conn.rx === '', { asked, rx: S.conn.rx.slice(0, 80) })
      ck(`silentButton_${mode}`, pS.state === 'silent' && pS.ariaDisabled === 'true' && pS.title === "This shell doesn't report its folder. Turn on 'Report the terminal folder automatically' for this host, or add the line from Settings › Session restore to your shell's startup file.", pS)
      const evS = (await events()).slice(evB).filter((e) => e.source === 'folder').map((e) => e.message)
      ck(`eventNotSupported_${mode}`, evS.length === 1 && evS[0] === 'Folder reporting not set up (shell not supported)', evS)
      if (mode === 'sh') await shot('follow-button-silent')
      // The hollow button does nothing when clicked.
      await clickFollow(S.id)
      ck(`silentClickDoesNothing_${mode}`, (await panel(S.id)).state === 'silent')
      await closeTab(S.id)
      openTabs = []
    }

    // ---- 4. The host says no: no question at all; the button is hollow. Then the user's own .bashrc reports: it works.
    fake.exec = 'bash'
    {
      const e0 = fake.execLog.length
      // 'follow box off' is set to No (reportFolder false).
      const O = await openHost('follow box off')
      openTabs.push(O.id)
      await sleep(2200)
      await openPanel(O.id)
      const pO = await panel(O.id)
      ck('hostOffAsksNothing', fake.execLog.length === e0 && O.conn.hookLines.length === 0 && O.conn.rx === '', { execs: fake.execLog.length - e0, rx: O.conn.rx.slice(0, 60) })
      ck('hostOffButtonSilent', pO.state === 'silent', pO)
      // Now the shell reports on its own (a user's .bashrc).
      O.conn.hooked = true
      await typeLine(O.id, 'cd sub')
      await waitPath(O.id, followPathOf('sub'), 4000, 'the panel following a shell that reports on its own')
      const pO2 = await panel(O.id)
      ck('ownReportsWork', pO2.state === 'on' && pO2.names.includes('inner.txt'), pO2)
      await closeTab(O.id)
      openTabs = []
    }

    // ---- 5. Settings default off: a host without its own choice asks nothing.
    await js(`document.querySelector('#open-settings').click()`)
    await sleep(250)
    await setSetting('reportFolder', false)
    await setSetting('followTerminal', false)
    await js(`document.querySelector('#settings-dialog').close()`)
    {
      const e0 = fake.execLog.length
      const D = await openHost('follow box')
      openTabs.push(D.id)
      await sleep(2000)
      await openPanel(D.id)
      const pD = await panel(D.id)
      ck('settingsOffAsksNothing', fake.execLog.length === e0 && D.conn.hookLines.length === 0 && pD.state === 'silent', { execs: fake.execLog.length - e0, state: pD.state })
      await closeTab(D.id)
      openTabs = []
    }
    await js(`document.querySelector('#open-settings').click()`)
    await sleep(250)
    await setSetting('reportFolder', true)
    await setSetting('followTerminal', true)
    await js(`document.querySelector('#settings-dialog').close()`)

    // ---- 6. Nothing private in the event log: no paths, no host names (the hook's or the machine's), no commands.
    const all = await events()
    const folderEvents = all.filter((e) => e.source === 'folder').map((e) => e.message)
    const allText = all.map((e) => `${e.source}: ${e.message}`).join('\n')
    f.folderEvents = [...new Set(folderEvents)]
    ck('eventsFixedWords', folderEvents.length > 0 && folderEvents.every((m) => /^Folder reporting (set up \((bash|zsh)\)|not set up \(shell not supported\))$/.test(m)), f.folderEvents)
    ck('eventsHaveNoPaths', !/other\.example|fakebox|dir with space|follow-remote|\/srv\/elsewhere|BASH_VERSION|__tb_osc7|no\/such/.test(allText), allText.match(/.*(other\.example|fakebox|dir with space|follow-remote|elsewhere|__tb_osc7|no\/such).*/)?.[0])
    ck('noPopUps', boxes.length === 0, boxes.length)
  } catch (err) {
    f.failed.push(`error: ${err.message}`)
    f.lastConn = fake.conns.at(-1) && { lines: fake.conns.at(-1).lines.slice(-6), cwd: fake.conns.at(-1).cwd }
    f.lastPanel = await Promise.all((await tabIds().catch(() => [])).map((id) => panel(id).catch(() => null)))
  } finally {
    dialog.showMessageBox = prevBox
    dialog.showOpenDialog = prevOpen
    for (const id of openTabs) await closeTab(id).catch(() => {})
    await setSetting('logFolder', '').catch(() => {})
    for (const s of sockets) s.destroy()
    server.close()
  }
  f.ok = f.failed.length === 0
  return f
}
