// One launch of the app for the local-terminal restore check (the "ui.local" section, scripts/local-section.cjs, starts this twice with
// `electron scripts/local-phase.cjs` on one throwaway profile): what must survive a restart is a saved local host's tab, reopened by
// the session restore offer, running a NEW shell in the host's start folder (and, for Git Bash, in the folder it was in last).
// Never run it by hand: TB_PHASE and TB_DIR come from the smoke test. The profile is TB_DIR\profile, never the real one.
// It prints one line "PHASE-RESULT {json}" and quits. Nothing here touches the real clipboard, taskbar, notifications or editors.
const { app, BrowserWindow, clipboard } = require('electron')
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
const fs = require('node:fs')
const path = require('node:path')

const PHASE = process.env.TB_PHASE
const DIR = process.env.TB_DIR
if (!PHASE || !DIR) throw new Error('local-phase.cjs is started by smoke.cjs')

app.setPath('userData', path.join(DIR, 'profile'))
clipboard.writeText = () => {}
BrowserWindow.prototype.flashFrame = () => {}
process.env.TERMBRIDGE_TEST_EDITOR = 'record'
process.env.TERMBRIDGE_TEST_NOTIFY = 'record'
process.env.TERMBRIDGE_TEST_MUTE = '1'

const SESSION_FILE = path.join(DIR, 'profile', 'session.json')
const START = path.join(DIR, 'start here')
fs.mkdirSync(START, { recursive: true })
const q = JSON.stringify
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(150)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const readRecord = () => {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'))
  } catch {
    return null
  }
}

const result = { phase: PHASE }
let win
let wc
const js = (code) => wc.executeJavaScript(code, true)
const labels = () => js(`[...document.querySelectorAll('#tabs .tab')].map(t => t.querySelector(':scope > span:not([class])').textContent)`)
const tabId = (label) => js(`[...document.querySelectorAll('#tabs .tab')].find(t => t.querySelector(':scope > span:not([class])').textContent === ${q(label)})?.dataset.sessionId`)
const rows = async (id) => (await js(`(document.querySelector('.term[data-session-id=${q(id)}] .xterm-rows')?.textContent ?? '')`)).replace(/ /g, ' ')
const waitRows = (id, re, ms, what) => waitFor(async () => re.test(await rows(id)), ms, what)
const connected = (label) => js(`!![...document.querySelectorAll('#tabs .tab')].find(t => t.querySelector(':scope > span:not([class])').textContent === ${q(label)})?.querySelector('.dot.connected')`)
const finish = async (error) => {
  if (error) result.error = String(error.stack ?? error)
  console.log('PHASE-RESULT ' + JSON.stringify(result))
  app.quit()
}

async function seed() {
  const shells = await js(`window.api.localShells(true)`)
  result.hasGit = shells.some((s) => s.id === 'gitbash')
  await js(`window.api.saveHost({ protocol: 'local', name: 'lp cmd', host: '', port: 0, username: '', authType: 'password', x11: false, shell: 'cmd', startDir: ${q(START)} })`)
  if (result.hasGit) await js(`window.api.saveHost({ protocol: 'local', name: 'lp git', host: '', port: 0, username: '', authType: 'password', x11: false, shell: 'gitbash', startDir: ${q(START)} })`)
  wc.reload()
  await sleep(800)
  await waitFor(() => js(`!!document.querySelector('#hosts li.host')`), 10000, 'the host list')
  await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'lp cmd').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await waitFor(() => connected('lp cmd'), 20000, 'the cmd tab')
  const cmdId = await tabId('lp cmd')
  await js(`window.api.input(${q(cmdId)}, 'echo seed-marker-%RANDOM%\\r', false)`)
  await waitRows(cmdId, /seed-marker-\d+/, 10000, 'cmd output')
  if (result.hasGit) {
    await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'lp git').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await waitFor(() => connected('lp git'), 30000, 'the Git Bash tab')
    const gitId = await tabId('lp git')
    await js(`window.api.input(${q(gitId)}, 'cd /tmp\\r', false)`)
    // The folder is reported by the shell (OSC 7) and lands in the session record.
    await waitFor(() => {
      const tabs = (readRecord()?.windows ?? []).flatMap((w) => w.tabs)
      return tabs.some((t) => t.protocol === 'local' && t.cwd === '/tmp')
    }, 15000, 'the folder in the session record')
  }
  await waitFor(() => (readRecord()?.windows ?? []).flatMap((w) => w.tabs).length === (result.hasGit ? 2 : 1), 10000, 'both tabs in the session record')
  const rec = readRecord()
  const tabs = rec.windows.flatMap((w) => w.tabs)
  result.recorded = tabs.map((t) => ({ protocol: t.protocol, cwd: t.cwd ?? null, files: 'files' in t }))
  result.tabs = await labels()
  await finish()
}

async function reopen() {
  await waitFor(() => js(`!document.querySelector('#restore-bar').hidden`), 15000, 'the offer bar')
  result.offer = await js(`document.querySelector('#restore-text').textContent`)
  await js(`document.querySelector('#restore-yes').click()`)
  await waitFor(() => connected('lp cmd'), 30000, 'the reopened cmd tab')
  result.tabs = await labels()
  const cmdId = await tabId('lp cmd')
  await js(`window.api.input(${q(cmdId)}, 'cd\\r', false)`)
  await waitRows(cmdId, /start here/, 10000, 'the start folder')
  result.cmdInStartFolder = true
  // A new shell, not the old output.
  result.cmdFresh = !/seed-marker/.test(await rows(cmdId))
  if (result.tabs.includes('lp git')) {
    await waitFor(() => connected('lp git'), 40000, 'the reopened Git Bash tab')
    const gitId = await tabId('lp git')
    // The tab goes back to the folder it was in once its prompt is up.
    await waitFor(async () => {
      await js(`window.api.input(${q(gitId)}, 'echo "folder-is:$PWD"\\r', false)`)
      await sleep(900)
      return /folder-is:\/tmp/.test(await rows(gitId))
    }, 30000, 'Git Bash in its last folder')
    result.gitInLastFolder = true
  }
  await finish()
}

app.whenReady().then(async () => {
  try {
    require('../out/main/index.js')
    await waitFor(() => BrowserWindow.getAllWindows().length > 0, 10000, 'the window')
    win = BrowserWindow.getAllWindows()[0]
    wc = win.webContents
    await waitFor(() => !wc.isLoading(), 15000, 'the page')
    await waitFor(() => js('!!window.api'), 5000, 'the preload api')
    if (PHASE === 'seed') await seed()
    else if (PHASE === 'reopen') await reopen()
    else throw new Error('unknown phase')
  } catch (err) {
    await finish(err)
  }
})
