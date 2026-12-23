// The "ui.paneTarget" and "ui.helperMissing" sections of scripts/smoke.cjs (0.28.0).
//
// paneTarget: putting a tab in a chosen pane of the split view - dragging a tab (and a pane's handle) with the real mouse (webContents.sendInputEvent),
// the tab menu's "Show in pane", the command palette, Ctrl+Alt+1..4, dropping on an edge of a single pane, and what the session record keeps.
// helperMissing: what a local, COM port and RDP tab say when ptyhost.exe / serialhost.exe / rdphost.exe is missing, blocked or does not start
// (TERMBRIDGE_TEST_HELPER_DIR points the lookup at a temp folder, TERMBRIDGE_TEST_HELPER_SPAWN_ERROR makes the start fail with a code,
// TERMBRIDGE_TEST_HELPER_OPEN=record records "Open the folder" instead of opening Explorer).
//
// Run by smoke.cjs inside its app, against its throwaway profile. Never touched: the real profile, the real Documents folder, real dialogs.
const q = JSON.stringify

function helpers(t) {
  const { wc, win, js, waitFor, sleep, fs, path, shotDir } = t
  const h = {}
  h.inW = (w, code) => w.executeJavaScript(code, true)
  h.shot = async (name, w = wc) => {
    if (!shotDir) return
    w.invalidate()
    await sleep(500)
    fs.mkdirSync(shotDir, { recursive: true })
    fs.writeFileSync(path.join(shotDir, `${name}.png`), (await w.capturePage()).toPNG())
  }
  h.focusWin = async () => {
    win.show()
    win.focus()
    wc.focus()
    await sleep(150)
  }
  h.tabInfo = () =>
    js(`[...document.querySelectorAll('#tabs .tab')].map(t => ({ id: t.dataset.sessionId, connected: !!t.querySelector('.dot.connected'), closed: !!t.querySelector('.dot.closed'), active: t.classList.contains('active') }))`)
  h.rows = async (id) => (await js(`(document.querySelector('.term[data-session-id=${q(id)}] .xterm-rows')?.textContent ?? '')`)).replace(/ /g, ' ')
  h.menuLabels = () => js(`[...document.querySelectorAll('.menu button')].map(b => b.querySelector('.label')?.textContent + (b.disabled ? ' [disabled]' : ''))`)
  h.clickMenu = (label, sel = '.menu button') =>
    js(`(() => { const b = [...document.querySelectorAll(${q(sel)})].find(x => x.querySelector('.label')?.textContent === ${q(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  h.key = (keyCode, modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode.length === 1 && !modifiers.length) wc.sendInputEvent({ type: 'char', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  h.events = () => js(`window.api.eventLog()`)
  return h
}

module.exports.panes = async function panes(t) {
  const { wc, js, waitFor, sleep, fs, path, profile } = t
  const h = helpers(t)
  const pt = { ok: false, failed: [], checks: {} }
  const check = (name, cond) => {
    pt.checks[name] = !!cond
    if (!cond) pt.failed.push(name)
  }
  const near = (a, b, tol = 3) => Math.abs(a - b) <= tol

  // ---- the page, as the user sees it
  // shown: the bar position (1-based) of the tab in each pane, in reading order; active: the same for the focused tab.
  const state = () =>
    js(`(() => {
      const ids = [...document.querySelectorAll('#tabs .tab')].map(t => t.dataset.sessionId)
      const shown = [...document.querySelectorAll('.term.shown')].sort((a, b) => Number(a.style.order) - Number(b.style.order)).map(p => ids.indexOf(p.dataset.sessionId) + 1)
      return { ids, shown, active: ids.indexOf(document.querySelector('.tab.active')?.dataset.sessionId) + 1, split: [...document.querySelector('#terms').classList].find(c => c.startsWith('split-')), idle: !document.querySelector('.pane-drop-layer') && !document.body.classList.contains('dragging') }
    })()`)
  const paneBox = (cell) =>
    js(`(() => { const p = [...document.querySelectorAll('.term.shown')].sort((a, b) => Number(a.style.order) - Number(b.style.order))[${cell}]; const r = p.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
  const tabBox = (pos) =>
    js(`(() => { const e = document.querySelectorAll('#tabs .tab')[${pos - 1}]; e.scrollIntoView?.({ inline: 'nearest' }); const r = e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
  const overlay = () =>
    js(`(() => ({
      layer: !!document.querySelector('.pane-drop-layer'), dragging: document.body.classList.contains('dragging-pane'),
      names: [...document.querySelectorAll('.pane-drop .pane-drop-name')].map(n => n.textContent),
      hot: [...document.querySelectorAll('.pane-drop.hot')].map(e => ({ name: e.querySelector('.pane-drop-name').textContent, what: e.querySelector('.pane-drop-what').textContent })),
      chip: document.querySelector('.pane-drag-chip')?.textContent ?? ''
    }))()`)
  // A drag with the real mouse: press, move in steps with the button down, run `during` (the button is still down), let go.
  const drag = async (from, to, during, steps = 12) => {
    await h.focusWin()
    wc.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y })
    await sleep(60)
    wc.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= steps; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + ((to.x - from.x) * i) / steps), y: Math.round(from.y + ((to.y - from.y) * i) / steps), button: 'left', modifiers: ['leftButtonDown'] })
      await sleep(25)
    }
    await sleep(200)
    const seen = during ? await during() : undefined
    wc.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 })
    await sleep(500)
    return seen
  }
  const chooseSplit = async (label) => {
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === ${q(label)}).click()`)
    await sleep(500)
  }
  const recordFile = path.join(profile, 'session.json')
  const record = () => {
    try {
      return JSON.parse(fs.readFileSync(recordFile, 'utf8')).windows?.find((w) => w.main)
    } catch {
      return undefined
    }
  }
  // The record keeps the placement (the main process writes it within a second or two of the page's report).
  const recordIs = (split, shown) =>
    waitFor(() => {
      const r = record()
      return !!r && r.split === split && JSON.stringify((r.shown ?? []).map((i) => i + 1)) === JSON.stringify(shown)
    }, 8000, `the session record to say ${split} ${shown}`).then(
      () => true,
      () => false
    )
  const shownText = (s) => s.shown.join(',')
  // The pointer is parked away from where the menu will open: a menu that appears under it would get a mouseenter on some row and close the sub-menu.
  const tabMenu = async (pos) => {
    wc.sendInputEvent({ type: 'mouseMove', x: 900, y: 850 })
    await sleep(80)
    await js(`document.querySelectorAll('#tabs .tab')[${pos - 1}].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 40 }))`)
  }

  try {
    await h.focusWin()
    // A clean slate: five tabs to the fake server, nothing else (so the record's tab positions are the bar's).
    await js(`document.querySelector('#restore-no, #restore-dismiss')?.click()`).catch(() => {})
    await js(`document.querySelectorAll('#tabs .tab > button').forEach(b => b.click())`)
    await sleep(500)
    for (let i = 0; i < 5; i++) {
      await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'smoke box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await sleep(300)
    }
    await waitFor(async () => (await h.tabInfo()).filter((x) => x.connected).length >= 5, 30000, 'five connected tabs')
    await chooseSplit('4 (2 x 2 grid)')
    let s = await state()
    check('2x2: four panes shown out of five tabs', s.split === 'split-grid4' && s.shown.length === 4 && new Set(s.shown).size === 4 && s.ids.length === 5)

    // ---- 1. A hidden tab dragged onto the bottom-left pane takes its place; the tab that was there is hidden.
    const hidden = [1, 2, 3, 4, 5].find((i) => !s.shown.includes(i))
    const was = [...s.shown]
    let box = await paneBox(2)
    const over = await drag(await tabBox(hidden), { x: box.x, y: box.y }, async () => {
      await h.shot('pane-drag-over-bottom-left')
      return overlay()
    })
    check('drag: every pane is named while dragging', over.layer && over.dragging && over.names.join() === 'Top left,Top right,Bottom left,Bottom right')
    check('drag: the pane under the pointer is lit and says what happens', over.hot.length === 1 && over.hot[0].name === 'Bottom left' && /^Show here instead of /.test(over.hot[0].what))
    check('drag: the chip shows the title of the tab', over.chip.length > 0)
    s = await state()
    check('drag: the tab is shown in the bottom-left pane', s.shown[2] === hidden)
    check('drag: the tab that was there is hidden, the others stay', !s.shown.includes(was[2]) && s.shown[0] === was[0] && s.shown[1] === was[1] && s.shown[3] === was[3])
    check('drag: the dropped tab has the focus, no overlay is left', s.active === hidden && s.idle)
    check('drag: the session record keeps the placement', await recordIs('grid4', s.shown))

    // ---- 2. A shown tab dragged onto another pane swaps the two.
    const before = [...s.shown]
    box = await paneBox(1)
    await drag(await tabBox(before[0]), { x: box.x, y: box.y })
    s = await state()
    check('swap: a shown tab dropped on another pane swaps the two', s.shown[0] === before[1] && s.shown[1] === before[0] && s.shown[2] === before[2] && s.shown[3] === before[3])
    check('swap: the dragged tab has the focus', s.active === before[0] && s.idle)
    check('swap: the session record keeps the placement', await recordIs('grid4', s.shown))

    // ---- 3. Dropped on its own pane, on the tab bar or on the host list: nothing changes. A plain click still activates.
    const keep = [...s.shown]
    box = await paneBox(0)
    const ownPos = s.shown[0]
    await drag(await tabBox(ownPos), { x: box.x, y: box.y })
    let s2 = await state()
    check('own pane: dropping a tab on the pane it is in changes nothing', shownText(s2) === keep.join(','))
    const hostsBox = await js(`(() => { const r = document.querySelector('#hosts').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 60) } })()`)
    const barTo = await tabBox(5)
    await drag(await tabBox(1), hostsBox)
    s2 = await state()
    check('outside the panes: letting go on the host list changes nothing', shownText(s2) === keep.join(',') && s2.active === s.active && s2.idle)
    await drag(await tabBox(1), { x: barTo.x, y: barTo.y })
    s2 = await state()
    check('tab bar: dragging a tab along the bar neither moves panes nor reorders the bar', shownText(s2) === keep.join(',') && s2.ids.join() === s.ids.join() && s2.idle)
    // Escape cancels.
    await h.focusWin()
    const b1 = await tabBox(2)
    wc.sendInputEvent({ type: 'mouseDown', x: b1.x, y: b1.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= 8; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: b1.x + i * 10, y: b1.y + i * 20, button: 'left', modifiers: ['leftButtonDown'] })
      await sleep(25)
    }
    check('escape: the overlay shows while dragging', (await overlay()).layer)
    h.key('Escape')
    await sleep(200)
    wc.sendInputEvent({ type: 'mouseUp', x: b1.x + 80, y: b1.y + 160, button: 'left', clickCount: 1 })
    await sleep(300)
    s2 = await state()
    check('escape: cancels the drag, nothing changes', s2.idle && shownText(s2) === keep.join(','))
    const clickPos = s.shown[2]
    const click = await tabBox(clickPos)
    wc.sendInputEvent({ type: 'mouseDown', x: click.x, y: click.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: click.x, y: click.y, button: 'left', clickCount: 1 })
    await sleep(300)
    s2 = await state()
    check('click: a plain click on a tab still focuses it, panes unchanged', s2.active === clickPos && shownText(s2) === keep.join(',') && s2.idle)

    // ---- 4. Right-click a tab > Show in pane > Top right.
    s = await state()
    const victim = s.shown[3]
    await tabMenu(victim)
    await waitFor(async () => (await h.menuLabels()).length > 0, 3000, 'the tab menu')
    const labels = await h.menuLabels()
    check('menu: the tab menu has "Show in pane"', labels.includes('Show in pane'))
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === 'Show in pane').click()`)
    await sleep(250)
    const sub = await js(`[...document.querySelectorAll('.menu.submenu button')].map(b => b.querySelector('.label').textContent + (b.querySelector('.mark').textContent ? '*' : ''))`)
    check('menu: the panes by position, the current one ticked', sub.join() === 'Top left,Top right,Bottom left,Bottom right*')
    await h.shot('pane-show-in-pane-menu')
    await js(`[...document.querySelectorAll('.menu.submenu button')].find(b => b.querySelector('.label').textContent === 'Top right').click()`)
    await sleep(400)
    const afterMenu = await state()
    check('menu: Top right shows the tab there and swaps the tab that was there', afterMenu.shown[1] === victim && afterMenu.shown[3] === s.shown[1] && afterMenu.shown[0] === s.shown[0] && afterMenu.shown[2] === s.shown[2])
    check('menu: the tab has the focus', afterMenu.active === victim)

    // ---- 5. Ctrl+Alt+2 shows the active tab in pane 2 (the focused tab is always shown, so it swaps with the tab there).
    s = await state()
    const act = s.shown[3]
    await js(`document.querySelectorAll('#tabs .tab')[${act - 1}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(200)
    await h.focusWin()
    h.key('2', ['control', 'alt'])
    await sleep(400)
    let k = await state()
    check('keys: Ctrl+Alt+2 puts the active tab in the second pane (reading order)', k.shown[1] === act && k.shown[3] === s.shown[1] && k.active === act)
    const hid = [1, 2, 3, 4, 5].find((i) => !k.shown.includes(i))
    await js(`document.querySelectorAll('#tabs .tab')[${hid - 1}].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
    await sleep(200)
    k = await state()
    h.key('4', ['control', 'alt'])
    await sleep(400)
    const k2 = await state()
    check('keys: Ctrl+Alt+4 puts the active tab (picked from the hidden ones) in the fourth pane', k2.shown[3] === hid && k2.active === hid && k2.shown.length === 4)
    h.key('1', ['control', 'alt'])
    await sleep(300)
    const k3 = await state()
    check('keys: Ctrl+Alt+1 moves it to the first pane (swap)', k3.shown[0] === hid && k3.shown[3] === k2.shown[0])
    // Not a shortcut: Ctrl+Alt with Shift, or plain Ctrl+2 / Alt+2 (the terminal gets those).
    h.key('3', ['control', 'alt', 'shift'])
    h.key('3', ['control'])
    h.key('3', ['alt'])
    await sleep(300)
    check('keys: Ctrl+Alt+Shift+3, Ctrl+3 and Alt+3 do not move panes', shownText(await state()) === shownText(k3))

    // ---- 6. The command palette: "Move current tab to pane: Bottom right".
    await h.focusWin()
    h.key('P', ['control', 'shift'])
    await waitFor(() => js(`!document.querySelector('#palette').hidden`), 3000, 'the palette')
    await js(`(() => { const i = document.querySelector('#palette-input'); i.value = 'move current tab to pane'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await sleep(300)
    const rowsP = await js(`[...document.querySelectorAll('#palette-list .row')].map(r => ({ title: r.querySelector('.title').textContent, hint: r.querySelector('.hint')?.textContent ?? '' }))`)
    check('palette: one entry per pane with its key', rowsP.length === 4 && ['Top left', 'Top right', 'Bottom left', 'Bottom right'].every((n, i) => rowsP.some((r) => r.title === `Move current tab to pane: ${n}` && r.hint === `Ctrl+Alt+${i + 1}`)))
    await js(`(() => { const i = document.querySelector('#palette-input'); i.value = 'move current tab to pane bottom right'; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await sleep(300)
    const top = await js(`document.querySelector('#palette-list .row .title').textContent`)
    check('palette: the matching entry is first', top === 'Move current tab to pane: Bottom right')
    h.key('Return')
    await sleep(500)
    const k4 = await state()
    check('palette: it puts the current tab in the bottom-right pane', k4.shown[3] === k4.active && k4.idle)

    // ---- 7. The pane handle: shows on hover at the top of a pane, drag it onto another pane to swap them.
    s = await state()
    box = await paneBox(3)
    await h.focusWin()
    wc.sendInputEvent({ type: 'mouseMove', x: box.x, y: box.y })
    await sleep(300)
    const idleHandle = await js(`(() => { const hd = document.querySelectorAll('.term.shown')[0].querySelector('.pane-handle'); const c = getComputedStyle(hd); return { opacity: Number(c.opacity), events: c.pointerEvents } })()`)
    check('handle: invisible and out of the way while the pointer is in the pane body', idleHandle.opacity === 0 && idleHandle.events === 'none')
    wc.sendInputEvent({ type: 'mouseMove', x: box.x, y: box.t + 12 })
    await sleep(400)
    const handleNow = await js(`(() => { const p = [...document.querySelectorAll('.term.shown')].sort((a, b) => Number(a.style.order) - Number(b.style.order))[3]; const hd = p.querySelector('.pane-handle'); const c = getComputedStyle(hd); const r = hd.getBoundingClientRect(); return { opacity: Number(c.opacity), events: c.pointerEvents, title: hd.querySelector('.pane-handle-title').textContent, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), pw: Math.round(p.getBoundingClientRect().width) } })()`)
    check('handle: shows at the top of the pane on hover, with the tab title', handleNow.opacity === 1 && handleNow.events === 'auto' && handleNow.title.length > 0 && handleNow.h < 40 && handleNow.w < handleNow.pw * 0.65)
    await h.shot('pane-handle-hover')
    const from3 = s.shown[3]
    const to0 = await paneBox(0)
    const hover = await drag({ x: handleNow.x, y: handleNow.y }, { x: to0.x, y: to0.y }, async () => overlay())
    const sh = await state()
    check('handle: dragging it onto another pane swaps them', sh.shown[0] === from3 && sh.shown[3] === s.shown[0] && sh.shown[1] === s.shown[1] && sh.shown[2] === s.shown[2])
    check('handle: the hovered pane says "Swap with"', hover.hot.length === 1 && hover.hot[0].name === 'Top left' && /^Swap with /.test(hover.hot[0].what))
    check('handle: the session record keeps it', await recordIs('grid4', sh.shown))

    // ---- 8. Other layouts: names and the number of panes.
    await chooseSplit('2 rows')
    await tabMenu(1)
    await waitFor(async () => (await h.menuLabels()).length > 0, 3000, 'the tab menu')
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === 'Show in pane').click()`)
    await sleep(200)
    const rows2 = await js(`[...document.querySelectorAll('.menu.submenu button')].map(b => b.querySelector('.label').textContent)`)
    await h.clickMenu('Bottom', '.menu.submenu button')
    await sleep(400)
    const r2 = await state()
    check('2 rows: Top and Bottom, and Bottom shows tab 1 in the second pane', rows2.join() === 'Top,Bottom' && r2.split === 'split-rows2' && r2.shown[1] === 1)
    check('2 rows: Ctrl+Alt+3 says there is no third pane and changes nothing', await (async () => {
      const x = await state()
      h.key('3', ['control', 'alt'])
      await sleep(300)
      return shownText(await state()) === shownText(x) && /2 panes/.test(await js(`document.querySelector('#toast').textContent`))
    })())
    await chooseSplit('3 columns')
    await tabMenu(2)
    await waitFor(async () => (await h.menuLabels()).length > 0, 3000, 'the tab menu')
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === 'Show in pane').click()`)
    await sleep(200)
    check('3 columns: Left, Middle, Right', (await js(`[...document.querySelectorAll('.menu.submenu button')].map(b => b.querySelector('.label').textContent)`)).join() === 'Left,Middle,Right')
    await h.clickMenu('Right', '.menu.submenu button')
    await sleep(400)
    check('3 columns: Right shows tab 2 in the third pane', (await state()).shown[2] === 2)
    await chooseSplit('2 columns')
    await tabMenu(3)
    await waitFor(async () => (await h.menuLabels()).length > 0, 3000, 'the tab menu')
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === 'Show in pane').click()`)
    await sleep(200)
    check('2 columns: Left, Right', (await js(`[...document.querySelectorAll('.menu.submenu button')].map(b => b.querySelector('.label').textContent)`)).join() === 'Left,Right')
    await h.clickMenu('Left', '.menu.submenu button')
    await sleep(400)
    const c2 = await state()
    check('2 columns: Left shows tab 3 in the first pane', c2.shown[0] === 3 && c2.split === 'split-cols2')
    check('2 columns: the session record keeps it', await recordIs('cols2', c2.shown))

    // ---- 9. A single pane: dropping a tab on an edge splits the pane with the tab on that side.
    await chooseSplit('Single pane')
    s = await state()
    const only = s.shown[0]
    const other = [1, 2, 3, 4, 5].find((i) => i !== only)
    box = await paneBox(0)
    const edgeOver = await drag(await tabBox(other), { x: box.l + 30, y: box.y }, async () => {
      await h.shot('pane-drag-edge-left')
      return overlay()
    })
    check('edge: four zones show over a single pane, the left one is lit', edgeOver.layer && edgeOver.names.join() === 'Left,Right,Top,Bottom' && edgeOver.hot.length === 1 && edgeOver.hot[0].name === 'Left' && /^Split: .* on the left$/.test(edgeOver.hot[0].what))
    s = await state()
    check('edge: dropped on the left edge: two columns, the tab on the left', s.split === 'split-cols2' && s.shown.join() === [other, only].join() && s.active === other)
    check('edge: the session record keeps the split and the placement', await recordIs('cols2', s.shown))
    await chooseSplit('Single pane')
    s = await state()
    const only2 = s.shown[0]
    const other2 = [1, 2, 3, 4, 5].find((i) => i !== only2)
    box = await paneBox(0)
    await drag(await tabBox(other2), { x: box.x, y: box.t + box.h - 25 })
    s = await state()
    check('edge: dropped on the bottom edge: two rows, the tab at the bottom', s.split === 'split-rows2' && s.shown.join() === [only2, other2].join())
    await chooseSplit('Single pane')
    s = await state()
    box = await paneBox(0)
    const mid = [1, 2, 3, 4, 5].find((i) => i !== s.shown[0])
    await drag(await tabBox(mid), { x: box.x, y: box.y })
    const sm = await state()
    check('edge: dropped in the middle of a single pane does nothing', sm.split === 'split-single')
    check('edge: the single pane is still single', sm.shown.length === 1 && sm.shown[0] === s.shown[0] && sm.idle)
    await tabMenu(mid)
    await waitFor(async () => (await h.menuLabels()).length > 0, 3000, 'the tab menu')
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === 'Show in pane').click()`)
    await sleep(200)
    const four = await js(`[...document.querySelectorAll('.menu.submenu button')].map(b => b.querySelector('.label').textContent)`)
    check('single pane: the menu offers the four sides', four.join() === 'Left (split in two columns),Right (split in two columns),Top (split in two rows),Bottom (split in two rows)')
    await h.clickMenu('Right (split in two columns)', '.menu.submenu button')
    await sleep(400)
    const rt = await state()
    check('single pane: Right splits in two columns with the tab on the right', rt.split === 'split-cols2' && rt.shown.join() === [s.shown[0], mid].join())
    await chooseSplit('Single pane')
    pt.ok = pt.failed.length === 0
  } catch (err) {
    pt.error = err.message
    pt.failed.push(`threw: ${err.message}`)
  }
  return pt
}

module.exports.helpers = async function helperSection(t) {
  const { wc, js, waitFor, sleep, fs, path, os } = t
  const h = helpers(t)
  const hm = { ok: false, failed: [], checks: {} }
  const check = (name, cond) => {
    hm.checks[name] = !!cond
    if (!cond) hm.failed.push(name)
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-helper-'))
  const bare = path.join(tmp, 'empty')
  fs.mkdirSync(bare)
  const dirs = {}
  const squeeze = (text) => text.replace(/\s+/g, '')
  const has = (rows, text) => squeeze(rows).includes(squeeze(text))
  const opened = () => globalThis.__termbridgeOpened ?? []
  // Ended, and the message drawn (the terminal paints on the next frame).
  const waitClosed = async (id) => {
    await waitFor(async () => (await h.tabInfo()).find((x) => x.id === id)?.closed, 15000, 'the tab to end')
    await sleep(600)
  }
  const tabsAfter = async (action) => {
    const before = (await h.tabInfo()).map((x) => x.id)
    await action()
    await waitFor(async () => (await h.tabInfo()).some((x) => !before.includes(x.id)), 8000, 'a new tab')
    return (await h.tabInfo()).find((x) => !before.includes(x.id)).id
  }
  const openLocal = (label) =>
    tabsAfter(async () => {
      await js(`document.querySelector('#new-local').click()`)
      await waitFor(async () => (await h.menuLabels()).length > 0, 8000, 'the new-tab menu')
      if (!(await h.clickMenu(label))) throw new Error(`no "${label}" in the new-tab menu`)
    })
  const openHost = (name) => tabsAfter(() => js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${q(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`))
  const saveHost = async (fields) => {
    const r = await js(`window.api.saveHost(${q({ authType: 'password', x11: false, username: '', ...fields })})`)
    if (!r.ok) throw new Error(`saving ${fields.name}: ${r.message}`)
    wc.send('data:changed')
    await waitFor(() => js(`!![...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${q(fields.name)})`), 5000, `${fields.name} in the list`)
  }
  const retry = async (id) => {
    await h.focusWin()
    await js(`document.querySelector('.term[data-session-id=${q(id)}] .xterm-helper-textarea').focus()`)
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await sleep(300)
  }
  const barState = (id) => js(`(() => { const b = document.querySelector('.term[data-session-id=${q(id)}] .helper-bar'); return !!b && !b.hidden && b.getBoundingClientRect().width > 0 })()`)
  const clickBar = async (id) => {
    const b = await js(`(() => { const r = document.querySelector('.term[data-session-id=${q(id)}] .helper-bar button').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
    await h.focusWin()
    wc.sendInputEvent({ type: 'mouseMove', x: b.x, y: b.y })
    wc.sendInputEvent({ type: 'mouseDown', x: b.x, y: b.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: b.x, y: b.y, button: 'left', clickCount: 1 })
    await sleep(400)
  }
  const keepEnv = { dir: process.env.TERMBRIDGE_TEST_HELPER_DIR, open: process.env.TERMBRIDGE_TEST_HELPER_OPEN, err: process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR }
  try {
    process.env.TERMBRIDGE_TEST_HELPER_OPEN = 'record'
    process.env.TERMBRIDGE_TEST_HELPER_DIR = bare
    delete process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR
    await h.focusWin()
    await js(`document.querySelector('#restore-no, #restore-dismiss')?.click()`).catch(() => {})
    await js(`document.querySelectorAll('#tabs .tab > button').forEach(b => b.click())`)
    await sleep(400)
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === 'Single pane').click()`)
    await sleep(400)

    // ---- 1. Local tab, the folder is not there at all.
    const id = await openLocal('Command Prompt')
    await waitClosed(id)
    let rows = await h.rows(id)
    const expectFolder = path.join(bare, 'ptyhost')
    check('local, no folder: says what the program is for and where it should be', has(rows, 'Local terminals need a small helper program, ptyhost.exe') && has(rows, expectFolder))
    check('local, no folder: says the folder is missing (incomplete install)', has(rows, 'That folder is missing') && has(rows, 'only part of the zip was extracted') && has(rows, 'reinstall TermBridge'))
    check('local, no folder: keeps "Press Enter to try again"', has(rows, 'Press Enter to try again.'))
    check('local, no folder: the "Open the folder" button shows', await barState(id))
    await h.shot('helper-missing-local')
    await clickBar(id)
    check('local, no folder: "Open the folder" opens the nearest folder that exists (the one above)', opened().at(-1) === bare && opened().length === 1)

    // ---- 2. The folder is there, the program is not: antivirus wording. Retry with Enter in the same tab.
    dirs.noFile = path.join(tmp, 'nofile')
    fs.mkdirSync(path.join(dirs.noFile, 'ptyhost'), { recursive: true })
    process.env.TERMBRIDGE_TEST_HELPER_DIR = dirs.noFile
    await retry(id)
    await waitFor(async () => has(await h.rows(id), 'quarantine'), 10000, 'the antivirus message')
    rows = await h.rows(id)
    check('local, no file: says it is missing and names antivirus quarantine', has(rows, 'It is missing. Antivirus software often removes unsigned programs like it.') && has(rows, 'Check your antivirus quarantine and allow it, or reinstall TermBridge.'))
    check('local, no file: names the folder', has(rows, path.join(dirs.noFile, 'ptyhost')))
    check('local, no file: the button shows again and opens that folder', (await barState(id)) && (await (async () => { await clickBar(id); return opened().at(-1) === path.join(dirs.noFile, 'ptyhost') })()))

    // ---- 3. The program is there but Windows refuses it: error 225, 1260, 4551.
    dirs.blocked = path.join(tmp, 'blocked')
    fs.mkdirSync(path.join(dirs.blocked, 'ptyhost'), { recursive: true })
    fs.writeFileSync(path.join(dirs.blocked, 'ptyhost', 'ptyhost.exe'), 'MZ not a real program')
    process.env.TERMBRIDGE_TEST_HELPER_DIR = dirs.blocked
    process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR = '225'
    await retry(id)
    await waitFor(async () => has(await h.rows(id), 'error 225'), 10000, 'the blocked message')
    rows = await h.rows(id)
    check('local, blocked 225: says it is there but not allowed to run, and why', has(rows, 'It is there, but Windows or your security software did not let it run') && has(rows, 'file contains a virus (error 225)') && has(rows, 'AppLocker'))
    await h.shot('helper-blocked-local')
    process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR = '1260'
    await retry(id)
    await waitFor(async () => has(await h.rows(id), 'error 1260'), 10000, 'the 1260 message')
    check('local, blocked 1260: a group policy', has(await h.rows(id), 'group policy or AppLocker blocked it (error 1260)'))
    process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR = '4551'
    await retry(id)
    await waitFor(async () => has(await h.rows(id), 'error 4551'), 10000, 'the 4551 message')
    check('local, blocked 4551: Smart App Control', has(await h.rows(id), 'Smart App Control blocked it (error 4551)'))

    // ---- 4. The program is there but does not start (any other error).
    process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR = 'EBADF'
    await retry(id)
    await waitFor(async () => has(await h.rows(id), 'could not be started'), 10000, 'the could-not-start message')
    rows = await h.rows(id)
    check('local, cannot start: says it is there but could not be started and what to try', has(rows, 'It is there, but it could not be started (EBADF)') && has(rows, 'Try reinstalling TermBridge'))

    // ---- 5. Everything in order again: the same tab starts, the button goes.
    delete process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR
    delete process.env.TERMBRIDGE_TEST_HELPER_DIR
    await retry(id)
    await waitFor(async () => (await h.tabInfo()).find((x) => x.id === id)?.connected, 20000, 'the shell to start with the real helper')
    check('local, recovered: the tab connects and the button is gone', !(await barState(id)))
    await js(`document.querySelector('.tab[data-session-id=${q(id)}] > button').click()`)
    await sleep(300)

    // ---- 6. COM port tab and RDP tab use the same lookup.
    process.env.TERMBRIDGE_TEST_HELPER_DIR = dirs.noFile
    fs.mkdirSync(path.join(dirs.noFile, 'serialhost'), { recursive: true })
    await saveHost({ protocol: 'serial', name: 'helper-serial-zq', host: 'serial', port: 0, serial: { port: 'COM8', baud: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' }, enter: 'cr' })
    const sid = await openHost('helper-serial-zq')
    await waitClosed(sid)
    rows = await h.rows(sid)
    check('serial, no file: COM port tabs say what they need and where', has(rows, 'COM port tabs need a small helper program, serialhost.exe') && has(rows, path.join(dirs.noFile, 'serialhost')) && has(rows, 'Antivirus software often removes unsigned programs'))
    check('serial, no file: button and retry hint', (await barState(sid)) && has(rows, 'Press Enter to try again.'))
    await h.shot('helper-missing-serial')
    await js(`document.querySelector('.tab[data-session-id=${q(sid)}] > button').click()`)
    await sleep(300)
    process.env.TERMBRIDGE_TEST_HELPER_DIR = bare
    await saveHost({ protocol: 'rdp', name: 'helper-rdp-zq', host: '127.0.0.1', port: 3389, username: 'tester' })
    const rid = await openHost('helper-rdp-zq')
    await waitClosed(rid)
    const rdpText = await js(`document.querySelector('.term[data-session-id=${q(rid)}] .desktop-overlay p')?.textContent ?? ''`)
    check('rdp, no folder: the overlay names rdphost.exe and its folder, and the button shows', has(rdpText, 'Remote Desktop (RDP) tabs need a small helper program, rdphost.exe') && has(rdpText, path.join(bare, 'rdphost')) && has(rdpText, 'That folder is missing') && (await barState(rid)))
    await h.shot('helper-missing-rdp')
    await clickBar(rid)
    check('rdp, no folder: "Open the folder" opens the existing parent', opened().at(-1) === bare)
    await js(`document.querySelector('.tab[data-session-id=${q(rid)}] > button').click()`)
    await sleep(300)
    // Blocked: serial and RDP start through the same hook.
    fs.mkdirSync(path.join(dirs.blocked, 'serialhost'), { recursive: true })
    fs.writeFileSync(path.join(dirs.blocked, 'serialhost', 'serialhost.exe'), 'MZ not a real program')
    fs.mkdirSync(path.join(dirs.blocked, 'rdphost'), { recursive: true })
    fs.writeFileSync(path.join(dirs.blocked, 'rdphost', 'rdphost.exe'), 'MZ not a real program')
    process.env.TERMBRIDGE_TEST_HELPER_DIR = dirs.blocked
    process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR = '225'
    const sid2 = await openHost('helper-serial-zq')
    await waitClosed(sid2)
    check('serial, blocked 225: names the error', has(await h.rows(sid2), 'serialhost.exe') && has(await h.rows(sid2), 'error 225'))
    const rid2 = await openHost('helper-rdp-zq')
    await waitClosed(rid2)
    check('rdp, blocked 225: names the error', has(await js(`document.querySelector('.term[data-session-id=${q(rid2)}] .desktop-overlay p')?.textContent ?? ''`), 'error 225'))
    for (const x of [sid2, rid2]) await js(`document.querySelector('.tab[data-session-id=${q(x)}] > button').click()`)
    delete process.env.TERMBRIDGE_TEST_HELPER_SPAWN_ERROR

    // ---- 7. The event log: fixed words and a category, never a folder.
    const events = await h.events()
    const text = events.map((e) => e.message)
    const want = [
      'Local terminal helper missing (folder absent)',
      'Local terminal helper missing (file absent)',
      'Local terminal helper blocked (225)',
      'Local terminal helper blocked (1260)',
      'Local terminal helper blocked (4551)',
      'Local terminal helper could not be started',
      'Serial port helper missing (file absent)',
      'Serial port helper blocked (225)'
    ]
    const missing = want.filter((w) => !text.some((m) => m === w))
    check('event log: the fixed wording for every variant', missing.length === 0)
    hm.missingEvents = missing
    check('event log: RDP failures are logged as "RDP helper ..." with the same wording', text.some((m) => m.includes('RDP helper missing (folder absent)')) && text.some((m) => m.includes('RDP helper blocked (225)')))
    // Only the lines about the helpers: the rest of the log is checked by the other sections.
    const all = JSON.stringify(events.filter((e) => /helper|could not connect/i.test(e.message))).toLowerCase()
    const escaped = (x) => JSON.stringify(x).slice(1, -1).toLowerCase()
    const leaks = [path.basename(tmp), 'termbridge-helper-', os.tmpdir(), os.homedir(), os.userInfo().username, 'ptyhost.exe', 'serialhost.exe', 'rdphost.exe'].filter((x) => x && (all.includes(x.toLowerCase()) || all.includes(escaped(x))))
    hm.leaks = leaks
    check('event log: no folder, user name or program path in it', leaks.length === 0)
    const logFiles = (() => {
      try {
        const dir = path.join(t.profile, 'logs')
        return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')) : []
      } catch {
        return []
      }
    })()
    check('event log files on disk: no helper folder either', logFiles.every((f) => !f.toLowerCase().includes('termbridge-helper-')))
    hm.ok = hm.failed.length === 0
  } catch (err) {
    hm.error = err.message
    hm.failed.push(`threw: ${err.message}`)
  } finally {
    for (const [k, v] of [['TERMBRIDGE_TEST_HELPER_DIR', keepEnv.dir], ['TERMBRIDGE_TEST_HELPER_OPEN', keepEnv.open], ['TERMBRIDGE_TEST_HELPER_SPAWN_ERROR', keepEnv.err]]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      // A temp folder left behind is harmless.
    }
  }
  return hm
}
