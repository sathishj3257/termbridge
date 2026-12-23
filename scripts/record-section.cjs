// The "ui.record" section of scripts/smoke.cjs (0.29.0): recording a terminal tab as a video.
//
// Two SSH tabs to the fake server with very different colours (dark red, dark blue), so a frame of the video says whose picture it is.
// Checked: start from the tab menu, the command palette and Ctrl+Alt+R; the red REC marker ticking in the tab, in the pane and on the toolbar; pause and
// resume; switching to the other tab, and typing into the hidden one, while recording (the video must show the red tab only); closing the tab and the
// session ending mid-recording (the file is saved, playable); a time limit; the folder, quality and frame rate from Settings; the saved bar with
// Show in folder and Open (recorded by TERMBRIDGE_TEST_RECORD_OPEN=record, never opened); the file (name, MP4 boxes, decoded in a <video>: duration, size,
// colours, frames that change); no screen capture without a grant; the event log wording (counts only, never a title, folder or host).
//
// TERMBRIDGE_TEST_RECORD_DIR (set by smoke.cjs) is the default folder: the real Videos folder is never touched (listed before and after).
const { BrowserWindow } = require('electron')
const { boxes, avcInfo, Analyser } = require('./record-check.cjs')
const q = JSON.stringify

const ANSI = ['#000000', '#c50f1f', '#13a10e', '#c19c00', '#0037da', '#881798', '#3a96dd', '#cccccc', '#767676', '#e74856', '#16c60c', '#f9f1a5', '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2']
const colorsOf = (background) => ({ background, foreground: '#f2f2f2', cursor: '#ffffff', selection: '#444444', ansi: ANSI, cursorStyle: 'block', cursorBlink: false, boldBright: false })

module.exports = async function record(t) {
  const { wc, win, waitFor, sleep, fs, path, os, profile, PORT, shells, shotDir, realFolder } = t
  // The page's error text is only "Script failed to execute": say which script it was.
  const js = async (code) => {
    try {
      return await t.js(code)
    } catch (err) {
      throw new Error(`${err.message} [${String(code).replace(/\s+/g, ' ').slice(0, 140)}]`)
    }
  }
  const rt = { ok: false, failed: [], checks: {}, files: [] }
  const check = (name, cond) => {
    rt.checks[name] = !!cond
    if (!cond) rt.failed.push(name)
  }
  const recDir = process.env.TERMBRIDGE_TEST_RECORD_DIR
  const customDir = path.join(profile, 'custom recordings')
  const realList = () => (fs.existsSync(realFolder) ? fs.readdirSync(realFolder).sort() : null)
  const realBefore = realList()
  const shot = async (name) => {
    if (!shotDir) return
    wc.invalidate()
    await sleep(500)
    fs.mkdirSync(shotDir, { recursive: true })
    fs.writeFileSync(path.join(shotDir, `${name}.png`), (await wc.capturePage()).toPNG())
  }
  const focusWin = async () => {
    win.show()
    win.focus()
    wc.focus()
    await sleep(150)
  }
  const key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const tabInfo = () =>
    js(`[...document.querySelectorAll('#tabs .tab')].map(t => ({ id: t.dataset.sessionId, name: t.querySelector('span:not(.dot):not(.rec):not(.vrec):not(.macro):not(.tab-colors)')?.textContent, connected: !!t.querySelector('.dot.connected'), closed: !!t.querySelector('.dot.closed'), active: t.classList.contains('active'), vrec: (() => { const m = t.querySelector('.vrec'); return m && !m.hidden ? m.textContent : '' })() }))`)
  const clickTab = async (pos) => {
    const b = await js(`(() => { const e = document.querySelectorAll('#tabs .tab')[${pos - 1}]; const r = e.getBoundingClientRect(); return { x: Math.round(r.left + 30), y: Math.round(r.top + r.height / 2) } })()`)
    wc.sendInputEvent({ type: 'mouseMove', x: b.x, y: b.y })
    wc.sendInputEvent({ type: 'mouseDown', x: b.x, y: b.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: b.x, y: b.y, button: 'left', clickCount: 1 })
    await sleep(350)
  }
  const type = (id, text) => js(`window.api.input(${q(id)}, ${q(text)}, false)`)
  const tabMenu = async (pos) => {
    wc.sendInputEvent({ type: 'mouseMove', x: 900, y: 850 })
    await sleep(80)
    await js(`document.querySelectorAll('#tabs .tab')[${pos - 1}].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 40 }))`)
    await sleep(150)
  }
  const menuLabels = () => js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label')?.textContent + (b.disabled ? ' [disabled]' : ''))`)
  const menuHints = () => js(`Object.fromEntries([...document.querySelectorAll('.menu button')].map(b => [b.querySelector('.label')?.textContent, b.querySelector('.hint')?.textContent ?? '']))`)
  const clickMenu = (label) =>
    js(`(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${q(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  const closeMenu = () => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  const palette = async (text) => {
    await focusWin()
    key('K', ['control'])
    await waitFor(() => js(`!document.querySelector('#palette').hidden`), 3000, 'palette')
    wc.insertText(text)
    await sleep(250)
    key('Return')
    await sleep(400)
  }
  const saved = () =>
    js(`(() => { const b = document.querySelector('#record-saved'); return { shown: !b.hidden, text: document.querySelector('#record-saved-text').textContent } })()`)
  const waitSaved = async (what, after = '') => {
    await waitFor(async () => {
      const s = await saved()
      return s.shown && s.text !== after
    }, 25000, `the saved bar (${what})`)
    return saved()
  }
  const dismiss = () => js(`document.querySelector('#record-saved-x').click()`)
  const toast = () => js(`document.querySelector('#toast').textContent`)
  const events = async () => (await js('window.api.eventLog()')).filter((e) => e.source === 'record').map((e) => e.message)
  const files = (dir = recDir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])
  const hostId = (name) => js(`window.api.listHosts().then(l => l.find(h => h.name === ${q(name)})?.id ?? null)`)
  // The file checks (boxes of the MP4, decoding in a hidden window) are shared with the desktop test: scripts/record-check.cjs.
  const analyser = new Analyser(BrowserWindow, fs)
  const analyse = (file, fractions) => analyser.analyse(file, fractions)
  const nameRe = (title) => new RegExp(`^${title}-\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}\\.(mp4|webm)$`)
  const savedRe = /^Recording saved \((\d+ s|\d+ min( \d+ s)?|\d+ h( \d+ min)?), (\d+ KB|[\d.]+ MB)\)\./

  const opened = () => globalThis.__termbridgeRecordOpened ?? []
  const keepSettings = await js(`localStorage.getItem('termbridge.settings')`)
  const setSettings = async (patch) => {
    await js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings') || '{}'); Object.assign(s, ${q(patch)}); localStorage.setItem('termbridge.settings', JSON.stringify(s)); window.dispatchEvent(new StorageEvent('storage', { key: 'termbridge.settings' })) })()`)
    await sleep(300)
  }
  const sampleAt = [0.02, 0.35, 0.65, 0.97]
  const dominant = (m, a, b, margin = 12) => m[a] > m[b] + margin

  try {
    await focusWin()
    // A clean slate: no tabs, an old pop-up bar gone, two hosts with very different colours.
    await js(`document.querySelector('#restore-no, #restore-dismiss')?.click()`).catch(() => {})
    await js(`document.querySelectorAll('#tabs .tab > button').forEach(b => b.click())`)
    await sleep(500)
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === 'Single pane')?.click()`)
    const base = { host: '127.0.0.1', port: PORT, username: 'tester', authType: 'password', x11: false, password: 'secret' }
    rt.saved = [
      await js(`window.api.saveHost(${q({ ...base, name: 'rec red', termColors: colorsOf('#5a0000') })})`),
      await js(`window.api.saveHost(${q({ ...base, name: 'rec blue', termColors: colorsOf('#00005a') })})`)
    ]
    wc.send('data:changed')
    await sleep(500)
    await waitFor(() => js(`['rec red', 'rec blue'].every(n => [...document.querySelectorAll('#hosts li.host')].some(li => li.querySelector('.name').textContent === n))`), 10000, 'the two new hosts in the list')
    const open = (name) => js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${q(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await open('rec red')
    await sleep(500)
    await open('rec blue')
    await waitFor(async () => (await tabInfo()).filter((x) => x.connected).length >= 2, 30000, 'two connected tabs')
    let tabs = await tabInfo()
    const [red, blue] = tabs.map((x) => x.id)
    check('two tabs, none recording, the toolbar button says Record', tabs.length === 2 && tabs.every((x) => !x.vrec) && (await js(`document.querySelector('#record-label').textContent`)) === 'Record')
    check('nothing has been written yet (the test folder is empty)', files().length === 0)

    // ---- 1. Without a grant the page cannot capture any screen or window (no picker either)
    const refused = await js(`navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'granted', (e) => e.name)`)
    check('capturing the screen or a window is refused unless the app itself granted a window', refused !== 'granted')

    // ---- 2. Start from the tab menu (red tab); the markers; pause; switch tabs; stop with Ctrl+Alt+R
    await clickTab(1)
    await tabMenu(1)
    const menu1 = await menuLabels()
    const hints1 = await menuHints()
    check('tab menu offers "Record video…" with the shortcut', menu1.includes('Record video…') && hints1['Record video…'] === 'Ctrl+Alt+R')
    await shot('record-tab-menu')
    await clickMenu('Record video…')
    await waitFor(async () => (await tabInfo())[0].vrec !== '', 15000, 'REC marker in the red tab')
    await type(red, 'FIRST-LINE-RED\r')
    const t0 = Date.now()
    await sleep(1500)
    tabs = await tabInfo()
    check('the red tab shows REC with a clock, the blue tab nothing', /^REC 0:\d\d$/.test(tabs[0].vrec) && tabs[1].vrec === '')
    const badge = await js(`(() => { const b = document.querySelector('.term[data-session-id=${q(red)}] .vbadge'); return b ? { text: b.querySelector('.vtime').textContent, buttons: [...b.querySelectorAll('button')].map(x => x.textContent), shown: b.getBoundingClientRect().width > 0 } : null })()`)
    check('the pane has a badge with the clock, Pause and Stop', !!badge && badge.shown && /^REC 0:\d\d$/.test(badge.text) && badge.buttons.join() === 'Pause,Stop')
    const btn = await js(`(() => { const b = document.querySelector('#record'); return { on: b.classList.contains('recording'), label: document.querySelector('#record-label').textContent, title: b.title, red: getComputedStyle(b).color } })()`)
    check('the toolbar button is red with the clock and offers to stop', btn.on && /^0:\d\d$/.test(btn.label) && /^Stop recording this tab/.test(btn.title))
    const c1 = (await tabInfo())[0].vrec
    await sleep(1300)
    const c2 = (await tabInfo())[0].vrec
    check('the clock ticks', c1 !== c2 && c2 > c1)
    await shot('record-rec-indicator')
    await tabMenu(1)
    const menu2 = await menuLabels()
    check('while recording the menu says Stop recording video and Pause recording', menu2.includes('Stop recording video') && menu2.includes('Pause recording') && !menu2.includes('Record video…'))
    await closeMenu()
    await sleep(200)
    // Pause
    await js(`document.querySelector('.term[data-session-id=${q(red)}] .vpause').click()`)
    await sleep(300)
    const p1 = await js(`document.querySelector('.term[data-session-id=${q(red)}] .vtime').textContent`)
    await sleep(1500)
    const p2 = await js(`document.querySelector('.term[data-session-id=${q(red)}] .vtime').textContent`)
    const pausedMark = (await tabInfo())[0].vrec
    check('Pause freezes the clock and says PAUSED; the button turns to Resume', /^PAUSED /.test(p1) && p1 === p2 && /^PAUSED /.test(pausedMark) && (await js(`document.querySelector('.term[data-session-id=${q(red)}] .vpause').textContent`)) === 'Resume')
    await type(red, 'TYPED-WHILE-PAUSED\r')
    await js(`document.querySelector('.term[data-session-id=${q(red)}] .vpause').click()`)
    await sleep(500)
    const r1 = await js(`document.querySelector('.term[data-session-id=${q(red)}] .vtime').textContent`)
    check('Resume carries on with the clock', /^REC /.test(r1) && r1 >= p1.replace('PAUSED', 'REC'))
    // Switch to the blue tab while recording; type into BOTH (the red one is hidden); wait
    await clickTab(2)
    await type(blue, 'BLUE-ONLY\rBLUE-ONLY\rBLUE-ONLY\r')
    await type(red, 'SECOND-LINE-RED-WHILE-HIDDEN\rTHIRD-LINE-RED\r')
    await sleep(3200)
    tabs = await tabInfo()
    check('on the blue tab the red tab keeps its marker; the toolbar shows the current (blue) tab: not recording', tabs[0].vrec !== '' && tabs[1].vrec === '' && tabs[1].active && !(await js(`document.querySelector('#record').classList.contains('recording')`)))
    check('the hidden red tab keeps recording (its clock still runs)', /^REC /.test(tabs[0].vrec))
    await clickTab(1)
    await focusWin()
    const tStop = Date.now()
    key('R', ['control', 'alt'])
    const bar1 = await waitSaved('first recording')
    await sleep(300)
    check('Ctrl+Alt+R stopped it; the saved bar says "Recording saved (time, size)"', savedRe.test(bar1.text) && (await tabInfo())[0].vrec === '')
    check('the markers are gone and the button is back to Record', !(await js(`!!document.querySelector('.vbadge')`)) && (await js(`document.querySelector('#record-label').textContent`)) === 'Record')
    await shot('record-saved-bar')
    const f1 = files()
    rt.files.push(...f1)
    check('exactly one file, named after the tab with a time stamp, MP4 (H.264)', f1.length === 1 && nameRe('rec red').test(f1[0]) && f1[0].endsWith('.mp4'))
    if (f1[0]) {
      const file = path.join(recDir, f1[0])
      const buf = fs.readFileSync(file)
      const bx = boxes(buf)
      check('the file is a fragmented MP4: ftyp, moov, then moof and mdat pieces', bx[0] === 'ftyp' && bx.includes('moov') && bx.includes('moof') && bx.includes('mdat') && buf.toString('latin1', 4, 12) === 'ftypisom' + '')
      check('the file is not tiny (more than 20 KB)', buf.length > 20000)
      rt.avc = avcInfo(buf)
      check('the video is H.264 High or Main profile (not Baseline)', !!rt.avc && (rt.avc.profile === 100 || rt.avc.profile === 77))
      const a = await analyse(file, sampleAt)
      rt.analysis1 = a
      const wall = (tStop - t0) / 1000
      check('it decodes: a duration of a few seconds, less than the wall time (the pause is left out), a picture size', a.duration > 3 && a.duration < wall - 0.5 && a.width >= 320 && a.height >= 200)
      check('every sampled frame is the RED tab (never the blue one, though the blue tab was on screen for 3 s)', a.means.every((m) => dominant(m, 0, 2)))
      check('the picture changes over time (typed lines appear)', a.changed[a.changed.length - 1] > 60)
      // Show in folder / Open: recorded, not performed.
      await js(`document.querySelector('#record-saved-show').click()`)
      await js(`document.querySelector('#record-saved-open').click()`)
      await sleep(300)
      const o = opened()
      check('Show in folder and Open reach the main process with this file (recorded, nothing opened)', o.length >= 2 && o[o.length - 2].what === 'show' && o[o.length - 1].what === 'open' && o[o.length - 1].file === file)
      await js(`document.querySelector('#record-saved-x').click()`)
      check('the saved bar can be dismissed', (await saved()).shown === false)
      fs.rmSync(file)
    }

    // ---- 3. Start from the command palette (blue tab), then close the tab mid-recording
    await clickTab(2)
    await dismiss()
    await palette('start recording this tab')
    await waitFor(async () => (await tabInfo())[1].vrec !== '', 15000, 'REC marker in the blue tab (palette)')
    check('the palette started it (Start recording this tab)', /^REC /.test((await tabInfo())[1].vrec))
    await sleep(900)
    await type(blue, 'BLUE-ONE\rBLUE-TWO\rBLUE-THREE\r')
    await sleep(2200)
    await js(`document.querySelectorAll('#tabs .tab')[1].querySelector('button').click()`)
    const bar2 = await waitSaved('closed tab', '')
    check('closing the tab mid-recording saves the video; the bar says so', savedRe.test(bar2.text) && (await tabInfo()).length === 1)
    const f2 = files()
    rt.files.push(...f2)
    check('the file is named after the blue tab', f2.length === 1 && nameRe('rec blue').test(f2[0]))
    if (f2[0]) {
      const file = path.join(recDir, f2[0])
      const buf = fs.readFileSync(file)
      const bx = boxes(buf)
      check('the closed tab\'s file has moov and moof', bx[0] === 'ftyp' && bx.includes('moov') && bx.includes('moof') && buf.length > 3000)
      const a = await analyse(file, sampleAt)
      rt.analysis2 = a
      check('it decodes, and every frame is the BLUE tab', a.duration > 1.5 && a.means.every((m) => dominant(m, 2, 0)))
      check('the last frame is not the first (the typed lines)', a.changed[a.changed.length - 1] > 5)
      fs.rmSync(file)
    }

    // ---- 4. The session ending mid-recording (the server hangs up); Ctrl+Alt+R starts it
    await open('rec blue')
    await waitFor(async () => (await tabInfo()).filter((x) => x.connected).length >= 2, 30000, 'blue tab again')
    tabs = await tabInfo()
    const blue2 = tabs[1].id
    await clickTab(2)
    await focusWin()
    await dismiss()
    key('R', ['control', 'alt'])
    await waitFor(async () => (await tabInfo())[1].vrec !== '', 15000, 'REC marker (shortcut)')
    await type(blue2, 'BEFORE-THE-HANG-UP\r')
    await sleep(1800)
    const hung = shells[shells.length - 1]
    hung.stream.exit?.(0)
    hung.stream.end()
    const bar3 = await waitSaved('session ended', '')
    check('a session that ends stops and saves the recording, and the bar says why', savedRe.test(bar3.text) && /session ended/.test(bar3.text))
    const f3 = files()
    rt.files.push(...f3)
    check('the file of the dropped session exists and plays', f3.length === 1 && boxes(fs.readFileSync(path.join(recDir, f3[0]))).includes('moof'))
    if (f3[0]) {
      const a = await analyse(path.join(recDir, f3[0]), [0.1, 0.9])
      check('it decodes (a short one)', a.duration > 1 && a.means.every((m) => dominant(m, 2, 0)))
      fs.rmSync(path.join(recDir, f3[0]))
    }
    await tabMenu(2)
    const menu3 = await menuLabels()
    check('a tab whose session ended cannot be recorded (the entry is disabled)', menu3.includes('Record video… [disabled]'))
    await closeMenu()

    // ---- 4b. Quality (0.31.0): small terminal text is recorded at each quality; the text must stay sharp (no reference picture: the peak luma of the text,
    // which soft text never reaches, and the mean luma step along rows, which blur lowers) and the file must be about what the quality promises.
    {
      await clickTab(1)
      await dismiss()
      const text = 'The quick brown fox jumps over the lazy dog 0123456789 :: function(value) { return index + 1; } // small text must stay sharp\r'
      for (let i = 0; i < 12; i++) await type(red, text)
      await sleep(400)
      rt.quality = {}
      for (const quality of ['low', 'medium', 'high', 'best']) {
        await setSettings({ recordQuality: quality, recordFps: 15, recordLimit: 0 })
        const before = files()
        await tabMenu(1)
        await clickMenu('Record video…')
        await waitFor(async () => (await tabInfo())[0].vrec !== '', 15000, 'REC marker (quality)')
        for (let i = 0; i < 4; i++) {
          await type(red, text)
          await sleep(1000)
        }
        await tabMenu(1)
        await clickMenu('Stop recording video')
        await waitSaved('quality ' + quality)
        const now = files().filter((x) => !before.includes(x))
        check('quality ' + quality + ': one file', now.length === 1)
        if (now[0]) {
          const file = path.join(recDir, now[0])
          const buf = fs.readFileSync(file)
          const sh = await analyser.sharpness(file, [0.4, 1.5, 3])
          const mbit = (buf.length * 8) / sh.duration / 1e6
          rt.quality[quality] = { width: sh.width, height: sh.height, seconds: +sh.duration.toFixed(1), mbit: +mbit.toFixed(2), avc: avcInfo(buf), peak: Math.min(...sh.frames.map((x) => x.peak)), edge: Math.min(...sh.frames.map((x) => x.edge)), peakFirst: sh.frames[0].peak }
          fs.rmSync(file)
        }
        await dismiss()
      }
      const Q = rt.quality
      check('quality: every quality made a video with the High or Main profile', ['low', 'medium', 'high', 'best'].every((k) => Q[k] && Q[k].avc && (Q[k].avc.profile === 100 || Q[k].avc.profile === 77)))
      check('quality: the text keeps its colour at Medium and up (peak luma 215 or more, also in the first frame)', ['medium', 'high', 'best'].every((k) => Q[k] && Q[k].peak >= 215 && Q[k].peakFirst >= 215))
      check('quality: more detail is kept with every step up (the mean luma step along rows rises from Medium to High to Best: 6.6, 7.7, 9.1 measured)', Q.medium && Q.high && Q.best && Q.high.edge > Q.medium.edge && Q.best.edge > Q.high.edge)
      check('quality: the picture is large enough to read (2x the terminal, not a thumbnail)', Q.medium && Q.medium.width >= 960 && Q.medium.height >= 400)
      check('quality: the files stay sane (Best under 30 Mbit/s of the clock time, Low under 8)', Q.best && Q.low && Q.best.mbit < 30 && Q.low.mbit < 8)
      await dismiss()
      await setSettings({ recordQuality: 'medium', recordFps: 15, recordLimit: 120 })
    }

    // ---- 5. Settings: folder, quality, frame rate, time limit (a few seconds, set by hand in the saved settings)
    fs.mkdirSync(customDir, { recursive: true })
    await setSettings({ recordFolder: customDir, recordQuality: 'low', recordFps: 10, recordLimit: 60 })
    await js(`document.querySelector('#open-settings').click()`)
    await sleep(500)
    const form = await js(`(() => { const f = document.querySelector('#settings-form'); const g = (n) => f.elements.namedItem(n)?.value; document.querySelector('[name=recordFolder]').scrollIntoView({ block: 'center' }); return { folder: g('recordFolder'), quality: g('recordQuality'), fps: g('recordFps'), limit: g('recordLimit'), placeholder: f.elements.namedItem('recordFolder').placeholder, head: [...document.querySelectorAll('#settings-form h3')].some(h => h.textContent === 'Video recording') } })()`)
    await sleep(300)
    rt.form = form
    await shot('record-settings')
    check('Settings shows the Video recording section with the values (the default folder is the placeholder)', form.head && form.folder === customDir && form.quality === 'low' && form.fps === '10' && form.limit === '60' && form.placeholder === recDir)
    await js(`document.querySelector('#settings-cancel').click()`)
    await sleep(300)
    await setSettings({ recordLimit: 0.05 })
    await clickTab(1)
    await dismiss()
    await tabMenu(1)
    await clickMenu('Record video…')
    await waitFor(async () => (await tabInfo())[0].vrec !== '', 15000, 'REC marker (limit test)')
    const bar4 = await waitSaved('time limit', '')
    check('the time limit stops it by itself and says so', savedRe.test(bar4.text) && /time limit/.test(bar4.text))
    const f4 = files(customDir)
    rt.files.push(...f4)
    check('the file went to the folder from Settings, not the default folder', f4.length === 1 && nameRe('rec red').test(f4[0]) && files().length === 0)
    if (f4[0]) {
      const a = await analyse(path.join(customDir, f4[0]), [0.2, 0.9])
      check('a 3 second limit gives about 3 seconds', a.duration > 1.5 && a.duration < 6.5)
    }
    await setSettings({ recordFolder: '', recordQuality: 'medium', recordFps: 15, recordLimit: 120 })

    // ---- 6. Closing a window that is recording (what quitting does too): the video is saved first, then the window closes and its tab goes home
    await dismiss()
    await clickTab(1)
    await tabMenu(1)
    check('the tab menu offers "Move to new window" for the next step', await clickMenu('Move to new window'))
    const otherWin = () => BrowserWindow.getAllWindows().find((w) => w !== win && !w.isDestroyed() && !/alarm\.html/.test(w.webContents.getURL()))
    await waitFor(() => !!otherWin(), 15000, 'the detached window')
    const dw = otherWin()
    const inD = (code) => dw.webContents.executeJavaScript(code, true)
    await waitFor(async () => (await inD(`document.querySelectorAll('.tab .dot.connected').length`).catch(() => 0)) === 1, 25000, 'the tab in the detached window')
    await sleep(500)
    await inD(`document.querySelector('.tab').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }))`)
    await sleep(300)
    check('the detached window can record too', await inD(`(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === 'Record video…'); if (!b || b.disabled) return false; b.click(); return true })()`))
    await waitFor(async () => (await inD(`!!document.querySelector('.tab .vrec:not([hidden])')`)) === true, 15000, 'REC marker in the detached window')
    await sleep(2500)
    dw.close()
    await waitFor(() => dw.isDestroyed(), 25000, 'the detached window to close')
    await waitFor(async () => files().length === 1, 15000, 'the file of the closed window')
    const f6 = files()
    rt.files.push(...f6)
    check('closing the recording window saved the video first (a playable file named after the tab)', f6.length === 1 && nameRe('rec red').test(f6[0]) && boxes(fs.readFileSync(path.join(recDir, f6[0]))).includes('moof'))
    if (f6[0]) {
      const a = await analyse(path.join(recDir, f6[0]), [0.1, 0.9])
      check('it decodes and is the red tab', a.duration > 1 && a.means.every((m) => dominant(m, 0, 2)))
      fs.rmSync(path.join(recDir, f6[0]))
    }
    await waitFor(async () => (await tabInfo()).some((x) => x.connected), 15000, 'the tab back in the main window')
    check('the tab went home to the main window, not recording', (await tabInfo()).every((x) => !x.vrec))

    // ---- 7. What the event log says: counts only
    const ev = await events()
    rt.events = ev
    const allowed = /^Recording (started \((terminal|VNC|RDP)\)|saved \(\d+ s, \d+ MB\)|stopped \((time limit|session ended|tab closed|window closing|disk space)\)|failed \((encoder|capture|disk|folder)\))$/
    check('the event log has the start and the end of every recording (9 started, 9 saved: 5 + the 4 quality ones; one stopped by the closing window)', ev.filter((m) => /^Recording started/.test(m)).length === 9 && ev.filter((m) => /^Recording saved/.test(m)).length === 9 && ev.includes('Recording stopped (window closing)'))
    check('every recording line is fixed wording with counts only', ev.length > 0 && ev.every((m) => allowed.test(m)))
    const joined = ev.join('\n')
    check('no title, folder, file name or host in the recording lines', !/rec red|rec blue|127\.0\.0\.1|custom recordings|\.mp4|TermBridge|Users|tmp|Temp/i.test(joined) && !joined.includes(recDir) && !joined.includes(customDir) && !joined.includes(String(PORT)))
    check('the real Videos folder was not touched', JSON.stringify(realList()) === JSON.stringify(realBefore))

    await js(`document.querySelectorAll('#tabs .tab > button').forEach(b => b.click())`)
    await sleep(500)
    for (const name of ['rec red', 'rec blue']) {
      const id = await hostId(name)
      if (id) await js(`window.api.deleteHost(${q(id)})`)
    }
    if (fs.existsSync(customDir)) fs.rmSync(customDir, { recursive: true, force: true })
    rt.leftOver = files()
    check('the test recordings are deleted', rt.leftOver.length === 0)
  } catch (err) {
    rt.error = err.message
    rt.failed.push(`threw: ${err.message}`)
  } finally {
    analyser.close()
    if (keepSettings !== null) await js(`localStorage.setItem('termbridge.settings', ${q(keepSettings)})`).catch(() => {})
    else await js(`localStorage.removeItem('termbridge.settings')`).catch(() => {})
  }
  rt.ok = rt.failed.length === 0
  return rt
}
