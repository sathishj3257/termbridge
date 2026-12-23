// End-to-end smoke test. Run with `npm run smoke`.
// Starts a fake SSH server on 127.0.0.1, launches the built app against a throwaway profile,
// connects through the real UI and checks: shell output, key pass-through (Ctrl+A),
// copy-on-select, and an X11 handshake through the forwarded channel to the local X server.
const { app, BrowserWindow, clipboard, dialog, ipcMain, screen, shell } = require('electron')

// Keep drawing while Windows is locked or the window is covered. Otherwise Chromium stops
// painting, the terminal never shows the greeting although the data arrived, and the run
// fails with "timed out waiting for shell output". That was the long-standing flaky failure
// (found 17 Nov 2026: it happened whenever the PC locked during a run).
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Server, utils } = require('ssh2')
const net = require('node:net')
const http = require('node:http')

const PORT = 22022
const GREETING = 'hello from fake shell'
// Edit locally must never open a real editor during tests: the app records instead.
process.env.TERMBRIDGE_TEST_EDITOR = 'record'
// Timers must never show a real notification, play a sound or flash the real taskbar during tests: notifications are recorded
// (globalThis.__termbridgeNotifications), the page counts its beeps instead of playing them, flashFrame is replaced by a recorder,
// and "Snooze" waits 1.5 s instead of 5 minutes.
process.env.TERMBRIDGE_TEST_NOTIFY = 'record'
process.env.TERMBRIDGE_TEST_MUTE = '1'
process.env.TERMBRIDGE_TEST_SNOOZE_MS = '1500'
// Local terminals record the process ids of every shell they start, so the test can check that closing a tab ends the whole tree.
process.env.TERMBRIDGE_TEST_PTY = 'record'
// COM port tabs never open a real port in tests: serialhost.exe uses an in-memory loopback (and a fake port list), and every helper is recorded.
process.env.TERMBRIDGE_TEST_SERIAL = 'loopback'
// The mRemoteNG import (0.32.0) never looks at the real mRemoteNG file or opens a real dialog.
process.env.TERMBRIDGE_TEST_MRNG_FILE = ''
process.env.TERMBRIDGE_TEST_MRNG_PICK = ''
const flashCalls = []
BrowserWindow.prototype.flashFrame = function (on) {
  flashCalls.push(on)
}
// Set by the timers section, run by the detach section while a detached window is open.
let tmProbe = null
// Set by the terminal colours section, run by the detach section too: a detached window follows a global colour change.
let lookProbe = null
// Set by the toolbar size section: a detached window follows a change of toolbar size, icon size and menu font.
let chromeProbe = null
// Set by the focus section: in a detached window a tab click, a click on the edge of a pane and closing Settings leave the keyboard in the terminal.
let focusProbe = null
// Set by the dock section: in a detached window the file panel follows the saved side and its own menu saves one for everyone.
let dockProbe = null
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-smoke-'))
app.setPath('userData', profile)
// Video recordings (0.29.0) go to a temp folder, never to the real Videos folder; "Show in folder" and "Open" are recorded, never performed.
process.env.TERMBRIDGE_TEST_RECORD_DIR = path.join(profile, 'recordings-default')
process.env.TERMBRIDGE_TEST_RECORD_OPEN = 'record'
const realRecordFolder = path.join(app.getPath('videos'), 'TermBridge Recordings')
// The weekly timesheet must never touch the real Documents folder: the default folder is a temp folder from the start (before any timer runs),
// work shorter than a minute is written too, and the Friday reminder is shown once at start (recorded by TERMBRIDGE_TEST_NOTIFY, never displayed).
// The real default folder is looked at before and after: nothing may appear in it.
const tsDefault = path.join(profile, 'timesheets-default')
process.env.TERMBRIDGE_TEST_TIMESHEET_FOLDER = tsDefault
process.env.TERMBRIDGE_TEST_MIN_SEGMENT_MS = '0'
process.env.TERMBRIDGE_TEST_REMINDER_NOW = '1'
const realTimesheetFolder = path.join(app.getPath('documents'), 'TermBridge timesheets')
const realTimesheetList = () => (fs.existsSync(realTimesheetFolder) ? fs.readdirSync(realTimesheetFolder).sort() : null)
const realTimesheetBefore = realTimesheetList()

const results = { connected: false, pty: null, x11Requested: false, x11Reply: null, ctrlA: false, typed: false, copied: null, tcpip: [] }
let received = Buffer.alloc(0)
// When each piece of input reached the server: the end offset in `received` and the time (the macro test measures pauses).
const rxLog = []
let shellStream
let lastCopy = null
// What the fake server saw of window-change and signal requests (columns, signal names).
const winChanges = []
// The same with the rows too: { cols, rows } of every window-change request.
const winInfos = []
const signals = []

const { spawn } = require('node:child_process')
const SFTP_SERVER = 'C:\\Program Files\\Git\\usr\\lib\\ssh\\sftp-server.exe'
const remoteDir = path.join(profile, 'remote')
const downloadDir = path.join(profile, 'downloads')
fs.mkdirSync(path.join(remoteDir, 'sub'), { recursive: true })
fs.mkdirSync(downloadDir)
fs.writeFileSync(path.join(remoteDir, 'remote.txt'), 'remote file')
fs.writeFileSync(path.join(remoteDir, 'sub', 'inner.txt'), 'inner file')

function x11Setup(cookieHex) {
  const name = Buffer.from('MIT-MAGIC-COOKIE-1')
  const data = Buffer.from(String(cookieHex), 'hex')
  const pad = (n) => (4 - (n % 4)) % 4
  const head = Buffer.alloc(12)
  head[0] = 0x6c // little-endian
  head.writeUInt16LE(11, 2)
  head.writeUInt16LE(0, 4)
  head.writeUInt16LE(name.length, 6)
  head.writeUInt16LE(data.length, 8)
  return Buffer.concat([head, name, Buffer.alloc(pad(name.length)), data, Buffer.alloc(pad(data.length))])
}

// Key generation now and then yields a key the parser rejects, so try until one parses.
let hostKey
do hostKey = utils.generateKeyPairSync('ed25519')
while (utils.parseKey(hostKey.private) instanceof Error)
let lastClient // the newest SSH client, so a test can drop its connection
// How many SSH connections and shells the fake server has seen: moving a tab to another window must add none.
let connCount = 0
let shellCount = 0
// Every shell the server opened, in order: what each one received (latin1) and when each piece arrived. The typing-in-several-tabs
// and after-login sections read their own shells from here (a tab's shell is told apart by the order it was opened in).
const shells = []
// The logins the fake server accepts ("user:password"), and every password login it was offered, in order (the password-profile section
// adds and removes its own logins; everything else signs in as tester / secret).
const acceptedLogins = new Set(['tester:secret'])
const authAttempts = []
// SFTP faults for the "save errors" tests (0.26.0). The real sftp-server does the work; this layer looks at each request and, while a fault
// is switched on, answers it with an error instead of passing it on (so what the real server has seen stays what a real failing server would
// have seen: a write that fails half way leaves what was written before it).
//   denyOpen: RegExp   opening a path that matches it for writing is refused: permission denied (3)
//   denyTemp: true     opening the app's temporary files (.name.tb-xxxx.tmp) is refused: the folder is not writable (3)
//   readOnly: true     every open for writing is refused: read-only file system (12)
//   noSpaceAfter: N    a write that would take one file past N bytes is refused with noSpaceCode (14 by default; 4 is the plain "Failure")
//   noPosixRename: true  the posix-rename extension is answered "unsupported" (8): the app has to use a plain rename
// `log` lists what was asked: { op: 'open' | 'rename' | 'ext', ... }.
const sftpFault = { denyOpen: null, denyTemp: false, readOnly: false, noSpaceAfter: -1, noSpaceCode: 14, noPosixRename: false, log: [] }
function sftpProxy(channel, proc) {
  const str = (buf, off) => {
    const n = buf.readUInt32BE(off)
    return [buf.subarray(off + 4, off + 4 + n), off + 4 + n]
  }
  const status = (id, code, text) => {
    const m = Buffer.from(text)
    const b = Buffer.alloc(4 + 1 + 4 + 4 + 4 + m.length + 4)
    b.writeUInt32BE(b.length - 4, 0)
    b[4] = 101
    b.writeUInt32BE(id, 5)
    b.writeUInt32BE(code, 9)
    b.writeUInt32BE(m.length, 13)
    m.copy(b, 17)
    channel.write(b)
  }
  const written = new Map() // handle -> bytes written through it
  const decide = (pkt) => {
    const type = pkt[4]
    if (type === 1) return true
    const id = pkt.readUInt32BE(5)
    if (type === 3) {
      const [p, off] = str(pkt, 9)
      const file = p.toString('utf8')
      const flags = pkt.readUInt32BE(off)
      const forWrite = (flags & 2) !== 0
      sftpFault.log.push({ op: 'open', path: file, flags })
      if (forWrite && sftpFault.denyOpen && sftpFault.denyOpen.test(file)) return void status(id, 3, 'Permission denied')
      if (forWrite && sftpFault.denyTemp && /\.tb-[0-9a-f]+\.tmp$/.test(file)) return void status(id, 3, 'Permission denied')
      if (forWrite && sftpFault.readOnly) return void status(id, 12, 'Read-only file system')
    } else if (type === 4) {
      written.delete(str(pkt, 9)[0].toString('hex'))
    } else if (type === 6) {
      const [h, off] = str(pkt, 9)
      const len = str(pkt, off + 8)[0].length
      const key = h.toString('hex')
      const sofar = written.get(key) ?? 0
      if (sftpFault.noSpaceAfter >= 0 && sofar + len > sftpFault.noSpaceAfter) return void status(id, sftpFault.noSpaceCode, sftpFault.noSpaceCode === 4 ? 'Failure' : 'No space left on device')
      written.set(key, sofar + len)
    } else if (type === 18) {
      const [a, off] = str(pkt, 9)
      sftpFault.log.push({ op: 'rename', from: a.toString('utf8'), to: str(pkt, off)[0].toString('utf8') })
    } else if (type === 200) {
      const name = str(pkt, 9)[0].toString('utf8')
      sftpFault.log.push({ op: 'ext', name })
      if (name === 'posix-rename@openssh.com' && sftpFault.noPosixRename) return void status(id, 8, 'Operation unsupported')
    }
    return true
  }
  // Whole packets in both directions (the length in front of each), so a reply made here never lands in the middle of another.
  const frames = (onPacket) => {
    let buf = Buffer.alloc(0)
    return (d) => {
      buf = Buffer.concat([buf, d])
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const n = 4 + buf.readUInt32BE(0)
        onPacket(buf.subarray(0, n))
        buf = buf.subarray(n)
      }
    }
  }
  channel.on('data', frames((pkt) => decide(pkt) && proc.stdin.write(pkt)))
  proc.stdout.on('data', frames((pkt) => channel.write(pkt)))
}
const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
  connCount++
  lastClient = client
  client.on('error', () => {})
  client.on('authentication', (ctx) => {
    if (ctx.method === 'password') authAttempts.push(`${ctx.username}:${ctx.password}`)
    if (ctx.method === 'password' && acceptedLogins.has(`${ctx.username}:${ctx.password}`)) ctx.accept()
    else ctx.reject(['password'])
  })
  // Port forwards (direct-tcpip). The "remote" is this same PC, so answer here instead of
  // connecting to the port: a real listener there would collide with the local forward.
  client.on('tcpip', (accept, _reject, info) => {
    results.tcpip.push({ destIP: info.destIP, destPort: info.destPort })
    const channel = accept()
    channel.on('error', () => {})
    channel.once('data', () => {
      const body = 'FORWARD-OK'
      channel.write(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`)
      channel.end()
    })
  })
  // Reverse forwards (tcpip-forward): listen on a real local port, as sshd would on the
  // remote host, and hand each connection to the app as a forwarded-tcpip channel.
  const reverse = []
  client.on('request', (accept, reject, name, info) => {
    if (name !== 'tcpip-forward') return reject && reject()
    const srv = net.createServer((sock) => {
      sock.on('error', () => {})
      client.forwardOut(info.bindAddr, srv.address().port, sock.remoteAddress, sock.remotePort, (err, ch) => {
        if (err) return sock.destroy()
        ch.on('error', () => {})
        sock.pipe(ch).pipe(sock)
      })
    })
    reverse.push(srv)
    srv.listen(0, '127.0.0.1', () => accept(srv.address().port))
  })
  client.on('close', () => reverse.forEach((srv) => srv.close()))
  client.on('ready', () => {
    client.on('session', (acceptSession) => {
      const session = acceptSession()
      let x11 = null
      session.on('pty', (accept, _reject, info) => {
        results.pty = { term: info.term, cols: info.cols, rows: info.rows }
        accept && accept()
      })
      session.on('x11', (accept, _reject, info) => {
        x11 = info
        results.x11Requested = true
        accept && accept()
      })
      session.on('window-change', (accept, _reject, info) => {
        winChanges.push(info.cols)
        winInfos.push({ cols: info.cols, rows: info.rows })
        accept && accept()
      })
      // The protocol gives signal requests no reply, so there may be no accept to call.
      session.on('signal', (accept, _reject, info) => {
        signals.push(info.name)
        accept && accept()
      })
      // Hand SFTP to a real sftp-server (Git for Windows ships one), rooted in a temp folder.
      session.on('subsystem', (accept, reject, info) => {
        if (info.name !== 'sftp' || !fs.existsSync(SFTP_SERVER)) return reject()
        const channel = accept()
        const proc = spawn(SFTP_SERVER, [], { cwd: remoteDir, stdio: ['pipe', 'pipe', 'ignore'] })
        sftpProxy(channel, proc)
        channel.on('close', () => proc.kill())
        proc.on('exit', () => channel.end())
      })
      session.on('exec', (accept, reject, info) => {
        if (info.command !== 'hostname') return reject()
        const stream = accept()
        stream.write(os.hostname() + '\n')
        stream.exit(0)
        stream.end()
      })
      session.on('shell', (accept) => {
        const stream = accept()
        shellCount++
        shellStream = stream
        const mine = { stream, t0: Date.now(), rx: '', chunks: [] }
        shells.push(mine)
        stream.write(`${GREETING}\r\n$ `)
        stream.on('data', (d) => {
          mine.rx += d.toString('latin1')
          mine.chunks.push({ t: Date.now(), s: d.toString('latin1') })
          received = Buffer.concat([received, d])
          rxLog.push({ end: received.length, t: Date.now() })
          stream.write(d)
        })
        if (x11) {
          client.x11('127.0.0.1', 4321, (err, xs) => {
            if (err) return void (results.x11Reply = `open failed: ${err.message}`)
            xs.once('data', (d) => (results.x11Reply = d[0] === 1 ? 'success' : `refused: ${d.toString('hex').slice(0,80)} | ${d.toString('latin1').slice(8,120)} | cookie ${typeof x11.cookie} len ${x11.cookie.length} proto ${x11.protocol}`))
            xs.on('close', () => (results.x11Reply ??= 'closed without reply'))
            xs.write(x11Setup(x11.cookie))
          })
        }
      })
    })
  })
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// The timer alarm pop-up is a window of its own (frameless, not resizable, always on top). The window checks below count tab windows only,
// so an alarm that is open at that moment cannot shift their indexes or counts.
const isAlarm = (w) => !w.isDestroyed() && (!w.isResizable() || /alarm\.html/.test(w.webContents.getURL()))
const tabWindows = () => BrowserWindow.getAllWindows().filter((w) => !isAlarm(w))

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${what}`)
}

// "Check for updates" must never reach the real GitHub in a test: the app is pointed at this local server (TERMBRIDGE_TEST_UPDATE_URL, set in run()).
// The automatic check at start is switched off (a negative delay); the update section runs the same check through a hook and chooses the answer by `upd.mode`.
const upd = { mode: 'same', hits: [], newVersion: '', newVersion2: '', notes: 'Fixed things.\r\nSecond line <img src=x onerror="alert(1)"> and <b>bold</b>.', releaseUrl: '', bump: null }
const updServer = http.createServer((req, res) => {
  upd.hits.push({ host: req.headers.host, ua: req.headers['user-agent'], auth: req.headers.authorization, accept: req.headers.accept, url: req.url })
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
  const release = (v, extra = {}) => ({ tag_name: `v${v}`, html_url: upd.releaseUrl, body: upd.notes, draft: false, prerelease: false, ...extra })
  switch (upd.mode) {
    case 'newer': return json(200, release(upd.newVersion))
    case 'newer2': return json(200, release(upd.newVersion2))
    case 'newer-evil': return json(200, release(upd.newVersion, { html_url: 'https://evil.example/download' }))
    case 'prerelease': return json(200, release(upd.newVersion, { prerelease: true }))
    case 'older': return json(200, release('0.0.1'))
    case '404': return json(404, { message: 'Not Found' })
    case '401': return json(401, { message: 'Bad credentials' })
    case '403': return json(403, { message: 'rate limit' })
    case 'garbage': return json(200, '<html>not json at all')
    case 'empty': return json(200, '{}')
    case 'drop': return void req.socket.destroy()
    default: return json(200, release(app.getVersion()))
  }
})

async function run() {
  await new Promise((r) => updServer.listen(0, '127.0.0.1', r))
  {
    const [maj, min] = app.getVersion().split('.').map(Number)
    upd.bump = (v) => `${v.split('.')[0]}.${Number(v.split('.')[1]) + 1}.0`
    upd.newVersion = `${maj}.${min + 1}.0`
    upd.releaseUrl = `https://github.com/sathishj3257/termbridge/releases/tag/v${upd.newVersion}`
    process.env.TERMBRIDGE_TEST_UPDATE_URL = `http://127.0.0.1:${updServer.address().port}/latest`
    process.env.TERMBRIDGE_TEST_UPDATE_DELAY_MS = '-1'
  }
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r))
  dialog.showMessageBox = async () => ({ response: 0 }) // accept the unknown host key
  require('../out/main/index.js')
  await app.whenReady()
  ipcMain.on('clipboard:write', (_e, text) => (lastCopy = text))
  await waitFor(() => BrowserWindow.getAllWindows().length > 0, 10000, 'window')
  const win = BrowserWindow.getAllWindows()[0]
  const wc = win.webContents
  const js = (code) => wc.executeJavaScript(code, true)
  await waitFor(() => !wc.isLoading(), 15000, 'page load')
  await waitFor(() => js('!!window.api'), 5000, 'preload api')

  await js(`window.api.saveHost({name:'smoke box',host:'127.0.0.1',port:${PORT},username:'tester',authType:'password',x11:true,password:'secret'})`)
  wc.reload()
  await sleep(500)
  await waitFor(() => js(`!!document.querySelector('#hosts li')`), 10000, 'host list')
  let sessionId
  const send = wc.send.bind(wc)
  // A timeline of the first connection, printed when it does not show up in time.
  const t0 = Date.now()
  const timeline = (results.timeline = [])
  const mark = (what) => timeline.length < 40 && timeline.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${what}`)
  let sawData = false
  // The session id of every output message the MAIN window was sent (a moved tab must stop getting them).
  const mainData = []
  wc.send = (channel, ...args) => {
    if (channel === 'ssh:data') mainData.push(String(args[0]))
    if (channel === 'ssh:status') mark(`status ${args[1]} ${args[2] ?? ''}`)
    if (channel === 'x:status') mark(`x ${args[0]?.state} ${args[0]?.message ?? ''}`)
    if (channel === 'ssh:data' && !sawData) {
      sawData = true
      mark(`first data ${JSON.stringify(String(args[1]).slice(0, 60))}`)
    }
    if (channel === 'ssh:status') sessionId = args[0]
    return send(channel, ...args)
  }
  await js(`document.querySelector('#hosts li').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`)
  server.on('connection', () => mark('ssh server: client connected'))
  mark('double-click sent')
  setTimeout(async () => {
    if (results.connected) return
    results.dom = await js(`JSON.stringify({panes:[...document.querySelectorAll('.term')].map(p=>p.className+' '+p.clientWidth+'x'+p.clientHeight), tabs:document.querySelector('#tabs').innerText, rows:(document.querySelector('.xterm-rows')?.textContent??'NONE').trim().slice(0,300), screen:document.querySelector('.xterm-screen')?.innerHTML.slice(0,300)})`).catch(String)
    if (process.env.SMOKE_SCREENSHOT) fs.writeFileSync(process.env.SMOKE_SCREENSHOT, (await wc.capturePage()).toPNG())
  }, 8000)
  await waitFor(() => js(`(document.querySelector('.xterm-rows')?.textContent ?? '').replace(/\\u00a0/g,' ').includes('${GREETING}')`), 40000, 'shell output')
  results.connected = true
  mark('greeting on screen')

  win.focus()
  wc.focus()
  await sleep(300)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'x' })
  wc.sendInputEvent({ type: 'char', keyCode: 'x' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'x' })
  await sleep(600)
  results.ctrlA = received.includes(0x01)
  results.typed = received.includes('x')

  // Copy-on-select. The checks watch what the app sends to the clipboard rather than the
  // system clipboard itself, which Windows blocks while the PC is locked.
  const row =await js(`(() => { const rows = [...document.querySelectorAll('.xterm-rows > div')]; const el = rows.find(r => r.textContent.replace(/\\u00a0/g,' ').includes('${GREETING}')); const b = el.getBoundingClientRect(); return {x:b.left,y:b.top,w:b.width,h:b.height} })()`)
  const y = Math.round(row.y + row.h / 2)
  const drag = async (mods, hoverAfter = false) => {
    lastCopy = null
    wc.sendInputEvent({ type: 'mouseDown', x: Math.round(row.x + 1), y, button: 'left', clickCount: 1, modifiers: mods })
    for (let i = 1; i <= 10; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(row.x + (row.w - 4) * (i / 10)), y, button: 'left', modifiers: [...mods, 'leftButtonDown'] })
      await sleep(20)
    }
    wc.sendInputEvent({ type: 'mouseUp', x: Math.round(row.x + row.w - 4), y, button: 'left', clickCount: 1, modifiers: mods })
    // The hand keeps moving straight after letting go, before the copy timer fires.
    if (hoverAfter) for (let i = 1; i <= 5; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(row.x + row.w / 2), y: y + 20 + i * 4, modifiers: [] })
      await sleep(10)
    }
    await sleep(600)
    return lastCopy
  }
  // No mouse reporting (plain shell, default GNU screen): plain drag and Shift+drag both copy.
  results.copiedPlainDrag = await drag([])
  results.copied = await drag(['shift'])

  // Remote app turns mouse reporting on (screen "mousetrack on", vim, htop):
  // a plain drag must go to the app and copy nothing; Shift+drag must still copy.
  shellStream.write('\x1b[?1002h\x1b[?1006h')
  await sleep(300)
  await js(`document.querySelector('.xterm-screen').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:${Math.round(row.x + 300)},clientY:${y + 60}}))`)
  await sleep(200)
  const before = received.length
  results.mouseModePlainDragCopied = await drag([])
  results.mouseModePlainDragSentToApp = received.subarray(before).includes('\x1b[<')
  results.mouseModeShiftDragCopied = await drag(['shift'])
  shellStream.write('\x1b[?1002l\x1b[?1006l')

  // Claude Code asks for every mouse move (1003). Moving the mouse after a Shift+drag must
  // neither lose the copy nor clear the selection, and the hover stays local meanwhile.
  shellStream.write('\x1b[?1003h\x1b[?1006h')
  await sleep(300)
  const beforeAny = received.length
  results.anyModeShiftDragCopied = await drag(['shift'], true)
  results.anyModeSelectionKept = await js(`document.querySelectorAll('.term.active .xterm-selection div').length > 0`)
  results.anyModeHoverHeld = !received.subarray(beforeAny).includes('\x1b[<')
  shellStream.write('\x1b[?1003l\x1b[?1006l')

  // OSC 52: a remote program (Claude Code, tmux) copies its own selection to the clipboard.
  // Both terminators (BEL and ST) are in use. A read request must be ignored.
  lastCopy = null
  shellStream.write('\x1b]52;c;' + Buffer.from('copied by claude ✓').toString('base64') + '\x07')
  await sleep(400)
  results.osc52Copied = lastCopy
  lastCopy = null
  shellStream.write('\x1b]52;;' + Buffer.from('second').toString('base64') + '\x1b\\')
  await sleep(400)
  results.osc52StCopied = lastCopy
  lastCopy = null
  shellStream.write('\x1b]52;c;?\x07')
  await sleep(300)
  results.osc52ReadIgnored = lastCopy === null && !received.includes('\x1b]52')

  if (results.x11Requested) await waitFor(() => results.x11Reply !== null, 20000, 'X11 reply').catch(() => {})
  results.xStatus = await js('window.api.xStatus()')

  if (fs.existsSync(SFTP_SERVER)) {
    const sftp = (results.sftp = { listed: false, uploaded: false, downloaded: false, deleted: false })
    const q = JSON.stringify
    await js(`document.querySelector('#toggle-files').click()`)
    await waitFor(() => js(`[...document.querySelectorAll('.term.active .files-list li')].some(li => li.textContent.includes('remote.txt'))`), 15000, 'SFTP listing')
    sftp.listed = true
    const cwd = await js(`document.querySelector('.term.active .files-bar input').value`)
    sftp.cwd = cwd

    const localFile = path.join(profile, 'upload-me.txt')
    fs.writeFileSync(localFile, 'uploaded')
    sftp.uploadResult = await js(`window.api.sftpUpload(${q(sessionId)}, ${q(cwd)}, [${q(localFile)}])`)
    const uploadedTo = path.join(remoteDir, 'upload-me.txt')
    sftp.uploaded = fs.existsSync(uploadedTo) && fs.readFileSync(uploadedTo, 'utf8') === 'uploaded'

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [downloadDir] })
    sftp.downloadResult = await js(`window.api.sftpDownload(${q(sessionId)}, ${q(cwd + '/sub')}, true)`)
    const got = path.join(downloadDir, 'sub', 'inner.txt')
    sftp.downloaded = fs.existsSync(got) && fs.readFileSync(got, 'utf8') === 'inner file'

    sftp.deleteResult = await js(`window.api.sftpDelete(${q(sessionId)}, ${q(cwd + '/upload-me.txt')}, false)`)
    sftp.deleted = !fs.existsSync(uploadedTo)
    await js(`document.querySelector('.term.active .files-bar button[title="Refresh"]').click()`)
    await sleep(800)

    // ---- Edit locally. Runs in a tab of its own, so closing it (which must delete the temp
    // copies) leaves the later checks alone. Nothing is opened: TERMBRIDGE_TEST_EDITOR=record
    // (set at the top) makes the app skip the editor and answer the conflict question from
    // TERMBRIDGE_TEST_CONFLICT. The test finds the local copy by the temp folder layout.
    const ed = (sftp.edit = { ok: false })
    const origSession = sessionId
    const origShell = shellStream // the fake server keeps only the newest shell: put the first one back afterwards
    const origTabs = await js(`document.querySelectorAll('.tab').length`)
    const boxes = []
    const prevBox = dialog.showMessageBox
    dialog.showMessageBox = async (...a) => (boxes.push(a.at(-1)), prevBox(...a))
    const BODY = { orig: 'zq-orig-body', keep: 'zq-keep-body', one: 'zq-save-one', server: 'zq-server-changed-longer', skipped: 'zq-local-skipped', over: 'zq-local-overwrite', unsent: 'zq-unsent-body' }
    fs.writeFileSync(path.join(remoteDir, 'edit-me.txt'), BODY.orig)
    fs.writeFileSync(path.join(remoteDir, 'edit-keep.txt'), BODY.keep)
    fs.writeFileSync(path.join(remoteDir, 'edit-re.txt'), 'zq-re-orig')
    fs.writeFileSync(path.join(remoteDir, 'edit-rf.txt'), 'zq-rf-v1')
    await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'smoke box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await js(`document.querySelectorAll('.tab').length`)) === origTabs + 1 && (await js(`document.querySelector('.tab.active .dot.connected') !== null`)), 30000, 'edit test tab')
    const editSession = sessionId
    await js(`document.querySelector('#toggle-files').click()`)
    await waitFor(() => js(`[...document.querySelectorAll('.term.active .files-list li')].some(li => li.textContent.includes('edit-keep.txt'))`), 15000, 'edit test listing')
    const rowFor = (name) => `[...document.querySelectorAll('.term.active .files-list li')].find(li => li.querySelector('.name').textContent === ${q(name)})`
    ed.pencil = await js(`!!${rowFor('edit-me.txt')}.querySelector('button[title="Edit locally"]')`)
    ed.folderHasNoPencil = await js(`!${rowFor('sub/')}.querySelector('button[title="Edit locally"]')`)
    const editRoot = path.join(os.tmpdir(), 'TermBridge-edit', editSession)
    const localsOf = (name) => {
      try {
        return fs.readdirSync(editRoot).map((d) => path.join(editRoot, d, name)).filter((p) => fs.existsSync(p))
      } catch {
        return []
      }
    }
    const events = () => js('window.api.eventLog()')
    const countEvents = async (re) => (await events()).filter((e) => e.source === 'edit' && re.test(e.message)).length
    const status = () => js(`document.querySelector('.term.active .files-status').textContent`)
    const remoteOf = (name) => path.join(remoteDir, name)
    // The way editors save: a temp file in the same folder, renamed over the original.
    const saveLikeEditor = (file, text) => {
      const tmp = file + '.tmp' + Math.random().toString(16).slice(2, 8)
      fs.writeFileSync(tmp, text)
      fs.renameSync(tmp, file)
    }

    // The event log never has file names or host names: the lines are fixed wording, so the checks count them before and after.
    const opened0 = await countEvents(/^Opened a remote file for editing$/)
    await js(`${rowFor('edit-me.txt')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`) // double-click edits
    await waitFor(() => localsOf('edit-me.txt').length === 1, 10000, 'local copy of edit-me.txt')
    const meLocal = localsOf('edit-me.txt')[0]
    ed.downloaded = fs.readFileSync(meLocal, 'utf8') === BODY.orig
    ed.openedEvent = (await countEvents(/^Opened a remote file for editing$/)) === opened0 + 1
    const uploads0 = await countEvents(/^Uploaded an edited file/)

    saveLikeEditor(meLocal, BODY.one)
    await waitFor(() => fs.readFileSync(remoteOf('edit-me.txt'), 'utf8') === BODY.one, 10000, 'upload of the saved file')
    await waitFor(async () => (await status()).startsWith('Uploaded edit-me.txt'), 5000, 'Uploaded status')
    ed.uploaded = true
    ed.status = await status()
    if (process.env.SMOKE_SHOTS) {
      fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
      // The row buttons only show on hover: park the mouse on the edited file's row.
      const rr = await js(`(() => { const b = ${rowFor('edit-me.txt')}.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 } })()`)
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(rr.x), y: Math.round(rr.y) })
      await sleep(300)
      fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'edit-local.png'), (await wc.capturePage()).toPNG())
    }

    // The same content again (an editor re-saving) must not upload a second time.
    const mtime1 = fs.statSync(remoteOf('edit-me.txt')).mtimeMs
    const uploads1 = await countEvents(/^Uploaded an edited file/)
    saveLikeEditor(meLocal, BODY.one)
    await sleep(1800)
    ed.noSecondUpload = fs.statSync(remoteOf('edit-me.txt')).mtimeMs === mtime1 && (await countEvents(/^Uploaded an edited file/)) === uploads1 && uploads1 === uploads0 + 1

    // The server copy changed meanwhile: "skip" leaves it alone, then "overwrite" replaces it.
    process.env.TERMBRIDGE_TEST_CONFLICT = 'skip'
    fs.writeFileSync(remoteOf('edit-me.txt'), BODY.server)
    fs.utimesSync(remoteOf('edit-me.txt'), new Date(Date.now() + 20000), new Date(Date.now() + 20000))
    saveLikeEditor(meLocal, BODY.skipped)
    await waitFor(async () => (await status()).includes('edit-me.txt not uploaded (changed on the server)'), 10000, 'conflict status')
    ed.conflictSkipKeepsServer = fs.readFileSync(remoteOf('edit-me.txt'), 'utf8') === BODY.server
    ed.conflictEvent = (await countEvents(/^An edited file changed on the server since it was opened/)) >= 1
    process.env.TERMBRIDGE_TEST_CONFLICT = 'overwrite'
    saveLikeEditor(meLocal, BODY.over)
    await waitFor(() => fs.readFileSync(remoteOf('edit-me.txt'), 'utf8') === BODY.over, 10000, 'overwrite upload')
    ed.conflictOverwrite = true

    // A second file via the pencil button; its last save never reaches the server.
    process.env.TERMBRIDGE_TEST_CONFLICT = 'skip'
    await js(`${rowFor('edit-keep.txt')}.querySelector('button[title="Edit locally"]').click()`)
    await waitFor(() => localsOf('edit-keep.txt').length === 1, 10000, 'local copy of edit-keep.txt')
    const keepLocal = localsOf('edit-keep.txt')[0]
    fs.writeFileSync(remoteOf('edit-keep.txt'), BODY.server)
    fs.utimesSync(remoteOf('edit-keep.txt'), new Date(Date.now() + 20000), new Date(Date.now() + 20000))
    saveLikeEditor(keepLocal, BODY.unsent)
    await waitFor(async () => (await status()).includes('edit-keep.txt not uploaded'), 10000, 'second conflict status')
    // Opening it again reuses the copy: the unsent edit must survive.
    await js(`${rowFor('edit-keep.txt')}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await sleep(800)
    ed.reuse = localsOf('edit-keep.txt').length === 1 && fs.readFileSync(keepLocal, 'utf8') === BODY.unsent

    // Opening a file that is already being edited looks at the server first (0.21.1).
    const rf = (ed.refresh = { ok: false })
    const rfRemote = remoteOf('edit-rf.txt')
    const serverWrite = (text, ahead) => {
      fs.writeFileSync(rfRemote, text)
      fs.utimesSync(rfRemote, new Date(Date.now() + ahead), new Date(Date.now() + ahead))
    }
    const openRf = () => js(`${rowFor('edit-rf.txt')}.querySelector('button[title="Edit locally"]').click()`)
    let rfUploadBase = 0
    let rfReloadBase = 0
    const rfUploads = async () => (await countEvents(/^Uploaded an edited file/)) - rfUploadBase
    const boxesBefore = boxes.length
    await openRf()
    await waitFor(() => localsOf('edit-rf.txt').length === 1, 10000, 'local copy of edit-rf.txt')
    const rfLocal = localsOf('edit-rf.txt')[0]
    rfUploadBase = await countEvents(/^Uploaded an edited file/)
    rfReloadBase = await countEvents(/^Reloaded an edited file from the server$/)
    // 1. The server changed, the local copy did not: the new version is downloaded to the same path and not uploaded back.
    serverWrite('zq-rf-v2-longer', 30000)
    const rfMtime2 = fs.statSync(rfRemote).mtimeMs
    await openRf()
    await waitFor(() => fs.readFileSync(rfLocal, 'utf8') === 'zq-rf-v2-longer', 10000, 'reloaded copy')
    await sleep(1800)
    rf.reloaded = localsOf('edit-rf.txt').length === 1 && localsOf('edit-rf.txt')[0] === rfLocal
    rf.noUploadBack = fs.readFileSync(rfRemote, 'utf8') === 'zq-rf-v2-longer' && fs.statSync(rfRemote).mtimeMs === rfMtime2 && (await rfUploads()) === 0
    rf.status = (await status()).includes('Reloaded edit-rf.txt from the server.')
    rf.noTempLeft = fs.readdirSync(path.dirname(rfLocal)).length === 1
    // 2. Nothing changed on the server: the local copy is not touched.
    const rfLocalMtime = fs.statSync(rfLocal).mtimeMs
    const reloads1 = (await countEvents(/^Reloaded an edited file from the server$/)) - rfReloadBase
    await openRf()
    await sleep(800)
    rf.unchangedNoDownload = fs.statSync(rfLocal).mtimeMs === rfLocalMtime && (await countEvents(/^Reloaded an edited file from the server$/)) - rfReloadBase === reloads1 && reloads1 === 1
    // 3. Local changes not uploaded yet, and the server changed again: asks; cancel / keep / server.
    process.env.TERMBRIDGE_TEST_CONFLICT = 'skip'
    serverWrite('zq-rf-v3-server', 40000)
    saveLikeEditor(rfLocal, 'zq-rf-mine')
    await waitFor(async () => (await status()).includes('edit-rf.txt not uploaded'), 10000, 'rf conflict status')
    process.env.TERMBRIDGE_TEST_EDIT_REFRESH = 'cancel'
    await openRf()
    await sleep(800)
    rf.cancel = fs.readFileSync(rfLocal, 'utf8') === 'zq-rf-mine' && fs.readFileSync(rfRemote, 'utf8') === 'zq-rf-v3-server'
    process.env.TERMBRIDGE_TEST_EDIT_REFRESH = 'keep'
    await openRf()
    await sleep(800)
    rf.keep = fs.readFileSync(rfLocal, 'utf8') === 'zq-rf-mine' && fs.readFileSync(rfRemote, 'utf8') === 'zq-rf-v3-server' && (await rfUploads()) === 0
    process.env.TERMBRIDGE_TEST_EDIT_REFRESH = 'server'
    await openRf()
    await waitFor(() => fs.readFileSync(rfLocal, 'utf8') === 'zq-rf-v3-server', 10000, 'server version chosen')
    await sleep(1800)
    rf.server = fs.readFileSync(rfRemote, 'utf8') === 'zq-rf-v3-server' && (await rfUploads()) === 0 && (await status()).includes('Reloaded edit-rf.txt from the server.')
    delete process.env.TERMBRIDGE_TEST_EDIT_REFRESH
    // 4. The file is gone from the server: a message, the local copy stays.
    fs.rmSync(rfRemote)
    await openRf()
    await waitFor(async () => (await status()).includes('edit-rf.txt is no longer on the server.'), 10000, 'gone message')
    rf.gone = fs.existsSync(rfLocal) && fs.readFileSync(rfLocal, 'utf8') === 'zq-rf-v3-server'
    rf.noDialog = boxes.length === boxesBefore
    rf.ok = !!(rf.reloaded && rf.noUploadBack && rf.status && rf.noTempLeft && rf.unchangedNoDownload && rf.cancel && rf.keep && rf.server && rf.gone && rf.noDialog)

    // Connection lost while editing: the save waits, and goes up after the tab reconnects (Enter).
    const rc = (ed.reconnect = { ok: false })
    await js(`${rowFor('edit-re.txt')}.querySelector('button[title="Edit locally"]').click()`)
    await waitFor(() => localsOf('edit-re.txt').length === 1, 10000, 'local copy of edit-re.txt')
    const reLocal = localsOf('edit-re.txt')[0]
    lastClient.end() // the server hangs up; the tab stays open
    await waitFor(() => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').includes('to reconnect')`), 15000, 'tab shows it is disconnected')
    saveLikeEditor(reLocal, 'zq-re-new')
    await waitFor(async () => (await status()).includes('edit-re.txt will upload when reconnected'), 10000, 'waiting status')
    await sleep(500)
    rc.waiting = fs.readFileSync(remoteOf('edit-re.txt'), 'utf8') === 'zq-re-orig'
    await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await waitFor(() => fs.readFileSync(remoteOf('edit-re.txt'), 'utf8') === 'zq-re-new', 20000, 'upload after reconnect')
    await waitFor(async () => (await status()).startsWith('Uploaded edit-re.txt'), 5000, 'Uploaded status after reconnect')
    rc.ok = rc.waiting

    // Saving must not damage the server's file, and a failure is a pop-up (0.26.0): scripts/save-errors-section.cjs.
    ed.saveErrors = await require('./save-errors-section.cjs').saveErrors({ js, waitFor, sleep, fs, path, os, profile, remoteDir, fault: sftpFault, rowFor, localsOf, status, saveLikeEditor, remoteOf, events, q, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })

    // Closing the tab: temp copies go, except the one that never reached the server.
    await js(`document.querySelector('.tab.active button').click()`)
    await waitFor(async () => (await js(`document.querySelectorAll('.tab').length`)) === origTabs, 5000, 'edit test tab closed')
    await waitFor(() => localsOf('edit-me.txt').length === 0, 5000, 'temp copy deleted')
    ed.cleaned = !fs.existsSync(path.dirname(meLocal)) && fs.readdirSync(editRoot).length === 1
    ed.keptUnsent = fs.existsSync(keepLocal) && fs.readFileSync(keepLocal, 'utf8') === BODY.unsent
    ed.keptEvent = (await countEvents(/^An edited file was not uploaded; the local copy was kept$/)) === 1
    ed.keptNotice = boxes.some((b) => /not uploaded/.test(b.title ?? '') && String(b.detail).includes(keepLocal))
    fs.rmSync(editRoot, { recursive: true, force: true })
    dialog.showMessageBox = prevBox
    sessionId = origSession
    shellStream = origShell

    // No file content in the event log files.
    await sleep(200)
    const editLogs = path.join(profile, 'logs')
    const editLogText = fs.readdirSync(editLogs).map((n) => fs.readFileSync(path.join(editLogs, n), 'utf8')).join('')
    // ...and no file names or host names either (the rule since 0.26.0).
    ed.logNoContent = !/edit-(me|keep|re|rf)\.txt/.test(editLogText) && !Object.values(BODY).some((v) => editLogText.includes(v)) && !(await events()).filter((ev) => ev.source === 'edit').map((ev) => ev.message).some((t) => t.includes('smoke box') || t.includes(remoteDir) || t.includes(os.tmpdir()))

    if (process.env.SMOKE_SHOTS) {
      await js(`document.querySelector('#open-settings').click()`)
      await sleep(300)
      await js(`document.querySelector('[name="editorPath"]').scrollIntoView({ block: 'center' })`)
      await sleep(300)
      fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'edit-local-settings.png'), (await wc.capturePage()).toPNG())
      await js(`document.querySelector('#settings-dialog').close()`)
    }
    delete process.env.TERMBRIDGE_TEST_CONFLICT
    ed.ok = !!(ed.refresh.ok && ed.pencil &&ed.folderHasNoPencil && ed.downloaded && ed.openedEvent && ed.uploaded && ed.noSecondUpload && ed.conflictSkipKeepsServer && ed.conflictEvent && ed.conflictOverwrite && ed.reuse && ed.cleaned && ed.keptUnsent && ed.keptEvent && ed.keptNotice && ed.logNoContent && ed.reconnect.ok && ed.saveErrors.ok)
  }

  // ---- UI: function-key modes, text size, host list toggle, folders, menu, full screen
  const ui = (results.ui = {})
  // Development aid: SMOKE_ONLY=edit stops right after the SFTP and edit-locally checks.
  if (process.env.SMOKE_ONLY === 'edit') throw new Error('SMOKE_ONLY=edit: stopped after the SFTP checks')
  // Development aid: SMOKE_ONLY=tabhl runs just the current-tab highlight section and stops.
  if (process.env.SMOKE_ONLY === 'tabhl') {
    ui.tabHighlight = await require('./tab-highlight-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
    ui.ok = !!ui.tabHighlight.ok
    results.onlyTabhl = true
    throw new Error('SMOKE_ONLY=tabhl: stopped after the tab highlight section')
  }
  // Development aid: SMOKE_ONLY=panes runs just the "put a tab in a pane" and missing-helper sections (0.28.0) and stops.
  if (process.env.SMOKE_ONLY === 'panes') {
    const ctx = { wc, win, js, waitFor, sleep, fs, path, os, profile, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS }
    ui.paneTarget = await require('./pane-section.cjs').panes(ctx)
    ui.helperMissing = await require('./pane-section.cjs').helpers(ctx)
    ui.ok = !!(ui.paneTarget.ok && ui.helperMissing.ok)
    results.onlyPanes = true
    throw new Error('SMOKE_ONLY=panes: stopped after the pane and helper sections')
  }
  // Development aid: SMOKE_ONLY=record runs just the video recording section (0.29.0) and stops.
  if (process.env.SMOKE_ONLY === 'record') {
    ui.record = await require('./record-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, os, profile, PORT, shells, shotDir: process.env.TERMBRIDGE_TEST_SHOTS, realFolder: realRecordFolder })
    ui.ok = !!ui.record.ok
    results.onlyRecord = true
    throw new Error('SMOKE_ONLY=record: stopped after the video recording section')
  }
  // Development aid: SMOKE_ONLY=links runs just the clickable links and paths section (0.30.0) and stops.
  if (process.env.SMOKE_ONLY === 'links') {
    ui.links = await require('./links-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, os, profile, shotDir: process.env.TERMBRIDGE_TEST_SHOTS, lastCopy: () => lastCopy, resetCopy: () => (lastCopy = null) }).catch((e) => ({ ok: false, failed: ['section threw: ' + e.stack] }))
    ui.ok = !!ui.links.ok
    results.onlyLinks = true
    throw new Error('SMOKE_ONLY=links: stopped after the links section')
  }
  // Development aid: SMOKE_ONLY=follow runs just the "file panel follows the terminal" section and stops.
  if (process.env.SMOKE_ONLY === 'follow') {
    ui.followTerminal = await require('./follow-terminal-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, os, profile, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
    ui.ok = !!ui.followTerminal.ok
    results.onlyFollow = true
    throw new Error('SMOKE_ONLY=follow: stopped after the follow-terminal section')
  }
  // Development aid: SMOKE_ONLY=telnet runs just the Telnet and COM port sections and stops.
  if (process.env.SMOKE_ONLY === 'telnet') {
    const ctx = { wc, win, js, waitFor, sleep, fs, path, os, profile, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS }
    ui.telnet = await require('./telnet-serial-section.cjs').telnet(ctx)
    ui.serial = await require('./telnet-serial-section.cjs').serial(ctx)
    ui.ok = !!(ui.telnet.ok && ui.serial.ok)
    results.onlyTelnet = true
    throw new Error('SMOKE_ONLY=telnet: stopped after the Telnet and COM port sections')
  }
  // Development aid: SMOKE_ONLY=mrng runs just the mRemoteNG import section and stops.
  if (process.env.SMOKE_ONLY === 'mrng') {
    ui.mrng = await require('./mrng-section.cjs')({ wc, js, waitFor, sleep, fs, path, profile, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
    ui.ok = !!ui.mrng.ok
    throw new Error('SMOKE_ONLY=mrng: stopped after the mRemoteNG import section')
  }
  // Development aid: SMOKE_ONLY=palette runs just the palette and update sections (about a minute) and stops.
  if (process.env.SMOKE_ONLY === 'palette') {
    const ctx = { wc, win, js, waitFor, sleep, fs, path, os, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS, PORT, shells, upd, version: app.getVersion() }
    ui.palette = await require('./palette-section.cjs').palette(ctx)
    ui.updates = await require('./palette-section.cjs').updates(ctx)
    ui.ok = !!(ui.palette.ok && ui.updates.ok)
    results.onlyPalette = true
    throw new Error('SMOKE_ONLY=palette: stopped after the palette sections')
  }

  // ---- Local terminal tabs (0.23.0): scripts/local-section.cjs. Run first, while the only tab is the SSH one (the split check
  // wants an SSH tab next to PowerShell). Every message of a session sets `sessionId` above, so the SSH tab's id is put back after.
  const localKeepSession = sessionId
  ui.local = await require('./local-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, os, profile, tabWindows, dialog, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
  sessionId = localKeepSession

  // ---- Port forwarding through the session: API, idempotence, port clash, Ctrl+click on a sign-in link
  const fw = (ui.forward = { ok: false })
  const fwdSession = sessionId
  const freePort = () =>
    new Promise((resolve) => {
      const s = net.createServer()
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address()
        s.close(() => resolve(port))
      })
    })
  const httpGet = (port, p) =>
    new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: p, agent: false, timeout: 5000 }, (res) => {
        let body = ''
        res.on('data', (d) => (body += d))
        res.on('end', () => resolve(body))
      })
      req.on('error', (e) => resolve('ERROR ' + e.message))
      req.on('timeout', () => req.destroy())
    })
  const canConnect = (port) =>
    new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1')
      s.on('connect', () => (s.destroy(), resolve(true)))
      s.on('error', () => resolve(false))
    })
  const P = await freePort()
  fw.port = P
  fw.first = await js(`window.api.forwardLocal(${JSON.stringify(fwdSession)}, ${P})`)
  fw.body = await httpGet(P, '/callback?code=1')
  fw.seen = results.tcpip.find((t) => t.destPort === P) ?? null
  fw.again = await js(`window.api.forwardLocal(${JSON.stringify(fwdSession)}, ${P})`)
  fw.lowPort = await js(`window.api.forwardLocal(${JSON.stringify(fwdSession)}, 80)`)
  const blocker = net.createServer()
  const Q = await freePort()
  await new Promise((r) => blocker.listen(Q, '127.0.0.1', r))
  fw.clash = await js(`window.api.forwardLocal(${JSON.stringify(fwdSession)}, ${Q})`)
  blocker.close()

  // Ctrl+click: stub the browser launch (the handler calls electron.shell.openExternal at call time).
  const opened = []
  require('electron').shell.openExternal = async (url) => void opened.push(url)
  const R = await freePort()
  fw.callbackPort = R
  const link = `https://auth.example.com/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A${R}%2Fcallback&state=1`
  shellStream.write(`\r\n${link}\r\n$ `)
  await waitFor(() => js(`[...document.querySelectorAll('.term.active .xterm-rows > div')].some(r => r.textContent.includes('auth.example.com'))`), 15000, 'sign-in link row')
  // Pixel position of "auth.example" inside the row, found with a DOM range over its text.
  const at = await js(`(() => {
    const row = [...document.querySelectorAll('.term.active .xterm-rows > div')].find(r => r.textContent.includes('auth.example.com'))
    const w = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const i = n.textContent.indexOf('auth.example')
      if (i < 0) continue
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 12)
      const b = r.getBoundingClientRect()
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
    }
    return null
  })()`)
  fw.linkAt = at
  if (at) {
    win.focus()
    wc.focus()
    const mods = ['control']
    const x = Math.round(at.x), cy2 = Math.round(at.y)
    wc.sendInputEvent({ type: 'mouseMove', x: x - 20, y: cy2, modifiers: mods })
    await sleep(100)
    for (const dx of [-5, 0, 2]) {
      wc.sendInputEvent({ type: 'mouseMove', x: x + dx, y: cy2, modifiers: mods })
      await sleep(100)
    }
    wc.sendInputEvent({ type: 'mouseDown', x, y: cy2, button: 'left', clickCount: 1, modifiers: mods })
    wc.sendInputEvent({ type: 'mouseUp', x, y: cy2, button: 'left', clickCount: 1, modifiers: mods })
    await waitFor(() => opened.length > 0, 5000, 'Ctrl+click to open the link').catch(() => {})
    wc.sendInputEvent({ type: 'mouseMove', x: x - 200, y: cy2 + 60, modifiers: [] })
  }
  fw.opened = opened.slice()
  fw.toast = await js(`document.querySelector('#toast').textContent`)
  fw.callbackBody = await httpGet(R, '/')
  fw.ok = !!(
    fw.first.ok && fw.body.includes('FORWARD-OK') && fw.seen?.destIP === '127.0.0.1' && fw.again.ok && !fw.lowPort.ok &&
    !fw.clash.ok && /already in use/.test(fw.clash.message) &&
    opened.length === 1 && opened[0] === link && fw.callbackBody.includes('FORWARD-OK') && /Sign-in link opened/.test(fw.toast)
  )

  // ---- Remote "open a browser" requests: the real helper script, run by Git's bash with
  // the fake remote home as HOME, must make the link open here with its callback forwarded.
  const ro = (ui.remoteOpen = { ok: false })
  const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe'
  const tbDir = path.join(remoteDir, '.termbridge')
  if (fs.existsSync(SFTP_SERVER) && fs.existsSync(BASH)) {
    await waitFor(() => fs.existsSync(tbDir) && fs.readdirSync(tbDir).some((n) => n.startsWith('session-')), 15000, 'remote-open session file').catch(() => {})
    ro.files = fs.existsSync(tbDir) ? fs.readdirSync(tbDir).map((n) => n.replace(/-\d+$/, '-PORT')) : []
    const R2 = await new Promise((r) => { const t = net.createServer().listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => r(p)) }) })
    const wanted = 'https://login.example.com/oauth?redirect_uri=' + encodeURIComponent('http://localhost:' + R2 + '/cb') + '&state=abc'
    const runHelper = (args) => new Promise((resolve) => {
      const p = spawn(BASH, [path.join(tbDir, 'open-url').replace(/\\/g, '/'), ...args], { env: { ...process.env, HOME: remoteDir.replace(/\\/g, '/') } })
      let err = ''
      p.stderr.on('data', (d) => (err += d))
      p.on('exit', (code) => resolve({ code, err: err.trim() }))
      setTimeout(() => p.kill(), 20000)
    })
    const before = opened.length
    ro.helper = await runHelper([wanted])
    await waitFor(() => opened.length > before, 5000, 'remote open').catch(() => {})
    ro.opened = opened.slice(before)
    await sleep(500)
    ro.callbackBody = await httpGet(R2, '/cb').catch((e) => String(e))
    // A request without the right token must be refused and open nothing.
    const sessionFile = fs.readdirSync(tbDir).find((n) => n.startsWith('session-'))
    const rport = Number(sessionFile.split('-').pop())
    ro.badToken = await new Promise((resolve) => {
      const sock = net.connect(rport, '127.0.0.1', () => sock.write('OPEN wrongtoken https://evil.example.com/\n'))
      let out = ''
      sock.on('data', (d) => (out += d))
      sock.on('close', () => resolve(out.trim()))
      sock.on('error', () => resolve('error'))
      setTimeout(() => sock.destroy(), 5000)
    })
    const token = fs.readFileSync(path.join(tbDir, sessionFile), 'utf8').trim()
    ro.badScheme = await new Promise((resolve) => {
      const sock = net.connect(rport, '127.0.0.1', () => sock.write('OPEN ' + token + ' file:///etc/passwd\n'))
      let out = ''
      sock.on('data', (d) => (out += d))
      sock.on('close', () => resolve(out.trim()))
      sock.on('error', () => resolve('error'))
      setTimeout(() => sock.destroy(), 5000)
    })
    await sleep(300)
    ro.openedAfterBad = opened.length - before
    ro.ok = ro.helper.code === 0 && ro.opened.length === 1 && ro.opened[0] === wanted && String(ro.callbackBody).includes('FORWARD-OK') &&
      ro.badToken === 'NO' && ro.badScheme === 'NO' && ro.openedAfterBad === 1
  } else {
    ro.skipped = true
    ro.ok = true
  }

  const focusTerm = () => js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
  const setSetting = (name, value) =>
    js(`(() => { const f = document.querySelector('#settings-form'); const el = f.elements.namedItem(${JSON.stringify(name)});
      if (el.type === 'checkbox') el.checked = ${JSON.stringify(value)}; else el.value = ${JSON.stringify(value)};
      f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const pressF1 = async (mods = []) => {
    const from = received.length
    await focusTerm()
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'F1', modifiers: mods })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'F1', modifiers: mods })
    await sleep(250)
    return received.subarray(from).toString('latin1')
  }
  ui.f1 = { xterm: await pressF1() }
  for (const mode of ['tilde', 'linux', 'xtermr6', 'vt100+', 'sco']) {
    await setSetting('functionKeys', mode)
    ui.f1[mode] = await pressF1()
  }
  ui.shiftF1Tilde = (await setSetting('functionKeys', 'tilde'), await pressF1(['shift']))
  await setSetting('functionKeys', 'xterm')
  ui.f1ok =
    ui.f1.xterm === '\x1bOP' && ui.f1.tilde === '\x1b[11~' && ui.f1.linux === '\x1b[[A' &&
    ui.f1.xtermr6 === '\x1bOP' && ui.f1['vt100+'] === '\x1bOP' && ui.f1.sco === '\x1b[M' &&
    ui.shiftF1Tilde === '\x1b[23~'

  const fontSize = () => js(`JSON.parse(localStorage.getItem('termbridge.settings')).fontSize`)
  const colsBefore = await js(`document.querySelector('.term.active .xterm-rows').children[0].getBoundingClientRect().height`)
  await focusTerm()
  wc.sendInputEvent({ type: 'keyDown', keyCode: '=', modifiers: ['control', 'shift'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: '=', modifiers: ['control', 'shift'] })
  await sleep(300)
  await js(`document.querySelector('#font-larger').click()`)
  await sleep(300)
  const rowAfter = await js(`document.querySelector('.term.active .xterm-rows').children[0].getBoundingClientRect().height`)
  ui.fontGrew = (await fontSize()) === 16 && rowAfter > colsBefore
  await js(`document.querySelector('#font-smaller').click(); document.querySelector('#font-smaller').click()`)
  ui.fontBack = (await fontSize()) === 14

  const sidebarWidth = () => js(`document.querySelector('#sidebar').getBoundingClientRect().width`)
  await js(`document.querySelector('#hide-hosts').click()`)
  ui.hostsHidden = (await sidebarWidth()) === 0
  await js(`document.querySelector('#toggle-hosts').click()`)
  ui.hostsShown = (await sidebarWidth()) > 100

  // A host saved with a folder path shows up inside nested, collapsible folders.
  await js(`(() => { document.querySelector('#add-host').click(); const f = document.querySelector('#host-form');
    f.elements.namedItem('name').value = 'nested box'; f.elements.namedItem('host').value = '10.0.0.9';
    f.elements.namedItem('folder').value = 'Lab / Build'; f.requestSubmit() })()`)
  await waitFor(() => js(`!!document.querySelector('#hosts li.folder li.folder li.host')`), 5000, 'folder tree')
  ui.folders = await js(`[...document.querySelectorAll('#hosts li.folder > .folder-row .name')].map(e => e.textContent).join('>')`)
  await js(`document.querySelector('#hosts li.folder > .folder-row').click()`)
  ui.folderCollapses = await js(`getComputedStyle(document.querySelector('#hosts li.folder > ul')).display === 'none'`)
  await js(`document.querySelector('#hosts li.folder > .folder-row').click()`)

  // ---- New folder: an empty folder shows, can hold a sub-folder, takes a host, and survives a rename.
  const nf = (ui.newFolder = {})
  const folderNames = () => js(`[...document.querySelectorAll('#hosts .folder-row .name')].map(e => e.textContent).join('|')`)
  const answerPrompt = (value) =>
    js(`(() => { const i = document.querySelector('#prompt-fields input'); i.value = ${JSON.stringify(value)}; document.querySelector('#prompt-form').requestSubmit() })()`)
  await js(`document.querySelector('#add-folder').click()`)
  await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 5000, 'new folder prompt')
  await answerPrompt(' My servers ')
  await waitFor(async () => (await folderNames()).includes('My servers'), 5000, 'empty folder').then(() => (nf.emptyShown = true), () => (nf.emptyShown = false))
  nf.saved = await js('window.api.listFolders()')
  const myRow = `[...document.querySelectorAll('#hosts li.folder')].find(li => li.querySelector(':scope > .folder-row .name').textContent === 'My servers')`
  nf.count = await js(`${myRow}.querySelector('.count').textContent`)
  await js(`${myRow}.querySelector('.folder-row').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }))`)
  await js(`[...document.querySelectorAll('.menu button')].find(b => b.textContent.includes('New folder inside')).click()`)
  await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 5000, 'sub-folder prompt')
  await answerPrompt('Web')
  await waitFor(async () => (await folderNames()).includes('Web'), 5000, 'sub-folder').then(() => (nf.subShown = true), () => (nf.subShown = false))
  // The same name again is refused, not doubled.
  await js(`document.querySelector('#add-folder').click()`)
  await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 5000, 'repeat prompt')
  await answerPrompt('My servers')
  await sleep(300)
  nf.noDouble = (await folderNames()).split('|').filter((n) => n === 'My servers').length === 1
  // The host editor suggests it.
  await js(`document.querySelector('#add-host').click()`)
  nf.suggested = await js(`[...document.querySelectorAll('#folder-list option')].map(o => o.value).includes('My servers/Web')`)
  await js(`document.querySelector('#host-cancel').click()`)
  // Rename moves the made folders with it.
  await js(`${myRow}.querySelector('.folder-row').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }))`)
  await js(`[...document.querySelectorAll('.menu button')].find(b => b.textContent.includes('Rename folder')).click()`)
  await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 5000, 'rename prompt')
  await answerPrompt('Servers')
  await sleep(400)
  nf.renamed = await js('window.api.listFolders()')
  // Filtering hides empty folders.
  await js(`(() => { const i = document.querySelector('#host-filter'); i.value = 'smoke'; i.dispatchEvent(new Event('input')) })()`)
  nf.hiddenWhileFiltering = !(await folderNames()).includes('Servers')
  await js(`(() => { const i = document.querySelector('#host-filter'); i.value = ''; i.dispatchEvent(new Event('input')) })()`)
  // Removing the folder (keep hosts) forgets it and lifts its sub-folder up a level.
  const srvRow = myRow.replace("'My servers'", "'Servers'")
  await js(`${srvRow}.querySelector('.folder-row').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }))`)
  await js(`[...document.querySelectorAll('.menu button')].find(b => b.textContent.includes('Remove folder')).click()`)
  await sleep(400)
  nf.removed = await js('window.api.listFolders()')
  await js(`window.api.setFolders([])`)
  await js(`document.querySelector('#hosts').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 400 }))`)
  nf.blankMenu = await js(`[...document.querySelectorAll('.menu button .label')].map(e => e.textContent).join('|')`)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await sleep(200)
  await js(`(() => { const i = document.querySelector('#host-filter'); i.dispatchEvent(new Event('input')) })()`)
  nf.ok = !!(nf.emptyShown && JSON.stringify(nf.saved) === '["My servers"]' && nf.count === '0' && nf.subShown && nf.noDouble && nf.suggested &&
    JSON.stringify(nf.renamed) === '["Servers","Servers/Web"]' && nf.hiddenWhileFiltering && JSON.stringify(nf.removed) === '["Web"]' && nf.blankMenu.includes('New folder'))

  // ---- Host tools: drag and drop into folders, the "Move to folder" pick-list, and host icons.
  // Runs while 'smoke box' is at the top level and 'nested box' is in Lab/Build; leaves both as found.
  const ht = (ui.hostTools = {})
  const rowOf = (name) => `[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${JSON.stringify(name)})`
  const folderRowOf = (name) => `[...document.querySelectorAll('#hosts .folder-row')].find(r => r.querySelector('.name').textContent === ${JSON.stringify(name)})`
  const hostInfo = (name) => js(`window.api.listHosts().then(hs => hs.find(h => h.name === ${JSON.stringify(name)}))`)
  const folderOf = async (name) => (await hostInfo(name))?.folder || ''
  const rowIcon = (name) => js(`(${rowOf(name)})?.querySelector('svg')?.dataset.icon ?? null`)
  const hostMenuItem = async (name, label) => {
    await js(`(${rowOf(name)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }))`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.textContent.includes(${JSON.stringify(label)})).click()`)
  }
  // An HTML5 drag from a host row onto `target` (a JS expression for the element), with one shared DataTransfer.
  const dragHost = (name, target) =>
    js(`(() => {
      const dt = new DataTransfer()
      const fire = (type, el) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))
      const src = ${rowOf(name)}, dst = ${target}
      fire('dragstart', src)
      const dragging = src.classList.contains('dragging')
      fire('dragenter', dst)
      fire('dragover', dst)
      const highlighted = dst.classList.contains('drop-target')
      fire('drop', dst)
      fire('dragend', src)
      const cleared = !document.querySelector('#hosts .drop-target, #hosts.drop-target, #hosts .dragging')
      return { draggable: src.draggable, dragging, highlighted, cleared }
    })()`)
  const pickFolder = async (name, value) => {
    await hostMenuItem(name, 'Move to folder')
    await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 5000, 'move prompt')
    const info = await js(`(() => { const s = document.querySelector('#prompt-fields select')
      return s && { options: [...s.options].map(o => o.textContent), selected: s.value } })()`)
    await js(`(() => { document.querySelector('#prompt-fields select').value = ${JSON.stringify(value)}; document.querySelector('#prompt-form').requestSubmit() })()`)
    return info
  }
  await js(`window.confirm = () => true; 0`)

  // 1. Drag a host onto a folder, then onto the empty list.
  const d1 = await dragHost('smoke box', folderRowOf('Lab'))
  await waitFor(async () => (await folderOf('smoke box')) === 'Lab', 5000, 'drop on folder')
  ht.dropOnFolder = { ...d1, folder: await folderOf('smoke box') }
  const d2 = await dragHost('smoke box', `document.querySelector('#hosts')`)
  await waitFor(async () => (await folderOf('smoke box')) === '', 5000, 'drop on list')
  ht.dropOnList = { ...d2, folder: await folderOf('smoke box') }
  ht.dragOk = d1.draggable && d1.dragging && d1.highlighted && d1.cleared && d2.highlighted && d2.cleared &&
    ht.dropOnFolder.folder === 'Lab' && ht.dropOnList.folder === ''

  // 2. The pick-list.
  ht.pick = await pickFolder('smoke box', 'Lab/Build')
  await waitFor(async () => (await folderOf('smoke box')) === 'Lab/Build', 5000, 'pick-list move')
  ht.pickOk = !!ht.pick && ht.pick.options.includes('(Top level)') && ht.pick.options.includes('Lab/Build') && ht.pick.options.includes('New folder…') && ht.pick.selected === ''
  const back = await pickFolder('smoke box', '')
  await waitFor(async () => (await folderOf('smoke box')) === '', 5000, 'pick-list move back')
  ht.pickOk = ht.pickOk && back.selected === 'Lab/Build'

  // 3. Icons: choose one in the editor, see it on the row, keep it through a move; defaults by type.
  await hostMenuItem('smoke box', 'Edit')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'edit dialog')
  ht.editorRadios = await js(`document.querySelectorAll('#host-form input[name=icon]').length`)
  ht.autoSelected = await js(`document.querySelector('#host-form').elements.namedItem('icon').value === '' && !!document.querySelector('#host-form .auto-icon svg')`)
  await js(`(() => { const f = document.querySelector('#host-form'); f.elements.namedItem('icon').value = 'server'; f.requestSubmit() })()`)
  await waitFor(async () => (await hostInfo('smoke box'))?.icon === 'server', 5000, 'icon saved')
  await waitFor(async () => (await rowIcon('smoke box')) === 'server', 5000, 'server icon on row')
  ht.rowServer = true
  await pickFolder('smoke box', 'Lab/Build')
  await waitFor(async () => (await folderOf('smoke box')) === 'Lab/Build', 5000, 'move with icon')
  ht.keptThroughMove = (await hostInfo('smoke box')).icon === 'server' && (await rowIcon('smoke box')) === 'server'
  await pickFolder('smoke box', '')
  await waitFor(async () => (await folderOf('smoke box')) === '', 5000, 'move with icon back')
  // The editor preselects the saved icon.
  await hostMenuItem('smoke box', 'Edit')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'edit dialog again')
  ht.editorPreselects = await js(`document.querySelector('#host-form').elements.namedItem('icon').value === 'server'`)
  // Back to automatic.
  await js(`(() => { const f = document.querySelector('#host-form'); f.querySelector('input[name=icon][value=""]').checked = true; f.requestSubmit() })()`)
  await waitFor(async () => !(await hostInfo('smoke box')).icon, 5000, 'icon cleared')
  await waitFor(async () => (await rowIcon('smoke box')) === 'terminal', 5000, 'terminal icon back')
  ht.autoRestored = true
  // An RDP host without an icon gets the Windows one; an SSH tab shows an icon.
  await js(`(() => { document.querySelector('#add-host').click(); const f = document.querySelector('#host-form')
    f.elements.namedItem('protocol').value = 'rdp'; f.elements.namedItem('protocol').dispatchEvent(new Event('change', { bubbles: true }))
    f.elements.namedItem('name').value = 'rdp icon box'; f.elements.namedItem('host').value = '10.0.0.8'; f.requestSubmit() })()`)
  await waitFor(async () => (await rowIcon('rdp icon box')) !== null, 5000, 'rdp host row')
  ht.rdpIcon = await rowIcon('rdp icon box')
  ht.tabIcon = await js(`[...document.querySelectorAll('.tab')].some(t => t.querySelector('svg[data-icon]'))`)
  await hostMenuItem('rdp icon box', 'Delete')
  await waitFor(async () => (await rowIcon('rdp icon box')) === null, 5000, 'rdp host deleted')
  ht.cleaned = !(await hostInfo('rdp icon box')) && (await folderOf('smoke box')) === '' && (await folderOf('nested box')) === 'Lab/Build'
  ht.ok = !!(ht.dragOk && ht.pickOk && ht.editorRadios === 17 && ht.autoSelected && ht.rowServer && ht.keptThroughMove && ht.editorPreselects &&
    ht.autoRestored && ht.rdpIcon === 'windows' && ht.tabIcon && ht.cleaned)

  // ---- Move a folder into another folder (0.21.0): drag a folder row onto a folder row or the empty list, or "Move to folder…" in its menu.
  // Refused: into itself, into its own child, where it already is. A folder of the same name at the target is merged. Open or closed state follows the
  // folder, empty folders move, the whole move is ONE save of hosts.json (counted by watching the rename of the temp file), and the open tab of a moved host goes on working.
  const fm = (ui.folderMove = { ok: false, failed: [], checks: {} })
  const fmCheck = (name, cond) => {
    fm.checks[name] = !!cond
    if (!cond) fm.failed.push(name)
  }
  const fmKeepSession = sessionId
  const fmKeepShell = shellStream
  const fmFoldersBefore = await js('window.api.listFolders()')
  const fmHostsBefore = (await js('window.api.listHosts()')).map((h) => h.id)
  const fmCollapsedBefore = await js(`localStorage.getItem('termbridge.collapsedFolders')`)
  const fmTabsBefore = await js(`document.querySelectorAll('.tab').length`)
  const fmActiveBefore = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const fmShotDir = process.env.TERMBRIDGE_TEST_SHOTS
  const fmShot = async (name) => {
    if (!fmShotDir) return
    wc.invalidate()
    await sleep(600)
    fs.mkdirSync(fmShotDir, { recursive: true })
    fs.writeFileSync(path.join(fmShotDir, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  let fmSaves = 0
  const fmRename = fs.renameSync
  fs.renameSync = function (from, to) {
    if (/hosts\.json$/.test(String(to))) fmSaves++
    return fmRename.apply(this, arguments)
  }
  const fmRowExpr = (p) => `[...document.querySelectorAll('#hosts .folder-row')].find(r => r.dataset.path === ${JSON.stringify(p)})`
  const fmPaths = () => js(`[...document.querySelectorAll('#hosts .folder-row')].map(r => r.dataset.path).join('|')`)
  const fmFolderOf = async (name) => (await hostInfo(name))?.folder || ''
  const fmFolders = () => js('window.api.listFolders()')
  const fmCollapsed = () => js(`JSON.parse(localStorage.getItem('termbridge.collapsedFolders') ?? '[]')`)
  const fmRefresh = async () => {
    wc.send('data:changed')
    await sleep(500)
  }
  const fmDrag = (p, targetExpr) =>
    js(`(() => {
      const dt = new DataTransfer()
      const fire = (type, el) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))
      const src = ${fmRowExpr(p)}, dst = ${targetExpr}
      fire('dragstart', src)
      const dragging = src.classList.contains('dragging')
      fire('dragenter', dst)
      fire('dragover', dst)
      const highlighted = dst.classList.contains('drop-target')
      fire('drop', dst)
      fire('dragend', src)
      const cleared = !document.querySelector('#hosts .drop-target, #hosts.drop-target, #hosts .dragging')
      return { draggable: src.draggable, dragging, highlighted, cleared }
    })()`)
  const fmMk = (name, folder) =>
    js(`window.api.saveHost(${JSON.stringify({ name, host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, password: 'secret', folder })})`)
  const fmNotice = () => js(`document.querySelector('#notice').textContent`)
  const fmRows = () => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
  const fmMenu = async (p, label) => {
    await js(`(${fmRowExpr(p)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }))`)
    const labels = await js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label').textContent + (b.disabled ? '[disabled]' : ''))`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === ${JSON.stringify(label)}).click()`)
    return labels
  }
  try {
    await fmMk('fm alpha', 'FM/Src/Deep')
    await fmMk('fm beta', 'FM/Src')
    await fmMk('fm gamma', 'FM/Dst')
    await fmMk('fm delta', 'FM/Dst/Src')
    await js(`window.api.setFolders(${JSON.stringify([...fmFoldersBefore, 'FM/Src/Empty', 'FMT'])})`)
    await js(`localStorage.setItem('termbridge.collapsedFolders', '[]')`)
    await fmRefresh()
    // The tab of a host that will move.
    const fmShellsBefore = shells.length
    await js(`(${rowOf('fm alpha')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(() => shells.length === fmShellsBefore + 1, 20000, 'fm tab shell')
    const fmShell = shells[fmShellsBefore]
    await waitFor(async () => (await fmRows()).includes(GREETING), 20000, 'fm tab greeting')
    fmCheck('start: the folders show', (await fmPaths()) .includes('FM/Src/Deep') && (await fmPaths()).includes('FM/Src/Empty') && (await fmPaths()).includes('FM/Dst/Src'))
    fmCheck('folder rows can be dragged', await js(`(${fmRowExpr('FM/Src')}).draggable === true`))

    // 1. Refused: into itself, into its own child, where it already is (its parent; the top level for a top folder). No highlight, no save.
    const saves0 = fmSaves
    const refused = {
      self: await fmDrag('FM/Src', fmRowExpr('FM/Src')),
      child: await fmDrag('FM/Src', fmRowExpr('FM/Src/Deep')),
      grandchild: await fmDrag('FM', fmRowExpr('FM/Src/Empty')),
      parent: await fmDrag('FM/Src/Deep', fmRowExpr('FM/Src')),
      topOnList: await fmDrag('FM', `document.querySelector('#hosts')`)
    }
    await sleep(500)
    fmCheck('refused: no highlight for itself, its child, its grandchild, its parent, the top level of a top folder', Object.values(refused).every((r) => r.draggable && r.dragging && !r.highlighted && r.cleared), refused)
    fmCheck('refused: nothing saved or moved', fmSaves === saves0 && (await fmFolderOf('fm alpha')) === 'FM/Src/Deep' && (await fmFolderOf('fm beta')) === 'FM/Src' && JSON.stringify(await fmFolders()) === JSON.stringify([...fmFoldersBefore, 'FM/Src/Empty', 'FMT']))

    // 2. Drag a closed folder with a host that has a tab onto another folder.
    await js(`localStorage.setItem('termbridge.collapsedFolders', JSON.stringify(['FM/Src/Deep', 'Z/Keep']))`)
    await fmRefresh()
    const saves1 = fmSaves
    const d1 = await fmDrag('FM/Src/Deep', fmRowExpr('FM/Dst'))
    await waitFor(async () => (await fmFolderOf('fm alpha')) === 'FM/Dst/Deep', 5000, 'drag folder onto folder')
    await sleep(400)
    fmCheck('drag onto a folder: highlight, drop, highlight gone', d1.draggable && d1.dragging && d1.highlighted && d1.cleared)
    fmCheck('drag onto a folder: the host is inside the new path, others untouched', (await fmFolderOf('fm alpha')) === 'FM/Dst/Deep' && (await fmFolderOf('fm beta')) === 'FM/Src' && (await fmFolderOf('fm gamma')) === 'FM/Dst')
    fmCheck('drag onto a folder: one save', fmSaves === saves1 + 1, fmSaves - saves1)
    fmCheck('drag onto a folder: the closed state follows, other keys stay', JSON.stringify((await fmCollapsed()).sort()) === JSON.stringify(['FM/Dst/Deep', 'Z/Keep']))
    fmCheck('drag onto a folder: the notice says what happened', (await fmNotice()).includes('Moved "Deep" into "FM/Dst"'), await fmNotice())
    fmCheck('drag onto a folder: the open tab is still there and still gets output', (await js(`document.querySelectorAll('.tab').length`)) === fmTabsBefore + 1)
    fmShell.stream.write('\r\nfm-after-move-1\r\n')
    await waitFor(async () => (await fmRows()).includes('fm-after-move-1'), 5000, 'output after folder move')

    // 3. Drag onto a folder that already has a folder of that name: merged. The empty folder goes along.
    await js(`localStorage.setItem('termbridge.collapsedFolders', '[]')`)
    await fmRefresh()
    const saves2 = fmSaves
    await fmDrag('FM/Src', fmRowExpr('FM/Dst'))
    await waitFor(async () => (await fmFolderOf('fm beta')) === 'FM/Dst/Src', 5000, 'merge drag')
    await sleep(400)
    const foldersAfterMerge = await fmFolders()
    fmCheck('merge: hosts of both are in FM/Dst/Src, the old folder is gone', (await fmFolderOf('fm delta')) === 'FM/Dst/Src' && !(await fmPaths()).split('|').includes('FM/Src') && !foldersAfterMerge.some((f) => f === 'FM/Src' || f.startsWith('FM/Src/')))
    fmCheck('merge: the empty folder moved with it', foldersAfterMerge.includes('FM/Dst/Src/Empty') && (await fmPaths()).split('|').includes('FM/Dst/Src/Empty'), foldersAfterMerge)
    fmCheck('merge: said so, one save', (await fmNotice()).includes('Merged into "FM/Dst/Src"') && fmSaves === saves2 + 1, [await fmNotice(), fmSaves - saves2])

    // 4. The menu: Move to folder… lists the valid places only. Four hosts and a sub-folder move in ONE save.
    await js(`localStorage.setItem('termbridge.collapsedFolders', JSON.stringify(['FM/Dst/Deep']))`)
    await fmRefresh()
    const saves3 = fmSaves
    const menuLabels = await fmMenu('FM/Dst', 'Move to folder…')
    await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 5000, 'folder move prompt')
    const pick = await js(`(() => { const s = document.querySelector('#prompt-fields select'); return s && { options: [...s.options].map(o => o.textContent), values: [...s.options].map(o => o.value), selected: s.value, title: document.querySelector('#prompt-title').textContent } })()`)
    fmCheck('menu: the folder menu has Move to folder…, enabled', menuLabels.includes('Move to folder…') && !menuLabels.includes('Move to folder…[disabled]'), menuLabels)
    fmCheck('menu: the list has the top level and other folders, not itself, its children or its parent', !!pick && pick.options[0] === '(Top level)' && pick.values[0] === '' && pick.options.includes('Lab/Build') && !pick.options.includes('FM') && !pick.options.some((o) => o === 'FM/Dst' || o.startsWith('FM/Dst/')), pick)
    await js(`(() => { document.querySelector('#prompt-fields select').value = ''; document.querySelector('#prompt-form').requestSubmit() })()`)
    await waitFor(async () => (await fmFolderOf('fm alpha')) === 'Dst/Deep', 5000, 'menu move to the top level')
    await sleep(400)
    fmCheck('menu: to the top level, everything inside moved, in one save', (await fmFolderOf('fm gamma')) === 'Dst' && (await fmFolderOf('fm beta')) === 'Dst/Src' && (await fmFolderOf('fm delta')) === 'Dst/Src' && (await fmFolders()).includes('Dst/Src/Empty') && fmSaves === saves3 + 1, [fmSaves - saves3, await fmFolders()])
    fmCheck('menu: the closed state of a sub-folder followed', (await fmCollapsed()).includes('Dst/Deep') && !(await fmCollapsed()).includes('FM/Dst/Deep'), await fmCollapsed())

    // 5. Back under FM by drag, and one level out onto the empty list.
    await js(`localStorage.setItem('termbridge.collapsedFolders', '[]')`)
    await fmRefresh()
    await fmDrag('Dst', fmRowExpr('FMT'))
    await waitFor(async () => (await fmFolderOf('fm gamma')) === 'FMT/Dst', 5000, 'drag back under FMT')
    await waitFor(() => js(`!!(${fmRowExpr('FMT/Dst/Src')})`), 5000, 'row FMT/Dst/Src after the drag back')
    const d5 = await fmDrag('FMT/Dst/Src', `document.querySelector('#hosts')`)
    await waitFor(async () => (await fmFolderOf('fm beta')) === 'Src', 5000, 'drag to the top level')
    await sleep(400)
    fmCheck('drag onto the empty list: top level, highlighted', d5.highlighted && d5.cleared && (await fmFolderOf('fm delta')) === 'Src' && (await fmFolders()).includes('Src/Empty'))
    fmCheck('host ids and passwords survive the moves', await js(`window.api.listHosts().then(hs => ['fm alpha','fm beta','fm gamma','fm delta'].every(n => hs.find(h => h.name === n)?.hasPassword))`))
    await fmShot('folder-move-list')
    fmShell.stream.write('\r\nfm-after-move-2\r\n')
    await waitFor(async () => (await fmRows()).includes('fm-after-move-2'), 5000, 'output after all moves')
    fmCheck('the open tab survived every move (same tab, still connected)', (await js(`document.querySelectorAll('.tab').length`)) === fmTabsBefore + 1)
  } catch (err) {
    fm.error = err.message
  }
  // Leave things as found.
  try {
    fs.renameSync = fmRename
    if ((await js(`document.querySelectorAll('.tab').length`)) > fmTabsBefore) {
      await js(`document.querySelector('.tab.active button').click()`)
      await waitFor(async () => (await js(`document.querySelectorAll('.tab').length`)) === fmTabsBefore, 5000, 'folder test tab closed')
    }
    await js(`document.querySelectorAll('.tab')[${fmActiveBefore}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    for (const h of await js('window.api.listHosts()')) if (!fmHostsBefore.includes(h.id)) await js(`window.api.deleteHost(${JSON.stringify(h.id)})`)
    await js(`window.api.setFolders(${JSON.stringify(fmFoldersBefore)})`)
    await js(fmCollapsedBefore === null ? `localStorage.removeItem('termbridge.collapsedFolders')` : `localStorage.setItem('termbridge.collapsedFolders', ${JSON.stringify(fmCollapsedBefore)})`)
    await fmRefresh()
  } catch (err) {
    fm.cleanupError = err.message
  }
  fs.renameSync = fmRename
  sessionId = fmKeepSession
  shellStream = fmKeepShell
  fm.ok = fm.failed.length === 0 && !fm.error && !fm.cleanupError

  // ---- Import MobaXterm sessions (0.21.0): the installed file or a picked one (both pointed at fixture files by test hooks, never the real MobaXterm
  // data or a real dialog), the summary dialog, the folder and duplicate options, no passwords, no names in the event log.
  const mx = (ui.mobaImport = { ok: false, failed: [], checks: {} })
  const mxCheck = (name, cond, detail) => {
    mx.checks[name] = !!cond
    if (!cond) mx.failed.push(detail === undefined ? name : `${name}: ${JSON.stringify(detail)}`)
  }
  const mxFixture = path.join(__dirname, 'fixtures', 'moba-sessions.ini')
  const mxHostsBefore = (await js('window.api.listHosts()')).map((h) => h.id)
  const mxFoldersBefore = await js('window.api.listFolders()')
  const mxCollapsedBefore = await js(`localStorage.getItem('termbridge.collapsedFolders')`)
  const mxShot = async (name) => {
    if (!process.env.TERMBRIDGE_TEST_SHOTS) return
    wc.invalidate()
    await sleep(600)
    fs.mkdirSync(process.env.TERMBRIDGE_TEST_SHOTS, { recursive: true })
    fs.writeFileSync(path.join(process.env.TERMBRIDGE_TEST_SHOTS, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const mxHosts = async () => (await js('window.api.listHosts()')).filter((h) => !mxHostsBefore.includes(h.id))
  const mxDialogOpen = () => js(`document.querySelector('#import-dialog').open`)
  const mxText = (id) => js(`document.querySelector('#${id}').textContent`)
  const mxChoose = async (value) => {
    await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 5000, 'moba choice dialog')
    const info = await js(`(() => { const s = document.querySelector('#prompt-fields select'); return { options: [...s.options].map(o => o.textContent), values: [...s.options].map(o => o.value), title: document.querySelector('#prompt-title').textContent } })()`)
    await js(`(() => { document.querySelector('#prompt-fields select').value = ${JSON.stringify(value)}; document.querySelector('#prompt-form').requestSubmit() })()`)
    return info
  }
  const mxStart = () => js(`document.querySelector('#moba-import').click()`)
  const mxSet = (folder, skipdup) => js(`(() => { document.querySelector('#import-folder').checked = ${folder}; document.querySelector('#import-skipdup').checked = ${skipdup} })()`)
  const mxSubmit = () => js(`document.querySelector('#import-form').requestSubmit()`)
  const mxTmp = fs.mkdtempSync(path.join(profile, 'moba-'))
  try {
    // A host that is already saved and matches a session of the file (name, host, port, user): the duplicate check.
    await js(`window.api.saveHost({ name: 'Web server', host: '10.0.0.5', port: 22, username: 'deploy', authType: 'password', x11: true })`)
    const mxHostsBase = (await js('window.api.listHosts()')).length
    mxHostsBefore.push(...(await js('window.api.listHosts()')).map((h) => h.id))
    process.env.TERMBRIDGE_TEST_MOBA_FILE = mxFixture
    process.env.TERMBRIDGE_TEST_MOBA_PICK = ''
    await fmRefresh()
    mxCheck('the button is there next to the PuTTY one', await js(`document.querySelector('#moba-import')?.textContent.trim() === 'Import MobaXterm sessions' && !!document.querySelector('#putty-import')`))

    // 1. Found file: the choice, then the summary. Cancel imports nothing.
    await mxStart()
    const choice = await mxChoose('found')
    mxCheck('choice: found file or choose a file', choice.options.length === 2 && choice.options[0].startsWith('Found MobaXterm') && choice.options[1] === 'Choose a file…' && choice.values.join() === 'found,pick', choice)
    await waitFor(mxDialogOpen, 5000, 'moba summary dialog')
    const summary = await mxText('import-summary')
    const skipped = await mxText('import-skipped')
    mxCheck('summary: counts by protocol', summary.includes('4 SSH') && summary.includes('2 RDP') && summary.includes('2 VNC'), summary)
    mxCheck('summary: skipped by kind', skipped.includes('4 skipped') && skipped.includes('1 SFTP') && skipped.includes('1 Browser') && skipped.includes('1 Other (type 1)') && skipped.includes('1 No host name'), skipped)
    mxCheck('summary: one session is already here', (await mxText('import-dups')).includes('1 of them are already here'), await mxText('import-dups'))
    mxCheck('summary: both options ticked at first', await js(`document.querySelector('#import-folder').checked && document.querySelector('#import-skipdup').checked`))
    mxCheck('summary: the dialog says labels for the options', (await js(`document.querySelector('#import-dialog').textContent`)).includes('Put them in a folder named MobaXterm') && (await js(`document.querySelector('#import-dialog').textContent`)).includes('Skip sessions that are already here'))
    await mxShot('moba-import-summary')
    await js(`document.querySelector('#import-cancel').click()`)
    await sleep(300)
    mxCheck('cancel: nothing imported, dialog closed', !(await mxDialogOpen()) && (await js('window.api.listHosts()')).length === mxHostsBase)

    // 2. Import with the defaults (folder on, skip duplicates on).
    await mxStart()
    await mxChoose('found')
    await waitFor(mxDialogOpen, 5000, 'moba summary dialog 2')
    await mxSubmit()
    await waitFor(async () => (await mxHosts()).length === 7, 10000, 'imported hosts')
    await sleep(500)
    const imp = await mxHosts()
    const byName = (n) => imp.find((h) => h.name === n)
    mxCheck('import: 7 new hosts (the duplicate was left out)', imp.length === 7 && !byName('Web server'), imp.map((h) => h.name))
    mxCheck('import: notice with the counts', (await fmNotice()) === 'Imported 7 sessions from MobaXterm (5 skipped).', await fmNotice())
    mxCheck('import: all under MobaXterm with their own folders', byName('Jump key')?.folder === 'MobaXterm' && byName('Build box')?.folder === 'MobaXterm/Lab/Build' && byName('Acme prod')?.folder === 'MobaXterm/Customers/Acme' && byName('Odd #1 name')?.folder === 'MobaXterm/Lab', imp.map((h) => `${h.name}:${h.folder}`))
    mxCheck('import: protocols and ports', byName('Acme prod')?.protocol === 'rdp' && byName('Acme prod')?.port === 3390 && byName('Acme prod')?.username === 'svc-acme' && byName('Remote desktop')?.port === 3389 && byName('Console')?.protocol === 'vnc' && byName('Console')?.port === 5900 && byName('Gateway view')?.port === 5901 && byName('Build box')?.protocol === 'ssh')
    mxCheck('import: SSH user, key and X11', byName('Jump key')?.username === 'root' && byName('Jump key')?.authType === 'key' && byName('Jump key')?.keyPath === `${process.env['SystemDrive'] || 'C:'}\\Users\\tester\\.ssh\\id_ed25519.ppk` && byName('Jump key')?.x11 === false && byName('Build box')?.x11 === true && byName('Build box')?.authType === 'password')
    mxCheck('import: no passwords, no pass phrases', imp.every((h) => !h.hasPassword && !h.hasPassphrase))
    mxCheck('import: the list shows the MobaXterm folder, open', await js(`[...document.querySelectorAll('#hosts .folder-row')].some(r => r.dataset.path === 'MobaXterm/Lab/Build') && !!document.querySelector('#hosts li.folder.open > .folder-row[data-path="MobaXterm"]')`))
    mxCheck('import: the already-saved host was not touched', (await js('window.api.listHosts()')).filter((h) => h.name === 'Web server').length === 1)
    await mxShot('moba-import-list')

    // 3. Again with the defaults: all of it is already here.
    await mxStart()
    await mxChoose('found')
    await waitFor(mxDialogOpen, 5000, 'moba summary dialog 3')
    mxCheck('again: the summary says all 8 are already here', (await mxText('import-dups')).includes('8 of them are already here'), await mxText('import-dups'))
    await mxSubmit()
    await waitFor(async () => (await fmNotice()).startsWith('Imported 0 sessions'), 5000, 'imported nothing')
    mxCheck('again: nothing added', (await mxHosts()).length === 7 && (await fmNotice()) === 'Imported 0 sessions from MobaXterm (12 skipped).', await fmNotice())

    // 4. Without the folder and without the duplicate check: top-level folders, every session again.
    await mxStart()
    await mxChoose('found')
    await waitFor(mxDialogOpen, 5000, 'moba summary dialog 4')
    await mxSet(false, false)
    await mxSubmit()
    await waitFor(async () => (await mxHosts()).length === 7 + 8, 10000, 'second import')
    await sleep(400)
    const imp2 = (await mxHosts()).filter((h) => !h.folder?.startsWith('MobaXterm'))
    mxCheck('no folder + no duplicate check: 8 more, in the folders of the file itself', imp2.length === 8 && imp2.find((h) => h.name === 'Build box')?.folder === 'Lab/Build' && !imp2.find((h) => h.name === 'Console')?.folder && imp2.some((h) => h.name === 'Web server'), imp2.map((h) => `${h.name}:${h.folder}`))
    mxCheck('no folder + no duplicate check: said so', (await fmNotice()) === 'Imported 8 sessions from MobaXterm (4 skipped).', await fmNotice())

    // 5. A picked file (no installed one): Windows-1252 bytes, .mxtsessions, CRLF.
    const pickFile = path.join(mxTmp, 'export.mxtsessions')
    const line = (name, rest) => `${name}=#109#0%${rest}#MobaFont%10%0%0%-1%15%236,236,236%30,30,30%180,180,192%0%-1%0%%xterm%-1%-1%_Std_Colors_0_%80%24%0%1%-1%<none>%%0#0# #-1`
    fs.writeFileSync(pickFile, Buffer.from(['[Bookmarks]', 'SubRep=Café\\Ext', 'ImgNum=41', line('Café ünicode', 'example.test%22%tester%%-1%-1'), ''].join('\r\n'), 'latin1'))
    process.env.TERMBRIDGE_TEST_MOBA_FILE = ''
    process.env.TERMBRIDGE_TEST_MOBA_PICK = pickFile
    await mxStart()
    await waitFor(mxDialogOpen, 5000, 'moba summary dialog for the picked file')
    mxCheck('picked file: no choice dialog when no installed file exists, summary right away', !(await js(`document.querySelector('#prompt-dialog').open`)) && (await mxText('import-summary')).includes('1 SSH') && (await mxText('import-skipped')) === '')
    await mxSubmit()
    await waitFor(async () => (await mxHosts()).some((h) => h.name === 'Café ünicode'), 10000, 'picked file import')
    mxCheck('picked file: Windows-1252 name and folder decoded', (await mxHosts()).find((h) => h.name === 'Café ünicode')?.folder === 'MobaXterm/Café/Ext')
    // Choosing "Choose a file…" while an installed one exists uses the picked file.
    process.env.TERMBRIDGE_TEST_MOBA_FILE = mxFixture
    await mxStart()
    await mxChoose('pick')
    await waitFor(mxDialogOpen, 5000, 'moba summary dialog, choose a file')
    mxCheck('choose a file: the picked file is the one read', (await mxText('import-summary')).includes('1 SSH') && (await mxText('import-summary')).includes('0 RDP'), await mxText('import-summary'))
    await js(`document.querySelector('#import-cancel').click()`)
    await sleep(300)

    // 6. Not a sessions file, an empty one, one that is not there: a notice, no dialog.
    const noneFile = path.join(mxTmp, 'none.ini')
    fs.writeFileSync(noneFile, '[Misc]\r\nConfVersion=1\r\n[Bookmarks]\r\nSubRep=\r\nT=#98#1%h%23\r\n')
    process.env.TERMBRIDGE_TEST_MOBA_FILE = ''
    process.env.TERMBRIDGE_TEST_MOBA_PICK = noneFile
    await mxStart()
    await waitFor(async () => (await fmNotice()).includes('No SSH, RDP or VNC sessions'), 5000, 'no sessions notice')
    mxCheck('only unsupported sessions: a notice, no dialog', !(await mxDialogOpen()))
    process.env.TERMBRIDGE_TEST_MOBA_PICK = path.join(mxTmp, 'missing.ini')
    await mxStart()
    await waitFor(async () => (await fmNotice()).includes('could not be read'), 5000, 'unreadable notice')
    mxCheck('missing file: a notice with no path in it, no dialog', !(await mxDialogOpen()) && !(await fmNotice()).includes('missing'), await fmNotice())
    // Cancelling the file dialog (here: no file given) does nothing.
    process.env.TERMBRIDGE_TEST_MOBA_PICK = ''
    await js(`document.querySelector('#notice').textContent = ''`)
    await mxStart()
    await sleep(500)
    mxCheck('no file chosen: nothing happens', !(await mxDialogOpen()) && (await fmNotice()) === '')

    // 7. The event log: counts only. Neither the saved vault nor the logs hold a password or a name from the file.
    const mxEvents = (await js(`window.api.eventLog()`)).filter((e) => e.source === 'moba').map((e) => e.message)
    const allEvents = JSON.stringify(await js(`window.api.eventLog()`))
    const logDir = path.join(profile, 'logs')
    const logFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).map((n) => fs.readFileSync(path.join(logDir, n), 'utf8')).join('\n') : ''
    const secrets = ['Web server', 'Jump key', 'Build box', 'Acme', 'tester', 'deploy', 'root', '10.0.0.', 'example.test', 'id_ed25519', 'DECOY', 'Caf', 'moba-sessions', 'export.mxtsessions', 'missing.ini', mxTmp]
    mxCheck('event log: lines about the import, counts only', mxEvents.length >= 5 && mxEvents.some((m) => /^MobaXterm file read: 4 SSH, 2 RDP, 2 VNC, 4 skipped$/.test(m)) && mxEvents.some((m) => /^MobaXterm import: 7 added, 5 skipped$/.test(m)), mxEvents)
    mxCheck('event log and log files: no names, hosts, users or paths from the file', secrets.every((s) => !mxEvents.join('\n').includes(s) && !logFiles.split('\n').filter((l) => / moba: /.test(l)).join('\n').includes(s)) && !allEvents.includes('DECOY') && !logFiles.includes('DECOY'), mxEvents)
    const vault = fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')
    mxCheck('the saved hosts hold no password data from the file', !vault.includes('DECOY') && !(await js('window.api.listHosts()')).some((h) => h.hasPassword && mxHostsBefore.includes(h.id) === false))
  } catch (err) {
    mx.error = err.message
  }
  // Leave things as found.
  try {
    delete process.env.TERMBRIDGE_TEST_MOBA_FILE
    delete process.env.TERMBRIDGE_TEST_MOBA_PICK
    if (await js(`document.querySelector('#import-dialog').open`)) await js(`document.querySelector('#import-cancel').click()`)
    for (const h of await js('window.api.listHosts()')) if (!mxHostsBefore.includes(h.id) || (h.name === 'Web server' && h.host === '10.0.0.5')) await js(`window.api.deleteHost(${JSON.stringify(h.id)})`)
    await js(`window.api.setFolders(${JSON.stringify(mxFoldersBefore)})`)
    await js(mxCollapsedBefore === null ? `localStorage.removeItem('termbridge.collapsedFolders')` : `localStorage.setItem('termbridge.collapsedFolders', ${JSON.stringify(mxCollapsedBefore)})`)
    await fmRefresh()
    fs.rmSync(mxTmp, { recursive: true, force: true })
  } catch (err) {
    mx.cleanupError = err.message
  }
  mx.ok = mx.failed.length === 0 && !mx.error && !mx.cleanupError

  // ---- Import mRemoteNG connections (0.32.0): scripts/mrng-section.cjs.
  ui.mrng = await require('./mrng-section.cjs')({ wc, js, waitFor, sleep, fs, path, profile, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })

  // ---- Password profiles (0.22.0): named user name + password that hosts sign in with. Resolution happens in the main process (Store.getHost), so the
  // test connects to the fake SSH server and reads which logins it was offered (`authAttempts`). The manager dialog, the host editor's "Sign in with",
  // the right-click "Password profile" sub-menu (host and folder), the refused-password save, the vault round trip and the event log (counts only).
  const pf = (ui.profiles = { ok: false, failed: [], checks: {} })
  const pfCheck = (name, cond, detail) => {
    pf.checks[name] = !!cond
    if (!cond) pf.failed.push(detail === undefined ? name : `${name}: ${JSON.stringify(detail)}`)
  }
  const pfKeepSession = sessionId
  const pfKeepShell = shellStream
  const pfHostsBefore = (await js('window.api.listHosts()')).map((h) => h.id)
  const pfProfilesBefore = (await js('window.api.listProfiles()')).map((p) => p.id)
  const pfFoldersBefore = await js('window.api.listFolders()')
  const pfTabsBefore = await js(`document.querySelectorAll('.tab').length`)
  const pfActiveBefore = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const pfSaveDialog = dialog.showSaveDialog
  const pfOpenDialog = dialog.showOpenDialog
  const pfShotDir = process.env.TERMBRIDGE_TEST_SHOTS
  const pfShot = async (name) => {
    if (!pfShotDir) return
    wc.invalidate()
    await sleep(600)
    fs.mkdirSync(pfShotDir, { recursive: true })
    fs.writeFileSync(path.join(pfShotDir, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const q = JSON.stringify
  const pfProfiles = () => js('window.api.listProfiles()')
  const pfProfile = async (name) => (await pfProfiles()).find((p) => p.name === name)
  const pfHost = (name) => hostInfo(name)
  const pfRowText = (name) => js(`(${rowOf(name)})?.title ?? null`)
  const pfTabCount = () => js(`document.querySelectorAll('.tab').length`)
  const pfNotice = () => js(`document.querySelector('#notice').textContent`)
  const pfNoticeIs = async (text) => {
    for (let i = 0; i < 25; i++) {
      if ((await pfNotice()) === text) return true
      await sleep(200)
    }
    return false
  }
  const pfConfirms = () => js(`window.__pfConfirms.slice()`)
  const pfConnect = async (name) => {
    await js(`(${rowOf(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  }
  const pfWaitConnected = (name) =>
    waitFor(() => js(`[...document.querySelectorAll('.tab')].some(t => t.textContent.includes(${q(name)}) && t.querySelector('.dot.connected'))`), 20000, `tab ${name} connected`)
  const pfCloseTabs = async () => {
    while ((await pfTabCount()) > pfTabsBefore) {
      await js(`document.querySelector('.tab.active button').click()`)
      await sleep(250)
    }
  }
  // Opens the host, signs in, and says which logins the server was offered meanwhile.
  const pfSignIn = async (name) => {
    const from = authAttempts.length
    await pfConnect(name)
    await pfWaitConnected(name)
    return authAttempts.slice(from)
  }
  const pfPrompt = async () => {
    await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 15000, 'password prompt')
    return js(`(() => ({
      title: document.querySelector('#prompt-title').textContent,
      message: document.querySelector('#prompt-message').textContent,
      labels: [...document.querySelectorAll('#prompt-fields label')].map(l => l.firstChild.textContent),
      saveVisible: !document.querySelector('#prompt-save-row').hidden,
      saveLabel: document.querySelector('#prompt-save-label').textContent,
      saveTicked: document.querySelector('#prompt-save').checked
    }))()`)
  }
  const pfAnswer = (text, save) =>
    js(`(() => { document.querySelector('#prompt-fields input').value = ${q(text)}; document.querySelector('#prompt-save').checked = ${!!save}; document.querySelector('#prompt-form').requestSubmit() })()`)
  const pfMenuLabels = (selector) => js(`[...document.querySelectorAll(${q(selector)})].map(b => b.querySelector('.label').textContent + (b.querySelector('.mark').textContent ? ' [x]' : '') + (b.disabled ? ' [disabled]' : ''))`)
  const pfMenuClick = (selector, label) => js(`[...document.querySelectorAll(${q(selector)})].find(b => b.querySelector('.label').textContent === ${q(label)}).click()`)
  const pfFolderMenu = (p) =>
    js(`[...document.querySelectorAll('#hosts .folder-row')].find(r => r.dataset.path === ${q(p)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 160 }))`)
  const pfHostMenu = (name) => js(`(${rowOf(name)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 160 }))`)
  const pfForm = () =>
    js(`(() => {
      const f = document.querySelector('#host-form'), s = f.elements.profileId
      return { options: [...s.options].map(o => o.textContent), value: s.value, user: f.elements.username.value, userDisabled: f.elements.username.disabled,
        pass: f.elements.password.value, passDisabled: f.elements.password.disabled, passPlaceholder: f.elements.password.placeholder,
        hint: document.querySelector('#profile-hint').textContent, hintHidden: document.querySelector('#profile-hint').hidden }
    })()`)
  const pfPick = (value) =>
    js(`(() => { const s = document.querySelector('#host-form').elements.profileId; s.value = ${q(value)}; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  const pfHostBase = { host: '127.0.0.1', port: PORT, authType: 'password', x11: false }
  const pfLogsText = () => {
    const dir = path.join(profile, 'logs')
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join('\n') : ''
  }
  const pfVaultFile = path.join(profile, 'profiles-vault.json')
  for (const login of ['pfuser:pfpass1', 'pfuser:pfpass2', 'pfuser:pfpass3', 'pfown:pfownpass']) acceptedLogins.add(login)
  await js(`window.__pfConfirms = []; window.confirm = (m) => (window.__pfConfirms.push(String(m)), true); 0`)
  try {
    await fmRefresh()
    // 1. Making profiles: name rules, nothing secret comes back, nothing readable on disk.
    const r1 = await js(`window.api.saveProfile({ name: '  Lab login ', username: ' pfuser ', password: 'pfpass1' })`)
    const r2 = await js(`window.api.saveProfile({ name: 'VNC pass', password: 'pfvncpw' })`)
    const dupName = await js(`window.api.saveProfile({ name: 'lab LOGIN', password: 'x' })`)
    const blankName = await js(`window.api.saveProfile({ name: '   ', password: 'x' })`)
    const list1 = await pfProfiles()
    const id1 = r1.id
    const id2 = r2.id
    pfCheck('profiles: two made, a repeated name (any case) and a blank name refused', r1.ok && r2.ok && !dupName.ok && /already/.test(dupName.message) && !blankName.ok && /needs a name/.test(blankName.message) && list1.length === pfProfilesBefore.length + 2, { dupName, blankName })
    pfCheck('profiles: names and user names are trimmed; no user name is empty text', list1.find((p) => p.id === id1)?.name === 'Lab login' && list1.find((p) => p.id === id1)?.username === 'pfuser' && list1.find((p) => p.id === id2)?.username === '', list1)
    pfCheck('profiles: the page learns only id, name, user name, whether a password is saved, and how many hosts use it', list1.every((p) => Object.keys(p).sort().join() === 'hasPassword,id,name,usedBy,username') && !JSON.stringify(list1).includes('pfpass') && !JSON.stringify(list1).includes('pfvncpw') && list1.every((p) => p.hasPassword === true && p.usedBy === 0), list1)
    const keep = await js(`window.api.saveProfile({ id: ${q(id1)}, name: 'Lab login', username: 'pfuser' })`)
    pfCheck('profiles: saving without a password keeps the saved one', keep.ok && (await pfProfile('Lab login')).hasPassword === true)
    const disk1 = fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')
    pfCheck('profiles: kept in hosts.json with the password encrypted', disk1.includes('"profiles"') && !disk1.includes('pfpass1') && !disk1.includes('pfvncpw') && JSON.parse(disk1).profiles.every((p) => typeof p.passwordEnc === 'string' && p.passwordEnc.length > 20))

    // 2. A host that signs in with a profile connects with the profile's user name and password, not its own.
    await js(`window.api.saveHost(${q({ ...pfHostBase, name: 'pf ssh', username: 'pfwrong', password: 'pfwrongpass', profileId: id1 })})`)
    await fmRefresh()
    const sshHost = await pfHost('pf ssh')
    pfCheck('host: the profile id is listed; the host keeps its own user name', sshHost?.profileId === id1 && sshHost.username === 'pfwrong' && sshHost.hasPassword === true, sshHost)
    const tip = await pfRowText('pf ssh')
    pfCheck('host list: the row shows the profile\'s user name and the tooltip names the profile', /pfuser@127\.0\.0\.1/.test(tip) && /Profile: Lab login/.test(tip) && !/pfwrong/.test(tip), tip)
    pfCheck('profiles: used by 1 host', (await pfProfile('Lab login')).usedBy === 1)
    const a1 = await pfSignIn('pf ssh')
    pfCheck('connect: the server was offered the profile\'s login (own user name and password not used)', a1.length === 1 && a1[0] === 'pfuser:pfpass1', a1)
    await pfCloseTabs()
    // A change of the profile's password reaches the next connect.
    await js(`window.api.saveProfile({ id: ${q(id1)}, name: 'Lab login', username: 'pfuser', password: 'pfpass2' })`)
    const a2 = await pfSignIn('pf ssh')
    pfCheck('connect: after the profile\'s password was changed, the new one is used', a2.length === 1 && a2[0] === 'pfuser:pfpass2', a2)
    await pfCloseTabs()

    // 3. The saved password is refused: the box offers to keep the new one, in the profile.
    await js(`window.api.saveProfile({ id: ${q(id1)}, name: 'Lab login', username: 'pfuser', password: 'pfbad' })`)
    const from3 = authAttempts.length
    await pfConnect('pf ssh')
    const box = await pfPrompt()
    pfCheck('refused: the box says so, asks for the password, and offers to save it to the profile with its name and host count', box.title === 'Password refused' && box.saveVisible && box.saveTicked === false && box.saveLabel === 'Save to profile "Lab login" (used by 1 host)' && box.labels.join() === 'Password' && /Authentication failed for 127\.0\.0\.1/.test(box.message) && !box.message.includes('pfuser'), box)
    await pfAnswer('pfpass3', true)
    await pfWaitConnected('pf ssh')
    pfCheck('refused: the retry used the typed password', JSON.stringify(authAttempts.slice(from3)) === JSON.stringify(['pfuser:pfbad', 'pfuser:pfpass3']), authAttempts.slice(from3))
    await waitFor(async () => /Saved to profile/.test(await pfNotice()), 5000, 'saved note')
    pfCheck('refused: a notice says where it was saved', (await pfNotice()) === 'Saved to profile "Lab login" (used by 1 host)', await pfNotice())
    await pfCloseTabs()
    const a3 = await pfSignIn('pf ssh')
    pfCheck('refused: ticked = the profile now has the typed password (next connect asks nothing)', a3.length === 1 && a3[0] === 'pfuser:pfpass3', a3)
    await pfCloseTabs()
    // Not ticked: the connection works this time, nothing is kept.
    await js(`window.api.saveProfile({ id: ${q(id1)}, name: 'Lab login', username: 'pfuser', password: 'pfbad' })`)
    await pfConnect('pf ssh')
    await pfPrompt()
    await pfAnswer('pfpass1', false)
    await pfWaitConnected('pf ssh')
    await pfCloseTabs()
    const from3b = authAttempts.length
    await pfConnect('pf ssh')
    const box2 = await pfPrompt()
    pfCheck('refused: not ticked = the profile still has the old password (asked again)', box2.saveVisible && authAttempts.slice(from3b).join() === 'pfuser:pfbad', authAttempts.slice(from3b))
    await js(`document.querySelector('#prompt-cancel').click()`)
    await waitFor(() => js(`!document.querySelector('#prompt-dialog').open`), 5000, 'prompt closed')
    await sleep(500)
    pfCheck('refused: cancelling the box does not connect', (await js(`!!document.querySelector('.tab.active .dot.connected')`)) === false)
    await pfCloseTabs()
    await js(`window.api.saveProfile({ id: ${q(id1)}, name: 'Lab login', username: 'pfuser', password: 'pfpass1' })`)

    // 4. A host with its own password, refused: the same box, the password is kept for that host.
    await js(`window.api.saveHost(${q({ ...pfHostBase, name: 'pf own', username: 'pfown', password: 'pfownwrong' })})`)
    await fmRefresh()
    await pfConnect('pf own')
    const box3 = await pfPrompt()
    pfCheck('refused, own password: the box offers to save it for this host', box3.saveVisible && box3.saveLabel === 'Save this password for this host' && /Authentication failed for pfown@127\.0\.0\.1/.test(box3.message), box3)
    await pfAnswer('pfownpass', true)
    await pfWaitConnected('pf own')
    await waitFor(async () => (await pfNotice()) === 'Password saved for this host', 5000, 'own note')
    await pfCloseTabs()
    const a4 = await pfSignIn('pf own')
    pfCheck('refused, own password: kept in the host, the next connect uses it', a4.length === 1 && a4[0] === 'pfown:pfownpass' && (await pfHost('pf own')).hasPassword, a4)
    await pfCloseTabs()

    // 5. The host editor: "Sign in with".
    await hostMenuItem('pf ssh', 'Edit')
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'host editor')
    const f1 = await pfForm()
    pfCheck('editor: the list has the own sign-in, each profile by name, and Manage profiles…', f1.options.join('|') === `This host's own user name and password|Lab login|VNC pass|Manage profiles…` && f1.value === id1, f1)
    pfCheck('editor: with a profile, User name shows the profile\'s and is disabled; Password says "from profile" and is disabled', f1.user === 'pfuser' && f1.userDisabled && f1.passDisabled && f1.passPlaceholder === 'from profile' && !f1.hintHidden && /Lab login/.test(f1.hint), f1)
    pfCheck('editor: the hint is capitalised properly', f1.hint === 'Profile "Lab login": user name pfuser, password saved. Used by 1 host.', f1.hint)
    pfCheck('editor: disabled boxes look muted (lower opacity, dashed border)', await js(`(() => { const f = document.querySelector('#host-form'); const d = getComputedStyle(f.elements.username), e = getComputedStyle(f.elements.host); return Number(d.opacity) < 0.8 && Number(e.opacity) === 1 && d.borderStyle.includes('dashed') && d.color !== e.color })()`))
    await pfShot('profile-host-form')
    await pfPick(id2)
    const f2 = await pfForm()
    pfCheck('editor: a profile without a user name leaves User name usable, with the host\'s own back in it; Password is the profile\'s', f2.user === 'pfwrong' && !f2.userDisabled && f2.passDisabled && /no user name/.test(f2.hint), f2)
    await pfPick('')
    const f3 = await pfForm()
    pfCheck('editor: the own sign-in makes both boxes usable again', f3.user === 'pfwrong' && !f3.userDisabled && !f3.passDisabled && f3.hintHidden && f3.passPlaceholder === 'Saved. Leave blank to keep it', f3)
    await pfPick(id1)
    await js(`(() => { const s = document.querySelector('#host-form').elements.authType; s.value = 'key'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    const f4 = await pfForm()
    pfCheck('editor: with a key as the sign-in method the profile still sets the user name', f4.user === 'pfuser' && f4.userDisabled && /Only the user name/.test(f4.hint), f4)
    await js(`(() => { const s = document.querySelector('#host-form').elements.authType; s.value = 'password'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    // Manage profiles… opens the manager and leaves the choice as it was.
    await pfPick('\u0000manage')
    await waitFor(() => js(`document.querySelector('#profiles-dialog').open`), 5000, 'manager from the editor')
    pfCheck('editor: "Manage profiles…" opens the manager and the choice goes back to what it was', (await pfForm()).value === id1)
    await js(`document.querySelector('#pf-close').click()`)
    await waitFor(() => js(`!document.querySelector('#profiles-dialog').open && document.querySelector('#host-dialog').open`), 5000, 'back in the editor')
    // Saving keeps the host's OWN user name even though the profile's was shown.
    await js(`document.querySelector('#host-form').requestSubmit()`)
    await waitFor(() => js(`!document.querySelector('#host-dialog').open`), 5000, 'editor saved')
    await fmRefresh()
    const sshAfter = await pfHost('pf ssh')
    pfCheck('editor: saving with a profile keeps the host\'s own user name and password and the profile', sshAfter.username === 'pfwrong' && sshAfter.profileId === id1 && sshAfter.hasPassword === true, sshAfter)
    // A new host with a profile, and a duplicate of a host with one.
    await js(`document.querySelector('#add-host').click()`)
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'new host editor')
    pfCheck('editor: a new host starts with its own sign-in selected', (await pfForm()).value === '')
    await js(`(() => { const f = document.querySelector('#host-form'); f.elements.name.value = 'pf new'; f.elements.host.value = '127.0.0.1'; f.elements.port.value = ${PORT} })()`)
    await pfPick(id1)
    await js(`document.querySelector('#host-form').requestSubmit()`)
    await waitFor(() => js(`!document.querySelector('#host-dialog').open`), 5000, 'new host saved')
    await fmRefresh()
    const newHost = await pfHost('pf new')
    pfCheck('editor: a new host saved with a profile has it and no own user name', newHost?.profileId === id1 && newHost.username === '', newHost)
    await hostMenuItem('pf ssh', 'Duplicate')
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'duplicate editor')
    pfCheck('duplicate: the copy starts with the same profile', (await pfForm()).value === id1)
    await js(`document.querySelector('#host-form').requestSubmit()`)
    await waitFor(() => js(`!document.querySelector('#host-dialog').open`), 5000, 'duplicate saved')
    await fmRefresh()
    pfCheck('duplicate: the copy was saved with the profile', (await pfHost('pf ssh (copy)'))?.profileId === id1)
    // A caller that knows nothing of profiles (the PuTTY import, "Move to folder") does not drop it; null does.
    await js(`window.api.saveHost(${q({ ...pfHostBase, id: sshAfter.id, name: 'pf ssh', username: 'pfwrong' })})`)
    pfCheck('save without a profile id keeps the stored one', (await pfHost('pf ssh')).profileId === id1)
    await js(`window.api.saveHost(${q({ ...pfHostBase, id: (await pfHost('pf ssh (copy)')).id, name: 'pf ssh (copy)', username: 'pfwrong', profileId: null })})`)
    await js(`window.api.saveHost(${q({ ...pfHostBase, id: (await pfHost('pf ssh (copy)')).id, name: 'pf ssh (copy)', username: 'pfwrong', profileId: 'no-such-profile' })})`)
    pfCheck('save with null clears the profile; an id that does not exist is not kept', (await pfHost('pf ssh (copy)'))?.profileId === undefined)

    // 6. The manager.
    await fmRefresh()
    await js(`document.querySelector('#profiles-open').click()`)
    await waitFor(() => js(`document.querySelector('#profiles-dialog').open`), 5000, 'manager')
    const rows = () => js(`[...document.querySelectorAll('#pf-list .pf-row')].map(r => [r.querySelector('.pf-name').textContent, r.querySelector('.pf-user').textContent, r.querySelector('.pf-used').textContent].join('|'))`)
    pfCheck('manager: lists each profile with its user name (or a dash) and how many hosts use it', JSON.stringify(await rows()) === JSON.stringify(['Lab login|pfuser|used by 2 hosts', 'VNC pass|—|not used']), await rows())
    pfCheck('manager: Edit and Delete wait for a choice', await js(`document.querySelector('#pf-edit').disabled && document.querySelector('#pf-delete').disabled`))
    await pfShot('profile-manager')
    const clickRow = (name) => js(`[...document.querySelectorAll('#pf-list .pf-row')].find(r => r.querySelector('.pf-name').textContent === ${q(name)}).click()`)
    const editField = (name, value) => js(`document.querySelector('#profile-form').elements.${name}.value = ${q(value)}`)
    const submitEdit = () => js(`document.querySelector('#profile-form').requestSubmit()`)
    await js(`document.querySelector('#pf-new').click()`)
    await waitFor(() => js(`document.querySelector('#profile-edit-dialog').open`), 5000, 'new profile form')
    pfCheck('manager: New opens an empty form; no clear box yet', (await js(`document.querySelector('#profile-form').elements.name.value`)) === '' && (await js(`document.querySelector('#profile-clear-row').hidden`)))
    await editField('name', ' third PROFILE ')
    await editField('username', 'pfthird')
    await editField('password', 'pfthirdpw')
    await submitEdit()
    await waitFor(() => js(`!document.querySelector('#profile-edit-dialog').open`), 5000, 'third saved')
    pfCheck('manager: the new profile is in the list', (await rows()).includes('third PROFILE|pfthird|not used'), await rows())
    await js(`document.querySelector('#pf-new').click()`)
    await waitFor(() => js(`document.querySelector('#profile-edit-dialog').open`), 5000, 'duplicate name form')
    await editField('name', 'Third Profile')
    await submitEdit()
    await sleep(400)
    pfCheck('manager: a repeated name shows the problem and keeps the form open', (await js(`document.querySelector('#profile-edit-dialog').open`)) && /already a profile/.test(await js(`document.querySelector('#profile-error').textContent`)))
    await js(`document.querySelector('#profile-cancel').click()`)
    await clickRow('third PROFILE')
    await js(`document.querySelector('#pf-edit').click()`)
    await waitFor(() => js(`document.querySelector('#profile-edit-dialog').open`), 5000, 'edit form')
    const ef = await js(`(() => { const f = document.querySelector('#profile-form'); return { name: f.elements.name.value, user: f.elements.username.value, pw: f.elements.password.value, ph: f.elements.password.placeholder, clearShown: !document.querySelector('#profile-clear-row').hidden } })()`)
    pfCheck('manager: Edit fills the form; the password box is blank with a "Saved" hint and a Clear box', ef.name === 'third PROFILE' && ef.user === 'pfthird' && ef.pw === '' && ef.ph === 'Saved. Leave blank to keep it' && ef.clearShown, ef)
    await submitEdit()
    await waitFor(() => js(`!document.querySelector('#profile-edit-dialog').open`), 5000, 'edit saved blank')
    pfCheck('manager: a blank password on edit keeps the saved one', (await pfProfile('third PROFILE')).hasPassword === true)
    await js(`document.querySelector('#pf-edit').click()`)
    await waitFor(() => js(`document.querySelector('#profile-edit-dialog').open`), 5000, 'edit form 2')
    await js(`document.querySelector('#profile-form').elements.clear.checked = true`)
    await submitEdit()
    await waitFor(() => js(`!document.querySelector('#profile-edit-dialog').open`), 5000, 'edit saved clear')
    pfCheck('manager: "Clear the saved password" clears it', (await pfProfile('third PROFILE')).hasPassword === false)
    const confirmsBefore = (await pfConfirms()).length
    await js(`document.querySelector('#pf-delete').click()`)
    await waitFor(async () => !(await rows()).some((r) => r.startsWith('third PROFILE')), 5000, 'third deleted')
    pfCheck('manager: deleting an unused profile asks nothing', (await pfConfirms()).length === confirmsBefore)
    // A used profile: the confirmation names the number of hosts.
    await js(`window.api.setHostsProfile([${q(sshAfter.id)}, ${q(newHost.id)}], ${q(id2)})`)
    await fmRefresh()
    await clickRow('VNC pass')
    await js(`document.querySelector('#pf-delete').click()`)
    await waitFor(async () => !(await rows()).some((r) => r.startsWith('VNC pass')), 5000, 'vnc pass deleted')
    const delConfirm = (await pfConfirms()).at(-1)
    pfCheck('manager: deleting a used profile confirms, saying how many hosts go back to their own sign-in', /VNC pass/.test(delConfirm) && /2 hosts/.test(delConfirm) && /own saved sign-in/.test(delConfirm), delConfirm)
    const afterDel = [await pfHost('pf ssh'), await pfHost('pf new')]
    pfCheck('manager: those hosts have no profile now (their own sign-in applies again)', afterDel.every((h) => h.profileId === undefined), afterDel)
    pfCheck('manager: the status line says how many went back', /2 hosts are back/.test(await js(`document.querySelector('#pf-status').textContent`)), await js(`document.querySelector('#pf-status').textContent`))
    await js(`document.querySelector('#pf-close').click()`)
    await waitFor(() => js(`!document.querySelector('#profiles-dialog').open`), 5000, 'manager closed')
    // Back to the state the rest relies on: VNC pass again (a new id), pf ssh and pf new on Lab login.
    const r2b = await js(`window.api.saveProfile({ name: 'VNC pass', password: 'pfvncpw' })`)
    const id2b = r2b.id
    await js(`window.api.setHostsProfile([${q(sshAfter.id)}, ${q(newHost.id)}], ${q(id1)})`)
    await fmRefresh()

    // 7. Folders and the right-click menu.
    await js(`window.api.saveHost(${q({ ...pfHostBase, name: 'pf f1', username: 'tester', password: 'secret', folder: 'PF' })})`)
    await js(`window.api.saveHost(${q({ ...pfHostBase, name: 'pf f2', username: 'tester', password: 'secret', folder: 'PF/Sub' })})`)
    await js(`window.api.saveHost(${q({ ...pfHostBase, name: 'pf f3', username: 'tester', password: 'secret', folder: 'PF/Sub/Deep' })})`)
    await fmRefresh()
    await pfFolderMenu('PF')
    const folderLabels = await pfMenuLabels('.menu button')
    pfCheck('folder menu: has Password profile', folderLabels.some((l) => l === 'Password profile'), folderLabels)
    await pfMenuClick('.menu button', 'Password profile')
    await waitFor(() => js(`!!document.querySelector('.menu.submenu')`), 3000, 'folder sub-menu')
    const subLabels = await pfMenuLabels('.menu.submenu button')
    pfCheck('folder sub-menu: None (ticked: no host has a profile yet), each profile, Manage profiles…', subLabels.join('|') === 'None (own sign-in) [x]|Lab login|VNC pass|Manage profiles…', subLabels)
    await pfMenuClick('.menu.submenu button', 'Lab login')
    await waitFor(async () => (await pfHost('pf f3'))?.profileId === id1, 5000, 'folder profile applied')
    const folderHosts = [await pfHost('pf f1'), await pfHost('pf f2'), await pfHost('pf f3')]
    const folderConfirm = (await pfConfirms()).at(-1)
    pfCheck('folder: every host in it and in its sub-folders got the profile', folderHosts.every((h) => h.profileId === id1), folderHosts)
    pfCheck('folder: it asked first, with the count, the folder and the profile', /3 hosts/.test(folderConfirm) && /"PF"/.test(folderConfirm) && /Lab login/.test(folderConfirm), folderConfirm)
    pfCheck('folder: the notice says how many', await pfNoticeIs('Profile "Lab login" applied to 3 hosts.'), await pfNotice())
    // One host: no question, the current choice is ticked, the picture for the screenshot.
    await pfHostMenu('pf f1')
    await pfMenuClick('.menu button', 'Password profile')
    await waitFor(() => js(`!!document.querySelector('.menu.submenu')`), 3000, 'host sub-menu')
    const hostSub = await pfMenuLabels('.menu.submenu button')
    pfCheck('host sub-menu: the profile in use is ticked', hostSub.join('|') === 'None (own sign-in)|Lab login [x]|VNC pass|Manage profiles…', hostSub)
    await pfShot('profile-submenu')
    const confirmsMid = (await pfConfirms()).length
    await pfMenuClick('.menu.submenu button', 'VNC pass')
    await waitFor(async () => (await pfHost('pf f1'))?.profileId === id2b, 5000, 'single host profile')
    pfCheck('host sub-menu: one host is changed without a question', (await pfConfirms()).length === confirmsMid && (await pfHost('pf f2')).profileId === id1)
    await pfHostMenu('pf f1')
    await pfMenuClick('.menu button', 'Password profile')
    await waitFor(() => js(`!!document.querySelector('.menu.submenu')`), 3000, 'host sub-menu 2')
    await pfMenuClick('.menu.submenu button', 'None (own sign-in)')
    await waitFor(async () => (await pfHost('pf f1'))?.profileId === undefined, 5000, 'single host none')
    pfCheck('host sub-menu: None (own sign-in) takes the profile off', await pfNoticeIs('1 host back to their own sign-in.'), await pfNotice())
    await pfFolderMenu('PF')
    await pfMenuClick('.menu button', 'Password profile')
    await waitFor(() => js(`!!document.querySelector('.menu.submenu')`), 3000, 'folder sub-menu 2')
    await pfMenuClick('.menu.submenu button', 'None (own sign-in)')
    await waitFor(async () => (await pfHost('pf f3'))?.profileId === undefined, 5000, 'folder none')
    pfCheck('folder: None asks first (with the count) and puts all back', /3 hosts/.test((await pfConfirms()).at(-1)) && /own sign-in/.test((await pfConfirms()).at(-1)) && (await Promise.all(['pf f1', 'pf f2', 'pf f3'].map(pfHost))).every((h) => h.profileId === undefined))
    // Esc closes the sub-menu with the menu; a click outside too.
    await pfHostMenu('pf f1')
    await pfMenuClick('.menu button', 'Password profile')
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    pfCheck('menu: Esc closes the sub-menu together with the menu', await js(`!document.querySelector('.menu')`))

    // 8. The vault carries profiles and which host uses which; importing never doubles a profile.
    await js(`window.api.setHostsProfile([${q((await pfHost('pf f1')).id)}], ${q(id2b)})`)
    await fmRefresh()
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: pfVaultFile })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [pfVaultFile] })
    const exported = await js(`window.api.exportVault('pf-vault-pass')`)
    const vaultText = fs.readFileSync(pfVaultFile, 'utf8')
    pfCheck('vault: exported; nothing readable in the file', exported.ok && !vaultText.includes('pfpass') && !vaultText.includes('Lab login') && !vaultText.includes('pfvncpw'))
    const idsOf = async () => (await pfProfiles()).map((p) => p.id).sort().join()
    const wantIds = [id1, id2b].sort().join()
    pfCheck('vault: before the change the profiles are as expected', (await idsOf()) === wantIds)
    // Change everything the file knows about: a password, a profile gone, a host back on its own sign-in.
    await js(`window.api.saveProfile({ id: ${q(id1)}, name: 'Lab login', username: 'pfuser', password: 'pfpass2' })`)
    await js(`window.api.deleteProfile(${q(id2b)})`)
    await js(`window.api.setHostsProfile([${q(sshAfter.id)}], null)`)
    await fmRefresh()
    const imp1 = await js(`window.api.importVault('pf-vault-pass')`)
    await fmRefresh()
    pfCheck('vault: import brings back the deleted profile with its id, the host links, and the changed password', imp1.ok && (await idsOf()) === wantIds && (await pfHost('pf f1')).profileId === id2b && (await pfHost('pf ssh')).profileId === id1 && (await pfHost('pf new')).profileId === id1, { imp1, ids: await idsOf() })
    const a5 = await pfSignIn('pf ssh')
    pfCheck('vault: the profile password came back too (the server accepts pfpass1, the changed pfpass2 would also pass, so the login is checked)', a5.join() === 'pfuser:pfpass1', a5)
    await pfCloseTabs()
    const imp2 = await js(`window.api.importVault('pf-vault-pass')`)
    pfCheck('vault: importing the same file twice does not double the profiles', imp2.ok && (await idsOf()) === wantIds && (await pfProfiles()).length === pfProfilesBefore.length + 2)
    // The same profile under another id (a vault from another PC): matched by name, hosts follow it.
    await js(`window.api.deleteProfile(${q(id1)})`)
    const r1c = await js(`window.api.saveProfile({ name: 'lab login', username: 'pfuser', password: 'pfpass2' })`)
    const imp3 = await js(`window.api.importVault('pf-vault-pass')`)
    await fmRefresh()
    const list3 = await pfProfiles()
    pfCheck('vault: a profile with the same name under another id is the same profile; hosts of the file follow it', imp3.ok && list3.length === pfProfilesBefore.length + 2 && list3.some((p) => p.id === r1c.id && p.name === 'lab login') && !list3.some((p) => p.id === id1) && (await pfHost('pf ssh')).profileId === r1c.id && (await pfHost('pf new')).profileId === r1c.id, { list3, host: await pfHost('pf ssh') })
    const a6 = await pfSignIn('pf ssh')
    pfCheck('vault: and its password is the file\'s', a6.join() === 'pfuser:pfpass1', a6)
    await pfCloseTabs()
    pfCheck('vault: a wrong passphrase imports nothing', (await js(`window.api.importVault('nope')`)).ok === false && (await pfProfiles()).length === pfProfilesBefore.length + 2)
    dialog.showSaveDialog = pfSaveDialog
    dialog.showOpenDialog = pfOpenDialog
    const idLab = r1c.id

    // 9. Deleting a profile sends its hosts back to their own saved sign-in (which is wrong here, so the server refuses it).
    await js(`window.api.setHostsProfile([${q(sshAfter.id)}], ${q(idLab)})`)
    const delCount = await js(`window.api.deleteProfile(${q(idLab)})`)
    await fmRefresh()
    pfCheck('delete: the hosts that used it are cleared and counted', delCount === 2 && (await pfHost('pf ssh')).profileId === undefined && (await pfHost('pf new')).profileId === undefined, delCount)
    const from9 = authAttempts.length
    await pfConnect('pf ssh')
    const box9 = await pfPrompt()
    pfCheck('delete: the host\'s own saved sign-in applies again', authAttempts.slice(from9).join() === 'pfwrong:pfwrongpass' && box9.saveLabel === 'Save this password for this host', { attempts: authAttempts.slice(from9), box9 })
    await js(`document.querySelector('#prompt-cancel').click()`)
    await waitFor(() => js(`!document.querySelector('#prompt-dialog').open`), 5000, 'prompt closed 2')
    await sleep(400)
    await pfCloseTabs()
    pfCheck('delete: an unknown profile id deletes nothing', (await js(`window.api.deleteProfile('nope')`)) === 0 && (await js(`window.api.setHostsProfile([${q(sshAfter.id)}], 'nope')`)) === 0)

    // 10. The event log: counts only. No profile name, user name, password, and nothing about hosts in the profile lines.
    const events = await js(`window.api.eventLog()`)
    const profileEvents = events.filter((e) => e.source === 'profile').map((e) => e.message)
    const okLine = (m) => /^Password profile (saved|saved \(after a refused sign-in\)|deleted \(\d+ hosts? back to their own sign-in\)|applied to \d+ hosts?|removed from \d+ hosts?)$/.test(m)
    pfCheck('event log: profile lines are fixed wording and counts', profileEvents.length >= 5 && profileEvents.every(okLine) && profileEvents.includes('Password profile saved') && profileEvents.includes('Password profile applied to 3 hosts') && profileEvents.includes('Password profile removed from 1 host') && profileEvents.some((m) => /^Password profile deleted \(2 hosts back/.test(m)), profileEvents)
    const allEvents = JSON.stringify(events)
    const logs = pfLogsText()
    const tokens = ['Lab login', 'lab login', 'VNC pass', 'third PROFILE', 'Third Profile', 'pfuser', 'pfpass', 'pfvncpw', 'pfthird', 'pfownpass', 'pfownwrong']
    const leaked = tokens.filter((t) => allEvents.includes(t) || logs.includes(t))
    pfCheck('event log and log files: no profile name, profile user name or password anywhere', leaked.length === 0, leaked)
    pfCheck('event log: a refused profile sign-in does not name the user', events.some((e) => /^Session \d+: could not connect \(authentication failed\)$/.test(e.message)) && !events.some((e) => /Authentication failed for|pfuser/.test(e.message)))
    const disk2 = fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')
    pfCheck('hosts.json: no password of a profile in clear', !['pfpass', 'pfvncpw', 'pfthirdpw'].some((t) => disk2.includes(t)))
  } catch (err) {
    pf.error = err.message
  }
  // Leave things as found.
  try {
    dialog.showSaveDialog = pfSaveDialog
    dialog.showOpenDialog = pfOpenDialog
    for (const id of ['profiles-dialog', 'profile-edit-dialog', 'host-dialog', 'prompt-dialog']) await js(`(() => { const d = document.querySelector('#${id}'); if (d.open) d.close() })()`)
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.confirm = () => true; 0`)
    while ((await pfTabCount()) > pfTabsBefore) {
      await js(`document.querySelector('.tab.active button').click()`)
      await sleep(250)
    }
    await js(`document.querySelectorAll('.tab')[${pfActiveBefore}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    for (const h of await js('window.api.listHosts()')) if (!pfHostsBefore.includes(h.id)) await js(`window.api.deleteHost(${q(h.id)})`)
    for (const p of await pfProfiles()) if (!pfProfilesBefore.includes(p.id)) await js(`window.api.deleteProfile(${q(p.id)})`)
    await js(`window.api.setFolders(${q(pfFoldersBefore)})`)
    for (const login of ['pfuser:pfpass1', 'pfuser:pfpass2', 'pfuser:pfpass3', 'pfown:pfownpass']) acceptedLogins.delete(login)
    fs.rmSync(pfVaultFile, { force: true })
    await fmRefresh()
  } catch (err) {
    pf.cleanupError = err.message
  }
  sessionId = pfKeepSession
  shellStream = pfKeepShell
  pf.ok = pf.failed.length === 0 && !pf.error && !pf.cleanupError

  // ---- Host colours: the editor's Colour field, the coloured icon in the list and on tabs, the tab stripe, and the live marker.
  // Runs while 'smoke box' has an open tab and sits at the top level; leaves the host as found (no colour).
  const hc = (ui.hostColors = {})
  const rowIconColor = (name) => js(`getComputedStyle((${rowOf(name)}).querySelector('svg')).color`)
  const smokeTabs = `[...document.querySelectorAll('.tab')].filter(t => t.textContent.includes('smoke box'))`
  hc.swatches = await js(`document.querySelectorAll('#host-form input[name=color]').length`)
  await hostMenuItem('smoke box', 'Edit')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'colour edit dialog')
  hc.noneSelected = await js(`document.querySelector('#host-form').elements.namedItem('color').value === ''`)
  await js(`(() => { const f = document.querySelector('#host-form'); f.querySelector('input[name=color][value=red]').click() })()`)
  hc.previewTint = await js(`getComputedStyle(document.querySelector('#icon-choices .icon-opt:not(.auto) svg')).color === 'rgb(240, 112, 112)'`)
  await js(`document.querySelector('#host-form').requestSubmit()`)
  await waitFor(async () => (await hostInfo('smoke box'))?.color === 'red', 5000, 'colour saved')
  await waitFor(async () => (await rowIconColor('smoke box')) === 'rgb(240, 112, 112)', 5000, 'red icon on row')
  hc.rowRed = true
  // The tab that was already open keeps its old look; a tab opened now wears the colour.
  const hcTabs = await js(`document.querySelectorAll('.tab').length`)
  const hcActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  hc.liveBefore = await js(`(${rowOf('smoke box')}).classList.contains('live')`)
  await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await waitFor(async () => (await js(`document.querySelectorAll('.tab').length`)) === hcTabs + 1, 5000, 'coloured tab opened')
  hc.tab = await js(`(() => { const t = [...document.querySelectorAll('.tab')].at(-1); return {
    icon: getComputedStyle(t.querySelector('svg')).color, stripe: getComputedStyle(t).boxShadow, striped: t.classList.contains('colored'), height: t.offsetHeight } })()`)
  hc.tabOk = hc.tab.icon === 'rgb(240, 112, 112)' && hc.tab.striped && hc.tab.stripe.includes('rgb(240, 112, 112)')
  // Uncoloured tabs are untouched: the older tab of the same host has no stripe class.
  hc.oldTabPlain = await js(`!${smokeTabs}[0].classList.contains('colored')`)
  // The live marker no longer recolours the icon.
  hc.liveAfter = await js(`(${rowOf('smoke box')}).classList.contains('live')`)
  hc.liveDot = await js(`getComputedStyle((${rowOf('smoke box')}).querySelector('.name'), '::after').content !== 'none'`)
  hc.liveKeepsRed = (await rowIconColor('smoke box')) === 'rgb(240, 112, 112)'
  // Close the extra tab again and put the focus back where it was, so later checks see the same tabs.
  await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
  await waitFor(async () => (await js(`document.querySelectorAll('.tab').length`)) === hcTabs, 5000, 'coloured tab closed')
  await js(`document.querySelectorAll('.tab')[${hcActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  // The colour survives a move to a folder and back.
  await pickFolder('smoke box', 'Lab/Build')
  await waitFor(async () => (await folderOf('smoke box')) === 'Lab/Build', 5000, 'move with colour')
  hc.keptThroughMove = (await hostInfo('smoke box')).color === 'red' && (await rowIconColor('smoke box')) === 'rgb(240, 112, 112)'
  await pickFolder('smoke box', '')
  await waitFor(async () => (await folderOf('smoke box')) === '', 5000, 'move with colour back')
  // The editor preselects the saved colour; None removes it again.
  await hostMenuItem('smoke box', 'Edit')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'colour edit dialog again')
  hc.editorPreselects = await js(`document.querySelector('#host-form').elements.namedItem('color').value === 'red'`)
  await js(`(() => { const f = document.querySelector('#host-form'); f.querySelector('input[name=color][value=""]').click(); f.requestSubmit() })()`)
  await waitFor(async () => !(await hostInfo('smoke box')).color, 5000, 'colour cleared')
  hc.colorGone = (await hostInfo('smoke box')).color === undefined
  await waitFor(async () => (await rowIconColor('smoke box')) !== 'rgb(240, 112, 112)', 5000, 'icon colour back to normal')
  hc.rowNormal = (await rowIconColor('smoke box')) === (await rowIconColor('nested box'))
  hc.cleaned = (await folderOf('smoke box')) === '' && (await js(`document.querySelectorAll('.tab').length`)) === hcTabs
  hc.ok = !!(hc.swatches === 9 && hc.noneSelected && hc.previewTint && hc.rowRed && hc.liveBefore && hc.tabOk && hc.oldTabPlain && hc.liveAfter && hc.liveDot &&
    hc.liveKeepsRed && hc.keptThroughMove && hc.editorPreselects && hc.colorGone && hc.rowNormal && hc.cleaned)

  // ---- Quick connect: an address typed in the host filter opens a temporary host (nothing saved), which can then be saved from the tab menu.
  // Leaves the tabs as found: every tab it opens is closed again, and the earlier active tab is focused.
  const qc = (ui.quick = { ok: false })
  const keepSession = sessionId
  const qTabs = () => js(`document.querySelectorAll('.tab').length`)
  const qTabCount = await qTabs()
  const qActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const qHostCount = (await js(`window.api.listHosts()`)).length
  const setFilter = (v) =>
    js(`(() => { const i = document.querySelector('#host-filter'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const hintText = () => js(`(() => { const h = document.querySelector('#quick-hint'); return h.hidden ? null : h.textContent })()`)
  const enterInFilter = () => js(`document.querySelector('#host-filter').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
  const qLabelTab = `[...document.querySelectorAll('.tab')].filter(t => t.textContent.includes('tester@127.0.0.1:22022'))`
  const tabMenu = async (selector, index) => {
    await js(`${selector}[${index}].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 40 }))`)
    return js(`[...document.querySelectorAll('.menu button .label')].map(e => e.textContent)`)
  }
  const menuClick = (label) => js(`[...document.querySelectorAll('.menu button')].find(b => b.textContent.includes(${JSON.stringify(label)})).click()`)
  const answerLogin = async (value, what) => {
    await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 10000, what)
    const fields = await js(`document.querySelectorAll('#prompt-fields input').length`)
    await js(`(() => { const i = document.querySelector('#prompt-fields input'); i.value = ${JSON.stringify(value)}; document.querySelector('#prompt-form').requestSubmit() })()`)
    return fields
  }
  qc.menuOnSavedTab = (await tabMenu(`[...document.querySelectorAll('.tab')]`, qActive)).includes('Save as host…') === false
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await sleep(200)

  // A plain word stays a filter: no hint, and Enter connects nothing.
  await setFilter('zzzz')
  qc.plainWordNoHint = (await hintText()) === null
  await enterInFilter()
  await sleep(300)
  qc.plainWordNoTab = (await qTabs()) === qTabCount
  await setFilter('')

  // A single saved host still connects as before.
  await setFilter('smoke box')
  qc.savedNoHint = (await hintText()) === null
  await enterInFilter()
  await waitFor(async () => (await qTabs()) === qTabCount + 1, 10000, 'saved host tab from filter')
  await waitFor(() => js(`document.querySelectorAll('.tab .dot.connected').length > 0 && [...document.querySelectorAll('.tab')].at(-1).querySelector('.dot').classList.contains('connected')`), 20000, 'saved host connected')
  qc.savedStillConnects = (await js(`[...document.querySelectorAll('.tab')].at(-1).textContent.includes('smoke box')`))
  await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
  await waitFor(async () => (await qTabs()) === qTabCount, 5000, 'saved host tab closed')
  await setFilter('')

  // An address: hint, Enter, password prompt, connected tab named as typed.
  await setFilter('tester@127.0.0.1:22022')
  qc.hint = await hintText()
  qc.hintOk = qc.hint === 'Enter: connect to tester@127.0.0.1:22022 (SSH)'
  await enterInFilter()
  qc.promptFields = await answerLogin('secret', 'quick connect password prompt')
  try {
    await waitFor(() => js(`${qLabelTab}.length === 1 && ${qLabelTab}[0].querySelector('.dot').classList.contains('connected')`), 20000, 'quick connect tab connected')
  } catch (err) {
    qc.dom = await js(`JSON.stringify({ dialog: document.querySelector('#prompt-dialog').open, title: document.querySelector('#prompt-title').textContent, tabs: [...document.querySelectorAll('.tab')].map(t => t.textContent + ' ' + t.querySelector('.dot').className), rows: (document.querySelector('.term.active .xterm-rows')?.textContent ?? '').trim().slice(-300) })`)
    throw err
  }
  qc.connected = true
  qc.filterCleared = (await js(`document.querySelector('#host-filter').value`)) === '' && (await hintText()) === null
  qc.notListed = (await js(`window.api.listHosts()`)).length === qHostCount && !(await js(`window.api.listHosts().then(hs => hs.some(h => h.name.includes('22022')))`))
  qc.notOnDisk = !fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8').includes('tester@127.0.0.1:22022')

  // The tab menu offers "Save as host…", which opens the editor prefilled; cancelling saves nothing.
  const qMenu = await tabMenu(qLabelTab, 0)
  qc.menu = qMenu.join('|')
  qc.hasSaveAs = qMenu.includes('Save as host…')
  await menuClick('Save as host')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'save as host dialog')
  qc.editor = await js(`(() => { const f = document.querySelector('#host-form').elements; return { protocol: f.namedItem('protocol').value, host: f.namedItem('host').value,
    port: f.namedItem('port').value, username: f.namedItem('username').value, name: f.namedItem('name').value, title: document.querySelector('#host-dialog-title').textContent } })()`)
  qc.editorPrefilled = qc.editor.protocol === 'ssh' && qc.editor.host === '127.0.0.1' && qc.editor.port === '22022' && qc.editor.username === 'tester'
  await js(`document.querySelector('#host-cancel').click()`)
  await waitFor(async () => !(await js(`document.querySelector('#host-dialog').open`)), 5000, 'save as host dialog closed')
  qc.cancelSavedNothing = (await js(`window.api.listHosts()`)).length === qHostCount

  // Duplicate tab works for a temporary host (it asks for the password again).
  await tabMenu(qLabelTab, 0)
  await menuClick('Duplicate tab')
  qc.dupPromptFields = await answerLogin('secret', 'duplicate tab password prompt')
  await waitFor(() => js(`${qLabelTab}.length === 2 && ${qLabelTab}.every(t => t.querySelector('.dot').classList.contains('connected'))`), 20000, 'duplicate tab connected')
  qc.duplicateConnects = true

  // Saving from the second tab's menu creates a normal host; the open tabs stay.
  await tabMenu(qLabelTab, 1)
  await menuClick('Save as host')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'save as host dialog again')
  await js(`(() => { const f = document.querySelector('#host-form'); f.elements.namedItem('name').value = 'quick saved box'; f.requestSubmit() })()`)
  await waitFor(async () => !!(await hostInfo('quick saved box')), 5000, 'quick host saved')
  const savedQuick = await hostInfo('quick saved box')
  qc.savedAsNew = savedQuick.host === '127.0.0.1' && savedQuick.port === 22022 && savedQuick.username === 'tester' && savedQuick.protocol === 'ssh' &&
    (await js(`window.api.listHosts()`)).length === qHostCount + 1 && (await qTabs()) === qTabCount + 2
  await hostMenuItem('quick saved box', 'Delete')
  await waitFor(async () => !(await hostInfo('quick saved box')), 5000, 'quick host deleted')

  // Close the quick tabs again.
  while ((await js(`${qLabelTab}.length`)) > 0) {
    await js(`${qLabelTab}[0].querySelector('button').click()`)
    await sleep(200)
  }
  await waitFor(async () => (await qTabs()) === qTabCount, 5000, 'quick tabs closed')
  await js(`document.querySelectorAll('.tab')[${qActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  sessionId = keepSession
  qc.ok = !!(qc.menuOnSavedTab && qc.plainWordNoHint && qc.plainWordNoTab && qc.savedNoHint && qc.savedStillConnects && qc.hintOk && qc.promptFields === 1 &&
    qc.connected && qc.filterCleared && qc.notListed && qc.notOnDisk && qc.hasSaveAs && qc.editorPrefilled && qc.cancelSavedNothing && qc.dupPromptFields === 1 &&
    qc.duplicateConnects && qc.savedAsNew)

  // ---- Find in terminal: Ctrl+Shift+S opens a find bar in the pane; it counts and steps through matches and keeps its keys from the remote host.
  // Opens a tab of its own (the fake server's latest shell is then the one to write into) and closes it again.
  const qf = (ui.find = { ok: false })
  const fTabCount = await qTabs()
  const fActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await waitFor(async () => (await qTabs()) === fTabCount + 1, 5000, 'find test tab')
  await waitFor(() => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ').includes('${GREETING}')`), 20000, 'find test tab shell')
  const rowsText = () => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
  shellStream.write('qfind7 one\r\nhay qfind7 two\r\nqfind7 three\r\n$ ')
  await waitFor(async () => (await rowsText()).includes('qfind7 three'), 10000, 'find test lines')
  const bar = (expr) => js(`(() => { const b = document.querySelector('.term.active .find-bar'); return b ? (${expr}) : null })()`)
  const counter = () => bar(`b.querySelector('.find-count').textContent`)
  const press2 = async (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await sleep(300)
  }
  qf.hiddenAtStart = await bar('b.hidden')
  const fromBytes = received.length
  await focusTerm()
  const trail = []
  const sample = async (tag) => trail.push(tag + ':' + (await js(`(() => { const a = document.activeElement; return a.tagName + '.' + a.className + ' hasFocus=' + document.hasFocus() })()`)))
  await sample('before')
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'S', modifiers: ['control', 'shift'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'S', modifiers: ['control', 'shift'] })
  for (const ms of [0, 50, 100, 200]) {
    await sleep(ms)
    await sample('t+' + ms)
  }
  qf.trail = trail
  qf.visible = (await bar('!b.hidden')) === true
  qf.focused = await bar('document.activeElement === b.querySelector("input")')
  await js(`(() => { const i = document.querySelector('.term.active .find-bar input'); i.value = 'qfind7'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await waitFor(async () => /^\d+ of 3$/.test((await counter()) ?? ''), 10000, 'find counter')
  qf.counter1 = await counter()
  // The highlights are drawn a moment after the counter updates.
  await waitFor(async () => (await js(`document.querySelectorAll('.term.active .xterm-decoration').length`)) >= 3, 5000, 'match highlights').catch(() => {})
  qf.decorations = await js(`document.querySelectorAll('.term.active .xterm-decoration').length`)
  await press2('Return')
  const afterEnter = await counter()
  qf.counter2 = afterEnter
  qf.moved = /^\d+ of 3$/.test(afterEnter ?? '') && afterEnter !== qf.counter1
  await press2('Return', ['shift'])
  qf.counter3 = await counter()
  qf.movedBack = qf.counter3 === qf.counter1
  // Match case and Regex: a capital letter finds nothing with Match case on; a pattern finds all three with Regex on.
  await js(`document.querySelector('.term.active .find-bar button[title="Match case"]').click()`)
  await js(`(() => { const i = document.querySelector('.term.active .find-bar input'); i.value = 'QFIND7'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await waitFor(async () => (await counter()) === 'No matches', 10000, 'case-sensitive no match')
  await js(`document.querySelector('.term.active .find-bar button[title="Match case"]').click()`)
  await js(`document.querySelector('.term.active .find-bar button[title="Regular expression"]').click()`)
  await js(`(() => { const i = document.querySelector('.term.active .find-bar input'); i.value = 'q.ind[0-9]'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await waitFor(async () => /^\d+ of 3$/.test((await counter()) ?? ''), 10000, 'regex counter')
  qf.optionsWork = true
  await js(`document.querySelector('.term.active .find-bar button[title="Regular expression"]').click()`)
  await js(`(() => { const i = document.querySelector('.term.active .find-bar input'); i.value = 'qfind7'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await waitFor(async () => /^\d+ of 3$/.test((await counter()) ?? ''), 10000, 'plain counter again')
  qf.noKeysToServer = received.length === fromBytes
  // The shortcut again keeps the bar open and selects its text; a second tab does not show this tab's bar.
  await press2('S', ['control', 'shift'])
  qf.stillOpen = (await bar('!b.hidden')) === true && (await bar('b.querySelector("input").selectionStart === 0 && b.querySelector("input").selectionEnd === 6')) === true
  await press2('Escape')
  qf.hidden = (await bar('b.hidden')) === true
  qf.terminalFocused = await js(`document.activeElement === document.querySelector('.term.active .xterm-helper-textarea')`)
  qf.highlightsGone = (await js(`document.querySelectorAll('.term.active .xterm-decoration').length`)) === 0
  qf.noKeysAfterEscape = received.length === fromBytes
  // Find… is in the right-click menu and shortcut text is shown.
  await js(`document.querySelector('.term.active .term-wrap').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }))`)
  qf.menuItem = await js(`(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.textContent.includes('Find…')); return b ? { disabled: b.disabled, hint: b.querySelector('.hint')?.textContent } : null })()`)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await sleep(200)
  qf.menuOk = !!qf.menuItem && !qf.menuItem.disabled && qf.menuItem.hint === 'Ctrl+Shift+S'
  await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
  await waitFor(async () => (await qTabs()) === fTabCount, 5000, 'find test tab closed')
  await js(`document.querySelectorAll('.tab')[${fActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  await sleep(300)
  sessionId = keepSession
  qf.ok = !!(qf.hiddenAtStart === true && qf.visible && qf.focused && /^\d+ of 3$/.test(qf.counter1 ?? '') && qf.decorations >= 3 && qf.moved && qf.movedBack && qf.optionsWork &&
    qf.noKeysToServer && qf.stillOpen && qf.hidden && qf.terminalFocused && qf.highlightsGone && qf.noKeysAfterEscape && qf.menuOk)

  // ---- Terminal tools: copy all output, reset terminal, send signal, snippets. A tab of its own again, so shellStream is its shell.
  const tt = (ui.termTools = { ok: false })
  const tTabCount = await qTabs()
  const tActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await waitFor(async () => (await qTabs()) === tTabCount + 1, 5000, 'tools test tab')
  await waitFor(() => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ').includes('${GREETING}')`), 20000, 'tools test tab shell')
  const tRows = () => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
  const tNotice = () => js(`document.querySelector('#notice').textContent`)
  const tPress = async (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await sleep(300)
  }
  // The snippet menu: Ctrl+Shift+P opens the command palette since 0.24.0, so the Snippets button opens the menu.
  const tSnippetMenu = async () => {
    await js(`document.querySelector('#snippets').click()`)
    await sleep(300)
  }
  const openTermMenu = async (shift = false) => {
    await js(`document.querySelector('.term.active .term-wrap').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: ${shift}, clientX: 300, clientY: 150 }))`)
    await sleep(150)
  }
  const menuLabels = () => js(`[...document.querySelectorAll('.menu button .label')].map(e => e.textContent)`)
  const clickMenu = async (label) => {
    const found = await js(`(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
    await sleep(200)
    return found
  }
  const mouseOn = () => js(`!!document.querySelector('.term.active .xterm.enable-mouse-events')`)
  const tail = (from) => received.subarray(from).toString('latin1')

  // Copy all output: the whole buffer as text, with the wrapped long line back in one piece.
  shellStream.write('\r\ncopyall-1\r\ncopyall-2\r\n' + 'x'.repeat(300) + '\r\n$ ')
  await waitFor(async () => (await tRows()).includes('copyall-2'), 10000, 'copy-all lines')
  await openTermMenu()
  tt.menuLabels = (await menuLabels()).join('|')
  lastCopy = null
  tt.copyAllClicked = await clickMenu('Copy all output')
  await waitFor(() => lastCopy !== null, 5000, 'copy all output').catch(() => {})
  const copied = (lastCopy ?? '').split('\n')
  tt.copyLines = copied.length
  tt.copyHasGreeting = (lastCopy ?? '').includes(GREETING)
  tt.copyHasLines = copied.includes('copyall-1') && copied.includes('copyall-2')
  tt.longLines = copied.filter((l) => /^x+$/.test(l)).map((l) => l.length)
  tt.longWrapped = (await js(`[...document.querySelectorAll('.term.active .xterm-rows > div')].filter(r => r.textContent.includes('xxxxxxxx')).length`)) >= 2
  tt.noTrailingBlank = !!lastCopy && !lastCopy.endsWith('\n')
  tt.copyNotice = await tNotice()
  tt.copyAllOk = tt.copyAllClicked && tt.copyHasGreeting && tt.copyHasLines && tt.longLines.length === 1 && tt.longLines[0] === 300 && tt.longWrapped && tt.noTrailingBlank && /^Copied \d+ lines$/.test(tt.copyNotice)

  // Reset: mouse mode off again, screen cleared, and the remote side saw the window shrink by a column and return.
  shellStream.write('\x1b[?1002h')
  await waitFor(mouseOn, 5000, 'mouse mode on')
  tt.mouseBefore = true
  const winFrom = winChanges.length
  await openTermMenu(true) // Shift: the remote app has the mouse now
  tt.resetClicked = await clickMenu('Reset terminal')
  await waitFor(() => winChanges.length >= winFrom + 2, 5000, 'two window-change requests').catch(() => {})
  tt.winChanges = winChanges.slice(winFrom)
  tt.mouseAfter = await mouseOn()
  tt.cleared = !(await tRows()).includes(GREETING)
  tt.resetNotice = await tNotice()
  tt.resetOk = tt.resetClicked && tt.winChanges.length === 2 && tt.winChanges[0] === tt.winChanges[1] - 1 && !tt.mouseAfter && tt.cleared && tt.resetNotice.startsWith('Terminal reset.')

  // Signals: INT goes as Ctrl+C, TERM as an SSH signal request.
  let tFrom = received.length
  await openTermMenu()
  tt.signalOpened = await clickMenu('Send signal…')
  tt.signalLabels = (await menuLabels()).join('|')
  tt.intClicked = await clickMenu('INT (Ctrl+C)')
  await waitFor(() => tail(tFrom).includes('\x03'), 5000, 'Ctrl+C from the signal menu').catch(() => {})
  tt.intSent = tail(tFrom) === '\x03'
  await openTermMenu()
  await clickMenu('Send signal…')
  tt.termClicked = await clickMenu('TERM')
  await waitFor(() => signals.length > 0, 5000, 'signal request').catch(() => {})
  tt.signals = [...signals]
  tt.signalNotice = await tNotice()
  tt.signalOk = tt.signalOpened && tt.intClicked && tt.intSent && tt.termClicked && tt.signals.length === 1 && tt.signals[0] === 'TERM' && /^Sent TERM to the remote program\./.test(tt.signalNotice) &&
    tt.signalLabels === 'INT (Ctrl+C)|QUIT (Ctrl+\\)|TSTP (Ctrl+Z)|HUP|TERM|KILL|USR1|USR2'

  // Snippets: create three in the dialog, send them from the Ctrl+Shift+P menu, delete them again.
  await focusTerm()
  await js(`document.querySelector('#snippets').click()`)
  await sleep(200)
  tt.emptyMenu = (await menuLabels()).join('|')
  await clickMenu('Manage snippets…')
  tt.dialogOpen = await js(`document.querySelector('#snippets-dialog').open`)
  const setField = (sel, value) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const addSnippet = async (name, text, enter, hostName) => {
    await js(`document.querySelector('#sn-new').click()`)
    await setField('#sn-name', name)
    await setField('#sn-text', text)
    await js(`(() => { const c = document.querySelector('#sn-enter'); c.checked = ${enter}; c.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await js(`(() => { const s = document.querySelector('#sn-host'); const o = [...s.options].find(o => o.textContent === ${JSON.stringify(hostName)}); s.value = o ? o.value : ''; s.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  }
  tt.hostChoices = await js(`[...document.querySelector('#sn-host').options].map(o => o.textContent).join('|')`)
  await addSnippet('snip-all', 'echo snip-all', true, 'All hosts')
  await addSnippet('snip-host', 'echo snip-host', false, 'smoke box')
  await addSnippet('snip-multi', 'a\nb', true, 'All hosts')
  await js(`document.querySelector('#sn-save').click()`)
  await waitFor(async () => (await js(`document.querySelector('#sn-status').textContent`)) === 'Saved.', 5000, 'snippets saved')
  const saved = await js(`window.api.listSnippets()`)
  tt.saved = saved.map((s) => `${s.name}:${s.enter}:${s.hostId ? 'host' : 'all'}`).sort().join('|')
  await js(`document.querySelector('#sn-close').click()`)
  await sleep(200)
  await focusTerm()
  const pickSnippet = async (name) => {
    await tSnippetMenu()
    const labels = await js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label').textContent + (b.querySelector('.hint').textContent ? ' [' + b.querySelector('.hint').textContent + ']' : ''))`)
    const from = received.length
    const clicked = await clickMenu(name)
    // Wait for the bytes rather than a fixed pause: a short send (no Enter) can arrive a little
    // late, and a fixed pause then read nothing and lost the bytes to the next measurement.
    await waitFor(() => tail(from).length > 0, 3000, 'snippet bytes').catch(() => {})
    await sleep(200)
    return { labels, clicked, sent: tail(from) }
  }
  const p1 = await pickSnippet('snip-all')
  tt.menu = p1.labels.join('|')
  const p2 = await pickSnippet('snip-host')
  const p3 = await pickSnippet('snip-multi')
  tt.sent = [p1.sent, p2.sent, p3.sent]
  await openTermMenu()
  tt.termMenuHasSnippets = (await menuLabels()).includes('Snippets…')
  await clickMenu('Snippets…')
  tt.termMenuSnippets = (await menuLabels()).join('|')
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await sleep(200)
  // Delete all three.
  await js(`document.querySelector('#snippets').click()`)
  await clickMenu('Manage snippets…')
  for (let i = 0; i < 3; i++) await js(`document.querySelector('#sn-delete').click()`)
  await js(`document.querySelector('#sn-save').click()`)
  await waitFor(async () => (await js(`document.querySelector('#sn-status').textContent`)) === 'Saved.', 5000, 'snippets deleted')
  tt.remaining = (await js(`window.api.listSnippets()`)).length
  await js(`document.querySelector('#sn-close').click()`)
  await sleep(200)
  tt.snippetsOk = tt.dialogOpen && tt.emptyMenu === 'No snippets yet|Manage snippets…' && tt.hostChoices.startsWith('All hosts|') && tt.hostChoices.includes('smoke box') &&
    tt.saved === 'snip-all:true:all|snip-host:false:host|snip-multi:true:all' &&
    tt.menu === 'snip-all|snip-host [smoke box]|snip-multi|Manage snippets…' && p1.clicked && p2.clicked && p3.clicked &&
    p1.sent === 'echo snip-all\r' && p2.sent === 'echo snip-host' && p3.sent === 'a\rb\r' &&
    tt.termMenuHasSnippets && tt.termMenuSnippets === 'snip-all|snip-host|snip-multi|Manage snippets…' && tt.remaining === 0
  await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
  await waitFor(async () => (await qTabs()) === tTabCount, 5000, 'tools test tab closed')
  await js(`document.querySelectorAll('.tab')[${tActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  await sleep(300)
  sessionId = keepSession
  tt.ok = !!(tt.copyAllOk && tt.resetOk && tt.signalOk && tt.snippetsOk)

  // ---- Macros: record with Ctrl+Shift+R (real key events, focus in the terminal), save (encrypted),
  // replay with the pauses capped, stop on typing, manage (rename/delete), vault round trip, event log.
  // A tab of its own again; shellStream and sessionId are put back afterwards.
  const mc = (ui.macro = { ok: false })
  const mcKeepSession = sessionId
  const mcKeepShell = shellStream
  const mcTabs0 = await qTabs()
  const mcActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const mcSave = dialog.showSaveDialog
  const mcOpen = dialog.showOpenDialog
  const TYPED = 'zq7typedsecret'
  const PASTED = 'pasted-text'
  const EXPECT = TYPED + '\x1b[A' + '\t' + '\x03' + '\r' + PASTED
  try {
    await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await qTabs()) === mcTabs0 + 1, 5000, 'macro test tab')
    await waitFor(() => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ').includes('${GREETING}')`), 20000, 'macro test tab shell')
    const mcShot = async (name) => {
      if (!process.env.SMOKE_SHOTS) return
      fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
      fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, `macro-${name}.png`), (await wc.capturePage()).toPNG())
    }
    const mcCombo = async (keyCode) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: ['control', 'shift'] })
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: ['control', 'shift'] })
      await sleep(300)
    }
    const mcKey = async (keyCode, modifiers = []) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
      await sleep(40)
    }
    const mcType = async (text) => {
      for (const ch of text) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: ch })
        wc.sendInputEvent({ type: 'char', keyCode: ch })
        wc.sendInputEvent({ type: 'keyUp', keyCode: ch })
        await sleep(15)
      }
    }
    const mcMark = () => js(`(() => { const m = document.querySelector('.tab.active .macro'); return m ? { hidden: m.hidden, text: m.textContent, play: m.classList.contains('play'), color: getComputedStyle(m).color } : null })()`)
    const mcPromptOpen = () => js(`document.querySelector('#prompt-dialog').open`)
    const mcAnswer = async (name) => {
      await waitFor(mcPromptOpen, 5000, 'name dialog')
      const message = await js(`document.querySelector('#prompt-message').textContent`)
      await js(`(() => { const i = document.querySelector('#prompt-fields input'); i.value = ${JSON.stringify(name)}; document.querySelector('#prompt-form').requestSubmit() })()`)
      await waitFor(async () => !(await mcPromptOpen()), 5000, 'name dialog closed')
      await sleep(300)
      return message
    }
    const mcPaste = (text) => js(`(() => { const ta = document.querySelector('.term.active .xterm-helper-textarea'); const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(text)}); ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
    const mcMenu = async (selector) => {
      await js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 150 }))`)
      await sleep(150)
      return js(`[...document.querySelectorAll('.menu button')].map(b => ({ label: b.querySelector('.label').textContent, hint: b.querySelector('.hint').textContent, disabled: b.disabled }))`)
    }
    const mcClose = async () => {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await sleep(200)
    }
    const mcItem = (items, label) => items.find((i) => i.label === label)
    const mcArrival = (idx) => rxLog.find((e) => e.end > idx)?.t
    const mcGap = (from) => {
      const s = tail(from)
      return mcArrival(from + s.indexOf('\x03')) - mcArrival(from + s.indexOf('\t'))
    }
    const mcList = () => js(`window.api.listMacros()`)
    const mcRefresh = async () => {
      wc.send('data:changed')
      await sleep(400)
    }
    const oneWindow = () => tabWindows().length === 1

    // Record: the menus offer it, Ctrl+Shift+R starts it, the marker shows, the shortcut itself is never sent or recorded.
    await focusTerm()
    await sleep(200)
    let items = await mcMenu('.tab.active')
    mc.idleTabItem = mcItem(items, 'Start recording macro')
    await mcClose()
    items = await mcMenu('.term.active .term-wrap')
    mc.idleTermItem = mcItem(items, 'Start recording macro')
    await mcClose()
    await focusTerm()
    const f0 = received.length
    await mcCombo('R')
    await waitFor(async () => (await mcMark())?.hidden === false, 5000, 'macro marker')
    mc.mark = await mcMark()
    mc.recColor = await js(`getComputedStyle(document.querySelector('.tab.active .rec')).color`)
    await mcType(TYPED)
    await mcKey('Up')
    await mcKey('Tab')
    items = await mcMenu('.tab.active')
    mc.recItems = { stop: mcItem(items, 'Stop recording macro…'), start: !!mcItem(items, 'Start recording macro'), move: mcItem(items, 'Move to new window') }
    await mcClose()
    await focusTerm()
    // Moving the tab while recording is refused (Ctrl+Shift+D does nothing but say why).
    await mcCombo('D')
    await sleep(500)
    mc.recDetachRefused = oneWindow() && (await tNotice()).includes('Stop the macro')
    await sleep(2000) // with the 800 ms above and the 300 ms of the key: about 3 s since the Tab key
    await mcKey('C', ['control'])
    await mcKey('Return')
    await mcPaste(PASTED)
    await sleep(500)
    await mcShot('recording')
    await mcCombo('R')
    const askText = await mcAnswer('smoke macro')
    mc.askWarns = /password/.test(askText) && /encrypted/.test(askText) && /\(\d+ steps, [\d.]+ s\)/.test(askText)
    mc.markGone = (await mcMark())?.hidden === true
    mc.savedNotice = await tNotice()
    mc.recordedExact = tail(f0) === EXPECT
    mc.recorded = JSON.stringify(tail(f0))
    mc.recGap = mcGap(f0)
    const macs = await mcList()
    mc.list = macs
    mc.saved = macs.length === 1 && macs[0].name === 'smoke macro' && macs[0].steps >= 6 && macs[0].duration >= 3000 && Object.keys(macs[0]).sort().join() === 'duration,id,name,steps'
    const hostsJson = fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')
    mc.diskEncrypted = hostsJson.includes('stepsEnc') && hostsJson.includes('smoke macro') && !hostsJson.includes(TYPED) && !hostsJson.includes(PASTED) && !hostsJson.includes('\\u001b[A') && !/"s":/.test(hostsJson)

    // Replay it from the Snippets button's menu: the same bytes in the same order, the 3 s pause cut to about 2 s.
    await focusTerm()
    await tSnippetMenu()
    mc.menuLabels = (await js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label').textContent + (b.querySelector('.hint').textContent ? ' [' + b.querySelector('.hint').textContent + ']' : ''))`)).join('|')
    await mcShot('menu')
    const r0 = received.length
    mc.replayClicked = await clickMenu('smoke macro')
    await waitFor(async () => (await mcMark())?.hidden === false, 3000, 'replay marker')
    mc.playMark = await mcMark()
    await waitFor(async () => (await mcMark())?.hidden === true, 15000, 'replay finished')
    await sleep(400)
    mc.replayExact = tail(r0) === EXPECT
    mc.replayGap = mcGap(r0)
    mc.replayNotice = await tNotice()

    // A second macro with pauses, for the replay checks that need time: ten seconds of recording at most.
    await focusTerm()
    await mcCombo('R')
    await waitFor(async () => (await mcMark())?.hidden === false, 5000, 'second macro marker')
    const s0 = received.length
    await mcType('a1')
    await sleep(2500)
    await mcType('a2')
    await sleep(2500)
    await mcType('a3')
    await mcCombo('R')
    await mcAnswer('slow')
    mc.slowRecorded = tail(s0) === 'a1a2a3'
    // Replay it: the marker, "Stop macro" in the menu, no recording and no moving meanwhile.
    await focusTerm()
    await tSnippetMenu()
    const s1 = received.length
    await clickMenu('slow')
    await waitFor(() => tail(s1).includes('a1'), 3000, 'first slow step')
    mc.slowMark = await mcMark()
    items = await mcMenu('.term.active .term-wrap')
    mc.playItems = { stop: !!mcItem(items, 'Stop macro'), start: mcItem(items, 'Start recording macro'), move: mcItem(items, 'Move to new window') }
    await mcClose()
    await focusTerm()
    await mcCombo('D')
    await sleep(300)
    mc.playDetachRefused = oneWindow() && (await tNotice()).includes('Stop the macro')
    await waitFor(async () => (await mcMark())?.hidden === true, 15000, 'slow replay finished')
    await sleep(300)
    mc.slowReplayed = tail(s1) === 'a1a2a3'
    // Typing in the tab stops a replay, and the typed key still goes through.
    await focusTerm()
    await tSnippetMenu()
    const s2 = received.length
    await clickMenu('slow')
    await waitFor(() => tail(s2).includes('a1'), 3000, 'first slow step again')
    await mcType('k')
    await sleep(3000)
    mc.stopOnType = tail(s2) === 'a1k' && (await mcMark())?.hidden === true && (await tNotice()).includes('you typed')

    // Manage: names and summaries only, rename and delete work.
    await focusTerm()
    await js(`document.querySelector('#snippets').click()`)
    await sleep(200)
    await clickMenu('Manage snippets…')
    const dialogText = await js(`document.querySelector('#snippets-dialog').innerText`)
    mc.manageNoContent = !dialogText.includes(TYPED) && !dialogText.includes(PASTED) && !dialogText.includes('a1a2a3')
    mc.manageRows = await js(`[...document.querySelectorAll('#mc-list li')].map(li => li.innerText.replace(/\\s+/g, ' ').trim())`)
    const mcRowButton = (name, label) => js(`(() => { const li = [...document.querySelectorAll('#mc-list li')].find(l => l.querySelector('.mc-name').textContent === ${JSON.stringify(name)}); const b = li && [...li.querySelectorAll('button')].find(x => x.textContent === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true })()`)
    mc.renameClicked = await mcRowButton('slow', 'Rename')
    await mcAnswer('renamed slow')
    mc.afterRename = (await mcList()).map((m) => m.name).sort().join('|')
    mc.renameStatus = await js(`document.querySelector('#sn-status').textContent`)
    await js(`(() => { window.confirm = () => true })()`)
    mc.deleteClicked = await mcRowButton('renamed slow', 'Delete')
    await waitFor(async () => (await mcList()).length === 1, 5000, 'macro deleted')
    mc.afterDelete = (await mcList()).map((m) => m.name).join('|')
    mc.deleteStatus = await js(`document.querySelector('#sn-status').textContent`)
    mc.rowsAfter = await js(`document.querySelectorAll('#mc-list li').length`)
    await js(`document.querySelector('#sn-close').click()`)
    await sleep(200)

    // The main process refuses what the page should never send.
    const tooMany = Array.from({ length: 10001 }, () => ({ d: 0, s: 'a', b: false }))
    const badInputs = [[], tooMany, [{ d: 0, s: '', b: false }], [{ d: 'x', s: 'a', b: false }], [{ d: 0, s: 'x'.repeat(1000001), b: false }], 'not a list', null]
    const badResults = []
    for (const bad of badInputs) badResults.push(await js(`window.api.saveMacro('bad', ${JSON.stringify(bad)})`))
    mc.validation = badResults.every((r) => r.ok === false && r.message) && (await mcList()).length === 1

    // Vault export and import carry the macro.
    const vaultFile = path.join(profile, 'macro-vault.json')
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: vaultFile })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [vaultFile] })
    const exported = await js(`window.api.exportVault('macro-pass-123')`)
    const vaultText = fs.readFileSync(vaultFile, 'utf8')
    mc.vaultExport = exported.ok === true && !vaultText.includes('smoke macro') && !vaultText.includes(TYPED)
    const original = (await mcList())[0]
    await js(`window.api.deleteMacro(${JSON.stringify(original.id)})`)
    mc.vaultEmptied = (await mcList()).length === 0
    mc.wrongPassphrase = (await js(`window.api.importVault('wrong-pass')`)).ok === false
    const imported = await js(`window.api.importVault('macro-pass-123')`)
    const back = await mcList()
    const backSteps = await js(`window.api.getMacro(${JSON.stringify(original.id)})`)
    mc.vaultRoundTrip = imported.ok === true && back.length === 1 && back[0].id === original.id && back[0].name === 'smoke macro' && back[0].steps === original.steps && Array.isArray(backSteps) && backSteps.map((s) => s.s).join('') === EXPECT
    dialog.showSaveDialog = mcSave
    dialog.showOpenDialog = mcOpen
    await mcRefresh()

    // xterm's own replies (cursor position report, focus events) are sent on but never recorded;
    // what the user types is, Shift+F3 (a CSI ...R sequence like a cursor report) included.
    await focusTerm()
    await mcCombo('R')
    await waitFor(async () => (await mcMark())?.hidden === false, 5000, 'auto-reply test marker')
    const au0 = received.length
    shellStream.write('\x1b[?1004h')
    shellStream.write('\x1b[6n')
    await sleep(400)
    await js(`(() => { const ta = document.querySelector('.term.active .xterm-helper-textarea'); ta.blur(); ta.focus() })()`)
    await sleep(300)
    await mcType('z')
    await mcKey('F3', ['shift'])
    await sleep(300)
    const autoSent = tail(au0)
    shellStream.write('\x1b[?1004l')
    await sleep(200)
    await mcCombo('R')
    await mcAnswer('auto')
    const autoInfo = (await mcList()).find((m) => m.name === 'auto')
    const autoSteps = autoInfo ? await js(`window.api.getMacro(${JSON.stringify(autoInfo.id)})`) : null
    const autoJoined = (autoSteps ?? []).map((s) => s.s).join('')
    const autoF3 = autoSent.slice(autoSent.indexOf('z') + 1)
    mc.autoSent = JSON.stringify(autoSent)
    mc.autoMacro = JSON.stringify(autoJoined)
    mc.autoOk = !!autoInfo && /\x1b\[\d+;\d+R/.test(autoSent.slice(0, autoSent.indexOf('z'))) && autoSent.includes('\x1b[I') && autoSent.includes('\x1b[O') &&
      autoF3.length > 0 && autoJoined === 'z' + autoF3 && !autoJoined.includes('\x1b[I') && !autoJoined.includes('\x1b[O')
    if (autoInfo) await js(`window.api.deleteMacro(${JSON.stringify(autoInfo.id)})`)
    await mcRefresh()

    // A recording that reaches the size limit stops and goes on to the name dialog; cancelling discards it.
    await focusTerm()
    await mcCombo('R')
    await waitFor(async () => (await mcMark())?.hidden === false, 5000, 'limit test marker')
    await mcType('q')
    await mcPaste('p'.repeat(1000001))
    await waitFor(mcPromptOpen, 20000, 'limit name dialog')
    mc.limitMessage = await js(`document.querySelector('#prompt-message').textContent`)
    mc.limitStopped = (await mcMark())?.hidden === true
    await js(`document.querySelector('#prompt-cancel').click()`)
    await waitFor(async () => !(await mcPromptOpen()), 5000, 'limit dialog closed')
    await sleep(300)
    mc.limitDiscarded = (await tNotice()).includes('discarded') && (await mcList()).length === 1
    await sleep(1500)

    // The session ends while recording: the recording is thrown away, with a notice.
    await focusTerm()
    await mcCombo('R')
    await waitFor(async () => (await mcMark())?.hidden === false, 5000, 'disconnect test marker')
    await mcType('zz')
    lastClient.end()
    await waitFor(async () => (await mcMark())?.hidden === true, 10000, 'marker gone after the disconnect')
    mc.endDiscarded = (await tNotice()).includes('Recording discarded') && (await mcList()).length === 1
    // Reconnect (Enter in the closed tab), record again, and close the tab while recording.
    const shells0 = shellCount
    await focusTerm()
    await mcKey('Return')
    await waitFor(() => shellCount === shells0 + 1, 20000, 'reconnected shell')
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 10000, 'reconnected dot')
    await focusTerm()
    await mcCombo('R')
    await waitFor(async () => (await mcMark())?.hidden === false, 5000, 'close test marker')
    await mcType('yy')
    await js(`document.querySelector('.tab.active button').click()`)
    await waitFor(async () => (await qTabs()) === mcTabs0, 5000, 'macro test tab closed')
    mc.closeDiscarded = (await tNotice()).includes('Recording discarded') && (await mcList()).length === 1

    // A VNC tab has no macro items, and the shortcut says so (the host is not reachable: only the tab matters).
    await js(`window.api.saveHost({ protocol: 'vnc', name: 'vnc box', host: '127.0.0.1', port: 1, username: '', authType: 'password', x11: false })`)
    await mcRefresh()
    await js(`(${rowOf('vnc box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await qTabs()) === mcTabs0 + 1, 5000, 'vnc test tab')
    await sleep(800)
    items = await mcMenu('.tab.active')
    mc.vncItems = items.map((i) => i.label).join('|')
    await mcClose()
    await mcCombo('R')
    mc.vncNotice = await tNotice()
    mc.vncOk = !mc.vncItems.includes('macro') && /SSH terminal tabs only/.test(mc.vncNotice)
    await js(`document.querySelector('.tab.active button').click()`)
    await waitFor(async () => (await qTabs()) === mcTabs0, 5000, 'vnc test tab closed')
    const vncHost = await hostInfo('vnc box')
    if (vncHost) await js(`window.api.deleteHost(${JSON.stringify(vncHost.id)})`)

    // The event log: that it happened, never a macro's name. Delete the last macro (which also logs) and read the log files.
    const last = (await mcList())[0]
    await js(`window.api.deleteMacro(${JSON.stringify(last.id)})`)
    await mcRefresh()
    const macroEvents = (await js(`window.api.eventLog()`)).filter((e) => e.source === 'macro').map((e) => e.message)
    mc.events = macroEvents
    const logText = fs.readdirSync(path.join(profile, 'logs')).map((n) => fs.readFileSync(path.join(profile, 'logs', n), 'utf8')).join('')
    const macroCount = (re) => macroEvents.filter((m) => re.test(m)).length
    mc.eventsOk = macroCount(/^Macro recorded$/) >= 2 && macroCount(/^Macro replayed in Session \d+$/) === 2 && macroCount(/^Macro deleted$/) >= 2 &&
      macroEvents.every((m) => /^Macro (recorded|deleted|replayed in Session \d+)$/.test(m)) && !/smoke macro|renamed slow|Macro [a-z]+: /.test(logText)
    mc.logsClean = !logText.includes(TYPED) && !logText.includes(PASTED) && !logText.includes('a1a2') && !logText.includes('macro-pass-123')

    mc.hints = mc.idleTabItem?.hint === 'Ctrl+Shift+R' && mc.idleTermItem?.hint === 'Ctrl+Shift+R' && mc.idleTabItem?.disabled === false
    mc.recordOk = mc.hints && mc.mark?.text === '● MACRO' && mc.mark.color !== mc.recColor && mc.recItems.stop?.hint === 'Ctrl+Shift+R' && !mc.recItems.start && mc.recItems.move?.disabled === true &&
      mc.recDetachRefused && mc.askWarns && mc.markGone && mc.recordedExact && mc.recGap >= 2900 && mc.saved && mc.diskEncrypted && /saved/.test(mc.savedNotice)
    mc.replayOk = /^No snippets yet\|Macros\|smoke macro \[\d+ steps\]\|Manage snippets…$/.test(mc.menuLabels) && mc.replayClicked && mc.playMark?.text === '▶ MACRO' && mc.playMark.play && mc.replayExact &&
      mc.replayGap >= 1700 && mc.replayGap <= 2700 && /finished/.test(mc.replayNotice) && mc.slowRecorded && mc.slowMark?.text === '▶ MACRO' && mc.playItems.stop && mc.playItems.start?.disabled === true &&
      mc.playItems.move?.disabled === true && mc.playDetachRefused && mc.slowReplayed && mc.stopOnType
    mc.manageOk = mc.manageNoContent && mc.manageRows.length === 2 && mc.manageRows.every((r) => /^(slow|smoke macro) \d+ steps?, [\d.]+ s Rename Delete$/.test(r)) && mc.renameClicked && mc.afterRename === 'renamed slow|smoke macro' &&
      mc.renameStatus === 'Macro renamed.' && mc.deleteClicked && mc.afterDelete === 'smoke macro' && mc.deleteStatus === 'Macro deleted.' && mc.rowsAfter === 1
    mc.discardOk = /size limit/.test(mc.limitMessage) && mc.limitStopped && mc.limitDiscarded && mc.endDiscarded && mc.closeDiscarded
    mc.ok = !!(mc.recordOk && mc.replayOk && mc.manageOk && mc.validation && mc.vaultExport && mc.vaultEmptied && mc.wrongPassphrase && mc.vaultRoundTrip && mc.autoOk && mc.discardOk && mc.vncOk && mc.eventsOk && mc.logsClean)
  } catch (err) {
    mc.error = err.stack ?? err.message
  }
  dialog.showSaveDialog = mcSave
  dialog.showOpenDialog = mcOpen
  try {
    while ((await qTabs()) > mcTabs0) {
      await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
      await sleep(300)
    }
    for (const m of await js(`window.api.listMacros()`)) await js(`window.api.deleteMacro(${JSON.stringify(m.id)})`)
    const leftover = await hostInfo('vnc box')
    if (leftover) await js(`window.api.deleteHost(${JSON.stringify(leftover.id)})`)
    wc.send('data:changed')
    await sleep(400)
    await js(`document.querySelectorAll('.tab')[${mcActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
  } catch (err) {
    mc.cleanupError = err.message
    mc.ok = false
  }
  sessionId = mcKeepSession
  shellStream = mcKeepShell

  // ---- Typing in several tabs: the toolbar toggle ticks every SSH tab; typing and pasting in a ticked tab goes to the other ticked tabs
  // only; terminal replies, new tabs and unticked tabs stay alone; Stop and the shortcut turn it off. Each tab's shell is read from `shells`.
  const mu = (ui.multi = { ok: false })
  // The local terminals section (it runs first) turned the mode on and off once itself: only the lines added from here on are this section's.
  const muOnLines = (events) => events.filter((e) => e.source === 'ui' && /^Typing in several tabs turned on \(\d+ tabs?\)$/.test(e.message)).length
  const muOffLines = (events) => events.filter((e) => e.source === 'ui' && e.message === 'Typing in several tabs turned off').length
  const muBefore = await js(`window.api.eventLog()`).then((e) => ({ on: muOnLines(e), off: muOffLines(e) }))
  const muKeepSession = sessionId
  const muKeepShell = shellStream
  const muTabs0 = await qTabs()
  const muActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const muStrings = ['zq1multi', 'solo1multi', 'pasted-multi', 'zq2multi', 'dsolo9multi', 'after1multi']
  try {
    const muType = async (text) => {
      for (const ch of text) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: ch })
        wc.sendInputEvent({ type: 'char', keyCode: ch })
        wc.sendInputEvent({ type: 'keyUp', keyCode: ch })
        await sleep(15)
      }
      await sleep(400)
    }
    const muOpen = async () => {
      const n = await qTabs()
      const before = shells.length
      await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await waitFor(async () => (await qTabs()) === n + 1, 5000, 'multi test tab')
      await waitFor(() => shells.length === before + 1, 20000, 'multi test shell')
      await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 10000, 'multi test tab connected')
      return shells[before]
    }
    const muState = () =>
      js(`(() => ({
        boxes: [...document.querySelectorAll('.tab')].map(t => { const b = t.querySelector('.multi-box'); return b ? b.checked : null }),
        outlinedTabs: document.querySelectorAll('.tab.multi-on').length,
        outlinedPanes: document.querySelectorAll('.term.multi-on').length,
        barHidden: document.querySelector('#multi-bar').hidden,
        barText: document.querySelector('#multi-text').textContent,
        button: document.querySelector('#multi').classList.contains('on')
      }))()`)
    const muGo = async (i) => {
      await js(`document.querySelectorAll('.tab')[${i}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
      await sleep(250)
      await focusTerm()
      await sleep(100)
    }
    const muClick = (i) => js(`document.querySelectorAll('.tab')[${i}].querySelector('.multi-box').click()`)
    const muPaste = (text) => js(`(() => { const ta = document.querySelector('.term.active .xterm-helper-textarea'); const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(text)}); ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
    const muHas = (sh, text) => sh.rx.includes(text)
    const muMenu = async () => {
      await js(`document.querySelector('.term.active .term-wrap').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 150 }))`)
      await sleep(150)
      const items = await js(`[...document.querySelectorAll('.menu button')].map(b => ({ label: b.querySelector('.label').textContent, hint: b.querySelector('.hint').textContent }))`)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      await sleep(200)
      return items
    }

    const A = muTabs0
    const B = muTabs0 + 1
    const C = muTabs0 + 2
    const D = muTabs0 + 3
    const sA = await muOpen()
    const sB = await muOpen()
    const sC = await muOpen()
    let st = await muState()
    mu.offAtStart = st.boxes.every((b) => b === null) && st.barHidden && !st.button && st.outlinedTabs === 0
    mu.helpRow = await js(`document.querySelector('#empty').textContent.includes('type in several tabs at once')`)
    mu.menuItem = (await muMenu()).find((i) => i.label === 'Type in several tabs')?.hint === 'Ctrl+Shift+M'

    // On: every SSH tab has a checkbox and is ticked. The tabs that were open before this test are unticked again.
    await focusTerm()
    await js(`document.querySelector('#multi').click()`)
    await sleep(300)
    st = await muState()
    mu.allTicked = st.boxes.length === muTabs0 + 3 && st.boxes.every((b) => b === true) && !st.barHidden && st.button && /^Typing goes to \d+ tabs?$/.test(st.barText)
    for (let i = 0; i < muTabs0; i++) await muClick(i)
    await muClick(B)
    await sleep(200)
    st = await muState()
    mu.afterUntick = JSON.stringify(st.boxes.slice(A)) === '[true,false,true]' && st.boxes.slice(0, A).every((b) => b === false) && st.barText === 'Typing goes to 2 tabs'
    mu.outlines = st.outlinedTabs === 2 && st.outlinedPanes === 2
    mu.outlineLook = await js(`(() => { const t = [...document.querySelectorAll('.tab')]; const ps = [...document.querySelectorAll('.term')]
      return { ticked: getComputedStyle(t[${A}]).outlineStyle, unticked: getComputedStyle(t[${B}]).outlineStyle, pane: getComputedStyle(ps[${A}], '::before').content, plainPane: getComputedStyle(ps[${B}], '::before').content } })()`)
    mu.outlineOk = mu.outlineLook.ticked === 'solid' && mu.outlineLook.unticked === 'none' && mu.outlineLook.pane === '""' && mu.outlineLook.plainPane !== '""'
    if (process.env.SMOKE_SHOTS) {
      fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
      fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, 'multi-on.png'), (await wc.capturePage()).toPNG())
    }

    // Typing in a ticked tab goes to the other ticked tab, not to the unticked one; ticking a box did not move the focus off the terminal.
    await muGo(A)
    await muType('zq1multi')
    mu.typedBoth = muHas(sA, 'zq1multi') && muHas(sC, 'zq1multi') && !muHas(sB, 'zq1multi') && sC.rx.split('zq1multi').length === 2 && sA.rx.split('zq1multi').length === 2
    // Typing in the unticked tab stays there.
    await muGo(B)
    await muType('solo1multi')
    mu.unticked = muHas(sB, 'solo1multi') && !muHas(sA, 'solo1multi') && !muHas(sC, 'solo1multi')
    // A special key (Enter) is typing too.
    await muGo(A)
    const enterBefore = sC.rx.length
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await sleep(400)
    mu.enter = sC.rx.slice(enterBefore) === '\r' && !sB.rx.endsWith('\r')

    // Paste goes to the ticked tabs, each with its own bracketed-paste mode (tab C is in bracketed mode, tab A is not).
    sC.stream.write('\x1b[?2004h')
    await sleep(300)
    await muGo(A)
    await muPaste('pasted-multi')
    await sleep(500)
    mu.pasteBoth = muHas(sA, 'pasted-multi') && !muHas(sA, '\x1b[200~') && muHas(sC, '\x1b[200~pasted-multi\x1b[201~') && !muHas(sB, 'pasted-multi') && sA.rx.split('pasted-multi').length === 2
    sC.stream.write('\x1b[?2004l')

    // A terminal reply (the answer to a device-attributes request) goes only to the tab that was asked.
    const replyBefore = sC.rx.length
    sA.stream.write('\x1b[c')
    await waitFor(() => muHas(sA, '\x1b[?'), 5000, 'device attributes reply')
    await sleep(400)
    mu.replyAlone = !sC.rx.slice(replyBefore).includes('\x1b[') && !muHas(sB, '\x1b[?')

    // A tab opened while it is on starts unticked, and gets nothing.
    const sD = await muOpen()
    st = await muState()
    mu.newUnticked = st.boxes.length === muTabs0 + 4 && st.boxes[D] === false && st.barText === 'Typing goes to 2 tabs'
    await muGo(A)
    await muType('zq2multi')
    mu.newGetsNothing = muHas(sC, 'zq2multi') && !muHas(sD, 'zq2multi')
    await muGo(D)
    await muType('dsolo9multi')
    mu.newTypesAlone = muHas(sD, 'dsolo9multi') && !muHas(sA, 'dsolo9multi') && !muHas(sC, 'dsolo9multi')
    // Ticking it makes it part of the group.
    await muClick(D)
    await sleep(200)
    mu.tickedLater = (await muState()).barText === 'Typing goes to 3 tabs'
    await muClick(D)
    await js(`document.querySelectorAll('.tab')[${D}].querySelector('button').click()`)
    await waitFor(async () => (await qTabs()) === muTabs0 + 3, 5000, 'tab D closed')

    // Closing a ticked tab updates the count; the mode stays on.
    await js(`document.querySelectorAll('.tab')[${C}].querySelector('button').click()`)
    await waitFor(async () => (await qTabs()) === muTabs0 + 2, 5000, 'tab C closed')
    await sleep(200)
    st = await muState()
    mu.closeCount = st.barText === 'Typing goes to 1 tab' && !st.barHidden && st.button

    // Stop: no boxes, no outlines, no bar, and typing stays in its tab.
    await js(`document.querySelector('#multi-stop').click()`)
    await sleep(300)
    st = await muState()
    mu.stopped = st.boxes.every((b) => b === null) && st.outlinedTabs === 0 && st.outlinedPanes === 0 && st.barHidden && !st.button
    // Back on: a new group of all the tabs, with the shortcut; off again with it. The shortcut itself is not sent to the host.
    await muGo(A)
    const keyBefore = sA.rx.length
    await tPress('M', ['control', 'shift'])
    st = await muState()
    mu.shortcutOn = st.boxes.slice(A).join() === 'true,true' && !st.barHidden
    await tPress('M', ['control', 'shift'])
    st = await muState()
    mu.shortcutOff = st.boxes.every((b) => b === null) && st.barHidden
    mu.shortcutNotSent = sA.rx.length === keyBefore
    await muType('after1multi')
    mu.afterStop = muHas(sA, 'after1multi') && !muHas(sB, 'after1multi')

    // The event log: the fact and the count only.
    const muAll = await js(`window.api.eventLog()`)
    const muEvents = muAll.filter((e) => e.source === 'ui').map((e) => e.message)
    mu.events = muEvents
    const muLogText = fs.readdirSync(path.join(profile, 'logs')).map((n) => fs.readFileSync(path.join(profile, 'logs', n), 'utf8')).join('')
    mu.eventsOk = muOnLines(muAll) - muBefore.on === 2 && muOffLines(muAll) - muBefore.off === 2
    mu.logsClean = muStrings.every((x) => !muLogText.includes(x)) && muStrings.every((x) => !muEvents.join('\n').includes(x))

    mu.ok = !!(mu.offAtStart && mu.helpRow && mu.menuItem && mu.allTicked && mu.afterUntick && mu.outlines && mu.outlineOk && mu.typedBoth && mu.unticked && mu.enter && mu.pasteBoth && mu.replyAlone &&
      mu.newUnticked && mu.newGetsNothing && mu.newTypesAlone && mu.tickedLater && mu.closeCount && mu.stopped && mu.shortcutOn && mu.shortcutOff && mu.shortcutNotSent && mu.afterStop && mu.eventsOk && mu.logsClean)
  } catch (err) {
    mu.error = err.stack ?? err.message
  }
  try {
    if (await js(`document.querySelector('#multi').classList.contains('on')`)) await js(`document.querySelector('#multi-stop').click()`)
    while ((await qTabs()) > muTabs0) {
      await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
      await sleep(300)
    }
    await js(`document.querySelectorAll('.tab')[${muActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
  } catch (err) {
    mu.cleanupError = err.message
    mu.ok = false
  }
  sessionId = muKeepSession
  shellStream = muKeepShell

  // ---- Run after login: a host's lines are typed once its prompt has appeared, one at a time, on every connect (reconnect too);
  // typing first drops the rest; the editor field, its limits, and the event log without the command.
  const ol = (ui.afterLogin = { ok: false })
  const olKeepSession = sessionId
  const olKeepShell = shellStream
  const olTabs0 = await qTabs()
  const olActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const AL_TEXT = 'echo one-al\r\n\r\n  echo two-al  \r\n\r\n'
  const olMarkers = ['one-al', 'two-al']
  try {
    const saved = await js(`window.api.saveHost(${JSON.stringify({ name: 'login box', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, password: 'secret', loginCommand: AL_TEXT })})`)
    wc.send('data:changed')
    await sleep(500)
    ol.saved = saved.ok === true
    ol.stored = (await hostInfo('login box'))?.loginCommand === 'echo one-al\n\n  echo two-al  '
    const diskText = fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')
    ol.plainOnDisk = diskText.includes('"loginCommand": "echo one-al\\n\\n  echo two-al  "')
    // What the main process refuses: too many lines, control characters (the editor shows the message), and for a VNC host the field is ignored.
    const base = { name: 'login bad', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false }
    const tooMany = await js(`window.api.saveHost(${JSON.stringify({ ...base, loginCommand: Array.from({ length: 21 }, () => 'ls').join('\n') })})`)
    const withTab = await js(`window.api.saveHost(${JSON.stringify({ ...base, loginCommand: 'ls\tla' })})`)
    const vnc = await js(`window.api.saveHost(${JSON.stringify({ ...base, name: 'login vnc', protocol: 'vnc', port: 5900, loginCommand: 'ls' })})`)
    const hostsNow = await js(`window.api.listHosts()`)
    ol.refused = tooMany.ok === false && /20 lines/.test(tooMany.message) && withTab.ok === false && /control/.test(withTab.message) && !hostsNow.some((h) => h.name === 'login bad')
    ol.vncIgnored = vnc.ok === true && hostsNow.find((h) => h.name === 'login vnc')?.loginCommand === undefined
    const vncRow = hostsNow.find((h) => h.name === 'login vnc')
    if (vncRow) await js(`window.api.deleteHost(${JSON.stringify(vncRow.id)})`)
    wc.send('data:changed')
    await sleep(500)

    // The editor shows the field for SSH only, with the saved text, and refuses what is too long.
    await hostMenuItem('login box', 'Edit…')
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'login edit dialog')
    ol.editor = await js(`(() => { const f = document.querySelector('#host-form'); const t = f.elements.namedItem('loginCommand')
      return { value: t.value, rows: t.rows, font: getComputedStyle(t).fontFamily, visible: t.offsetParent !== null, hint: f.textContent.includes("Typed into the shell once the prompt appears, on every connect. One command per line. Don't put passwords here.") } })()`)
    await js(`(() => { const f = document.querySelector('#host-form'); const p = f.elements.namedItem('protocol'); p.value = 'vnc'; p.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    ol.hiddenForVnc = await js(`document.querySelector('#host-form').elements.namedItem('loginCommand').offsetParent === null`)
    await js(`(() => { const f = document.querySelector('#host-form'); const p = f.elements.namedItem('protocol'); p.value = 'ssh'; p.dispatchEvent(new Event('change', { bubbles: true }))
      f.elements.namedItem('loginCommand').value = ${JSON.stringify(Array.from({ length: 21 }, () => 'ls').join('\n'))}; f.requestSubmit() })()`)
    await waitFor(() => js(`document.querySelector('#host-error').textContent !== ''`), 5000, 'editor error')
    ol.editorRefuses = /20 lines/.test(await js(`document.querySelector('#host-error').textContent`)) && (await js(`document.querySelector('#host-dialog').open`))
    await js(`document.querySelector('#host-cancel').click()`)
    await sleep(200)
    // A duplicate starts with the same lines; moving the host to another folder keeps them.
    await hostMenuItem('login box', 'Duplicate…')
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'login duplicate dialog')
    ol.duplicate = (await js(`document.querySelector('#host-form').elements.namedItem('loginCommand').value`)) === 'echo one-al\n\n  echo two-al  '
    await js(`document.querySelector('#host-cancel').click()`)
    await sleep(200)
    if (await js(`!!(${folderRowOf('Lab')})`)) {
      await dragHost('login box', folderRowOf('Lab'))
      await waitFor(async () => (await folderOf('login box')) === 'Lab', 5000, 'login box into Lab')
      ol.survivesMove = (await hostInfo('login box'))?.loginCommand === 'echo one-al\n\n  echo two-al  '
      await dragHost('login box', `document.querySelector('#hosts')`)
      await waitFor(async () => (await folderOf('login box')) === '', 5000, 'login box out of Lab')
    } else {
      ol.survivesMove = true
      ol.noLabFolder = true
    }
    wc.send('data:changed')
    await sleep(500)

    const olOpen = async () => {
      const before = shells.length
      await js(`(${rowOf('login box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await waitFor(() => shells.length === before + 1, 20000, 'login test shell')
      return shells[before]
    }
    const olGap = (sh) => sh.chunks[1].t - sh.chunks[0].t
    // 1. Connect: both lines, in order, each with Enter, the empty line skipped, the spaces of the line kept, after a quiet moment.
    const sL = await olOpen()
    // A macro is being recorded while the lines are typed (started right after the connect): they are not part of it.
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 10000, 'login tab connected')
    await focusTerm()
    await tPress('R', ['control', 'shift'])
    const recording = await js(`!document.querySelector('.tab.active .macro').hidden`)
    await waitFor(() => sL.rx.includes('two-al'), 15000, 'login lines')
    await sleep(800)
    await tPress('R', ['control', 'shift'])
    ol.noMacro = recording && (await tNotice()).includes('Nothing was recorded') && (await js(`window.api.listMacros()`)).length === 0
    await sleep(800)
    ol.lines = sL.rx === 'echo one-al\r  echo two-al  \r'
    ol.waitedForPrompt = sL.chunks[0].t - sL.t0 >= 500 && olGap(sL) >= 500
    // 2. Reconnect: the same again.
    await focusTerm()
    lastClient.end()
    await waitFor(() => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').includes('to reconnect')`), 15000, 'login tab disconnected')
    const before2 = shells.length
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await waitFor(() => shells.length === before2 + 1, 20000, 'login reconnected shell')
    const sL2 = shells[before2]
    await waitFor(() => sL2.rx.includes('two-al'), 15000, 'login lines again')
    await sleep(800)
    ol.again = sL2.rx === 'echo one-al\r  echo two-al  \r'
    // 4. Typing before the first line is sent drops the rest.
    await js(`document.querySelector('.tab.active button').click()`)
    await waitFor(async () => (await qTabs()) === olTabs0, 5000, 'login tab closed')
    const before3 = shells.length
    await js(`(${rowOf('login box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(() => shells.length === before3 + 1, 20000, 'login typing shell')
    const sL3 = shells[before3]
    await waitFor(() => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ').includes('${GREETING}')`), 20000, 'login typing greeting')
    await focusTerm()
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'q' })
    wc.sendInputEvent({ type: 'char', keyCode: 'q' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'q' })
    await sleep(4000)
    ol.typingFirst = sL3.rx.includes('q') && !sL3.rx.includes('two-al')
    ol.typingDropsAll = sL3.rx === 'q' || sL3.rx === 'echo one-al\rq'
    // The event log says the command ran, never what it was.
    const olEvents = (await js(`window.api.eventLog()`)).map((e) => e.message)
    const olLogText = fs.readdirSync(path.join(profile, 'logs')).map((n) => fs.readFileSync(path.join(profile, 'logs', n), 'utf8')).join('')
    ol.events = olEvents.filter((m) => m.includes('after-login') && m !== 'Ran the after-login command in a local terminal')
    ol.eventsOk = ol.events.length >= 2 && ol.events.every((m) => m === 'Ran the after-login command in an SSH session') && !/login (box|copy|bad|vnc)/.test(olEvents.join('\n') + olLogText) && olMarkers.every((x) => !olEvents.join('\n').includes(x) && !olLogText.includes(x))
    ol.ok = !!(ol.saved && ol.stored && ol.plainOnDisk && ol.refused && ol.vncIgnored && ol.editor.value === 'echo one-al\n\n  echo two-al  ' && ol.editor.rows === 3 && /monospace|Cascadia|Consolas/.test(ol.editor.font) && ol.editor.visible && ol.editor.hint &&
      ol.hiddenForVnc && ol.editorRefuses && ol.duplicate && ol.survivesMove && ol.lines && ol.waitedForPrompt && ol.again && ol.noMacro && ol.typingFirst && ol.typingDropsAll && ol.eventsOk)
  } catch (err) {
    ol.error = err.stack ?? err.message
  }
  try {
    while ((await qTabs()) > olTabs0) {
      await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
      await sleep(300)
    }
    for (const name of ['login box', 'login copy', 'login box (copy)', 'login bad', 'login vnc']) {
      const h = await hostInfo(name)
      if (h) await js(`window.api.deleteHost(${JSON.stringify(h.id)})`)
    }
    wc.send('data:changed')
    await sleep(400)
    await js(`document.querySelectorAll('.tab')[${olActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
  } catch (err) {
    ol.cleanupError = err.message
    ol.ok = false
  }
  sessionId = olKeepSession
  shellStream = olKeepShell

  // ---- Tab titles (0.17.0): "Rename tab…" in the tab menu, a host's own Tab title, what follows the tab (duplicate, another window),
  // the cleaning rules, and what must stay out of the event log. Opens its own tabs and closes them again.
  const tl = (ui.tabTitle = { ok: false })
  const ttShots = process.env.TERMBRIDGE_TEST_SHOTS
  const ttShot = async (name, w = wc) => {
    if (!ttShots) return
    w.invalidate()
    await sleep(600)
    fs.mkdirSync(ttShots, { recursive: true })
    fs.writeFileSync(path.join(ttShots, `${name}.png`), (await w.capturePage()).toPNG())
  }
  const ttKeepSession = sessionId
  const ttKeepShell = shellStream
  const ttTabs0 = await qTabs()
  const ttActive0 = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const inW = (w, code) => w.executeJavaScript(code, true)
  const ttLabels = (w = wc) => inW(w, `[...document.querySelectorAll('.tab')].map(t => t.querySelector(':scope > span:not([class])').textContent)`)
  const ttTips = (w = wc) => inW(w, `[...document.querySelectorAll('.tab')].map(t => t.title)`)
  const ttMenu = async (i, w = wc) => {
    await inW(w, `document.querySelectorAll('.tab')[${i}].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 40 }))`)
    return inW(w, `[...document.querySelectorAll('.menu button .label')].map(e => e.textContent)`)
  }
  const ttClick = (label, w = wc) =>
    inW(w, `(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  const ttPromptOpen = (w = wc) => inW(w, `document.querySelector('#prompt-dialog').open`)
  const ttSubmit = async (value, w = wc) => {
    await waitFor(() => ttPromptOpen(w), 5000, 'rename prompt')
    await inW(w, `(() => { const i = document.querySelector('#prompt-fields input'); i.value = ${JSON.stringify(value)}; document.querySelector('#prompt-form').requestSubmit() })()`)
    await waitFor(async () => !(await ttPromptOpen(w)), 3000, 'rename prompt closed')
    // The dialog's close event runs the answer a moment after the dialog is shut.
    await sleep(300)
  }
  // The menu on tab `i`, "Rename tab…", then the answer.
  const ttRename = async (i, value, w = wc) => {
    await ttMenu(i, w)
    if (!(await ttClick('Rename tab…', w))) throw new Error('no "Rename tab…" item')
    await ttSubmit(value, w)
  }
  const ttLabel = async (i, w = wc) => (await ttLabels(w))[i]
  const ttOpen = async () => {
    const n = await qTabs()
    await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await qTabs()) === n + 1, 5000, 'title test tab')
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 20000, 'title test tab connected')
  }
  // Saves the host editor of `name` with the Tab title field set to `value`.
  const ttHostTitle = async (name, value) => {
    await hostMenuItem(name, 'Edit…')
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'title edit dialog')
    await js(`(() => { const f = document.querySelector('#host-form'); f.elements.namedItem('tabTitle').value = ${JSON.stringify(value)}; f.requestSubmit() })()`)
    await waitFor(async () => !(await js(`document.querySelector('#host-dialog').open`)), 5000, 'title edit saved')
    await sleep(400)
  }
  const ttVaultFile = path.join(profile, 'title-vault.json')
  const ttSave0 = dialog.showSaveDialog
  const ttOpen0 = dialog.showOpenDialog
  const A = ttTabs0
  const B = ttTabs0 + 1
  try {
    await ttOpen()
    await ttOpen()
    let labels = await ttLabels()
    let tips = await ttTips()
    tl.plain = labels[A] === 'smoke box' && labels[B] === 'smoke box'
    tl.tooltip = tips[A].includes('smoke box') && tips[A].includes('127.0.0.1')

    // 1. The menu has the item next to Duplicate tab; the prompt starts with the current title, selected.
    const items = await ttMenu(A)
    tl.menuItem = items.includes('Rename tab…') && items.indexOf('Rename tab…') < items.indexOf('Duplicate tab') && items.indexOf('Rename tab…') === items.indexOf('Tab colours…') - 1
    await ttClick('Rename tab…')
    await waitFor(() => ttPromptOpen(), 5000, 'rename prompt')
    tl.prefill = await js(`(() => { const i = document.querySelector('#prompt-fields input'); return { title: document.querySelector('#prompt-title').textContent, value: i.value, selected: i.selectionStart === 0 && i.selectionEnd === i.value.length && i.value.length > 0, focused: document.activeElement === i } })()`)
    // 2. Cancel changes nothing.
    await js(`(() => { document.querySelector('#prompt-fields input').value = 'never used'; document.querySelector('#prompt-cancel').click() })()`)
    await waitFor(async () => !(await ttPromptOpen()), 3000, 'rename prompt cancelled')
    tl.cancelKeeps = (await ttLabel(A)) === 'smoke box'
    // 3. OK sets it. The tooltip still names the host; the other tab is not touched.
    await ttRename(A, 'Build server')
    labels = await ttLabels()
    tips = await ttTips()
    tl.renamed = labels[A] === 'Build server' && labels[B] === 'smoke box' && tips[A].includes('smoke box') && tips[A].includes('127.0.0.1') && !tips[A].includes('Build server')
    await ttShot('tab-title-renamed')
    // The prompt starts from the current title.
    await ttMenu(A)
    await ttClick('Rename tab…')
    await waitFor(() => ttPromptOpen(), 5000, 'rename prompt again')
    tl.prefillCurrent = (await js(`document.querySelector('#prompt-fields input').value`)) === 'Build server'
    await js(`document.querySelector('#prompt-cancel').click()`)
    await waitFor(async () => !(await ttPromptOpen()), 3000, 'prompt closed again')
    // 4. Empty (or blanks) goes back to the default.
    await ttRename(A, '   ')
    tl.emptyResets = (await ttLabel(A)) === 'smoke box'
    await ttRename(A, 'Build server')
    await ttRename(A, '')
    tl.emptyResets = tl.emptyResets && (await ttLabel(A)) === 'smoke box'
    // 5. The rules: control characters out, 80 characters at most (whole characters, an emoji is never cut in two).
    await ttRename(A, '  x\u0001y\tz\u007f  ')
    tl.controlsGot = await ttLabel(A)
    tl.controlsOut = tl.controlsGot === 'xyz'
    await ttRename(A, 'W'.repeat(200))
    tl.cutAt80 = (await ttLabel(A)) === 'W'.repeat(80)
    await ttRename(A, '\u{1F600}'.repeat(100))
    const emoji = await ttLabel(A)
    tl.emojiWhole = Array.from(emoji).length === 80 && Array.from(emoji).every((c) => c === '\u{1F600}')
    // A long title is cut with an ellipsis, not stretched across the bar.
    tl.ellipsis = await js(`(() => { const s = document.querySelectorAll('.tab')[${A}].querySelector(':scope > span:not([class])'); const cs = getComputedStyle(s); return cs.textOverflow === 'ellipsis' && cs.overflow === 'hidden' && s.getBoundingClientRect().width <= 261 })()`)
    await ttRename(A, 'Hand A')

    // 6. The host's own Tab title: the field, then open tabs that were not renamed follow it, a renamed one does not.
    await hostMenuItem('smoke box', 'Edit…')
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'title host dialog')
    tl.field = await js(`(() => { const f = document.querySelector('#host-form'); const t = f.elements.namedItem('tabTitle'); return { value: t.value, placeholder: t.placeholder, visible: t.offsetParent !== null, hint: f.textContent.includes("Name shown on this host's tabs. Empty = the host name.") } })()`)
    // The placeholder follows the Name field.
    tl.placeholderFollows = await js(`(() => { const f = document.querySelector('#host-form'); const n = f.elements.namedItem('name'); const old = n.value; n.value = 'other name'; n.dispatchEvent(new Event('input', { bubbles: true })); const p = f.elements.namedItem('tabTitle').placeholder; n.value = old; n.dispatchEvent(new Event('input', { bubbles: true })); return p === 'other name' && f.elements.namedItem('tabTitle').placeholder === old })()`)
    await js(`document.querySelector('#host-form').elements.namedItem('tabTitle').value = 'Prod'`)
    await ttShot('tab-title-host-editor')
    await js(`document.querySelector('#host-form').requestSubmit()`)
    await waitFor(async () => !(await js(`document.querySelector('#host-dialog').open`)), 5000, 'title host saved')
    await waitFor(async () => (await ttLabel(B)) === 'Prod', 5000, 'open tab follows the host title')
    labels = await ttLabels()
    tips = await ttTips()
    tl.followsOpen = labels[B] === 'Prod' && labels[A] === 'Hand A'
    tl.handKept = labels[A] === 'Hand A'
    tl.tooltipKeepsHost = tips[B].includes('smoke box') && tips[B].includes('127.0.0.1')
    const stored = await hostInfo('smoke box')
    tl.storedPlain = stored?.tabTitle === 'Prod' && fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8').includes('"tabTitle": "Prod"')
    await ttOpen()
    const C = (await qTabs()) - 1
    tl.newTabUses = (await ttLabel(C)) === 'Prod'
    // Putting a hand-set title back to empty falls back to the host's title.
    await ttRename(A, '')
    tl.resetGot = await ttLabel(A)
    tl.resetToHost = tl.resetGot === 'Prod'
    await ttRename(A, 'Hand A')
    await ttShot('tab-title-two-tabs')

    // 7. Duplicate tab: a hand-set title comes along, the default follows the host.
    const n0 = await qTabs()
    await ttMenu(A)
    await ttClick('Duplicate tab')
    await waitFor(async () => (await qTabs()) === n0 + 1, 5000, 'duplicate of the renamed tab')
    tl.duplicateHand = (await ttLabel(n0)) === 'Hand A'
    await ttMenu(B)
    await ttClick('Duplicate tab')
    await waitFor(async () => (await qTabs()) === n0 + 2, 5000, 'duplicate of the plain tab')
    tl.duplicatePlain = (await ttLabel(n0 + 1)) === 'Prod'
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 20000, 'duplicates connected')

    // 8. Another window: the hand-set title goes with the tab, the window's title shows it, and it goes back.
    const ttOther = () => tabWindows().find((w) => w !== win && !w.isDestroyed())
    await ttMenu(A)
    if (!(await ttClick('Move to new window'))) throw new Error('no "Move to new window" item')
    await waitFor(() => !!ttOther(), 10000, 'title detached window')
    const dw = ttOther()
    await waitFor(async () => !dw.isDestroyed() && !dw.webContents.isLoading() && (await inW(dw.webContents, `document.querySelectorAll('.tab').length`).catch(() => -1)) === 1, 20000, 'tab in the title window')
    const dwc = dw.webContents
    tl.movedLabel = (await ttLabel(0, dwc)) === 'Hand A'
    tl.movedTooltip = (await ttTips(dwc))[0].includes('smoke box')
    await waitFor(() => dw.getTitle().includes('Hand A'), 5000, 'window title')
    tl.windowTitle = /^TermBridge \(\d+\) . Hand A$/.test(dw.getTitle())
    // Renaming inside that window changes its title too.
    await ttRename(0, 'Moved A', dwc)
    await waitFor(() => dw.getTitle().includes('Moved A'), 5000, 'window title after rename')
    tl.windowTitleFollows = /Moved A$/.test(dw.getTitle())
    await ttShot('tab-title-detached', dwc)
    const nBack = await qTabs()
    await ttMenu(0, dwc)
    if (!(await ttClick('Move to main window', dwc))) throw new Error('no "Move to main window" item')
    await waitFor(async () => (await qTabs()) === nBack + 1 && dw.isDestroyed(), 20000, 'title tab back in the main window')
    tl.movedBack = (await ttLabels()).includes('Moved A')

    // 9. The record of the session carries the hand-set title (and only that): the page's report goes through the same tidy as the file.
    const recWait = async () => {
      const file = path.join(profile, 'session.json')
      await waitFor(() => {
        try {
          const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
          return rec.windows.some((w) => w.main && w.tabs.some((t) => t.title === 'Moved A'))
        } catch {
          return false
        }
      }, 8000, 'title in session.json')
    }
    await recWait().then(() => (tl.inRecord = true), () => (tl.inRecord = false))

    // 10. Host tools: the saved host keeps the field through Duplicate, a move to a folder, a vault round trip and VNC; a vault from outside is tidied.
    const base = { host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, password: 'secret' }
    await js(`window.api.saveHost(${JSON.stringify({ ...base, name: 'title box', tabTitle: 'TB title' })})`)
    const tidySaved = await js(`window.api.saveHost(${JSON.stringify({ ...base, name: 'title tidy', tabTitle: '  Tidy\u0001 one\t' + 'x'.repeat(200) })})`)
    const vncSaved = await js(`window.api.saveHost(${JSON.stringify({ ...base, name: 'title vnc', protocol: 'vnc', port: 5900, tabTitle: 'Desk' })})`)
    wc.send('data:changed')
    await sleep(500)
    const tidyHost = await hostInfo('title tidy')
    tl.hostTidy = tidySaved.ok === true && tidyHost?.tabTitle === 'Tidy one' + 'x'.repeat(80 - 'Tidy one'.length)
    tl.allProtocols = vncSaved.ok === true && (await hostInfo('title vnc'))?.tabTitle === 'Desk'
    await hostMenuItem('title box', 'Duplicate…')
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'title duplicate dialog')
    tl.duplicateHost = (await js(`document.querySelector('#host-form').elements.namedItem('tabTitle').value`)) === 'TB title'
    await js(`document.querySelector('#host-cancel').click()`)
    await sleep(200)
    if (await js(`!!(${folderRowOf('Lab')})`)) {
      await dragHost('title box', folderRowOf('Lab'))
      await waitFor(async () => (await folderOf('title box')) === 'Lab', 5000, 'title box into Lab')
      tl.survivesMove = (await hostInfo('title box'))?.tabTitle === 'TB title'
      await dragHost('title box', `document.querySelector('#hosts')`)
      await waitFor(async () => (await folderOf('title box')) === '', 5000, 'title box out of Lab')
    } else {
      tl.survivesMove = true
      tl.noLabFolder = true
    }
    // A vault round trip: change the title, import the file made before, the old title is back.
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: ttVaultFile })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [ttVaultFile] })
    const exported = await js(`window.api.exportVault('title-pass-123')`)
    const boxHost = await hostInfo('title box')
    await js(`window.api.saveHost(${JSON.stringify({ ...base, id: boxHost.id, name: 'title box', password: undefined, tabTitle: 'changed' })})`)
    const changedTitle = (await hostInfo('title box'))?.tabTitle === 'changed'
    const imported = await js(`window.api.importVault('title-pass-123')`)
    tl.vaultRoundTrip = exported.ok === true && changedTitle && imported.ok === true && (await hostInfo('title box'))?.tabTitle === 'TB title' && (await hostInfo('title vnc'))?.tabTitle === 'Desk'
    // A vault written by hand (or by another program) is tidied on import, like the editor's input.
    const crypto = require('node:crypto')
    const salt = crypto.randomBytes(16)
    const iv = crypto.randomBytes(12)
    const key = crypto.scryptSync('title-pass-456', salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 })
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const payload = JSON.stringify({ hosts: [{ id: 'title-vault-id', name: 'title vault', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, tabTitle: ' Vault\u0001 title ' + 'y'.repeat(200) }, { id: 'title-vault-id2', name: 'title vault2', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, tabTitle: 12345 }] })
    const data = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
    fs.writeFileSync(ttVaultFile, JSON.stringify({ format: 'termbridge-vault', version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }))
    const crafted = await js(`window.api.importVault('title-pass-456')`)
    tl.vaultGot = { crafted, a: (await hostInfo('title vault'))?.tabTitle, b: (await hostInfo('title vault2'))?.tabTitle }
    tl.vaultTidy = crafted.ok === true && (await hostInfo('title vault'))?.tabTitle === 'Vault title ' + 'y'.repeat(80 - 'Vault title '.length) && (await hostInfo('title vault2'))?.tabTitle === undefined
    dialog.showSaveDialog = ttSave0
    dialog.showOpenDialog = ttOpen0

    // 11. Clearing the host's title: open tabs that were not renamed go back to the host name; the hand-set one stays.
    await ttHostTitle('smoke box', '')
    labels = await ttLabels()
    tl.clearedFollows = !labels.includes('Prod') && labels.includes('smoke box') && labels.includes('Hand A') && labels.includes('Moved A') && (await hostInfo('smoke box'))?.tabTitle === undefined &&
      !fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8').includes('"tabTitle": "Prod"')

    // 12. Titles never reach the event log (nor its files).
    const ttEvents = (await js(`window.api.eventLog()`)).map((e) => e.message).join('\n')
    const ttLogText = fs.readdirSync(path.join(profile, 'logs')).map((n) => fs.readFileSync(path.join(profile, 'logs', n), 'utf8')).join('')
    const ttWords = ['Hand A', 'Moved A', 'Build server', 'Prod', 'TB title', 'Vault title', 'Tidy one']
    tl.logClean = ttWords.every((x) => !ttEvents.includes(x) && !ttLogText.includes(x))

    tl.ok = !!(tl.plain && tl.tooltip && tl.menuItem && tl.prefill.title === 'Rename tab' && tl.prefill.value === 'smoke box' && tl.prefill.selected && tl.prefill.focused && tl.cancelKeeps && tl.renamed && tl.prefillCurrent && tl.emptyResets &&
      tl.controlsOut && tl.cutAt80 && tl.emojiWhole && tl.ellipsis && tl.field.value === '' && tl.field.placeholder === 'smoke box' && tl.field.visible && tl.field.hint && tl.placeholderFollows &&
      tl.followsOpen && tl.handKept && tl.tooltipKeepsHost && tl.storedPlain && tl.newTabUses && tl.resetToHost && tl.duplicateHand && tl.duplicatePlain && tl.movedLabel && tl.movedTooltip &&
      tl.windowTitle && tl.windowTitleFollows && tl.movedBack && tl.inRecord && tl.hostTidy && tl.allProtocols && tl.duplicateHost && tl.survivesMove && tl.vaultRoundTrip && tl.vaultTidy && tl.clearedFollows && tl.logClean)
  } catch (err) {
    tl.error = err.stack ?? err.message
    dialog.showSaveDialog = ttSave0
    dialog.showOpenDialog = ttOpen0
    for (const w of tabWindows()) if (w !== win) w.destroy()
  }
  try {
    while ((await qTabs()) > ttTabs0) {
      await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
      await sleep(300)
    }
    for (const name of ['title box', 'title box (copy)', 'title tidy', 'title vnc', 'title vault', 'title vault2']) {
      const h = await hostInfo(name)
      if (h) await js(`window.api.deleteHost(${JSON.stringify(h.id)})`)
    }
    const smoke = await hostInfo('smoke box')
    if (smoke?.tabTitle) await ttHostTitle('smoke box', '')
    wc.send('data:changed')
    await sleep(400)
    await js(`document.querySelectorAll('.tab')[${ttActive0}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
  } catch (err) {
    tl.cleanupError = err.message
    tl.ok = false
  }
  sessionId = ttKeepSession
  shellStream = ttKeepShell

  // ---- Panel colours and colours for one tab (0.19.0): a background of its own for the host list and the file panels (Settings), and "Tab colours…" for one open tab.
  // Leaves the tabs, the settings and the saved hosts as it found them.
  const pc = (ui.panelColors = { ok: false })
  const pcShots = process.env.TERMBRIDGE_TEST_SHOTS
  const pcShot = async (name, w = wc) => {
    if (!pcShots) return
    w.invalidate()
    await sleep(700)
    fs.mkdirSync(pcShots, { recursive: true })
    fs.writeFileSync(path.join(pcShots, `${name}.png`), (await w.capturePage()).toPNG())
  }
  const pcKeepSession = sessionId
  const pcKeepShell = shellStream
  const pcTabs0 = await qTabs()
  const pcActive0 = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const pcIn = (w, code) => w.executeJavaScript(code, true)
  const pcRgb = (h) => `rgb(${parseInt(h.slice(1, 3), 16)}, ${parseInt(h.slice(3, 5), 16)}, ${parseInt(h.slice(5, 7), 16)})`
  const pcStored = () => js(`JSON.parse(localStorage.getItem('termbridge.settings'))`)
  const pcMenu = async (i, w = wc) => {
    await pcIn(w, `document.querySelectorAll('.tab')[${i}].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 40 }))`)
    return pcIn(w, `[...document.querySelectorAll('.menu button .label')].map(e => e.textContent)`)
  }
  const pcClick = (label, w = wc) =>
    pcIn(w, `(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  const pcDialog = (id, w = wc) => pcIn(w, `document.getElementById(${JSON.stringify(id)}).open`)
  const pcSet = (id, value, w = wc) =>
    pcIn(w, `(() => { const el = document.getElementById(${JSON.stringify(id)}); if (el.type === 'checkbox') el.checked = ${JSON.stringify(value)}; else el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  // What a tab (by its place in the tab bar) looks like: its terminal, its pane, its file panel, its mark.
  const pcTab = (i, w = wc) =>
    pcIn(w, `(() => {
      const tab = document.querySelectorAll('.tab')[${i}]
      const pane = document.querySelector('.term[data-session-id="' + tab.dataset.sessionId + '"]')
      const cs = (el, p) => (el ? getComputedStyle(el)[p] : null)
      const mark = tab.querySelector('.tab-colors')
      const lum = (c) => { const [r, g, b] = c.match(/\\d+/g).slice(0, 3).map((v) => { v = v / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
      const files = pane.querySelector('.files')
      const fbg = cs(files, 'backgroundColor')
      return {
        termBg: cs(pane.querySelector('.xterm-scrollable-element') ?? pane.querySelector('.xterm-viewport'), 'backgroundColor'), paneBg: cs(pane, 'backgroundColor'), paneVar: pane.style.getPropertyValue('--bg'),
        filesBg: fbg, filesText: cs(files, 'color'), filesVar: files.style.getPropertyValue('--panel'), filesRatio: ratio(cs(files, 'color'), fbg), filesDim: ratio(cs(files.querySelector('.files-head button') ?? files, 'color'), fbg),
        markShown: !!mark && !mark.hidden && mark.getBoundingClientRect().width > 0, markBg: mark ? cs(mark, 'backgroundColor') : null, markTitle: mark?.title ?? '', label: tab.querySelector(':scope > span:not([class])').textContent
      }
    })()`)
  const pcSide = (w = wc) =>
    pcIn(w, `(() => {
      const sb = document.querySelector('#sidebar')
      const cs = (el, p) => getComputedStyle(el)[p]
      const lum = (c) => { const [r, g, b] = c.match(/\\d+/g).slice(0, 3).map((v) => { v = v / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
      const bg = cs(sb, 'backgroundColor')
      const name = sb.querySelector('#hosts li.host .name')
      const addr = sb.querySelector('#hosts li.host .addr')
      return { bg, text: name ? ratio(cs(name, 'color'), bg) : null, dim: addr ? ratio(cs(addr, 'color'), bg) : null, bodyBg: cs(document.body, 'backgroundColor'), scheme: cs(sb, 'colorScheme') }
    })()`)
  const pcOpenSettings = async () => {
    if (!(await pcDialog('settings-dialog'))) {
      await js(`document.querySelector('#open-settings').click()`)
      await waitFor(() => pcDialog('settings-dialog'), 3000, 'settings dialog')
    }
  }
  const pcCloseSettings = async () => {
    if (await pcDialog('settings-dialog')) await js(`document.querySelector('#settings-form').requestSubmit()`)
    await sleep(200)
  }
  const pcOpenTab = async (host) => {
    const n = await qTabs()
    await js(`(${rowOf(host)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await qTabs()) === n + 1, 5000, `${host} tab`)
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 20000, `${host} tab connected`)
  }
  const pcOther = () => tabWindows().find((w) => w !== win && !w.isDestroyed())
  // "Tab colours…" on tab `i`: the dialog, a scheme, OK.
  const pcTabColors = async (i, scheme, w = wc) => {
    await pcMenu(i, w)
    if (!(await pcClick('Tab colours…', w))) throw new Error('no "Tab colours…" item')
    await waitFor(() => pcDialog('colors-dialog', w), 3000, 'tab colours dialog')
    await pcSet('col-global', false, w)
    await pcSet('col-scheme', scheme, w)
    await pcIn(w, `document.querySelector('#col-ok').click()`)
    await waitFor(async () => !(await pcDialog('colors-dialog', w)), 3000, 'tab colours dialog closes')
    await sleep(300)
  }
  const pcKeepHostTabs = pcTabs0
  const DRACULA = '#282a36'
  const HOST_BG = '#203040'
  const FILES_BG = '#40302a'
  try {
    // A host with colours of its own, to see that its file panel keeps them, and a window with two tabs of one host.
    const dracula = { background: DRACULA, foreground: '#f8f8f2', cursor: '#f8f8f2', selection: '#44475a', ansi: ['#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2', '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff'], cursorStyle: 'block', cursorBlink: true, boldBright: true }
    await js(`window.api.saveHost(${JSON.stringify({ name: 'panel box', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, password: 'secret', termColors: { ...dracula, background: '#102a18' } })})`)
    wc.send('data:changed')
    await sleep(500)
    await pcOpenTab('smoke box')
    await pcOpenTab('smoke box')
    await pcOpenTab('panel box')
    const A = pcTabs0
    const B = pcTabs0 + 1
    let H = pcTabs0 + 2
    // The file panel of the first two tabs is open (it has a listing, so its text can be measured).
    for (const i of [A, B]) {
      await js(`document.querySelectorAll('.tab')[${i}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
      await sleep(200)
      if (!(await js(`document.querySelector('.term.active .files')?.offsetParent !== null`))) await js(`document.querySelector('#toggle-files').click()`)
    }
    await waitFor(() => js(`document.querySelector('.term.active .files-list li')`), 15000, 'file list')
    const base = { side: await pcSide(), a: await pcTab(A) }

    // 1. Settings: two rows, each "Same as the window" at first.
    await pcOpenSettings()
    pc.rows = await js(`(() => ({ hostsSame: document.querySelector('#hosts-bg-same').checked, filesSame: document.querySelector('#files-bg-same').checked, hostsOff: document.querySelector('#hosts-bg').disabled, filesOff: document.querySelector('#files-bg').disabled,
      hint: document.querySelector('#settings-form').textContent.includes('keeps painting its own file panel'), label: document.querySelector('#settings-form').textContent.includes('Panel colours') }))()`)
    pc.rowsOk = pc.rows.hostsSame && pc.rows.filesSame && pc.rows.hostsOff && pc.rows.filesOff && pc.rows.hint && pc.rows.label
    // 2. A colour for the host list: it paints at once (preview), its text reads, the window and the file panel are untouched.
    await pcSet('hosts-bg-same', false)
    await pcSet('hosts-bg', HOST_BG)
    pc.host = await pcSide()
    pc.hostOk = pc.host.bg === pcRgb(HOST_BG) && pc.host.bodyBg === base.side.bodyBg && pc.host.text >= 4.5 && pc.host.dim >= 3 && (await pcTab(A)).filesBg === base.a.filesBg &&
      (await js(`document.querySelector('#hosts-bg').disabled`)) === false
    // 3. A colour for the file panels: every tab without colours of its own follows (both tabs), the one with the host's colours does not.
    await pcSet('files-bg-same', false)
    await pcSet('files-bg', FILES_BG)
    const fa = await pcTab(A)
    const fb = await pcTab(B)
    const fh = await pcTab(H)
    pc.files = { a: fa.filesBg, b: fb.filesBg, h: fh.filesBg, ratioA: fa.filesRatio, dimA: fa.filesDim }
    pc.filesOk = fa.filesBg === pcRgb(FILES_BG) && fb.filesBg === pcRgb(FILES_BG) && fa.filesRatio >= 4.5 && fa.filesDim >= 3 && fa.paneBg === base.a.paneBg
    // The host's own colours beat the file-panel colour: its file panel is in its own colours, not in FILES_BG.
    pc.hostOverrideOk = fh.filesBg !== pcRgb(FILES_BG) && fh.paneVar === '#102a18' && fh.filesVar === ''
    pc.liveSaved = (await pcStored()).hostsBg === HOST_BG && (await pcStored()).filesBg === FILES_BG
    await pcShot('panel-colors-settings')
    // 4. Cancel puts both back, in the window and in the saved settings.
    await js(`document.querySelector('#settings-cancel').click()`)
    await sleep(300)
    const cancelled = await pcSide()
    const cancelledTab = await pcTab(A)
    const storedCancelled = await pcStored()
    pc.cancelOk = !(await pcDialog('settings-dialog')) && cancelled.bg === base.side.bg && cancelledTab.filesBg === base.a.filesBg && storedCancelled.hostsBg === '' && storedCancelled.filesBg === ''
    // 5. Again, and Done: it stays (saved), the form shows it after a reopen.
    await pcOpenSettings()
    await pcSet('hosts-bg-same', false)
    await pcSet('hosts-bg', HOST_BG)
    await pcSet('files-bg-same', false)
    await pcSet('files-bg', FILES_BG)
    await pcCloseSettings()
    const stored = await pcStored()
    await pcOpenSettings()
    pc.reopen = await js(`({ hosts: document.querySelector('#hosts-bg').value, files: document.querySelector('#files-bg').value, hostsSame: document.querySelector('#hosts-bg-same').checked, filesSame: document.querySelector('#files-bg-same').checked })`)
    await pcCloseSettings()
    pc.doneOk = stored.hostsBg === HOST_BG && stored.filesBg === FILES_BG && pc.reopen.hosts === HOST_BG && pc.reopen.files === FILES_BG && !pc.reopen.hostsSame && !pc.reopen.filesSame && (await pcSide()).bg === pcRgb(HOST_BG)
    await js(`document.querySelectorAll('.tab')[${A}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
    await pcShot('panel-colors-window')
    // Light panels in a dark window, for the eye.
    await pcOpenSettings()
    await pcSet('hosts-bg', '#fafad2')
    await pcSet('files-bg', '#e6f0ff')
    await pcCloseSettings()
    await pcShot('panel-colors-light')
    await pcOpenSettings()
    await pcSet('hosts-bg', HOST_BG)
    await pcSet('files-bg', FILES_BG)
    await pcCloseSettings()

    // 6. A range of backgrounds: text and dim text keep their contrast on every one (host list and file panel).
    pc.range = []
    for (const bg of ['#ffffff', '#fafad2', '#ffff00', '#00ffff', '#ff00ff', '#ff0000', '#00ff00', '#0000ff', '#808080', '#7f7f7f', '#000000', '#101820']) {
      await pcOpenSettings()
      await pcSet('hosts-bg', bg)
      await pcSet('files-bg', bg)
      const s = await pcSide()
      const t = await pcTab(A)
      pc.range.push({ bg, host: s.text, hostDim: s.dim, file: t.filesRatio, fileDim: t.filesDim })
    }
    pc.rangeOk = pc.range.every((r) => r.host >= 4.5 && r.hostDim >= 3 && r.file >= 4.5 && r.fileDim >= 3)
    await pcSet('hosts-bg', HOST_BG)
    await pcSet('files-bg', FILES_BG)
    await pcCloseSettings()

    // 7. A detached window follows: its file panel has the colour, and it follows a change too.
    await pcMenu(B)
    if (!(await pcClick('Move to new window'))) throw new Error('no "Move to new window" item')
    await waitFor(() => !!pcOther(), 10000, 'panel colours detached window')
    const dw = pcOther()
    await waitFor(async () => !dw.isDestroyed() && !dw.webContents.isLoading() && (await pcIn(dw.webContents, `document.querySelectorAll('.tab').length`).catch(() => -1)) === 1, 20000, 'tab in the panel colours window')
    const dwc = dw.webContents
    pc.detachedFiles = (await pcTab(0, dwc)).filesBg
    await pcOpenSettings()
    await pcSet('files-bg', '#223322')
    await sleep(500)
    pc.detachedFollows = (await pcTab(0, dwc)).filesBg
    await pcSet('files-bg', FILES_BG)
    await pcCloseSettings()
    await sleep(400)
    pc.detachedOk = pc.detachedFiles === pcRgb(FILES_BG) && pc.detachedFollows === pcRgb('#223322') && (await pcTab(0, dwc)).filesBg === pcRgb(FILES_BG)
    const nBack = await qTabs()
    await pcMenu(0, dwc)
    if (!(await pcClick('Move to main window', dwc))) throw new Error('no "Move to main window" item')
    await waitFor(async () => (await qTabs()) === nBack + 1 && dw.isDestroyed(), 20000, 'panel colours tab back in the main window')
    // The moved tab is now the last one in the bar.
    const Bnow = (await qTabs()) - 1
    H = pcTabs0 + 1

    // 8. Tab colours on one of two tabs of the same host: the menu item sits between Rename tab… and Duplicate tab, no Reset yet.
    const items = await pcMenu(A)
    pc.menuItem = items.indexOf('Tab colours…') === items.indexOf('Rename tab…') + 1 && items.indexOf('Duplicate tab') === items.indexOf('Tab colours…') + 1 && !items.includes('Reset tab colours')
    await pcClick('Tab colours…')
    await waitFor(() => pcDialog('colors-dialog'), 3000, 'tab colours dialog')
    pc.dialog = await js(`(() => ({ title: document.querySelector('#colors-title').textContent, rowShown: !document.querySelector('#col-global-row').hidden, ticked: document.querySelector('#col-global').checked,
      text: document.querySelector('#col-global-text').textContent, fieldsOff: document.querySelector('#col-fields').disabled, bg: document.querySelector('#col-background').value }))()`)
    pc.dialogOk = pc.dialog.title === 'Colours for this tab' && pc.dialog.rowShown && pc.dialog.ticked && pc.dialog.text === "Use the host's colours" && pc.dialog.fieldsOff && pc.dialog.bg === '#14161b'
    // Cancel changes nothing.
    await pcSet('col-global', false)
    await pcSet('col-scheme', 'dracula')
    await js(`document.querySelector('#col-cancel').click()`)
    await waitFor(async () => !(await pcDialog('colors-dialog')), 3000, 'tab colours cancelled')
    await sleep(200)
    const cancelA = await pcTab(A)
    pc.cancelTabOk = !cancelA.markShown && cancelA.paneVar === '' && cancelA.termBg === base.a.termBg
    // OK with "Use the host's colours" still ticked changes nothing either.
    await pcMenu(A)
    await pcClick('Tab colours…')
    await waitFor(() => pcDialog('colors-dialog'), 3000, 'tab colours dialog 2')
    await js(`document.querySelector('#col-ok').click()`)
    await waitFor(async () => !(await pcDialog('colors-dialog')), 3000, 'tab colours dialog 2 closes')
    await sleep(200)
    pc.tickedOkNothing = !(await pcTab(A)).markShown && (await pcMenu(A)).includes('Reset tab colours') === false
    await js(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await pcTabColors(A, 'dracula')
    const ta = await pcTab(A)
    const tb = await pcTab(Bnow)
    pc.tabA = ta
    pc.tabB = tb
    // Only tab A: its terminal, its pane, its file panel (tab colours beat the file-panel colour) and its mark; B keeps the window's look and the file-panel colour.
    pc.onlyOne = ta.termBg === pcRgb(DRACULA) && ta.paneVar === DRACULA && ta.filesBg !== pcRgb(FILES_BG) && ta.filesRatio >= 4.5 && ta.markShown && ta.markBg === pcRgb(DRACULA) && ta.markTitle !== '' &&
      tb.termBg === base.a.termBg && tb.paneVar === '' && tb.filesBg === pcRgb(FILES_BG) && !tb.markShown
    const hostAfter = await hostInfo('smoke box')
    pc.hostUntouched = hostAfter?.termColors === undefined && !fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8').includes(DRACULA)
    const items2 = await pcMenu(A)
    pc.resetItem = items2.includes('Reset tab colours')
    await js(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await js(`document.querySelectorAll('.tab')[${A}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
    // Two columns, so both tabs of the host are on screen: the one with its own colours and the plain one.
    await js(`document.getElementById('split').click()`)
    await waitFor(() => pcClick('2 columns'), 5000, 'split menu')
    await sleep(500)
    await pcShot('tab-colors-two-tabs')
    await js(`document.getElementById('split').click()`)
    await waitFor(() => pcClick('Single pane'), 5000, 'split menu back')
    await sleep(400)
    await js(`document.querySelectorAll('.tab')[${A}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
    // Reopening the dialog shows the tab's own colours, with the box not ticked.
    await pcMenu(A)
    await pcClick('Tab colours…')
    await waitFor(() => pcDialog('colors-dialog'), 3000, 'tab colours dialog 3')
    pc.reopened = await js(`({ ticked: document.querySelector('#col-global').checked, bg: document.querySelector('#col-background').value })`)
    await js(`document.querySelector('#col-cancel').click()`)
    await waitFor(async () => !(await pcDialog('colors-dialog')), 3000, 'tab colours dialog 3 closes')
    pc.reopenedOk = pc.reopened.ticked === false && pc.reopened.bg === DRACULA

    // 9. A tab on a host that has colours of its own: tab colours beat the host's; "Use the host's colours" shows the host's.
    await pcMenu(H)
    await pcClick('Tab colours…')
    await waitFor(() => pcDialog('colors-dialog'), 3000, 'host tab colours dialog')
    pc.hostTabDialog = await js(`document.querySelector('#col-background').value`)
    await js(`document.querySelector('#col-cancel').click()`)
    await waitFor(async () => !(await pcDialog('colors-dialog')), 3000, 'host tab colours dialog closes')
    pc.hostTabOk = pc.hostTabDialog === '#102a18'
    await pcTabColors(H, 'gruvbox')
    const th = await pcTab(H)
    pc.tabBeatsHost = th.termBg === pcRgb('#282828') && th.paneVar === '#282828' && th.markShown
    await pcMenu(H)
    await pcClick('Reset tab colours')
    await sleep(300)
    const th2 = await pcTab(H)
    pc.hostBack = th2.termBg === pcRgb('#102a18') && th2.paneVar === '#102a18' && !th2.markShown

    // 10. Reset tab colours: A is like B again.
    await pcMenu(A)
    pc.resetClicked = await pcClick('Reset tab colours')
    await sleep(300)
    const ra = await pcTab(A)
    pc.resetOk = pc.resetClicked && ra.termBg === base.a.termBg && ra.paneVar === '' && ra.filesBg === pcRgb(FILES_BG) && !ra.markShown && !(await pcMenu(A)).includes('Reset tab colours')
    await js(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)

    // 11. Duplicate tab copies the colours.
    await pcTabColors(A, 'dracula')
    const nDup = await qTabs()
    await pcMenu(A)
    await pcClick('Duplicate tab')
    await waitFor(async () => (await qTabs()) === nDup + 1, 5000, 'duplicate of the coloured tab')
    const dup = await pcTab(nDup)
    pc.duplicateOk = dup.termBg === pcRgb(DRACULA) && dup.paneVar === DRACULA && dup.markShown && dup.markBg === pcRgb(DRACULA)
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 20000, 'duplicate connected')

    // 12. Another window: the colours go with the tab (and back).
    await pcMenu(A)
    if (!(await pcClick('Move to new window'))) throw new Error('no "Move to new window" item for the coloured tab')
    await waitFor(() => !!pcOther(), 10000, 'coloured tab window')
    const cw = pcOther()
    await waitFor(async () => !cw.isDestroyed() && !cw.webContents.isLoading() && (await pcIn(cw.webContents, `document.querySelectorAll('.tab').length`).catch(() => -1)) === 1, 20000, 'coloured tab in its window')
    const cwc = cw.webContents
    const moved = await pcTab(0, cwc)
    pc.movedOk = moved.termBg === pcRgb(DRACULA) && moved.paneVar === DRACULA && moved.markShown && moved.markBg === pcRgb(DRACULA) && moved.filesBg !== pcRgb(FILES_BG)
    pc.movedItems = (await pcMenu(0, cwc)).includes('Reset tab colours')
    await pcShot('tab-colors-detached', cwc)
    await js(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await pcIn(cwc, `document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    const nBack2 = await qTabs()
    await pcMenu(0, cwc)
    if (!(await pcClick('Move to main window', cwc))) throw new Error('no "Move to main window" item (coloured)')
    await waitFor(async () => (await qTabs()) === nBack2 + 1 && cw.isDestroyed(), 20000, 'coloured tab back in the main window')
    const back = await pcTab((await qTabs()) - 1)
    pc.movedBackOk = back.termBg === pcRgb(DRACULA) && back.markShown

    // 13. The session record carries the colours of the tabs that have them (a whole set), and nothing for the others.
    const recFile = path.join(profile, 'session.json')
    await waitFor(() => {
      try {
        const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'))
        return rec.windows.some((w) => w.main && w.tabs.filter((t) => t.colors?.background === DRACULA).length === 2)
      } catch {
        return false
      }
    }, 10000, 'tab colours in session.json').then(() => (pc.inRecord = true), () => (pc.inRecord = false))
    try {
      const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'))
      const main = rec.windows.find((w) => w.main)
      pc.recordTabs = main.tabs.map((t) => (t.colors ? t.colors.background : null))
      pc.recordWhole = main.tabs.filter((t) => t.colors).every((t) => t.colors.ansi.length === 16 && t.colors.cursorStyle === 'block')
    } catch (err) {
      pc.recordError = err.message
    }

    pc.ok = !!(pc.rowsOk && pc.hostOk && pc.filesOk && pc.hostOverrideOk && pc.liveSaved && pc.cancelOk && pc.doneOk && pc.rangeOk && pc.detachedOk && pc.menuItem && pc.dialogOk && pc.cancelTabOk && pc.tickedOkNothing &&
      pc.onlyOne && pc.hostUntouched && pc.resetItem && pc.reopenedOk && pc.hostTabOk && pc.tabBeatsHost && pc.hostBack && pc.resetOk && pc.duplicateOk && pc.movedOk && pc.movedItems && pc.movedBackOk && pc.inRecord && pc.recordWhole)
  } catch (err) {
    pc.error = err.stack ?? err.message
    for (const w of tabWindows()) if (w !== win) w.destroy()
  }
  try {
    if (await pcDialog('colors-dialog')) await js(`document.querySelector('#col-cancel').click()`)
    await js(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    if (await pcDialog('settings-dialog')) await js(`document.querySelector('#settings-cancel').click()`)
    while ((await qTabs()) > pcKeepHostTabs) {
      await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
      await sleep(300)
    }
    const panelHost = await hostInfo('panel box')
    if (panelHost) await js(`window.api.deleteHost(${JSON.stringify(panelHost.id)})`)
    // The settings as they were: both panels follow the window again.
    await pcOpenSettings()
    await pcSet('hosts-bg-same', true)
    await pcSet('files-bg-same', true)
    await pcCloseSettings()
    await js(`document.querySelectorAll('.tab')[${pcActive0}]?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
    pc.cleanSettings = (await pcStored()).hostsBg === undefined || (await pcStored()).hostsBg === ''
  } catch (err) {
    pc.cleanupError = err.message
    pc.ok = false
  }
  sessionId = pcKeepSession
  shellStream = pcKeepShell

  // ---- Terminal colours and terminal font (0.15.0): the dialogs, the whole window following the colours, a host's own look, character sets.
  // Runs on the active 'smoke box' tab and leaves the global look as it found it (Dark, Cascadia Mono 14).
  const co = (ui.colors = { ok: false })
  const fo = (ui.font = { ok: false })
  const SHOTS = process.env.TERMBRIDGE_TEST_SHOTS
  // The server writes to every open shell: which of them is the active tab's is not worth finding out, the others are hidden tabs.
  const lookWrite = (data) => {
    for (const sh of shells) {
      try {
        sh.stream.write(data)
      } catch {
        // A closed shell.
      }
    }
  }
  const lookShot = async (name, w = wc) => {
    if (!SHOTS) return
    // The page is repainted before it is captured (a window that is not in front can hand back its last frame).
    w.invalidate()
    await sleep(600)
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), (await w.capturePage()).toPNG())
  }
  const rgbOf = (h) => `rgb(${parseInt(h.slice(1, 3), 16)}, ${parseInt(h.slice(3, 5), 16)}, ${parseInt(h.slice(5, 7), 16)})`
  const lookKeepSession = sessionId
  const lookKeepShell = shellStream
  const lookTabs0 = await qTabs()
  const lookActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const lookSaved0 = await js(`localStorage.getItem('termbridge.settings')`)
  const storedSettings = () => js(`JSON.parse(localStorage.getItem('termbridge.settings'))`)
  // What the window and the active terminal look like right now.
  const lookState = (w = wc) =>
    w.executeJavaScript(
      `(() => {
        const cs = (el, p) => (el ? getComputedStyle(el)[p] : null)
        const root = document.documentElement
        const pane = document.querySelector('.term.active')
        const rows = pane?.querySelector('.xterm-rows')
        const styleText = [...document.querySelectorAll('style')].map((s) => s.textContent).join(' ').toLowerCase()
        return {
          rootBg: root.style.getPropertyValue('--bg'), rootScheme: root.style.getPropertyValue('color-scheme'), scheme: cs(root, 'colorScheme'),
          bodyBg: cs(document.body, 'backgroundColor'), bodyColor: cs(document.body, 'color'),
          sidebarBg: cs(document.querySelector('#sidebar'), 'backgroundColor'), hostText: cs(document.querySelector('#hosts li.host .name'), 'color'),
          tabbarBg: cs(document.querySelector('#tabbar'), 'backgroundColor'), tabText: cs(document.querySelector('.tab.active'), 'color'),
          paneBg: cs(pane, 'backgroundColor'), paneVar: pane?.style.getPropertyValue('--bg') ?? null, paneFilesBg: cs(pane?.querySelector('.files'), 'backgroundColor'),
          termBg: cs(pane?.querySelector('.xterm-scrollable-element') ?? pane?.querySelector('.xterm-viewport'), 'backgroundColor'), termFg: cs(rows, 'color'),
          fontSize: cs(rows, 'fontSize'), fontFamily: cs(rows, 'fontFamily'), fontWeight: cs(rows?.querySelector('span'), 'fontWeight'),
          ligatures: cs(rows, 'fontVariantLigatures'), rowCount: rows?.children.length ?? 0, paneClass: pane?.className ?? '',
          wrapOverflow: cs(pane?.querySelector('.term-wrap'), 'overflowX'), styleText: styleText.length
        }
      })()`,
      true
    )
  const lookSet = (id, value, w = wc) =>
    w.executeJavaScript(
      `(() => { const el = document.getElementById(${JSON.stringify(id)}); if (el.type === 'checkbox') el.checked = ${JSON.stringify(value)}; else el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`,
      true
    )
  const dialogOpen = (id) => js(`document.getElementById(${JSON.stringify(id)}).open`)
  const openLookDialog = async (button, dialogId) => {
    if (!(await dialogOpen('settings-dialog'))) {
      await js(`document.querySelector('#open-settings').click()`)
      await waitFor(() => dialogOpen('settings-dialog'), 3000, 'settings dialog')
    }
    await js(`document.querySelector(${JSON.stringify(button)}).click()`)
    await waitFor(() => dialogOpen(dialogId), 3000, dialogId)
  }
  // OK or Cancel in a look dialog, then close Settings (its own OK closes it, the look already applied).
  const closeLookDialog = async (okId, dialogId) => {
    await js(`document.querySelector(${JSON.stringify(okId)}).click()`)
    await waitFor(async () => !(await dialogOpen(dialogId)), 3000, `${dialogId} closes`)
    await sleep(250)
  }
  const closeSettings = async () => {
    if (await dialogOpen('settings-dialog')) await js(`document.querySelector('#settings-form').requestSubmit()`)
    await sleep(150)
  }
  const setGlobalColors = async (scheme, tweak = {}) => {
    await openLookDialog('#colors-open', 'colors-dialog')
    if (scheme) await lookSet('col-scheme', scheme)
    for (const [id, v] of Object.entries(tweak)) await lookSet(id, v)
    await closeLookDialog('#col-ok', 'colors-dialog')
    await closeSettings()
  }
  const hostEditor = async (name, how = 'Edit…') => {
    await hostMenuItem(name, how)
    await waitFor(() => dialogOpen('host-dialog'), 5000, 'host dialog')
  }
  const saveHostEditor = async () => {
    await js(`document.querySelector('#host-form').requestSubmit()`)
    await waitFor(async () => !(await dialogOpen('host-dialog')), 5000, 'host dialog closes')
    await sleep(600)
  }
  const termText = () => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
  const lookPaste = (text) => js(`(() => { const ta = document.querySelector('.term.active .xterm-helper-textarea'); const d = new DataTransfer(); d.setData('text/plain', ${JSON.stringify(text)}); ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })()`)
  const DARK_BG = '#14161b'

  try {
    // A second host without an own look, for "a host's look applies to its own tab only".
    await js(`window.api.saveHost(${JSON.stringify({ name: 'plain box', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, password: 'secret' })})`)
    wc.send('data:changed')
    await sleep(500)

    // 1. The dialog: nine schemes, sixteen named swatches, the preview, and Cancel changing nothing.
    const base = await lookState()
    const before = await storedSettings()
    await openLookDialog('#colors-open', 'colors-dialog')
    co.dialog = await js(`(() => ({
      schemes: [...document.querySelectorAll('#col-scheme option')].map((o) => o.textContent),
      swatches: [...document.querySelectorAll('#col-ansi input')].map((i) => i.title),
      selected: document.querySelector('#col-scheme').value, globalRowHidden: document.querySelector('#col-global-row').hidden,
      deleteDisabled: document.querySelector('#col-delete').disabled, summary: document.querySelector('#look-summary').textContent,
      preview: getComputedStyle(document.querySelector('#col-preview')).backgroundColor, previewLines: document.querySelector('#col-preview').children.length,
      cursorTypes: [...document.querySelectorAll('#col-cursor-style option')].map((o) => o.textContent)
    }))()`)
    co.dialogOk = ['Dark', 'Black', 'Solarized dark', 'Light', 'Campbell', 'Tango dark', 'Dracula', 'Gruvbox dark', 'One Half Light'].every((l) => co.dialog.schemes.includes(l)) &&
      co.dialog.swatches.length === 16 && co.dialog.swatches[0] === 'Black' && co.dialog.swatches[7] === 'White' && co.dialog.swatches[8] === 'Bright black' && co.dialog.swatches[15] === 'Bright white' &&
      co.dialog.selected === 'dark' && co.dialog.globalRowHidden && co.dialog.deleteDisabled && co.dialog.preview === rgbOf(DARK_BG) && co.dialog.previewLines === 5 &&
      co.dialog.cursorTypes.join() === 'Block,Underline,Bar'
    // Picking a scheme fills every field; changing one afterwards shows "(modified)".
    await lookSet('col-scheme', 'dracula')
    co.picked = await js(`(() => ({ bg: document.querySelector('#col-background').value, fg: document.querySelector('#col-foreground').value, red: document.querySelector('#col-ansi-1').value, brightWhite: document.querySelector('#col-ansi-15').value,
      preview: getComputedStyle(document.querySelector('#col-preview')).backgroundColor, label: document.querySelector('#col-scheme').selectedOptions[0].textContent }))()`)
    co.pickedOk = co.picked.bg === '#282a36' && co.picked.fg === '#f8f8f2' && co.picked.red === '#ff5555' && co.picked.brightWhite === '#ffffff' && co.picked.preview === rgbOf('#282a36') && co.picked.label === 'Dracula'
    await lookShot('colors-dialog')
    await lookSet('col-background', '#102030')
    co.modified = await js(`document.querySelector('#col-scheme').selectedOptions[0].textContent`)
    // The window behind has not moved: nothing applies before OK.
    const during = await lookState()
    await closeLookDialog('#col-cancel', 'colors-dialog')
    await closeSettings()
    const afterCancel = await lookState()
    co.cancelChangesNothing = co.modified === 'Dracula (modified)' && during.bodyBg === base.bodyBg && afterCancel.bodyBg === base.bodyBg && afterCancel.termBg === base.termBg && JSON.stringify(await storedSettings()) === JSON.stringify(before)

    // 2. OK on a dark scheme with a different background: terminal, page, host list, tab bar, pane all follow.
    await setGlobalColors('dracula', { 'col-background': '#102030', 'col-foreground': '#e0e8f0' })
    const dark = await lookState()
    const saved = await storedSettings()
    co.darkApplied = saved.colors.background === '#102030' && saved.colors.foreground === '#e0e8f0' && saved.colors.ansi[1] === '#ff5555' && dark.rootBg === '#102030' && dark.bodyBg === rgbOf('#102030') && dark.termBg === rgbOf('#102030') && dark.paneBg === rgbOf('#102030') &&
      dark.sidebarBg !== base.sidebarBg && dark.tabbarBg !== base.tabbarBg && dark.hostText !== base.hostText && dark.scheme === 'dark'
    co.darkState = dark
    co.noOldFields = saved.theme === undefined && saved.cursorStyle === undefined && saved.cursorBlink === undefined
    co.summary = await js(`document.querySelector('#look-summary').textContent`)
    co.summaryOk = co.summary === 'Cascadia Mono 14, custom colours'

    // 3. The Light scheme: color-scheme turns light and the whole window goes light.
    await setGlobalColors('light')
    const light = await lookState()
    co.lightApplied = light.scheme === 'light' && light.rootScheme === 'light' && light.bodyBg === rgbOf('#ffffff') && light.termBg === rgbOf('#ffffff') && light.sidebarBg !== base.sidebarBg && light.bodyColor !== base.bodyColor && light.tabbarBg !== base.tabbarBg
    co.lightState = light
    await lookShot('main-light')
    // Text on the window reads (contrast of the page's text on the page's background), the same for the dark window.
    co.lightContrast = await js(`(() => { const lum = (c) => { const [r, g, b] = c.match(/\\d+/g).slice(0, 3).map((v) => { v = v / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
      const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
      const s = getComputedStyle(document.body); const sb = getComputedStyle(document.querySelector('#sidebar')); const host = getComputedStyle(document.querySelector('#hosts li.host .name'))
      return { body: ratio(s.color, s.backgroundColor), host: ratio(host.color, sb.backgroundColor) } })()`)
    co.lightContrastOk = co.lightContrast.body >= 4.5 && co.lightContrast.host >= 4.5

    // 4. User schemes: save one (asks a name, adds it to the list), delete it, and Cancel throws both away.
    await openLookDialog('#colors-open', 'colors-dialog')
    await lookSet('col-scheme', 'campbell')
    await lookSet('col-background', '#112233')
    await js(`document.querySelector('#col-save').click()`)
    await waitFor(() => dialogOpen('prompt-dialog'), 3000, 'scheme name prompt')
    // A built-in name is refused (the dialog says why), a new name is taken.
    await js(`(() => { document.querySelector('#prompt-fields input').value = 'Dracula'; document.querySelector('#prompt-form').requestSubmit() })()`)
    await waitFor(async () => !(await dialogOpen('prompt-dialog')), 3000, 'prompt closes')
    await sleep(300) // the answer reaches the colours dialog a moment after the prompt closed
    co.builtinNameRefused = /built-in/.test(await js(`document.querySelector('#col-note').textContent`)) && (await js(`document.querySelectorAll('#col-scheme optgroup[label="Your schemes"] option').length`)) === 0
    await js(`document.querySelector('#col-save').click()`)
    await waitFor(() => dialogOpen('prompt-dialog'), 3000, 'scheme name prompt 2')
    await js(`(() => { document.querySelector('#prompt-fields input').value = 'Night shift'; document.querySelector('#prompt-form').requestSubmit() })()`)
    await waitFor(async () => !(await dialogOpen('prompt-dialog')), 3000, 'prompt closes 2')
    await sleep(150)
    co.userSaved = await js(`(() => ({ options: [...document.querySelectorAll('#col-scheme optgroup[label="Your schemes"] option')].map((o) => o.textContent), selected: document.querySelector('#col-scheme').value, canDelete: !document.querySelector('#col-delete').disabled }))()`)
    co.userSavedOk = co.userSaved.options.join() === 'Night shift' && co.userSaved.selected === 'user:Night shift' && co.userSaved.canDelete
    await closeLookDialog('#col-cancel', 'colors-dialog')
    co.cancelKeptNoScheme = (await storedSettings()).schemes.length === 0
    // Again, and this time OK: the scheme is kept in settings and is the active one.
    await openLookDialog('#colors-open', 'colors-dialog')
    await lookSet('col-scheme', 'campbell')
    await lookSet('col-background', '#112233')
    await js(`document.querySelector('#col-save').click()`)
    await waitFor(() => dialogOpen('prompt-dialog'), 3000, 'scheme name prompt 3')
    await js(`(() => { document.querySelector('#prompt-fields input').value = 'Night shift'; document.querySelector('#prompt-form').requestSubmit() })()`)
    await waitFor(async () => !(await dialogOpen('prompt-dialog')), 3000, 'prompt closes 3')
    await closeLookDialog('#col-ok', 'colors-dialog')
    await closeSettings()
    const withUser = await storedSettings()
    co.userKept = withUser.schemes.length === 1 && withUser.schemes[0].name === 'Night shift' && withUser.schemes[0].colors.background === '#112233' && withUser.colors.background === '#112233'
    co.userSummary = await js(`document.querySelector('#look-summary').textContent`)
    // Overwriting keeps one entry; deleting removes it.
    await openLookDialog('#colors-open', 'colors-dialog')
    co.userSelectedOnOpen = await js(`document.querySelector('#col-scheme').value`)
    await lookSet('col-foreground', '#abcdef')
    await js(`document.querySelector('#col-save').click()`)
    await waitFor(() => dialogOpen('prompt-dialog'), 3000, 'scheme name prompt 4')
    co.nameOffered = await js(`document.querySelector('#prompt-fields input').value`)
    await js(`document.querySelector('#prompt-form').requestSubmit()`)
    await waitFor(async () => !(await dialogOpen('prompt-dialog')), 3000, 'prompt closes 4')
    await closeLookDialog('#col-ok', 'colors-dialog')
    await closeSettings()
    const overwritten = await storedSettings()
    co.userOverwritten = overwritten.schemes.length === 1 && overwritten.schemes[0].colors.foreground === '#abcdef' && co.nameOffered === 'Night shift'
    await openLookDialog('#colors-open', 'colors-dialog')
    await js(`document.querySelector('#col-delete').click()`)
    co.afterDelete = await js(`(() => ({ users: document.querySelectorAll('#col-scheme optgroup[label="Your schemes"] option').length, selected: document.querySelector('#col-scheme').selectedOptions[0].textContent, bg: document.querySelector('#col-background').value }))()`)
    await closeLookDialog('#col-ok', 'colors-dialog')
    await closeSettings()
    co.userDeleted = (await storedSettings()).schemes.length === 0 && co.afterDelete.users === 0 && co.afterDelete.selected === 'Custom colours' && co.afterDelete.bg === '#112233'

    // 5. "Show bold font as brighter colour" reaches xterm: a bold red word is drawn in the bright red, or in plain red when it is off.
    const boldClass = async (word) => {
      lookWrite(`\r\n\x1b[1;31m${word}\x1b[0m\r\n`)
      await waitFor(async () => (await termText()).includes(word), 5000, `${word} on screen`)
      await sleep(250)
      return js(`(() => { const s = [...document.querySelectorAll('.term.active .xterm-rows span')].find((x) => x.textContent.includes(${JSON.stringify(word)})); return s ? s.className : null })()`)
    }
    await setGlobalColors('dark')
    co.boldOnClass = await boldClass('BOLDON')
    await openLookDialog('#colors-open', 'colors-dialog')
    await lookSet('col-bold-bright', false)
    await closeLookDialog('#col-ok', 'colors-dialog')
    await closeSettings()
    co.boldOffClass = await boldClass('BOLDOFF')
    co.boldSaved = (await storedSettings()).colors.boldBright === false
    // The same value, shown in the font dialog; changing it there changes the colours.
    await openLookDialog('#font-open', 'font-dialog')
    co.boldInFont = await js(`document.querySelector('#fnt-bold-bright').checked`)
    await lookSet('fnt-bold-bright', true)
    await closeLookDialog('#fnt-ok', 'font-dialog')
    await closeSettings()
    co.boldBack = (await storedSettings()).colors.boldBright === true
    co.boldAgainClass = await boldClass('BOLDAGAIN')
    co.boldOk = /xterm-fg-9\b/.test(co.boldOnClass ?? '') && /xterm-fg-1\b/.test(co.boldOffClass ?? '') && !/xterm-fg-9\b/.test(co.boldOffClass ?? '') && co.boldSaved && co.boldInFont === false && co.boldBack && /xterm-fg-9\b/.test(co.boldAgainClass ?? '')
    const darkBack = await lookState()
    co.darkRestored = darkBack.rootBg === DARK_BG && darkBack.scheme === 'dark' && darkBack.bodyBg === base.bodyBg && darkBack.termBg === base.termBg && darkBack.sidebarBg === base.sidebarBg

    // 6. A host's own colours: only that host's tab and its pane, the rest of the window stays global. The old pane colours come back when the override goes.
    await hostEditor('smoke box')
    await js(`document.querySelector('#host-colors-open').click()`)
    await waitFor(() => dialogOpen('colors-dialog'), 3000, 'host colours dialog')
    co.hostDialog = await js(`(() => ({ rowHidden: document.querySelector('#col-global-row').hidden, global: document.querySelector('#col-global').checked, fieldsDisabled: document.querySelector('#col-fields').disabled, title: document.querySelector('#colors-title').textContent,
      firstInDialog: document.querySelector('#colors-form').firstElementChild.nextElementSibling.id, bg: document.querySelector('#col-background').value }))()`)
    // Cancel: nothing changes in the host.
    await lookSet('col-global', false)
    await lookSet('col-scheme', 'campbell')
    await closeLookDialog('#col-cancel', 'colors-dialog')
    co.hostCancelSummary = await js(`document.querySelector('#host-look-summary').textContent`)
    await js(`document.querySelector('#host-colors-open').click()`)
    await waitFor(() => dialogOpen('colors-dialog'), 3000, 'host colours dialog 2')
    await lookSet('col-global', false)
    await lookSet('col-scheme', 'campbell')
    await closeLookDialog('#col-ok', 'colors-dialog')
    co.hostSummary = await js(`document.querySelector('#host-look-summary').textContent`)
    await saveHostEditor()
    const smoke = await hostInfo('smoke box')
    co.hostStored = smoke?.termColors?.background === '#0c0c0c' && smoke.termColors.ansi.length === 16 && smoke.termColors.ansi[1] === '#c50f1f' && smoke.termColors.boldBright === true && smoke.termFont === undefined
    co.hostOnDisk = fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8').includes('"termColors"')
    const hostLook = await lookState()
    co.hostDialogOk = co.hostDialog.rowHidden === false && co.hostDialog.global === true && co.hostDialog.fieldsDisabled === true && co.hostDialog.bg === DARK_BG && co.hostCancelSummary === 'Uses global colours and global font.' && co.hostSummary === 'Uses Campbell and global font.'
    co.hostTabOwn = hostLook.paneVar === '#0c0c0c' && hostLook.termBg === rgbOf('#0c0c0c') && hostLook.paneBg === rgbOf('#0c0c0c') && hostLook.rootBg === DARK_BG && hostLook.bodyBg === base.bodyBg && hostLook.sidebarBg === base.sidebarBg && hostLook.tabbarBg === base.tabbarBg
    co.hostCampbellRed = /#c50f1f/.test(await js(`[...document.querySelectorAll('style')].map((s) => s.textContent).join(' ').toLowerCase()`))
    // Another host's tab keeps the global look.
    const plainShells = shells.length
    await js(`(${rowOf('plain box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(() => shells.length === plainShells + 1, 20000, 'plain box shell')
    await waitFor(async () => (await termText()).includes(GREETING), 20000, 'plain box greeting')
    const plain = await lookState()
    co.otherTabGlobal = plain.paneVar === '' && plain.termBg === base.termBg && plain.paneBg === base.paneBg
    // Back on the host's own tab, a screenshot of the main window with a dark scheme and the override: the host's pane differs from the rest.
    await js(`document.querySelectorAll('.tab')[${lookActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
    await setGlobalColors('dracula')
    await lookShot('main-dark-host-override')
    // The duplicate starts with the same colours (the editor shows them); a move to a folder keeps them.
    await hostEditor('smoke box', 'Duplicate…')
    co.duplicateSummary = await js(`document.querySelector('#host-look-summary').textContent`)
    await js(`document.querySelector('#host-cancel').click()`)
    await sleep(200)
    if (await js(`!!(${folderRowOf('Lab')})`)) {
      await dragHost('smoke box', folderRowOf('Lab'))
      await waitFor(async () => (await folderOf('smoke box')) === 'Lab', 5000, 'smoke box into Lab')
      co.survivesMove = (await hostInfo('smoke box'))?.termColors?.background === '#0c0c0c'
      await dragHost('smoke box', `document.querySelector('#hosts')`)
      await waitFor(async () => (await folderOf('smoke box')) === '', 5000, 'smoke box out of Lab')
    } else co.survivesMove = true
    // What the main process refuses: a half-valid set is dropped whole, and VNC hosts do not keep one.
    const goodColors = (await hostInfo('smoke box')).termColors
    const badSave = await js(`window.api.saveHost(${JSON.stringify({ name: 'bad look', host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, termColors: { ...goodColors, background: 'red' }, termFont: { family: 'Consolas', size: 99, bold: false, ligatures: true, charset: 'utf-8', fixed: false, cols: 80, rows: 24 } })})`)
    const badHost = await hostInfo('bad look')
    co.badDropped = badSave.ok === true && badHost?.termColors === undefined && badHost?.termFont === undefined
    const vncSave = await js(`window.api.saveHost(${JSON.stringify({ name: 'bad look vnc', protocol: 'vnc', host: '127.0.0.1', port: 5900, username: '', authType: 'password', x11: false, termColors: goodColors })})`)
    co.vncDropped = vncSave.ok === true && (await hostInfo('bad look vnc'))?.termColors === undefined
    for (const n of ['bad look', 'bad look vnc']) {
      const h = await hostInfo(n)
      if (h) await js(`window.api.deleteHost(${JSON.stringify(h.id)})`)
    }
    // The override is removed again: "Use the global colours" ticked, saved.
    await hostEditor('smoke box')
    await js(`document.querySelector('#host-colors-open').click()`)
    await waitFor(() => dialogOpen('colors-dialog'), 3000, 'host colours dialog 3')
    await lookSet('col-global', true)
    await closeLookDialog('#col-ok', 'colors-dialog')
    await saveHostEditor()
    const gone = await lookState()
    co.overrideRemoved = (await hostInfo('smoke box'))?.termColors === undefined && gone.paneVar === '' && gone.termBg === rgbOf('#282a36')
    await setGlobalColors('dark')
    // The plain tab is closed again.
    await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
    await waitFor(async () => (await qTabs()) === lookTabs0, 5000, 'plain box tab closed')
    await js(`document.querySelectorAll('.tab')[${lookActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)

    // 7. A detached window follows a global change: checked by the detach section, which has the window (see lookProbe).
    lookProbe = async (dwc) => {
      const d = (co.detached = {})
      const inD = (code) => dwc.executeJavaScript(code, true)
      const stateIn = () => lookState(dwc)
      const was = await stateIn()
      await setGlobalColors('light')
      await waitFor(async () => (await stateIn()).scheme === 'light', 5000, 'detached window turns light')
      const now = await stateIn()
      d.follows = now.rootBg === '#ffffff' && now.bodyBg === rgbOf('#ffffff') && now.termBg === rgbOf('#ffffff') && now.paneBg === rgbOf('#ffffff') && was.bodyBg !== now.bodyBg && now.tabbarBg !== was.tabbarBg
      await setGlobalColors('dark')
      await waitFor(async () => (await stateIn()).scheme === 'dark', 5000, 'detached window turns dark again')
      d.back = (await stateIn()).bodyBg === was.bodyBg
      d.ok = !!(d.follows && d.back)
    }

    co.ok = !!(co.dialogOk && co.pickedOk && co.cancelChangesNothing && co.darkApplied && co.noOldFields && co.summaryOk && co.lightApplied && co.lightContrastOk && co.builtinNameRefused && co.userSavedOk && co.cancelKeptNoScheme && co.userKept &&
      co.userSummary === 'Cascadia Mono 14, Night shift' && co.userSelectedOnOpen === 'user:Night shift' && co.userOverwritten && co.userDeleted && co.boldOk && co.darkRestored && co.hostDialogOk && co.hostStored && co.hostOnDisk && co.hostTabOwn && co.hostCampbellRed &&
      co.otherTabGlobal && co.duplicateSummary === 'Uses Campbell and global font.' && co.survivesMove && co.badDropped && co.vncDropped && co.overrideRemoved)
  } catch (err) {
    co.error = err.message
    co.ok = false
    for (const id of ['colors-dialog', 'font-dialog', 'host-dialog', 'prompt-dialog', 'settings-dialog']) await js(`document.getElementById(${JSON.stringify(id)}).close()`).catch(() => {})
  }

  // ---- The font dialog.
  try {
    const startSettings = await storedSettings()
    const base = await lookState()
    await openLookDialog('#font-open', 'font-dialog')
    await waitFor(() => js(`!!document.querySelector('#font-dialog').dataset.fonts`), 8000, 'font list')
    fo.dialog = await js(`(() => ({
      source: document.querySelector('#font-dialog').dataset.fonts, count: document.querySelectorAll('#fnt-family option').length, names: [...document.querySelectorAll('#fnt-family option')].map((o) => o.value),
      ownFont: document.querySelector('#fnt-family option')?.style.fontFamily ?? '', current: document.querySelector('#fnt-family').value, size: document.querySelector('#fnt-size').value,
      charsets: [...document.querySelectorAll('#fnt-charset option')].map((o) => o.textContent), cols: document.querySelector('#fnt-cols').value, rows: document.querySelector('#fnt-rows').value, colsOff: document.querySelector('#fnt-cols').disabled,
      globalHidden: document.querySelector('#fnt-global-row').hidden, preview: document.querySelector('#fnt-preview').style.fontFamily, source_text: document.querySelector('#fnt-source').textContent, ligatures: document.querySelector('#fnt-ligatures').checked,
      boldBright: document.querySelector('#fnt-bold-bright').checked
    }))()`)
    fo.fontListOk = fo.dialog.count > 0 && ['installed', 'fallback'].includes(fo.dialog.source) && fo.dialog.current === 'Cascadia Mono' && fo.dialog.size === '14' && fo.dialog.charsets.length === 4 && fo.dialog.charsets[0] === 'UTF-8' &&
      fo.dialog.cols === '80' && fo.dialog.rows === '24' && fo.dialog.colsOff && fo.dialog.globalHidden && fo.dialog.ligatures && fo.dialog.boldBright && fo.dialog.preview.includes('Cascadia Mono') && fo.dialog.ownFont.length > 0
    // Cancel changes nothing.
    await lookSet('fnt-size', '30')
    await closeLookDialog('#fnt-cancel', 'font-dialog')
    await closeSettings()
    fo.cancelOk = JSON.stringify(await storedSettings()) === JSON.stringify(startSettings) && (await lookState()).fontSize === base.fontSize
    // A font other than the current one, a bigger size, bold, no ligatures.
    const pickName = fo.dialog.names.find((n) => n === 'Consolas') ?? fo.dialog.names.find((n) => n !== 'Cascadia Mono')
    await openLookDialog('#font-open', 'font-dialog')
    await waitFor(() => js(`!!document.querySelector('#font-dialog').dataset.fonts`), 8000, 'font list 2')
    await lookSet('fnt-family', pickName)
    await lookSet('fnt-size', '20')
    await lookSet('fnt-bold', true)
    await lookSet('fnt-ligatures', false)
    fo.previewFollows = await js(`(() => { const p = document.querySelector('#fnt-preview').style; return p.fontFamily.includes(${JSON.stringify(pickName)}) && p.fontSize === '20px' && p.fontWeight === 'bold' && p.fontVariantLigatures === 'none' })()`)
    await lookShot('font-dialog')
    await closeLookDialog('#fnt-ok', 'font-dialog')
    await closeSettings()
    const picked = await lookState()
    const sp = await storedSettings()
    fo.picked = { family: sp.fontFamily, size: sp.fontSize, bold: sp.fontBold, lig: sp.fontLigatures, state: picked }
    fo.pickedOk = sp.fontFamily === pickName && sp.fontSize === 20 && sp.fontBold === true && sp.fontLigatures === false && picked.fontSize === '20px' && picked.fontFamily.includes(pickName) &&
      picked.ligatures === 'none' && picked.paneClass.includes('no-ligatures') && /bold|700/.test(String(picked.fontWeight))
    fo.summary = await js(`document.querySelector('#look-summary')?.textContent`)

    // Fixed 80 x 24 and ISO-8859-1: the terminal keeps that size, the server is told, the bytes are converted both ways.
    const resizes0 = winInfos.length
    await openLookDialog('#font-open', 'font-dialog')
    await lookSet('fnt-family', 'Cascadia Mono')
    await lookSet('fnt-size', '16')
    await lookSet('fnt-bold', false)
    await lookSet('fnt-ligatures', true)
    await lookSet('fnt-charset', 'iso-8859-1')
    await lookSet('fnt-fixed', true)
    await lookSet('fnt-cols', '80')
    await lookSet('fnt-rows', '24')
    co.colsEnabled = await js(`!document.querySelector('#fnt-cols').disabled`)
    await closeLookDialog('#fnt-ok', 'font-dialog')
    await closeSettings()
    await waitFor(() => winInfos.length > resizes0 || (winInfos.at(-1)?.cols === 80 && winInfos.at(-1)?.rows === 24), 5000, 'window change 80x24').catch(() => {})
    await sleep(300)
    const fixed = await lookState()
    fo.fixedState = { rows: fixed.rowCount, cls: fixed.paneClass, overflow: fixed.wrapOverflow, last: winInfos.at(-1) }
    fo.fixedOk = fixed.rowCount === 24 && fixed.paneClass.includes('fixed-size') && fixed.wrapOverflow === 'auto' && winInfos.at(-1)?.cols === 80 && winInfos.at(-1)?.rows === 24 && co.colsEnabled
    // Resizing the window does not change it.
    const widthBefore = await js(`document.querySelector('.term.active .xterm-screen').getBoundingClientRect().width`)
    await js(`document.querySelector('#hide-hosts').click()`)
    await sleep(400)
    const widthAfter = await js(`document.querySelector('.term.active .xterm-screen').getBoundingClientRect().width`)
    await js(`document.querySelector('#toggle-hosts').click()`)
    await sleep(300)
    fo.fixedHolds = Math.abs(widthBefore - widthAfter) < 1 && (await lookState()).rowCount === 24 && winInfos.at(-1)?.cols === 80
    // A new tab is made 80 x 24 from the start (the pty request).
    const fixShells = shells.length
    await js(`(${rowOf('plain box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(() => shells.length === fixShells + 1, 20000, 'plain box shell (fixed)')
    await waitFor(async () => (await termText()).includes(GREETING), 20000, 'plain box greeting (fixed)')
    fo.newTabPty = results.pty && results.pty.cols === 80 && results.pty.rows === 24
    await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
    await waitFor(async () => (await qTabs()) === lookTabs0, 5000, 'plain box tab closed (fixed)')
    await js(`document.querySelectorAll('.tab')[${lookActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
    shellStream = lookKeepShell
    // Bytes from the server: 0xE9 is an e acute, 0xA4 a currency sign in Latin 1 and a euro sign in Latin 9.
    lookWrite(Buffer.concat([Buffer.from('\r\ncaf'), Buffer.from([0xe9]), Buffer.from(' latin1-marker\r\n')]))
    await waitFor(async () => (await termText()).includes('latin1-marker'), 5000, 'latin1 marker')
    fo.decodeLatin1 = (await termText()).includes('café latin1-marker')
    // Typing and pasting: e acute goes out as the single byte 0xE9, the euro sign as "?".
    await focusTerm()
    const rxFrom = received.length
    await lookPaste('pé€q')
    await waitFor(() => received.length >= rxFrom + 4, 5000, 'pasted bytes at the server')
    fo.sentLatin1 = [...received.subarray(rxFrom, rxFrom + 4)].join() === [0x70, 0xe9, 0x3f, 0x71].join()
    const keyFrom = received.length
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'é' })
    wc.sendInputEvent({ type: 'char', keyCode: 'é' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'é' })
    await sleep(400)
    fo.typedKeyBytes = [...received.subarray(keyFrom)].join()
    fo.typedLatin1 = fo.typedKeyBytes === '233' || fo.typedKeyBytes === ''
    await lookShot('main-fixed-latin1')

    // 8. A host's own font: its tab keeps it, the global size changes (Ctrl+wheel, the toolbar) leave it alone and say so, charset UTF-8 for this host.
    await hostEditor('smoke box')
    await js(`document.querySelector('#host-font-open').click()`)
    await waitFor(() => dialogOpen('font-dialog'), 3000, 'host font dialog')
    await waitFor(() => js(`!!document.querySelector('#font-dialog').dataset.fonts`), 8000, 'host font list')
    fo.hostDialog = await js(`(() => ({ rowHidden: document.querySelector('#fnt-global-row').hidden, global: document.querySelector('#fnt-global').checked, disabled: document.querySelector('#fnt-fields').disabled, boldBrightDisabled: document.querySelector('#fnt-bold-bright').disabled, size: document.querySelector('#fnt-size').value }))()`)
    await lookSet('fnt-global', false)
    await lookSet('fnt-size', '12')
    await lookSet('fnt-charset', 'utf-8')
    await lookSet('fnt-fixed', false)
    await closeLookDialog('#fnt-ok', 'font-dialog')
    fo.hostSummary = await js(`document.querySelector('#host-look-summary').textContent`)
    await saveHostEditor()
    const hostFont = await lookState()
    const h = await hostInfo('smoke box')
    fo.hostStored = h?.termFont?.size === 12 && h.termFont.charset === 'utf-8' && h.termFont.fixed === false && h.termColors === undefined
    fo.hostTabFont = hostFont.fontSize === '12px' && hostFont.rowCount > 24 && !hostFont.paneClass.includes('fixed-size')
    fo.hostDialogOk = fo.hostDialog.rowHidden === false && fo.hostDialog.global === true && fo.hostDialog.disabled === true && fo.hostDialog.boldBrightDisabled === true && fo.hostDialog.size === '16' && /Uses global colours and Cascadia Mono 12\./.test(fo.hostSummary)
    // UTF-8 again for this host: the e acute is the two bytes C3 A9 and the euro sign is three.
    lookWrite('\r\nutf8-marker\r\n')
    await focusTerm()
    const u8 = received.length
    await lookPaste('é€')
    await waitFor(() => received.length >= u8 + 5, 5000, 'utf8 bytes at the server')
    fo.hostUtf8 = [...received.subarray(u8, u8 + 5)].join() === [0xc3, 0xa9, 0xe2, 0x82, 0xac].join()
    // Zoom: changes the global size and tells the user that this host keeps its own.
    const sizeBefore = (await storedSettings()).fontSize
    await js(`document.querySelector('#font-larger').click()`)
    await sleep(300)
    fo.zoomNotice = /its own font size/.test(await js(`document.querySelector('#toast').textContent + document.querySelector('#notice').textContent`))
    fo.zoomGlobal = (await storedSettings()).fontSize === sizeBefore + 1 && (await lookState()).fontSize === '12px'
    await js(`document.querySelector('#font-smaller').click()`)
    await sleep(200)
    // The host's font is removed again.
    await hostEditor('smoke box')
    await js(`document.querySelector('#host-font-open').click()`)
    await waitFor(() => dialogOpen('font-dialog'), 3000, 'host font dialog 2')
    await lookSet('fnt-global', true)
    await closeLookDialog('#fnt-ok', 'font-dialog')
    await saveHostEditor()
    fo.hostFontRemoved = (await hostInfo('smoke box'))?.termFont === undefined && (await lookState()).fontSize === '16px'

    // 9. Settings of 0.14 and before (theme, cursor, font family and size) are read as the new ones.
    const current = await js(`localStorage.getItem('termbridge.settings')`)
    await js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings')); for (const k of ['colors', 'schemes', 'fontBold', 'fontLigatures', 'charset', 'fixedSize', 'fixedCols', 'fixedRows']) delete s[k]
      Object.assign(s, { theme: 'solarized', cursorStyle: 'bar', cursorBlink: false, fontFamily: 'Consolas', fontSize: 18 }); localStorage.setItem('termbridge.settings', JSON.stringify(s))
      window.dispatchEvent(new StorageEvent('storage', { key: 'termbridge.settings' })) })()`)
    await sleep(500)
    const migrated = await lookState()
    fo.migrated = { bg: migrated.termBg, size: migrated.fontSize, family: migrated.fontFamily, rows: migrated.rowCount, cls: migrated.paneClass }
    fo.migrateOk = migrated.termBg === rgbOf('#002b36') && migrated.fontSize === '18px' && /Consolas/.test(migrated.fontFamily) && !migrated.paneClass.includes('fixed-size') && !migrated.paneClass.includes('no-ligatures')
    await js(`(() => { localStorage.setItem('termbridge.settings', ${JSON.stringify(current)}); window.dispatchEvent(new StorageEvent('storage', { key: 'termbridge.settings' })) })()`)
    await sleep(400)

    // Back to Cascadia Mono 14, UTF-8, free size: the settings the other sections expect.
    await openLookDialog('#font-open', 'font-dialog')
    await waitFor(() => js(`!!document.querySelector('#font-dialog').dataset.fonts`), 8000, 'font list 3')
    await lookSet('fnt-family', 'Cascadia Mono')
    await lookSet('fnt-size', '14')
    await lookSet('fnt-charset', 'utf-8')
    await lookSet('fnt-fixed', false)
    await closeLookDialog('#fnt-ok', 'font-dialog')
    await closeSettings()
    await sleep(400)
    const end = await storedSettings()
    const endState = await lookState()
    fo.restored = end.fontFamily === 'Cascadia Mono' && end.fontSize === 14 && end.charset === 'utf-8' && end.fixedSize === false && end.fontBold === false && end.fontLigatures === true && endState.fontSize === '14px' && endState.rowCount > 24 && endState.termBg === base.termBg &&
      end.colors.background === DARK_BG && end.schemes.length === 0
    fo.ok = !!(fo.fontListOk && fo.cancelOk && fo.previewFollows && fo.pickedOk && fo.fixedOk && fo.fixedHolds && fo.newTabPty && fo.decodeLatin1 && fo.sentLatin1 && fo.typedLatin1 && fo.hostStored && fo.hostTabFont && fo.hostDialogOk && fo.hostUtf8 && fo.zoomNotice && fo.zoomGlobal && fo.hostFontRemoved && fo.migrateOk && fo.restored)
  } catch (err) {
    fo.error = err.message
    fo.ok = false
    for (const id of ['colors-dialog', 'font-dialog', 'host-dialog', 'prompt-dialog', 'settings-dialog']) await js(`document.getElementById(${JSON.stringify(id)}).close()`).catch(() => {})
    // Put the stored settings back so the sections after this one start from the same place.
    if (lookSaved0) await js(`(() => { localStorage.setItem('termbridge.settings', ${JSON.stringify(lookSaved0)}); window.dispatchEvent(new StorageEvent('storage', { key: 'termbridge.settings' })) })()`).catch(() => {})
  }
  try {
    while ((await qTabs()) > lookTabs0) {
      await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
      await sleep(300)
    }
    const h = await hostInfo('plain box')
    if (h) await js(`window.api.deleteHost(${JSON.stringify(h.id)})`)
    wc.send('data:changed')
    await sleep(400)
    await js(`document.querySelectorAll('.tab')[${lookActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
  } catch (err) {
    fo.cleanupError = err.message
    fo.ok = false
  }
  sessionId = lookKeepSession
  shellStream = lookKeepShell

  // ---- Toolbar size, icon size, menu font size and button names (0.16.0): live preview in Settings, Cancel, Done, Reset, a detached window, narrow windows.
  const cz = (ui.chromeSize = { ok: false })
  const czWinSize0 = win.getContentSize()
  const czSaved0 = await js(`localStorage.getItem('termbridge.settings')`)
  const czSet = (name, value, w = wc) =>
    w.executeJavaScript(
      `(() => { const el = document.querySelector('#settings-form').elements.namedItem(${JSON.stringify(name)}); if (el.type === 'checkbox') el.checked = ${JSON.stringify(value)}; else el.value = ${JSON.stringify(String(value))}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`,
      true
    )
  const czForm = (w = wc) =>
    w.executeJavaScript(
      `(() => { const f = document.querySelector('#settings-form').elements; return { size: f.namedItem('toolbarSize').value, icon: f.namedItem('iconSize').value, font: f.namedItem('menuFont').value, labels: f.namedItem('toolbarLabels').checked } })()`,
      true
    )
  // Opens Settings if it is closed, then sets the four controls the way a user would (each one fires the form's input event).
  const czApply = async (v, w = wc) => {
    if (!(await w.executeJavaScript(`document.getElementById('settings-dialog').open`, true))) {
      await w.executeJavaScript(`document.querySelector('#open-settings').click()`, true)
      await waitFor(() => w.executeJavaScript(`document.getElementById('settings-dialog').open`, true), 3000, 'settings dialog (chrome size)')
    }
    for (const [k, x] of Object.entries(v)) await czSet(k, x, w)
    await sleep(120)
  }
  const czClose = async (how, w = wc) => {
    await w.executeJavaScript(how === 'cancel' ? `document.querySelector('#settings-cancel').click()` : `document.querySelector('#settings-form').requestSubmit()`, true)
    await waitFor(async () => !(await w.executeJavaScript(`document.getElementById('settings-dialog').open`, true)), 3000, `settings dialog closes (${how})`)
    await sleep(150)
  }
  const czMeasure = (w = wc) =>
    w.executeJavaScript(
      `(() => {
        const rect = (s) => document.querySelector(s)?.getBoundingClientRect()
        const split = rect('#split')
        const svgEl = document.querySelector('#split svg')
        const svg = svgEl.getBoundingClientRect()
        const names = ['split', 'timers', 'snippets', 'multi', 'toggle-files', 'font-smaller', 'font-larger', 'fullscreen', 'open-settings']
        const labels = names.map((id) => document.querySelector('#' + id + ' .tl'))
        const hostSvg = document.querySelector('#hosts li.host svg')
        const tabSvg = document.querySelector('.tab svg')
        const side = document.querySelector('#sidebar')
        const hdr = document.querySelector('#sidebar header')
        const root = document.documentElement
        const insideX = names.every((id) => { const r = rect('#' + id); return r.left >= -0.5 && r.right <= root.clientWidth + 0.5 })
        return {
          tabbarH: rect('#tabbar').height, tabbarW: rect('#tabbar').width, btnH: split.height, btnW: split.width,
          iconW: svg.width, iconH: svg.height, isSvg: svgEl.namespaceURI === 'http://www.w3.org/2000/svg' && !!svgEl.getAttribute('viewBox'),
          dx: Math.abs((svg.left + svg.width / 2) - (split.left + split.width / 2)), dy: Math.abs((svg.top + svg.height / 2) - (split.top + split.height / 2)),
          tabIconW: tabSvg?.getBoundingClientRect().width ?? 0, hostIconW: hostSvg?.getBoundingClientRect().width ?? 0,
          hdrBtnH: rect('#add-folder')?.height ?? 0, hdrIconW: document.querySelector('#add-folder svg')?.getBoundingClientRect().width ?? 0,
          labelsShown: labels.every((l) => getComputedStyle(l).display !== 'none'), labelsHidden: labels.every((l) => getComputedStyle(l).display === 'none'),
          labelText: labels.map((l) => l.textContent).join(','), labelFont: getComputedStyle(labels[0]).fontSize,
          docW: root.scrollWidth, winW: root.clientWidth, insideX, sidebarOverflow: side.scrollWidth > side.clientWidth + 1, headerOverflow: hdr.scrollWidth > hdr.clientWidth + 1,
          menuVar: getComputedStyle(root).getPropertyValue('--menu-font').trim(), iconVar: getComputedStyle(root).getPropertyValue('--icon').trim(),
          bodyLabels: document.body.classList.contains('tb-labels')
        }
      })()`,
      true
    )
  // Opens the right-click menu of the active terminal, reads the first enabled item and a hint, and closes it with a click elsewhere.
  const czMenu = async (w = wc) => {
    await w.executeJavaScript(`document.querySelector('.term.active .term-wrap').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 80 }))`, true)
    await sleep(150)
    const r = await w.executeJavaScript(
      `(() => {
        const menu = document.querySelector('.menu')
        if (!menu) return null
        const b = [...menu.querySelectorAll('button')].find((x) => !x.disabled)
        const hint = [...menu.querySelectorAll('.hint')].find((h) => h.textContent)
        const m = menu.getBoundingClientRect()
        return { item: getComputedStyle(b).fontSize, label: getComputedStyle(b.querySelector('.label')).fontSize, hint: hint ? getComputedStyle(hint).fontSize : null, itemH: b.getBoundingClientRect().height, fits: m.top >= 0 && m.bottom <= window.innerHeight + 0.5 && m.right <= window.innerWidth + 0.5, items: menu.querySelectorAll('button').length }
      })()`,
      true
    )
    return r
  }
  const czMenuClose = async (w = wc) => {
    await w.executeJavaScript(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`, true)
    await sleep(80)
  }
  const czStored = () => js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings')); return { size: s.toolbarSize, labels: s.toolbarLabels, icon: s.iconSize, font: s.menuFont } })()`)
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const MEDIUM = { toolbarSize: 'medium', toolbarLabels: false, iconSize: 16, menuFont: 13 }
  try {
    // 1. The default look is the old one: Medium, 16 px icons, 13 px menus, no names.
    await czApply({})
    const base = await czMeasure()
    const baseForm = await czForm()
    cz.baseline = base.iconW === 16 && base.isSvg && base.labelsHidden && !base.bodyLabels && baseForm.size === 'medium' && baseForm.icon === '16' && baseForm.font === '13' && baseForm.labels === false && base.menuVar === '13px'
    cz.baselineInfo = { tabbarH: base.tabbarH, btnH: base.btnH, iconW: base.iconW }
    const baseMenu = await czMenu()
    await czMenuClose()
    cz.baseMenu = baseMenu?.item === '13px' && baseMenu.label === '13px'

    // 2. Toolbar size: taller from Small to Large (the bar, its buttons, the host-list header buttons); the icons keep their size.
    await czApply({ toolbarSize: 'small' })
    const small = await czMeasure()
    await czApply({ toolbarSize: 'large' })
    const large = await czMeasure()
    await czApply({ toolbarSize: 'medium' })
    const med = await czMeasure()
    cz.sizes = { small: [small.tabbarH, small.btnH, small.hdrBtnH], medium: [med.tabbarH, med.btnH, med.hdrBtnH], large: [large.tabbarH, large.btnH, large.hdrBtnH] }
    cz.barGrows = small.tabbarH < med.tabbarH && med.tabbarH < large.tabbarH
    cz.buttonsGrow = small.btnH < med.btnH && med.btnH < large.btnH && small.hdrBtnH < med.hdrBtnH && med.hdrBtnH < large.hdrBtnH
    cz.sizeKeepsIcons = small.iconW === 16 && large.iconW === 16 && med.tabbarH === base.tabbarH && med.btnH === base.btnH

    // 3. Icon size: the toolbar, tab and host-list icons are exactly the chosen size (vector, so crisp), centred in their buttons, the header buttons too.
    cz.icons = {}
    for (const n of [14, 16, 20, 24, 32]) {
      await czApply({ iconSize: n })
      const m = await czMeasure()
      cz.icons[n] = [m.iconW, m.iconH, m.tabIconW, m.hostIconW, m.hdrIconW, Math.round(m.dx * 10) / 10, Math.round(m.dy * 10) / 10]
      cz.icons[`ok${n}`] = m.iconW === n && m.iconH === n && m.tabIconW === n && m.hostIconW === n && m.hdrIconW === n && m.isSvg && m.dx <= 1 && m.dy <= 1 && m.btnH >= n && m.iconVar === `${n}px`
    }
    cz.iconsOk = [14, 16, 20, 24, 32].every((n) => cz.icons[`ok${n}`])
    await czApply({ iconSize: 16 })

    // 4. Names under the buttons: on shows nine of them (the tooltips' words, short), off hides them again; the bar gets taller when they show.
    await czApply({ toolbarLabels: true })
    const withNames = await czMeasure()
    await czApply({ toolbarLabels: false })
    const noNames = await czMeasure()
    cz.labelsOn = withNames.labelsShown && withNames.bodyLabels && withNames.labelText === 'Split,Timers,Snippets,Multi,Files,Smaller,Bigger,Full screen,Settings' && withNames.btnH > noNames.btnH
    cz.labelsOff = noNames.labelsHidden && !noNames.bodyLabels && noNames.btnH === base.btnH
    cz.labelFont = withNames.labelFont

    // 5. Menu font size: the items and their shortcut hints follow, the range is kept (12 and 99 are not typed here: the box clamps 5 to 11 and 99 to 20).
    cz.menu = {}
    for (const n of [18, 11, 20]) {
      await czApply({ menuFont: n })
      const r = await czMenu()
      await czMenuClose()
      cz.menu[n] = r
    }
    cz.menuFollows = cz.menu[18]?.item === '18px' && cz.menu[18].label === '18px' && cz.menu[18].hint === '16px' && cz.menu[11]?.item === '11px' && cz.menu[11].hint === '10px' && cz.menu[20]?.item === '20px' && cz.menu[18].itemH > baseMenu.itemH
    cz.menuFits = [18, 11, 20].every((n) => cz.menu[n]?.fits)
    await czApply({ menuFont: 5 })
    const lo = await czMenu()
    await czMenuClose()
    await czApply({ menuFont: 99 })
    const hi = await czMenu()
    await czMenuClose()
    cz.menuClamped = lo?.item === '11px' && hi?.item === '20px'

    // 6. Only a preview until Done: the saved settings keep the old values; Cancel puts the page back and saves nothing.
    await czApply({ toolbarSize: 'large', toolbarLabels: true, iconSize: 24, menuFont: 18 })
    const preview = await czMeasure()
    cz.previewShown = preview.iconW === 24 && preview.labelsShown && preview.tabbarH > base.tabbarH && preview.menuVar === '18px'
    cz.previewNotSaved = same(await czStored(), { size: 'medium', labels: false, icon: 16, font: 13 })
    await czClose('cancel')
    const cancelled = await czMeasure()
    cz.cancelRestores = cancelled.iconW === 16 && cancelled.labelsHidden && cancelled.tabbarH === base.tabbarH && cancelled.menuVar === '13px' && same(await czStored(), { size: 'medium', labels: false, icon: 16, font: 13 })
    await czApply({})
    cz.cancelForm = same(await czForm(), baseForm)
    await czClose('cancel')

    // 7. Done saves: the stored values change, and the layout stays.
    await czApply({ toolbarSize: 'large', toolbarLabels: true, iconSize: 24, menuFont: 18 })
    await czClose('done')
    cz.doneSaves = same(await czStored(), { size: 'large', labels: true, icon: 24, font: 18 })
    const kept = await czMeasure()
    cz.doneKeeps = kept.iconW === 24 && kept.labelsShown && kept.tabbarH > base.tabbarH
    await lookShot('chrome-large-labels-24')
    const bigMenu = await czMenu()
    cz.bigMenu = bigMenu?.item === '18px' && bigMenu.fits
    await lookShot('chrome-menu-18')
    await czMenuClose()
    await czApply({})
    await js(`document.querySelector('#settings-form').elements.namedItem('toolbarSize').scrollIntoView({ block: 'center' })`)
    await sleep(200)
    await lookShot('chrome-settings-appearance')
    await czClose('done')

    // 8. The biggest of everything still fits: Large, names, 32 px icons at 1024 px wide, and at the smallest window (720 wide, the toolbar drops to its own row).
    await czApply({ iconSize: 32 })
    win.setContentSize(1024, 720)
    await sleep(500)
    const wide = await czMeasure()
    cz.fits1024 = wide.iconW === 32 && wide.winW === 1024 && wide.docW <= wide.winW && wide.insideX && !wide.sidebarOverflow && !wide.headerOverflow
    win.setContentSize(720, 500)
    await sleep(500)
    const narrow = await czMeasure()
    cz.fits720 = narrow.winW === 720 && narrow.docW <= narrow.winW && narrow.insideX && !narrow.sidebarOverflow && !narrow.headerOverflow
    cz.fitInfo = { wide: [wide.winW, wide.docW, wide.tabbarH, wide.insideX], narrow: [narrow.winW, narrow.docW, narrow.tabbarH, narrow.insideX, narrow.headerOverflow] }
    await lookShot('chrome-large-32-narrow')
    win.setContentSize(...czWinSize0)
    await sleep(500)
    // 32 px icons in a menu at the smallest window: the big menu scrolls inside the window.
    await czClose('cancel')

    // 9. Reset to defaults brings these four back too (and Cancel then undoes the reset).
    await czApply({})
    await js(`document.querySelector('#settings-reset').click()`)
    await sleep(150)
    const reset = await czMeasure()
    cz.resetForm = same(await czForm(), baseForm)
    cz.resetApplies = reset.iconW === 16 && reset.labelsHidden && reset.tabbarH === base.tabbarH && reset.menuVar === '13px'
    await czClose('cancel')
    cz.cancelAfterReset = same(await czStored(), { size: 'large', labels: true, icon: 24, font: 18 }) && (await czMeasure()).iconW === 24

    // 10. Small and bare, for a look at the other end; then back to the defaults for the sections that follow.
    await czApply({ toolbarSize: 'small', toolbarLabels: false, iconSize: 14, menuFont: 11 })
    await czClose('done')
    await lookShot('chrome-small-bare')
    const smallBare = await czMeasure()
    cz.smallBare = smallBare.iconW === 14 && smallBare.tabbarH < base.tabbarH && smallBare.labelsHidden
    await czApply(MEDIUM)
    await czClose('done')
    const back = await czMeasure()
    cz.backToDefault = same(await czStored(), { size: 'medium', labels: false, icon: 16, font: 13 }) && back.tabbarH === base.tabbarH && back.btnH === base.btnH && back.iconW === 16 && back.labelsHidden

    // 11. A detached window follows after Done (checked by the detach section, which has the window; see chromeProbe).
    chromeProbe = async (dwc) => {
      const d = (cz.detached = {})
      const m0 = await czMeasure(dwc)
      await czApply({ toolbarSize: 'large', toolbarLabels: true, iconSize: 24, menuFont: 18 })
      const beforeDone = await czMeasure(dwc)
      d.waitsForDone = beforeDone.iconW === 16 && beforeDone.labelsHidden
      await czClose('done')
      await waitFor(async () => (await czMeasure(dwc)).iconW === 24, 5000, 'detached window follows the icon size')
      const m1 = await czMeasure(dwc)
      const menu = await czMenu(dwc)
      await czMenuClose(dwc)
      d.follows = m1.labelsShown && m1.tabbarH > m0.tabbarH && m1.tabIconW === 24 && menu?.item === '18px'
      await czApply(MEDIUM)
      await czClose('done')
      await waitFor(async () => (await czMeasure(dwc)).iconW === 16, 5000, 'detached window follows back')
      const m2 = await czMeasure(dwc)
      d.back = m2.labelsHidden && m2.tabbarH === m0.tabbarH
      d.ok = !!(d.waitsForDone && d.follows && d.back)
    }

    cz.ok = !!(cz.baseline && cz.baseMenu && cz.barGrows && cz.buttonsGrow && cz.sizeKeepsIcons && cz.iconsOk && cz.labelsOn && cz.labelsOff && cz.menuFollows && cz.menuFits && cz.menuClamped &&
      cz.previewShown && cz.previewNotSaved && cz.cancelRestores && cz.cancelForm && cz.doneSaves && cz.doneKeeps && cz.bigMenu && cz.fits1024 && cz.fits720 && cz.resetForm && cz.resetApplies &&
      cz.cancelAfterReset && cz.smallBare && cz.backToDefault)
  } catch (err) {
    cz.error = err.message
    cz.ok = false
    for (const id of ['settings-dialog']) await js(`document.getElementById(${JSON.stringify(id)}).close()`).catch(() => {})
    if (czSaved0) await js(`(() => { localStorage.setItem('termbridge.settings', ${JSON.stringify(czSaved0)}); window.dispatchEvent(new StorageEvent('storage', { key: 'termbridge.settings' })) })()`).catch(() => {})
  }
  win.setContentSize(...czWinSize0)
  await sleep(300)

  await js(`document.querySelector('#fullscreen').click()`)
  await waitFor(() => js(`document.body.classList.contains('fullscreen')`), 5000, 'full screen').then(() => (ui.fullScreen = true), () => (ui.fullScreen = false))
  ui.fullScreenHidesHosts = (await sidebarWidth()) === 0
  await js(`document.querySelector('#fullscreen').click()`)
  await waitFor(() => js(`!document.body.classList.contains('fullscreen')`), 5000, 'leave full screen').catch(() => (ui.fullScreen = false))

  // ---- The full-screen shortcut is recorded in Settings by pressing it.
  const fk = (ui.fullScreenKey = {})
  const isFull = () => js(`document.body.classList.contains('fullscreen')`)
  const press = async (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    await sleep(300)
  }
  const savedKey = () => js(`JSON.parse(localStorage.getItem('termbridge.settings')).fullScreenKey`)
  await focusTerm()
  await press('F11')
  await waitFor(isFull, 5000, 'F11 full screen').then(() => (fk.f11Default = true), () => (fk.f11Default = false))
  await press('F11')
  await waitFor(async () => !(await isFull()), 5000, 'F11 leaves full screen').catch(() => (fk.f11Default = false))

  await js(`document.querySelector('#open-settings').click()`)
  await sleep(200)
  await js(`document.querySelector('#fs-key').focus()`)
  await press('C', ['control', 'shift']) // taken by Copy: refused, nothing saved
  fk.takenRefused = (await savedKey()) === 'F11' && (await js(`document.querySelector('#fs-key-note').classList.contains('error')`))
  await press('D', ['control', 'shift']) // taken by "move tab to another window": refused too
  fk.detachKeyRefused = (await savedKey()) === 'F11' && (await js(`document.querySelector('#fs-key-note').classList.contains('error')`)) && /already a TermBridge shortcut/.test(await js(`document.querySelector('#fs-key-note').textContent`))
  await press('C', ['control', 'shift'])
  await press('A') // a plain letter would steal typing: refused
  fk.plainRefused = (await savedKey()) === 'F11'
  await press('Return', ['control', 'shift'])
  fk.saved = await savedKey()
  fk.shown = await js(`document.querySelector('#fs-key').value`)
  fk.dialogStillOpen = await js(`document.querySelector('#settings-dialog').open`)
  await js(`document.querySelector('#settings-form').requestSubmit()`)
  await sleep(200)
  fk.title = await js(`document.querySelector('#fullscreen').title`)

  await focusTerm()
  let from = received.length
  await press('F11')
  fk.f11NowRemote = received.subarray(from).toString('latin1') === '\x1b[23~' && !(await isFull())
  await press('Return', ['control', 'shift'])
  await waitFor(isFull, 5000, 'new shortcut full screen').then(() => (fk.newKeyWorks = true), () => (fk.newKeyWorks = false))
  await press('Return', ['control', 'shift'])
  await waitFor(async () => !(await isFull()), 5000, 'new shortcut leaves full screen').catch(() => (fk.newKeyWorks = false))

  // "None" frees the key for the remote host; F11 brings the default back.
  await js(`document.querySelector('#fs-key-none').click()`)
  fk.noneSaved = (await savedKey()) === ''
  await focusTerm()
  from = received.length
  await press('Return', ['control', 'shift'])
  fk.noneNotFull = !(await isFull()) && received.length > from
  await js(`document.querySelector('#fs-key-default').click()`)
  fk.backToF11 = (await savedKey()) === 'F11'

  fk.ok = !!(fk.f11Default && fk.takenRefused && fk.detachKeyRefused && fk.plainRefused && fk.saved === 'Ctrl+Shift+Enter' && fk.shown === 'Ctrl+Shift+Enter' &&
    fk.dialogStillOpen && fk.title === 'Full screen (Ctrl+Shift+Enter)' && fk.f11NowRemote && fk.newKeyWorks && fk.noneSaved && fk.noneNotFull && fk.backToF11)

  // ---- Split view: four sessions in a grid, replacing cells, closing, back to single
  const sp = (ui.split = { ok: false })
  const panes = () =>
    js(`[...document.querySelectorAll('.term')].map((p, i) => {
      const r = p.getBoundingClientRect(), s = p.querySelector('.xterm-screen')?.getBoundingClientRect(), ww = p.querySelector('.term-wrap').getBoundingClientRect().width
      return { i, visible: getComputedStyle(p).visibility !== 'hidden' && r.width > 0 && r.height > 0, active: p.classList.contains('active'),
        order: Number(p.style.order), l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), sw: Math.round(s?.width ?? 0), ww: Math.round(ww) }
    })`)
  const visiblePanes = async () => (await panes()).filter((p) => p.visible).sort((a, b) => a.order - b.order)
  const chooseSplit = async (label) => {
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === ${JSON.stringify(label)}).click()`)
    await sleep(500)
  }
  const activeIndex = () => js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const connectedDots = () => js(`document.querySelectorAll('.tab .dot.connected').length`)
  const tabCount = () => js(`document.querySelectorAll('.tab').length`)
  const distinct = (xs) => new Set(xs).size
  const overlap = (a, b) => a.l < b.l + b.w && b.l < a.l + a.w && a.t < b.t + b.h && b.t < a.t + a.h

  for (let n = await tabCount(); n < 4; n++) {
    await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'smoke box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await sleep(300)
  }
  await waitFor(async () => (await connectedDots()) === 4, 30000, '4 connected tabs')
  sp.tabs = await tabCount()

  await chooseSplit('4 (2 x 2 grid)')
  let vis = await visiblePanes()
  sp.grid4 = vis.map(({ l, t, w, h, sw, ww }) => ({ l, t, w, h, sw, ww }))
  sp.grid4Ok =
    vis.length === 4 && vis.every((p) => p.w > 50 && p.h > 50) && distinct(vis.map((p) => p.l)) === 2 && distinct(vis.map((p) => p.t)) === 2 &&
    vis.every((a, i) => vis.every((b, j) => i === j || !overlap(a, b)))
  sp.fitted = vis.every((p) => p.sw > 0 && p.sw <= p.ww && p.sw > p.ww * 0.6)
  sp.ringOnFocused = await js(`getComputedStyle(document.querySelector('.term.active'), '::after').boxShadow !== 'none'`)
  if (process.env.SMOKE_SCREENSHOT) fs.writeFileSync(process.env.SMOKE_SCREENSHOT.replace(/\.png$/, '-grid4.png'), (await wc.capturePage()).toPNG())

  // Clicking into the 3rd cell focuses its tab, and typing goes to the server.
  const third = vis[2]
  const cx = Math.round(third.l + third.w / 2), cy = Math.round(third.t + third.h / 2)
  wc.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 })
  await sleep(300)
  const thirdIdx = third.i
  const beforeType = received.length
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'q' })
  wc.sendInputEvent({ type: 'char', keyCode: 'q' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'q' })
  await sleep(400)
  sp.clickFocusedThird = (await activeIndex()) === thirdIdx
  sp.typedAfterClick = received.length > beforeType
  sp.focusedInThird = await js(`document.activeElement === document.querySelectorAll('.term')[${thirdIdx}].querySelector('.xterm-helper-textarea')`)

  // Ctrl+Shift+Right moves focus to the next cell in order.
  await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Right', modifiers: ['control', 'shift'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Right', modifiers: ['control', 'shift'] })
  await sleep(300)
  sp.arrowMovesFocus = (await activeIndex()) === vis[3].i

  await chooseSplit('2 columns')
  vis = await visiblePanes()
  sp.cols2 = vis.map(({ l, t, w, h }) => ({ l, t, w, h }))
  sp.cols2Ok = vis.length === 2 && vis[0].t === vis[1].t && vis[0].l < vis[1].l && !overlap(vis[0], vis[1]) && vis.every((p) => p.sw > 0 && p.sw <= p.w)
  // A tab that is not shown takes over the focused cell.
  const hiddenIdx = (await panes()).find((p) => !p.visible).i
  await js(`document.querySelectorAll('.tab')[${hiddenIdx}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  await sleep(400)
  vis = await visiblePanes()
  sp.replaced = vis.length === 2 && (await activeIndex()) === hiddenIdx && vis.some((p) => p.i === hiddenIdx && p.active)

  // Closing a shown tab pulls a hidden one into the freed cell.
  const tabsBefore = await tabCount()
  await js(`document.querySelector('.tab.active button').click()`)
  await sleep(400)
  vis = await visiblePanes()
  sp.closeKeepsTwo = (await tabCount()) === tabsBefore - 1 && vis.length === 2 && vis.some((p) => p.active)

  await chooseSplit('Single pane')
  vis = await visiblePanes()
  const area = await js(`(() => { const r = document.querySelector('#terms').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })()`)
  sp.single = vis.map(({ w, h }) => ({ w, h }))
  sp.singleOk = vis.length === 1 && vis[0].active && Math.abs(vis[0].w - area.w) <= 1 && Math.abs(vis[0].h - area.h) <= 1
  sp.ok = !!(sp.grid4Ok && sp.fitted && sp.ringOnFocused && sp.clickFocusedThird && sp.typedAfterClick && sp.focusedInThird && sp.arrowMovesFocus && sp.cols2Ok && sp.replaced && sp.closeKeepsTwo && sp.singleOk)

  // ---- No extra click after switching (0.18.0): after a tab click, a click on a pane, Ctrl+Tab, closing or opening a tab, closing a
  // dialog or a menu, the keyboard goes straight to the terminal. Everything is done with REAL input events (sendInputEvent), because a
  // synthetic mousedown does not run the browser's own focus change, which is what used to take the focus away again.
  const fsw = (ui.focusSwitch = { ok: false, failed: [] })
  const fsKeepSession = sessionId
  const fsKeepShell = shellStream
  const fsIn = (w, code) => w.executeJavaScript(code, true)
  const fsType = async (w, text) => {
    for (const ch of text) {
      w.sendInputEvent({ type: 'keyDown', keyCode: ch })
      w.sendInputEvent({ type: 'char', keyCode: ch })
      w.sendInputEvent({ type: 'keyUp', keyCode: ch })
      await sleep(15)
    }
  }
  const fsRows = (w) => fsIn(w, `(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
  const fsFocus = (w) => fsIn(w, `(() => { const a = document.activeElement; return (a?.tagName ?? '') + '.' + (a?.className ?? '') + ' in:' + (a?.closest?.('.term.active') ? 'active-pane' : a?.closest?.('dialog') ? 'dialog' : 'elsewhere') })()`)
  let fsN = 0
  // Types a new word without clicking the terminal first; true when the focused pane shows what the server echoed.
  const fsTypes = async (w, label) => {
    const word = 'zq' + String.fromCharCode(97 + (fsN++ % 26)) + 'k' + String.fromCharCode(97 + Math.floor(fsN / 26)) + 'x'
    const before = await fsFocus(w)
    await fsType(w, word)
    const ok = await waitFor(async () => (await fsRows(w)).includes(word), 2500, 'echo of ' + label).then(() => true, () => false)
    if (!ok) fsw.failed.push(`${label} (focus was ${before})`)
    return ok
  }
  const fsClick = async (w, x, y, count = 1) => {
    w.sendInputEvent({ type: 'mouseMove', x, y })
    for (let c = 1; c <= count; c++) {
      w.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: c })
      w.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: c })
    }
    await sleep(300)
  }
  const fsBox = (w, expr) => fsIn(w, `(() => { const el = (${expr}); el.scrollIntoView?.({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } })()`)
  const fsClickOn = async (w, expr, count = 1) => {
    const b = await fsBox(w, expr)
    await fsClick(w, b.x, b.y, count)
    return b
  }
  const fsTabLabel = (i) => `document.querySelectorAll('.tab')[${i}].querySelector(':scope > span:not([class])')`
  const fsMenuItem = (label) => `[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === ${JSON.stringify(label)})`
  const fsKey = (w, keyCode, modifiers = []) => {
    w.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    w.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const fsOpen = async () => {
    const n = await qTabs()
    await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await qTabs()) === n + 1, 5000, 'focus test tab')
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 20000, 'focus test tab connected')
  }
  try {
    win.focus()
    wc.focus()
    while ((await qTabs()) < 3) await fsOpen()
    await waitFor(async () => (await connectedDots()) === (await qTabs()), 20000, 'all tabs connected')
    await js(`document.querySelector('#host-filter').value = ''`)

    // 1. Tabs, one pane: click another tab, then the same tab again; nothing is clicked in the terminal.
    const nTabs = await qTabs()
    let cur = await activeIndex()
    await fsClickOn(wc, fsTabLabel((cur + 1) % nTabs))
    fsw.tabClick = await fsTypes(wc, 'tab click')
    cur = await activeIndex()
    await fsClickOn(wc, fsTabLabel((cur + 1) % nTabs))
    fsw.tabClick2 = await fsTypes(wc, 'tab click again')
    await fsClickOn(wc, fsTabLabel(await activeIndex()))
    fsw.tabClickSame = await fsTypes(wc, 'click on the active tab')
    // 2. Ctrl+Tab and Ctrl+Shift+Tab.
    fsKey(wc, 'Tab', ['control'])
    await sleep(300)
    fsw.cycle = await fsTypes(wc, 'Ctrl+Tab')
    fsKey(wc, 'Tab', ['control', 'shift'])
    await sleep(300)
    fsw.cycleBack = await fsTypes(wc, 'Ctrl+Shift+Tab')

    // 3. Split view: a click on the other pane's edge (not on the text), on its text, a tab into the focused pane, Ctrl+Shift+Right.
    await chooseSplit('2 columns')
    let vis = await visiblePanes()
    let other = vis.find((p) => !p.active)
    await fsClick(wc, other.l + 2, other.t + 2)
    fsw.paneEdge = await fsTypes(wc, 'click on the edge of a pane')
    vis = await visiblePanes()
    other = vis.find((p) => !p.active)
    await fsClick(wc, other.l + Math.round(other.w / 2), other.t + Math.round(other.h / 2))
    fsw.paneText = await fsTypes(wc, 'click in a pane')
    const hiddenIdx = (await panes()).find((p) => !p.visible)?.i
    if (hiddenIdx !== undefined) {
      await fsClickOn(wc, fsTabLabel(hiddenIdx))
      fsw.splitTab = await fsTypes(wc, 'tab click in split view')
    } else fsw.splitTab = true
    fsKey(wc, 'Right', ['control', 'shift'])
    await sleep(300)
    fsw.paneArrow = await fsTypes(wc, 'Ctrl+Shift+Right')
    await chooseSplit('Single pane')
    fsw.afterMenu = await fsTypes(wc, 'after choosing from the Split menu')

    // 4. The Split menu with the mouse; Esc closes a menu too.
    await fsClickOn(wc, `document.querySelector('#split')`)
    await fsClickOn(wc, fsMenuItem('Single pane'))
    fsw.menuClick = await fsTypes(wc, 'menu item clicked')
    await fsClickOn(wc, `document.querySelector('#split')`)
    fsKey(wc, 'Escape')
    await sleep(300)
    fsw.menuEsc = await fsTypes(wc, 'menu closed with Esc')

    // 5. A toolbar button: text size.
    await fsClickOn(wc, `document.querySelector('#font-larger')`)
    fsw.fontButton = await fsTypes(wc, 'bigger text button')
    await fsClickOn(wc, `document.querySelector('#font-smaller')`)
    fsw.fontButton2 = (await fsTypes(wc, 'smaller text button')) && fsw.fontButton

    // 6. Settings: closed with Esc and with Cancel.
    await fsClickOn(wc, `document.querySelector('#open-settings')`)
    await waitFor(() => js(`document.querySelector('#settings-dialog').open`), 3000, 'settings open')
    fsKey(wc, 'Escape')
    await waitFor(async () => !(await js(`document.querySelector('#settings-dialog').open`)), 3000, 'settings closed')
    await sleep(300)
    fsw.settingsEsc = await fsTypes(wc, 'Settings closed with Esc')
    await fsClickOn(wc, `document.querySelector('#open-settings')`)
    await waitFor(() => js(`document.querySelector('#settings-dialog').open`), 3000, 'settings open again')
    await fsClickOn(wc, `document.querySelector('#settings-cancel')`)
    await sleep(300)
    fsw.settingsCancel = await fsTypes(wc, 'Settings cancelled')

    // 7. The file panel: opening it, a button in it, a click on a row; its path box keeps what is typed there.
    if (fs.existsSync(SFTP_SERVER)) {
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await waitFor(() => js(`[...document.querySelectorAll('.term.active .files-list li')].length > 0`), 15000, 'files listing')
      fsw.filesOpen = await fsTypes(wc, 'file panel opened')
      await fsClickOn(wc, `document.querySelector('.term.active .files-bar button[title="Refresh"]')`)
      fsw.filesButton = await fsTypes(wc, 'file panel button')
      await fsClickOn(wc, `document.querySelector('.term.active .files-list li')`)
      fsw.filesRow = await fsTypes(wc, 'file panel row')
      await fsClickOn(wc, `document.querySelector('.term.active .files-bar input')`)
      const pathBefore = await js(`document.querySelector('.term.active .files-bar input').value`)
      fsKey(wc, 'End')
      await fsType(wc, 'pathzz')
      await sleep(300)
      fsw.pathKeepsFocus = (await js(`document.querySelector('.term.active .files-bar input').value`)) === pathBefore + 'pathzz' && !(await fsRows(wc)).includes('pathzz')
      await js(`document.querySelector('.term.active .files-bar input').value = ${JSON.stringify(pathBefore)}`)
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await sleep(300)
      fsw.filesClosed = await fsTypes(wc, 'file panel closed')
    } else {
      fsw.filesOpen = fsw.filesButton = fsw.filesRow = fsw.pathKeepsFocus = fsw.filesClosed = true
    }

    // 8. The host filter keeps its typing; a click back in the terminal area... the filter is left by clicking a tab.
    await fsClickOn(wc, `document.querySelector('#host-filter')`)
    await fsType(wc, 'filterzz')
    await sleep(300)
    fsw.filterKeepsFocus = (await js(`document.querySelector('#host-filter').value`)) === 'filterzz' && !(await fsRows(wc)).includes('filterzz')
    await js(`(() => { const i = document.querySelector('#host-filter'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)

    // 9. Closing a tab with its x, then opening one with a double-click on a host.
    await fsClickOn(wc, `document.querySelector('.tab.active > button')`)
    await waitFor(async () => (await qTabs()) === nTabs - 1, 5000, 'tab closed')
    await sleep(300)
    fsw.closeTab = await fsTypes(wc, 'tab closed with its x')
    const hb = await fsBox(wc, rowOf('smoke box'))
    await fsClick(wc, hb.x, hb.y, 2)
    await waitFor(async () => (await qTabs()) === nTabs, 5000, 'tab opened by double-click')
    await waitFor(() => js(`!!document.querySelector('.tab.active .dot.connected')`), 20000, 'reopened tab connected')
    fsw.reopen = await fsTypes(wc, 'tab opened with a double-click')

    // 10. A detached window does the same (run from the detach section).
    focusProbe = async (dw) => {
      const w = dw.webContents
      const res = { ok: false }
      dw.focus()
      w.focus()
      await sleep(300)
      await fsClickOn(w, fsTabLabel(0))
      res.tabClick = await fsTypes(w, 'detached: tab click')
      const edge = await fsBox(w, `document.querySelector('.term.active')`)
      await fsClick(w, edge.l + 2, edge.t + 2)
      res.paneEdge = await fsTypes(w, 'detached: click on the edge of the pane')
      await fsClickOn(w, `document.querySelector('#open-settings')`)
      await waitFor(() => fsIn(w, `document.querySelector('#settings-dialog').open`), 3000, 'detached settings open')
      fsKey(w, 'Escape')
      await waitFor(async () => !(await fsIn(w, `document.querySelector('#settings-dialog').open`)), 3000, 'detached settings closed')
      await sleep(300)
      res.settingsEsc = await fsTypes(w, 'detached: Settings closed')
      res.ok = res.tabClick && res.paneEdge && res.settingsEsc
      ui.focusSwitch.detached = res
    }
    fsw.ok = !!(fsw.tabClick && fsw.tabClick2 && fsw.tabClickSame && fsw.cycle && fsw.cycleBack && fsw.paneEdge && fsw.paneText && fsw.splitTab && fsw.paneArrow && fsw.afterMenu && fsw.menuClick && fsw.menuEsc &&
      fsw.fontButton && fsw.fontButton2 && fsw.settingsEsc && fsw.settingsCancel && fsw.filesOpen && fsw.filesButton && fsw.filesRow && fsw.pathKeepsFocus && fsw.filesClosed && fsw.filterKeepsFocus && fsw.closeTab && fsw.reopen)
  } catch (err) {
    fsw.error = err.message
  }
  sessionId = fsKeepSession
  shellStream = fsKeepShell

  // ---- Resizable panes (0.18.0): the host list, the file panel and the lines between panes are dragged with the mouse (real input events).
  // Widths change and stay inside their limits, the terminals follow, a double-click gives the default back, the sizes are saved, and the
  // split sizes reach the session record. (That they come back after a restart is checked in restore-phase.cjs, and after a reload at the end of this file.)
  const rz = (ui.resize = { ok: false })
  const rzShots = process.env.TERMBRIDGE_TEST_SHOTS
  const rzShot = async (name) => {
    if (!rzShots) return
    wc.invalidate()
    await sleep(600)
    fs.mkdirSync(rzShots, { recursive: true })
    fs.writeFileSync(path.join(rzShots, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const rzSaved = (k) => js(`JSON.parse(localStorage.getItem('termbridge.settings') ?? '{}')[${JSON.stringify(k)}]`)
  const rzWidth = (sel) => js(`Math.round(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().width)`)
  const near = (a, b, tol = 3) => Math.abs(a - b) <= tol
  // A drag with the real mouse: press, move in steps with the button down, let go.
  const rzDrag = async (w, from, to, steps = 8) => {
    w.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y })
    await sleep(60)
    w.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= steps; i++) {
      w.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + ((to.x - from.x) * i) / steps), y: Math.round(from.y + ((to.y - from.y) * i) / steps), button: 'left', modifiers: ['leftButtonDown'] })
      await sleep(30)
    }
    w.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 })
    await sleep(400)
  }
  const rzCenter = (sel) => fsBox(wc, `document.querySelector(${JSON.stringify(sel)})`)
  const rzDouble = async (sel) => {
    const c = await rzCenter(sel)
    await fsClick(wc, c.x, c.y, 2)
  }
  const rzColsNow = () => winInfos.at(-1)?.cols
  // The panes in split view as { l, t, w, h, sw } (sw: the width of the terminal inside), in pane order.
  const rzPanes = async () => (await visiblePanes()).map(({ l, t, w, h, sw }) => ({ l, t, w, h, sw }))
  const rzTerms = () => fsBox(wc, `document.querySelector('#terms')`)
  const rzLines = () => js(`[...document.querySelectorAll('#terms > .splitter:not([hidden])')].map(e => e.className.includes('splitter-y') ? 'row' : 'col')`)
  try {
    win.focus()
    wc.focus()
    await chooseSplit('Single pane')
    const innerW = await js(`window.innerWidth`)
    const appW = await js(`document.querySelector('#app').clientWidth`)

    // 1. The host list: wider, then the limits (half the window, 160 px), then the default again.
    rz.hostsStart = await rzWidth('#sidebar')
    const cols0 = rzColsNow()
    let c = await rzCenter('#hosts-edge > .splitter')
    await rzDrag(wc, c, { x: c.x + 160, y: c.y })
    rz.hostsWide = await rzWidth('#sidebar')
    rz.hostsWidens = near(rz.hostsWide, rz.hostsStart + 160, 4)
    await waitFor(() => rzColsNow() < cols0, 5000, 'terminal narrower after the host list grew').then(() => (rz.hostsTermFits = true), () => (rz.hostsTermFits = false))
    rz.hostsSaved = (await rzSaved('hostsWidth')) === rz.hostsWide
    c = await rzCenter('#hosts-edge > .splitter')
    await rzDrag(wc, c, { x: innerW - 2, y: c.y })
    rz.hostsMax = await rzWidth('#sidebar')
    rz.hostsMaxOk = near(rz.hostsMax, Math.round(appW / 2), 2)
    rz.hostsMaxSaved = near(await rzSaved('hostsWidth'), Math.round(innerW / 2), 2)
    c = await rzCenter('#hosts-edge > .splitter')
    await rzDrag(wc, c, { x: 3, y: c.y })
    rz.hostsMin = await rzWidth('#sidebar')
    rz.hostsMinOk = rz.hostsMin === 160 && (await rzSaved('hostsWidth')) === 160
    await rzDouble('#hosts-edge > .splitter')
    rz.hostsReset = await rzWidth('#sidebar')
    rz.hostsResetOk = rz.hostsReset === 240 && (await rzSaved('hostsWidth')) === 240
    // A drag does not take the keyboard away from the terminal.
    rz.keysAfterDrag = await fsTypes(wc, 'typing after a drag')

    // 2. The file panel: one width for every tab, at least 180 px, at most 60 % of the pane.
    if (fs.existsSync(SFTP_SERVER)) {
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await waitFor(() => js(`document.querySelectorAll('.term.active .files-list li').length > 0`), 15000, 'files listing for the resize test')
      const aIdx = await activeIndex()
      const bIdx = aIdx === 0 ? 1 : 0
      rz.filesStart = await rzWidth('.term.active .files')
      const cols1 = rzColsNow()
      const paneL = (await fsBox(wc, `document.querySelector('.term.active')`)).l
      c = await rzCenter('.term.active .files > .splitter')
      await rzDrag(wc, c, { x: c.x + 100, y: c.y })
      rz.filesWide = await rzWidth('.term.active .files')
      rz.filesWidens = near(rz.filesWide, c.x + 100 - paneL, 4) && rz.filesWide > rz.filesStart + 90
      await waitFor(() => rzColsNow() < cols1, 5000, 'terminal narrower after the file panel grew').then(() => (rz.filesTermFits = true), () => (rz.filesTermFits = false))
      rz.filesSaved = (await rzSaved('filesWidth')) === rz.filesWide
      // The same width in another tab's panel.
      await fsClickOn(wc, fsTabLabel(bIdx))
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await waitFor(() => js(`document.querySelectorAll('.term.active .files-list li').length > 0`), 15000, 'files listing in the other tab')
      rz.filesShared = near(await rzWidth('.term.active .files'), rz.filesWide, 1)
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await fsClickOn(wc, fsTabLabel(aIdx))
      // Limits.
      const paneW = (await fsBox(wc, `document.querySelector('.term.active')`)).w
      c = await rzCenter('.term.active .files > .splitter')
      await rzDrag(wc, c, { x: innerW - 2, y: c.y })
      rz.filesMax = await rzWidth('.term.active .files')
      rz.filesMaxOk = near(rz.filesMax, Math.round(paneW * 0.6), 2)
      c = await rzCenter('.term.active .files > .splitter')
      await rzDrag(wc, c, { x: paneL + 4, y: c.y })
      rz.filesMin = await rzWidth('.term.active .files')
      rz.filesMinOk = rz.filesMin === 180 && (await rzSaved('filesWidth')) === 180
      await rzDouble('.term.active .files > .splitter')
      rz.filesReset = await rzWidth('.term.active .files')
      rz.filesResetOk = rz.filesReset === 300 && (await rzSaved('filesWidth')) === 300
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
    } else {
      rz.filesWidens = rz.filesTermFits = rz.filesSaved = rz.filesShared = rz.filesMaxOk = rz.filesMinOk = rz.filesResetOk = true
    }

    // 3. Split view: every layout has its lines; they move, stop 15 % from the edge, go back when double-clicked, and the terminals refit.
    await chooseSplit('2 columns')
    rz.cols2Lines = (await rzLines()).join()
    let p = await rzPanes()
    const t0 = await rzTerms()
    c = await rzCenter('#terms > .splitter:not([hidden])')
    await rzDrag(wc, c, { x: c.x + 150, y: c.y })
    let q = await rzPanes()
    rz.cols2Moves = near(q[0].w, p[0].w + 150, 6) && near(q[1].w, p[1].w - 150, 6) && q[0].t === p[0].t
    rz.cols2Refit = q[0].sw > p[0].sw + 100 && q[1].sw < p[1].sw - 100
    rz.cols2Saved = near((await rzSaved('splitSizes')).col, (q[0].w + 0.5) / t0.w, 0.01)
    c = await rzCenter('#terms > .splitter:not([hidden])')
    await rzDrag(wc, c, { x: t0.l + 2, y: c.y })
    q = await rzPanes()
    rz.cols2Min = near(q[0].w / (q[0].w + q[1].w + 1), 0.15, 0.01)
    c = await rzCenter('#terms > .splitter:not([hidden])')
    await rzDrag(wc, c, { x: t0.l + t0.w - 2, y: c.y })
    q = await rzPanes()
    rz.cols2Max = near(q[1].w / (q[0].w + q[1].w + 1), 0.15, 0.01)
    await rzDouble('#terms > .splitter:not([hidden])')
    q = await rzPanes()
    rz.cols2Reset = near(q[0].w, q[1].w, 3) && (await rzSaved('splitSizes')).col === 0.5

    await chooseSplit('2 rows')
    rz.rows2Lines = (await rzLines()).join()
    p = await rzPanes()
    c = await rzCenter('#terms > .splitter:not([hidden])')
    await rzDrag(wc, c, { x: c.x, y: c.y + 90 })
    q = await rzPanes()
    rz.rows2Moves = near(q[0].h, p[0].h + 90, 6) && near(q[1].h, p[1].h - 90, 6) && q[0].l === p[0].l
    c = await rzCenter('#terms > .splitter:not([hidden])')
    await rzDrag(wc, c, { x: c.x, y: t0.t + 2 })
    q = await rzPanes()
    rz.rows2Min = near(q[0].h / (q[0].h + q[1].h + 1), 0.15, 0.01)
    await rzDouble('#terms > .splitter:not([hidden])')
    q = await rzPanes()
    rz.rows2Reset = near(q[0].h, q[1].h, 3)

    await chooseSplit('3 columns')
    rz.cols3Lines = (await rzLines()).join()
    const col3Lines = async () => js(`[...document.querySelectorAll('#terms > .splitter-x:not([hidden])')].map(e => { const r = e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })`)
    let ls = await col3Lines()
    await rzDrag(wc, ls[0], { x: t0.l + t0.w - 2, y: ls[0].y }) // the first line pushed against the second: it stops 15 % short of it
    q = await rzPanes()
    const total3 = q[0].w + q[1].w + q[2].w + 2
    rz.cols3FirstStops = q.every((x) => x.w / total3 >= 0.15 - 0.01) && near(q[1].w / total3, 0.15, 0.01)
    ls = await col3Lines()
    await rzDrag(wc, ls[1], { x: t0.l + 2, y: ls[1].y }) // the second line pushed against the first
    q = await rzPanes()
    rz.cols3SecondStops = q.every((x) => x.w / total3 >= 0.15 - 0.01) && near(q[1].w / total3, 0.15, 0.01)
    ls = await col3Lines()
    await fsClick(wc, ls[0].x, ls[0].y, 2)
    ls = await col3Lines()
    await fsClick(wc, ls[1].x, ls[1].y, 2)
    q = await rzPanes()
    rz.cols3Reset = q.every((x) => near(x.w, total3 / 3, 4))

    await chooseSplit('4 (2 x 2 grid)')
    rz.grid4Lines = (await rzLines()).sort().join()
    p = await rzPanes()
    const gridCol = await rzCenter('#terms > .splitter-x:not([hidden])')
    // The two lines cross in the middle, so each is grabbed away from the crossing.
    await rzDrag(wc, { x: gridCol.x, y: gridCol.t + 100 }, { x: gridCol.x - 120, y: gridCol.t + 100 })
    const gridRow = await rzCenter('#terms > .splitter-y:not([hidden])')
    await rzDrag(wc, { x: gridRow.l + 100, y: gridRow.y }, { x: gridRow.l + 100, y: gridRow.y + 60 })
    q = await rzPanes()
    const byPos = (arr) => [...arr].sort((a, b) => a.t - b.t || a.l - b.l)
    p = byPos(p)
    q = byPos(q)
    rz.grid4Moves = near(q[0].w, p[0].w - 120, 6) && near(q[1].w, p[1].w + 120, 6) && near(q[0].h, p[0].h + 60, 6) && near(q[2].h, p[2].h - 60, 6) && q[0].l === q[2].l && q[1].l > q[0].l
    rz.grid4NoOverlap = q.every((a, i) => q.every((b, j) => i === j || !(a.l < b.l + b.w && b.l < a.l + a.w && a.t < b.t + b.h && b.t < a.t + a.h)))
    rz.grid4Refit = q.every((x) => x.sw > 0 && x.sw <= x.w)
    // The session record gets the sizes (the main process writes it within a second or two of the page's report).
    const recordFile = path.join(profile, 'session.json')
    await waitFor(() => fs.existsSync(recordFile) && (JSON.parse(fs.readFileSync(recordFile, 'utf8')).windows?.[0]?.sizes?.col ?? 0.5) !== 0.5, 6000, 'split sizes in the session record').then(() => (rz.record = true), () => (rz.record = false))
    // The wide host list and the dragged lines on one screen.
    c = await rzCenter('#hosts-edge > .splitter')
    await rzDrag(wc, c, { x: c.x + 90, y: c.y })
    await rzShot('resize-split-wide-hosts')
    // Clicking in the window after all this still types into the focused pane.
    rz.keysAfterSplit = await fsTypes(wc, 'typing after dragging split lines')

    // Back to the defaults for what follows.
    await rzDouble('#hosts-edge > .splitter')
    await rzDouble('#terms > .splitter-x:not([hidden])')
    await rzDouble('#terms > .splitter-y:not([hidden])')
    rz.defaultsBack = (await rzWidth('#sidebar')) === 240 && JSON.stringify((await rzSaved('splitSizes')) ?? null).includes('"col":0.5') && JSON.stringify(await rzSaved('splitSizes')).includes('"row":0.5')
    await chooseSplit('Single pane')
    rz.singleAfter = await js(`document.querySelectorAll('#terms > .splitter:not([hidden])').length`) === 0 && (await js(`document.querySelector('#terms').style.gridTemplateColumns`)) === ''

    rz.ok = !!(rz.hostsWidens && rz.hostsTermFits && rz.hostsSaved && rz.hostsMaxOk && rz.hostsMaxSaved && rz.hostsMinOk && rz.hostsResetOk && rz.keysAfterDrag &&
      rz.filesWidens && rz.filesTermFits && rz.filesSaved && rz.filesShared && rz.filesMaxOk && rz.filesMinOk && rz.filesResetOk &&
      rz.cols2Lines === 'col' && rz.cols2Moves && rz.cols2Refit && rz.cols2Saved && rz.cols2Min && rz.cols2Max && rz.cols2Reset &&
      rz.rows2Lines === 'row' && rz.rows2Moves && rz.rows2Min && rz.rows2Reset &&
      rz.cols3Lines === 'col,col' && rz.cols3FirstStops && rz.cols3SecondStops && rz.cols3Reset &&
      rz.grid4Lines === 'col,row' && rz.grid4Moves && rz.grid4NoOverlap && rz.grid4Refit && rz.record && rz.keysAfterSplit && rz.defaultsBack && rz.singleAfter)
  } catch (err) {
    rz.error = err.message
    try {
      await chooseSplit('Single pane')
    } catch {
      // The page is in an odd state; the failure above is what matters.
    }
  }
  sessionId = fsKeepSession
  shellStream = fsKeepShell

  // ---- Sorting the file panel (0.18.0): Name, Size, Modified headers; folders stay above files; one setting for every tab; narrow panels drop columns.
  const fsrt = (ui.fileSort = { ok: false })
  if (fs.existsSync(SFTP_SERVER)) {
    const sortDir = path.join(remoteDir, 'sorttest')
    try {
      fs.mkdirSync(sortDir, { recursive: true })
      const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi)
      const file = (name, bytes, when) => {
        fs.writeFileSync(path.join(sortDir, name), Buffer.alloc(bytes, 97))
        fs.utimesSync(path.join(sortDir, name), when, when)
      }
      const folder = (name, when) => {
        fs.mkdirSync(path.join(sortDir, name), { recursive: true })
        fs.utimesSync(path.join(sortDir, name), when, when)
      }
      file('file10.txt', 10, at(2026, 3, 1, 8, 15))
      file('File2.txt', 2048, at(2026, 1, 5, 14, 30))
      file('alpha.txt', 600, at(2026, 2, 10, 23, 59))
      file('Beta.txt', 3 * 1024 * 1024, at(2025, 12, 31, 0, 0))
      folder('adir', at(2026, 4, 1, 10, 0))
      folder('Mdir', at(2025, 11, 11, 11, 11))
      folder('zdir', at(2026, 2, 2, 2, 2))
      const names = () => js(`[...document.querySelectorAll('.term.active .files-list li .name')].map(e => e.textContent)`)
      const head = (key) => js(`document.querySelector('.term.active .files-head .col-${key}').textContent`)
      const sortClick = async (key) => {
        await fsClickOn(wc, `document.querySelector('.term.active .files-head .col-${key}')`)
        await sleep(200)
      }
      const order = (a) => a.join(',')
      win.focus()
      wc.focus()
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await waitFor(() => js(`document.querySelectorAll('.term.active .files-list li').length > 0`), 15000, 'files listing for the sort test')
      const aIdx = await activeIndex()
      const bIdx = aIdx === 0 ? 1 : 0
      const home = await js(`document.querySelector('.term.active .files-bar input').value`)
      await js(`(() => { const i = document.querySelector('.term.active .files-bar input'); i.value = ${JSON.stringify(home + '/sorttest')}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })) })()`)
      await waitFor(async () => (await names()).includes('adir/'), 10000, 'the sort test folder')

      // The default: by name, folders first, case ignored, numbers by value (File2 before file10).
      fsrt.heads = await js(`[...document.querySelectorAll('.term.active .files-head button')].map(b => b.textContent).join('|')`)
      fsrt.name = order(await names())
      fsrt.nameOk = fsrt.name === 'adir/,Mdir/,zdir/,alpha.txt,Beta.txt,File2.txt,file10.txt' && fsrt.heads === 'Name ▲|Size|Modified'
      await sortClick('size')
      fsrt.sizeAsc = order(await names())
      fsrt.sizeAscOk = fsrt.sizeAsc === 'adir/,Mdir/,zdir/,file10.txt,alpha.txt,File2.txt,Beta.txt' && (await head('size')) === 'Size ▲' && (await head('name')) === 'Name'
      await sortClick('size')
      fsrt.sizeDesc = order(await names())
      fsrt.sizeDescOk = fsrt.sizeDesc === 'adir/,Mdir/,zdir/,Beta.txt,File2.txt,alpha.txt,file10.txt' && (await head('size')) === 'Size ▼'
      fsrt.sizeSaved = (await rzSaved('fileSort')) === 'size' && (await rzSaved('fileSortDesc')) === true
      await rzShot('filesort-size')
      await sortClick('mtime')
      fsrt.mtimeAsc = order(await names())
      fsrt.mtimeAscOk = fsrt.mtimeAsc === 'Mdir/,zdir/,adir/,Beta.txt,File2.txt,alpha.txt,file10.txt' && (await head('mtime')) === 'Modified ▲'
      await sortClick('mtime')
      fsrt.mtimeDesc = order(await names())
      fsrt.mtimeDescOk = fsrt.mtimeDesc === 'adir/,zdir/,Mdir/,file10.txt,alpha.txt,File2.txt,Beta.txt' && (await head('mtime')) === 'Modified ▼'
      await sortClick('name')
      fsrt.nameAgain = order(await names()) === 'adir/,Mdir/,zdir/,alpha.txt,Beta.txt,File2.txt,file10.txt'
      await sortClick('name')
      fsrt.nameDesc = order(await names())
      fsrt.nameDescOk = fsrt.nameDesc === 'zdir/,Mdir/,adir/,file10.txt,File2.txt,Beta.txt,alpha.txt' && (await head('name')) === 'Name ▼'

      // What the cells show: human sizes, local time, nothing for a folder's size.
      await sortClick('name') // back to ascending
      const cells = await js(`[...document.querySelectorAll('.term.active .files-list li')].map(li => li.querySelector('.name').textContent + '=' + li.querySelector('.size').textContent + '=' + li.querySelector('.mtime').textContent).join('|')`)
      fsrt.cells = cells
      fsrt.cellsOk = cells === 'adir/==2026-04-01 10:00|Mdir/==2025-11-11 11:11|zdir/==2026-02-02 02:02|alpha.txt=600 B=2026-02-10 23:59|Beta.txt=3.0 MB=2025-12-31 00:00|File2.txt=2.0 KB=2026-01-05 14:30|file10.txt=10 B=2026-03-01 08:15'

      // A narrow panel keeps the name: Modified goes below 300 px, Size below 220 px.
      const display = (sel) => js(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).display`)
      const colsShown = async () => ({ mtime: (await display('.term.active .files-list li .mtime')) !== 'none', size: (await display('.term.active .files-list li .size')) !== 'none', hmtime: (await display('.term.active .files-head .col-mtime')) !== 'none', hsize: (await display('.term.active .files-head .col-size')) !== 'none', name: (await display('.term.active .files-head .col-name')) !== 'none' })
      const setFilesWidth = async (px) => {
        const cc = await rzCenter('.term.active .files > .splitter')
        const left = (await fsBox(wc, `document.querySelector('.term.active')`)).l
        await rzDrag(wc, cc, { x: left + px, y: cc.y }, 4)
      }
      fsrt.w300 = await colsShown()
      await setFilesWidth(250)
      fsrt.w250 = await colsShown()
      await rzShot('filesort-narrow-250')
      await setFilesWidth(190)
      fsrt.w190 = await colsShown()
      await setFilesWidth(420)
      fsrt.w420 = await colsShown()
      await rzDouble('.term.active .files > .splitter')
      fsrt.widthsOk = fsrt.w300.mtime && fsrt.w300.size && fsrt.w300.hmtime && fsrt.w300.hsize && !fsrt.w250.mtime && !fsrt.w250.hmtime && fsrt.w250.size && fsrt.w250.hsize && fsrt.w250.name &&
        !fsrt.w190.mtime && !fsrt.w190.size && !fsrt.w190.hsize && fsrt.w190.name && fsrt.w420.mtime && fsrt.w420.size

      // One setting for every tab: sort by size, descending, here; the other tab's panel opens in that order.
      await sortClick('size')
      await sortClick('size')
      await fsClickOn(wc, fsTabLabel(bIdx))
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await waitFor(() => js(`document.querySelectorAll('.term.active .files-list li').length > 0`), 15000, 'files listing in the other tab (sort)')
      fsrt.otherHead = await js(`document.querySelector('.term.active .files-head .sorted').textContent`)
      const otherRows = await js(`[...document.querySelectorAll('.term.active .files-list li')].map(li => li.className)`)
      fsrt.otherFoldersFirst = otherRows.indexOf('file') === -1 || otherRows.lastIndexOf('dir') < otherRows.indexOf('file')
      fsrt.otherOk = fsrt.otherHead === 'Size ▼' && fsrt.otherFoldersFirst && otherRows.includes('dir') && otherRows.includes('file')
      // Sorting in this tab changes the first tab's panel too (it is only hidden).
      await sortClick('name')
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await fsClickOn(wc, fsTabLabel(aIdx))
      fsrt.firstFollows = (await head('name')) === 'Name ▲' && order(await names()) === 'adir/,Mdir/,zdir/,alpha.txt,Beta.txt,File2.txt,file10.txt'

      // Back to the folder the panel was in; panel closed; the default order.
      await js(`(() => { const i = document.querySelector('.term.active .files-bar input'); i.value = ${JSON.stringify(home)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })) })()`)
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      fsrt.ok = !!(fsrt.nameOk && fsrt.sizeAscOk && fsrt.sizeDescOk && fsrt.sizeSaved && fsrt.mtimeAscOk && fsrt.mtimeDescOk && fsrt.nameAgain && fsrt.nameDescOk && fsrt.cellsOk && fsrt.widthsOk && fsrt.otherOk && fsrt.firstFollows)
    } catch (err) {
      fsrt.error = err.message
    }
    fs.rmSync(path.join(remoteDir, 'sorttest'), { recursive: true, force: true })
    sessionId = fsKeepSession
    shellStream = fsKeepShell
  } else {
    fsrt.skipped = true
    fsrt.ok = true
  }

  // ---- Dockable panels (0.20.0): the host list and the file panel can sit on the left or right, or float over the window.
  // Menu (the three dots) and real mouse drags (sendInputEvent) to the drop zones and anywhere else; moving and resizing a floating panel; kept inside the
  // window; Esc cancels a drag; the keyboard stays in the terminal; the splitter works on the right; a floating file panel belongs to the active tab;
  // Settings > Reset docks both on the left. (The saved place coming back after a restart is checked after a reload at the end of this file; a detached
  // window follows from the detach section; the RDP window stepping aside is checked by scripts/desktop-test.cjs.)
  const dk = (ui.dock = { ok: false, failed: [], checks: {} })
  const dkCheck = (name, cond) => {
    dk.checks[name] = !!cond
    if (!cond) dk.failed.push(name)
  }
  const dkKeepSession = sessionId
  const dkKeepShell = shellStream
  const dkRect = (sel) =>
    js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), shown: e.getClientRects().length > 0 } })()`)
  const dkWin = () => js(`({ w: window.innerWidth, h: window.innerHeight })`)
  const dkSaved = () => js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings') ?? '{}'); return { hostsDock: s.hostsDock, filesDock: s.filesDock, hostsFloat: s.hostsFloat, filesFloat: s.filesFloat, hostsWidth: s.hostsWidth, filesWidth: s.filesWidth } })()`)
  const dkPos = (sel) => js(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).position`)
  const dkInside = (r, W) => !!r && r.l >= 0 && r.t >= 0 && r.r <= W.w && r.b <= W.h
  const dkTermW = () => js(`Math.round(document.querySelector('.term.active .term-wrap').getBoundingClientRect().width)`)
  const dkTop = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)); return !!hit && e.contains(hit) })()`)
  const dkSame = (a, b, tol = 2) => !!a && !!b && near(a.l, b.l, tol) && near(a.t, b.t, tol) && near(a.w, b.w, tol) && near(a.h, b.h, tol)
  // Opens a panel's three-dot menu, returns its entries (a tick marks the current one) after choosing `label`.
  const dkMenu = async (btnSel, label) => {
    await fsClickOn(wc, `document.querySelector(${JSON.stringify(btnSel)})`)
    await waitFor(() => js(`!!document.querySelector('.menu')`), 2000, 'dock menu')
    const labels = await js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label').textContent + (b.querySelector('.mark').textContent ? '*' : ''))`)
    await fsClickOn(wc, fsMenuItem(label))
    await sleep(400)
    return labels.join()
  }
  // A drag with the real mouse: press, move in steps with the button down, stop at the end and run `during` (the button is still down), let go.
  const dkDrag = async (from, to, during, steps = 10) => {
    wc.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y })
    await sleep(60)
    wc.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= steps; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + ((to.x - from.x) * i) / steps), y: Math.round(from.y + ((to.y - from.y) * i) / steps), button: 'left', modifiers: ['leftButtonDown'] })
      await sleep(30)
    }
    await sleep(150)
    let seen
    if (during) seen = await during()
    wc.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 })
    await sleep(450)
    return seen
  }
  const dkState = () =>
    js(`({ zones: document.querySelectorAll('.dock-zone').length, hotLeft: !!document.querySelector('.dock-zone.left.hot'), hotRight: !!document.querySelector('.dock-zone.right.hot'), dragging: document.body.classList.contains('dragging'), ghost: (() => { const g = document.querySelector('.dock-ghost'); return !!g && !g.hidden })() })`)
  const dkIdle = async () => {
    const s = await dkState()
    return s.zones === 0 && !s.dragging
  }
  const dkHostsGrab = async () => {
    const b = await fsBox(wc, `document.querySelector('#sidebar header > span')`)
    return { x: b.x, y: b.y }
  }
  const dkFilesGrab = async () => {
    const b = await fsBox(wc, `document.querySelector('.term.active .files .dock-bar')`)
    return { x: b.l + 40, y: b.y }
  }
  const dkHostsMenu = '#sidebar header .dock-btn'
  const dkFilesMenu = '.term.active .files .dock-btn'
  const [winW0, winH0] = win.getContentSize()
  try {
    win.focus()
    wc.focus()
    await chooseSplit('Single pane')
    await sleep(300)
    const W = await dkWin()
    const base = { sidebar: await dkRect('#sidebar'), term: await dkTermW(), cols: rzColsNow() }
    dkCheck('hosts start left', base.sidebar.l === 0 && (await dkSaved()).hostsDock !== 'right' && !(await js(`document.body.classList.contains('hosts-right') || document.body.classList.contains('hosts-float')`)))
    dkCheck('hosts header has the grip and the three dots', (await js(`!!document.querySelector('#sidebar header .dock-btn') && getComputedStyle(document.querySelector('#sidebar header')).cursor === 'grab'`)))

    // 1. The host list through its menu: right, floating, left.
    dk.hostsMenuLabels = await dkMenu(dkHostsMenu, 'Dock right')
    dkCheck('hosts menu entries and tick', dk.hostsMenuLabels === 'Dock left*,Dock right,Float')
    let s = await dkRect('#sidebar')
    dkCheck('hosts docked right: at the right edge, main at the left', near(s.r, W.w, 1) && (await dkRect('#tabbar')).l === 0 && (await dkRect('main')).r <= s.l + 1)
    dkCheck('hosts docked right: saved', (await dkSaved()).hostsDock === 'right')
    dkCheck('hosts docked right: the terminal keeps its width', near(await dkTermW(), base.term, 3))
    const edge = await dkRect('#hosts-edge > .splitter')
    dkCheck('hosts docked right: the splitter sits on the list inner edge', near(edge.l + edge.w / 2, s.l, 3))
    dkCheck('hosts docked right: border on the inner side', (await js(`(() => { const c = getComputedStyle(document.querySelector('#sidebar')); return parseFloat(c.borderLeftWidth) > 0 && c.borderRightWidth === '0px' })()`)))
    dkCheck('keys after the menu choice', await fsTypes(wc, 'typing after Dock right'))
    await rzShot('dock-hosts-right')

    dk.hostsMenuLabels2 = await dkMenu(dkHostsMenu, 'Float')
    dkCheck('hosts menu tick follows', dk.hostsMenuLabels2 === 'Dock left,Dock right*,Float')
    s = await dkRect('#sidebar')
    dkCheck('hosts floating: fixed at its saved place, inside the window', (await dkPos('#sidebar')) === 'fixed' && near(s.l, 48, 1) && near(s.t, 96, 1) && s.w === 260 && s.h === 420 && dkInside(s, W))
    dkCheck('hosts floating: the terminal has the full width', (await dkTermW()) > base.term + 150)
    await waitFor(() => rzColsNow() > base.cols + 10, 5000, 'terminal wider with a floating host list').then(() => dkCheck('hosts floating: the session sees more columns', true), () => dkCheck('hosts floating: the session sees more columns', false))
    dkCheck('hosts floating: above the terminal, with a shadow, splitter gone', (await dkTop('#sidebar')) && (await js(`getComputedStyle(document.querySelector('#sidebar')).boxShadow !== 'none'`)) && !(await dkRect('#hosts-edge > .splitter'))?.shown)
    dkCheck('hosts floating: resize grip shown', (await dkRect('#sidebar > .float-resize'))?.shown === true)
    dkCheck('hosts floating: saved', (await dkSaved()).hostsDock === 'float')
    dkCheck('keys after Float', await fsTypes(wc, 'typing after Float'))

    dk.hostsMenuLabels3 = await dkMenu(dkHostsMenu, 'Dock left')
    s = await dkRect('#sidebar')
    dkCheck('hosts docked left again: back where it was', s.l === 0 && s.w === base.sidebar.w && (await dkPos('#sidebar')) !== 'fixed' && near(await dkTermW(), base.term, 3) && (await dkRect('#sidebar > .float-resize'))?.shown === false)
    dkCheck('hosts docked left again: the terminal refits', rzColsNow() === base.cols || (await waitFor(() => rzColsNow() === base.cols, 5000, 'cols back').then(() => true, () => false)))

    // 2. The host list by dragging its header: right zone, left zone, anywhere else (floats).
    let g = await dkHostsGrab()
    let mid = await dkDrag(g, { x: W.w - 30, y: 350 }, async () => {
      const st = await dkState()
      await rzShot('dock-drag-zones')
      return st
    })
    dkCheck('drag to the right zone: two zones, the right one lit, a drag in progress', mid.zones === 2 && mid.hotRight && !mid.hotLeft && mid.dragging && !mid.ghost)
    s = await dkRect('#sidebar')
    dkCheck('drag to the right zone: docked right and saved', (await dkSaved()).hostsDock === 'right' && near(s.r, W.w, 1) && (await dkIdle()))
    dkCheck('keys after the drag', await fsTypes(wc, 'typing after the host list drag'))
    g = await dkHostsGrab()
    mid = await dkDrag(g, { x: 25, y: 350 }, async () => dkState())
    dkCheck('drag to the left zone: lit, then docked left', mid.hotLeft && !mid.hotRight && (await dkSaved()).hostsDock === 'left' && (await dkRect('#sidebar')).l === 0)
    g = await dkHostsGrab()
    mid = await dkDrag(g, { x: 560, y: 250 }, async () => dkState())
    dkCheck('drag to the middle: no zone lit, an outline follows', mid.zones === 2 && !mid.hotLeft && !mid.hotRight && mid.ghost && mid.dragging)
    s = await dkRect('#sidebar')
    let sv = await dkSaved()
    dkCheck('drag to the middle: floats at that spot', (await dkPos('#sidebar')) === 'fixed' && sv.hostsDock === 'float' && s.l <= 560 && 560 <= s.r && s.t <= 250 && 250 <= s.t + 60 && dkInside(s, W))
    dkCheck('drag to the middle: the rectangle is saved', near(sv.hostsFloat.x, s.l, 1) && near(sv.hostsFloat.y, s.t, 1) && near(sv.hostsFloat.width, s.w, 1) && near(sv.hostsFloat.height, s.h, 1))
    dkCheck('keys after the drop', await fsTypes(wc, 'typing after floating by a drag'))

    // 3. Moving and resizing the floating host list.
    const moved0 = await dkRect('#sidebar')
    g = await dkHostsGrab()
    await dkDrag(g, { x: g.x + 120, y: g.y + 50 })
    s = await dkRect('#sidebar')
    dkCheck('floating hosts: dragging the header moves it', near(s.l, moved0.l + 120, 3) && near(s.t, moved0.t + 50, 3) && s.w === moved0.w && s.h === moved0.h)
    const grip = await fsBox(wc, `document.querySelector('#sidebar > .float-resize')`)
    await dkDrag({ x: grip.x, y: grip.y }, { x: grip.x + 60, y: grip.y + 40 })
    const sized = await dkRect('#sidebar')
    dkCheck('floating hosts: the corner grip resizes it', near(sized.w, s.w + 60, 3) && near(sized.h, s.h + 40, 3) && sized.l === s.l && sized.t === s.t)
    sv = await dkSaved()
    dkCheck('floating hosts: moved and resized are saved', near(sv.hostsFloat.x, sized.l, 1) && near(sv.hostsFloat.width, sized.w, 1) && near(sv.hostsFloat.height, sized.h, 1))
    // Pushed past the window's bottom right corner: kept inside; the grip stops at the window edge; the minimum size holds.
    g = await dkHostsGrab()
    await dkDrag(g, { x: W.w - 250, y: W.h - 5 })
    s = await dkRect('#sidebar')
    dkCheck('floating hosts: dropped near the corner it stays inside the window', dkInside(s, W) && near(s.r, W.w, 2))
    const grip2 = await fsBox(wc, `document.querySelector('#sidebar > .float-resize')`)
    await dkDrag({ x: grip2.x, y: grip2.y }, { x: grip2.x - 400, y: grip2.y - 600 })
    const tiny = await dkRect('#sidebar')
    dkCheck('floating hosts: cannot be made smaller than the minimum', tiny.w === 180 && tiny.h === 140)
    const grip3 = await fsBox(wc, `document.querySelector('#sidebar > .float-resize')`)
    await dkDrag({ x: grip3.x, y: grip3.y }, { x: W.w + 300, y: W.h + 300 })
    const huge = await dkRect('#sidebar')
    dkCheck('floating hosts: cannot be made larger than the window', dkInside(huge, W))
    const grip4 = await fsBox(wc, `document.querySelector('#sidebar > .float-resize')`)
    await dkDrag({ x: grip4.x, y: grip4.y }, { x: grip4.x + (300 - huge.w), y: grip4.y + (400 - huge.h) })
    dkCheck('floating hosts: made smaller again', near((await dkRect('#sidebar')).w, 300, 3))

    // 4. A window that shrinks: the panel is pulled inside; it goes back to its saved place when the window grows again.
    g = await dkHostsGrab()
    await dkDrag(g, { x: W.w - 250, y: W.h - 5 })
    const corner = await dkRect('#sidebar')
    win.setContentSize(Math.max(720, winW0 - 380), Math.max(500, winH0 - 200))
    await sleep(600)
    const W2 = await dkWin()
    s = await dkRect('#sidebar')
    dkCheck('window shrinks: the floating host list is inside the new window', W2.w < W.w && dkInside(s, W2))
    win.setContentSize(winW0, winH0)
    await sleep(600)
    dkCheck('window grows again: the host list is where it was saved', dkSame(await dkRect('#sidebar'), corner, 3))

    // 5. Esc cancels a drag: a floating panel goes back, a docked one stays docked.
    const before = await dkRect('#sidebar')
    const svBefore = await dkSaved()
    g = await dkHostsGrab()
    let esc = await dkDrag(g, { x: g.x - 150, y: g.y - 120 }, async () => {
      const live = await dkRect('#sidebar')
      fsKey(wc, 'Escape')
      await sleep(250)
      return { live, idle: await dkIdle(), after: await dkRect('#sidebar') }
    })
    dkCheck('Esc during a drag of the floating list: it was following the pointer, then goes back', esc.live.l !== before.l && esc.idle && dkSame(esc.after, before, 1))
    dkCheck('Esc: nothing saved, nothing changed on letting go', JSON.stringify((await dkSaved()).hostsFloat) === JSON.stringify(svBefore.hostsFloat) && (await dkSaved()).hostsDock === 'float' && dkSame(await dkRect('#sidebar'), before, 1))
    dkCheck('keys after Esc', await fsTypes(wc, 'typing after Esc in a drag'))
    await dkMenu(dkHostsMenu, 'Dock left')
    g = await dkHostsGrab()
    esc = await dkDrag(g, { x: 600, y: 300 }, async () => {
      const st = await dkState()
      fsKey(wc, 'Escape')
      await sleep(250)
      return { st, idle: await dkIdle() }
    })
    dkCheck('Esc during a drag of the docked list: the outline was shown, then it stays docked left', esc.st.ghost && esc.idle && (await dkSaved()).hostsDock === 'left' && (await dkRect('#sidebar')).l === 0 && (await dkPos('#sidebar')) !== 'fixed')
    // A press on the grip that does not move far is a click, not a drag.
    g = await dkHostsGrab()
    await fsClick(wc, g.x, g.y)
    dkCheck('a click on the grip does not move the list', (await dkSaved()).hostsDock === 'left' && (await dkIdle()))
    dkCheck('keys after a click on the grip', await fsTypes(wc, 'typing after a click on the grip'))

    // 6. The host list's splitter, docked on the right: dragging toward the middle makes it wider.
    await dkMenu(dkHostsMenu, 'Dock right')
    const wBefore = (await dkRect('#sidebar')).w
    let c = await rzCenter('#hosts-edge > .splitter')
    await rzDrag(wc, c, { x: c.x - 100, y: c.y })
    s = await dkRect('#sidebar')
    dkCheck('hosts docked right: the splitter widens the list toward the left, saved', near(s.w, wBefore + 100, 4) && near(s.r, W.w, 1) && (await dkSaved()).hostsWidth === s.w)
    c = await rzCenter('#hosts-edge > .splitter')
    await rzDrag(wc, c, { x: 3, y: c.y })
    dkCheck('hosts docked right: dragged to the far side it stops at half the window', near((await dkRect('#sidebar')).w, Math.round(W.w / 2), 3))
    await rzDouble('#hosts-edge > .splitter')
    dkCheck('hosts docked right: double-click gives 240 px back', (await dkRect('#sidebar')).w === 240)
    await dkMenu(dkHostsMenu, 'Dock left')

    // 7. The file panel (one setting for every tab).
    const tabsN = await qTabs()
    const canFiles = tabsN >= 2 && (await js(`!document.querySelector('#toggle-files').disabled`))
    dkCheck('there are two tabs with a file panel to test', canFiles)
    if (canFiles) {
      const aIdx = await activeIndex()
      const bIdx = aIdx === 0 ? 1 : 0
      const filesOpen = () => js(`!document.querySelector('.term.active .files').hidden`)
      const filesWasOpen = await filesOpen()
      if (!filesWasOpen) await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await waitFor(filesOpen, 5000, 'file panel open')
      await sleep(400)
      const pane = await dkRect('.term.active')
      const fbase = { files: await dkRect('.term.active .files'), wrap: await dkTermW() }
      dkCheck('files start left', near(fbase.files.l, pane.l, 1) && fbase.files.w === 300)
      dkCheck('files: grip bar with the three dots at the top', (await dkRect('.term.active .files .dock-bar'))?.shown === true && (await dkRect(dkFilesMenu))?.shown === true && near((await dkRect('.term.active .files .dock-bar')).t, pane.t, 2))
      // 7a. The menu.
      dk.filesMenuLabels = await dkMenu(dkFilesMenu, 'Dock right')
      dkCheck('files menu entries and tick', dk.filesMenuLabels === 'Dock left*,Dock right,Float')
      let f = await dkRect('.term.active .files')
      dkCheck('files docked right: at the right edge of the tab, the terminal on the left', near(f.r, pane.r, 2) && (await js(`document.querySelector('.term.active .term-wrap').getBoundingClientRect().right`)) <= f.l + 1 && near(await dkTermW(), fbase.wrap, 3))
      dkCheck('files docked right: saved, border on the inner side', (await dkSaved()).filesDock === 'right' && (await js(`(() => { const c = getComputedStyle(document.querySelector('.term.active .files')); return parseFloat(c.borderLeftWidth) > 0 && c.borderRightWidth === '0px' })()`)))
      dkCheck('keys after the files menu choice', await fsTypes(wc, 'typing after the file panel Dock right'))
      // The splitter on the right: toward the middle makes it wider.
      const sp = await dkRect('.term.active .files > .splitter')
      dkCheck('files docked right: the splitter sits on the inner edge', near(sp.l + sp.w / 2, f.l, 3))
      c = await rzCenter('.term.active .files > .splitter')
      await rzDrag(wc, c, { x: c.x - 80, y: c.y })
      f = await dkRect('.term.active .files')
      dkCheck('files docked right: the splitter widens the panel toward the left, saved', near(f.w, 380, 4) && near(f.r, pane.r, 2) && (await dkSaved()).filesWidth === f.w)
      await rzDouble('.term.active .files > .splitter')
      dkCheck('files docked right: double-click gives 300 px back', (await dkRect('.term.active .files')).w === 300)
      // Both docked on the right: the picture for the review.
      await dkMenu(dkHostsMenu, 'Dock right')
      await rzShot('dock-both-right')
      await dkMenu(dkHostsMenu, 'Dock left')

      // 7b. Floating through the menu: the terminal gets the whole tab.
      dk.filesMenuLabels2 = await dkMenu(dkFilesMenu, 'Float')
      f = await dkRect('.term.active .files')
      dkCheck('files floating: fixed at its saved place, inside the window', (await dkPos('.term.active .files')) === 'fixed' && near(f.l, 320, 1) && near(f.t, 110, 1) && f.w === 320 && f.h === 400 && dkInside(f, W))
      dkCheck('files floating: the terminal has the whole tab', near(await dkTermW(), pane.w, 3) && (await dkTermW()) > fbase.wrap + 250)
      dkCheck('files floating: above the terminal, shadow, resize grip, no splitter', (await dkTop('.term.active .files')) && (await js(`getComputedStyle(document.querySelector('.term.active .files')).boxShadow !== 'none'`)) && (await dkRect('.term.active .files > .float-resize'))?.shown === true && !(await dkRect('.term.active .files > .splitter')).shown)
      dkCheck('files floating: the list inside is laid out (header and rows fit the panel)', (await js(`(() => { const p = document.querySelector('.term.active .files').getBoundingClientRect(); const l = document.querySelector('.term.active .files-list').getBoundingClientRect(); return l.bottom <= p.bottom + 1 && l.right <= p.right + 1 })()`)))
      dkCheck('keys after the files Float', await fsTypes(wc, 'typing after the file panel Float'))

      // 7c. Dragging the file panel's bar: right zone, left zone, the middle (floats there).
      let fg = await dkFilesGrab()
      let fmid = await dkDrag(fg, { x: pane.r - 30, y: pane.t + 250 }, async () => {
        const st = await dkState()
        const zr = await dkRect('.dock-zone.right')
        return { st, zr }
      })
      dkCheck('files drag to the right zone: lit, zones over the tab area', fmid.st.zones === 2 && fmid.st.hotRight && !fmid.st.hotLeft && near(fmid.zr.r, pane.r, 2) && near(fmid.zr.t, pane.t, 2) && near(fmid.zr.h, pane.h, 2))
      f = await dkRect('.term.active .files')
      dkCheck('files drag to the right zone: docked right, saved', (await dkSaved()).filesDock === 'right' && near(f.r, pane.r, 2) && (await dkIdle()))
      dkCheck('keys after the files drag', await fsTypes(wc, 'typing after the file panel drag'))
      fg = await dkFilesGrab()
      fmid = await dkDrag(fg, { x: pane.l + 25, y: pane.t + 250 }, async () => dkState())
      dkCheck('files drag to the left zone: lit, docked left', fmid.hotLeft && !fmid.hotRight && (await dkSaved()).filesDock === 'left' && near((await dkRect('.term.active .files')).l, pane.l, 1))
      fg = await dkFilesGrab()
      fmid = await dkDrag(fg, { x: pane.l + 560, y: pane.t + 220 }, async () => dkState())
      f = await dkRect('.term.active .files')
      sv = await dkSaved()
      dkCheck('files drag to the middle: no zone lit, an outline follows', fmid.zones === 2 && !fmid.hotLeft && !fmid.hotRight && fmid.ghost)
      dkCheck('files drag to the middle: floats at that spot and is saved', sv.filesDock === 'float' && (await dkPos('.term.active .files')) === 'fixed' && f.l <= pane.l + 560 && pane.l + 560 <= f.r && f.t <= pane.t + 220 && pane.t + 220 <= f.t + 60 && near(sv.filesFloat.x, f.l, 1) && near(sv.filesFloat.y, f.t, 1))
      // Move and resize.
      const fm0 = await dkRect('.term.active .files')
      fg = await dkFilesGrab()
      await dkDrag(fg, { x: fg.x + 90, y: fg.y + 40 })
      f = await dkRect('.term.active .files')
      dkCheck('floating files: dragging the bar moves it', near(f.l, fm0.l + 90, 3) && near(f.t, fm0.t + 40, 3) && f.w === fm0.w && f.h === fm0.h)
      const fgrip = await fsBox(wc, `document.querySelector('.term.active .files > .float-resize')`)
      await dkDrag({ x: fgrip.x, y: fgrip.y }, { x: fgrip.x + 50, y: fgrip.y + 30 })
      const fsized = await dkRect('.term.active .files')
      sv = await dkSaved()
      dkCheck('floating files: the corner grip resizes it, saved', near(fsized.w, f.w + 50, 3) && near(fsized.h, f.h + 30, 3) && fsized.l === f.l && near(sv.filesFloat.width, fsized.w, 1) && near(sv.filesFloat.height, fsized.h, 1))
      // Esc on the file panel drag.
      const fb = await dkRect('.term.active .files')
      fg = await dkFilesGrab()
      esc = await dkDrag(fg, { x: fg.x + 70, y: fg.y + 70 }, async () => {
        const live = await dkRect('.term.active .files')
        fsKey(wc, 'Escape')
        await sleep(250)
        return { live, idle: await dkIdle(), after: await dkRect('.term.active .files') }
      })
      dkCheck('Esc during a drag of the floating file panel: it goes back', esc.live.l !== fb.l && esc.idle && dkSame(esc.after, fb, 1) && dkSame(await dkRect('.term.active .files'), fb, 1) && (await dkSaved()).filesDock === 'float')
      await dkMenu(dkFilesMenu, 'Dock left')
      fg = await dkFilesGrab()
      esc = await dkDrag(fg, { x: pane.l + 500, y: pane.t + 300 }, async () => {
        const st = await dkState()
        fsKey(wc, 'Escape')
        await sleep(250)
        return { st, idle: await dkIdle() }
      })
      dkCheck('Esc during a drag of the docked file panel: it stays docked left', esc.st.ghost && esc.idle && (await dkSaved()).filesDock === 'left' && near((await dkRect('.term.active .files')).l, pane.l, 1))
      dkCheck('keys after Esc on the file panel', await fsTypes(wc, 'typing after Esc on the file panel drag'))

      // 7d. A floating file panel belongs to the active tab: the other tab shows its own files at the same place.
      await dkMenu(dkFilesMenu, 'Float')
      const place = await dkRect('.term.active .files')
      await js(`document.querySelector('.term.active').dataset.dk = 'a'`)
      await fsClickOn(wc, fsTabLabel(bIdx))
      await sleep(300)
      await js(`document.querySelector('.term.active').dataset.dk = 'b'`)
      if (!(await filesOpen())) await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await waitFor(filesOpen, 5000, 'file panel of the other tab open')
      await sleep(300)
      dkCheck('floating files follow the active tab: same place in the other tab', dkSame(await dkRect('.term.active .files'), place, 1) && (await dkPos('.term.active .files')) === 'fixed')
      dkCheck('floating files follow the active tab: the first tab panel is not drawn', (await js(`document.querySelector('.term[data-dk="a"] .files').getClientRects().length`)) === 0)
      await rzShot('dock-files-floating-tab-b')
      await fsClickOn(wc, `document.querySelector('#toggle-files')`)
      await fsClickOn(wc, fsTabLabel(aIdx))
      await sleep(300)
      dkCheck('floating files follow the active tab: back in the first tab it is drawn at the same place', dkSame(await dkRect('.term.active .files'), place, 1) && (await js(`document.querySelector('.term[data-dk="a"]').classList.contains('active')`)))

      // 7e. Both floating (the picture for the review), then Settings > Reset to defaults docks both on the left again; Cancel puts them back.
      await dkMenu(dkHostsMenu, 'Float')
      // The places are set the way another window's change arrives (saved settings plus the storage event), so they are known.
      const setFloats = (hosts, files) => js(`(() => { const k = 'termbridge.settings'; const s = JSON.parse(localStorage.getItem(k)); s.hostsFloat = ${JSON.stringify(hosts)}; s.filesFloat = ${JSON.stringify(files)}; localStorage.setItem(k, JSON.stringify(s)); window.dispatchEvent(new StorageEvent('storage', { key: k })) })()`)
      const hitAt = (x, y) => js(`(() => { const e = document.elementFromPoint(${x}, ${y}); return e?.closest('#sidebar') ? 'hosts' : e?.closest('.files') ? 'files' : 'other' })()`)
      await setFloats({ x: 300, y: 150, width: 320, height: 420 }, { x: 480, y: 200, width: 320, height: 420 })
      await sleep(400)
      const stack0 = await hitAt(540, 300)
      await fsClick(wc, 320, 170) // a press on the host list's header (not a drag): it comes to the front
      const stack1 = await hitAt(540, 300)
      await fsClick(wc, 700, 212) // a press on the file panel's bar
      const stack2 = await hitAt(540, 300)
      dkCheck('two overlapping floating panels: the later one is on top, a press brings the other to the front and back', stack0 === 'files' && stack1 === 'hosts' && stack2 === 'files')
      dkCheck('a press on a floating panel is not a move', near((await dkRect('#sidebar')).l, 300, 1) && near((await dkRect('.term.active .files')).l, 480, 1))
      await setFloats({ x: 40, y: 100, width: 300, height: 420 }, { x: 700, y: 150, width: 360, height: 420 })
      await sleep(400)
      await rzShot('dock-both-floating')
      const both = await dkSaved()
      dk.bothSaved = both
      dkCheck('both floating: saved', both.hostsDock === 'float' && both.filesDock === 'float')
      dkCheck('both floating: the two panels do not hide each other and both are above the terminal', (await dkTop('#sidebar')) && (await dkTop('.term.active .files')) )
      await fsClickOn(wc, `document.querySelector('#open-settings')`)
      await waitFor(() => js(`document.getElementById('settings-dialog').open`), 3000, 'settings open')
      await js(`document.querySelector('#settings-reset').click()`)
      await sleep(300)
      const afterReset = await dkSaved()
      dkCheck('Settings > Reset: both docked left again, in the page and in the saved settings', afterReset.hostsDock === 'left' && afterReset.filesDock === 'left' && (await dkPos('#sidebar')) !== 'fixed' && (await dkPos('.term.active .files')) !== 'fixed' && (await dkRect('#sidebar')).l === 0 && near((await dkRect('.term.active .files')).l, pane.l, 1))
      await js(`document.querySelector('#settings-cancel').click()`)
      await waitFor(async () => !(await js(`document.getElementById('settings-dialog').open`)), 3000, 'settings closed')
      await sleep(300)
      const afterCancel = await dkSaved()
      dkCheck('Settings > Cancel after Reset: the floating places come back', afterCancel.hostsDock === 'float' && afterCancel.filesDock === 'float' && (await dkPos('#sidebar')) === 'fixed' && (await dkPos('.term.active .files')) === 'fixed')
      dkCheck('keys after Settings closed', await fsTypes(wc, 'typing after Settings'))
      await dkMenu(dkHostsMenu, 'Dock left')
      await dkMenu(dkFilesMenu, 'Dock left')
      if (!filesWasOpen) await fsClickOn(wc, `document.querySelector('#toggle-files')`) // the panel was closed when this section began
    }
    dkCheck('the section ends with both docked left', (await dkSaved()).hostsDock === 'left' && (await dkSaved()).filesDock === 'left')

    // 8. A detached window follows (run from the detach section, which has the window).
    dockProbe = async (dw) => {
      const w = dw.webContents
      const res = { ok: false, failed: [] }
      const chk = (name, cond) => {
        if (!cond) res.failed.push(name)
        return !!cond
      }
      const inD = (code) => w.executeJavaScript(code, true)
      const rectD = (sel) => inD(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), shown: e.getClientRects().length > 0 } })()`)
      const patchMain = (obj) => js(`(() => { const k = 'termbridge.settings'; const s = JSON.parse(localStorage.getItem(k)); Object.assign(s, ${JSON.stringify(obj)}); localStorage.setItem(k, JSON.stringify(s)) })()`)
      const patchDetached = (obj) => inD(`(() => { const k = 'termbridge.settings'; const s = JSON.parse(localStorage.getItem(k)); Object.assign(s, ${JSON.stringify(obj)}); localStorage.setItem(k, JSON.stringify(s)) })()`)
      dw.focus()
      w.focus()
      await sleep(300)
      if (await inD(`document.querySelector('.term.active .files').hidden`)) await fsClickOn(w, `document.querySelector('#toggle-files')`)
      await waitFor(async () => !(await inD(`document.querySelector('.term.active .files').hidden`)), 5000, 'detached file panel open')
      const pane = await rectD('.term.active')
      let f = await rectD('.term.active .files')
      chk('starts left', near(f.l, pane.l, 1))
      await patchMain({ filesDock: 'right', hostsDock: 'right' })
      await waitFor(() => inD(`document.querySelector('.term.active .files').classList.contains('right')`), 5000, 'detached file panel follows to the right')
      f = await rectD('.term.active .files')
      chk('follows the setting: docked right', near(f.r, pane.r, 2))
      chk('the detached window still has no host list', await inD(`getComputedStyle(document.querySelector('#sidebar')).display === 'none'`))
      // Its own menu: Float. Saved for everyone; the host list's side that the main window chose is kept.
      await fsClickOn(w, `document.querySelector('.term.active .files .dock-btn')`)
      await waitFor(() => inD(`!!document.querySelector('.menu')`), 2000, 'detached dock menu')
      await fsClickOn(w, fsMenuItem('Float'))
      await sleep(400)
      f = await rectD('.term.active .files')
      const saved = await js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings')); return { filesDock: s.filesDock, hostsDock: s.hostsDock } })()`)
      chk('Float from the detached window: fixed and inside it', (await inD(`getComputedStyle(document.querySelector('.term.active .files')).position`)) === 'fixed' && f.l >= 0 && f.r <= (await inD(`window.innerWidth`)))
      chk('Float from the detached window: saved, and the host list side is not overwritten', saved.filesDock === 'float' && saved.hostsDock === 'right')
      chk('the main window follows the file panel setting', (await js(`document.querySelector('.term.active .files').classList.contains('floating')`)) && (await js(`document.body.classList.contains('hosts-right')`)) === true)
      // Everything back on the left: written from each window, so both in-memory settings end up the same.
      // (A write that does not change the stored text sends no event, so each window is given a real change.)
      await patchMain({ filesDock: 'left', hostsDock: 'left' })
      await sleep(400)
      await patchDetached({ filesDock: 'right' })
      await sleep(400)
      await patchDetached({ filesDock: 'left' })
      await waitFor(async () => !(await inD(`document.querySelector('.term.active .files').classList.contains('floating')`)), 5000, 'detached file panel back left')
      await waitFor(async () => !(await js(`document.body.classList.contains('hosts-right') || document.body.classList.contains('hosts-float')`)), 5000, 'main window back left')
      f = await rectD('.term.active .files')
      chk('back left in the detached window', near(f.l, (await rectD('.term.active')).l, 1) && (await dkRect('#sidebar')).l === 0)
      await fsClickOn(w, `document.querySelector('#toggle-files')`)
      res.ok = res.failed.length === 0
      ui.dock.detached = res
    }
  } catch (err) {
    dk.error = err.message
  }
  win.setContentSize(winW0, winH0)
  dk.ok = dk.failed.length === 0 && !dk.error
  sessionId = dkKeepSession
  shellStream = dkKeepShell

  // ---- Logging: saving a session's output to a file (manual and per host), and TermBridge's own event log.
  // Each part opens a tab of its own (the fake server's latest shell is then the one to write into) and closes it again.
  const lg = (ui.logging = { ok: false })
  const logDir = path.join(profile, 'session-logs')
  const lgKeep = sessionId
  const lgTabCount = await qTabs()
  const lgActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const lastTabIndex = async () => (await qTabs()) - 1
  const lastTabConnected = () => js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('.dot').classList.contains('connected')`)
  const recTitle = () => js(`(() => { const r = [...document.querySelectorAll('.tab')].at(-1).querySelector('.rec'); return r && !r.hidden ? r.title : null })()`)
  const lgRows = () => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
  const logFiles = () => (fs.existsSync(logDir) ? fs.readdirSync(logDir).sort() : [])
  const readLog = (name) => fs.readFileSync(path.join(logDir, name), 'utf8')
  const openSmokeTab = async (what) => {
    const n = await qTabs()
    await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await qTabs()) === n + 1, 5000, what + ' tab')
    await waitFor(lastTabConnected, 20000, what + ' tab connected')
    await waitFor(async () => (await lgRows()).includes(GREETING), 20000, what + ' tab shell')
  }
  const closeLastTab = async () => {
    const n = await qTabs()
    await js(`[...document.querySelectorAll('.tab')].at(-1).querySelector('button').click()`)
    await waitFor(async () => (await qTabs()) === n - 1, 5000, 'logging test tab closed')
  }
  const dismissMenu = async () => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    await sleep(200)
  }
  let saveTo = null
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [downloadDir] }) // the Browse… button
  dialog.showSaveDialog = async (_w, opts) => {
    lg.dialogOptions = { defaultPath: opts?.defaultPath, title: opts?.title }
    return saveTo ? { canceled: false, filePath: saveTo } : { canceled: true }
  }

  // Settings: the folder (typed, or chosen with Browse…) and time stamps. Both reach the page's saved settings.
  lg.placeholder = await js(`document.querySelector('#settings-form').elements.namedItem('logFolder').placeholder`)
  lg.defaultFolderApi = await js(`window.api.defaultLogFolder()`)
  await js(`document.querySelector('#log-folder-browse').click()`)
  await waitFor(async () => (await js(`document.querySelector('#settings-form').elements.namedItem('logFolder').value`)) === downloadDir, 5000, 'Browse for the log folder')
  lg.browsed = (await js(`JSON.parse(localStorage.getItem('termbridge.settings')).logFolder`)) === downloadDir
  await setSetting('logFolder', logDir)
  await setSetting('logTimestamps', true)
  lg.settingsSaved = await js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings')); return s.logFolder === ${JSON.stringify(logDir)} && s.logTimestamps === true })()`)

  await openSmokeTab('logging')
  const tabIdx = await lastTabIndex()
  const allTabs = `[...document.querySelectorAll('.tab')]`
  lg.menuBefore = await tabMenu(allTabs, tabIdx)
  lg.menuOffersStart = lg.menuBefore.includes('Start logging…') && !lg.menuBefore.includes('Stop logging')
  await dismissMenu()

  // A folder that cannot be written: the notice says why, and nothing is marked as recording.
  saveTo = path.join(remoteDir, 'remote.txt', 'nope', 'x.log')
  await tabMenu(allTabs, tabIdx)
  await menuClick('Start logging')
  await waitFor(async () => /^Cannot write the log file/.test(await tNotice()), 5000, 'log failure notice')
  lg.failNotice = await tNotice()
  lg.failNoMarker = (await recTitle()) === null

  // Manual logging. The save dialog proposes <host>-<time>.log inside the log folder.
  saveTo = path.join(logDir, 'manual.log')
  await tabMenu(allTabs, tabIdx)
  await menuClick('Start logging')
  await waitFor(async () => (await recTitle()) !== null, 5000, 'REC marker')
  lg.recTitle = await recTitle()
  lg.startNotice = await tNotice()
  lg.folderCreated = fs.existsSync(logDir)
  lg.suggested = lg.dialogOptions?.defaultPath ?? ''
  lg.suggestedOk = path.dirname(lg.suggested) === logDir && /^smoke box-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.log$/.test(path.basename(lg.suggested))
  lg.markerOk = lg.recTitle === `Logging to ${saveTo}` && lg.startNotice === `Logging to ${saveTo}`

  shellStream.write('\r\n\x1b[31mred-line\x1b[0m\r\n\x1b]0;window title\x07\x1b(Bplain-line\r\n\x1b[?25l\x1b[2Kcursor-line\r\n')
  await sleep(150)
  // A sequence cut in two by a chunk boundary must still be removed, and the line must stay whole.
  shellStream.write('chunk-a \x1b[3')
  await sleep(250)
  shellStream.write('2mchunk-b\x1b[0m\r\n')
  shellStream.write('tab\there \x1b]8;;https://link.example/\x1b\\linktext\x1b]8;;\x1b\\\r\n')
  await waitFor(async () => (await lgRows()).includes('linktext'), 10000, 'log test output on screen')
  shellStream.write('prompt$ ')
  await sleep(200)
  // Typing: the shell echoes it, so it shows once (as output). It must not be written a second time as input.
  await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
  const typedFrom = received.length
  for (const c of 'qqq') {
    wc.sendInputEvent({ type: 'keyDown', keyCode: c })
    wc.sendInputEvent({ type: 'char', keyCode: c })
    wc.sendInputEvent({ type: 'keyUp', keyCode: c })
  }
  await waitFor(() => received.subarray(typedFrom).toString().includes('qqq'), 5000, 'typed text reaching the server')
  await sleep(300)

  await openTermMenu()
  lg.termMenu = await menuLabels()
  lg.menuOffersStop = lg.termMenu.includes('Stop logging') && !lg.termMenu.includes('Start logging…')
  await clickMenu('Stop logging')
  await waitFor(async () => (await recTitle()) === null, 5000, 'REC marker removed')
  lg.stopNotice = await tNotice()
  await waitFor(() => fs.existsSync(saveTo) && /# log stopped [\d: -]+\n$/.test(fs.readFileSync(saveTo, 'utf8')), 5000, 'footer line')
  const manual = fs.readFileSync(saveTo, 'utf8')
  const mLines = manual.split('\n')
  lg.manualLines = mLines.slice(0, 12)
  lg.manualTail = mLines.slice(-6)
  lg.header = /^# TermBridge log of smoke box \(tester@127\.0\.0\.1:22022\) started \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(mLines[0])
  lg.footer = /^# log stopped \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(mLines[mLines.length - 2])
  lg.noEscapes = !/[\x00-\x08\x0b-\x1f\x7f]/.test(manual) && !manual.includes('window title') && !manual.includes('https://link.example') && !manual.includes('[31m') && !manual.includes('?25l')
  const stamped = /^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] /
  lg.redLine = mLines.some((l) => stamped.test(l) && l.endsWith('] red-line'))
  lg.plainLine = mLines.some((l) => stamped.test(l) && l.endsWith('] plain-line')) && mLines.some((l) => l.endsWith('] cursor-line'))
  lg.splitChunk = mLines.some((l) => l.endsWith('] chunk-a chunk-b'))
  lg.tabAndLink = mLines.some((l) => l.endsWith('] tab\there linktext'))
  lg.partialLine = mLines.some((l) => stamped.test(l) && /\] prompt\$ qqq$/.test(l))
  lg.allStamped = mLines.slice(1, -2).every((l) => stamped.test(l))
  lg.noSecret = !manual.includes('secret')
  lg.typedOnce = manual.split('qqq').length === 2
  lg.markerGone = (await recTitle()) === null
  lg.menuAfter = (await tabMenu(allTabs, tabIdx)).includes('Start logging…')
  await dismissMenu()
  lg.manualOk = lg.header && lg.footer && lg.noEscapes && lg.redLine && lg.plainLine && lg.splitChunk && lg.tabAndLink && lg.partialLine &&
    lg.allStamped && lg.noSecret && lg.typedOnce && lg.markerGone && lg.menuAfter && lg.suggestedOk && lg.markerOk && lg.folderCreated &&
    lg.menuOffersStart && lg.menuOffersStop && /^Cannot write the log file/.test(lg.failNotice) && lg.failNoMarker && /^Logging stopped/.test(lg.stopNotice)
  saveTo = null
  await closeLastTab()

  // Per host: "Log every session to a file" in the editor starts a new file on each connection, in the folder, without a dialog.
  lg.filesBefore = logFiles()
  await hostMenuItem('smoke box', 'Edit')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'log edit dialog')
  lg.editorDefaultOff = await js(`document.querySelector('#host-form').elements.namedItem('logSessions').checked === false`)
  await js(`(() => { const f = document.querySelector('#host-form'); f.elements.namedItem('logSessions').checked = true; f.requestSubmit() })()`)
  await waitFor(async () => (await hostInfo('smoke box'))?.logSessions === true, 5000, 'logSessions saved')
  const dialogsBefore = lg.dialogOptions
  lg.dialogOptions = undefined
  await openSmokeTab('auto log')
  await waitFor(() => logFiles().length === lg.filesBefore.length + 1, 5000, 'automatic log file')
  const autoName = logFiles().find((n) => !lg.filesBefore.includes(n))
  lg.autoName = autoName
  lg.autoNameOk = /^smoke box-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.log$/.test(autoName)
  lg.autoNoDialog = lg.dialogOptions === undefined
  // The marker follows a moment after the file appears (it travels through the page).
  lg.autoMarker = await waitFor(async () => (await recTitle()) === `Logging to ${path.join(logDir, autoName)}`, 5000, 'REC marker for the automatic log').then(() => true, () => false)
  shellStream.write('\r\nauto-line\r\n')
  await sleep(300)
  // The shell ends on the server's side: the log ends with the reason, and the marker goes.
  shellStream.exit(0)
  shellStream.close()
  await waitFor(() => /# log stopped [\d: -]+ \(The remote shell exited\.\)\n$/.test(readLog(autoName)), 8000, 'auto log footer with the reason')
  const auto = readLog(autoName)
  lg.autoHasLine = /\] auto-line\n/.test(auto) && auto.includes('] ' + GREETING + '\n') && auto.startsWith('# TermBridge log of smoke box (')
  lg.autoMarkerGone = await waitFor(async () => (await recTitle()) === null, 5000, 'REC marker removed after the disconnect').then(() => true, () => false)
  // Reconnect starts a new file; the old one stays as it was.
  await tabMenu(allTabs, await lastTabIndex())
  await menuClick('Reconnect')
  await waitFor(lastTabConnected, 20000, 'reconnected')
  await waitFor(() => logFiles().length === lg.filesBefore.length + 2, 5000, 'log file after reconnect')
  const secondName = logFiles().find((n) => !lg.filesBefore.includes(n) && n !== autoName)
  lg.reconnectNewFile =
    !!secondName && readLog(autoName) === auto && (await waitFor(async () => (await recTitle()) === `Logging to ${path.join(logDir, secondName)}`, 5000, 'REC marker after reconnect').then(() => true, () => false))
  // Closing the tab ends the log with the stopped line.
  await closeLastTab()
  await waitFor(() => /# log stopped [\d: -]+\n$/.test(readLog(secondName)), 5000, 'footer after closing the tab')
  lg.closeEnds = true
  // Manual logging is not restarted by a reconnect (checked with the option off below), and the option can be turned off again.
  await hostMenuItem('smoke box', 'Edit')
  await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'log edit dialog again')
  lg.editorPreselects = await js(`document.querySelector('#host-form').elements.namedItem('logSessions').checked === true`)
  await js(`(() => { const f = document.querySelector('#host-form'); f.elements.namedItem('logSessions').checked = false; f.requestSubmit() })()`)
  await waitFor(async () => !(await hostInfo('smoke box')).logSessions, 5000, 'logSessions cleared')
  const filesOff = logFiles().length
  await openSmokeTab('no log')
  lg.offMeansNoFile = (await recTitle()) === null && logFiles().length === filesOff
  const heldDialog = dialogsBefore
  await tabMenu(allTabs, await lastTabIndex())
  const noLogMenu = await menuLabels()
  await dismissMenu()
  lg.menuStartAgain = noLogMenu.includes('Start logging…')
  lg.autoOk = lg.editorDefaultOff && lg.autoNameOk && lg.autoNoDialog && lg.autoMarker && lg.autoHasLine && lg.autoMarkerGone && lg.reconnectNewFile && lg.closeEnds &&
    lg.editorPreselects && lg.offMeansNoFile && lg.menuStartAgain && !!heldDialog

  // The event log viewer: opened from the right-click menu, newest at the bottom, filterable, copyable.
  await openTermMenu()
  lg.eventMenu = (await menuLabels()).includes('Event log…')
  await clickMenu('Event log…')
  await waitFor(() => js(`document.querySelector('#events-dialog').open && document.querySelectorAll('#ev-list .ev').length > 0`), 5000, 'event log dialog')
  const evRows = () => js(`[...document.querySelectorAll('#ev-list .ev')].map(r => ({ cls: r.className, text: [...r.children].map(c => c.textContent).join(' ') }))`)
  const evAll = await evRows()
  lg.eventCount = evAll.length
  lg.eventConnect = evAll.some((r) => / ssh Session \d+: connecting \(port 22022\), sign-in: password$/.test(r.text))
  lg.eventConnected = evAll.some((r) => / ssh Session \d+: connected$/.test(r.text))
  lg.eventDisconnect = evAll.some((r) => / ssh Session \d+: session ended \(.*\)$/.test(r.text)) && evAll.some((r) => / ssh Session \d+: session ended \(The remote shell exited\.\)$/.test(r.text))
  lg.eventStart = evAll.some((r) => / app TermBridge \d+\.\d+\.\d+ started \(Electron /.test(r.text))
  lg.eventHostKey = evAll.some((r) => / hostkey Session \d+: new host key trusted \(port 22022\)$/.test(r.text))
  lg.eventLogging = evAll.some((r) => / log Logging Session \d+ to a file/.test(r.text)) && evAll.some((r) => r.cls === 'ev warn' && / log A log file of Session \d+ could not be written \((?:[A-Z0-9_]+|error)\)$/.test(r.text))
  lg.eventForward = evAll.some((r) => / forward Session \d+: port \d+ on this PC now reaches/.test(r.text)) && evAll.some((r) => / forward Session \d+: port \d+ could not be forwarded \(already in use\)$/.test(r.text))
  // Sessions are numbers in these lines: no host name, address or user, and no macro name.
  lg.eventNoNames = evAll.every((r) => !/ (ssh|forward|log|hostkey|x11|vnc|rdp|open-url|sftp|main|renderer|macro|ui) /.test(r.text) || !/smoke box|smoke macro|renamed slow|login box|127\.0\.0\.1|localhost|tester|session-logs/.test(r.text))
  lg.eventTime = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (INFO|WARN|ERROR) /.test(evAll[0].text)
  lg.eventScrolled = await js(`(() => { const l = document.querySelector('#ev-list'); return l.scrollHeight > l.clientHeight && l.scrollTop + l.clientHeight >= l.scrollHeight - 2 })()`)
  lg.eventColours = await js(`(() => { const w = document.querySelector('#ev-list .ev.warn .m'), i = document.querySelector('#ev-list .ev.info .m'); return !!w && !!i && getComputedStyle(w).color !== getComputedStyle(i).color })()`)
  const setEv = (sel, value, type) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event(${JSON.stringify(type)}, { bubbles: true })) })()`)
  await setEv('#ev-filter', 'session ended', 'input')
  const evFiltered = await evRows()
  lg.filterWorks = evFiltered.length > 0 && evFiltered.length < evAll.length && evFiltered.every((r) => r.text.includes('session ended'))
  lastCopy = null
  await js(`document.querySelector('#ev-copy').click()`)
  await waitFor(() => lastCopy !== null, 5000, 'Copy all in the event log')
  const copiedLines = lastCopy.split('\n')
  lg.copyAll = copiedLines.length === evFiltered.length && copiedLines.every((l) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (INFO|WARN|ERROR) +ssh: .*session ended/.test(l))
  await setEv('#ev-filter', '', 'input')
  await setEv('#ev-level', 'problems', 'change')
  const evProblems = await evRows()
  lg.levelWorks = evProblems.length > 0 && evProblems.length < evAll.length && evProblems.every((r) => r.cls === 'ev warn' || r.cls === 'ev error')
  await setEv('#ev-level', 'all', 'change')
  lastCopy = null
  await js(`document.querySelector('#ev-copy').click()`)
  await waitFor(() => lastCopy !== null, 5000, 'Copy all (unfiltered)')
  lg.copyEverything = lastCopy.split('\n').length >= lg.eventCount && /ssh: Session \d+: connecting \(port 22022\)/.test(lastCopy)
  let openedFolder = null
  require('electron').shell.openPath = async (p) => void (openedFolder = p)
  await js(`document.querySelector('#ev-folder').click()`)
  await waitFor(() => openedFolder !== null, 5000, 'Open log folder').catch(() => {})
  lg.openFolder = openedFolder === path.join(profile, 'logs')
  await js(`document.querySelector('#ev-close').click()`)
  await waitFor(async () => !(await js(`document.querySelector('#events-dialog').open`)), 5000, 'event log closed')

  // A page error reaches the log. Nothing secret, no terminal text, and no whole link is in the log files.
  await js(`window.api.reportError('smoke: test error from the page')`)
  await sleep(300)
  const logsFolder = path.join(profile, 'logs')
  const eventFiles = fs.readdirSync(logsFolder).filter((n) => /^termbridge-\d{4}-\d\d-\d\d\.log$/.test(n))
  const eventText = eventFiles.map((n) => fs.readFileSync(path.join(logsFolder, n), 'utf8')).join('')
  lg.eventFiles = eventFiles
  lg.fileLineShape = eventText.trim().split('\n').every((l) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (INFO |WARN |ERROR) \S+: /.test(l))
  lg.fileHasPageError = /ERROR renderer: A window reported an error: error/.test(eventText) && !eventText.includes('test error from the page')
  lg.fileNoSecret = !/secret/i.test(eventText)
  lg.fileNoTerminalText = !eventText.includes(GREETING) && !eventText.includes('red-line') && !eventText.includes('qqq') && !eventText.includes('auto-line')
  // The sign-in links of the earlier checks: nothing of them is logged, not even the host name (0.30.0).
  const linkParts = ['/authorize', 'client_id', 'redirect_uri', 'state=abc', '/oauth', 'localhost%3A']
  lg.fileNoLinkDetail = !linkParts.some((p) => eventText.includes(p))
  lg.fileLinkOrigin = ro.skipped ? true : !eventText.includes('login.example.com') && !eventText.includes('auth.example.com') && eventText.includes('Opening a link in the browser')
  lg.eventFileOk = lg.fileLineShape && lg.fileHasPageError && lg.fileNoSecret && lg.fileNoTerminalText && lg.fileNoLinkDetail && lg.fileLinkOrigin

  // Leave things as found: the extra tab closed, the old tab focused, the logging settings back to their defaults.
  await closeLastTab()
  await js(`document.querySelectorAll('.tab')[${lgActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  await setSetting('logFolder', '')
  await setSetting('logTimestamps', false)
  lg.cleaned = (await qTabs()) === lgTabCount && !(await hostInfo('smoke box')).logSessions
  await sleep(300)
  sessionId = lgKeep
  lg.eventsOk = lg.eventMenu && lg.eventCount > 20 && lg.eventConnect && lg.eventConnected && lg.eventDisconnect && lg.eventStart && lg.eventHostKey && lg.eventLogging &&
    lg.eventForward && lg.eventNoNames && lg.eventTime && lg.eventScrolled && lg.eventColours && lg.filterWorks && lg.copyAll && lg.levelWorks && lg.copyEverything && lg.openFolder
  lg.settingsOk = lg.placeholder === lg.defaultFolderApi && /TermBridge logs$/.test(lg.defaultFolderApi) && lg.browsed && lg.settingsSaved
  lg.ok = !!(lg.settingsOk && lg.manualOk && lg.autoOk && lg.eventsOk && lg.eventFileOk && lg.cleaned)

  // ---- Timers: stopwatch, countdown with alarm (notification, beep, taskbar flash), Pomodoro, the chip, the event log's privacy.
  // The notification, the beep and the flashing are recorded, never shown: TERMBRIDGE_TEST_NOTIFY=record collects notifications in
  // globalThis.__termbridgeNotifications, TERMBRIDGE_TEST_MUTE=1 makes the main window count its beeps in body[data-timer-beeps]
  // instead of playing them, and BrowserWindow.prototype.flashFrame is replaced at the top of this file. The snooze is 1.5 s.
  // Closing and relaunching the app is not possible here (the app runs inside this process), so pause-on-close is tested in
  // scripts/quick-test.mts with a fake clock; this section checks that what the app saves is what that test relies on.
  const tm = (ui.timers = { ok: false })
  const tmNotes = () => globalThis.__termbridgeNotifications ?? []
  const tmShot = async (name) => {
    if (!process.env.SMOKE_SHOTS) return
    fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
    fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const tmRow = (desc) => `[...document.querySelectorAll('#tm-list .tm-row')].find(r => r.querySelector('.tm-desc').value === ${JSON.stringify(desc)})`
  const tmSecs = async (desc) => {
    const t = await js(`${tmRow(desc)}?.querySelector('.tm-time').textContent ?? ''`)
    const m = /^(\d+):(\d\d):(\d\d)$/.exec(t)
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : -1
  }
  const tmClick = (desc, label) =>
    js(`(() => { const b = [...${tmRow(desc)}.querySelectorAll('.tm-buttons button')].find(x => x.textContent === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true })()`)
  const tmButtons = (desc) => js(`[...(${tmRow(desc)}?.querySelectorAll('.tm-buttons button') ?? [])].map(b => b.textContent)`)
  const tmState = (desc) => js(`${tmRow(desc)}?.dataset.state ?? null`)
  const tmChip = () =>
    js(`(() => { const c = document.querySelector('#timer-chip'); return { hidden: c.hidden, text: c.textContent, title: c.title, ringing: c.classList.contains('ringing'), overflow: getComputedStyle(c.querySelector('.tc-desc')).textOverflow } })()`)
  const tmBeeps = (w = wc) => w.executeJavaScript(`({ n: document.body.dataset.timerBeeps ?? null, on: document.body.dataset.timerBeeping ?? null })`, true)
  const tmAdd = async (kind, desc, extra = {}) => {
    await js(`(() => {
      const set = (id, v) => { document.getElementById(id).value = v }
      set('tm-desc', ${JSON.stringify(desc)}); set('tm-count', ${JSON.stringify(extra.count ?? '')})
      set('tm-work', ${JSON.stringify(extra.work ?? '')}); set('tm-break', ${JSON.stringify(extra.break ?? '')}); set('tm-long', ${JSON.stringify(extra.long ?? '')})
      document.getElementById('tm-new-${kind}').click() })()`)
  }
  const tmOpen = async () => {
    if (!(await js(`document.querySelector('#timers-dialog').open`))) await js(`document.querySelector('#timers').click()`)
    await waitFor(() => js(`document.querySelector('#timers-dialog').open`), 3000, 'timers panel')
  }
  const tmClose = async () => {
    if (await js(`document.querySelector('#timers-dialog').open`)) await js(`document.querySelector('#tm-close').click()`)
  }
  const tmDeleteAll = async (except) => {
    for (const t of (await js(`window.api.timersList()`)).timers) if (t.description !== except) await js(`window.api.timersAct(${JSON.stringify(t.id)}, 'delete')`)
  }
  try {
    await tmDeleteAll()
    tm.toolbar = await js(`(() => { const b = document.querySelector('#timers'); return !!b && b.title === 'Timers' && b.nextElementSibling === document.querySelector('#snippets') && !!b.querySelector('svg') && document.querySelector('#timer-chip').hidden })()`)

    // 1. Stopwatch: counts, pauses, resumes, renames; the chip shows it.
    await tmOpen()
    await tmAdd('stopwatch', 'JIRA-123 login fails')
    await waitFor(async () => (await tmSecs('JIRA-123 login fails')) >= 0, 5000, 'stopwatch row')
    tm.counts = await waitFor(async () => (await tmSecs('JIRA-123 login fails')) >= 1, 5000, 'stopwatch to count').then(() => true, () => false)
    tm.startedShown = /started \d/.test(await js(`${tmRow('JIRA-123 login fails')}.querySelector('.tm-info').textContent`))
    tm.stopwatchButtons = await tmButtons('JIRA-123 login fails')
    await tmClick('JIRA-123 login fails', 'Pause')
    await waitFor(async () => (await tmState('JIRA-123 login fails')) === 'paused', 3000, 'paused')
    const paused1 = await tmSecs('JIRA-123 login fails')
    await sleep(1500)
    tm.pauseStops = (await tmSecs('JIRA-123 login fails')) === paused1 && paused1 >= 1
    tm.hiddenWhenPaused = (await tmChip()).hidden
    await tmClick('JIRA-123 login fails', 'Resume')
    await waitFor(async () => (await tmState('JIRA-123 login fails')) === 'running', 3000, 'resumed')
    tm.resumes = await waitFor(async () => (await tmSecs('JIRA-123 login fails')) > paused1, 4000, 'stopwatch to advance').then(() => true, () => false)
    await js(`(() => { const i = ${tmRow('JIRA-123 login fails')}.querySelector('.tm-desc'); i.value = 'JIRA-123 reopened'; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(async () => (await tmState('JIRA-123 reopened')) === 'running', 3000, 'renamed')
    let chip = await tmChip()
    tm.chipStopwatch = !chip.hidden && /^⏱ JIRA-123 reopened \d+:\d\d:\d\d$/.test(chip.text) && chip.title.includes('JIRA-123 reopened') && chip.overflow === 'ellipsis' && !chip.ringing
    // What the app saved: the total so far, running, no start moment (that is what pause-on-close relies on).
    const stored = JSON.parse(fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')).timers ?? []
    const sw = stored.find((t) => t.description === 'JIRA-123 reopened')
    tm.saved = !!sw && sw.kind === 'stopwatch' && sw.state === 'running' && sw.runningSince === undefined && sw.accumulatedMs >= 1000 && typeof sw.startedAt === 'number'

    // Invalid input: an inline error and no new timer.
    await tmAdd('countdown', 'Bad one', { count: '25:99' })
    await waitFor(() => js(`document.querySelector('#tm-error').textContent.length > 0`), 3000, 'inline error')
    tm.inlineError = (await js(`document.querySelector('#tm-error').textContent`)).includes('25:99') && (await js(`window.api.timersList()`)).timers.length === 1
    await tmAdd('countdown', 'Bad one', { count: 'abc' })
    await sleep(300)
    tm.inlineError2 = (await js(`window.api.timersList()`)).timers.length === 1 && (await js(`document.querySelector('#tm-error').textContent.length > 0`))

    // 2. Countdown of 2 s: rings with a notification, a beep in the main window, a flashing taskbar and a ringing chip and row.
    const notes0 = tmNotes().length
    const flashes0 = flashCalls.length
    const beeps0 = Number((await tmBeeps()).n)
    await tmAdd('countdown', 'Tea is ready', { count: '2s' })
    await waitFor(async () => (await tmState('Tea is ready')) === 'running', 3000, 'countdown row')
    chip = await tmChip()
    tm.chipPicksCountdown = chip.text.includes('Tea is ready') && /\+1$/.test(chip.text)
    await waitFor(() => tmNotes().length > notes0, 8000, 'countdown notification')
    const note = tmNotes()[notes0]
    tm.notification = note.title === 'Timer finished' && note.body === 'Tea is ready'
    await waitFor(async () => (await tmState('Tea is ready')) === 'ringing', 3000, 'ringing row')
    tm.flashOn = flashCalls.slice(flashes0).includes(true)
    tm.beep = (await tmBeeps()).on === 'true' && Number((await tmBeeps()).n) > beeps0
    chip = await tmChip()
    tm.chipRinging = chip.ringing && chip.text.includes('Tea is ready')
    tm.reducedMotion = await js(`window.matchMedia('(prefers-reduced-motion: reduce)').matches`)
    tm.rowRinging = await js(`${tmRow('Tea is ready')}.classList.contains('ringing') && (() => { const n = getComputedStyle(${tmRow('Tea is ready')}).animationName; return n === 'tm-pulse' || (window.matchMedia('(prefers-reduced-motion: reduce)').matches && n === 'none') })()`)
    tm.ringButtons = await tmButtons('Tea is ready')
    await tmShot('timers-panel')
    await tmClose()
    await tmShot('timers-chip')
    tm.chipOpensPanel = await js(`(() => { document.querySelector('#timer-chip').click(); return document.querySelector('#timers-dialog').open })()`)
    // Snooze: silent, then rings again after the (test) snooze.
    const notes1 = tmNotes().length
    const beeps1 = Number((await tmBeeps()).n)
    await tmClick('Tea is ready', 'Snooze 5 min')
    await waitFor(async () => (await tmState('Tea is ready')) === 'snoozed', 3000, 'snoozed')
    tm.snoozeSilences = flashCalls.at(-1) === false && (await tmBeeps()).on === 'false'
    await waitFor(() => tmNotes().length > notes1, 8000, 'second ring')
    await waitFor(async () => (await tmState('Tea is ready')) === 'ringing', 3000, 'ringing again')
    tm.ringsAgain = tmNotes()[notes1].body === 'Tea is ready' && flashCalls.at(-1) === true && Number((await tmBeeps()).n) > beeps1 && (await tmBeeps()).on === 'true'
    // Dismiss: flashing and beep stop, the timer is done and can start again with its first length.
    await tmClick('Tea is ready', 'Dismiss')
    await waitFor(async () => (await tmState('Tea is ready')) === 'done', 3000, 'dismissed')
    const beepsDone = Number((await tmBeeps()).n)
    await sleep(2300)
    tm.dismissSilences = flashCalls.at(-1) === false && (await tmBeeps()).on === 'false' && Number((await tmBeeps()).n) === beepsDone
    tm.doneButtons = await tmButtons('Tea is ready')
    tm.chipBack = (await tmChip()).text.includes('JIRA-123 reopened') && !(await tmChip()).ringing
    await tmClick('Tea is ready', 'Start')
    await waitFor(async () => (await tmState('Tea is ready')) === 'running', 3000, 'restarted')
    tm.restartLength = (await tmSecs('Tea is ready')) >= 1
    await tmClick('Tea is ready', 'Cancel')
    await waitFor(async () => (await tmState('Tea is ready')) === 'done', 3000, 'cancelled')
    tm.notRungWhenCancelled = tmNotes().length === notes1 + 1

    // 3. Pomodoro with tiny lengths: the phase ends and rings, "Start break" starts the break, nothing starts by itself.
    const notes2 = tmNotes().length
    await js(`document.querySelector('.tm-lengths-add').open = true`)
    await tmAdd('pomodoro', 'Focus block', { work: '2s', break: '1s', long: '1s' })
    await waitFor(async () => (await tmState('Focus block')) === 'running', 3000, 'pomodoro row')
    tm.pomodoroInfo = await js(`${tmRow('Focus block')}.querySelector('.tm-state').textContent + ' | ' + ${tmRow('Focus block')}.querySelector('.tm-info').textContent`)
    await waitFor(() => tmNotes().length > notes2, 8000, 'pomodoro notification')
    tm.pomodoroNote = tmNotes()[notes2].title === 'Pomodoro: time for a break' && tmNotes()[notes2].body === 'Focus block'
    await waitFor(async () => (await tmState('Focus block')) === 'ringing', 3000, 'pomodoro ringing')
    tm.pomodoroButtons = await tmButtons('Focus block')
    await sleep(1500)
    tm.waitsForUser = (await tmState('Focus block')) === 'ringing'
    tm.pomodoroChip = (await tmChip()).ringing
    await tmClick('Focus block', 'Start break')
    await waitFor(async () => (await tmState('Focus block')) === 'running', 3000, 'break running')
    tm.breakPhase = (await js(`${tmRow('Focus block')}.querySelector('.tm-state').textContent`)).startsWith('Break') && flashCalls.at(-1) === false
    await waitFor(async () => (await tmButtons('Focus block')).includes('Start work'), 6000, 'break over, Start work')
    tm.workNext = tmNotes().at(-1).title === 'Pomodoro: time to work'
    await tmClick('Focus block', 'Start work')
    await waitFor(async () => (await tmState('Focus block')) === 'running', 3000, 'work again')
    tm.round2 = /round 2/.test(await js(`${tmRow('Focus block')}.querySelector('.tm-info').textContent`))
    await tmClick('Focus block', 'Stop')
    await waitFor(async () => (await tmState('Focus block')) === 'idle', 3000, 'pomodoro stopped')
    tm.stopped = flashCalls.at(-1) === false
    // The editable lengths: the editor opens and a bad value shows an error.
    await tmClick('Focus block', 'Lengths')
    tm.lengthsEditor = await js(`${tmRow('Focus block')}.querySelectorAll('.tm-lengths input').length`)
    await js(`document.querySelector('#tm-error').textContent = ''`)
    await js(`(() => { const r = ${tmRow('Focus block')}; r.querySelector('.tm-lengths input[data-len=work]').value = 'nope'; [...r.querySelectorAll('.tm-lengths button')].find(b => b.textContent === 'Save lengths').click() })()`)
    await waitFor(() => js(`document.querySelector('#tm-error').textContent.length > 0`), 3000, 'lengths error')
    tm.lengthsError = true
    await tmClose()

    // Left running for the detached-window check: the stopwatch "JIRA-123 reopened". The others go.
    await tmDeleteAll('JIRA-123 reopened')
    tm.onlyStopwatch = (await js(`window.api.timersList()`)).timers.length === 1
    tm.noRingLeft = flashCalls.at(-1) === false

    // 5. A detached window shows the same chip and panel, and does not beep. Run inside the detach section, which has the window.
    tmProbe = async (dwc) => {
      const d = (tm.detached = {})
      const inD = (code) => dwc.executeJavaScript(code, true)
      const strip = (t) => t.replace(/\d+:\d\d:\d\d/, 'T')
      const mainChip = await tmChip()
      const detChip = await inD(`(() => { const c = document.querySelector('#timer-chip'); return { hidden: c.hidden, text: c.textContent } })()`)
      d.chipSame = !detChip.hidden && strip(detChip.text) === strip(mainChip.text) && detChip.text.includes('JIRA-123 reopened')
      d.panel = await inD(`(() => { document.querySelector('#timers').click(); const dlg = document.querySelector('#timers-dialog'); const ok = dlg.open && [...document.querySelectorAll('#tm-list .tm-desc')].some(i => i.value === 'JIRA-123 reopened'); document.querySelector('#tm-close').click(); return ok })()`)
      d.noBeepState = (await inD(`document.body.dataset.timerBeeps ?? null`)) === null
      // A ring while the detached window is open: the chip rings there too, only the main window beeps, one notification.
      const n0 = tmNotes().length
      const b0 = Number((await tmBeeps()).n)
      const r = await js(`window.api.timersAdd({ kind: 'countdown', description: 'Probe ring', countdown: '1s' })`)
      await waitFor(() => tmNotes().length > n0, 8000, 'probe notification')
      await waitFor(async () => (await inD(`document.querySelector('#timer-chip').classList.contains('ringing')`)) === true, 3000, 'ringing chip in the detached window')
      d.chipRinging = true
      d.onlyMainBeeps = Number((await tmBeeps()).n) > b0 && (await tmBeeps()).on === 'true' && (await inD(`document.body.dataset.timerBeeps ?? null`)) === null
      d.oneNotification = tmNotes().length === n0 + 1
      await inD(`window.api.timersAct(${JSON.stringify(r.message)}, 'dismiss')`)
      await waitFor(async () => (await tmBeeps()).on === 'false' && flashCalls.at(-1) === false, 3000, 'probe dismissed from the detached window')
      d.dismissedThere = true
      await inD(`window.api.timersAct(${JSON.stringify(r.message)}, 'delete')`)
      d.ok = !!(d.chipSame && d.panel && d.noBeepState && d.chipRinging && d.onlyMainBeeps && d.oneNotification && d.dismissedThere)
    }
  } catch (err) {
    tm.error = err.message
    await tmClose().catch(() => {})
  }

  // ---- Timesheet: the week file written by timers, "Add entry", the week summary, the description rule, the Friday reminder, write failures.
  // Everything goes to temp folders: the default folder is replaced by TERMBRIDGE_TEST_TIMESHEET_FOLDER (set at the top of this file, before
  // any timer ran), this section then sets the folder through Settings (Browse...), the clipboard and shell.openPath are replaced by recorders, and
  // at the end nothing may have appeared under the real Documents\TermBridge timesheets. Work under a minute is written too (TERMBRIDGE_TEST_MIN_SEGMENT_MS=0).
  const ts = (ui.timesheet = { ok: false })
  const tsFolder = path.join(profile, 'timesheets')
  const tsClipboard = { text: null }
  const tsOpened = []
  const tsRealClipboardWrite = clipboard.writeText
  const tsRealOpenPath = shell.openPath
  clipboard.writeText = (t) => void (tsClipboard.text = t)
  shell.openPath = async (p) => void tsOpened.push(p)
  const tsPad = (n) => String(n).padStart(2, '0')
  const tsToday = () => {
    const d = new Date()
    return `${d.getFullYear()}-${tsPad(d.getMonth() + 1)}-${tsPad(d.getDate())}`
  }
  const tsDayName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date().getDay()]
  const tsWeekFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^\d{4}-W\d\d \(.*\)\.txt$/.test(n) && !n.endsWith(' summary.txt')) : [])
  const tsDataLines = (file) =>
    fs.readFileSync(file, 'utf8').split('\r\n').filter((l) => l && !l.startsWith('#') && !l.startsWith('Date\tDay'))
  const tsStoredSettings = () => JSON.parse(fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')).settings?.timesheet
  const tsSet = (id, value) =>
    js(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const tsEntry = async (fields) => {
    for (const [id, v] of Object.entries(fields)) await tsSet(id, v)
    await js(`document.querySelector('#ts-entry-msg').textContent = ''`)
    await js(`document.querySelector('#ts-add').click()`)
    await waitFor(() => js(`document.querySelector('#ts-entry-msg').textContent.length > 0`), 3000, 'the Add entry message')
    return js(`({ text: document.querySelector('#ts-entry-msg').textContent, bad: document.querySelector('#ts-entry-msg').classList.contains('tm-error') })`)
  }
  const tsShot = async (name) => {
    if (!process.env.SMOKE_SHOTS) return
    await sleep(900) // the page repaints a moment after the change; a picture taken at once can show the frame before it
    fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
    fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const tsOpenDialogKeep = dialog.showOpenDialog
  try {
    // The timers section above ran with the default folder (a temp folder): stopwatch and Pomodoro work are in it, countdowns are not.
    const defFiles = tsWeekFiles(tsDefault)
    const defLines = defFiles.length ? tsDataLines(path.join(tsDefault, defFiles[0])) : []
    const countOf = (text) => defLines.filter((l) => l.split('\t')[5] === text).length
    ts.timersLogged = defFiles.length === 1 && countOf('JIRA-123 login fails') === 1 && countOf('Focus block') === 2 && countOf('Tea is ready') === 0 && countOf('Probe ring') === 0 && defLines.every((l) => l.split('\t').length === 6)
    ts.timersLoggedDetail = defLines
    // What a crash needs is in the saved list: the running stopwatch has an open segment.
    const savedRunning = (JSON.parse(fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')).timers ?? []).find((t) => t.description === 'JIRA-123 reopened')
    ts.segmentSaved = !!savedRunning && typeof savedRunning.segmentStart === 'number' && typeof savedRunning.lastSeen === 'number' && savedRunning.lastSeen >= savedRunning.segmentStart && savedRunning.runningSince === undefined
    ts.defaultFolderIsTemp = (await js(`window.api.timesheetDefaultFolder()`)) === tsDefault

    // The reminder (shown once at start by TERMBRIDGE_TEST_REMINDER_NOW): recorded, silent, no flashing; clicking it opens the panel with this week's summary.
    const reminderNote = tmNotes().find((n) => n.title === 'Timesheet: your week summary is ready')
    ts.reminderShown = !!reminderNote && reminderNote.body === "Click to see this week's hours" && tmNotes().filter((n) => n.title.startsWith('Timesheet')).length === 1
    ts.reminderWeekSaved = /^\d{4}-W\d\d$/.test(tsStoredSettings()?.shownWeek ?? '')

    // Settings: defaults, then the folder through Browse...
    ts.settingsDefaults = await js(`(() => { const f = document.querySelector('#settings-form').elements; return f.namedItem('timesheetReminder').checked === true && f.namedItem('timesheetDay').value === '5' && f.namedItem('timesheetTime').value === '16:30' && f.namedItem('timesheetFolder').value === '' })()`)
    ts.placeholder = (await js(`document.querySelector('#settings-form').elements.namedItem('timesheetFolder').placeholder`)) === tsDefault
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [tsFolder] })
    await js(`document.querySelector('#ts-folder-browse').click()`)
    await waitFor(async () => (await js(`document.querySelector('#settings-form').elements.namedItem('timesheetFolder').value`)) === tsFolder, 5000, 'Browse for the timesheet folder')
    dialog.showOpenDialog = tsOpenDialogKeep
    await waitFor(() => tsStoredSettings()?.folder === tsFolder, 5000, 'the main process to keep the folder')
    ts.folderSet = (await js(`JSON.parse(localStorage.getItem('termbridge.settings')).timesheetFolder`)) === tsFolder
    await setSetting('timesheetDay', '3')
    await setSetting('timesheetTime', '08:15')
    await setSetting('timesheetReminder', false)
    await waitFor(() => tsStoredSettings()?.day === 3 && tsStoredSettings()?.time === '08:15' && tsStoredSettings()?.reminder === false, 5000, 'the reminder settings to reach the main process')
    ts.reminderSettingsKept = true
    await setSetting('timesheetDay', '5')
    await setSetting('timesheetTime', '16:30')
    await setSetting('timesheetReminder', true)
    await waitFor(() => tsStoredSettings()?.day === 5 && tsStoredSettings()?.time === '16:30' && tsStoredSettings()?.reminder === true, 5000, 'the reminder defaults again')
    await js(`document.querySelector('#ts-folder-open').click()`)
    await waitFor(() => tsOpened.length > 0, 3000, 'Open in Settings')
    ts.settingsOpen = tsOpened.at(-1) === tsFolder && fs.existsSync(tsFolder)

    // The panel: the week selector's default, and the description rule.
    await tmOpen()
    const dflt = new Date()
    ts.weekDefault = (await js(`document.querySelector('#ts-week').value`)) === (dflt.getDay() === 1 && dflt.getHours() < 12 ? 'last' : 'this')
    await js(`document.querySelector('#ts-week').value = 'this'`)
    const timersBefore = (await js(`window.api.timersList()`)).timers.length
    const ASK = 'What are you working on? Type a description first.'
    const askCase = async (button) => {
      await js(`(() => { document.getElementById('tm-error').textContent = ''; document.getElementById('tm-desc').value = '   '; document.activeElement?.blur?.(); document.getElementById(${JSON.stringify(button)}).click() })()`)
      await sleep(400)
      return js(`({ message: document.getElementById('tm-error').textContent, focused: document.activeElement?.id ?? null })`)
    }
    const a1 = await askCase('tm-new-stopwatch')
    const a2 = await askCase('tm-new-pomodoro')
    ts.askNew = a1.message === ASK && a1.focused === 'tm-desc' && a2.message === ASK && a2.focused === 'tm-desc' && (await js(`window.api.timersList()`)).timers.length === timersBefore
    // A countdown does not need a description.
    await tmAdd('countdown', '', { count: '5m' })
    await waitFor(async () => (await js(`window.api.timersList()`)).timers.length === timersBefore + 1, 3000, 'a countdown without description')
    for (const t of (await js(`window.api.timersList()`)).timers) if (t.kind === 'countdown') await js(`window.api.timersAct(${JSON.stringify(t.id)}, 'delete')`)
    ts.countdownNoDescription = (await js(`window.api.timersList()`)).timers.length === timersBefore
    // The main process refuses it too (a page cannot get round the rule).
    const direct = await js(`window.api.timersAdd({ kind: 'stopwatch', description: '' })`)
    ts.mainRefuses = !direct.ok && direct.message === ASK && (await js(`window.api.timersList()`)).timers.length === timersBefore

    // 1. A stopwatch with a description runs for 2 s and pauses: the week file exists with the header and one correct line.
    await tmAdd('stopwatch', 'Smoke stopwatch A')
    await waitFor(async () => (await tmState('Smoke stopwatch A')) === 'running', 3000, 'stopwatch A')
    await sleep(2000)
    await tmClick('Smoke stopwatch A', 'Pause')
    await waitFor(() => tsWeekFiles(tsFolder).length === 1, 5000, 'the week file')
    const weekFile = tsWeekFiles(tsFolder)[0]
    const weekPath = path.join(tsFolder, weekFile)
    ts.weekFileName = weekFile
    await waitFor(() => tsDataLines(weekPath).length === 1, 3000, 'the stopwatch line')
    const raw = fs.readFileSync(weekPath, 'utf8')
    const head = raw.split('\r\n').slice(0, 3)
    ts.header = head[0].startsWith('# TermBridge timesheet, week ') && head[0].includes(weekFile.slice(weekFile.indexOf('(') + 1, weekFile.lastIndexOf(')'))) && head[1].startsWith('# Lines are tab-separated.') && head[2] === 'Date\tDay\tStart\tEnd\tDuration\tDescription'
    const cols = tsDataLines(weekPath)[0].split('\t')
    ts.stopwatchLine = cols.length === 6 && cols[0] === tsToday() && cols[1] === tsDayName && /^\d\d:\d\d$/.test(cols[2]) && /^\d\d:\d\d$/.test(cols[3]) && cols[2] <= cols[3] && cols[4] === '0:00' && cols[5] === 'Smoke stopwatch A'
    ts.stopwatchLineText = tsDataLines(weekPath)[0]
    ts.crlf = raw.includes('\r\n') && !/[^\r]\n/.test(raw)
    ts.weekNameShape = /^\d{4}-W\d\d \(\d{1,2} [A-Z][a-z]{2} - \d{1,2} [A-Z][a-z]{2} \d{4}\)\.txt$/.test(weekFile)
    // Resume without a description: the row asks (inline message, field focused), the timer stays paused; with one it runs.
    await js(`(() => { const i = ${tmRow('Smoke stopwatch A')}.querySelector('.tm-desc'); i.value = ''; i.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(async () => (await js(`window.api.timersList()`)).timers.some((t) => t.kind === 'stopwatch' && t.description === '' && t.state === 'paused'), 3000, 'the description cleared')
    await tmClose()
    await tmOpen()
    await js(`(() => { const b = [...document.querySelectorAll('#tm-list .tm-row')].find(r => r.querySelector('.tm-desc').value === '').querySelectorAll('.tm-buttons button'); [...b].find(x => x.textContent === 'Resume').click() })()`)
    await sleep(300)
    ts.askRow = await js(`(() => { const r = [...document.querySelectorAll('#tm-list .tm-row')].find(r => r.querySelector('.tm-desc').value === ''); const h = r.querySelector('.tm-hint'); return !h.hidden && h.textContent === ${JSON.stringify(ASK)} && document.activeElement === r.querySelector('.tm-desc') && r.dataset.state === 'paused' })()`)
    await js(`(() => { const i = [...document.querySelectorAll('#tm-list .tm-row')].find(r => r.querySelector('.tm-desc').value === '').querySelector('.tm-desc'); i.value = 'Smoke stopwatch A'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); i.blur() })()`) // leaving the field redraws the row, as clicking a button would
    await waitFor(async () => (await tmState('Smoke stopwatch A')) === 'paused', 3000, 'description typed')
    await tmClick('Smoke stopwatch A', 'Resume')
    await waitFor(async () => (await tmState('Smoke stopwatch A')) === 'running', 3000, 'resumed with a description')
    await sleep(1200)
    await tmClick('Smoke stopwatch A', 'Pause')
    await waitFor(() => tsDataLines(weekPath).length === 2, 3000, 'second segment')
    ts.secondSegment = tsDataLines(weekPath)[1].split('\t')[5] === 'Smoke stopwatch A'
    await js(`window.api.timersAct(${JSON.stringify((await js(`window.api.timersList()`)).timers.find((t) => t.description === 'Smoke stopwatch A').id)}, 'delete')`)

    // 2. Add entry: 1 hour with a description. Errors are shown inline and write nothing.
    await js(`document.querySelector('#ts-entry').open = true`)
    ts.entryDateDefault = (await js(`document.querySelector('#ts-date').value`)) === tsToday()
    const linesBefore = tsDataLines(weekPath).length
    const errs = []
    errs.push(await tsEntry({ 'ts-start': '08:00', 'ts-end': '', 'ts-length': '1h', 'ts-desc': '' }))
    errs.push(await tsEntry({ 'ts-start': '10:00', 'ts-end': '09:00', 'ts-length': '', 'ts-desc': 'x' }))
    errs.push(await tsEntry({ 'ts-start': '10:00', 'ts-end': '', 'ts-length': '25h', 'ts-desc': 'x' }))
    errs.push(await tsEntry({ 'ts-start': '10:00', 'ts-end': '', 'ts-length': '0m', 'ts-desc': 'x' }))
    errs.push(await tsEntry({ 'ts-start': '10:00', 'ts-end': '11:00', 'ts-length': '1h', 'ts-desc': 'x' }))
    errs.push(await tsEntry({ 'ts-start': 'ten', 'ts-end': '11:00', 'ts-length': '', 'ts-desc': 'x' }))
    ts.entryErrors = errs.map((e) => e.text)
    ts.entryErrorsShown = errs.every((e) => e.bad && e.text.length > 0) && errs[0].text.includes('Describe') && errs[1].text.includes('after the start') && errs[2].text.includes('24 hours') && tsDataLines(weekPath).length === linesBefore
    const ok1 = await tsEntry({ 'ts-start': '08:00', 'ts-end': '', 'ts-length': '1h', 'ts-desc': 'Smoke meeting' })
    ts.entryConfirmed = !ok1.bad && ok1.text === `Added to ${weekFile}`
    await waitFor(() => tsDataLines(weekPath).length === linesBefore + 1, 3000, 'the entry line')
    ts.entryLine = tsDataLines(weekPath).at(-1) === `${tsToday()}\t${tsDayName}\t08:00\t09:00\t1:00\tSmoke meeting`
    ts.fieldsCleared = await js(`['ts-start', 'ts-end', 'ts-length', 'ts-desc'].every(id => document.getElementById(id).value === '')`)
    // Out of order is fine; the same description as the timer groups with it; a tab and a newline in the description become spaces.
    await tsEntry({ 'ts-start': '13:00', 'ts-end': '14:30', 'ts-length': '', 'ts-desc': 'Smoke stopwatch A' })
    await tsSet('ts-start', '10:00')
    await tsSet('ts-end', '')
    await tsSet('ts-length', '45m')
    await tsSet('ts-desc', 'Smoke review')
    await js(`document.querySelector('#ts-entry').scrollIntoView({ block: 'center' })`)
    await tsShot('timesheet-add-entry')
    await js(`document.querySelector('#ts-add').click()`)
    await waitFor(() => tsDataLines(weekPath).length === linesBefore + 3, 3000, 'three entries')
    ts.entriesOk = tsDataLines(weekPath).slice(-2).join('|') === `${tsToday()}\t${tsDayName}\t13:00\t14:30\t1:30\tSmoke stopwatch A|${tsToday()}\t${tsDayName}\t10:00\t10:45\t0:45\tSmoke review`
    await js(`document.querySelector('#ts-entry').open = false`)

    // A hand edit: a malformed line and a line typed by the user; they are only read, never rewritten.
    const before = fs.readFileSync(weekPath, 'utf8')
    fs.appendFileSync(weekPath, 'this line is broken\r\n')
    ts.handEditKept = fs.readFileSync(weekPath, 'utf8').startsWith(before)

    // 3. Week summary: both descriptions, the totals, the clipboard, the summary file.
    tsClipboard.text = null
    await js(`document.querySelector('#ts-summary').click()`)
    await waitFor(() => js(`!document.querySelector('#ts-result').hidden && document.querySelector('#ts-text').textContent.length > 0`), 5000, 'the summary')
    const shown = await js(`document.querySelector('#ts-text').textContent`)
    ts.summaryText = shown
    const sLines = shown.split('\n')
    const rowOf = (name) => sLines.find((l) => l.startsWith(name))
    ts.summaryRows = !!rowOf('Smoke stopwatch A') && rowOf('Smoke stopwatch A').endsWith('1:30 (1.50 h)') && !!rowOf('Smoke meeting') && rowOf('Smoke meeting').endsWith('1:00 (1.00 h)') && !!rowOf('Smoke review') && rowOf('Smoke review').endsWith('0:45 (0.75 h)')
    ts.summaryTotals = sLines.includes('Grand total: 3:15 (3.25 h)') && rowOf('Day total').endsWith('3:15 (3.25 h)') && sLines[0].startsWith('Timesheet summary, ') && sLines[0].includes(weekFile.slice(0, weekFile.length - 4))
    ts.summaryMalformed = sLines.at(-1) === '1 line could not be read and was left out.'
    ts.summaryDayColumn = sLines[2].includes(tsDayName)
    ts.summaryClipboard = tsClipboard.text === shown
    const summaryFile = path.join(tsFolder, weekFile.replace(/\.txt$/, ' summary.txt'))
    ts.summaryFile = fs.existsSync(summaryFile) && fs.readFileSync(summaryFile, 'utf8') === shown.split('\n').join('\r\n') + '\r\n'
    ts.summarySaved = (await js(`document.querySelector('#ts-saved').textContent`)).includes(path.basename(summaryFile))
    await js(`document.querySelector('#ts-result').scrollIntoView({ block: 'end' })`)
    await tsShot('timesheet-summary')
    // Copy and the folder buttons.
    tsClipboard.text = null
    await js(`document.querySelector('#ts-copy').click()`)
    await waitFor(() => tsClipboard.text !== null, 3000, 'Copy')
    ts.copyButton = tsClipboard.text === shown
    const opened0 = tsOpened.length
    await js(`document.querySelector('#ts-open').click()`)
    await js(`document.querySelector('#ts-folder').click()`)
    await waitFor(() => tsOpened.length >= opened0 + 2, 3000, 'the folder buttons')
    ts.folderButtons = tsOpened.slice(opened0).every((p) => p === tsFolder)
    // Last week: nothing there.
    await js(`(() => { const s = document.querySelector('#ts-week'); s.value = 'last'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(() => js(`document.querySelector('#ts-text').textContent.includes('No time has been logged')`), 5000, 'last week summary')
    ts.lastWeek = true
    await js(`(() => { const s = document.querySelector('#ts-week'); s.value = 'this'; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(() => js(`document.querySelector('#ts-text').textContent.includes('Smoke review')`), 5000, 'this week again')

    // 4. The reminder notification: clicking it opens the panel with this week's summary. No beep, no flashing.
    await js(`document.querySelector('#ts-result').hidden = true; document.querySelector('#ts-text').textContent = ''`)
    await tmClose()
    const flashes0 = flashCalls.length
    const beeps0 = Number((await tmBeeps()).n)
    reminderNote.click()
    await waitFor(() => js(`document.querySelector('#timers-dialog').open && !document.querySelector('#ts-result').hidden && document.querySelector('#ts-text').textContent.includes('Smoke review')`), 5000, 'the reminder to open the summary')
    ts.reminderClick = (await js(`document.querySelector('#ts-week').value`)) === 'this' && flashCalls.length === flashes0 && Number((await tmBeeps()).n) === beeps0
    await tmClose()

    // 5. A write that fails: a warning with the file name only, a toast in the window, no crash, the timers keep running.
    const blocker = path.join(profile, 'not-a-folder')
    fs.writeFileSync(blocker, 'a file where the folder should be')
    await tmOpen()
    await setSetting('timesheetFolder', path.join(blocker, 'sub'))
    await waitFor(() => tsStoredSettings()?.folder === path.join(blocker, 'sub'), 5000, 'the broken folder')
    await js(`document.querySelector('#ts-entry').open = true`)
    const bad = await tsEntry({ 'ts-start': '15:00', 'ts-end': '', 'ts-length': '30m', 'ts-desc': 'Smoke secret words' })
    ts.failInline = bad.bad && bad.text.startsWith('Could not write ') && bad.text.includes(weekFile) && !bad.text.includes('secret')
    await waitFor(() => js(`document.querySelector('#toast').classList.contains('show') && document.querySelector('#toast').textContent.startsWith('Could not write')`), 3000, 'the toast')
    ts.failToast = true
    const warn = (await js(`window.api.eventLog()`)).filter((e) => e.source === 'timesheet' && e.level === 'warn')
    ts.failWarn = warn.length > 0 && warn.every((e) => e.message.includes(weekFile) && !e.message.includes('secret') && !e.message.includes(blocker))
    ts.failWarnText = warn.map((e) => e.message)
    ts.stillAlive = (await js(`window.api.timersList()`)).timers.length >= 1
    await setSetting('timesheetFolder', tsFolder)
    await waitFor(() => tsStoredSettings()?.folder === tsFolder, 5000, 'the folder back')
    const good = await tsEntry({ 'ts-start': '15:00', 'ts-end': '', 'ts-length': '30m', 'ts-desc': 'Smoke after failure' })
    ts.recovered = !good.bad && tsDataLines(weekPath).at(-1)?.endsWith('\t15:00\t15:30\t0:30\tSmoke after failure')
    await js(`document.querySelector('#ts-entry').open = false`)
    await tmClose()
  } catch (err) {
    ts.error = err.message
    await tmClose().catch(() => {})
  }
  dialog.showOpenDialog = tsOpenDialogKeep
  clipboard.writeText = tsRealClipboardWrite
  shell.openPath = tsRealOpenPath

  // ---- Detach tab: a tab moves to a window of its own and back while its session stays connected.
  // Checks: no new SSH connection, the whole scrollback and the screen come along, input and output
  // follow the tab (and stop reaching the old window), a burst of output written WHILE the tab moves
  // arrives exactly once and in order, "Move to main window" and closing the detached window both
  // bring the tab home, and the emptied detached window closes itself. A tab of its own, closed after.
  const dt = (ui.detach = { ok: false })
  const dKeepSession = sessionId
  const dKeepShell = shellStream
  const dKeepActive = await js(`[...document.querySelectorAll('.tab')].findIndex(t => t.classList.contains('active'))`)
  const dTabs0 = await qTabs()
  // Closing a detached window must not ask the user anything: count the message boxes.
  const dialogCalls = []
  const dPrevBox = dialog.showMessageBox
  dialog.showMessageBox = async (...a) => (dialogCalls.push(a.at(-1)), dPrevBox(...a))
  try {
    await js(`(${rowOf('smoke box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(async () => (await qTabs()) === dTabs0 + 1, 5000, 'detach test tab')
    await waitFor(() => js(`(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ').includes('${GREETING}')`), 20000, 'detach test tab shell')
    const dSession = sessionId
    const dShell = shellStream
    const numbered = (n) => `numbered-line-${String(n).padStart(3, '0')}`
    const burstLine = (n) => `burst-${String(n).padStart(3, '0')}`
    const BURST = 400
    const inWindow = (w, code) => w.executeJavaScript(code, true)
    const rowsText = (w) => inWindow(w, `(document.querySelector('.term.active .xterm-rows')?.textContent ?? '')`)
    const tabMenu = async (w) => {
      // A focus change in the middle of the run can close a menu at once: open it again until it stays.
      for (let attempt = 0; attempt < 5; attempt++) {
        await inWindow(w, `document.querySelector('.tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }))`)
        await sleep(300)
        if (await inWindow(w, `document.querySelectorAll('.menu button').length`)) return
      }
      throw new Error('the tab menu did not open')
    }
    const labelsOf = (w) => inWindow(w, `[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label').textContent + (b.disabled ? ' [disabled]' : ''))`)
    const clickItem = (w, label) =>
      inWindow(w, `(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
    // The whole buffer through "Copy all output" (what the app sends to the clipboard), as lines.
    const copyAllFrom = async (w) => {
      lastCopy = null
      await inWindow(w, `document.querySelector('.term.active .term-wrap').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 150 }))`)
      await sleep(200)
      await clickItem(w, 'Copy all output')
      await waitFor(() => lastCopy !== null, 5000, 'copy all output')
      return lastCopy.split('\n')
    }
    const sequence = (lines, re) => lines.map((l) => re.exec(l)).filter(Boolean).map((m) => Number(m[1]))
    const isRun = (arr, n) => arr.length === n && arr.every((v, i) => v === i + 1)
    const typeInto = async (w, text) => {
      for (const ch of text) {
        w.sendInputEvent({ type: 'keyDown', keyCode: ch })
        w.sendInputEvent({ type: 'char', keyCode: ch })
        w.sendInputEvent({ type: 'keyUp', keyCode: ch })
        await sleep(20)
      }
    }
    const typedReaches = async (w, text) => {
      const from = received.length
      await typeInto(w, text)
      return waitFor(() => received.subarray(from).toString('latin1').includes(text), 5000, 'typed text at the server').then(() => true, () => false)
    }
    const shot = async (name, w) => {
      if (!process.env.SMOKE_SHOTS) return
      fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
      fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, `${name}.png`), (await w.capturePage()).toPNG())
    }
    const otherWindow = () => tabWindows().find((w) => w !== win && !w.isDestroyed())
    // -1 while the page is not there yet (a window that has just been made).
    const tabsIn = (w) => inWindow(w, `document.querySelectorAll('.tab').length`).catch(() => -1)
    // Moves the active tab of the main window to a new window; resolves with that window once it shows the tab.
    const moveOut = async () => {
      await tabMenu(wc)
      if (!(await clickItem(wc, 'Move to new window'))) throw new Error('no "Move to new window" item')
      await waitFor(() => !!otherWindow(), 10000, 'detached window')
      const w = otherWindow()
      await waitFor(async () => !w.isDestroyed() && !w.webContents.isLoading() && (await tabsIn(w.webContents)) === 1, 20000, 'tab in the detached window')
      return w
    }

    // Scrollback: 300 numbered lines, more than a screenful.
    dShell.write('\r\n' + Array.from({ length: 300 }, (_, i) => numbered(i + 1)).join('\r\n') + '\r\n$ ')
    await waitFor(async () => (await rowsText(wc)).includes(numbered(300)), 15000, 'numbered lines on screen')

    // The tab menu offers the move (and, in the main window, not "to main window").
    await tabMenu(wc)
    dt.menuMain = await labelsOf(wc)
    await shot('detach-menu', wc)
    await inWindow(wc, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await sleep(150)
    dt.menuOk = dt.menuMain.includes('Move to new window') && !dt.menuMain.some((l) => l.startsWith('Move to main window'))

    // Move to a new window with a burst of output being written the whole time.
    const conn0 = connCount
    const shell0 = shellCount
    const resize0 = winChanges.length
    let burstSent = 0
    dShell.write('\r\n') // the first burst line must not land after the "$ " prompt
    const burst = (async () => {
      while (burstSent < BURST) {
        burstSent++
        dShell.write(burstLine(burstSent) + '\r\n')
        await sleep(3)
      }
    })()
    await sleep(100)
    const burstAtClick = burstSent
    const dw = await moveOut()
    const dwc = dw.webContents
    dt.burstDuringMove = burstSent > burstAtClick && burstAtClick > 0
    await burst
    dt.windows = tabWindows().length === 2
    await waitFor(async () => (await rowsText(dwc)).includes(burstLine(BURST)), 15000, 'last burst line in the detached window')
    dt.mainTabGone = (await qTabs()) === dTabs0
    dt.noNewConnection = connCount === conn0 && shellCount === shell0
    const lines1 = await copyAllFrom(dwc)
    dt.firstLine = lines1.includes(numbered(1))
    dt.lastLine = lines1.includes(numbered(300))
    dt.numberedOnce = isRun(sequence(lines1, /^numbered-line-(\d+)$/), 300)
    dt.burstOnce = isRun(sequence(lines1, /^burst-(\d+)$/), BURST)
    // For a failure: how many burst lines came, and where the run first breaks.
    const burstSeen = sequence(lines1, /^burst-(\d+)$/)
    dt.burstInfo = { sent: burstSent, seen: burstSeen.length, firstBreak: burstSeen.findIndex((v, i) => v !== i + 1), around: burstSeen.slice(Math.max(0, burstSeen.findIndex((v, i) => v !== i + 1) - 2), burstSeen.findIndex((v, i) => v !== i + 1) + 4) }
    dt.greeting = lines1.includes(GREETING)
    dt.ui = await inWindow(dwc, `({ detached: document.body.classList.contains('detached'), sidebar: getComputedStyle(document.querySelector('#sidebar')).display, hostsButton: getComputedStyle(document.querySelector('#toggle-hosts')).display, tabs: document.querySelectorAll('.tab').length, connected: !!document.querySelector('.tab.active .dot.connected'), title: document.title, tabText: document.querySelector('.tab.active').textContent })`)
    dt.title = dw.getTitle()
    dt.uiOk = dt.ui.detached && dt.ui.sidebar === 'none' && dt.ui.hostsButton === 'none' && dt.ui.tabs === 1 && dt.ui.connected && dt.ui.tabText.includes('smoke box') && /^TermBridge \(2\)/.test(dt.title) && dt.title.includes('smoke box')
    await waitFor(() => winChanges.length > resize0, 5000, 'resize of the moved terminal').then(() => (dt.resized = true), () => (dt.resized = false))

    // Input from the new window reaches the server, and its echo shows there.
    dw.focus()
    dwc.focus()
    await inWindow(dwc, `document.querySelector('.term.active .xterm-helper-textarea').focus()`)
    dt.typed = await typedReaches(dwc, 'typeddetached')
    await waitFor(async () => (await rowsText(dwc)).includes('typeddetached'), 5000, 'echo in the detached window').then(() => (dt.echo = true), () => (dt.echo = false))
    // Output from the server goes to the new window only.
    const mainMark = mainData.length
    dShell.write('\r\npost-move-marker\r\n')
    await waitFor(async () => (await rowsText(dwc)).includes('post-move-marker'), 5000, 'output in the detached window')
    dt.outputOnlyThere = !mainData.slice(mainMark).includes(dSession) && !(await rowsText(wc)).includes('post-move-marker')
    await shot('detach-window', dwc)
    try {
      await tmProbe?.(dwc)
    } catch (err) {
      tm.detached = { ok: false, error: err.message }
    }
    try {
      await lookProbe?.(dwc)
    } catch (err) {
      ui.colors.detached = { ok: false, error: err.message }
    }
    try {
      await chromeProbe?.(dwc)
    } catch (err) {
      ui.chromeSize.detached = { ok: false, error: err.message }
    }
    try {
      await focusProbe?.(dw)
    } catch (err) {
      ui.focusSwitch.detached = { ok: false, error: err.message }
    }
    try {
      await dockProbe?.(dw)
    } catch (err) {
      ui.dock.detached = { ok: false, error: err.message }
    }

    // Back to the main window from the detached window's own menu; the emptied window closes itself.
    await tabMenu(dwc)
    dt.menuDetached = await labelsOf(dwc)
    await shot('detach-menu-detached', dwc)
    dt.menuDetachedOk = dt.menuDetached.includes('Move to main window') && dt.menuDetached.includes('Move to new window') && !dt.menuDetached.some((l) => /^Move to .*\[disabled\]/.test(l))
    const mainMark2 = mainData.length
    if (!(await clickItem(dwc, 'Move to main window'))) throw new Error('no "Move to main window" item')
    await waitFor(async () => (await qTabs()) === dTabs0 + 1, 15000, 'tab back in the main window')
    await waitFor(() => dw.isDestroyed() && tabWindows().length === 1, 10000, 'detached window closes itself')
    dt.closesItself = true
    const lines2 = await copyAllFrom(wc)
    dt.backScrollback = lines2.includes(numbered(1)) && lines2.includes(numbered(300)) && isRun(sequence(lines2, /^numbered-line-(\d+)$/), 300) && isRun(sequence(lines2, /^burst-(\d+)$/), BURST)
    dt.backHasLater = lines2.includes('post-move-marker') && lines2.some((l) => l.includes('typeddetached'))
    dShell.write('\r\nback-in-main-marker\r\n')
    await waitFor(async () => (await rowsText(wc)).includes('back-in-main-marker'), 5000, 'output back in the main window')
    dt.outputBack = mainData.slice(mainMark2).includes(dSession)
    win.focus()
    wc.focus()
    await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
    dt.typedBack = await typedReaches(wc, 'typedbackhome')

    // Closing the detached window itself, with the tab in it, moves the tab to the main window. Nothing is asked.
    const boxesBefore = dialogCalls.length
    const dw2 = await moveOut()
    dt.secondWindow = tabWindows().length === 2
    dw2.close()
    await waitFor(async () => (await qTabs()) === dTabs0 + 1, 20000, 'tab back after closing the window')
    await waitFor(() => dw2.isDestroyed() && tabWindows().length === 1, 10000, 'closed window gone')
    const lines3 = await copyAllFrom(wc)
    dt.closeMovesBack = isRun(sequence(lines3, /^numbered-line-(\d+)$/), 300) && isRun(sequence(lines3, /^burst-(\d+)$/), BURST) && lines3.includes('back-in-main-marker') && dialogCalls.length === boxesBefore
    await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
    dt.typedAfterClose = await typedReaches(wc, 'afterclosewindow')
    dt.noNewConnectionEnd = connCount === conn0 && shellCount === shell0

    // Ctrl+Shift+D with the focus in the terminal: main window -> new window, detached window -> main window.
    // The shortcut must not reach the server (no Ctrl+D byte 0x04, no letter) and must not connect again.
    const hintOf = (w, label) => inWindow(w, `[...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${JSON.stringify(label)})?.querySelector('.hint').textContent ?? null`)
    const closeMenu = async (w) => {
      await inWindow(w, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
      await sleep(150)
    }
    const ctrlShiftD = (w) => {
      w.sendInputEvent({ type: 'keyDown', keyCode: 'D', modifiers: ['control', 'shift'] })
      w.sendInputEvent({ type: 'keyUp', keyCode: 'D', modifiers: ['control', 'shift'] })
    }
    await tabMenu(wc)
    dt.hintMain = await hintOf(wc, 'Move to new window')
    await closeMenu(wc)
    const connS = connCount
    const shellS = shellCount
    const fromS = received.length
    win.focus()
    wc.focus()
    await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
    ctrlShiftD(wc)
    const dw3 = await (async () => {
      await waitFor(() => !!otherWindow(), 10000, 'window from Ctrl+Shift+D')
      const w = otherWindow()
      await waitFor(async () => !w.isDestroyed() && !w.webContents.isLoading() && (await tabsIn(w.webContents)) === 1, 20000, 'tab in the window from Ctrl+Shift+D')
      return w
    })()
    dt.shortcutOut = (await qTabs()) === dTabs0 && tabWindows().length === 2
    await tabMenu(dw3.webContents)
    dt.hintDetached = await hintOf(dw3.webContents, 'Move to main window')
    dt.hintNotOnNew = (await hintOf(dw3.webContents, 'Move to new window')) === ''
    await closeMenu(dw3.webContents)
    dw3.focus()
    dw3.webContents.focus()
    await inWindow(dw3.webContents, `document.querySelector('.term.active .xterm-helper-textarea').focus()`)
    ctrlShiftD(dw3.webContents)
    await waitFor(async () => (await qTabs()) === dTabs0 + 1 && dw3.isDestroyed(), 20000, 'tab home from Ctrl+Shift+D')
    dt.shortcutBack = tabWindows().length === 1
    await sleep(300)
    const sent = received.subarray(fromS).toString('latin1')
    dt.shortcutNotSent = !sent.includes('\x04') && !/d/i.test(sent)
    dt.shortcutNoConnection = connCount === connS && shellCount === shellS
    dt.shortcutHints = dt.hintMain === 'Ctrl+Shift+D' && dt.hintDetached === 'Ctrl+Shift+D' && dt.hintNotOnNew
    dt.shortcutOk = dt.shortcutOut && dt.shortcutBack && dt.shortcutNotSent && dt.shortcutNoConnection && dt.shortcutHints

    dt.ok = !!(dt.shortcutOk && dt.menuOk && dt.burstDuringMove && dt.windows && dt.mainTabGone && dt.noNewConnection && dt.firstLine && dt.lastLine && dt.numberedOnce && dt.burstOnce && dt.greeting &&
      dt.uiOk && dt.resized && dt.typed && dt.echo && dt.outputOnlyThere && dt.menuDetachedOk && dt.closesItself && dt.backScrollback && dt.backHasLater && dt.outputBack &&
      dt.typedBack && dt.secondWindow && dt.closeMovesBack && dt.typedAfterClose && dt.noNewConnectionEnd)
  } catch (err) {
    dt.error = err.message
    dt.windowsLeft = tabWindows().length
    for (const w of tabWindows()) if (w !== win) w.destroy()
  }
  // Leave things as found: the test tab closed, the old tab focused.
  try {
    if ((await qTabs()) > dTabs0) {
      await js(`document.querySelector('.tab.active button').click()`)
      await waitFor(async () => (await qTabs()) === dTabs0, 5000, 'detach test tab closed')
    }
    await js(`document.querySelectorAll('.tab')[${dKeepActive}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  } catch (err) {
    dt.cleanupError = err.message
    dt.ok = false
  }
  dialog.showMessageBox = dPrevBox
  await sleep(300)
  sessionId = dKeepSession
  shellStream = dKeepShell

  const tw = await js(`(() => { const r = document.querySelector('.term.active .term-wrap').getBoundingClientRect(); return { x: r.x + 200, y: r.y + 120 } })()`)
  await js(`document.querySelector('.term.active .xterm-screen').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: ${tw.x}, clientY: ${tw.y} }))`)
  ui.menu = await js(`[...document.querySelectorAll('.menu button .label')].map(e => e.textContent).join('|')`)
  ui.menuOk = ui.menu.includes('Copy') && ui.menu.includes('Paste') && ui.menu.includes('Full screen') && ui.menu.includes('Settings')
  ui.ok = ui.f1ok && ui.fontGrew && ui.fontBack && ui.hostsHidden && ui.hostsShown && ui.folders === 'Lab>Build' && ui.folderCollapses && ui.fullScreen && ui.fullScreenHidesHosts && ui.fullScreenKey.ok && ui.newFolder.ok && ui.hostTools.ok && ui.folderMove.ok && ui.mobaImport.ok && ui.mrng.ok && ui.profiles.ok && ui.hostColors.ok && ui.quick.ok && ui.find.ok && ui.termTools.ok && ui.menuOk && ui.split.ok && ui.forward.ok && ui.remoteOpen.ok && ui.logging.ok && ui.detach.ok && ui.macro.ok && ui.multi.ok && ui.afterLogin.ok && ui.colors.ok && ui.colors.detached?.ok === true && ui.font.ok && ui.chromeSize.ok && ui.chromeSize.detached?.ok === true && ui.tabTitle.ok && ui.focusSwitch.ok && ui.focusSwitch.detached?.ok === true && ui.resize.ok && ui.fileSort.ok && ui.panelColors.ok && ui.dock.ok && ui.dock.detached?.ok === true && ui.local.ok

  // ---- Timers, end: the detached window's check ran in the detach section. The event log must hold no timer text.
  try {
    const eventText = JSON.stringify(await js(`window.api.eventLog()`))
    const logFiles = fs.existsSync(path.join(profile, 'logs')) ? fs.readdirSync(path.join(profile, 'logs')).map((n) => fs.readFileSync(path.join(profile, 'logs', n), 'utf8')).join('\n') : ''
    const texts = ['JIRA-123', 'Tea is ready', 'Focus block', 'Probe ring', 'reopened', 'Smoke stopwatch A', 'Smoke meeting', 'Smoke review', 'Smoke secret words', 'Smoke after failure']
    tm.logPrivate = texts.every((t) => !eventText.includes(t) && !logFiles.includes(t))
    tm.logNeutral = (await js(`window.api.eventLog()`)).filter((e) => e.source === 'timer').length > 0
    tm.stoppedAll = flashCalls.at(-1) === false
    // The timesheet: descriptions are in the timesheet files only; the event log has neutral lines with file names; the real Documents folder was not touched.
    const events = await js(`window.api.eventLog()`)
    ts.logNeutral = events.some((e) => e.source === 'timesheet' && e.message.includes(ts.weekFileName ?? 'week'))
    ts.logPrivate = tm.logPrivate
    ts.realUntouched = JSON.stringify(realTimesheetList()) === JSON.stringify(realTimesheetBefore)
    ts.realBefore = realTimesheetBefore
    await tmDeleteAll()
    // The saved list has no timer text left either (deleted), and nothing is left running.
    tm.cleaned = (JSON.parse(fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8')).timers ?? []).length === 0 && (await tmChip()).hidden
  } catch (err) {
    tm.error = (tm.error ? tm.error + '; ' : '') + err.message
  }
  tm.ok = !!(!tm.error && tm.toolbar && tm.counts && tm.startedShown && tm.pauseStops && tm.hiddenWhenPaused && tm.resumes && tm.chipStopwatch && tm.saved && tm.inlineError && tm.inlineError2 &&
    tm.chipPicksCountdown && tm.notification && tm.flashOn && tm.beep && tm.chipRinging && tm.rowRinging && tm.ringButtons?.join('|') === 'Dismiss|Snooze 5 min|Delete' && tm.chipOpensPanel &&
    tm.snoozeSilences && tm.ringsAgain && tm.dismissSilences && tm.doneButtons?.[0] === 'Start' && tm.chipBack && tm.restartLength && tm.notRungWhenCancelled &&
    tm.pomodoroNote && tm.pomodoroButtons?.join('|') === 'Start break|Stop|Lengths|Delete' && tm.waitsForUser && tm.pomodoroChip && tm.breakPhase && tm.workNext && tm.round2 && tm.stopped &&
    tm.lengthsEditor === 3 && tm.lengthsError && tm.onlyStopwatch && tm.noRingLeft && tm.detached?.ok && tm.logPrivate && tm.logNeutral && tm.stoppedAll && tm.cleaned)
  ui.ok = ui.ok && tm.ok
  ts.ok = !!(!ts.error && ts.timersLogged && ts.segmentSaved && ts.defaultFolderIsTemp && ts.reminderShown && ts.reminderWeekSaved && ts.settingsDefaults && ts.placeholder && ts.folderSet && ts.reminderSettingsKept &&
    ts.settingsOpen && ts.weekDefault && ts.askNew && ts.countdownNoDescription && ts.mainRefuses && ts.header && ts.stopwatchLine && ts.crlf && ts.weekNameShape && ts.askRow && ts.secondSegment &&
    ts.entryDateDefault && ts.entryErrorsShown && ts.entryConfirmed && ts.entryLine && ts.fieldsCleared && ts.entriesOk && ts.handEditKept && ts.summaryRows && ts.summaryTotals && ts.summaryMalformed &&
    ts.summaryDayColumn && ts.summaryClipboard && ts.summaryFile && ts.summarySaved && ts.copyButton && ts.folderButtons && ts.lastWeek && ts.reminderClick && ts.failInline && ts.failToast &&
    ts.failWarn && ts.stillAlive && ts.recovered && ts.logNeutral && ts.logPrivate && ts.realUntouched)
  ui.ok = ui.ok && ts.ok

  // ---- Alarm pop-up: a small always-on-top window that shows the ringing timers (src/main/windows.ts, src/renderer/alarm.html).
  // Nothing is shown outside the app's own windows: notifications are recorded and the beep is muted as in the timers section.
  const al = (ui.alarm = { ok: false })
  const alWin = () => BrowserWindow.getAllWindows().find(isAlarm)
  const alRun = (w, code) => w.webContents.executeJavaScript(code, true)
  const alInfo = (w) =>
    alRun(w, `({ rows: [...document.querySelectorAll('.row')].map(r => ({ what: r.querySelector('.what').textContent, detail: r.querySelector('.detail').textContent, buttons: [...r.querySelectorAll('button')].map(b => b.textContent) })),
      allButtons: [...document.querySelectorAll('button')].map(b => b.textContent), open: document.querySelector('#open').textContent, title: document.querySelector('#strip').textContent, anim: document.querySelector('.row') ? getComputedStyle(document.querySelector('.row')).animationName : '' })`)
  const alWaitRows = async (n, what) => {
    await waitFor(async () => {
      const w = alWin()
      return !!w && w.isVisible() && (await alInfo(w).catch(() => ({ rows: [] }))).rows.length === n
    }, 10000, what)
    return alWin()
  }
  const alGone = (what) => waitFor(() => !alWin(), 5000, what)
  const alClick = (w, label, row = 0) =>
    alRun(w, `(() => { const r = document.querySelectorAll('.row')[${row}]; const b = r && [...r.querySelectorAll('button')].find(x => x.textContent === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true })()`)
  const alAdd = (spec) => js(`window.api.timersAdd(${JSON.stringify(spec)})`)
  const alTimers = async () => (await js(`window.api.timersList()`)).timers
  const alState = async (desc) => (await alTimers()).find((t) => t.description === desc)?.state ?? null
  const alStopped = () => flashCalls.at(-1) === false
  const alNotes = () => globalThis.__termbridgeNotifications ?? []
  const alBeeps = () => js(`({ n: Number(document.body.dataset.timerBeeps ?? 0), on: document.body.dataset.timerBeeping })`)
  const alShot = async (w, name) => {
    if (!process.env.SMOKE_SHOTS) return
    fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
    fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, `${name}.png`), (await w.webContents.capturePage()).toPNG())
  }
  const alStored = () => JSON.parse(fs.readFileSync(path.join(profile, 'hosts.json'), 'utf8'))
  try {
    for (const t of await alTimers()) await js(`window.api.timersAct(${JSON.stringify(t.id)}, 'delete')`)
    al.defaultOn = await js(`document.querySelector('#settings-form').elements.namedItem('timerPopup').checked === true`)
    al.noneAtStart = !alWin()

    // 1. A countdown of 2 s: the pop-up appears, on top, without the focus, with the description and the right buttons.
    const flash0 = flashCalls.length
    await alAdd({ kind: 'countdown', description: 'Alarm tea', countdown: '2s' })
    let w = await alWaitRows(1, 'alarm window for the countdown')
    const b = w.getBounds()
    const area = screen.getDisplayMatching(win.getBounds()).workArea
    al.visible = w.isVisible()
    al.onTop = w.isAlwaysOnTop()
    al.notFocused = !w.isFocused()
    al.fixedInfo = { resizable: w.isResizable(), minimizable: w.isMinimizable(), maximizable: w.isMaximizable(), width: b.width, content: w.getContentBounds().width }
    al.fixed = !w.isResizable() && !w.isMinimizable() && Math.abs(b.width - 400) <= 4
    al.centred = Math.abs(b.x + b.width / 2 - (area.x + area.width / 2)) <= 2 && Math.abs(b.y - (area.y + area.height * 0.2)) <= 2
    al.inTaskbarList = w.getTitle() === 'TermBridge'
    let info = await alInfo(w)
    al.row = info.rows[0].what === 'Alarm tea' && info.rows[0].detail === 'Countdown finished'
    al.buttons = info.rows[0].buttons.join('|') === 'Dismiss|Snooze 5 min'
    al.noCloseButton = info.allButtons.join('|') === 'Dismiss|Snooze 5 min|Open timers' && info.title.includes('TermBridge timer')
    al.highlight = info.anim === 'pulse' || (await js(`window.matchMedia('(prefers-reduced-motion: reduce)').matches`)) === true
    al.flashed = flashCalls.slice(flash0).includes(true)
    // Esc and a close request (Alt+F4) do nothing.
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    w.close()
    await sleep(400)
    al.stays = alWin() === w && !w.isDestroyed() && w.isVisible()
    al.firstHeight = w.getBounds().height
    await alShot(w, 'alarm-one-row')
    // Dismiss in the pop-up: the timer is done, beep and flashing stop, the pop-up goes.
    al.clicked = await alClick(w, 'Dismiss')
    await alGone('alarm gone after Dismiss')
    al.dismissed = (await alState('Alarm tea')) === 'done' && alStopped() && (await alBeeps()).on === 'false'

    // 2. Snooze from the pop-up: it goes, and comes back on the next ring (the test snooze is 1.5 s).
    await alAdd({ kind: 'countdown', description: 'Alarm snooze', countdown: '1s' })
    w = await alWaitRows(1, 'alarm window before Snooze')
    al.snoozeClicked = await alClick(w, 'Snooze 5 min')
    await alGone('alarm gone after Snooze')
    al.snoozed = (await alState('Alarm snooze')) === 'snoozed' && alStopped()
    w = await alWaitRows(1, 'alarm window back after the snooze')
    al.backAfterSnooze = (await alState('Alarm snooze')) === 'ringing' && w.isAlwaysOnTop() && !w.isFocused()
    await alClick(w, 'Dismiss')
    await alGone('alarm gone after the second Dismiss')

    // 3. A Pomodoro with tiny lengths: "Start break" in the pop-up starts the break; the end of the break rings it again.
    await alAdd({ kind: 'pomodoro', description: 'Alarm pomodoro', work: '2s', break: '1s', long: '1s' })
    w = await alWaitRows(1, 'alarm window for the Pomodoro')
    info = await alInfo(w)
    al.pomodoroRow = info.rows[0].what === 'Alarm pomodoro' && info.rows[0].detail === 'Pomodoro: round 1 done, time for a break' && info.rows[0].buttons.join('|') === 'Start break|Stop'
    await alClick(w, 'Start break')
    await alGone('alarm gone after Start break')
    const pomo = (await alTimers()).find((t) => t.description === 'Alarm pomodoro')
    al.breakStarted = pomo?.state === 'running' && pomo.phase === 'break'
    w = await alWaitRows(1, 'alarm window at the end of the break')
    info = await alInfo(w)
    al.workRow = info.rows[0].detail === 'Break over, time to work' && info.rows[0].buttons.join('|') === 'Start work|Stop'
    await alClick(w, 'Stop')
    await alGone('alarm gone after Stop')
    al.pomodoroStopped = (await alState('Alarm pomodoro')) === 'idle'

    // 4. Two at once: two rows, a taller window, "Open timers" shows the panel. The tab menu does not offer the pop-up as a window.
    await alAdd({ kind: 'countdown', description: 'Alarm one', countdown: '1s' })
    await alAdd({ kind: 'countdown', description: 'Alarm two', countdown: '1s' })
    w = await alWaitRows(2, 'alarm window with two rows')
    info = await alInfo(w)
    al.twoRows = info.rows.map((r) => r.what).sort().join('|') === 'Alarm one|Alarm two'
    await waitFor(() => w.getBounds().height > al.firstHeight, 3000, 'taller window for two rows').then(() => (al.taller = true), () => (al.taller = false))
    await js(`document.querySelectorAll('.tab')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }))`)
    await sleep(300)
    const labels = await js(`[...document.querySelectorAll('.menu button .label')].map(e => e.textContent)`)
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await sleep(150)
    al.windowList = labels.includes('Move to new window') && !labels.some((l) => /^Move to (window|main)/.test(l))
    al.tabWindowsOnly = tabWindows().length === 1 && BrowserWindow.getAllWindows().length === 2
    await alShot(w, 'alarm-two-rows')
    await alRun(w, `document.querySelector('#open').click()`)
    await waitFor(() => js(`document.querySelector('#timers-dialog').open`), 3000, 'Open timers').then(() => (al.openTimers = true), () => (al.openTimers = false))
    // Dismiss one in the main window's panel: the pop-up keeps one row; the other: it goes.
    const panelClick = (desc, label) =>
      js(`(() => { const r = [...document.querySelectorAll('#tm-list .tm-row')].find(x => x.querySelector('.tm-desc').value === ${JSON.stringify(desc)}); const b = r && [...r.querySelectorAll('.tm-buttons button')].find(x => x.textContent === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true })()`)
    al.panelDismiss1 = await panelClick('Alarm one', 'Dismiss')
    await alWaitRows(1, 'one row left after dismissing in the panel')
    al.oneLeft = (await alInfo(alWin())).rows[0].what === 'Alarm two' && !alStopped()
    al.panelDismiss2 = await panelClick('Alarm two', 'Dismiss')
    await alGone('alarm gone after dismissing in the panel')
    al.panelClosesIt = alStopped() && (await alBeeps()).on === 'false'
    await js(`document.querySelector('#tm-close').click()`)

    // 5. Setting off: no pop-up, but the notification, the beep and the flashing stay as before.
    await setSetting('timerPopup', false)
    await waitFor(() => alStored().settings?.alarmPopup === false, 3000, 'setting saved by the main process')
    al.settingSaved = true
    const n0 = alNotes().length
    const beeps0 = (await alBeeps()).n
    await alAdd({ kind: 'countdown', description: 'Alarm quiet', countdown: '1s' })
    await waitFor(() => alNotes().length > n0, 8000, 'notification with the setting off')
    await sleep(800)
    al.offNoWindow = !alWin() && (await alState('Alarm quiet')) === 'ringing'
    al.offStillRings = alNotes()[n0].body === 'Alarm quiet' && (await alBeeps()).n > beeps0 && (await alBeeps()).on === 'true' && flashCalls.at(-1) === true
    await js(`window.api.timersAct(${JSON.stringify((await alTimers()).find((t) => t.description === 'Alarm quiet').id)}, 'dismiss')`)
    await setSetting('timerPopup', true)
    await waitFor(() => alStored().settings?.alarmPopup === true, 3000, 'setting saved again')
    al.settingBack = true

    // 6. The event log holds no descriptions.
    const eventText = JSON.stringify(await js(`window.api.eventLog()`))
    const logDir = path.join(profile, 'logs')
    const logFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).map((n) => fs.readFileSync(path.join(logDir, n), 'utf8')).join('\n') : ''
    al.logPrivate = ['Alarm tea', 'Alarm snooze', 'Alarm pomodoro', 'Alarm one', 'Alarm two', 'Alarm quiet'].every((t) => !eventText.includes(t) && !logFiles.includes(t))
    for (const t of await alTimers()) await js(`window.api.timersAct(${JSON.stringify(t.id)}, 'delete')`)
    al.cleaned = !alWin() && tabWindows().length === 1 && alStopped()
  } catch (err) {
    al.error = err.message
    for (const x of BrowserWindow.getAllWindows()) if (isAlarm(x)) x.destroy()
  }
  al.ok = !!(!al.error && al.defaultOn && al.noneAtStart && al.visible && al.onTop && al.notFocused && al.fixed && al.centred && al.inTaskbarList && al.row && al.buttons && al.noCloseButton &&
    al.highlight && al.flashed && al.stays && al.clicked && al.dismissed && al.snoozeClicked && al.snoozed && al.backAfterSnooze && al.pomodoroRow && al.breakStarted && al.workRow &&
    al.pomodoroStopped && al.twoRows && al.taller && al.windowList && al.tabWindowsOnly && al.openTimers && al.panelDismiss1 && al.oneLeft && al.panelDismiss2 && al.panelClosesIt &&
    al.settingSaved && al.offNoWindow && al.offStillRings && al.settingBack && al.logPrivate && al.cleaned)
  ui.ok = ui.ok && al.ok

  const shot = process.env.SMOKE_SCREENSHOT
  if (shot) {
    fs.writeFileSync(shot, (await wc.capturePage()).toPNG())
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    await js(`document.querySelector('#open-settings').click()`)
    await sleep(300)
    fs.writeFileSync(shot.replace(/\.png$/, '-settings.png'), (await wc.capturePage()).toPNG())
  }

  // Closing the session that owns a forward must stop its listener. The first session was
  // closed in the split-view section, so check with a fresh one that is still open.
  fw.firstStoppedWithTab = !(await canConnect(P))
  await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'smoke box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await waitFor(async () => (await js(`document.querySelector('.tab.active .dot.connected') !== null`)), 30000, 'fresh connected tab')
  const lastSession = sessionId
  const S = await freePort()
  fw.fresh = await js(`window.api.forwardLocal(${JSON.stringify(lastSession)}, ${S})`)
  fw.listeningBeforeClose = await canConnect(S)
  await js(`window.api.close(${JSON.stringify(lastSession)})`)
  await sleep(500)
  fw.listeningAfterClose = await canConnect(S)
  // The host-key box must not be cut off by the handshake timer, and a late answer must not crash ssh2 once the
  // connection is gone. The test timer is short (TERMBRIDGE_TEST_READY_TIMEOUT) and the box answers late. "localhost"
  // stands for the same fake server under a name whose key was never trusted (the page cannot forget 127.0.0.1's).
  const hk = (ui.hostKey = { ok: false })
  const hkRejections = []
  const onRejection = (reason) => hkRejections.push(String(reason && reason.stack ? reason.stack : reason))
  process.on('unhandledRejection', onRejection)
  const hkPrevBox = dialog.showMessageBox
  const hkBoxes = []
  let hkDelay = 0
  const hkKeep = { session: sessionId, shell: shellStream, tabs: await qTabs() }
  process.env.TERMBRIDGE_TEST_READY_TIMEOUT = '1500'
  dialog.showMessageBox = async (...a) => {
    const opts = a.at(-1)
    if (opts.title !== 'Unknown host key') return hkPrevBox(...a)
    const box = { aborted: false, answered: false }
    hkBoxes.push(box)
    await new Promise((resolve) => {
      setTimeout(resolve, hkDelay)
      opts.signal?.addEventListener('abort', () => { box.aborted = true; resolve() }, { once: true })
    })
    box.answered = true
    return { response: box.aborted ? 1 : 0 }
  }
  try {
    await js(`window.api.saveHost({name:'hk box',host:'localhost',port:${PORT},username:'tester',authType:'password',x11:false,password:'secret'})`)
    wc.send('data:changed')
    await sleep(400)
    const hkTab = async (what) => {
      const n = await qTabs()
      await js(`(${rowOf('hk box')}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await waitFor(async () => (await qTabs()) === n + 1, 5000, what + ' tab')
    }
    // Case 1: the server drops the connection while the box is open. The box closes by itself, nothing is trusted.
    hkDelay = 8000
    const conn0 = connCount
    await hkTab('host-key drop')
    await waitFor(() => connCount > conn0 && hkBoxes.length === 1, 10000, 'host-key box (drop case)')
    await sleep(500)
    lastClient.end()
    await waitFor(() => hkBoxes[0].aborted, 5000, 'host-key box closed by the dropped connection')
    await sleep(700)
    hk.dropClosesBox = hkBoxes[0].aborted && hkBoxes[0].answered
    hk.dropNotConnected = !(await lastTabConnected())
    await closeLastTab()
    // Case 2: the box is answered after the handshake timer would have fired: the tab still connects.
    hkDelay = 2500
    await hkTab('host-key late answer')
    await waitFor(() => hkBoxes.length === 2, 10000, 'host-key box (late case)')
    hk.askedAgain = hkBoxes.length === 2 // the dropped attempt trusted nothing
    await waitFor(lastTabConnected, 20000, 'late host-key answer connects')
    hk.lateConnects = await lastTabConnected()
    await sleep(800)
    await closeLastTab()
    // Nothing crashed, and the event log says nothing about it either (and holds no secrets).
    const hkEvents = JSON.stringify(await js(`window.api.eventLog()`))
    hk.noRejection = hkRejections.length === 0
    hk.noDestructInLog = !/_destruct|unhandled/i.test(hkEvents)
    hk.logHasAnswer = /Session \d+: new host key trusted \(port 22022\)/.test(hkEvents) && !/localhost:22022|SHA256:/.test(hkEvents)
    hk.logIgnoredNothingSecret = !/secret/i.test(hkEvents)
    hk.rejections = hkRejections.slice(0, 2)
    hk.ok = hk.dropClosesBox && hk.dropNotConnected && hk.askedAgain && hk.lateConnects && hk.noRejection && hk.noDestructInLog && hk.logHasAnswer && hk.logIgnoredNothingSecret
  } finally {
    dialog.showMessageBox = hkPrevBox
    delete process.env.TERMBRIDGE_TEST_READY_TIMEOUT
    process.off('unhandledRejection', onRejection)
    const hkHost = await hostInfo('hk box')
    if (hkHost) await js(`window.api.deleteHost(${JSON.stringify(hkHost.id)})`)
    wc.send('data:changed')
    await sleep(400)
    while ((await qTabs()) > hkKeep.tabs) await closeLastTab()
    shellStream = hkKeep.shell
    sessionId = hkKeep.session
  }
  hk.cleaned = (await qTabs()) === hkKeep.tabs && !(await hostInfo('hk box'))
  hk.ok = hk.ok && hk.cleaned
  ui.ok = ui.ok && hk.ok

  // About TermBridge: from the right-click menu and from the Settings dialog. The box is the recording stub's (the answer is chosen
  // by `abNext`), and nothing may open a mail client or a browser: openExternal is recorded.
  const ab = (ui.about = { ok: false })
  const abBoxes = []
  const abPrevBox = dialog.showMessageBox
  let abNext = 0
  dialog.showMessageBox = async (...a) => {
    const o = a.at(-1)
    if (o.title !== 'About TermBridge') return abPrevBox(...a)
    abBoxes.push(o)
    return { response: abNext }
  }
  const electronShell = require('electron').shell
  const abPrevOpen = electronShell.openExternal
  const abOpened = []
  electronShell.openExternal = async (u) => void abOpened.push(u)
  const abText = () => js(`(() => { const d = document.querySelector('#text-dialog'); return { open: d.open, title: document.querySelector('#text-title').textContent, text: document.querySelector('#text-body').textContent, children: document.querySelector('#text-body').children.length } })()`)
  const abCloseText = async () => {
    await js(`document.querySelector('#text-close').click()`)
    await sleep(200)
  }
  try {
    await openTermMenu()
    const abLabels = await menuLabels()
    ab.lastItem = abLabels.at(-1)
    ab.hasUpdatesItem = abLabels.at(-2) === 'Check for updates…'
    ab.clicked = await clickMenu('About TermBridge')
    await waitFor(() => abBoxes.length === 1, 5000, 'About box from the menu')
    const b = abBoxes[0]
    ab.title = b.title
    ab.message = b.message
    ab.shape = b.type === 'info' && JSON.stringify(b.buttons) === JSON.stringify(['OK', 'Licence…', 'Third-party licences…', 'Ask for a licence', 'Licence text online']) && b.defaultId === 0 && b.cancelId === 0
    ab.hasVersion = b.message === `TermBridge ${app.getVersion()}`
    ab.hasLicence = b.detail.includes('Licensed under the PolyForm Shield License 1.0.0') && b.detail.includes('free to use, including at work') && b.detail.includes('To sell it or build a competing product, ask for a separate licence.') && b.detail.includes('https://github.com/sathishj3257/termbridge/issues') && b.detail.includes('https://polyformproject.org/licenses/shield/1.0.0')
    ab.hasElectron = b.detail.includes(`Electron ${process.versions.electron}`) && b.detail.startsWith('SSH, SFTP, VNC and RDP sessions in tabs')
    ab.noEmail = !/@gmail|mailto|Email the author|Contact:/i.test(JSON.stringify(b))
    await js(`document.querySelector('#settings-about').click()`)
    await waitFor(() => abBoxes.length === 2, 5000, 'About box from Settings')
    ab.fromSettings = abBoxes[1].title === 'About TermBridge' && abBoxes[1].message === b.message
    await sleep(300)
    ab.nothingOpenedByOK = abOpened.length === 0 && !(await abText()).open
    // The buttons: Licence… shows LICENSE.md as plain text, Third-party licences… the generated file, the other two open the links.
    const licenceFile = fs.readFileSync(path.join(__dirname, '..', 'LICENSE.md'), 'utf8').replace(/\r\n?/g, '\n').trim()
    abNext = 1
    await js(`window.api.about()`)
    await waitFor(async () => (await abText()).open, 5000, 'licence text')
    const lic = await abText()
    ab.licenceText = lic.title === 'TermBridge licence' && lic.text.replace(/\r\n?/g, '\n').trim() === licenceFile && lic.text.includes('PolyForm Shield License 1.0.0') && lic.children === 0
    await shot_about('about-licence')
    await abCloseText()
    abNext = 2
    await js(`window.api.about()`)
    await waitFor(async () => (await abText()).open, 5000, 'third-party licence text')
    const tp = await abText()
    ab.thirdPartyText = tp.title === 'Third-party licences' && ['@xterm/xterm', 'ssh2', '@novnc/novnc', '@noble/hashes', 'Electron', 'VcXsrv', 'https://sourceforge.net/projects/vcxsrv/'].every((x) => tp.text.includes(x)) && tp.children === 0
    await abCloseText()
    abNext = 3
    await js(`window.api.about()`)
    await waitFor(() => abOpened.length === 1, 5000, 'issues link')
    abNext = 4
    await js(`window.api.about()`)
    await waitFor(() => abOpened.length === 2, 5000, 'licence link')
    ab.links = abOpened[0] === 'https://github.com/sathishj3257/termbridge/issues' && abOpened[1] === 'https://polyformproject.org/licenses/shield/1.0.0'
    abNext = 0
    ab.ok = ab.lastItem === 'About TermBridge' && ab.hasUpdatesItem && ab.clicked && ab.title === 'About TermBridge' && ab.shape && ab.hasVersion && ab.hasLicence && ab.hasElectron && ab.noEmail && ab.fromSettings && ab.nothingOpenedByOK && ab.licenceText && ab.thirdPartyText && ab.links
  } finally {
    dialog.showMessageBox = abPrevBox
    electronShell.openExternal = abPrevOpen
  }
  ui.ok = ui.ok && ab.ok
  async function shot_about(name) {
    const dir = process.env.TERMBRIDGE_TEST_SHOTS
    if (!dir) return
    wc.invalidate()
    await sleep(600)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${name}.png`), (await wc.capturePage()).toPNG())
  }

  // The command palette (0.24.0) and "Check for updates" (0.24.0): scripts/palette-section.cjs.
  const palKeepSession = sessionId
  ui.palette = await require('./palette-section.cjs').palette({ wc, win, js, waitFor, sleep, fs, path, os, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS, PORT, shells })
  ui.ok = ui.ok && ui.palette.ok
  ui.updates = await require('./palette-section.cjs').updates({ wc, win, js, waitFor, sleep, fs, path, os, shotDir: process.env.TERMBRIDGE_TEST_SHOTS, upd, version: app.getVersion() })
  ui.ok = ui.ok && ui.updates.ok
  sessionId = palKeepSession

  // The file panel follows the terminal's folder (0.27.0): scripts/follow-terminal-section.cjs (its own fake SSH server).
  const flKeepSession = sessionId
  ui.followTerminal = await require('./follow-terminal-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, os, profile, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
  ui.ok = ui.ok && !!ui.followTerminal.ok
  sessionId = flKeepSession

  // Clickable links and file paths in terminals (0.30.0): scripts/links-section.cjs (its own fake SSH server).
  const lkKeepSession = sessionId
  ui.links = await require('./links-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, os, profile, shotDir: process.env.TERMBRIDGE_TEST_SHOTS, lastCopy: () => lastCopy, resetCopy: () => (lastCopy = null) })
  ui.ok = ui.ok && !!ui.links.ok
  sessionId = lkKeepSession

  // Telnet tabs (0.25.0) and COM port tabs (0.25.0, loopback only: no real port is opened): scripts/telnet-serial-section.cjs.
  const tnKeepSession = sessionId
  ui.telnet = await require('./telnet-serial-section.cjs').telnet({ wc, win, js, waitFor, sleep, fs, path, os, profile, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
  ui.ok = ui.ok && ui.telnet.ok
  ui.serial = await require('./telnet-serial-section.cjs').serial({ wc, win, js, waitFor, sleep, fs, path, os, profile, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
  ui.ok = ui.ok && ui.serial.ok
  sessionId = tnKeepSession

  // Session restore. Starts the app again and again (scripts/restore-phase.cjs, one launch per phase, one throwaway profile
  // that lives in a temp folder), because what is tested is what survives a restart: the record in session.json, the offer
  // bar, ignoring it, Reopen (windows, split, panes, one connection at a time, folders, file panel), a deleted host,
  // "No", "Reopen them" with typing before the folder is set, and "Don't reopen". The real profile is never touched.
  const rs = (ui.restore = { ok: false })
  const rsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-restore-'))
  const rsFile = path.join(rsDir, 'profile', 'session.json')
  const rsPhase = (name, extra = {}) =>
    new Promise((resolve) => {
      const env = { ...process.env, TB_PHASE: name, TB_DIR: rsDir, TB_PORT: '22023', ...extra }
      delete env.ELECTRON_RUN_AS_NODE
      const child = spawn(process.execPath, [path.join(__dirname, 'restore-phase.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (err += d))
      const killer = setTimeout(() => child.kill(), 150000)
      child.on('exit', (code) => {
        clearTimeout(killer)
        const line = out.split('\n').find((l) => l.startsWith('PHASE-RESULT '))
        let r
        try {
          r = JSON.parse(line.slice('PHASE-RESULT '.length))
        } catch {
          r = { error: `no result (exit ${code})`, stderr: err.slice(-600) }
        }
        r.exitCode = code
        resolve(r)
      })
    })
  const rsRecord = () => {
    try {
      return JSON.parse(fs.readFileSync(rsFile, 'utf8'))
    } catch {
      return null
    }
  }
  const rsTabs = (r) => (r ? r.windows.reduce((n, w) => n + w.tabs.length, 0) : -1)
  const OFFER3 = "Reopen 3 tabs from last time? (1 quick-connect tab can't be reopened.)"
  try {
    // 1. A session with two windows, a split, a file panel, folders and a quick-connect tab; then quit.
    const s1 = (rs.seed = await rsPhase('seed'))
    const rec1 = rsRecord()
    const main1 = rec1?.windows.find((w) => w.main)
    const det1 = rec1?.windows.find((w) => !w.main)
    rs.seedOk = s1.ok === true && s1.exitCode === 0 && s1.barBefore === true && /\/sub$/.test(s1.filesCwd) && s1.detachItem === true && s1.movedKeepsTitle === true && s1.expect.split.includes('split-cols2') && s1.expect.active === 'rs-gone' && JSON.stringify(s1.expect.panes) === '["rs-gone","rs-a"]'
    // Quitting did not empty it, and it holds no secret.
    const text1 = fs.existsSync(rsFile) ? fs.readFileSync(rsFile, 'utf8') : ''
    rs.recordKept = rsTabs(rec1) === 3 && rec1.windows.length === 2 && rec1.temporary === 1 && main1?.tabs.length === 2 && det1?.tabs.length === 1 && main1.split === 'cols2' && main1.tabs[0].files?.open === true && /\/sub$/.test(main1.tabs[0].files.cwd) && main1.tabs[0].cwd === "/home/it's" && det1.tabs[0].cwd === '/tmp/a b' && det1.tabs[0].title === 'Detached B' && main1.tabs[0].title === undefined && main1.active === 1 && JSON.stringify(main1.shown) === '[1,0]'
    rs.recordClean = !/secret|tester|password|passphrase|127\.0\.0\.1|rs shell ready/i.test(text1)
    rs.recordShape = rec1 && Object.keys(rec1).sort().join() === 'temporary,version,windows' && Object.keys(main1.tabs[0]).sort().join() === 'cwd,files,hostId,protocol'
    // 2. Ignore the bar and quit: the file is byte for byte the same. Nothing was connected.
    const bytes1 = fs.readFileSync(rsFile)
    const s2 = (rs.ignore = await rsPhase('ignore'))
    rs.ignoreOk = s2.ok === true && s2.exitCode === 0 && s2.bar.hidden === false && s2.bar.text === OFFER3 && s2.connections === 0 && s2.windows === 1 && s2.tabs === 0 && s2.mainAtSavedBounds === true
    rs.ignoreKeepsFile = fs.readFileSync(rsFile).equals(bytes1)
    rs.settings = s2.setting === 'ask' && s2.options === "ask=Ask to reopen last tabs|always=Reopen them|never=Don't reopen" && s2.lineOk === true && s2.copyOk === true && s2.copiedText === 'Copied'
    // 3. Relaunch: the offer is still there. Reopen.
    const s3 = (rs.reopen = await rsPhase('reopen'))
    rs.offeredAgain = s3.ok === true && s3.bar?.text === OFFER3 && s3.noConnectionBeforeClick === true
    rs.reopenOk = s3.exitCode === 0 && s3.barHidden === true && s3.waitingMessage === true && JSON.stringify(s3.mainTabs) === '["rs-a","rs-gone"]' && JSON.stringify(s3.detachedTabs) === '["Detached B"]' && s3.detachedAtSavedBounds === true && s3.mainAtSavedBounds === true
    rs.reopenLayout = s3.splitOk === true && s3.panesOk === true
    rs.oneAtATime = s3.oneAtATime === true
    rs.folders = s3.cdA === true && s3.cdB === true && s3.noCdForC === true && /\/sub$/.test(s3.filesPanel ?? '')
    rs.notInMacro = s3.recordingStarted === true && s3.recordingStopped === true && s3.noRecordedSteps === true
    // Dragged sizes: dragged with the mouse, in the record, back after a restart (widths and file order from the settings, the line between panes from the record).
    rs.sizes = s1.sizesDragged === true && main1?.sizes !== undefined && Math.abs(main1.sizes.col - s1.sizes.col) < 0.002 && s3.sizesKeptOk === true && s3.sizesReset === true && s3.splitSizesOk === true
    rs.log = JSON.stringify(s3.eventLine) === '["Reopened 3 tabs from last session"]' && s3.noPathInLog === true
    // 4. A host was deleted since: its tab is skipped. Opening a tab leaves the bar; "No" forgets the record.
    const hostsFile = path.join(rsDir, 'profile', 'hosts.json')
    const hostsData = JSON.parse(fs.readFileSync(hostsFile, 'utf8'))
    hostsData.hosts = hostsData.hosts.filter((h) => h.name !== 'rs-gone')
    fs.writeFileSync(hostsFile, JSON.stringify(hostsData))
    const s4 = (rs.no = await rsPhase('no'))
    rs.deletedHostSkipped = s4.ok === true && s4.bar?.text === 'Reopen 2 tabs from last time?'
    rs.noOk = s4.exitCode === 0 && s4.barStaysAfterOpening === true && s4.barHidden === true && rsTabs(rsRecord()) === 0
    // 5. Nothing to offer now. Two tabs with folders and "Reopen them".
    const s5 = (rs.seed2 = await rsPhase('seed2'))
    rs.seed2Ok = s5.ok === true && s5.exitCode === 0 && s5.barHidden === true && rsTabs(rsRecord()) === 2
    // 6. They come back by themselves; typing first keeps a tab where it is; closing the window keeps the record.
    const s6 = (rs.always = await rsPhase('always', { TB_CHATTY: '1' }))
    rs.alwaysOk = s6.ok === true && s6.setting === 'always' && JSON.stringify(s6.tabs) === JSON.stringify(['rs-a', 'Renamed B ✓']) && /rs-b/.test(s6.tabTooltips?.[1] ?? '') && /127.0.0.1/.test(s6.tabTooltips?.[1] ?? '') && s6.barHidden === true && s6.barStillHidden === true && s6.cdSecond === true && s6.loginAfterCd === true && s6.noCdAfterTyping === true &&
      s6.tabColors?.[0]?.mark === false && s6.tabColors?.[0]?.paneVar === '' && s6.tabColors?.[1]?.mark === true && s6.tabColors?.[1]?.paneVar === '#282a36' && s6.tabColors?.[1]?.markBg === 'rgb(40, 42, 54)' && s6.tabColors?.[1]?.termBg === 'rgb(40, 42, 54)'
    rs.closeKeepsRecord = s6.exitCode === 0 && s6.recordBeforeClose === 2 && rsTabs(rsRecord()) === 2 && rsRecord().windows.find((w) => w.main).tabs[0].cwd === '/var/tmp' && rsRecord().windows.find((w) => w.main).tabs[1].title === 'Renamed B ✓' && rsRecord().windows.find((w) => w.main).tabs[1].colors?.background === '#282a36'
    // 7. "Don't reopen": nothing is opened, and the old record is dropped.
    const s7 = (rs.never = await rsPhase('never'))
    rs.neverOk = s7.ok === true && s7.exitCode === 0 && s7.barHidden === true && s7.tabs === 0 && s7.connections === 0 && s7.windows === 1 && rsTabs(rsRecord()) === 0
    rs.ok = !!(rs.seedOk && rs.recordKept && rs.recordClean && rs.recordShape && rs.ignoreOk && rs.ignoreKeepsFile && rs.settings && rs.offeredAgain && rs.reopenOk && rs.reopenLayout && rs.oneAtATime && rs.folders && rs.notInMacro && rs.sizes && rs.log && rs.deletedHostSkipped && rs.noOk && rs.seed2Ok && rs.alwaysOk && rs.closeKeepsRecord && rs.neverOk)
  } catch (err) {
    rs.error = String(err.message ?? err)
  } finally {
    try {
      fs.rmSync(rsDir, { recursive: true, force: true })
    } catch {
      // A leftover temp folder is harmless.
    }
  }
  ui.ok = ui.ok && rs.ok

  fw.stoppedAfterClose = fw.firstStoppedWithTab && fw.fresh.ok && fw.listeningBeforeClose && !fw.listeningAfterClose
  ui.ok = ui.ok && fw.stoppedAfterClose

  // Last, because it reloads the page.
  // Settings saved by 0.5.0 or older with "F11 switches full screen" off keep F11 for the host.
  fk.migrated = await js(`(() => { const k = 'termbridge.settings', keep = localStorage.getItem(k)
    const old = JSON.parse(keep); delete old.fullScreenKey; old.f11FullScreen = false; localStorage.setItem(k, JSON.stringify(old))
    return keep })()`).then(async (keep) => {
    wc.reload()
    await sleep(800)
    await waitFor(() => js('!!window.api'), 5000, 'reload')
    const v = await js(`document.querySelector('#fs-key').value`)
    await js(`localStorage.setItem('termbridge.settings', ${JSON.stringify(keep)})`)
    return v === ''
  })
  fk.ok = fk.ok && fk.migrated
  ui.ok = ui.ok && fk.ok

  // Saved sizes are read back at the next start (0.18.0): good values as they are, damaged ones clamped (page reloads, as a restart does).
  const rzKeep = await js(`localStorage.getItem('termbridge.settings')`)
  const reloadWith = async (patch) => {
    await js(`(() => { const k = 'termbridge.settings'; const s = JSON.parse(localStorage.getItem(k)); Object.assign(s, ${JSON.stringify(patch)}); localStorage.setItem(k, JSON.stringify(s)) })()`)
    wc.reload()
    await sleep(800)
    await waitFor(() => js('!!window.api'), 5000, 'reload')
    await sleep(300)
  }
  const sizeNow = () => js(`({ hosts: Math.round(document.querySelector('#sidebar').getBoundingClientRect().width), files: document.documentElement.style.getPropertyValue('--files-w'), app: document.querySelector('#app').clientWidth })`)
  await reloadWith({ hostsWidth: 333, filesWidth: 250, fileSort: 'mtime', fileSortDesc: true, splitSizes: { col: 0.3, row: 0.6, col3: [0.2, 0.7] } })
  rz.reload = await sizeNow()
  rz.reloadOk = rz.reload.hosts === 333 && rz.reload.files === '250px'
  await reloadWith({ hostsWidth: 99999, filesWidth: 10, splitSizes: { col: 5, row: 'x', col3: 7 }, fileSort: 'bogus', fileSortDesc: 'yes' })
  rz.damaged = await sizeNow()
  rz.damagedOk = Math.abs(rz.damaged.hosts - Math.round(rz.damaged.app / 2)) <= 1 && rz.damaged.files === '180px'
  await reloadWith({ hostsWidth: 'wide', filesWidth: null })
  rz.wrongType = await sizeNow()
  rz.wrongTypeOk = rz.wrongType.hosts === 240 && rz.wrongType.files === '300px'
  // Saved docks (0.20.0) are read back at the next start: a good place as it is, a damaged or off-screen one made usable.
  const dockNow = () => js(`(() => { const r = document.querySelector('#sidebar').getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), pos: getComputedStyle(document.querySelector('#sidebar')).position, right: document.body.classList.contains('hosts-right'), float: document.body.classList.contains('hosts-float'), iw: window.innerWidth, ih: window.innerHeight } })()`)
  await reloadWith({ hostsDock: 'right' })
  const dkR = await dockNow()
  await reloadWith({ hostsDock: 'float', hostsFloat: { x: 70, y: 120, width: 300, height: 350 } })
  const dkF = await dockNow()
  await reloadWith({ hostsDock: 'float', hostsFloat: { x: 99999, y: 99999, width: 300, height: 350 } })
  const dkOff = await dockNow()
  await reloadWith({ hostsDock: 'float', hostsFloat: { x: 5, y: 5, width: 3, height: 1 } })
  const dkSmall = await dockNow()
  await reloadWith({ hostsDock: 'bogus', filesDock: 7, hostsFloat: { x: 'a', y: null, width: 'wide', height: 99999 }, filesFloat: 5 })
  const dkBad = await dockNow()
  dk.reload = { dkR, dkF, dkOff, dkSmall, dkBad }
  dk.reloadOk = !!(dkR.right && !dkR.float && Math.abs(dkR.r - dkR.iw) <= 1 && dkF.float && dkF.pos === 'fixed' && dkF.l === 70 && dkF.t === 120 && dkF.w === 300 && dkF.h === 350 &&
    dkOff.float && dkOff.l >= 0 && dkOff.t >= 0 && dkOff.r <= dkOff.iw && dkOff.b <= dkOff.ih && dkOff.w === 300 && dkOff.h === 350 && dkSmall.w === 180 && dkSmall.h === 140 &&
    !dkBad.right && !dkBad.float && dkBad.l === 0 && dkBad.pos !== 'fixed')
  dk.ok = dk.ok && dk.reloadOk
  ui.ok = ui.ok && dk.reloadOk
  await js(`localStorage.setItem('termbridge.settings', ${JSON.stringify(rzKeep)})`)
  rz.reloadAll = !!(rz.reloadOk && rz.damagedOk && rz.wrongTypeOk)
  rz.ok = rz.ok && rz.reloadAll
  ui.ok = ui.ok && rz.reloadAll

  // Putting a tab in a chosen pane, and the messages for a missing, blocked or failing helper program (0.28.0): scripts/pane-section.cjs. They close every tab.
  {
    const ctx = { wc, win, js, waitFor, sleep, fs, path, os, profile, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS }
    ui.paneTarget = await require('./pane-section.cjs').panes(ctx)
    ui.helperMissing = await require('./pane-section.cjs').helpers(ctx)
    ui.ok = ui.ok && !!ui.paneTarget.ok && !!ui.helperMissing.ok
  }

  // Recording a tab as a video (0.29.0): scripts/record-section.cjs. It closes every tab it opens.
  ui.record = await require('./record-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, os, profile, PORT, shells, shotDir: process.env.TERMBRIDGE_TEST_SHOTS, realFolder: realRecordFolder })
  ui.ok = ui.ok && !!ui.record.ok

  // The current-tab highlight and the focused-pane outline (0.26.0): scripts/tab-highlight-section.cjs. Last: it reloads the page.
  ui.tabHighlight = await require('./tab-highlight-section.cjs')({ wc, win, js, waitFor, sleep, fs, path, tabWindows, shotDir: process.env.TERMBRIDGE_TEST_SHOTS })
  ui.ok = ui.ok && !!ui.tabHighlight.ok
}

run()
  .then(() => 0, (err) => {
    results.error = err.message
    return 1
  })
  .then((code) => {
    const s = results.sftp
    const ok = code === 0 && results.ctrlA && results.typed && results.copied === GREETING && results.copiedPlainDrag === GREETING && results.mouseModePlainDragCopied === null && results.mouseModePlainDragSentToApp && results.mouseModeShiftDragCopied === GREETING && results.anyModeShiftDragCopied === GREETING && results.anyModeSelectionKept && results.anyModeHoverHeld &&results.osc52Copied === 'copied by claude ✓' && results.osc52StCopied === 'second' && results.osc52ReadIgnored && results.ui?.ok && results.x11Reply === 'success' && (!s || (s.listed && s.uploaded && s.downloaded && s.deleted && s.edit?.ok))
    console.log('SMOKE ' + JSON.stringify(results, null, 2))
    console.log(ok ? 'SMOKE PASS' : 'SMOKE FAIL')
    server.close()
    updServer.close()
    app.quit() // a normal quit, so the app also shuts its X server down
  })
