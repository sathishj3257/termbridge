// The "ui.tabHighlight" section of scripts/smoke.cjs (0.26.0): Settings > Tabs, the current-tab highlight (Subtle / Bold / Strong, automatic or picked
// colour) and the focused-pane outline in split view. Run by smoke.cjs inside its app, against its throwaway profile; runs last, because it reloads the page.
// Only computed styles are looked at (what the user sees), plus the saved settings after a reload (what a restart does).
const q = JSON.stringify

module.exports = async function tabHighlight(t) {
  const { wc, win, js, waitFor, sleep, fs, path, tabWindows, shotDir } = t
  const th = { ok: false }
  const SETTINGS = 'termbridge.settings'
  const inW = (w, code) => w.executeJavaScript(code, true)
  const focusWin = async (w) => {
    const bw = require('electron').BrowserWindow.fromWebContents(w)
    bw.show()
    bw.focus()
    w.focus()
    await sleep(200)
  }
  const shot = async (name, w = wc) => {
    if (!shotDir) return
    fs.mkdirSync(shotDir, { recursive: true })
    fs.writeFileSync(path.join(shotDir, `${name}.png`), (await w.capturePage()).toPNG())
  }
  const reload = async () => {
    wc.reload()
    await sleep(800)
    await waitFor(() => js('!!window.api'), 8000, 'reload')
    await sleep(500)
  }
  const tabCount = () => js(`document.querySelectorAll('#tabs .tab').length`)
  const connected = () => js(`document.querySelectorAll('#tabs .tab .dot.connected').length`)
  const ensureTabs = async (n) => {
    // A restore question after a reload (if any) is not wanted here.
    await js(`document.querySelector('#restore-no, #restore-dismiss')?.click()`).catch(() => {})
    for (let i = await tabCount(); i < n; i++) {
      await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'smoke box').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
      await sleep(300)
    }
    await waitFor(async () => (await connected()) >= n, 30000, `${n} connected tabs`)
  }
  const openSettings = async () => {
    await js(`document.querySelector('#open-settings').click()`)
    await sleep(250)
  }
  const closeSettings = async () => {
    await js(`document.querySelector('#settings-dialog').close()`)
    await sleep(250)
  }
  const chooseMode = (mode) => js(`(() => { const s = document.querySelector('[name="tabHighlight"]'); s.value = ${q(mode)}; s.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const pickColor = (hex) =>
    js(`(() => { const a = document.querySelector('#hl-auto'); if (a.checked) a.click(); const c = document.querySelector('#hl-color'); c.value = ${q(hex)}; c.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const autoColor = () => js(`(() => { const a = document.querySelector('#hl-auto'); if (!a.checked) a.click() })()`)
  const setOutline = (on) => js(`(() => { const c = document.querySelector('[name="paneOutline"]'); if (c.checked !== ${on}) c.click() })()`)
  const chooseSplit = async (label) => {
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label').textContent === ${q(label)}).click()`)
    await sleep(500)
  }

  // What the user sees of the tabs: colours as numbers, so contrast can be worked out. Run in the page (`w`).
  const PROBE = `(() => {
    const parse = (c) => {
      let h = /^#([0-9a-f]{6})$/i.exec(c)
      if (h) return { r: parseInt(h[1].slice(0, 2), 16), g: parseInt(h[1].slice(2, 4), 16), b: parseInt(h[1].slice(4, 6), 16), a: 1 }
      let m = /^rgba?\\(([^)]+)\\)/.exec(c)
      if (m) { const p = m[1].split(/[ ,\\/]+/).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 } }
      m = /^color\\(srgb ([^)]+)\\)/.exec(c)
      if (m) { const p = m[1].split(/[ \\/]+/).map(Number); return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p.length > 3 ? p[3] : 1 } }
      return { r: 0, g: 0, b: 0, a: 0 }
    }
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b) }
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
    const over = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 })
    const solid = (el) => { for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c.a > 0.99) return c } return { r: 255, g: 255, b: 255, a: 1 } }
    const css = (el, v) => getComputedStyle(el).getPropertyValue(v).trim()
    const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
    const info = (t) => {
      const cs = getComputedStyle(t)
      const bar = solid(document.querySelector('#tabs'))
      const own = parse(cs.backgroundColor)
      const bg = over(own, bar)
      const alpha = Number(cs.opacity)
      const text = over({ ...parse(cs.color), a: alpha }, over({ ...bg, a: 1 }, bar))
      return { active: t.classList.contains('active'), bg: cs.backgroundColor, bgHex: hex(bg), color: cs.color, weight: Number(cs.fontWeight), shadow: cs.boxShadow, opacity: alpha, contrast: Math.round(ratio(text, bg) * 100) / 100, hasShadow: cs.boxShadow !== 'none' }
    }
    const tabs = [...document.querySelectorAll('#tabs .tab')]
    const root = document.documentElement
    return {
      mode: document.body.dataset.tabHl, hl: hex(parse(getComputedStyle(root).getPropertyValue('--hl').trim() || '#000')), inlineHl: root.style.getPropertyValue('--hl'), accent: css(root, '--accent'), onHl: css(root, '--on-hl'),
      active: tabs.filter((t) => t.classList.contains('active')).map(info)[0], inactive: tabs.filter((t) => !t.classList.contains('active') && !t.classList.contains('shown')).map(info)[0]
    }
  })()`
  const look = (w = wc) => inW(w, PROBE)
  const hexOf = (rgbText) => {
    const m = /rgba?\((\d+), (\d+), (\d+)/.exec(rgbText)
    return m ? '#' + [m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, '0')).join('') : rgbText
  }
  const differs = (a, b) => a.bg !== b.bg || a.shadow !== b.shadow || a.opacity !== b.opacity || a.weight !== b.weight || a.color !== b.color
  const terms = () => js(`(() => { const a = document.querySelector('.term.active'); const s = a ? getComputedStyle(a, '::after').boxShadow : 'none'; return { shown: document.querySelectorAll('.term.shown').length, multi: document.querySelector('#terms').classList.contains('multi'), shadow: s } })()`)

  // ---- 1. Defaults: a profile that never set it gets Bold, automatic colour, outline on.
  await js(`(() => { const k = ${q(SETTINGS)}; const s = JSON.parse(localStorage.getItem(k) ?? '{}'); delete s.tabHighlight; delete s.tabHighlightColor; delete s.paneOutline; localStorage.setItem(k, JSON.stringify(s)) })()`)
  await reload()
  await ensureTabs(3)
  let l = await look()
  th.defaultBold = l.mode === 'bold' && l.inlineHl === '' && (await js(`document.body.classList.contains('pane-outline')`))
  await openSettings()
  th.defaultForm = await js(`document.querySelector('[name="tabHighlight"]').value === 'bold' && document.querySelector('#hl-auto').checked && document.querySelector('#hl-color').disabled && document.querySelector('[name="paneOutline"]').checked`)
  th.hasOptions = await js(`[...document.querySelector('[name="tabHighlight"]').options].map(o => o.value).join()`) === 'subtle,bold,strong'

  // ---- 2. Each mode, dark theme: the current tab differs from the others, and reads well.
  const modes = {}
  for (const mode of ['subtle', 'bold', 'strong']) {
    await chooseMode(mode)
    await sleep(200)
    const x = await look()
    modes[mode] = x
    await closeSettings()
    await shot(`tabs-${mode}-dark`)
    await openSettings()
  }
  const sub = modes.subtle
  const bold = modes.bold
  const strong = modes.strong
  th.modes = { subtle: sub.active.shadow, bold: bold.active.shadow, strong: strong.active.bgHex }
  th.subtleSameAsBefore = sub.mode === 'subtle' && sub.active.weight < 600 && sub.inactive.opacity === 1 && sub.active.hasShadow && !sub.inactive.hasShadow && /\b2px\b/.test(sub.active.shadow)
  th.subtleDiffers = differs(sub.active, sub.inactive)
  th.boldDiffers = bold.mode === 'bold' && differs(bold.active, bold.inactive) && bold.active.weight >= 600 && bold.inactive.weight < 600 && bold.inactive.opacity < 1 && bold.active.opacity === 1 && /\b3px\b/.test(bold.active.shadow) && bold.active.bgHex !== sub.active.bgHex
  th.strongDiffers = strong.mode === 'strong' && differs(strong.active, strong.inactive) && strong.active.weight >= 600 && strong.inactive.opacity < 1 && strong.active.bgHex === strong.hl && strong.active.bgHex !== bold.active.bgHex && strong.active.color !== bold.active.color
  th.readableDark = [sub, bold, strong].every((m) => m.active.contrast >= 4.5 && m.inactive.contrast >= 3)
  th.readableValues = [sub, bold, strong].map((m) => `${m.mode}: ${m.active.contrast}/${m.inactive.contrast}`).join(' ')

  // ---- 3. A host's colour stripe stays visible in every mode (on the active and the inactive tab).
  const stripe = await js(`(() => {
    const tabs = [...document.querySelectorAll('#tabs .tab')]
    for (const t of tabs) { t.classList.add('colored'); t.style.setProperty('--host-color', '#00ff00') }
    const out = {}
    for (const mode of ['subtle', 'bold', 'strong']) {
      document.body.dataset.tabHl = mode
      out[mode] = tabs.map((t) => getComputedStyle(t).boxShadow.includes('rgb(0, 255, 0)'))
    }
    for (const t of tabs) { t.classList.remove('colored'); t.style.removeProperty('--host-color') }
    document.body.dataset.tabHl = ${q(strong.mode)}
    return out
  })()`)
  th.stripeVisible = ['subtle', 'bold', 'strong'].every((m) => stripe[m].every(Boolean))
  await chooseMode('bold')

  // ---- 4. A picked colour is used: the bar in Bold, the whole tab in Strong; automatic goes back to the accent. Shown outline too.
  await pickColor('#ff8800')
  await sleep(200)
  l = await look()
  th.pickedBold = l.inlineHl === '#ff8800' && l.hl === '#ff8800' && hexOf(l.active.shadow) === '#ff8800' && l.active.shadow.includes('rgb(255, 136, 0)')
  await chooseMode('strong')
  await sleep(200)
  l = await look()
  th.pickedStrong = l.active.bgHex === '#ff8800' && l.active.contrast >= 4.5
  await closeSettings()
  await shot('tabs-strong-picked')
  await openSettings()
  await autoColor()
  await sleep(200)
  l = await look()
  th.autoBack = l.inlineHl === '' && l.active.bgHex === l.hl && l.hl !== '#ff8800'

  // ---- 5. Focused-pane outline: only with more than one pane shown, 2px, in the highlight colour; off = none.
  await chooseMode('bold')
  await closeSettings()
  let tm = await terms()
  th.outlineSingle = tm.shown === 1 && tm.shadow === 'none'
  await chooseSplit('2 columns')
  await waitFor(async () => (await terms()).shown === 2, 5000, 'two panes')
  tm = await terms()
  th.outlineTwoPanes = tm.multi && /\b2px\b/.test(tm.shadow) && tm.shadow.includes('inset')
  const colorOf = (shadow) => hexOf(shadow)
  th.outlineIsHighlight = colorOf(tm.shadow) === (await look()).hl
  await shot('split-focused-outline')
  const otherPane = await js(`(() => { const o = [...document.querySelectorAll('.term.shown')].find(p => !p.classList.contains('active')); return getComputedStyle(o, '::after').boxShadow })()`)
  th.onlyFocused = otherPane === 'none'
  await openSettings()
  await pickColor('#ff8800')
  await sleep(200)
  tm = await terms()
  th.outlinePicked = tm.shadow.includes('rgb(255, 136, 0)')
  await setOutline(false)
  await sleep(200)
  tm = await terms()
  th.outlineOff = tm.shadow === 'none'
  await setOutline(true)
  await autoColor()
  await closeSettings()
  await chooseSplit('Single pane')
  tm = await terms()
  th.outlineGoneSingle = tm.shown === 1 && tm.shadow === 'none'

  // ---- 6. Light theme: Bold and Strong stay readable (the colour scheme changes the page the way another window's change does).
  const stored = await js(`localStorage.getItem(${q(SETTINGS)})`)
  const light = { background: '#ffffff', foreground: '#1f2328', cursor: '#1f2328', selection: '#b6d5ff', cursorStyle: 'block', cursorBlink: true, boldBright: true, ansi: ['#24292f', '#cf222e', '#116329', '#7d4e00', '#0969da', '#8250df', '#1b7c83', '#6e7781', '#57606a', '#a40e26', '#1a7f37', '#633c01', '#218bff', '#a475f9', '#3192aa', '#8c959f'] }
  const applyStored = (patch) =>
    js(`(() => { const k = ${q(SETTINGS)}; const s = JSON.parse(localStorage.getItem(k)); Object.assign(s, ${JSON.stringify(patch)}); localStorage.setItem(k, JSON.stringify(s)); window.dispatchEvent(new StorageEvent('storage', { key: k })) })()`)
  const lightLooks = {}
  for (const mode of ['subtle', 'bold', 'strong']) {
    await applyStored({ colors: light, tabHighlight: mode })
    await sleep(300)
    lightLooks[mode] = await look()
    if (mode === 'bold') await shot('tabs-bold-light')
    if (mode === 'strong') await shot('tabs-strong-light')
  }
  th.lightReadable = Object.values(lightLooks).every((m) => m.active.contrast >= 4.5 && m.inactive.contrast >= 3) && lightLooks.bold.active.bgHex !== lightLooks.bold.inactive.bgHex
  th.lightValues = Object.values(lightLooks).map((m) => `${m.mode}: ${m.active.contrast}/${m.inactive.contrast}`).join(' ')
  th.lightDiffers = ['subtle', 'bold', 'strong'].every((m) => differs(lightLooks[m].active, lightLooks[m].inactive))
  await js(`localStorage.setItem(${q(SETTINGS)}, ${q(stored)})`)
  await reload()
  await ensureTabs(3)

  // ---- 7. A detached window follows the setting: the mode, the colour and the outline.
  await openSettings()
  await chooseMode('strong')
  await pickColor('#2a9d8f')
  await closeSettings()
  await js(`document.querySelector('.tab.active')?.click()`)
  await js(`document.querySelector('.term.active .xterm-helper-textarea')?.focus()`)
  await focusWin(wc)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'D', modifiers: ['control', 'shift'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'D', modifiers: ['control', 'shift'] })
  await waitFor(() => tabWindows().length === 2, 15000, 'the detached window')
  const dw = tabWindows().find((w) => w !== win)
  const dwc = dw.webContents
  await waitFor(async () => !dwc.isLoading() && (await inW(dwc, `document.querySelectorAll('#tabs .tab').length`).catch(() => 0)) === 1, 20000, 'tab in the detached window')
  await sleep(500)
  const dl = await look(dwc)
  th.detachedFollows = dl.mode === 'strong' && dl.inlineHl === '#2a9d8f' && dl.active.bgHex === '#2a9d8f' && dl.active.contrast >= 4.5
  await shot('tabs-strong-detached', dwc)
  // A change made in the main window reaches it.
  await js(`(() => { const k = ${q(SETTINGS)}; const s = JSON.parse(localStorage.getItem(k)); s.tabHighlight = 'bold'; s.tabHighlightColor = ''; localStorage.setItem(k, JSON.stringify(s)) })()`)
  await waitFor(async () => (await look(dwc)).mode === 'bold', 5000, 'detached window follows a change')
  th.detachedChange = (await look(dwc)).inlineHl === ''
  // Back home.
  await focusWin(dwc)
  await inW(dwc, `document.querySelector('.term.active .xterm-helper-textarea')?.focus()`)
  dwc.sendInputEvent({ type: 'keyDown', keyCode: 'D', modifiers: ['control', 'shift'] })
  dwc.sendInputEvent({ type: 'keyUp', keyCode: 'D', modifiers: ['control', 'shift'] })
  await waitFor(() => dw.isDestroyed(), 20000, 'detached window closed')
  await sleep(500)
  await focusWin(wc)

  // ---- 8. What was chosen is kept: Strong, a picked colour and the outline off come back after a reload (a restart).
  await openSettings()
  await chooseMode('strong')
  await pickColor('#ff8800')
  await setOutline(false)
  await closeSettings()
  const savedNow = await js(`(() => { const s = JSON.parse(localStorage.getItem(${q(SETTINGS)})); return { m: s.tabHighlight, c: s.tabHighlightColor, o: s.paneOutline } })()`)
  th.saved = savedNow.m === 'strong' && savedNow.c === '#ff8800' && savedNow.o === false
  await reload()
  await ensureTabs(2)
  l = await look()
  th.persists = l.mode === 'strong' && l.inlineHl === '#ff8800' && l.active.bgHex === '#ff8800' && !(await js(`document.body.classList.contains('pane-outline')`))
  await openSettings()
  th.persistsForm = await js(`document.querySelector('[name="tabHighlight"]').value === 'strong' && !document.querySelector('#hl-auto').checked && document.querySelector('#hl-color').value === '#ff8800' && !document.querySelector('[name="paneOutline"]').checked`)
  // Cancel goes back to what it was when Settings opened.
  await chooseMode('subtle')
  await js(`document.querySelector('#settings-cancel').click()`)
  await sleep(300)
  th.cancelUndoes = (await look()).mode === 'strong'
  // A damaged saved value falls back to the default.
  await js(`(() => { const k = ${q(SETTINGS)}; const s = JSON.parse(localStorage.getItem(k)); s.tabHighlight = 'loud'; s.tabHighlightColor = 'red'; s.paneOutline = 'yes'; localStorage.setItem(k, JSON.stringify(s)) })()`)
  await reload()
  l = await look().catch(() => ({}))
  th.damagedFallsBack = l.mode === 'bold' && l.inlineHl === '' && (await js(`document.body.classList.contains('pane-outline')`))
  // Put the settings back to the defaults for whatever runs next.
  await js(`(() => { const k = ${q(SETTINGS)}; const s = JSON.parse(localStorage.getItem(k)); s.tabHighlight = 'bold'; s.tabHighlightColor = ''; s.paneOutline = true; localStorage.setItem(k, JSON.stringify(s)) })()`)

  th.ok = !!(th.defaultBold && th.defaultForm && th.hasOptions && th.subtleSameAsBefore && th.subtleDiffers && th.boldDiffers && th.strongDiffers && th.readableDark && th.stripeVisible && th.pickedBold && th.pickedStrong && th.autoBack &&
    th.outlineSingle && th.outlineTwoPanes && th.outlineIsHighlight && th.onlyFocused && th.outlinePicked && th.outlineOff && th.outlineGoneSingle && th.lightReadable && th.lightDiffers &&
    th.detachedFollows && th.detachedChange && th.saved && th.persists && th.persistsForm && th.cancelUndoes && th.damagedFallsBack)
  return th
}
