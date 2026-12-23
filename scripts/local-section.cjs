// The "ui.local" section of scripts/smoke.cjs (0.23.0): local terminal tabs. Run by smoke.cjs inside its app, against its throwaway profile.
//
// Only cmd.exe and Windows PowerShell are required (always present). Git Bash and WSL are checked when they are installed and skipped
// otherwise; the WSL check is read-only (`echo`, `cd /tmp` inside the shell: no file of the distribution is written, nothing is installed).
// Never touched: the real profile (the smoke profile is a temp folder), the real Documents folder (logs go to a temp folder), real dialogs.
// Processes are found and ended by PID only (the pids come from the app itself): never by image name.
const { execFileSync, spawn } = require('node:child_process')

module.exports = async function localSection(t) {
  const { wc, win, js, waitFor, sleep, fs, path, os, profile, tabWindows, shotDir, dialog } = t
  const lc = { ok: false, skipped: [] }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-localtest-'))
  const logDir = path.join(tmp, 'logs')
  const startDir = path.join(tmp, 'start here')
  fs.mkdirSync(startDir, { recursive: true })
  const q = JSON.stringify
  const inW = (w, code) => w.executeJavaScript(code, true)
  const shot = async (name, w = wc) => {
    if (!shotDir) return
    w.invalidate()
    await sleep(700)
    fs.mkdirSync(shotDir, { recursive: true })
    fs.writeFileSync(path.join(shotDir, `${name}.png`), (await w.capturePage()).toPNG())
  }

  // ------------------------------------------------------------ helpers
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return e.code === 'EPERM'
    }
  }
  const childrenOf = (pid) =>
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}').ProcessId`], { windowsHide: true })
      .toString()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
  const ptys = () => globalThis.__termbridgePtys ?? []
  const tabInfo = (w = wc) =>
    inW(
      w,
      `[...document.querySelectorAll('#tabs .tab')].map(t => ({ id: t.dataset.sessionId, label: t.querySelector(':scope > span:not([class])').textContent, connected: !!t.querySelector('.dot.connected'), closed: !!t.querySelector('.dot.closed'), active: t.classList.contains('active'), title: t.title }))`
    )
  const rows = async (id, w = wc) => (await inW(w, `(document.querySelector('.term[data-session-id=${q(id)}] .xterm-rows')?.textContent ?? '')`)).replace(/\u00a0/g, ' ')
  const count = async (id, word, w = wc) => (await rows(id, w)).split(word).length - 1
  const waitRows = (id, re, ms = 20000, what = String(re), w = wc) => waitFor(async () => re.test(await rows(id, w)), ms, `${what} in the terminal`)
  const send = (id, text, w = wc) => inW(w, `window.api.input(${q(id)}, ${q(text)}, false)`)
  const menuLabels = (w = wc) => inW(w, `[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label')?.textContent + (b.disabled ? ' [disabled]' : ''))`)
  const clickMenu = (label, w = wc) =>
    inW(w, `(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${q(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  const closeMenu = (w = wc) => inW(w, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  const focusTerm = async (id, w = wc) => {
    win.focus()
    wc.focus()
    w.focus()
    await inW(w, `document.querySelector('.term[data-session-id=${q(id)}] .xterm-helper-textarea').focus()`)
  }
  // Real keys: letters, digits and space only (what a key code can name safely).
  const typeKeys = async (w, text) => {
    for (const ch of text) {
      w.sendInputEvent({ type: 'keyDown', keyCode: ch })
      w.sendInputEvent({ type: 'char', keyCode: ch })
      w.sendInputEvent({ type: 'keyUp', keyCode: ch })
      await sleep(15)
    }
  }
  const pressEnter = (w) => {
    w.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    w.sendInputEvent({ type: 'char', keyCode: '\r' })
    w.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  }
  const activate = (id, w = wc) => inW(w, `document.querySelector('.tab[data-session-id=${q(id)}]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  const tabMenu = (id, w = wc) => inW(w, `document.querySelector('.tab[data-session-id=${q(id)}]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 40 }))`)
  const newTabs = async (before) => (await tabInfo()).filter((x) => !before.includes(x.id))
  // Runs `action` (it opens a tab) and resolves with the ids of the tabs that appeared.
  const tabsAfter = async (action) => {
    const before = (await tabInfo()).map((x) => x.id)
    await action()
    await waitFor(async () => (await newTabs(before)).length > 0, 8000, 'a new tab')
    return (await newTabs(before)).map((x) => x.id)
  }
  const connected = (id) => waitFor(async () => (await tabInfo()).find((x) => x.id === id)?.connected, 20000, 'the tab to connect')
  // Opens a shell from the "+" menu and waits until it is connected. Resolves with its tab.
  const openFromMenu = async (label) => {
    const ids = await tabsAfter(async () => {
      await js(`document.querySelector('#new-local').click()`)
      await waitFor(async () => (await menuLabels()).length > 0, 8000, 'the new-tab menu')
      if (!(await clickMenu(label))) throw new Error(`no "${label}" in the new-tab menu: ${(await menuLabels()).join(' | ')}`)
    })
    await connected(ids[0])
    return (await tabInfo()).find((x) => x.id === ids[0])
  }
  const rowOf = (name) => `[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${q(name)})`
  const openHost = async (name, mustConnect = true) => {
    const ids = await tabsAfter(() => js(`(${rowOf(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`))
    if (mustConnect) await connected(ids[0])
    return (await tabInfo()).find((x) => x.id === ids[0])
  }
  const closeTabById = (id, w = wc) => inW(w, `document.querySelector('.tab[data-session-id=${q(id)}] > button').click()`)
  const hostByName = async (name) => (await js(`window.api.listHosts()`)).find((h) => h.name === name)
  // Saves a local host through the real editor.
  const saveHostViaEditor = async (fields) => {
    await js(`document.querySelector('#add-host').click()`)
    await waitFor(() => js(`document.querySelector('#host-dialog').open`), 5000, 'the host editor')
    await js(`(() => { const f = document.querySelector('#host-form'); const p = f.elements.namedItem('protocol'); p.value = 'local'; p.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    // The shell list is looked at again while the editor opens: wait until it holds the shell asked for.
    await waitFor(() => js(`[...document.querySelector('#host-form').elements.namedItem('shell').options].some(o => o.value === ${q(fields.shell)})`), 8000, 'the shell in the editor list')
    const shown = await js(`(() => { const f = document.querySelector('#host-form'); const vis = (n) => { const e = f.elements.namedItem(n); return !!(e && e.getClientRects().length) }; return { host: vis('host'), port: vis('port'), username: vis('username'), password: vis('password'), profileId: vis('profileId'), authType: vis('authType'), keyPath: vis('keyPath'), jumpHostId: vis('jumpHostId'), x11: vis('x11'), shell: vis('shell'), startDir: vis('startDir'), loginCommand: vis('loginCommand'), logSessions: vis('logSessions'), name: vis('name'), tabTitle: vis('tabTitle'), icon: !!document.querySelector('#icon-choices').getClientRects().length, color: !!document.querySelector('#color-choices').getClientRects().length, look: !!document.querySelector('#host-colors-open').getClientRects().length, shellPath: vis('shellPath'), forget: !!document.querySelector('#forget-row').getClientRects().length } })()`)
    const shells = await js(`[...document.querySelector('#host-form').elements.namedItem('shell').options].map(o => o.value + '=' + o.text)`)
    if (fields.shot) await shot(fields.shot)
    await js(`(() => {
      const f = document.querySelector('#host-form'); const set = (n, v) => { const e = f.elements.namedItem(n); if (e.type === 'checkbox') e.checked = v; else e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })) }
      const x = ${q(fields)}
      set('name', x.name); set('shell', x.shell)
      if (x.shellPath !== undefined) set('shellPath', x.shellPath)
      if (x.shellArgs !== undefined) set('shellArgs', x.shellArgs)
      if (x.startDir !== undefined) set('startDir', x.startDir)
      if (x.loginCommand !== undefined) set('loginCommand', x.loginCommand)
      if (x.logSessions !== undefined) set('logSessions', x.logSessions)
      if (x.tabTitle !== undefined) set('tabTitle', x.tabTitle)
      f.requestSubmit()
    })()`)
    await waitFor(async () => !(await js(`document.querySelector('#host-dialog').open`)), 5000, 'the editor closing')
    await waitFor(() => js(`!!(${rowOf(fields.name)})`), 5000, `the host ${fields.name} in the list`)
    return { shown, shells }
  }
  const splitTo = async (label) => {
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === ${q(label)}).click()`)
    await sleep(700)
  }
  // The size the shell reports (`mode con`), read after a marker that only this run's output has (older output may still be on screen).
  let sizeRun = 0
  const sizeOf = async (id) => {
    const tag = `SZ${++sizeRun}-`
    await send(id, `echo ${tag}%RANDOM% & mode con\r`)
    const re = new RegExp(`${tag}\\d+\\s*Status for device CON:.*?Lines:\\s+(\\d+)\\s+Columns:\\s+(\\d+)`)
    await waitRows(id, re, 15000, 'mode con output')
    const m = re.exec(await rows(id))
    return { lines: Number(m[1]), cols: Number(m[2]) }
  }
  const sessionJson = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(profile, 'session.json'), 'utf8'))
    } catch {
      return null
    }
  }
  // The folder the session record holds for a saved host's tab, once it is `want`.
  const folderOf = async (hostId, want) => {
    for (let i = 0; i < 25; i++) {
      const entry = sessionJson()?.windows?.flatMap((w) => w.tabs).find((x) => x.hostId === hostId)
      if (entry?.cwd === want) return entry.cwd
      await sleep(300)
    }
    return undefined
  }

  // A full-screen program (less, on its own screen) hides the shell's screen and gives it back when it ends: the pseudo-console passes
  // the alternate screen through. `marker` is text that is on the shell's screen before.
  const fullScreenWorks = async (id, marker) => {
    await send(id, 'less -+F -+X /etc/profile\r')
    const entered = await waitFor(async () => /profile/.test(await rows(id)) && !(await rows(id)).includes(marker), 15000, 'the full-screen program').then(() => true, () => false)
    await send(id, 'q')
    const left = await waitFor(async () => (await rows(id)).includes(marker), 15000, 'the shell screen back').then(() => true, () => false)
    return entered && left
  }
  // The confirmation for a custom program (a native message box in the app) is recorded and answered here, never shown.
  const boxes = []
  let boxAnswer = { response: 0, checkboxChecked: true }
  const prevBox = dialog.showMessageBox
  const prevOpen = dialog.showOpenDialog
  dialog.showMessageBox = async (...a) => {
    const o = a.at(-1)
    if (o?.title === 'Run a program?') {
      boxes.push(o)
      return boxAnswer
    }
    return prevBox(...a)
  }
  const tabs0 = (await tabInfo()).map((x) => x.id)
  try {
    // ------------------------------------------------------------ 1. which shells there are
    const shells = await js(`window.api.localShells(true)`)
    lc.shells = shells.map((s) => s.id)
    lc.detectCmd = shells.some((s) => s.id === 'cmd' && s.kind === 'cmd' && s.label === 'Command Prompt')
    lc.detectPowerShell = shells.some((s) => s.id === 'powershell' && s.label === 'Windows PowerShell')
    // Only an id, a kind and a label reach the page: never a program path.
    lc.detectShape = shells.every((s) => Object.keys(s).sort().join() === 'id,kind,label') && !JSON.stringify(shells).includes('\\')
    lc.detectCached = JSON.stringify(await js(`window.api.localShells()`)) === JSON.stringify(shells)
    const hasWsl = shells.find((s) => s.kind === 'wsl')
    const hasGit = shells.find((s) => s.id === 'gitbash')
    const hasPwsh = shells.find((s) => s.id === 'pwsh')
    if (!hasWsl) lc.skipped.push('WSL (no distribution installed)')
    if (!hasGit) lc.skipped.push('Git Bash (not installed)')

    // ------------------------------------------------------------ 2. the + menu
    await js(`document.querySelector('#new-local').click()`)
    await waitFor(async () => (await menuLabels()).length > 0, 8000, 'the new-tab menu')
    const menu = await menuLabels()
    lc.menuLists = shells.every((s) => menu.includes(s.label))
    const defaultLabel = (hasPwsh ?? shells.find((s) => s.id === 'powershell')).label
    lc.menuDefaultHint = await js(`[...document.querySelectorAll('.menu button')].filter(b => b.querySelector('.hint')?.textContent === 'Ctrl+Shift+T').map(b => b.querySelector('.label').textContent)`).then((x) => x.length === 1 && x[0] === defaultLabel)
    await shot('local-shell-menu')
    await closeMenu()
    await sleep(200)

    // ------------------------------------------------------------ 2b. Ctrl+Shift+T opens the default shell, which Settings can change
    lc.settingsList = await js(`[...document.querySelector('#settings-form').elements.namedItem('localShell').options].map(o => o.value + '=' + o.text)`).then((l) => l[0].startsWith('=Automatic') && shells.every((x) => l.some((y) => y.startsWith(`${x.id}=`))))
    // The key is pressed again (twice at most) if the page did not see it at all, e.g. while the window was not yet in front.
    const shortcut = async () => {
      const before = (await tabInfo()).map((x) => x.id)
      for (let attempt = 1; attempt <= 3; attempt++) {
        win.focus()
        wc.focus()
        await js(`document.activeElement?.blur()`)
        // What the page sees of the key (kept for the failure message).
        await js(`window.__tkKeys = []; window.addEventListener('keydown', (ev) => window.__tkKeys.push({ key: ev.key, code: ev.code, ctrl: ev.ctrlKey, shift: ev.shiftKey, prevented: ev.defaultPrevented, dialog: document.querySelector("dialog[open]")?.id ?? null }), { once: true, capture: true })`)
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: ['control', 'shift'] })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'T', modifiers: ['control', 'shift'] })
        const seen = await waitFor(async () => (await newTabs(before)).length > 0 || (await js(`window.__tkKeys.length`)) > 0, 4000, 'the key').then(() => true, () => false)
        lc.shortcutKeys = await js(`window.__tkKeys`)
        lc.shortcutAttempts = attempt
        if (seen) {
          await waitFor(async () => (await newTabs(before)).length > 0, 6000, 'a new tab for the shortcut').catch(() => undefined)
          break
        }
      }
      const ids = (await newTabs(before)).map((x) => x.id)
      if (ids.length !== 1) throw new Error(`the shortcut opened ${ids.length} tabs (page saw ${JSON.stringify(lc.shortcutKeys)})`)
      await connected(ids[0])
      return (await tabInfo()).find((x) => x.id === ids[0])
    }
    const keyTab = await shortcut()
    lc.shortcutDefault = keyTab.label === defaultLabel
    // Quick-opened tabs are like quick-connect hosts: the tab menu offers "Save as host…".
    await tabMenu(keyTab.id)
    lc.saveAsHostItem = (await menuLabels()).includes('Save as host…')
    await closeMenu()
    await closeTabById(keyTab.id)
    await js(`(() => { const f = document.querySelector('#settings-form'); f.elements.namedItem('localShell').value = 'cmd'; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    const keyTab2 = await shortcut()
    lc.shortcutSetting = keyTab2.label === 'Command Prompt' && (await js(`JSON.parse(localStorage.getItem('termbridge.settings')).localShell`)) === 'cmd'
    await closeTabById(keyTab2.id)
    await js(`(() => { const f = document.querySelector('#settings-form'); f.elements.namedItem('localShell').value = ''; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await sleep(500)

    // ------------------------------------------------------------ 3. a Command Prompt tab: output, real keys, UTF-8, size
    const cmdTab = await openFromMenu('Command Prompt')
    await waitRows(cmdTab.id, /Microsoft Windows/, 15000, 'the cmd banner')
    lc.tabLabel = cmdTab.label === 'Command Prompt'
    lc.tabTooltip = cmdTab.title.includes('Local: Command Prompt')
    lc.noFilePanel = await js(`!document.querySelector('.term[data-session-id=${q(cmdTab.id)}] .files')`)
    lc.dotGreen = cmdTab.connected
    // Typed with real key events: the whole path from the keyboard to the shell and back.
    await focusTerm(cmdTab.id)
    await typeKeys(wc, 'echo tbkey')
    pressEnter(wc)
    lc.realKeys = await waitFor(async () => (await count(cmdTab.id, 'tbkey')) >= 2, 10000, 'the typed echo and its output').then(() => true, () => false)
    await send(cmdTab.id, 'echo tb-local-%RANDOM%-end\r')
    await waitRows(cmdTab.id, /tb-local-\d+-end/, 10000, 'the echo output')
    lc.echoOutput = true
    await send(cmdTab.id, 'echo tb-utf-\u00fc\u2713-%RANDOM%\r')
    await waitRows(cmdTab.id, /tb-utf-\u00fc\u2713-\d+/, 10000, 'the UTF-8 echo')
    lc.utf8 = true
    // The shell sees the pane's size, and a new one after the pane changes (a split cell is narrower).
    const cmdSize1 = await sizeOf(cmdTab.id)
    const paneRows = await js(`document.querySelectorAll('.term[data-session-id=${q(cmdTab.id)}] .xterm-rows > div').length`)
    lc.sizeLines = cmdSize1.lines === paneRows && cmdSize1.cols > 20

    // ------------------------------------------------------------ 4. PowerShell next to an SSH tab in split view; its size follows the cell
    const psTab = await openFromMenu('Windows PowerShell')
    await waitRows(psTab.id, /PS [A-Z]:\\/, 25000, 'the PowerShell prompt')
    await send(psTab.id, `Write-Host ("tbw=" + $Host.UI.RawUI.WindowSize.Width + "x" + $Host.UI.RawUI.WindowSize.Height)\r`)
    await waitRows(psTab.id, /tbw=\d+x\d+/, 15000, 'the PowerShell window size')
    const ps1 = /tbw=(\d+)x(\d+)/.exec(await rows(psTab.id))
    // The tab that was open before (the first one, an SSH tab) is what the split shows next to PowerShell: a tab that is not shown
    // takes the first cell, and an empty cell is filled with the first tab in the bar.
    const sshTab = (await tabInfo()).find((x) => x.id === tabs0[0])
    lc.sshTabFirst = sshTab?.label === 'smoke box'
    await activate(psTab.id)
    await sleep(300)
    await splitTo('2 columns')
    await sleep(600)
    const visibleIds = () => js(`[...document.querySelectorAll('.term')].filter(p => getComputedStyle(p).visibility !== 'hidden' && p.getBoundingClientRect().width > 0).map(p => p.dataset.sessionId)`)
    const both = await visibleIds()
    lc.splitWithSsh = both.length === 2 && both.includes(psTab.id) && both.includes(sshTab?.id)
    await send(psTab.id, `Clear-Host; Write-Host ("tbw2=" + $Host.UI.RawUI.WindowSize.Width + "x" + $Host.UI.RawUI.WindowSize.Height)\r`)
    await waitRows(psTab.id, /tbw2=\d+x\d+/, 15000, 'the PowerShell size in a split cell')
    const ps2 = /tbw2=(\d+)x(\d+)/.exec(await rows(psTab.id))
    lc.psResize = !!ps1 && !!ps2 && Number(ps2[1]) < Number(ps1[1]) && Number(ps2[1]) > 20
    await shot('local-powershell-next-to-ssh')
    // The Command Prompt tab in a cell: narrower than when it had the whole pane.
    await activate(cmdTab.id)
    await sleep(900)
    const cmdSize2 = await sizeOf(cmdTab.id)
    lc.cmdResize = cmdSize2.cols < cmdSize1.cols && cmdSize2.cols > 20
    await splitTo('Single pane')
    await activate(cmdTab.id)
    await sleep(900)
    const cmdSize3 = await sizeOf(cmdTab.id)
    lc.cmdResizeBack = cmdSize3.cols === cmdSize1.cols
    lc.sizes = { cmd1: cmdSize1, cmd2: cmdSize2, cmd3: cmdSize3, ps1: ps1?.slice(1), ps2: ps2?.slice(1) }
    await send(psTab.id, `Write-Host ("tbu-" + [char]0x00FC + [char]0x2713 + "-ok")\r`)
    await waitRows(psTab.id, /tbu-\u00fc\u2713-ok/, 10000, 'the PowerShell UTF-8 output')
    lc.psUtf8 = true

    // ------------------------------------------------------------ 5. exit code, then Enter starts the shell again
    const ptyCount = ptys().length
    await send(cmdTab.id, 'exit 3\r')
    await waitRows(cmdTab.id, /\[Process exited with code 3\]/, 10000, 'the exit message')
    lc.exitText = /Press Enter to start the shell again/.test(await rows(cmdTab.id))
    lc.exitState = await waitFor(async () => (await tabInfo()).find((x) => x.id === cmdTab.id).closed, 5000, 'the tab to show it ended').then(() => true)
    await tabMenu(cmdTab.id)
    const tabMenuItems = await menuLabels()
    lc.restartItem = tabMenuItems.includes('Restart shell') && !tabMenuItems.includes('Reconnect')
    await closeMenu()
    await focusTerm(cmdTab.id)
    pressEnter(wc)
    await connected(cmdTab.id)
    lc.restarted = ptys().length === ptyCount + 1
    await send(cmdTab.id, 'echo tb-again-%RANDOM%\r')
    await waitRows(cmdTab.id, /tb-again-\d+/, 10000, 'output of the restarted shell')
    lc.restartedWorks = true
    await send(cmdTab.id, 'exit 0\r')
    await waitRows(cmdTab.id, /\[Process exited with code 0\]/, 10000, 'exit code 0')
    lc.exitZero = true
    await focusTerm(cmdTab.id)
    pressEnter(wc)
    await connected(cmdTab.id)

    // ------------------------------------------------------------ 6. typing in several tabs
    await js(`document.querySelector('#multi').click()`)
    await sleep(300)
    // Only the two local tabs take part.
    await js(`(() => { for (const tab of document.querySelectorAll('#tabs .tab')) { const box = tab.querySelector('.multi-box'); const mine = ${q([cmdTab.id, psTab.id])}.includes(tab.dataset.sessionId); if (box && box.checked !== mine) { box.checked = mine; box.dispatchEvent(new Event('change', { bubbles: true })) } } })()`)
    await sleep(200)
    lc.multiBoxes = await js(`!!document.querySelector('.tab[data-session-id=${q(cmdTab.id)}] .multi-box') && !!document.querySelector('.tab[data-session-id=${q(psTab.id)}] .multi-box')`)
    await activate(psTab.id)
    await sleep(300)
    await focusTerm(psTab.id)
    await typeKeys(wc, 'echo multiok')
    pressEnter(wc)
    lc.multiTyping = await waitFor(async () => (await count(cmdTab.id, 'multiok')) >= 2 && (await count(psTab.id, 'multiok')) >= 2, 10000, 'the typed command in both tabs').then(() => true, () => false)
    await js(`document.querySelector('#multi').click()`)
    await sleep(300)

    // ------------------------------------------------------------ 7. moving the tab to another window keeps the running shell
    await activate(cmdTab.id)
    await send(cmdTab.id, 'echo tb-moved-%RANDOM%\r')
    await waitRows(cmdTab.id, /tb-moved-\d+/, 10000, 'output before the move')
    const pidsBefore = ptys().map((p) => p.shell)
    // The newest shell started is this tab's (it was restarted last).
    const cmdRec = ptys().at(-1)
    const ptyN = ptys().length
    await tabMenu(cmdTab.id)
    if (!(await clickMenu('Move to new window'))) throw new Error('no "Move to new window" item')
    await waitFor(() => tabWindows().length === 2, 10000, 'the detached window')
    const w2 = tabWindows().find((w) => w !== win).webContents
    await waitFor(async () => /tb-moved-\d+/.test(await rows(cmdTab.id, w2).catch(() => '')), 15000, 'the moved tab to show its old output')
    lc.moveKeepsScreen = true
    lc.moveSamePty = ptys().length === ptyN && alive(cmdRec.shell) && alive(cmdRec.helper)
    await send(cmdTab.id, 'echo tb-after-move-%RANDOM%\r', w2)
    await waitRows(cmdTab.id, /tb-after-move-\d+/, 10000, 'output after the move', w2)
    lc.moveWorks = true
    lc.moveNoOutputInMain = !(await rows(cmdTab.id).catch(() => '')).includes('tb-after-move')
    // Back to the main window.
    await tabMenu(cmdTab.id, w2)
    if (!(await clickMenu('Move to main window', w2))) throw new Error('no "Move to main window" item')
    await waitFor(() => tabWindows().length === 1, 10000, 'the detached window to close')
    await waitRows(cmdTab.id, /tb-after-move-\d+/, 10000, 'the tab back in the main window')
    lc.moveBack = ptys().length === ptyN && JSON.stringify(ptys().map((p) => p.shell)) === JSON.stringify(pidsBefore)

    // ------------------------------------------------------------ 8. closing the tab ends the shell and everything it started
    const treeTab = await openFromMenu('Command Prompt')
    await send(treeTab.id, 'ping -n 300 127.0.0.1 >nul\r')
    const rec = ptys().at(-1)
    await waitFor(() => rec.shell > 0, 10000, 'the shell to report its process id')
    await waitFor(() => childrenOf(rec.shell).length > 0, 15000, 'a program started by the shell')
    const kids = childrenOf(rec.shell)
    lc.treeStarted = kids.length > 0 && alive(rec.shell) && alive(rec.helper) && kids.every(alive)
    await closeTabById(treeTab.id)
    await waitFor(() => !alive(rec.shell) && !alive(rec.helper) && kids.every((k) => !alive(k)), 15000, 'the whole process tree to end').catch((err) => {
      lc.treeState = { shell: alive(rec.shell), helper: alive(rec.helper), kids: kids.map((k) => [k, alive(k)]) }
      throw err
    })
    lc.treeGone = true

    // ------------------------------------------------------------ 9. saved hosts: the editor, a start folder, "run after login", logging, custom shell
    const editor = await saveHostViaEditor({ name: 'lt cmd', shell: 'cmd', startDir, loginCommand: 'echo tbl-%RANDOM%-x', logSessions: true, shot: 'local-host-editor' })
    const s = editor.shown
    lc.editorHides = !s.host && !s.port && !s.username && !s.password && !s.profileId && !s.authType && !s.keyPath && !s.jumpHostId && !s.x11 && !s.forget
    lc.editorShows = s.shell && s.startDir && s.loginCommand && s.logSessions && s.name && s.tabTitle && s.icon && s.color && s.look && !s.shellPath
    lc.editorShells = editor.shells.some((x) => x.startsWith('cmd=')) && editor.shells.some((x) => x.startsWith('custom='))
    const saved = await hostByName('lt cmd')
    lc.saved = saved?.protocol === 'local' && saved.shell === 'cmd' && saved.startDir === startDir && saved.host === 'local' && saved.port === 0 && saved.username === ''
    lc.listAddress = (await js(`(${rowOf('lt cmd')}).querySelector('.addr')?.textContent`)) === 'Local: Command Prompt'
    // Logging to a temp folder, set in Settings like a user would.
    await js(`(() => { const f = document.querySelector('#settings-form'); f.elements.namedItem('logFolder').value = ${q(logDir)}; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    const hostTab = await openHost('lt cmd')
    await waitRows(hostTab.id, /tbl-\d+-x/, 20000, 'the "run after login" line output')
    lc.loginCommand = true
    await send(hostTab.id, 'cd\r')
    await waitRows(hostTab.id, /start here/, 10000, 'the start folder')
    lc.startFolder = true
    await send(hostTab.id, 'echo tb-logged-%RANDOM%\r')
    await waitRows(hostTab.id, /tb-logged-\d+/, 10000, 'output to log')
    await sleep(500)
    await closeTabById(hostTab.id)
    await sleep(800)
    const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir) : []
    const logText = logs.length ? fs.readFileSync(path.join(logDir, logs[0]), 'utf8') : ''
    lc.logFile = logs.length === 1 && /tb-logged-\d+/.test(logText) && /^# TermBridge log of lt cmd \(local terminal\)/.test(logText)
    await js(`(() => { const f = document.querySelector('#settings-form'); f.elements.namedItem('logFolder').value = ''; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)

    // A custom program with arguments, and a host with a missing start folder (falls back to home, says so).
    await saveHostViaEditor({ name: 'lt custom', shell: 'custom', shellPath: 'C:\\Windows\\System32\\cmd.exe', shellArgs: '/k echo custom-ok-%RANDOM%', startDir: path.join(tmp, 'no such folder') })
    const custom = await hostByName('lt custom')
    lc.customSaved = custom?.shell === 'custom' && custom.shellPath === 'C:\\Windows\\System32\\cmd.exe' && custom.shellArgs === '/k echo custom-ok-%RANDOM%'
    const customTab = await openHost('lt custom')
    await waitRows(customTab.id, /custom-ok-\d+/, 15000, 'the custom shell output')
    lc.customRuns = true
    lc.missingFolderNote = await waitFor(() => js(`document.querySelector('#notice').textContent.includes('start folder was not found')`), 5000, 'the start folder note').then(() => true, () => false)
    // The host was saved in this PC's editor: its program is approved, so no question was asked.
    lc.editorApproved = boxes.length === 0

    // ---- 9b. A custom-shell host that arrives in a vault does not run until the user confirms.
    const crypto = require('node:crypto')
    const vaultFile = path.join(tmp, 'vault.json')
    const writeVault = (args) => {
      const salt = crypto.randomBytes(16)
      const iv = crypto.randomBytes(12)
      const key = crypto.scryptSync('lt-vault-pass', salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 })
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const payload = JSON.stringify({ hosts: [{ id: 'lt-vault-id', protocol: 'local', name: 'lt vault', host: 'local', port: 0, username: '', authType: 'password', x11: false, shell: 'custom', shellPath: 'C:\\Windows\\System32\\cmd.exe', shellArgs: args, startDir }] })
      const data = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
      fs.writeFileSync(vaultFile, JSON.stringify({ format: 'termbridge-vault', version: 1, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }))
    }
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [vaultFile] })
    const importVault = async (args) => {
      writeVault(args)
      const r = await js(`window.api.importVault('lt-vault-pass')`)
      wc.send('data:changed')
      await waitFor(() => js(`!!(${rowOf('lt vault')})`), 5000, 'the imported host in the list')
      await sleep(400)
      return r.ok === true
    }
    lc.vaultImported = await importVault('/k echo vault-ok-%RANDOM%')
    // Cancel: the question is asked, nothing starts, the tab says it did not start.
    boxes.length = 0
    boxAnswer = { response: 1, checkboxChecked: true }
    const ptysBefore = ptys().length
    const vaultTab = await openHost('lt vault', false)
    await waitFor(() => boxes.length === 1, 8000, 'the confirmation box')
    await waitRows(vaultTab.id, /did not allow this program to run/, 8000, 'the not-started message')
    const box = boxes[0]
    lc.vaultAsks = box.message.includes('cmd.exe') && box.message.includes('/k echo vault-ok') && box.message.includes('start here') && /imported file/.test(box.message) && JSON.stringify(box.buttons) === '["Run","Cancel"]' && box.checkboxChecked === true && /Don't ask again/.test(box.checkboxLabel)
    lc.vaultCancel = ptys().length === ptysBefore && (await waitFor(async () => (await tabInfo()).find((x) => x.id === vaultTab.id).closed, 5000, 'the tab to show it ended').then(() => true, () => false))
    // Run (and remember): Enter asks again, the shell starts.
    boxAnswer = { response: 0, checkboxChecked: true }
    await focusTerm(vaultTab.id)
    pressEnter(wc)
    await waitFor(() => boxes.length === 2, 8000, 'the confirmation box again')
    await connected(vaultTab.id)
    await waitRows(vaultTab.id, /vault-ok-\d+/, 15000, 'the vault host output')
    lc.vaultRun = ptys().length === ptysBefore + 1
    // Remembered: opening it again does not ask.
    await openHost('lt vault')
    lc.vaultNoSecondAsk = boxes.length === 2 && ptys().length === ptysBefore + 2
    // The same host id arriving again with another program is a new question.
    await importVault('/k echo changed-%RANDOM%')
    boxAnswer = { response: 1, checkboxChecked: true }
    await openHost('lt vault', false)
    await waitFor(() => boxes.length === 3, 8000, 'the confirmation box for the changed program')
    lc.vaultChangedAsks = boxes[2].message.includes('changed-') && ptys().length === ptysBefore + 2
    dialog.showOpenDialog = prevOpen

    // A custom host without a program is refused.
    const refused = await js(`window.api.saveHost({ protocol: 'local', name: 'lt bad', host: '', port: 0, username: '', authType: 'password', x11: false, shell: 'custom', shellPath: '' })`)
    lc.customNeedsProgram = refused.ok === false && /program/i.test(refused.message)
    // A program that is not there: the tab says so instead of hanging.
    await saveHostViaEditor({ name: 'lt missing', shell: 'custom', shellPath: 'C:\\no-such-folder-zq\\no-such-program.exe' })
    const missing = await openHost('lt missing', false)
    await waitRows(missing.id, /program for this custom shell was not found/, 10000, 'the missing program message')
    lc.missingProgram = await waitFor(async () => (await tabInfo()).find((x) => x.id === missing.id).closed, 5000, 'the tab to show it ended').then(() => true)
    // The saved tabs are in the session record (protocol local; no file panel for a local tab).
    await sleep(1500)
    const rec1 = sessionJson()
    const entry = rec1?.windows?.flatMap((w) => w.tabs).find((x) => x.hostId === custom?.id)
    lc.sessionRecord = entry?.protocol === 'local' && !('files' in entry) && !JSON.stringify(rec1).includes('custom-ok')

    // ------------------------------------------------------------ 10. Git Bash and WSL (when installed): saved hosts, so the session record can be read
    if (hasGit) {
      await saveHostViaEditor({ name: 'lt git', shell: 'gitbash', startDir })
      const gb = await openHost('lt git')
      await send(gb.id, 'echo "gb-$((20+22))-$TERM-$COLORTERM"; pwd\r')
      await waitRows(gb.id, /gb-42-xterm-256color-truecolor/, 30000, 'the Git Bash echo')
      lc.gitBash = true
      lc.gitBashFullScreen = await fullScreenWorks(gb.id, 'gb-42-xterm')
      lc.gitBashStartFolder = /\/start here/.test(await rows(gb.id))
      await send(gb.id, 'cd /tmp\r')
      lc.gitBashFolder = (await folderOf((await hostByName('lt git')).id, '/tmp')) === '/tmp'
    }
    if (hasWsl) {
      // A read-only look from outside first: the distribution starts and answers.
      const distro = hasWsl.id.slice(4)
      let outside = ''
      try {
        outside = execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe'), ['-d', distro, '--', 'echo', 'wsl-outside-ok'], { timeout: 60000, windowsHide: true }).toString('utf8')
      } catch {
        outside = ''
      }
      lc.wslOutside = /wsl-outside-ok/.test(outside)
      if (lc.wslOutside) {
        await saveHostViaEditor({ name: 'lt wsl', shell: hasWsl.id })
        const wslTab = await openHost('lt wsl')
        await send(wslTab.id, 'echo "wsl-$((20+22))-$TERM-$COLORTERM"\r')
        await waitRows(wslTab.id, /wsl-42-xterm-256color-truecolor/, 60000, 'the WSL echo').catch(async (err) => {
          lc.wslRows = (await rows(wslTab.id)).replace(/\s+/g, ' ').slice(-400)
          throw err
        })
        lc.wsl = true
        lc.wslFullScreen = await fullScreenWorks(wslTab.id, 'wsl-42-xterm')
        // The folder is reported by a prompt hook handed over in the environment (PROMPT_COMMAND through WSLENV); no startup file is written.
        await send(wslTab.id, 'cd /tmp\r')
        lc.wslFolder = (await folderOf((await hostByName('lt wsl')).id, '/tmp')) === '/tmp'
      } else lc.skipped.push('WSL shell (the distribution did not answer from outside)')
    }

    // ------------------------------------------------------------ 11. what stays out of the event log
    const events = await js(`window.api.eventLog()`)
    const local = events.filter((e) => e.source === 'local')
    lc.eventStarted = ['cmd', 'powershell', 'custom'].every((k) => local.some((e) => e.message === `Local terminal started (${k})`))
    lc.eventExit = local.some((e) => e.message === 'Local terminal ended (cmd, exit code 3)') && local.some((e) => e.message === 'Local terminal ended (cmd, exit code 0)')
    lc.eventConfirm = local.some((e) => e.message === 'Custom local terminal declined') && local.some((e) => e.message === 'Custom local terminal confirmed')
    lc.eventFailed = local.some((e) => e.message === 'Local terminal could not be started (custom)')
    lc.eventsFixedWords = local.every((e) => (/^Local terminal (started|ended|stopped|could not be started) \((pwsh|powershell|cmd|gitbash|wsl|custom)(, exit code -?\d+)?\)$/.test(e.message) || /^Custom local terminal (confirmed|declined)$/.test(e.message)))
    const all = JSON.stringify(events)
    const secrets = ['tb-local', 'tbkey', 'tb-utf', 'tb-moved', 'tb-logged', 'tbl-', 'custom-ok', 'lt cmd', 'lt custom', 'lt vault', 'vault-ok', 'changed-', 'lt missing', 'lt git', 'lt wsl', 'start here', 'no such folder', path.basename(tmp), 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'bash.exe', 'wsl.exe', 'ptyhost', 'Microsoft Windows', 'no-such-program', 'no-such-folder-zq', ...(hasWsl ? [hasWsl.id.slice(4)] : [])]
    lc.eventLeaks = secrets.filter((x) => all.toLowerCase().includes(x.toLowerCase()))
    lc.eventClean = lc.eventLeaks.length === 0
    // The log files on disk too.
    const logsDir = path.join(profile, 'logs')
    const disk = fs.existsSync(logsDir) ? fs.readdirSync(logsDir).map((f) => fs.readFileSync(path.join(logsDir, f), 'utf8')).join('\n') : ''
    lc.diskLeaks = ['tb-local', 'tbkey', 'tb-utf', 'tb-moved', 'tbl-', 'custom-ok', 'lt cmd', 'start here', path.basename(tmp)].filter((x) => disk.toLowerCase().includes(x.toLowerCase()))
    lc.diskClean = lc.diskLeaks.length === 0

    // ------------------------------------------------------------ 12. a restart: saved local tabs are reopened by the session restore (new shells, same start folder; Git Bash in its last folder)
    const phaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-localrestore-'))
    const phase = (name) =>
      new Promise((resolve) => {
        const env = { ...process.env, TB_PHASE: name, TB_DIR: phaseDir }
        delete env.ELECTRON_RUN_AS_NODE
        const child = spawn(process.execPath, [path.join(__dirname, 'local-phase.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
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
    try {
      const seed = await phase('seed')
      const reopen = await phase('reopen')
      lc.restore = { seed, reopen }
      lc.restoreOk = !!(
        !seed.error && seed.exitCode === 0 && seed.recorded?.length === (seed.hasGit ? 2 : 1) && seed.recorded.every((x) => x.protocol === 'local' && !x.files) && (!seed.hasGit || seed.recorded.some((x) => x.cwd === '/tmp')) &&
        !reopen.error && reopen.exitCode === 0 && /^Reopen \d tabs? from last time\?/.test(reopen.offer ?? '') && reopen.cmdInStartFolder && reopen.cmdFresh && (!seed.hasGit || reopen.gitInLastFolder)
      )
    } finally {
      try {
        fs.rmSync(phaseDir, { recursive: true, force: true })
      } catch {
        // A leftover temp folder is harmless.
      }
    }

    lc.ok = !!(
      lc.detectCmd && lc.detectPowerShell && lc.detectShape && lc.detectCached && lc.menuLists && lc.menuDefaultHint && lc.settingsList && lc.shortcutDefault && lc.saveAsHostItem && lc.shortcutSetting &&
      lc.tabLabel && lc.tabTooltip && lc.noFilePanel && lc.dotGreen && lc.realKeys && lc.echoOutput && lc.utf8 && lc.sizeLines &&
      lc.sshTabFirst && lc.psResize && lc.splitWithSsh && lc.cmdResize && lc.cmdResizeBack && lc.psUtf8 &&
      lc.exitText && lc.exitState && lc.restartItem && lc.restarted && lc.restartedWorks && lc.exitZero &&
      lc.multiBoxes && lc.multiTyping &&
      lc.moveKeepsScreen && lc.moveSamePty && lc.moveWorks && lc.moveNoOutputInMain && lc.moveBack &&
      lc.treeStarted && lc.treeGone &&
      lc.editorHides && lc.editorShows && lc.editorShells && lc.saved && lc.listAddress && lc.loginCommand && lc.startFolder && lc.logFile &&
      lc.editorApproved && lc.vaultImported && lc.vaultAsks && lc.vaultCancel && lc.vaultRun && lc.vaultNoSecondAsk && lc.vaultChangedAsks && lc.customSaved && lc.customRuns && lc.missingFolderNote && lc.customNeedsProgram && lc.missingProgram && lc.sessionRecord &&
      (!hasGit || (lc.gitBash && lc.gitBashStartFolder && lc.gitBashFolder && lc.gitBashFullScreen)) && (!hasWsl || !lc.wslOutside || (lc.wsl && lc.wslFolder && lc.wslFullScreen)) &&
      lc.restoreOk && lc.eventStarted && lc.eventExit && lc.eventConfirm && lc.eventFailed && lc.eventsFixedWords && lc.eventClean && lc.diskClean
    )
  } catch (err) {
    lc.error = String(err.stack ?? err.message ?? err).slice(0, 800)
  } finally {
    dialog.showMessageBox = prevBox
    dialog.showOpenDialog = prevOpen
    // Clean up: tabs, hosts, split, multi mode and settings this section touched.
    try {
      for (const w of tabWindows()) if (w !== win) w.close()
      await sleep(300)
      for (const x of await tabInfo()) if (!tabs0.includes(x.id)) await closeTabById(x.id).catch(() => undefined)
      for (const h of await js(`window.api.listHosts()`)) if (/^lt (cmd|custom|vault|missing|git|wsl|bad)$/.test(h.name)) await js(`window.api.deleteHost(${q(h.id)})`)
      await js(`(() => { const f = document.querySelector('#settings-form'); f.elements.namedItem('logFolder').value = ''; f.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      if (await js(`document.querySelector('#multi').classList.contains('on')`)) await js(`document.querySelector('#multi').click()`)
      await splitTo('Single pane')
      await sleep(500)
    } catch (err) {
      lc.cleanupError = String(err.message ?? err)
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      // A leftover temp folder is harmless.
    }
  }
  return lc
}
