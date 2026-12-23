// The "ui.telnet" and "ui.serial" sections of scripts/smoke.cjs (0.25.0): Telnet tabs and COM port tabs.
// Run by smoke.cjs inside its app, against its throwaway profile. Never touched: the real profile, real dialogs, real notifications.
//
// Telnet: a fake Telnet server on 127.0.0.1 (a random port) that negotiates options (ECHO, SGA, TERMINAL-TYPE, NAWS), asks login: and
// Password:, checks the credentials, echoes, records the window sizes and the bytes it receives.
// COM port: NO real port is ever opened. smoke.cjs sets TERMBRIDGE_TEST_SERIAL=loopback before the app starts, so serialhost.exe uses an
// in-memory loopback instead of a COM port (see native/serialhost/serialhost.cs): the framing, the settings, break / DTR / RTS and the
// "device removed" case are tested, the driver is not. The helper's real port code was only run for the port list and for a missing port.
const net = require('node:net')

const q = JSON.stringify
const IAC = 255
const DONT = 254
const DO = 253
const WONT = 252
const WILL = 251
const SB = 250
const SE = 240
const hex = (s) => Buffer.from(s, 'latin1').toString('hex')

/** The fake Telnet server. `users` maps user name -> password. */
function fakeTelnet(users) {
  const info = { port: 0, conns: [], logins: [], closeAll: () => {} }
  const sockets = new Set()
  const server = net.createServer((sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    sock.on('error', () => {})
    const c = { n: info.conns.length, wire: [], typed: [], neg: [], naws: [], ttype: '', attempts: [], shellLines: [], phase: 'login', line: [], lastCR: false, user: '', mode: 'data', verb: 0, sb: [] }
    info.conns.push(c)
    const say = (s) => sock.write(typeof s === 'string' ? Buffer.from(s, 'latin1') : s)
    const finishLine = () => {
      const line = Buffer.from(c.line).toString('latin1')
      c.line = []
      if (c.phase === 'login') {
        c.user = line
        c.phase = 'password'
        say('\r\nPassword: ')
      } else if (c.phase === 'password') {
        const ok = users[c.user] !== undefined && users[c.user] === line
        c.attempts.push({ user: c.user, ok })
        info.logins.push({ conn: c.n, user: c.user, ok })
        if (ok) {
          c.phase = 'shell'
          say('\r\nLast login: Sat Dec  5 10:00:00 2026 from nowhere\r\n$ ')
        } else {
          c.phase = 'login'
          say('\r\nLogin incorrect\r\n\r\nbox login: ')
        }
      } else {
        c.shellLines.push(line)
        say('\r\n')
        if (line === 'bye') {
          say('Bye\r\n')
          sock.end()
        } else if (line === 'ff') say(Buffer.from([0x58, 255, 255, 0x59, 0x0d, 0x0a, 0x24, 0x20]))
        else if (line === 'size') say(`SIZE ${c.naws.at(-1)?.cols}x${c.naws.at(-1)?.rows} TERM ${c.ttype}\r\n$ `)
        else say(`you said: ${line}\r\n$ `)
      }
    }
    const onData = (b) => {
      c.typed.push(b)
      if (c.lastCR && (b === 0x0a || b === 0x00)) {
        c.lastCR = false
        return
      }
      c.lastCR = false
      if (b === 0x0d) {
        c.lastCR = true
        finishLine()
        return
      }
      if (b === 0x7f || b === 0x08) {
        c.line.pop()
        return
      }
      c.line.push(b)
      // The server echoes what is typed, except a password.
      if (c.phase !== 'password') say(Buffer.from([b]))
    }
    const negotiate = (verb, opt) => {
      c.neg.push([verb, opt])
      if (verb === WILL && opt === 24) say(Buffer.from([IAC, SB, 24, 1, IAC, SE]))
    }
    const subneg = (sb) => {
      if (sb[0] === 31 && sb.length >= 5) c.naws.push({ cols: (sb[1] << 8) | sb[2], rows: (sb[3] << 8) | sb[4] })
      else if (sb[0] === 24 && sb[1] === 0) c.ttype = Buffer.from(sb.slice(2)).toString('latin1')
    }
    sock.on('data', (buf) => {
      for (const b of buf) {
        c.wire.push(b)
        switch (c.mode) {
          case 'data':
            if (b === IAC) c.mode = 'iac'
            else onData(b)
            break
          case 'iac':
            if (b === IAC) {
              c.mode = 'data'
              onData(255)
            } else if (b === DO || b === DONT || b === WILL || b === WONT) {
              c.verb = b
              c.mode = 'verb'
            } else if (b === SB) {
              c.sb = []
              c.mode = 'sb'
            } else c.mode = 'data'
            break
          case 'verb':
            negotiate(c.verb, b)
            c.mode = 'data'
            break
          case 'sb':
            if (b === IAC) c.mode = 'sbiac'
            else c.sb.push(b)
            break
          case 'sbiac':
            if (b === SE) {
              subneg(c.sb)
              c.mode = 'data'
            } else if (b === IAC) {
              c.sb.push(255)
              c.mode = 'sb'
            } else c.mode = 'data'
            break
        }
      }
    })
    // What a real server opens with: it wants a terminal type and a window size, will echo, and suppresses go-ahead.
    say(Buffer.from([IAC, DO, 24, IAC, DO, 31, IAC, WILL, 1, IAC, WILL, 3, IAC, DO, 3]))
    setTimeout(() => say('\r\nWelcome to the fake box\r\n\r\nbox login: '), 100)
  })
  info.closeAll = () => {
    for (const s of sockets) s.destroy()
    server.close()
  }
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      info.port = server.address().port
      resolve(info)
    })
  )
}

function helpers(t) {
  const { wc, win, js, waitFor, sleep, fs, path, shotDir } = t
  const inW = (w, code) => w.executeJavaScript(code, true)
  const h = {}
  h.shot = async (name, w = wc) => {
    if (!shotDir) return
    w.invalidate()
    await sleep(700)
    fs.mkdirSync(shotDir, { recursive: true })
    fs.writeFileSync(path.join(shotDir, `${name}.png`), (await w.capturePage()).toPNG())
  }
  h.tabInfo = (w = wc) =>
    inW(w, `[...document.querySelectorAll('#tabs .tab')].map(t => ({ id: t.dataset.sessionId, label: t.querySelector(':scope > span:not([class])').textContent, connected: !!t.querySelector('.dot.connected'), closed: !!t.querySelector('.dot.closed'), connecting: !!t.querySelector('.dot.connecting'), active: t.classList.contains('active') }))`)
  h.rows = async (id, w = wc) => (await inW(w, `(document.querySelector('.term[data-session-id=${q(id)}] .xterm-rows')?.textContent ?? '')`)).replace(/ /g, ' ')
  h.waitRows = async (id, re, ms = 20000, what = String(re), w = wc) => {
    try {
      await waitFor(async () => re.test(await h.rows(id, w)), ms, `${what} in the terminal`)
    } catch (err) {
      // What the tab showed helps to see why.
      throw new Error(`${err.message} | the tab showed: ${JSON.stringify((await h.rows(id, w).catch(() => '')).replace(/\s+/g, ' ').slice(-300))}`)
    }
  }
  h.send = (id, text, w = wc, binary = false) => inW(w, `window.api.input(${q(id)}, ${q(text)}, ${binary})`)
  h.menuLabels = (w = wc) => inW(w, `[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label')?.textContent + (b.disabled ? ' [disabled]' : ''))`)
  h.clickMenu = (label, w = wc) =>
    inW(w, `(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${q(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  h.closeMenu = (w = wc) => inW(w, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  h.focusTerm = async (id, w = wc) => {
    win.focus()
    wc.focus()
    w.focus()
    await inW(w, `document.querySelector('.term[data-session-id=${q(id)}] .xterm-helper-textarea').focus()`)
  }
  // Real keys: letters, digits and space only.
  h.typeKeys = async (w, text) => {
    for (const ch of text) {
      w.sendInputEvent({ type: 'keyDown', keyCode: ch })
      w.sendInputEvent({ type: 'char', keyCode: ch })
      w.sendInputEvent({ type: 'keyUp', keyCode: ch })
      await sleep(15)
    }
  }
  h.pressEnter = (w) => {
    w.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    w.sendInputEvent({ type: 'char', keyCode: '\r' })
    w.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  }
  h.activate = (id, w = wc) => inW(w, `document.querySelector('.tab[data-session-id=${q(id)}]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  h.tabMenu = (id, w = wc) => inW(w, `document.querySelector('.tab[data-session-id=${q(id)}]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 40 }))`)
  h.termMenu = (id, w = wc) => inW(w, `document.querySelector('.term[data-session-id=${q(id)}] .term-wrap').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 320, clientY: 160 }))`)
  h.tabsAfter = async (action) => {
    const before = (await h.tabInfo()).map((x) => x.id)
    await action()
    await waitFor(async () => (await h.tabInfo()).some((x) => !before.includes(x.id)), 8000, 'a new tab')
    return (await h.tabInfo()).filter((x) => !before.includes(x.id)).map((x) => x.id)
  }
  h.connected = (id) => waitFor(async () => (await h.tabInfo()).find((x) => x.id === id)?.connected, 20000, 'the tab to connect')
  h.closedTab = (id) => waitFor(async () => (await h.tabInfo()).find((x) => x.id === id)?.closed, 20000, 'the tab to show it closed')
  h.rowOf = (name) => `[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${q(name)})`
  h.openHost = async (name, mustConnect = true) => {
    const ids = await h.tabsAfter(() => js(`(${h.rowOf(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`))
    if (mustConnect) await h.connected(ids[0])
    return ids[0]
  }
  h.closeTabById = (id, w = wc) => inW(w, `document.querySelector('.tab[data-session-id=${q(id)}] > button').click()`)
  h.hostByName = async (name) => (await js(`window.api.listHosts()`)).find((x) => x.name === name)
  h.refreshHosts = async () => {
    wc.send('data:changed')
    await sleep(500)
  }
  h.saveHost = async (fields) => {
    const r = await js(`window.api.saveHost(${q({ authType: 'password', x11: false, username: '', ...fields })})`)
    if (!r.ok) throw new Error(`saving ${fields.name}: ${r.message}`)
  }
  h.sessionJson = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(t.profile, 'session.json'), 'utf8'))
    } catch {
      return null
    }
  }
  h.recordedTab = async (hostId) => {
    for (let i = 0; i < 20; i++) {
      const entry = h.sessionJson()?.windows?.flatMap((w) => w.tabs).find((x) => x.hostId === hostId)
      if (entry) return entry
      await sleep(300)
    }
    return undefined
  }
  h.events = async () => await js(`window.api.eventLog()`)
  h.eventText = async () => (await h.events()).map((e) => `${e.source}: ${e.message}`).join('\n')
  h.logFilesText = () => {
    const dir = path.join(t.profile, 'logs')
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join('\n') : ''
  }
  // Opens the host editor (the "+" of the host list) with this protocol chosen.
  h.openEditor = async (protocol) => {
    await js(`document.querySelector('#add-host').click()`)
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'the host editor')
    await js(`(() => { const f = document.querySelector('#host-form'); const p = f.elements.namedItem('protocol'); p.value = ${q(protocol)}; p.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await sleep(300)
  }
  h.visible = (names) =>
    js(`(() => { const f = document.querySelector('#host-form'); const out = {}; for (const n of ${q(names)}) { const e = f.elements.namedItem(n); out[n] = !!(e && e.getClientRects().length) } return out })()`)
  h.setFields = (fields) =>
    js(`(() => { const f = document.querySelector('#host-form'); for (const [n, v] of Object.entries(${q(fields)})) { const e = f.elements.namedItem(n); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); e.dispatchEvent(new Event('input', { bubbles: true })) } })()`)
  h.submitEditor = async () => {
    await js(`document.querySelector('#host-form').requestSubmit()`)
    await sleep(500)
  }
  h.editorOpen = () => js(`document.querySelector('#host-dialog').open`)
  h.editorError = () => js(`document.querySelector('#host-error').textContent`)
  h.cancelEditor = async () => {
    await js(`document.querySelector('#host-cancel').click()`)
    await waitFor(async () => !(await h.editorOpen()), 5000, 'the editor closing')
  }
  h.setLogFolder = (dir) => js(`(() => { const f = document.querySelector('#settings-form'); f.elements.namedItem('logFolder').value = ${q(dir)}; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  h.paletteRun = async (text) => {
    win.focus()
    wc.focus()
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control'] })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control'] })
    await waitFor(() => js(`!document.querySelector('#palette').hidden`), 3000, 'the palette')
    wc.insertText(text)
    await sleep(250)
    h.pressEnter(wc)
    await sleep(300)
  }
  return h
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

module.exports = {
  async telnet(t) {
    const { wc, win, js, waitFor, sleep, fs, path, os, tabWindows } = t
    const h = helpers(t)
    const tn = { ok: false }
    const evKey = (e) => `${e.time}|${e.source}|${e.message}`
    const eventsBefore = new Set((await h.events()).map(evKey))
    const filesBefore = h.logFilesText()
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-telnettest-'))
    const logDir = path.join(tmp, 'logs')
    const USER = 'tnuser'
    const PASS = 'tnpass-zq1'
    const PUSER = 'prof-user-zq'
    const PPASS = 'prof-pass-zq2'
    const fake = await fakeTelnet({ [USER]: PASS, [PUSER]: PPASS })
    const tabs0 = (await h.tabInfo()).map((x) => x.id)
    const snippetsBefore = await js(`window.api.listSnippets()`)
    let profileId = ''
    try {
      // ------------------------------------------------------------ 1. the host editor
      await h.openEditor('telnet')
      const vis = await h.visible(['host', 'port', 'username', 'password', 'profileId', 'enterTelnet', 'enterSerial', 'serialPort', 'serialBaud', 'authType', 'keyPath', 'jumpHostId', 'x11', 'shell', 'startDir', 'logSessions', 'loginCommand', 'tabTitle', 'name', 'localEcho'])
      tn.editorShows = !!(vis.host && vis.port && vis.username && vis.password && vis.profileId && vis.enterTelnet && vis.logSessions && vis.loginCommand && vis.tabTitle && vis.name)
      tn.editorHides = !(vis.enterSerial || vis.serialPort || vis.serialBaud || vis.authType || vis.keyPath || vis.jumpHostId || vis.x11 || vis.shell || vis.startDir || vis.localEcho)
      tn.defaultPort = (await js(`document.querySelector('#host-form').elements.namedItem('port').value`)) === '23'
      tn.warning = await js(`(() => { const e = document.querySelector('#telnet-warning'); return !!e.getClientRects().length && e.textContent.trim() === 'Telnet sends your user name and password unencrypted.' })()`)
      tn.enterDefault = (await js(`document.querySelector('#host-form').elements.namedItem('enterTelnet').value`)) === 'crlf'
      await h.setFields({ name: 'tn-box-zq', host: '127.0.0.1', port: String(fake.port), username: USER, password: PASS, loginCommand: 'echo after-login-zq' })
      await h.shot('telnet-host-editor')
      await h.submitEditor()
      await waitFor(async () => !(await h.editorOpen()), 5000, 'the editor closing')
      await waitFor(() => js(`!!(${h.rowOf('tn-box-zq')})`), 5000, 'the Telnet host in the list')
      const saved = await h.hostByName('tn-box-zq')
      tn.saved = saved?.protocol === 'telnet' && saved.port === fake.port && saved.host === '127.0.0.1' && saved.username === USER && saved.hasPassword === true && saved.enter === 'crlf' && saved.loginCommand === 'echo after-login-zq' && !saved.serial
      tn.listAddress = (await js(`(${h.rowOf('tn-box-zq')}).querySelector('.addr')?.textContent`)) === `telnet://${USER}@127.0.0.1:${fake.port}`
      // The editor refuses what cannot work.
      await h.openEditor('telnet')
      await h.setFields({ name: 'tn-bad-port', host: '127.0.0.1', port: '0' })
      await h.submitEditor()
      tn.badPortStaysOpen = await h.editorOpen()
      await h.cancelEditor()

      // ------------------------------------------------------------ 2. sign-in by itself, options, after-login, typing, echo
      const idA = await h.openHost('tn-box-zq')
      const A = fake.conns.at(-1)
      await h.waitRows(idA, /Last login: Sat Dec/, 15000, 'the signed-in prompt')
      tn.signedIn = A.attempts.length === 1 && A.attempts[0].user === USER && A.attempts[0].ok === true
      const wireA = Buffer.from(A.wire).toString('hex')
      tn.enterCrLf = wireA.includes(hex(USER) + '0d0a' + hex(PASS) + '0d0a')
      tn.once = wireA.split(hex(PASS)).length === 2 && wireA.split(hex(USER) + '0d0a').length === 2
      tn.ttype = await waitFor(() => A.neg.some(([v, o]) => v === WILL && o === 24) && A.ttype === 'xterm-256color', 8000, 'terminal type').then(() => true, () => false)
      tn.optionsAnswered = A.neg.some(([v, o]) => v === DO && o === 1) && A.neg.some(([v, o]) => v === WILL && o === 31) && A.neg.some(([v, o]) => v === WILL && o === 3) && !A.neg.some(([v, o]) => v === WILL && o === 1)
      tn.nawsFirst = A.naws.length >= 1 && A.naws[0].cols > 20 && A.naws[0].rows > 5 && A.naws[0].cols < 1000
      await h.shot('telnet-tab-signed-in')
      // "Run after login" waits until the sign-in is done: its line goes to the shell, never into the prompts.
      await waitFor(() => A.shellLines.includes('echo after-login-zq'), 15000, 'the after-login line at the server')
      await h.waitRows(idA, /you said: echo after-login-zq/, 10000, 'the after-login answer')
      tn.afterLoginAfterSignIn = A.attempts.length === 1 && A.attempts[0].ok && !A.attempts.some((x) => x.user.includes('after-login'))
      // Real keys: the server echoes, the line reaches the shell.
      await h.focusTerm(idA)
      await h.typeKeys(wc, 'zqtype')
      h.pressEnter(wc)
      await waitFor(() => A.shellLines.includes('zqtype'), 10000, 'the typed line at the server')
      await h.waitRows(idA, /you said: zqtype/, 10000, 'the answer')
      tn.typing = true
      // NAWS: the first size, the size after a resize (255 is doubled on the wire) and the one after that.
      const n0 = A.naws.length
      await js(`window.api.resize(${q(idA)}, 255, 50)`)
      await waitFor(() => A.naws.length > n0, 5000, 'a window size at the server')
      tn.naws255 = A.naws.at(-1).cols === 255 && A.naws.at(-1).rows === 50 && Buffer.from(A.wire).toString('hex').includes('fffa1f00ffff0032fff0')
      await js(`window.api.resize(${q(idA)}, 100, 30)`)
      await waitFor(() => A.naws.at(-1).cols === 100, 5000, 'the next window size')
      await h.send(idA, 'size\r')
      await h.waitRows(idA, /SIZE 100x30 TERM xterm-256color/, 10000, 'the size the server knows')
      tn.nawsResize = true
      // 0xFF both ways.
      const ffBefore = A.typed.filter((b) => b === 255).length
      await h.send(idA, '\xff', wc, true)
      await waitFor(() => A.typed.filter((b) => b === 255).length === ffBefore + 1, 5000, 'the 0xFF byte at the server')
      tn.ffUp = Buffer.from(A.wire).toString('hex').includes('ffff') && A.typed.filter((b) => b === 255).length === ffBefore + 1
      // The 0xFF byte typed above sits in the server's line: end that line first.
      await h.send(idA, '\rff\r')
      // The terminal drops a lone 0xFF (it is not UTF-8): "X", the doubled IAC and "Y" end up as "XY" (the parser itself is checked by the quick test).
      await h.waitRows(idA, /ffXY\$/, 10000, 'the 0xFF line from the server')
      tn.ffDown = /ffXY\$/.test(await h.rows(idA))
      // Snippets through the palette, and the right-click menu: no file panel, no port forwarding, no COM entries.
      await js(`window.api.saveSnippets(${q([...snippetsBefore, { id: 'tn-snip-1', name: 'zqtn-snip', text: 'echo zq-snippet-ran', enter: true }])})`)
      await h.refreshHosts()
      await h.focusTerm(idA)
      await h.paletteRun('zqtn-snip')
      await h.waitRows(idA, /you said: echo zq-snippet-ran/, 10000, 'the snippet answer')
      tn.snippet = true
      await h.termMenu(idA)
      const menu = await h.menuLabels()
      tn.menu = menu.includes('Forward a port… [disabled]') && !menu.some((l) => /Break|DTR|RTS/.test(l)) && menu.includes('Reconnect [disabled]') && menu.includes('Start logging…')
      await h.closeMenu()
      tn.noFilePanel = await js(`(() => { const p = document.querySelector('.term[data-session-id=${q(idA)}]'); return !p.querySelector('.files') || !p.querySelector('.files').getClientRects().length })()`)
      tn.filesButtonOff = await js(`document.querySelector('#toggle-files').disabled`)
      // The session record keeps the tab (the next start reconnects it).
      const entry = await h.recordedTab(saved.id)
      tn.record = entry?.hostId === saved.id

      // ------------------------------------------------------------ 3. a password profile, and the other Enter modes
      const pr = await js(`window.api.saveProfile({ name: 'tn-prof-zq', username: ${q(PUSER)}, password: ${q(PPASS)} })`)
      profileId = pr.id
      await h.saveHost({ protocol: 'telnet', name: 'tn-prof-host-zq', host: '127.0.0.1', port: fake.port, profileId, enter: 'crnul' })
      await h.saveHost({ protocol: 'telnet', name: 'tn-cr-zq', host: '127.0.0.1', port: fake.port, username: USER, password: PASS, enter: 'cr' })
      await h.saveHost({ protocol: 'telnet', name: 'tn-wrong-zq', host: '127.0.0.1', port: fake.port, username: USER, password: 'wrong-zq' })
      await h.saveHost({ protocol: 'telnet', name: 'tn-none-zq', host: '127.0.0.1', port: fake.port })
      await h.saveHost({ protocol: 'telnet', name: 'tn-log-zq', host: '127.0.0.1', port: fake.port, username: USER, password: PASS, logSessions: true })
      const closedPort = await freePort()
      await h.saveHost({ protocol: 'telnet', name: 'tn-refused-zq', host: '127.0.0.1', port: closedPort })
      await h.refreshHosts()
      const idP = await h.openHost('tn-prof-host-zq')
      const P = fake.conns.at(-1)
      await h.waitRows(idP, /Last login: Sat Dec/, 15000, 'the profile sign-in')
      const wireP = Buffer.from(P.wire).toString('hex')
      tn.profile = P.attempts.length === 1 && P.attempts[0].user === PUSER && P.attempts[0].ok
      tn.enterCrNul = wireP.includes(hex(PUSER) + '0d00' + hex(PPASS) + '0d00')
      const idC = await h.openHost('tn-cr-zq')
      const C = fake.conns.at(-1)
      await h.waitRows(idC, /Last login: Sat Dec/, 15000, 'the CR host sign-in')
      tn.enterCr = Buffer.from(C.wire).toString('hex').includes(hex(USER) + '0d' + hex(PASS) + '0d')
      // A wrong password is tried once, never again.
      const idW = await h.openHost('tn-wrong-zq')
      const W = fake.conns.at(-1)
      await h.waitRows(idW, /Login incorrect/, 15000, 'the refusal')
      await sleep(2000)
      tn.wrongOnce = W.attempts.length === 1 && !W.attempts[0].ok && (await h.tabInfo()).find((x) => x.id === idW)?.connected === true
      // No credentials: nothing is typed.
      const idN = await h.openHost('tn-none-zq')
      const N = fake.conns.at(-1)
      await h.waitRows(idN, /box login:/, 15000, 'the login prompt')
      await sleep(1500)
      tn.noneTypesNothing = N.typed.length === 0 && N.attempts.length === 0
      await h.closeTabById(idN)
      await h.closeTabById(idW)
      await h.closeTabById(idC)

      // ------------------------------------------------------------ 4. typing in several tabs reaches both servers
      await js(`document.querySelector('#multi').click()`)
      await sleep(300)
      await js(`(() => { for (const tab of document.querySelectorAll('#tabs .tab')) { const box = tab.querySelector('.multi-box'); const mine = ${q([idA, idP])}.includes(tab.dataset.sessionId); if (box && box.checked !== mine) { box.checked = mine; box.dispatchEvent(new Event('change', { bubbles: true })) } } })()`)
      await sleep(200)
      await h.activate(idA)
      await sleep(300)
      await h.focusTerm(idA)
      await h.typeKeys(wc, 'zqmulti')
      h.pressEnter(wc)
      await waitFor(() => A.shellLines.includes('zqmulti') && P.shellLines.includes('zqmulti'), 10000, 'the line at both servers')
      tn.multi = true
      await js(`document.querySelector('#multi').click()`)
      await sleep(300)
      await h.closeTabById(idP)

      // ------------------------------------------------------------ 5. moving the tab to another window keeps the connection
      const connsBefore = fake.conns.length
      await h.tabMenu(idA)
      if (!(await h.clickMenu('Move to new window'))) throw new Error('no "Move to new window" item')
      await waitFor(() => tabWindows().length === 2, 10000, 'the detached window')
      const w2 = tabWindows().find((w) => w !== win).webContents
      await waitFor(async () => /you said: zqtype/.test(await h.rows(idA, w2).catch(() => '')), 15000, 'the moved tab to show its old output')
      await h.send(idA, 'echo moved-zq\r', w2)
      await h.waitRows(idA, /you said: echo moved-zq/, 10000, 'output after the move', w2)
      tn.moveKeeps = fake.conns.length === connsBefore && A.shellLines.includes('echo moved-zq')
      await h.tabMenu(idA, w2)
      if (!(await h.clickMenu('Move to main window', w2))) throw new Error('no "Move to main window" item')
      await waitFor(() => tabWindows().length === 1, 10000, 'the detached window to close')
      await h.waitRows(idA, /you said: echo moved-zq/, 10000, 'the tab back in the main window')

      // ------------------------------------------------------------ 6. the server hangs up; Reconnect (Enter)
      await h.focusTerm(idA)
      await h.typeKeys(wc, 'bye')
      h.pressEnter(wc)
      await h.closedTab(idA)
      await h.waitRows(idA, /The host closed the connection\./, 8000, 'the disconnect message')
      await h.waitRows(idA, /Press Enter to reconnect/, 8000, 'the reconnect hint')
      tn.disconnectMessage = true
      const loginsBefore = fake.logins.length
      await h.focusTerm(idA)
      h.pressEnter(wc)
      await h.connected(idA)
      await waitFor(() => fake.logins.length === loginsBefore + 1 && fake.logins.at(-1).ok, 15000, 'the sign-in after Reconnect')
      tn.reconnect = fake.conns.length === connsBefore + 1
      // The menu's Reconnect only works on a closed tab.
      await h.send(idA, 'bye\r')
      await h.closedTab(idA)
      await h.tabMenu(idA)
      tn.menuReconnect = (await h.menuLabels()).includes('Reconnect') && (await h.clickMenu('Reconnect'))
      await h.connected(idA)

      // ------------------------------------------------------------ 7. a refused connection says so
      const idR = await h.openHost('tn-refused-zq', false)
      await h.closedTab(idR)
      await h.waitRows(idR, /The connection was refused/, 8000, 'the refusal text')
      tn.refused = true
      await h.closeTabById(idR)

      // ------------------------------------------------------------ 8. quick connect: telnet://host:port
      await js(`(() => { const f = document.querySelector('#host-filter'); f.value = ${q(`telnet://127.0.0.1:${fake.port}`)}; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await sleep(300)
      tn.quickHint = (await js(`document.querySelector('#quick-hint').textContent`)) === `Enter: connect to 127.0.0.1:${fake.port} (TELNET)`
      const quickIds = await h.tabsAfter(() => js(`document.querySelector('#host-filter').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`))
      await h.connected(quickIds[0])
      const Q = fake.conns.at(-1)
      await h.waitRows(quickIds[0], /box login:/, 15000, 'the login prompt of the quick tab')
      await sleep(800)
      tn.quick = Q.typed.length === 0
      await h.tabMenu(quickIds[0])
      tn.quickSaveAs = (await h.menuLabels()).includes('Save as host…')
      await h.closeMenu()
      await h.closeTabById(quickIds[0])
      await js(`(() => { const f = document.querySelector('#host-filter'); f.value = ''; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)

      // ------------------------------------------------------------ 9. logging
      await h.setLogFolder(logDir)
      const idL = await h.openHost('tn-log-zq')
      await h.waitRows(idL, /Last login: Sat Dec/, 15000, 'the log tab sign-in')
      await sleep(500)
      tn.recMarker = await js(`!document.querySelector('.tab[data-session-id=${q(idL)}] .rec')?.hidden`)
      await h.closeTabById(idL)
      await sleep(800)
      const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir) : []
      const logText = logs.length ? fs.readFileSync(path.join(logDir, logs[0]), 'utf8') : ''
      tn.logFile = logs.length === 1 && /^# TermBridge log of tn-log-zq \(telnet:\/\/127\.0\.0\.1:\d+\)/.test(logText) && /Last login: Sat Dec/.test(logText) && !logText.includes(PASS)
      await h.setLogFolder('')

      // ------------------------------------------------------------ 10. the event log: fixed words only
      await h.closeTabById(idA)
      await sleep(500)
      // Only what this section added: earlier sections have their own lines (and addresses).
      const events = (await h.events()).filter((e) => !eventsBefore.has(evKey(e)))
      const telnetLines = events.filter((e) => e.source === 'telnet').map((e) => e.message)
      const text = events.map((e) => `${e.source}: ${e.message}`).join('\n')
      const filesNow = h.logFilesText()
      const files = filesNow.startsWith(filesBefore) ? filesNow.slice(filesBefore.length) : filesNow
      tn.eventsStarted = telnetLines.filter((m) => m === 'Telnet session started').length >= 6 && telnetLines.filter((m) => m === 'Telnet session ended').length >= 6
      tn.eventsFailed = telnetLines.includes('Telnet connection failed (refused)')
      tn.eventsFixed = telnetLines.every((m) => /^Telnet (session started|session ended|connection failed \((refused|timeout|not found|unreachable|reset|other)\)|connection lost \((refused|timeout|not found|unreachable|reset|other)\))$/.test(m))
      tn.eventAfterLogin = events.some((e) => e.message === 'Ran the after-login command in a Telnet session')
      tn.eventLogging = events.some((e) => e.message === 'Logging a Telnet session to a file') && events.some((e) => e.message === 'Stopped logging a Telnet session')
      const secrets = ['127.0.0.1', String(fake.port), String(closedPort), USER, PUSER, PASS, PPASS, 'wrong-zq', 'tn-box-zq', 'tn-prof', 'tn-cr-zq', 'tn-wrong', 'tn-none', 'tn-log-zq', 'tn-refused', 'zqtype', 'zqmulti', 'after-login-zq', 'zq-snippet-ran', 'moved-zq', 'Last login', 'telnet://', logDir]
      tn.leaks = secrets.filter((s) => text.includes(s) || files.includes(s))
      tn.privateEvents = tn.leaks.length === 0
      tn.noHelperLeft = true
      tn.ok = !!(tn.editorShows && tn.editorHides && tn.defaultPort && tn.warning && tn.enterDefault && tn.saved && tn.listAddress && tn.badPortStaysOpen && tn.signedIn && tn.enterCrLf && tn.once && tn.ttype && tn.optionsAnswered && tn.nawsFirst && tn.afterLoginAfterSignIn && tn.typing && tn.naws255 && tn.nawsResize && tn.ffUp && tn.ffDown && tn.snippet && tn.menu && tn.noFilePanel && tn.filesButtonOff && tn.record && tn.profile && tn.enterCrNul && tn.enterCr && tn.wrongOnce && tn.noneTypesNothing && tn.multi && tn.moveKeeps && tn.disconnectMessage && tn.reconnect && tn.menuReconnect && tn.refused && tn.quickHint && tn.quick && tn.quickSaveAs && tn.recMarker && tn.logFile && tn.eventsStarted && tn.eventsFailed && tn.eventsFixed && tn.eventAfterLogin && tn.eventLogging && tn.privateEvents)
    } catch (err) {
      tn.error = String(err.message ?? err)
    } finally {
      try {
        await js(`window.api.saveSnippets(${q(snippetsBefore)})`)
        if (profileId) await js(`window.api.deleteProfile(${q(profileId)})`)
        for (const x of (await h.tabInfo()).filter((x) => !tabs0.includes(x.id))) await h.closeTabById(x.id)
        for (const name of ['tn-box-zq', 'tn-prof-host-zq', 'tn-cr-zq', 'tn-wrong-zq', 'tn-none-zq', 'tn-log-zq', 'tn-refused-zq']) {
          const host = await h.hostByName(name)
          if (host) await js(`window.api.deleteHost(${q(host.id)})`)
        }
        await h.setLogFolder('')
        await h.refreshHosts()
      } catch {
        // Cleaning up must not hide the result.
      }
      fake.closeAll()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
    return tn
  },

  async serial(t) {
    const { wc, js, waitFor, sleep, fs, path, os } = t
    const h = helpers(t)
    const sr = { ok: false }
    const evKey = (e) => `${e.time}|${e.source}|${e.message}`
    const eventsBefore = new Set((await h.events()).map(evKey))
    const filesBefore = h.logFilesText()
    const sentOf = (rec) => rec.lines.filter((l) => l.startsWith('data ')).map((l) => l.slice(5)).join('')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-serialtest-'))
    const logDir = path.join(tmp, 'logs')
    const records = () => globalThis.__termbridgeSerials ?? []
    const tabs0 = (await h.tabInfo()).map((x) => x.id)
    try {
      sr.loopbackMode = process.env.TERMBRIDGE_TEST_SERIAL === 'loopback'
      if (!sr.loopbackMode) throw new Error('TERMBRIDGE_TEST_SERIAL=loopback is not set: refusing to open real COM ports')

      // ------------------------------------------------------------ 1. the port list (the helper's fake list) and the editor
      const ports = await js(`window.api.serialPorts()`)
      sr.portList = JSON.stringify(ports) === JSON.stringify([{ name: 'COM91', label: 'Test serial port A' }, { name: 'COM92', label: 'Test serial port B' }, { name: 'COM93', label: 'USB Serial Port (test)' }])
      await h.openEditor('serial')
      await waitFor(() => js(`document.querySelector('#serial-port-list').options.length === 3`), 8000, 'the port list in the editor')
      sr.datalist = JSON.stringify(await js(`[...document.querySelector('#serial-port-list').options].map(o => o.value + '|' + o.label)`)) === JSON.stringify(['COM91|COM91 - Test serial port A', 'COM92|COM92 - Test serial port B', 'COM93|COM93 - USB Serial Port (test)'])
      const vis = await h.visible(['serialPort', 'serialBaud', 'serialDataBits', 'serialParity', 'serialStopBits', 'serialFlow', 'enterSerial', 'localEcho', 'host', 'port', 'username', 'password', 'profileId', 'enterTelnet', 'authType', 'jumpHostId', 'x11', 'shell', 'logSessions', 'loginCommand', 'tabTitle', 'name'])
      sr.editorShows = !!(vis.serialPort && vis.serialBaud && vis.serialDataBits && vis.serialParity && vis.serialStopBits && vis.serialFlow && vis.enterSerial && vis.localEcho && vis.logSessions && vis.loginCommand && vis.tabTitle && vis.name)
      sr.editorHides = !(vis.host || vis.port || vis.username || vis.password || vis.profileId || vis.enterTelnet || vis.authType || vis.jumpHostId || vis.x11 || vis.shell)
      sr.noWarning = await js(`!document.querySelector('#telnet-warning').getClientRects().length`)
      sr.baudList = (await js(`document.querySelector('#serial-baud-list').options.length`)) === 14
      sr.defaults = JSON.stringify(await js(`(() => { const f = document.querySelector('#host-form').elements; return [f.serialBaud.value, f.serialDataBits.value, f.serialParity.value, f.serialStopBits.value, f.serialFlow.value, f.enterSerial.value, f.localEcho.checked] })()`)) === JSON.stringify(['115200', '8', 'none', '1', 'none', 'cr', false])
      await h.shot('serial-host-editor')
      // Refusals: no port, a bad port, a bad speed, 1.5 stop bits with 8 data bits.
      await h.setFields({ name: 'ser-bad' })
      await h.submitEditor()
      sr.refuseEmpty = (await h.editorOpen()) && /Choose a COM port/.test(await h.editorError())
      await h.setFields({ serialPort: 'LPT1' })
      await h.submitEditor()
      sr.refuseBadPort = (await h.editorOpen()) && /COM port/.test(await h.editorError())
      await h.setFields({ serialPort: 'COM7', serialBaud: 'fast' })
      await h.submitEditor()
      sr.refuseBadSpeed = (await h.editorOpen()) && /speed/i.test(await h.editorError())
      await h.setFields({ serialBaud: '9600', serialStopBits: '1.5' })
      await h.submitEditor()
      sr.refuseStopBits = (await h.editorOpen()) && /1\.5 stop bits/.test(await h.editorError())
      // A good one: free text for the port ("com7": not in the list), 9600 7E2, RTS/CTS, LF, local echo.
      await h.setFields({ name: 'ser-box-zq', serialPort: 'com7', serialBaud: '9600', serialDataBits: '7', serialParity: 'even', serialStopBits: '2', serialFlow: 'rtscts', enterSerial: 'lf', localEcho: true, loginCommand: 'echo after-serial-zq' })
      await h.submitEditor()
      await waitFor(async () => !(await h.editorOpen()), 5000, 'the editor closing')
      await waitFor(() => js(`!!(${h.rowOf('ser-box-zq')})`), 5000, 'the COM port host in the list')
      const saved = await h.hostByName('ser-box-zq')
      sr.saved = saved?.protocol === 'serial' && JSON.stringify(saved.serial) === JSON.stringify({ port: 'COM7', baud: 9600, dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts' }) && saved.enter === 'lf' && saved.localEcho === true && saved.host === 'serial' && saved.port === 0 && saved.username === '' && !saved.hasPassword
      sr.listAddress = (await js(`(${h.rowOf('ser-box-zq')}).querySelector('.addr')?.textContent`)) === 'COM7 9600 7E2'
      // Editing it again shows the saved settings.
      await js(`(${h.rowOf('ser-box-zq')}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 200 }))`)
      await waitFor(async () => (await h.menuLabels()).length > 0, 5000, 'the host menu')
      const hostMenu = await h.menuLabels()
      sr.hostMenuNoProfile = !hostMenu.some((l) => /Password profile/.test(l))
      await h.clickMenu('Edit…')
      await waitFor(() => h.editorOpen(), 5000, 'the editor on a COM host')
      await sleep(400)
      sr.editorReads = JSON.stringify(await js(`(() => { const f = document.querySelector('#host-form').elements; return [f.serialPort.value, f.serialBaud.value, f.serialDataBits.value, f.serialParity.value, f.serialStopBits.value, f.serialFlow.value, f.enterSerial.value, f.localEcho.checked, f.protocol.value] })()`)) === JSON.stringify(['COM7', '9600', '7', 'even', '2', 'rtscts', 'lf', true, 'serial'])
      await h.cancelEditor()
      await h.saveHost({ protocol: 'serial', name: 'ser-plain-zq', serial: { port: 'COM8', baud: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' }, enter: 'cr' })
      await h.saveHost({ protocol: 'serial', name: 'ser-busy-zq', serial: { port: 'COM98', baud: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' } })
      await h.saveHost({ protocol: 'serial', name: 'ser-missing-zq', serial: { port: 'COM99', baud: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' } })
      await h.saveHost({ protocol: 'serial', name: 'ser-log-zq', serial: { port: 'COM10', baud: 57600, dataBits: 8, parity: 'odd', stopBits: 1, flow: 'xonxoff' }, logSessions: true })
      sr.apiRefuses = !(await js(`window.api.saveHost(${q({ protocol: 'serial', name: 'x', host: '', port: 0, username: '', authType: 'password', x11: false, serial: { port: '\\\\.\\pipe\\evil', baud: 9600, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' } })})`)).ok
      await h.refreshHosts()

      // ------------------------------------------------------------ 2. open it: settings reach the helper, bytes round trip
      const n0 = records().length
      const idS = await h.openHost('ser-box-zq')
      await waitFor(() => records().length === n0 + 1 && records()[n0].lines.some((l) => l.startsWith('opened ')), 8000, 'the helper to report the port open')
      const rec = records()[n0]
      sr.opened = rec.lines[0] === 'opened 9600 7E2 rtscts'
      sr.helperAlive = alive(rec.helper)
      await h.waitRows(idS, /Opening COM7/, 5000, 'the opening line')
      // The after-login line goes out first (typing before it would cancel it), with the Enter of the host.
      await waitFor(() => sentOf(rec).includes(hex('echo after-serial-zq') + '0a'), 15000, 'the after-login line at the port')
      sr.afterLogin = true
      // Enter is LF here, and the local echo shows what is typed (the loopback sends it back too).
      await h.focusTerm(idS)
      await h.typeKeys(wc, 'zqhello')
      h.pressEnter(wc)
      await waitFor(() => sentOf(rec).includes(hex('zqhello') + '0a'), 8000, 'the typed line at the port')
      sr.enterLf = sentOf(rec).includes(hex('zqhello') + '0a') && !sentOf(rec).includes('0d')
      // Typed one key at a time, the local echo and the loopback's own echo are both there: every letter twice.
      await h.waitRows(idS, /zzqqhheelllloo/, 8000, 'the echo')
      sr.localEcho = true
      // A binary byte (0xFF) is sent as it is, never doubled; text is UTF-8.
      await h.send(idS, '\xff', wc, true)
      await waitFor(() => rec.lines.includes('data ff'), 5000, 'the raw byte')
      sr.rawByte = true
      await h.send(idS, 'é€', wc, false)
      await waitFor(() => rec.lines.includes('data c3a9e282ac'), 5000, 'UTF-8 text')
      sr.utf8 = true

      // ------------------------------------------------------------ 3. the right-click menu: break, DTR, RTS, clear screen
      await h.termMenu(idS)
      await waitFor(async () => (await h.menuLabels()).length > 0, 5000, 'the terminal menu')
      const menu = await h.menuLabels()
      sr.menu = menu.includes('Send Break (250 ms)') && menu.includes('Turn DTR off') && menu.includes('Turn RTS off') && menu.includes('Clear screen') && menu.includes('Forward a port… [disabled]') && menu.includes('Reconnect [disabled]') && menu.includes('Start logging…')
      await h.shot('serial-tab-menu')
      await h.clickMenu('Send Break (250 ms)')
      await waitFor(() => rec.lines.includes('line break=1'), 5000, 'break on')
      const tBreak = Date.now()
      await waitFor(() => rec.lines.includes('line break=0'), 5000, 'break off')
      sr.break = rec.lines.indexOf('line break=1') < rec.lines.indexOf('line break=0') && Date.now() - tBreak < 2000
      await h.termMenu(idS)
      await h.clickMenu('Turn DTR off')
      await waitFor(() => rec.lines.includes('line dtr=0'), 5000, 'DTR off')
      await h.termMenu(idS)
      sr.dtrToggles = (await h.menuLabels()).includes('Turn DTR on')
      await h.clickMenu('Turn DTR on')
      await waitFor(() => rec.lines.includes('line dtr=1'), 5000, 'DTR on')
      // RTS belongs to the hardware here (RTS/CTS flow control): refused with a note.
      await h.termMenu(idS)
      await h.clickMenu('Turn RTS off')
      await waitFor(() => rec.lines.includes('line rts=locked'), 5000, 'the RTS answer')
      sr.rtsLocked = !rec.lines.includes('line rts=0')
      await h.termMenu(idS)
      await h.clickMenu('Clear screen')
      await sleep(300)
      sr.clearScreen = !/zzqq/.test(await h.rows(idS))
      // The palette offers the same for this tab.
      await h.focusTerm(idS)
      await h.paletteRun('send break com')
      await waitFor(() => rec.lines.filter((l) => l === 'line break=1').length === 2, 5000, 'the break from the palette')
      sr.palette = true

      // ------------------------------------------------------------ 4. the device is unplugged: the message, then Reconnect with Enter
      rec.unplug()
      await h.closedTab(idS)
      await h.waitRows(idS, /\[Port closed: device removed\]/, 8000, 'the removal message')
      await h.waitRows(idS, /Press Enter to reconnect/, 8000, 'the reconnect hint')
      sr.removed = true
      await waitFor(() => !alive(rec.helper), 8000, 'the helper to end')
      sr.helperEnded = true
      await h.focusTerm(idS)
      h.pressEnter(wc)
      await h.connected(idS)
      const recBox = records().at(-1)
      sr.reconnected = records().length === n0 + 2 && recBox.lines[0] === 'opened 9600 7E2 rtscts'
      await h.shot('serial-tab-reconnected')

      // ------------------------------------------------------------ 5. the other kinds of failure
      const idB = await h.openHost('ser-busy-zq', false)
      await h.closedTab(idB)
      await h.waitRows(idB, /COM98 is in use by another program\./, 8000, 'the busy message')
      sr.busy = true
      const idM = await h.openHost('ser-missing-zq', false)
      await h.closedTab(idM)
      await h.waitRows(idM, /COM99 was not found\. Is the device plugged in\?/, 8000, 'the missing message')
      sr.missing = true
      for (const id of [idB, idM]) await h.closeTabById(id)

      // ------------------------------------------------------------ 6. plain defaults: CR, no local echo; the session record; closing ends the helper
      const idPlain = await h.openHost('ser-plain-zq')
      const recP = records().at(-1)
      sr.plainOpened = recP.lines[0] === 'opened 115200 8N1 none'
      await h.send(idPlain, 'ab\r')
      await waitFor(() => sentOf(recP).includes(hex('ab') + '0d'), 5000, 'CR at the port')
      sr.enterCr = true
      await h.waitRows(idPlain, /ab/, 5000, 'the loopback echo')
      sr.noLocalEcho = (await h.rows(idPlain)).split('ab').length - 1 === 1
      await h.termMenu(idPlain)
      await h.clickMenu('Turn RTS off')
      await waitFor(() => recP.lines.includes('line rts=0'), 5000, 'RTS off (no hardware flow control)')
      sr.rtsToggles = true
      const entry = await h.recordedTab((await h.hostByName('ser-plain-zq')).id)
      sr.record = entry?.protocol === 'serial'
      // Typing in several tabs: the two COM tabs get one line.
      await js(`document.querySelector('#multi').click()`)
      await sleep(300)
      await js(`(() => { for (const tab of document.querySelectorAll('#tabs .tab')) { const box = tab.querySelector('.multi-box'); const mine = ${q([idS, idPlain])}.includes(tab.dataset.sessionId); if (box && box.checked !== mine) { box.checked = mine; box.dispatchEvent(new Event('change', { bubbles: true })) } } })()`)
      await sleep(200)
      await h.activate(idPlain)
      await sleep(300)
      await h.focusTerm(idPlain)
      await h.typeKeys(wc, 'zqmulti')
      await waitFor(() => sentOf(recP).includes(hex('zqmulti')), 8000, 'typing at the first port')
      await waitFor(() => sentOf(recBox).includes(hex('zqmulti')), 8000, 'typing at the second port')
      sr.multi = true
      await js(`document.querySelector('#multi').click()`)
      await sleep(300)
      // Logging to a temp folder, set like a user would.
      await h.setLogFolder(logDir)
      const idLog = await h.openHost('ser-log-zq')
      const recL = records().at(-1)
      sr.logOpened = recL.lines[0] === 'opened 57600 8O1 xonxoff'
      await h.send(idLog, 'zqlogged\r')
      await h.waitRows(idLog, /zqlogged/, 5000, 'output to log')
      await sleep(500)
      await h.closeTabById(idLog)
      await sleep(800)
      const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir) : []
      const logText = logs.length ? fs.readFileSync(path.join(logDir, logs[0]), 'utf8') : ''
      sr.logFile = logs.length === 1 && /^# TermBridge log of ser-log-zq \(COM10 57600 8O1\)/.test(logText) && /zqlogged/.test(logText)
      await h.setLogFolder('')
      await waitFor(() => !alive(recL.helper), 8000, 'the helper of the closed tab to end')
      // Closing a tab ends its helper: all of them, by pid.
      const live = records().filter((r) => alive(r.helper))
      for (const id of [idS, idPlain]) await h.closeTabById(id)
      await waitFor(() => live.every((r) => !alive(r.helper)), 10000, 'every helper to end')
      sr.closingEnds = true

      // ------------------------------------------------------------ 7. the event log: fixed words only
      await sleep(500)
      const events = (await h.events()).filter((e) => !eventsBefore.has(evKey(e)))
      const lines = events.filter((e) => e.source === 'serial').map((e) => e.message)
      const text = events.map((e) => `${e.source}: ${e.message}`).join('\n')
      const filesNow = h.logFilesText()
      const files = filesNow.startsWith(filesBefore) ? filesNow.slice(filesBefore.length) : filesNow
      sr.eventsOpened = lines.includes('Serial port opened (9600 7E2)') && lines.includes('Serial port opened (115200 8N1)') && lines.includes('Serial port opened (57600 8O1)')
      sr.eventsClosed = lines.includes('Serial port closed (device removed)') && lines.includes('Serial port closed')
      sr.eventsFailed = lines.includes('Serial port could not be opened (busy)') && lines.includes('Serial port could not be opened (missing)')
      sr.eventsFixed = lines.every((m) => /^Serial port (opened \(\d+ [5-8][NOEMS](1|1\.5|2)\)|closed( \(device removed\))?|stopped|could not be opened \((busy|missing|settings|other)\))$/.test(m))
      sr.eventAfterLogin = events.some((e) => e.message === 'Ran the after-login command in a serial session')
      sr.eventLogging = events.some((e) => e.message === 'Logging a serial session to a file') && events.some((e) => e.message === 'Stopped logging a serial session')
      const secrets = ['COM7', 'COM8', 'COM10', 'COM98', 'COM99', 'COM91', 'ser-box', 'ser-plain', 'ser-busy', 'ser-missing', 'ser-log', 'zqhello', 'zqlogged', 'zqmulti', 'after-serial-zq', logDir]
      sr.leaks = secrets.filter((s) => text.includes(s) || files.includes(s))
      sr.privateEvents = sr.leaks.length === 0
      sr.ok = !!(sr.portList && sr.datalist && sr.editorShows && sr.editorHides && sr.noWarning && sr.baudList && sr.defaults && sr.refuseEmpty && sr.refuseBadPort && sr.refuseBadSpeed && sr.refuseStopBits && sr.saved && sr.listAddress && sr.hostMenuNoProfile && sr.editorReads && sr.apiRefuses && sr.opened && sr.helperAlive && sr.enterLf && sr.localEcho && sr.afterLogin && sr.rawByte && sr.utf8 && sr.menu && sr.break && sr.rtsLocked && sr.dtrToggles && sr.clearScreen && sr.palette && sr.removed && sr.helperEnded && sr.reconnected && sr.busy && sr.missing && sr.plainOpened && sr.enterCr && sr.noLocalEcho && sr.rtsToggles && sr.record && sr.multi && sr.logOpened && sr.logFile && sr.closingEnds && sr.eventsOpened && sr.eventsClosed && sr.eventsFailed && sr.eventsFixed && sr.eventAfterLogin && sr.eventLogging && sr.privateEvents)
    } catch (err) {
      sr.error = String(err.message ?? err)
    } finally {
      try {
        for (const x of (await h.tabInfo()).filter((x) => !tabs0.includes(x.id))) await h.closeTabById(x.id)
        for (const name of ['ser-box-zq', 'ser-plain-zq', 'ser-busy-zq', 'ser-missing-zq', 'ser-log-zq']) {
          const host = await h.hostByName(name)
          if (host) await js(`window.api.deleteHost(${q(host.id)})`)
        }
        await h.setLogFolder('')
        await h.refreshHosts()
      } catch {
        // Cleaning up must not hide the result.
      }
      fs.rmSync(tmp, { recursive: true, force: true })
    }
    return sr
  }
}
