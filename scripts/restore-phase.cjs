// One launch of the app for the session-restore checks (the "ui.restore" section of scripts/smoke.cjs starts this
// several times with `electron scripts/restore-phase.cjs`, each time with the same throwaway profile, to test what
// survives a restart). Never run it by hand: TB_PHASE, TB_DIR and TB_PORT come from the smoke test.
//
// Each launch runs its own small fake SSH server (so a restarted app has something to reconnect to), does what
// its phase says, prints one line "PHASE-RESULT {json}" and quits. The profile is TB_DIR\profile: never the real one.
const { app, BrowserWindow, clipboard, dialog, ipcMain, screen } = require('electron')
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { Server, utils } = require('ssh2')

const PHASE = process.env.TB_PHASE
const DIR = process.env.TB_DIR
const PORT = Number(process.env.TB_PORT)
if (!PHASE || !DIR || !PORT) throw new Error('restore-phase.cjs is started by smoke.cjs')

app.setPath('userData', path.join(DIR, 'profile'))
// Nothing here may touch the real clipboard, taskbar, notifications or editors.
const copied = []
clipboard.writeText = (text) => void copied.push(text)
BrowserWindow.prototype.flashFrame = () => {}
process.env.TERMBRIDGE_TEST_EDITOR = 'record'
process.env.TERMBRIDGE_TEST_NOTIFY = 'record'
process.env.TERMBRIDGE_TEST_MUTE = '1'

const SESSION_FILE = path.join(DIR, 'profile', 'session.json')
const SFTP_SERVER = 'C:\\Program Files\\Git\\usr\\lib\\ssh\\sftp-server.exe'
const remoteDir = path.join(DIR, 'remote')
fs.mkdirSync(path.join(remoteDir, 'sub'), { recursive: true })
// What bash's PROMPT_COMMAND line of Settings must read (kept here a second time on purpose: the test must notice a change).
const BASH_LINE = String.raw`PROMPT_COMMAND='printf "\033]7;file://%s%s\033\\" "$HOSTNAME" "$PWD"'"$` + '{PROMPT_COMMAND:+;$PROMPT_COMMAND}"'

// The same host key every launch, or the app would (rightly) refuse a "changed" key.
const keyFile = path.join(DIR, 'hostkey.pem')
if (!fs.existsSync(keyFile)) {
  let key
  do key = utils.generateKeyPairSync('ed25519')
  while (utils.parseKey(key.private) instanceof Error)
  fs.writeFileSync(keyFile, key.private)
}
const hostKey = fs.readFileSync(keyFile, 'utf8')

// ---------------------------------------------------------------- the fake server
// One entry per SSH connection, in the order they arrived. `input` is everything the shell received.
const conns = []
const AUTH_DELAY_MS = 700
const server = new Server({ hostKeys: [hostKey] }, (client) => {
  const c = { arrival: Date.now(), shellAt: 0, input: '', stream: null }
  conns.push(c)
  const index = conns.length - 1
  client.on('error', () => {})
  client.on('authentication', (ctx) => {
    if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'secret') setTimeout(() => ctx.accept(), AUTH_DELAY_MS)
    else ctx.reject(['password'])
  })
  client.on('ready', () => {
    client.on('session', (acceptSession) => {
      const session = acceptSession()
      session.on('pty', (accept) => accept && accept())
      session.on('window-change', (accept) => accept && accept())
      session.on('subsystem', (accept, reject, info) => {
        if (info.name !== 'sftp' || !fs.existsSync(SFTP_SERVER)) return reject()
        const channel = accept()
        const proc = spawn(SFTP_SERVER, [], { cwd: remoteDir, stdio: ['pipe', 'pipe', 'ignore'] })
        channel.pipe(proc.stdin)
        proc.stdout.pipe(channel)
        channel.on('close', () => proc.kill())
        proc.on('exit', () => channel.end())
      })
      session.on('exec', (accept, reject, info) => {
        if (info.command !== 'hostname') return reject()
        const stream = accept()
        stream.write('rs-host\n')
        stream.exit(0)
        stream.end()
      })
      session.on('shell', (accept) => {
        const stream = accept()
        c.stream = stream
        c.shellAt = Date.now()
        stream.write('rs shell ready\r\n$ ')
        stream.on('data', (d) => {
          c.input += d.toString('utf8')
          stream.write(d)
        })
        // A shell that keeps printing for 4 s: its tab cannot become quiet, so the test has time to type in it first.
        if (process.env.TB_CHATTY === '1' && index === 0) {
          const timer = setInterval(() => stream.write('.'), 250)
          setTimeout(() => clearInterval(timer), 4000)
          stream.on('close', () => clearInterval(timer))
        }
      })
    })
  })
})

// ---------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const q = JSON.stringify
const tabWindows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isResizable() && !/alarm\.html/.test(w.webContents.getURL()))
const detachedWindows = () => tabWindows().filter((w) => /window=detached/.test(w.webContents.getURL()))
const near = (a, b) => !!a && !!b && ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) <= 2)
const readRecord = () => {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'))
  } catch {
    return null
  }
}
const recordTabs = (r) => (r ? r.windows.reduce((n, w) => n + w.tabs.length, 0) : -1)

const result = { phase: PHASE }
let win
let wc
const js = (code) => wc.executeJavaScript(code, true)
const jsIn = (w, code) => w.webContents.executeJavaScript(code, true)

const TAB_LABELS = `[...document.querySelectorAll('#tabs .tab')].map(t => [...t.children].find(c => c.tagName === 'SPAN' && !c.className)?.textContent ?? '')`
const tabLabels = (w = win) => jsIn(w, TAB_LABELS)
const tabEl = (label) => `[...document.querySelectorAll('#tabs .tab')].find(t => [...t.children].find(c => c.tagName === 'SPAN' && !c.className)?.textContent === ${q(label)})`
const dotConnected = (label, w = win) => jsIn(w, `!!${tabEl(label)}?.querySelector('.dot.connected')`)
const openHost = (name) => js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${q(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
const clickMenu = (label, w = win) => jsIn(w, `(() => { const b = [...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === ${q(label)}); b?.click(); return !!b })()`)
const tabMenu = (label, w = win) => jsIn(w, `(() => { const t = ${tabEl(label)}; const r = t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 })) })()`)
/** "Rename tab…" from the tab's menu, answered like a user: type the title, press OK. */
async function renameTab(label, value, w = win) {
  await tabMenu(label, w)
  if (!(await clickMenu('Rename tab…', w))) throw new Error('no Rename tab item')
  await waitFor(() => jsIn(w, `!!document.querySelector('#prompt-dialog[open]')`), 5000, 'rename prompt')
  await jsIn(w, `(() => { document.querySelector('#prompt-fields input').value = ${q(value)}; document.querySelector('#prompt-form button[type=submit]').click() })()`)
  await waitFor(async () => (await tabLabels(w)).includes(value), 5000, 'the new title')
}
const barState = () => js(`(() => { const b = document.getElementById('restore-bar'); return { hidden: b.hidden, text: document.getElementById('restore-text').textContent } })()`)
const events = () => js('window.api.eventLog()')
const setRestoreSetting = (value) => js(`(() => { const f = document.getElementById('settings-form'); f.elements.namedItem('restoreTabs').value = ${q(value)}; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)

async function start() {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r))
  dialog.showMessageBox = async () => ({ response: 0 }) // trust the host key
  require('../out/main/index.js')
  await app.whenReady()
  await waitFor(() => BrowserWindow.getAllWindows().length > 0, 15000, 'window')
  win = BrowserWindow.getAllWindows()[0]
  wc = win.webContents
  await waitFor(() => !wc.isLoading(), 20000, 'page load')
  // The page's script has run to its end (it fills the line for .bashrc last but one).
  await waitFor(() => js('!!window.api && document.getElementById("osc7-line").textContent.length > 0'), 10000, 'page')
}

/** Answers the password question of a quick-connect tab the way a user would: type it, press OK. */
async function answerPassword() {
  await waitFor(() => js(`!!document.querySelector('#prompt-dialog[open]')`), 15000, 'password question')
  await js(`(() => { document.querySelector('#prompt-fields input').value = 'secret'; document.querySelector('#prompt-form button[type=submit]').click() })()`)
}

async function oneConnected(n, label) {
  await waitFor(() => conns.length >= n && conns[n - 1].stream !== null, 30000, `shell ${n}`)
  await waitFor(() => dotConnected(label), 30000, `${label} connected`)
}

// ---------------------------------------------------------------- the phases
const phases = {
  // Opens tabs in two windows, with a split, a file panel and folders reported by the shells, then quits.
  async seed() {
    for (const name of ['rs-a', 'rs-b', 'rs-gone']) {
      await js(`window.api.saveHost({ name: ${q(name)}, host: '127.0.0.1', port: ${PORT}, username: 'tester', authType: 'password', x11: false, password: 'secret' })`)
    }
    wc.reload()
    await sleep(500)
    await waitFor(() => js(`document.querySelectorAll('#hosts li.host').length === 3`), 15000, 'host list')
    result.barBefore = (await barState()).hidden // nothing to offer on the very first start

    await openHost('rs-a')
    await oneConnected(1, 'rs-a')
    // The file panel of the first tab: open, in the sub folder.
    await js(`document.querySelector('#toggle-files').click()`)
    await waitFor(() => js(`[...document.querySelectorAll('.term.active .files-list li .name')].some(e => e.textContent === 'sub/')`), 15000, 'file list')
    await js(`[...document.querySelectorAll('.term.active .files-list li')].find(li => li.querySelector('.name').textContent === 'sub/').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(() => js(`/\\/sub$/.test(document.querySelector('.term.active .files-bar input').value)`), 15000, 'sub folder')
    result.filesCwd = await js(`document.querySelector('.term.active .files-bar input').value`)

    await openHost('rs-b')
    await oneConnected(2, 'rs-b')
    await openHost('rs-gone')
    await oneConnected(3, 'rs-gone')
    // A quick-connect tab: not kept, but counted.
    await js(`(() => { const f = document.getElementById('host-filter'); f.value = 'tester@127.0.0.1:${PORT}'; f.dispatchEvent(new Event('input', { bubbles: true })); f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })()`)
    await answerPassword()
    await waitFor(() => conns.length >= 4 && conns[3].stream !== null, 30000, 'quick-connect shell')
    result.quickLabel = (await tabLabels()).at(-1)
    await waitFor(() => dotConnected(result.quickLabel), 30000, 'quick-connect tab connected')

    // The shells report their folders with OSC 7 (one with a space, one with a quote).
    conns[0].stream.write('\x1b]7;file://h/home/it%27s\x07')
    conns[1].stream.write('\x1b]7;file://h/tmp/a%20b\x07')

    // rs-b gets a title of its own and goes to a window of its own: the title must go with it (and be in the record).
    await renameTab('rs-b', 'Detached B')
    await tabMenu('Detached B')
    result.detachItem = await clickMenu('Move to new window')
    await waitFor(() => detachedWindows().length === 1, 20000, 'detached window')
    const det = detachedWindows()[0]
    await waitFor(() => dotConnected('Detached B', det), 20000, 'rs-b connected in its window')
    result.movedKeepsTitle = (await tabLabels(det)).join() === 'Detached B'
    // Split into two columns; then focus rs-gone so the panes hold [rs-gone, rs-a] (the quick-connect tab was active).
    await js(`document.getElementById('split').click()`)
    await waitFor(() => clickMenu('2 columns'), 5000, 'split menu')
    await sleep(300)
    // Dragged sizes, with the real mouse: the line between the panes, the host list, the open file panel's edge, and the file panel's order
    // (by size, biggest first). They must come back after a restart: the widths and the order from the saved settings, the line from the record.
    const centre = (sel) => js(`(() => { const r = document.querySelector(${q(sel)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
    const drag = async (sel, dx) => {
      const c = await centre(sel)
      wc.sendInputEvent({ type: 'mouseMove', x: c.x, y: c.y })
      await sleep(60)
      wc.sendInputEvent({ type: 'mouseDown', x: c.x, y: c.y, button: 'left', clickCount: 1 })
      for (let i = 1; i <= 6; i++) {
        wc.sendInputEvent({ type: 'mouseMove', x: c.x + Math.round((dx * i) / 6), y: c.y, button: 'left', modifiers: ['leftButtonDown'] })
        await sleep(30)
      }
      wc.sendInputEvent({ type: 'mouseUp', x: c.x + dx, y: c.y, button: 'left', clickCount: 1 })
      await sleep(400)
    }
    const press = async (sel) => {
      const c = await centre(sel)
      wc.sendInputEvent({ type: 'mouseDown', x: c.x, y: c.y, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: c.x, y: c.y, button: 'left', clickCount: 1 })
      await sleep(300)
    }
    await drag('#terms > .splitter-x:not([hidden])', -150)
    await drag('#hosts-edge > .splitter', 60)
    await drag('.files:not([hidden]) > .splitter', 40)
    await press('.files:not([hidden]) .files-head .col-size')
    await press('.files:not([hidden]) .files-head .col-size')
    const savedNow = await js(`JSON.parse(localStorage.getItem('termbridge.settings'))`)
    result.sizes = { hostsWidth: savedNow.hostsWidth, filesWidth: savedNow.filesWidth, col: savedNow.splitSizes.col, fileSort: savedNow.fileSort, fileSortDesc: savedNow.fileSortDesc }
    result.sizesDragged = Math.abs(result.sizes.hostsWidth - 300) <= 2 && result.sizes.filesWidth > 300 && result.sizes.col < 0.45 && result.sizes.fileSort === 'size' && result.sizes.fileSortDesc === true
    await js(`${tabEl('rs-gone')}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)

    // Known places for the windows.
    const wa = screen.getPrimaryDisplay().workArea
    const mainBounds = { x: wa.x + 40, y: wa.y + 30, width: Math.min(1100, wa.width - 120), height: Math.min(700, wa.height - 100) }
    const detBounds = { x: wa.x + 100, y: wa.y + 70, width: Math.min(900, wa.width - 200), height: Math.min(560, wa.height - 160) }
    win.setBounds(mainBounds)
    det.setBounds(detBounds)
    await sleep(500)
    result.expect = {
      mainBounds: win.getBounds(),
      detBounds: det.getBounds(),
      mainTabs: await tabLabels(),
      panes: await js(`[...document.querySelectorAll('.term.shown')].sort((a, b) => Number(a.style.order) - Number(b.style.order)).map(p => [...document.querySelectorAll('#tabs .tab')].find(t => t.dataset.sessionId === p.dataset.sessionId)).map(t => [...t.children].find(c => c.tagName === 'SPAN' && !c.className).textContent)`),
      active: await js(`[...document.querySelector('.tab.active').children].find(c => c.tagName === 'SPAN' && !c.className).textContent`),
      split: await js(`document.getElementById('terms').className`),
      sizes: result.sizes
    }
    fs.writeFileSync(path.join(DIR, 'expect.json'), JSON.stringify(result.expect))

    // The record is written about a second after the last change.
    await waitFor(() => {
      const r = readRecord()
      const main = r?.windows.find((w) => w.main)
      const det2 = r?.windows.find((w) => !w.main)
      return !!main && !!det2 && main.tabs.length === 2 && det2.tabs.length === 1 && r.temporary === 1 && near(main.bounds, result.expect.mainBounds) && near(det2.bounds, result.expect.detBounds) && main.split === 'cols2' && !!main.sizes && Math.abs(main.sizes.col - result.sizes.col) < 0.002 && main.tabs[0].cwd === "/home/it's" && det2.tabs[0].cwd === '/tmp/a b' && !!main.tabs[0].files?.open && det2.tabs[0].title === 'Detached B' && main.tabs[0].title === undefined
    }, 15000, 'session.json')
    result.record = readRecord()
    result.ok = true
  },

  // The offer is shown, nothing connects, and ignoring it leaves the file alone.
  async ignore() {
    await waitFor(async () => !(await barState()).hidden, 15000, 'offer bar')
    result.bar = await barState()
    result.expect = JSON.parse(fs.readFileSync(path.join(DIR, 'expect.json'), 'utf8'))
    result.mainAtSavedBounds = near(win.getBounds(), result.expect.mainBounds)
    await sleep(1500)
    result.connections = conns.length
    result.windows = tabWindows().length
    result.tabs = (await tabLabels()).length
    // Settings: the option and the line for bash.
    result.setting = await js(`document.getElementById('settings-form').elements.namedItem('restoreTabs').value`)
    result.options = await js(`[...document.getElementById('settings-form').elements.namedItem('restoreTabs').options].map(o => o.value + '=' + o.textContent).join('|')`)
    result.line = await js(`document.getElementById('osc7-line').textContent`)
    result.lineOk = result.line === BASH_LINE
    await js(`document.getElementById('osc7-copy').click()`)
    await sleep(200)
    result.copyOk = copied.at(-1) === BASH_LINE
    result.copiedText = await js(`document.getElementById('osc7-copied').textContent`)
    result.ok = true
  },

  // Reopen: windows, split, panes, one connection at a time, folders, file panel, event log.
  async reopen() {
    await waitFor(async () => !(await barState()).hidden, 15000, 'offer bar')
    result.bar = await barState()
    result.expect = JSON.parse(fs.readFileSync(path.join(DIR, 'expect.json'), 'utf8'))
    await sleep(1000)
    result.noConnectionBeforeClick = conns.length === 0 && (await tabLabels()).length === 0
    // What was dragged last time is there again without the record: the widths and the file order come from the saved settings.
    const want = result.expect.sizes
    result.sizesKept = await js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings')); return { hosts: Math.round(document.getElementById('sidebar').getBoundingClientRect().width), filesVar: document.documentElement.style.getPropertyValue('--files-w'), sort: s.fileSort, desc: s.fileSortDesc, col: s.splitSizes.col } })()`)
    result.sizesKeptOk = result.sizesKept.hosts === want.hostsWidth && result.sizesKept.filesVar === want.filesWidth + 'px' && result.sizesKept.sort === 'size' && result.sizesKept.desc === true && Math.abs(result.sizesKept.col - want.col) < 0.002
    // Forget the split sizes (Settings > Reset to defaults), so that what comes back next is what the record says.
    await js(`document.getElementById('open-settings').click()`)
    await sleep(300)
    await js(`document.getElementById('settings-reset').click()`)
    await js(`document.getElementById('settings-dialog').close()`)
    await sleep(300)
    result.sizesReset = await js(`JSON.parse(localStorage.getItem('termbridge.settings')).splitSizes.col === 0.5`)
    await js(`document.getElementById('restore-yes').click()`)
    result.barHidden = (await barState()).hidden
    // Tabs are there at once, still waiting for their turn.
    await waitFor(async () => (await tabLabels()).length === 2, 10000, 'main window tabs')
    result.mainTabs = await tabLabels()
    let waiting = false
    for (let i = 0; i < 30 && !waiting; i++) {
      waiting = await js(`[...document.querySelectorAll('.term')].some(p => p.textContent.includes('Waiting to reconnect'))`)
      if (!waiting) await sleep(100)
    }
    result.waitingMessage = waiting
    // Start a macro recording in the first tab as soon as it is connected: the automatic "cd" must not be recorded in it.
    await waitFor(() => dotConnected('rs-a'), 30000, 'rs-a connected')
    await tabMenu('rs-a')
    result.recordingStarted = await clickMenu('Start recording macro')
    await waitFor(() => conns[0].input.includes(' cd -- '), 15000, 'cd in the first tab')
    await sleep(300)
    await tabMenu('rs-a')
    result.recordingStopped = await clickMenu('Stop recording macro…')
    await sleep(300)
    result.macros = (await js('window.api.listMacros()')).length
    result.macroNotice = await js(`document.getElementById('notice').textContent`)
    result.noRecordedSteps = result.macros === 0 && result.macroNotice.includes('Nothing was recorded')

    await waitFor(() => detachedWindows().length === 1, 30000, 'detached window')
    const det = detachedWindows()[0]
    result.detachedAtSavedBounds = near(det.getBounds(), result.expect.detBounds)
    result.mainAtSavedBounds = near(win.getBounds(), result.expect.mainBounds)
    await waitFor(() => conns.length === 3 && conns[2].stream !== null, 40000, 'third shell')
    await waitFor(async () => (await tabLabels()).length === 2 && (await dotConnected('rs-a')) && (await dotConnected('rs-gone')) && (await dotConnected('Detached B', det)), 30000, 'all connected')
    result.detachedTabs = await tabLabels(det)
    // One connection at a time: each arrives after the one before has its shell.
    result.oneAtATime = conns.length === 3 && conns[1].arrival >= conns[0].shellAt && conns[2].arrival >= conns[1].shellAt
    result.gaps = conns.map((c, i) => (i ? c.arrival - conns[i - 1].shellAt : 0))
    // The folders: ` cd -- '<path>'` once, in the tabs that had one.
    await waitFor(() => conns[2].input.includes(' cd -- '), 15000, 'cd in the detached tab')
    await sleep(1500)
    const cds = (c) => c.input.split(' cd -- ').length - 1
    result.cdA = conns[0].input.includes(" cd -- '/home/it'\\''s'\r") && cds(conns[0]) === 1
    result.cdB = conns[2].input.includes(" cd -- '/tmp/a b'\r") && cds(conns[2]) === 1
    result.noCdForC = cds(conns[1]) === 0
    // Window layout.
    result.terms = await js(`document.getElementById('terms').className`)
    result.splitOk = result.terms.includes('split-cols2')
    result.panes = await js(`[...document.querySelectorAll('.term.shown')].sort((a, b) => Number(a.style.order) - Number(b.style.order)).map(p => [...document.querySelectorAll('#tabs .tab')].find(t => t.dataset.sessionId === p.dataset.sessionId)).map(t => [...t.children].find(c => c.tagName === 'SPAN' && !c.className).textContent)`)
    result.active = await js(`[...document.querySelector('.tab.active').children].find(c => c.tagName === 'SPAN' && !c.className).textContent`)
    result.panesOk = JSON.stringify(result.panes) === JSON.stringify(result.expect.panes) && result.active === result.expect.active
    // The line between the panes is where it was left (from the record), in the saved settings and on screen.
    result.splitSizes = await js(`(() => { const p = [...document.querySelectorAll('.term.shown')].sort((a, b) => Number(a.style.order) - Number(b.style.order)).map((x) => x.getBoundingClientRect().width); return { col: JSON.parse(localStorage.getItem('termbridge.settings')).splitSizes.col, ratio: p[0] / (p[0] + p[1]) } })()`)
    result.splitSizesOk = Math.abs(result.splitSizes.col - want.col) < 0.002 && Math.abs(result.splitSizes.ratio - want.col) < 0.01
    // The file panel of the first tab is open at the saved folder.
    await jsIn(win, `${tabEl('rs-a')}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await waitFor(() => js(`!!document.querySelector('.term.active .files:not([hidden])') && /\\/sub$/.test(document.querySelector('.term.active .files-bar input').value)`), 15000, 'file panel back')
    result.filesPanel = await js(`document.querySelector('.term.active .files-bar input').value`)
    // The event log has one neutral line and no folder.
    const ev = await events()
    result.eventLine = ev.filter((e) => e.source === 'session').map((e) => e.message)
    result.noPathInLog = !ev.some((e) => /a b|\/home|\/tmp|it'|sub/.test(e.message) && e.source === 'session')
    // The record is rewritten while the tabs are open.
    await waitFor(() => {
      const r = readRecord()
      return recordTabs(r) === 3 && r.windows.length === 2
    }, 10000, 'record rewritten')
    result.ok = true
  },

  // The host of one tab was deleted: it is skipped. "No" forgets the record; opening a tab does not remove the bar.
  async no() {
    await waitFor(async () => !(await barState()).hidden, 15000, 'offer bar')
    result.bar = await barState()
    await openHost('rs-a')
    await oneConnected(1, 'rs-a')
    result.barStaysAfterOpening = !(await barState()).hidden
    // Close that tab again (the record then has nothing in it) and answer No.
    await js(`${tabEl('rs-a')}.querySelector('button').click()`)
    await sleep(800)
    await js(`document.getElementById('restore-no').click()`)
    result.barHidden = (await barState()).hidden
    await waitFor(() => recordTabs(readRecord()) === 0, 10000, 'record cleared')
    result.ok = true
  },

  // Starts from nothing: no bar. Opens two tabs with folders and chooses "Reopen them" in Settings.
  async seed2() {
    await sleep(1000)
    result.barHidden = (await barState()).hidden
    await openHost('rs-a')
    await oneConnected(1, 'rs-a')
    await openHost('rs-b')
    await oneConnected(2, 'rs-b')
    conns[0].stream.write('\x1b]7;file://h/var/tmp\x07')
    conns[1].stream.write('\x1b]7;file://h/tmp/b%20b\x07')
    // A title set by hand, with a character that must survive the file (the other tab keeps its host name).
    await renameTab('rs-b', 'Renamed B ✓')
    // Colours given to this one tab by hand ("Tab colours…", the Dracula scheme): they must come back with the tab.
    await tabMenu('Renamed B ✓')
    if (!(await clickMenu('Tab colours…'))) throw new Error('no Tab colours item')
    await waitFor(() => js(`document.getElementById('colors-dialog').open`), 5000, 'tab colours dialog')
    await js(`(() => { const fire = (el) => el.dispatchEvent(new Event('input', { bubbles: true })); const g = document.getElementById('col-global'); g.checked = false; fire(g); const s = document.getElementById('col-scheme'); s.value = 'dracula'; fire(s); document.getElementById('col-ok').click() })()`)
    await waitFor(() => js(`!document.getElementById('colors-dialog').open`), 5000, 'tab colours dialog closes')
    // rs-b also gets "Run after login" lines now (the open tab is not affected): the reopened tab must type them after its folder change.
    await js(`window.api.listHosts().then((hs) => { const h = hs.find((x) => x.name === 'rs-b'); return window.api.saveHost({ ...h, loginCommand: 'echo login-b\\n echo two-b' }) })`)
    await setRestoreSetting('always')
    await waitFor(() => {
      const r = readRecord()
      const main = r?.windows.find((w) => w.main)
      return !!main && main.tabs.length === 2 && main.tabs[0].cwd === '/var/tmp' && main.tabs[1].cwd === '/tmp/b b' && main.tabs[1].title === 'Renamed B ✓' && main.tabs[0].title === undefined && main.tabs[1].colors?.background === '#282a36' && main.tabs[0].colors === undefined
    }, 15000, 'session.json')
    // The setting reached the main process (it is kept in hosts.json).
    await waitFor(() => /"restoreTabs": "always"/.test(fs.readFileSync(path.join(DIR, 'profile', 'hosts.json'), 'utf8')), 10000, 'setting mirrored')
    result.ok = true
  },

  // "Reopen them": no bar, tabs come back by themselves. A tab the user types in before its folder is set stays where it is.
  async always() {
    result.setting = await js(`document.getElementById('settings-form').elements.namedItem('restoreTabs').value`)
    await waitFor(async () => (await tabLabels()).length === 2, 20000, 'tabs reopened by themselves')
    result.tabs = await tabLabels()
    result.tabTooltips = await js(`[...document.querySelectorAll('#tabs .tab')].map(t => t.title)`)
    // The tab that was given colours has them again: its mark, its pane (and so its terminal and file panel); the other one has none.
    result.tabColors = await js(`[...document.querySelectorAll('#tabs .tab')].map(t => { const m = t.querySelector('.tab-colors'); const p = document.querySelector('.term[data-session-id="' + t.dataset.sessionId + '"]'); return { mark: !!m && !m.hidden, markBg: m ? getComputedStyle(m).backgroundColor : null, paneVar: p.style.getPropertyValue('--bg'), termBg: getComputedStyle(p.querySelector('.xterm-scrollable-element') ?? p.querySelector('.xterm-viewport')).backgroundColor } })`)
    result.barHidden = (await barState()).hidden
    await waitFor(() => dotConnected('rs-a'), 30000, 'rs-a connected')
    const shellStart = conns[0].shellAt
    // Type into the first tab while its shell is still printing.
    win.focus()
    wc.focus()
    await js(`${tabEl('rs-a')}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(300)
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'q' })
    wc.sendInputEvent({ type: 'char', keyCode: 'q' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'q' })
    await waitFor(() => conns[0].input.includes('q'), 5000, 'typed letter at the server')
    // The second tab is on its way and goes to its folder.
    await waitFor(() => conns.length === 2 && conns[1].input.includes(' cd -- '), 30000, 'cd in the second tab')
    result.cdSecond = conns[1].input.includes(" cd -- '/tmp/b b'\r")
    // After the folder change come the host's own lines, in order, each with Enter, and nothing else.
    await waitFor(() => conns[1].input.includes(' echo two-b\r'), 30000, 'login lines in the second tab')
    await sleep(800)
    result.loginAfterCd = conns[1].input === " cd -- '/tmp/b b'\recho login-b\r echo two-b\r"
    // The first one would have gone about 5 s after its shell started (4 s of output, then the quiet): wait past that.
    await waitFor(() => Date.now() - shellStart > 7000, 20000, 'time')
    result.noCdAfterTyping = !conns[0].input.includes(' cd -- ')
    result.barStillHidden = (await barState()).hidden
    // Next start: "Don't reopen". Quit by closing the window, as a user would; the record must survive that.
    await setRestoreSetting('never')
    await waitFor(() => /"restoreTabs": "never"/.test(fs.readFileSync(path.join(DIR, 'profile', 'hosts.json'), 'utf8')), 10000, 'setting mirrored')
    result.recordBeforeClose = recordTabs(readRecord())
    result.ok = true
  },

  // "Don't reopen": nothing is offered or opened, and the old record is dropped.
  async never() {
    await sleep(2500)
    result.barHidden = (await barState()).hidden
    result.tabs = (await tabLabels()).length
    result.connections = conns.length
    result.windows = tabWindows().length
    result.ok = true
  }
}

start()
  .then(() => phases[PHASE]())
  .catch((err) => {
    result.error = err.message
    result.timeline = conns.map((c) => ({ arrival: c.arrival, shellAt: c.shellAt }))
  })
  .then(async () => {
    console.log('PHASE-RESULT ' + JSON.stringify(result))
    server.close()
    // "always" ends the way a user does it: by closing the window (the app quits, and the record must be kept).
    if (PHASE === 'always' && win && !win.isDestroyed()) win.close()
    else app.quit()
  })
