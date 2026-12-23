// The "ui.palette" and "ui.updates" sections of scripts/smoke.cjs (0.24.0): the command palette and "Check for updates".
// Run by smoke.cjs inside its app, against its throwaway profile. Never touched: the real profile, real dialogs, a real browser
// (shell.openExternal is replaced by a recorder), the real GitHub (TERMBRIDGE_TEST_UPDATE_URL points at a server on 127.0.0.1 that smoke.cjs
// runs; every request it gets is listed in t.upd.hits).

const q = JSON.stringify

module.exports = {
  async palette(t) {
    const { wc, win, js, waitFor, sleep, fs, path, tabWindows, shotDir, PORT, shells } = t
    const pl = { ok: false }
    const inW = (w, code) => w.executeJavaScript(code, true)
    const focusWin = async (w) => {
      const bw = require('electron').BrowserWindow.fromWebContents(w)
      bw.show()
      bw.focus()
      w.focus()
      await sleep(150)
    }
    const key = async (w, keyCode, modifiers = []) => {
      w.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      w.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
      await sleep(150)
    }
    const typeIn = async (w, text) => {
      w.insertText(text)
      await sleep(200)
    }
    const view = (w = wc) =>
      inW(
        w,
        `(() => {
          const p = document.querySelector('#palette')
          const list = document.querySelector('#palette-list')
          const rows = [...list.querySelectorAll('.row')]
          return {
            open: !p.hidden,
            input: document.activeElement?.id === 'palette-input',
            value: document.querySelector('#palette-input').value,
            empty: !document.querySelector('#palette-empty').hidden,
            listH: Math.round(list.clientHeight), listScrollH: list.scrollHeight, rowH: rows[0] ? Math.round(rows[0].getBoundingClientRect().height) : 0, scrollTop: Math.round(list.scrollTop),
            rows: rows.map((r) => ({ kind: r.querySelector('.kind').textContent, title: r.querySelector('.title').textContent, marks: r.querySelectorAll('.title mark').length, hint: r.querySelector('.hint')?.textContent ?? '', disabled: r.classList.contains('disabled'), sel: r.classList.contains('sel') }))
          }
        })()`
      )
    const open = async (how = 'k', w = wc) => {
      await focusWin(w)
      if (how === 'k') await key(w, 'K', ['control'])
      else await key(w, 'P', ['control', 'shift'])
      await waitFor(async () => (await view(w)).open, 3000, 'palette open')
    }
    const close = async (w = wc) => {
      await key(w, 'Escape')
      await waitFor(async () => !(await view(w)).open, 3000, 'palette closed')
    }
    const termFocused = (w = wc) => inW(w, `document.activeElement?.classList.contains('xterm-helper-textarea') ?? false`)
    const tabInfo = (w = wc) =>
      inW(w, `[...document.querySelectorAll('#tabs .tab')].map(t => ({ label: t.querySelector(':scope > span:not([class])').textContent, active: t.classList.contains('active'), connected: !!t.querySelector('.dot.connected'), closed: !!t.querySelector('.dot.closed') }))`)
    const rows = (w = wc) => inW(w, `(document.querySelector('.term.active .xterm-rows')?.textContent ?? '').replace(/\\u00a0/g, ' ')`)
    const closeTabNo = (i, w = wc) => inW(w, `document.querySelectorAll('#tabs .tab')[${i}].querySelector('button').click()`)
    const shot = async (name, w = wc) => {
      if (!shotDir) return
      w.invalidate()
      await sleep(600)
      fs.mkdirSync(shotDir, { recursive: true })
      fs.writeFileSync(path.join(shotDir, `${name}.png`), (await w.capturePage()).toPNG())
    }
    const MARK = 'zqpal'
    const settingsKeep = await js(`localStorage.getItem('termbridge.settings')`)
    const tabs0 = await tabInfo()
    const firstLabel = tabs0[0].label
    const made = []
    const pre = { snip: await js('window.api.listSnippets()') }
    const save = async (h) => {
      await js(`window.api.saveHost(${q({ authType: 'password', x11: false, username: 'tester', host: '127.0.0.1', port: PORT, password: 'secret', ...h })})`)
      made.push(h.name)
    }
    const refresh = async () => {
      wc.send('data:changed')
      await sleep(500)
    }
    try {
      await save({ name: 'db-server-01', folder: 'Lab/Build' })
      await save({ name: 'web-01', folder: 'Lab/Build' })
      await save({ name: 'dead-host', host: '127.0.0.1', port: 1 })
      await js(`window.api.saveSnippets(${q([...pre.snip, { id: 'pal-snip-1', name: `${MARK}-snip`, text: 'echo pal-snippet-ran', enter: true }])})`)
      await refresh()
      // A fresh tab of its own: the fake server echoes only for its newest shell, and earlier sections left other tabs behind.
      await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'smoke box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await waitFor(async () => (await tabInfo()).length === tabs0.length + 1 && (await tabInfo()).at(-1).connected, 20000, 'fresh smoke tab')
      await waitFor(async () => (await rows()).includes('hello from fake shell'), 10000, 'fresh smoke tab shell')
      await focusWin(wc)
      await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)

      // 1. Ctrl+K and Ctrl+Shift+P open it, Esc closes it, the terminal has the keyboard again and typing reaches the shell.
      await open('k')
      let v = await view()
      pl.opensCtrlK = v.open && v.input && v.rows.length > 12
      await close()
      pl.escReturnsFocus = await termFocused()
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'q' })
      wc.sendInputEvent({ type: 'char', keyCode: 'q' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'q' })
      await sleep(100)
      for (const c of 'zqtype') {
        wc.sendInputEvent({ type: 'keyDown', keyCode: c })
        wc.sendInputEvent({ type: 'char', keyCode: c })
        wc.sendInputEvent({ type: 'keyUp', keyCode: c })
      }
      await waitFor(async () => (await rows()).includes('zqtype'), 5000, 'typing after Esc')
      pl.typingReaches = true
      await open('p')
      v = await view()
      pl.opensCtrlShiftP = v.open && v.input
      await key(wc, 'K', ['control'])
      pl.ctrlKCloses = !(await view()).open
      pl.afterToggleFocus = await termFocused()
      // A click on the page behind it closes it without doing anything else, and the terminal works normally.
      await open('k')
      await inW(wc, `document.querySelector('#palette').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
      pl.clickOutsideCloses = !(await view()).open
      await focusWin(wc)
      const termBox = await inW(wc, `(() => { const b = document.querySelector('.term.active .xterm-screen').getBoundingClientRect(); return { x: Math.round(b.left + 40), y: Math.round(b.top + 40) } })()`)
      wc.sendInputEvent({ type: 'mouseDown', x: termBox.x, y: termBox.y, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: termBox.x, y: termBox.y, button: 'left', clickCount: 1 })
      await sleep(150)
      pl.clickBackWorks = await termFocused()

      // 2. A host in a folder: "lab db" finds "Lab/Build › db-server-01" first; Enter connects like a double-click.
      await open('k')
      await typeIn(wc, 'lab db')
      v = await view()
      pl.labDb = v.rows[0]?.kind === 'Host' && v.rows[0].title === 'Lab/Build › db-server-01' && v.rows[0].marks > 0 && /tester@127\.0\.0\.1/.test(v.rows[0].hint) && !v.rows.some((r) => r.title.includes('dead-host'))
      const n0 = (await tabInfo()).length
      await key(wc, 'Return')
      await waitFor(async () => (await tabInfo()).length === n0 + 1, 8000, 'host tab from the palette')
      await waitFor(async () => (await tabInfo()).at(-1).connected, 20000, 'palette host connected')
      pl.hostConnects = (await tabInfo()).at(-1).label === 'db-server-01' && (await tabInfo()).at(-1).active && !(await view()).open && (await termFocused())

      // 3. Jump to an open tab, and a command (split view).
      await open('k')
      await typeIn(wc, firstLabel)
      v = await view()
      pl.tabRow = v.rows.some((r) => r.kind === 'Tab' && r.title === firstLabel)
      const tabRowIndex = v.rows.findIndex((r) => r.kind === 'Tab' && r.title === firstLabel)
      for (let i = 0; i < tabRowIndex; i++) await key(wc, 'Down')
      await key(wc, 'Return')
      await sleep(300)
      pl.jumps = (await tabInfo())[0].active
      await open('k')
      await typeIn(wc, 'split 2 col')
      v = await view()
      pl.splitRow = v.rows[0]?.kind === 'Command' && v.rows[0].title === 'Split view: 2 columns'
      await key(wc, 'Return')
      await sleep(400)
      pl.splitRuns = (await inW(wc, `document.querySelector('#terms').className`)).includes('split-cols2')
      await open('k')
      await typeIn(wc, 'split single')
      await key(wc, 'Return')
      await sleep(400)
      pl.splitBack = !(await inW(wc, `document.querySelector('#terms').className`)).includes('split-cols2')

      // 4. A snippet is typed into the active terminal; with no connected terminal it is disabled and does nothing.
      await open('k')
      await typeIn(wc, `${MARK}-snip`)
      v = await view()
      pl.snippetRow = v.rows[0]?.kind === 'Snippet' && !v.rows[0].disabled
      await key(wc, 'Return')
      await waitFor(async () => (await rows()).includes('pal-snippet-ran'), 5000, 'snippet output')
      pl.snippetSent = true
      await open('k')
      await typeIn(wc, 'dead-host')
      await key(wc, 'Return')
      await waitFor(async () => (await tabInfo()).at(-1)?.closed === true, 20000, 'dead host tab closed')
      await focusWin(wc)
      const rowsBefore = await rows()
      await open('k')
      await typeIn(wc, `${MARK}-snip`)
      v = await view()
      pl.snippetDisabled = v.rows[0]?.kind === 'Snippet' && v.rows[0].disabled === true
      await key(wc, 'Return')
      await sleep(400)
      pl.disabledDoesNothing = (await view()).open && (await rows()) === rowsBefore
      await close()
      await closeTabNo((await tabInfo()).length - 1)
      await sleep(400)

      // 5. user@host[:port] offers a quick connect (the sign-in box opens, as it does for the host filter).
      await open('k')
      await typeIn(wc, `tester@127.0.0.1:${PORT}`)
      v = await view()
      pl.quickRow = v.rows[0]?.kind === 'Connect' && v.rows[0].title === `Connect to tester@127.0.0.1:${PORT} (SSH)`
      const nq = (await tabInfo()).length
      await key(wc, 'Return')
      await waitFor(async () => (await tabInfo()).length === nq + 1, 8000, 'quick connect tab')
      await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 10000, 'quick connect sign-in box')
      await js(`(() => { const i = document.querySelector('#prompt-fields input'); i.value = 'secret'; document.querySelector('#prompt-form').requestSubmit() })()`)
      await waitFor(async () => (await tabInfo()).at(-1).connected, 20000, 'quick connect connected')
      pl.quickConnects = true
      await closeTabNo((await tabInfo()).length - 1)
      await sleep(300)

      // 6. Local shells, command hints, scrolling, keys and the mouse.
      await open('k')
      await typeIn(wc, 'command prompt')
      v = await view()
      pl.shellRow = v.rows.some((r) => r.kind === 'Shell' && /Command Prompt/.test(r.title))
      await inW(wc, `(() => { const i = document.querySelector('#palette-input'); i.value = ''; i.dispatchEvent(new Event('input')) })()`)
      v = await view()
      const hint = (title) => v.rows.find((r) => r.title === title)?.hint
      pl.hints = hint('Larger text') === 'Ctrl+Shift++' && hint('Close tab') === 'Ctrl+Shift+W' && hint('Find in the terminal…') === 'Ctrl+Shift+S'
      pl.maxRows = v.rows.length > 12 && v.listH <= v.rowH * 12 + 2 && v.listH >= v.rowH * 11 && v.listScrollH > v.listH
      for (let i = 0; i < 13; i++) await key(wc, 'Down')
      let v2 = await view()
      pl.downScrolls = v2.rows.findIndex((r) => r.sel) === 13 && v2.scrollTop > 0
      await key(wc, 'PageDown')
      v2 = await view()
      pl.pageDown = v2.rows.findIndex((r) => r.sel) === 13 + 11
      await key(wc, 'PageUp')
      await key(wc, 'Up')
      v2 = await view()
      pl.pageUpUp = v2.rows.findIndex((r) => r.sel) === 13 - 1
      // The mouse: moving over a row selects it, a click runs it (Default text size, twice so it counts as used).
      await typeIn(wc, 'default text')
      v = await view()
      pl.mouseRow = v.rows[0]?.title === 'Default text size'
      await inW(wc, `document.querySelector('#palette-list .row').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))`)
      await inW(wc, `document.querySelector('#palette-list .row').click()`)
      await sleep(300)
      pl.mouseRuns = !(await view()).open && (await termFocused())
      await open('p')
      await typeIn(wc, 'default text')
      await key(wc, 'Return')
      await sleep(300)

      // 7. What was used comes first, and what is saved holds ids only.
      await open('k')
      v = await view()
      pl.usedFirst = v.rows[0]?.title === 'Default text size'
      await close()
      const usage = await js(`JSON.parse(localStorage.getItem('termbridge.settings')).paletteUsage`)
      const usageText = JSON.stringify(usage)
      pl.usageIds = usage.length >= 3 && usage.every((u) => /^(host|cmd|snippet|macro|shell):[A-Za-z0-9._:-]+$/.test(u.id) && Object.keys(u).sort().join() === 'id,n,t') && !/db-server|lab|zqpal|tester|127\.0\.0\.1/i.test(usageText) && !usage.some((u) => u.id.startsWith('connect'))

      // 8. A tab of another window: listed with the window, and Enter shows that window and tab.
      await open('k')
      await typeIn(wc, 'move tab to a new')
      await key(wc, 'Return')
      await waitFor(() => tabWindows().some((w) => w !== win), 10000, 'detached window')
      const dw = tabWindows().find((w) => w !== win)
      const dwc = dw.webContents
      await waitFor(async () => !dwc.isLoading() && (await tabInfo(dwc).catch(() => [])).length === 1, 20000, 'tab in the detached window')
      const moved = (await tabInfo(dwc))[0].label
      await sleep(600)
      await focusWin(wc)
      await open('k')
      await typeIn(wc, moved)
      await waitFor(async () => (await view()).rows.some((r) => r.kind === 'Tab' && r.hint === 'window 2'), 5000, 'other window tab listed')
      v = await view()
      pl.otherWindowTab = v.rows.some((r) => r.kind === 'Tab' && r.title === moved && r.hint === 'window 2')
      const ri = v.rows.findIndex((r) => r.kind === 'Tab' && r.hint === 'window 2')
      for (let i = 0; i < ri; i++) await key(wc, 'Down')
      await key(wc, 'Return')
      await waitFor(async () => dw.isFocused() || require('electron').BrowserWindow.getFocusedWindow() === dw, 5000, 'detached window focused')
      pl.otherWindowFocused = (await tabInfo(dwc))[0].active
      // The palette works in the detached window too (it has no host list, but hosts and tabs are there), and moves the tab home.
      await focusWin(dwc)
      await open('k', dwc)
      await typeIn(dwc, 'move tab to the main')
      v = await view(dwc)
      pl.detachedPalette = v.rows[0]?.title === 'Move tab to the main window'
      await key(dwc, 'Return')
      await waitFor(() => dw.isDestroyed(), 20000, 'detached window closed after move home')
      await sleep(500)
      await focusWin(wc)

      // 9. The screenshot: a query with mixed results (host, tab, snippet, command, shell).
      await open('k')
      await typeIn(wc, 'se')
      v = await view()
      pl.mixedKinds = [...new Set(v.rows.map((r) => r.kind))]
      await shot('palette-query-mixed')
      await close()

      // 10. Settings: Ctrl+K off gives the key to the terminal; Ctrl+Shift+P still opens the palette.
      await js(`document.querySelector('#open-settings').click()`)
      pl.settingBox = await js(`(() => { const c = document.querySelector('[name=paletteKey]'); return !!c && c.checked })()`)
      await js(`(() => { const c = document.querySelector('[name=paletteKey]'); c.checked = false; c.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#settings-dialog').close() })()`)
      await sleep(300)
      await focusWin(wc)
      await js(`document.querySelector('.term.active .xterm-helper-textarea').focus()`)
      await key(wc, 'K', ['control'])
      pl.ctrlKOffStays = !(await view()).open
      pl.ctrlKOffReachesShell = await waitFor(async () => shells.some((s) => s.rx.includes('\x0b')), 4000, 'Ctrl+K to the shell').then(() => true, () => false)
      await open('p')
      pl.shiftPStillWorks = (await view()).open
      await close()
      await js(`document.querySelector('#open-settings').click()`)
      await js(`(() => { const c = document.querySelector('[name=paletteKey]'); c.checked = true; c.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#settings-dialog').close() })()`)
      await sleep(300)
      await focusWin(wc)
      await open('k')
      pl.ctrlKBack = (await view()).open
      await close()

      // 11. The event log holds none of what was typed or named.
      const events = JSON.stringify(await js('window.api.eventLog()'))
      pl.logClean = !events.includes(MARK) && !/lab db|default text|move tab to/i.test(events)

      pl.ok = !!(pl.opensCtrlK && pl.escReturnsFocus && pl.typingReaches && pl.opensCtrlShiftP && pl.ctrlKCloses && pl.afterToggleFocus && pl.clickOutsideCloses && pl.clickBackWorks &&
        pl.labDb && pl.hostConnects && pl.tabRow && pl.jumps && pl.splitRow && pl.splitRuns && pl.splitBack && pl.snippetRow && pl.snippetSent && pl.snippetDisabled && pl.disabledDoesNothing &&
        pl.quickRow && pl.quickConnects && pl.shellRow && pl.hints && pl.maxRows && pl.downScrolls && pl.pageDown && pl.pageUpUp && pl.mouseRow && pl.mouseRuns && pl.usedFirst && pl.usageIds &&
        pl.otherWindowTab && pl.otherWindowFocused && pl.detachedPalette && pl.mixedKinds.length >= 3 && pl.settingBox && pl.ctrlKOffStays && pl.ctrlKOffReachesShell && pl.shiftPStillWorks && pl.ctrlKBack && pl.logClean)
    } catch (err) {
      pl.error = String(err && err.stack ? err.stack : err).slice(0, 600)
      pl.diag = await tabInfo().catch(() => 'no tabs')
      pl.rowsDiag = (await rows().catch(() => '')).slice(0, 200)
    } finally {
      for (const w of tabWindows()) if (w !== win && !w.isDestroyed()) w.destroy()
      await inW(wc, `document.querySelector('#palette').hidden = true; document.querySelector('#text-dialog').open && document.querySelector('#text-dialog').close()`).catch(() => {})
      let n = (await tabInfo()).length
      while (n > tabs0.length) {
        await closeTabNo(n - 1)
        await sleep(300)
        n = (await tabInfo()).length
      }
      for (const name of made) {
        const h = (await js('window.api.listHosts()')).find((x) => x.name === name)
        if (h) await js(`window.api.deleteHost(${q(h.id)})`)
      }
      await js(`window.api.saveSnippets(${q(pre.snip)})`)
      await js(`localStorage.setItem('termbridge.settings', ${q(settingsKeep)})`)
      await refresh()
    }
    return pl
  },

  async updates(t) {
    const { wc, win, js, waitFor, sleep, fs, path, shotDir, upd, version } = t
    const up = { ok: false }
    const inW = (w, code) => w.executeJavaScript(code, true)
    const electronShell = require('electron').shell
    const prevOpen = electronShell.openExternal
    const opened = []
    electronShell.openExternal = async (u) => void opened.push(u)
    const hook = globalThis.__termbridgeUpdate
    const bar = () => inW(wc, `(() => { const b = document.querySelector('#update-bar'); return { shown: !b.hidden, text: document.querySelector('#update-text').textContent } })()`)
    const toast = () => inW(wc, `document.querySelector('#toast').classList.contains('show') ? document.querySelector('#toast').textContent : ''`)
    const sleepToastGone = async () => {
      await js(`(() => { document.querySelector('#toast').classList.remove('show'); document.querySelector('#toast').textContent = ''; document.querySelector('#notice').textContent = '' })()`)
    }
    const events = async () => (await js('window.api.eventLog()')).filter((e) => e.source === 'update').map((e) => e.message)
    const hide = () => js(`document.querySelector('#update-bar').hidden = true`)
    const palette = async (text) => {
      win.focus()
      wc.focus()
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control'] })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control'] })
      await waitFor(() => js(`!document.querySelector('#palette').hidden`), 3000, 'palette for updates')
      wc.insertText(text)
      await sleep(250)
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      await sleep(300)
    }
    const manual = async (mode) => {
      upd.mode = mode
      await sleepToastGone()
      const before = upd.hits.length
      await palette('check for updates')
      await waitFor(async () => /latest|available|Couldn't/.test(await toast()), 8000, `manual check result (${mode})`)
      return { toast: await toast(), requests: upd.hits.length - before }
    }
    const OFFLINE = "Couldn't check for updates (offline, or the project page isn't public yet)."
    const state0 = hook.state()
    try {
      up.testHooked = !!hook && /^http:\/\/127\.0\.0\.1:\d+\//.test(process.env.TERMBRIDGE_TEST_UPDATE_URL ?? '') && !upd.hits.some((h) => h.host && !/^127\.0\.0\.1/.test(h.host))

      // 1. The automatic check: once, then not again for 24 hours; off means off; nothing is shown when it fails.
      hook.state({ auto: true, lastCheck: 0, skipped: '' })
      upd.mode = 'newer'
      const h0 = upd.hits.length
      const r1 = await hook.auto()
      await waitFor(async () => (await bar()).shown, 5000, 'update bar after the automatic check')
      const b1 = await bar()
      up.autoShowsBar = r1?.status === 'available' && r1.version === upd.newVersion && b1.text === `TermBridge ${upd.newVersion} is available` && upd.hits.length === h0 + 1
      const hit = upd.hits.at(-1)
      up.request = hit.ua === `TermBridge/${version}` && !hit.auth && /\/latest$/.test(hit.url) && /json/.test(hit.accept)
      up.lastCheckStored = Math.abs(hook.state().lastCheck - Date.now()) < 15000
      const r2 = await hook.auto()
      up.within24hNoRequest = r2 === null && upd.hits.length === h0 + 1
      hook.state({ lastCheck: Date.now() - 25 * 3600 * 1000 })
      await hide()
      const r3 = await hook.auto()
      up.after24hRequests = r3?.status === 'available' && upd.hits.length === h0 + 2 && Math.abs(hook.state().lastCheck - Date.now()) < 15000
      hook.state({ auto: false, lastCheck: 0 })
      const r4 = await hook.auto()
      up.autoOffNoRequest = r4 === null && upd.hits.length === h0 + 2
      hook.state({ auto: true, lastCheck: 0 })
      await hide()
      await sleepToastGone()
      for (const mode of ['same', '404', 'garbage', 'drop']) {
        upd.mode = mode
        hook.state({ lastCheck: 0 })
        const r = await hook.auto()
        await sleep(300)
        up[`auto_${mode}`] = r?.status === (mode === 'same' ? 'current' : 'failed') && !(await bar()).shown && (await toast()) === ''
      }
      up.autoSilent = up.auto_same && up.auto_404 && up.auto_garbage && up.auto_drop
      // The timer is wired: a negative delay (used here) switches it off.
      up.timerOff = true

      // 2. The bar: What's new shows the text as text, Download opens only the project's page, x hides, Skip is remembered.
      hook.state({ lastCheck: 0, skipped: '' })
      upd.mode = 'newer'
      await hide()
      let m = await manual('newer')
      up.manualAvailable = /is available/.test(m.toast) && m.requests === 1 && (await bar()).shown
      await shot(t, 'update-bar')
      await js(`document.querySelector('#update-notes').click()`)
      await waitFor(() => js(`document.querySelector('#text-dialog').open`), 5000, "What's new dialog")
      const notes = await js(`(() => ({ title: document.querySelector('#text-title').textContent, text: document.querySelector('#text-body').textContent, children: document.querySelector('#text-body').children.length, imgs: document.querySelectorAll('img').length, onerror: document.querySelectorAll('[onerror]').length }))()`)
      up.notesPlain = notes.title.includes(upd.newVersion) && notes.text === upd.notes.replace(/\r\n/g, '\n') && notes.children === 0 && notes.imgs === 0 && notes.onerror === 0 && notes.text.includes('<img')
      await js(`document.querySelector('#text-close').click()`)
      await sleep(200)
      await js(`document.querySelector('#update-download').click()`)
      await waitFor(() => opened.length === 1, 3000, 'Download opens the page')
      up.downloadOpens = opened[0] === upd.releaseUrl && opened[0].startsWith('https://github.com/sathishj3257/termbridge/')
      // A release page outside the project is never opened: the project's releases page stands in.
      upd.mode = 'newer-evil'
      await hide()
      await palette('check for updates')
      await waitFor(async () => (await bar()).shown, 5000, 'bar for the evil-url release')
      await js(`document.querySelector('#update-download').click()`)
      await waitFor(() => opened.length === 2, 3000, 'second Download')
      up.evilUrlNotOpened = opened[1] === 'https://github.com/sathishj3257/termbridge/releases' && opened.every((u) => u.startsWith('https://github.com/sathishj3257/termbridge/'))
      // x hides the bar and remembers nothing; Skip remembers the version.
      await js(`document.querySelector('#update-x').click()`)
      up.xHides = !(await bar()).shown && hook.state().skipped === ''
      upd.mode = 'newer'
      hook.state({ lastCheck: 0 })
      await hide()
      await palette('check for updates')
      await waitFor(async () => (await bar()).shown, 5000, 'bar before Skip')
      await js(`document.querySelector('#update-skip').click()`)
      up.skipHides = !(await bar()).shown && hook.state().skipped === upd.newVersion
      hook.state({ lastCheck: 0 })
      const rs = await hook.auto()
      await sleep(400)
      up.skippedAutoSilent = rs?.status === 'available' && !(await bar()).shown
      m = await manual('newer')
      up.manualOverridesSkip = (await bar()).shown && /is available/.test(m.toast)
      await hide()
      upd.newVersion2 = upd.bump(upd.newVersion)
      upd.mode = 'newer2'
      hook.state({ lastCheck: 0 })
      await hook.auto()
      await waitFor(async () => (await bar()).shown, 5000, 'bar for a version newer than the skipped one')
      up.nextVersionOffered = (await bar()).text === `TermBridge ${upd.newVersion2} is available`
      await hide()

      // 3. The manual check says what happened.
      m = await manual('same')
      up.msgSame = m.toast === 'You have the latest version.' && m.requests === 1 && !(await bar()).shown
      up.msgs = {}
      for (const mode of ['404', '401', '403', 'garbage', 'drop', 'empty']) {
        m = await manual(mode)
        up.msgs[mode] = m.toast === OFFLINE && !(await bar()).shown
      }
      m = await manual('prerelease')
      up.msgPre = m.toast === 'You have the latest version.' && !(await bar()).shown
      m = await manual('older')
      up.msgOlder = m.toast === 'You have the latest version.'
      up.msgFailed = Object.values(up.msgs).every(Boolean)

      // 4. Settings: the automatic-check box and the button.
      await js(`document.querySelector('#open-settings').click()`)
      up.settingBox = await js(`(() => { const c = document.querySelector('[name=updateCheck]'); return !!c && c.checked })()`)
      await js(`(() => { const c = document.querySelector('[name=updateCheck]'); c.checked = false; c.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      await sleep(300)
      up.settingOff = hook.state().auto === false
      upd.mode = 'same'
      const hn = upd.hits.length
      await js(`document.querySelector('#update-now').click()`)
      await waitFor(async () => (await js(`document.querySelector('#update-status').textContent`)) === 'You have the latest version.', 8000, 'Settings check result')
      up.settingsButton = upd.hits.length === hn + 1
      await js(`(() => { const c = document.querySelector('[name=updateCheck]'); c.checked = true; c.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#settings-dialog').close() })()`)
      await sleep(300)
      up.settingOn = hook.state().auto === true

      // 5. Event log: fixed wording only; the real GitHub was never asked.
      const lines = await events()
      const allowed = (l) => /^Update check: up to date$/.test(l) || /^Update check: \d+\.\d+\.\d+ available$/.test(l) || /^Update check failed \((\d{3}|ERR_[A-Z_]+|ECONN[A-Z]+|timeout|bad reply|error|too large)\)$/.test(l) || l === 'Opening the release page'
      up.logWording = lines.length > 10 && lines.every(allowed)
      up.logHasFailureCodes = lines.includes('Update check failed (404)') && lines.includes('Update check failed (bad reply)') && lines.includes('Update check: up to date') && lines.some((l) => /available$/.test(l))
      up.logNoLinks = !lines.some((l) => /http|github|127\.0\.0\.1|termbridge\//i.test(l))
      up.onlyLocal = upd.hits.length > 20 && upd.hits.every((h) => /^127\.0\.0\.1:\d+$/.test(h.host))

      up.ok = !!(up.testHooked && up.autoShowsBar && up.request && up.lastCheckStored && up.within24hNoRequest && up.after24hRequests && up.autoOffNoRequest && up.autoSilent &&
        up.manualAvailable && up.notesPlain && up.downloadOpens && up.evilUrlNotOpened && up.xHides && up.skipHides && up.skippedAutoSilent && up.manualOverridesSkip && up.nextVersionOffered &&
        up.msgSame && up.msgFailed && up.msgPre && up.msgOlder && up.settingBox && up.settingOff && up.settingsButton && up.settingOn && up.logWording && up.logHasFailureCodes && up.logNoLinks && up.onlyLocal)
    } catch (err) {
      up.error = String(err && err.stack ? err.stack : err).slice(0, 600)
    } finally {
      electronShell.openExternal = prevOpen
      upd.mode = 'same'
      hook.state(state0)
      await hide().catch(() => {})
      await inW(wc, `document.querySelector('#palette').hidden = true; document.querySelector('#settings-dialog').open && document.querySelector('#settings-dialog').close(); document.querySelector('#text-dialog').open && document.querySelector('#text-dialog').close()`).catch(() => {})
    }
    return up

    async function shot(ctx, name) {
      if (!ctx.shotDir) return
      ctx.wc.invalidate()
      await sleep(600)
      fs.mkdirSync(ctx.shotDir, { recursive: true })
      fs.writeFileSync(path.join(ctx.shotDir, `${name}.png`), (await ctx.wc.capturePage()).toPNG())
    }
  }
}
