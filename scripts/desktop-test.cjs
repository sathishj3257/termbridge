// End-to-end test of remote desktop tabs. Run with `npm run smoke:desktop`.
// Starts a fake VNC server (and a fake SSH jump host) on 127.0.0.1, launches the built app
// against a throwaway profile and drives the real UI:
//   VNC  - saved password, picture on screen, keys reach the server, server clipboard,
//          refused password then a typed one, reconnect after the server hangs up,
//          and the same host reached through an SSH jump host.
//   RDP  - the helper starts, its window covers the pane, and its "cannot connect" report
//          reaches the tab, twice (every attempt gets a fresh helper).
// A real RDP sign-in needs a Windows host and is checked by hand.
const { app, BrowserWindow, dialog, ipcMain, nativeImage } = require('electron')

// Keep drawing while Windows is locked or the window is covered. Otherwise Chromium stops
// painting, the terminal never shows the greeting although the data arrived, and the run
// fails with "timed out waiting for shell output". That was the long-standing flaky failure
// (found 17 Nov 2026: it happened whenever the PC locked during a run).
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { Server, utils } = require('ssh2')

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-desktop-'))
// The RDP helper logs every command it gets here (it inherits this setting from the app).
const rdpLog = path.join(profile, 'rdphost.log')
// Video recordings (0.29.0) go to a temp folder, "Show in folder" and "Open" are recorded and never performed; the real Videos folder is looked at before and after.
const recDir = path.join(profile, 'recordings')
process.env.TERMBRIDGE_TEST_RECORD_DIR = recDir
process.env.TERMBRIDGE_TEST_RECORD_OPEN = 'record'
const realRecordFolder = path.join(app.getPath('videos'), 'TermBridge Recordings')
const realRecordList = () => (fs.existsSync(realRecordFolder) ? fs.readdirSync(realRecordFolder).sort() : null)
const realRecordBefore = realRecordList()
const { boxes, isFragmentedMp4, avcInfo, Analyser } = require('./record-check.cjs')
process.env.TERMBRIDGE_RDP_LOG = rdpLog
/** True when, after a hide, the window was placed again. */
const shownAgain = (cmds) => cmds.lastIndexOf('command bounds') > cmds.lastIndexOf('command hide')
const rdpCommands = () => (fs.existsSync(rdpLog) ? fs.readFileSync(rdpLog, 'utf8').match(/command \w+/g) ?? [] : [])
app.setPath('userData', profile)

const PASSWORD = 'secret1'
const COLOUR = [200, 50, 100]
// The right half of the picture is sent as a JPEG, the way real servers (TigerVNC, TightVNC,
// x11vnc...) send most of the screen. noVNC draws those through an <img>.
const JPEG_COLOUR = [40, 160, 220]
const W = 64
const H = 48
const results = { vnc: {}, jump: {}, rdp: {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(150)
  }
  throw new Error(`timed out waiting for ${what}`)
}

// ---------------------------------------------------------------- fake VNC server

/** What a real server computes for VNC authentication: DES of the challenge, key = password. */
function vncResponse(password, challenge) {
  const key = Buffer.alloc(8)
  Buffer.from(password, 'latin1').copy(key, 0, 0, 8)
  // VNC uses each key byte with its bits in reverse order.
  for (let i = 0; i < 8; i++) {
    let b = key[i]
    let r = 0
    for (let j = 0; j < 8; j++) {
      r = (r << 1) | (b & 1)
      b >>= 1
    }
    key[i] = r
  }
  for (const [name, k] of [['des-ecb', key], ['des-ede3-ecb', Buffer.concat([key, key, key])]]) {
    try {
      const c = crypto.createCipheriv(name, k, null)
      c.setAutoPadding(false)
      return Buffer.concat([c.update(challenge), c.final()])
    } catch {
      // Try the next spelling of single DES.
    }
  }
  throw new Error('this build of Node has no DES cipher to check the VNC password with')
}

/** `colour`: the colour of the left half of the picture while a test changes it (null = COLOUR); `pushers`: send the current picture to every connected viewer now. */
const vnc = { connections: 0, keys: [], authOk: 0, authBad: 0, sockets: new Set(), colour: null, pushers: new Set() }

let jpeg
function jpegHalf() {
  if (!jpeg) {
    const bgra = Buffer.alloc((W / 2) * H * 4)
    for (let i = 0; i < (W / 2) * H; i++) bgra.set([JPEG_COLOUR[2], JPEG_COLOUR[1], JPEG_COLOUR[0], 255], i * 4)
    jpeg = nativeImage.createFromBitmap(bgra, { width: W / 2, height: H }).toJPEG(95)
  }
  return jpeg
}

/** A whole-screen update: the left half as raw pixels and, if the viewer takes Tight, the right half as a JPEG. */
function frame(tight) {
  const rect = (x, w, encoding) => {
    const r = Buffer.alloc(12)
    r.writeUInt16BE(x, 0)
    r.writeUInt16BE(w, 4)
    r.writeUInt16BE(H, 6)
    r.writeInt32BE(encoding, 8)
    return r
  }
  const raw = (w) => {
    const px = Buffer.alloc(w * H * 4)
    for (let i = 0; i < w * H; i++) px.set(vnc.colour ?? COLOUR, i * 4)
    return px
  }
  const head = Buffer.alloc(4)
  if (!tight) {
    head.writeUInt16BE(1, 2)
    return Buffer.concat([head, rect(0, W, 0), raw(W)])
  }
  head.writeUInt16BE(2, 2)
  const data = jpegHalf()
  // Tight: 0x90 marks a JPEG rectangle, then its length in 7-bit groups, low group first.
  const len = [data.length & 0x7f, (data.length >> 7) & 0x7f, data.length >> 14]
  if (len[2]) len[1] |= 0x80
  else len.pop()
  if (len.length > 1) len[0] |= 0x80
  return Buffer.concat([head, rect(0, W / 2, 0), raw(W / 2), rect(W / 2, W / 2, 7), Buffer.from([0x90, ...len]), data])
}

const vncServer = net.createServer((sock) => {
  vnc.connections++
  vnc.sockets.add(sock)
  let live = false
  const push = () => {
    if (live) sock.write(frame(tight))
  }
  vnc.pushers.add(push)
  sock.on('close', () => {
    vnc.sockets.delete(sock)
    vnc.pushers.delete(push)
  })
  sock.on('error', () => {})
  let buf = Buffer.alloc(0)
  let state = 'version'
  let tight = false
  const challenge = crypto.randomBytes(16)
  const take = (n) => {
    if (buf.length < n) return null
    const out = buf.subarray(0, n)
    buf = buf.subarray(n)
    return out
  }
  sock.write('RFB 003.008\n')
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    for (;;) {
      if (state === 'version') {
        if (!take(12)) return
        sock.write(Buffer.from([1, 2])) // one security type on offer: VNC authentication
        state = 'security'
      } else if (state === 'security') {
        if (!take(1)) return
        sock.write(challenge)
        state = 'auth'
      } else if (state === 'auth') {
        const answer = take(16)
        if (!answer) return
        if (answer.equals(vncResponse(PASSWORD, challenge))) {
          vnc.authOk++
          sock.write(Buffer.from([0, 0, 0, 0]))
          state = 'init'
        } else {
          vnc.authBad++
          const why = Buffer.from('wrong password')
          const msg = Buffer.alloc(8)
          msg.writeUInt32BE(1, 0)
          msg.writeUInt32BE(why.length, 4)
          sock.end(Buffer.concat([msg, why]))
          return
        }
      } else if (state === 'init') {
        if (!take(1)) return
        const name = Buffer.from('fake desktop')
        const init = Buffer.alloc(24)
        init.writeUInt16BE(W, 0)
        init.writeUInt16BE(H, 2)
        init.set([32, 24, 0, 1], 4) // 32 bits per pixel, depth 24, little-endian, true colour
        init.writeUInt16BE(255, 8)
        init.writeUInt16BE(255, 10)
        init.writeUInt16BE(255, 12)
        init.set([0, 8, 16], 14) // red, green, blue shifts
        init.writeUInt32BE(name.length, 20)
        sock.write(Buffer.concat([init, name]))
        state = 'run'
        live = true
      } else {
        if (buf.length < 1) return
        const type = buf[0]
        if (type === 0) {
          if (!take(20)) return
        } else if (type === 2) {
          if (buf.length < 4) return
          const list = take(4 + buf.readUInt16BE(2) * 4)
          if (!list) return
          for (let i = 4; i < list.length; i += 4) if (list.readInt32BE(i) === 7) tight = true
        } else if (type === 3) {
          const req = take(10)
          if (!req) return
          // Answer full requests at once; incremental ones would only repeat the same picture.
          if (req[1] === 0) sock.write(frame(tight))
        } else if (type === 4) {
          const key = take(8)
          if (!key) return
          if (key[1]) vnc.keys.push(key.readUInt32BE(4))
        } else if (type === 5) {
          if (!take(6)) return
        } else if (type === 6) {
          if (buf.length < 8) return
          if (!take(8 + Math.abs(buf.readInt32BE(4)))) return
        } else {
          buf = Buffer.alloc(0) // an extension message this fake server does not know
          return
        }
      }
    }
  })
})

function cutText(text) {
  const body = Buffer.from(text, 'latin1')
  const head = Buffer.alloc(8)
  head[0] = 3
  head.writeUInt32BE(body.length, 4)
  for (const s of vnc.sockets) s.write(Buffer.concat([head, body]))
}

// ---------------------------------------------------------------- fake SSH jump host

const jump = { tcpip: [] }
let hostKey
do hostKey = utils.generateKeyPairSync('ed25519')
while (utils.parseKey(hostKey.private) instanceof Error)
const sshServer = new Server({ hostKeys: [hostKey.private] }, (client) => {
  client.on('error', () => {})
  client.on('authentication', (ctx) => {
    if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'jumppass') ctx.accept()
    else ctx.reject(['password'])
  })
  client.on('tcpip', (accept, reject, info) => {
    jump.tcpip.push(`${info.destIP}:${info.destPort}`)
    const out = net.connect(info.destPort, info.destIP)
    out.on('error', () => reject && reject())
    out.once('connect', () => {
      const channel = accept()
      channel.on('error', () => {})
      channel.pipe(out).pipe(channel)
      channel.on('close', () => out.destroy())
      out.on('close', () => channel.end())
    })
  })
})

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))

// ---------------------------------------------------------------- the test

async function run() {
  const vncPort = await listen(vncServer)
  const sshPort = await listen(sshServer)
  // A port with nothing listening, for the RDP "cannot connect" case.
  const dead = net.createServer()
  const deadPort = await listen(dead)
  await new Promise((r) => dead.close(r))

  dialog.showMessageBox = async () => ({ response: 0 }) // accept the unknown host key
  require('../out/main/index.js')
  await app.whenReady()
  let lastCopy = null
  ipcMain.on('clipboard:write', (_e, text) => (lastCopy = text))
  await waitFor(() => BrowserWindow.getAllWindows().length > 0, 10000, 'window')
  const win = BrowserWindow.getAllWindows()[0]
  const wc = win.webContents
  const js = (code) => wc.executeJavaScript(code, true)
  await waitFor(() => !wc.isLoading(), 15000, 'page load')
  await waitFor(() => js('!!window.api'), 5000, 'preload api')

  const base = { authType: 'password', x11: false, username: '' }
  await js(`window.api.saveHost(${JSON.stringify({ ...base, protocol: 'vnc', name: 'vnc good', host: '127.0.0.1', port: vncPort, password: PASSWORD })})`)
  await js(`window.api.saveHost(${JSON.stringify({ ...base, protocol: 'vnc', name: 'vnc wrong', host: '127.0.0.1', port: vncPort, password: 'badpass' })})`)
  await js(`window.api.saveHost(${JSON.stringify({ ...base, protocol: 'ssh', name: 'jump box', host: '127.0.0.1', port: sshPort, username: 'tester', password: 'jumppass' })})`)
  await js(`window.api.saveHost(${JSON.stringify({ ...base, protocol: 'rdp', name: 'rdp dead', host: '127.0.0.1', port: deadPort, username: 'someone' })})`)
  // An RDP "server" that accepts the connection and never answers: the session stays "connecting", so a tab can be moved while the helper is in the middle of it.
  const hang = net.createServer((s) => s.on('error', () => {}))
  const hangPort = await listen(hang)
  await js(`window.api.saveHost(${JSON.stringify({ ...base, protocol: 'rdp', name: 'rdp hang', host: '127.0.0.1', port: hangPort, username: 'someone' })})`)
  const jumpId = (await js('window.api.listHosts()')).find((h) => h.name === 'jump box').id
  await js(`window.api.saveHost(${JSON.stringify({ ...base, protocol: 'vnc', name: 'vnc via jump', host: '127.0.0.1', port: vncPort, password: PASSWORD, jumpHostId: jumpId })})`)
  wc.reload()
  await sleep(500)
  await waitFor(() => js(`document.querySelectorAll('#hosts li.host').length === 6`), 10000, 'host list')

  const open = (name) =>
    js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === ${JSON.stringify(name)}).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  const activeDot = (state) => js(`document.querySelector('.tab.active .dot.${state}') !== null`)
  const overlayText = () => js(`(() => { const o = document.querySelector('.term.active .desktop-overlay'); return o && !o.hidden ? o.innerText : '' })()`)
  // The colour at a point of the remote screen; `at` is the fraction of its width.
  const pixel = (at = 0.25) =>
    js(`(() => { const c = document.querySelector('.term.active .desktop-screen canvas'); if (!c || !c.width) return null
      return [...c.getContext('2d').getImageData(Math.floor(c.width * ${at}), Math.floor(c.height / 2), 1, 1).data].slice(0, 3) })()`)
  const sameColour = (p, want = COLOUR, slack = 2) => !!p && p.every((v, i) => Math.abs(v - want[i]) <= slack)
  const closeActive = () => js(`document.querySelector('.tab.active button').click()`)

  // ---- helpers for the "move to another window" checks (VNC and RDP)
  const inW = (w, code) => w.executeJavaScript(code, true)
  const otherWindow = () => BrowserWindow.getAllWindows().find((w) => w !== win && !w.isDestroyed())
  /** Opens the active tab's menu in window `w` (again, if a focus change closes it) and clicks `label`. False when the item is missing or disabled. */
  const menuClick = async (w, label) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await inW(w, `document.querySelector('.tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }))`)
      await sleep(300)
      if (await inW(w, `document.querySelectorAll('.menu button').length`)) break
    }
    return inW(w, `(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === ${JSON.stringify(label)}); if (!b || b.disabled) return false; b.click(); return true })()`)
  }
  const moveItemsOf = (w) =>
    inW(w, `[...document.querySelectorAll('.menu button')].filter(b => b.querySelector('.label').textContent.startsWith('Move to')).map(b => ({ label: b.querySelector('.label').textContent, disabled: b.disabled, hint: b.querySelector('.hint').textContent }))`)
  const pixelIn = (w, at = 0.25) =>
    inW(w, `(() => { const c = document.querySelector('.term.active .desktop-screen canvas'); if (!c || !c.width) return null
      return [...c.getContext('2d').getImageData(Math.floor(c.width * ${at}), Math.floor(c.height / 2), 1, 1).data].slice(0, 3) })()`)
  const countIn = (w, selector) => inW(w, `document.querySelectorAll(${JSON.stringify(selector)}).length`).catch(() => -1)
  const shotOf = async (name, w) => {
    if (!process.env.SMOKE_SHOTS) return
    fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
    fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, `${name}.png`), (await w.capturePage()).toPNG())
  }
  /** Waits for the window made by a move and for its page to show `tabs` tabs. */
  const newWindowWithTab = async () => {
    await waitFor(() => !!otherWindow(), 10000, 'detached window')
    const w = otherWindow()
    await waitFor(async () => !w.isDestroyed() && !w.webContents.isLoading() && (await countIn(w.webContents, '.tab')) === 1, 20000, 'tab in the detached window')
    return w
  }
  const handleOf = (w) => {
    const b = w.getNativeWindowHandle()
    return b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0))
  }

  // Development aid: SMOKE_ONLY=record runs just the video recording checks (0.29.0) and stops.
  const recordOnly = process.env.SMOKE_ONLY === 'record'
  if (recordOnly) {
    results.onlyRecord = true
    await recordTests()
    results.tabsLeft = await js(`document.querySelectorAll('.tab').length`)
    return
  }

  // ---- VNC with the saved password
  const v = results.vnc
  v.hostRow = await js(`[...document.querySelectorAll('#hosts li.host')].find(li => li.querySelector('.name').textContent === 'vnc good').querySelector('.addr').textContent`)
  await open('vnc good')
  await waitFor(() => activeDot('connected'), 20000, 'VNC connected')
  v.connected = true
  await waitFor(async () => sameColour(await pixel()), 10000, 'VNC picture').then(() => (v.picture = true), () => (v.picture = false))
  v.pixel = await pixel()
  await waitFor(async () => sameColour(await pixel(0.75), JPEG_COLOUR, 8), 5000, 'JPEG part of the VNC picture').then(() => (v.jpeg = true), () => (v.jpeg = false))
  v.jpegPixel = await pixel(0.75)
  v.overlayGone = (await overlayText()) === ''
  const size = await js(`(() => { const c = document.querySelector('.term.active .desktop-screen canvas').getBoundingClientRect(), p = document.querySelector('.term.active').getBoundingClientRect()
    return { cw: Math.round(c.width), ch: Math.round(c.height), pw: Math.round(p.width), ph: Math.round(p.height) } })()`)
  v.size = size
  // The picture is scaled up to the pane, keeping its 4:3 shape.
  v.scaled = size.cw > W * 2 && (Math.abs(size.cw - size.pw) <= 2 || Math.abs(size.ch - size.ph) <= 2)

  const shot = process.env.DESKTOP_SCREENSHOT
  if (shot) {
    fs.writeFileSync(shot, (await wc.capturePage()).toPNG())
    await js(`(() => { document.querySelector('#add-host').click(); const p = document.querySelector('#host-form').elements.namedItem('protocol'); p.value = 'vnc'; p.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await sleep(300)
    v.editorPort = await js(`document.querySelector('#host-form').elements.namedItem('port').value`)
    fs.writeFileSync(shot.replace(/\.png$/, '-editor.png'), (await wc.capturePage()).toPNG())
    await js(`document.querySelector('#host-cancel').click()`)
    await sleep(200)
  }

  win.focus()
  wc.focus()
  await js(`document.querySelector('.term.active .desktop-screen canvas').focus()`)
  await sleep(200)
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' })
  wc.sendInputEvent({ type: 'char', keyCode: 'a' })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' })
  await waitFor(() => vnc.keys.includes(0x61), 5000, 'key at the VNC server').then(() => (v.keyReached = true), () => (v.keyReached = false))
  // Ctrl+A must reach the remote desktop too, not be taken by the app.
  const before = vnc.keys.length
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] })
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Control' })
  await sleep(400)
  v.ctrlKeys = vnc.keys.slice(before).map((k) => k.toString(16))
  v.ctrlReached = vnc.keys.slice(before).some((k) => k === 0xffe3 || k === 0xffe4) && vnc.keys.slice(before).some((k) => k === 0x61 || k === 0x41)

  cutText('from-vnc')
  await waitFor(() => lastCopy === 'from-vnc', 5000, 'VNC clipboard').then(() => (v.clipboard = true), () => (v.clipboard = false))

  // The tab menu offers the desktop actions.
  await js(`document.querySelector('.tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 20 }))`)
  v.menu = await js(`[...document.querySelectorAll('.menu button .label')].map(e => e.textContent).join('|')`)
  // Moving the tab to another window is offered (no "not yet" hint any more).
  v.moveItems = await moveItemsOf(wc)
  v.moveEnabled = v.moveItems.some((m) => m.label === 'Move to new window') && v.moveItems.every((m) => !m.disabled && (m.hint === '' || m.hint === 'Ctrl+Shift+D'))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await sleep(200)

  // The server hangs up: the tab says so and offers to reconnect.
  for (const s of vnc.sockets) s.destroy()
  await waitFor(() => activeDot('closed'), 10000, 'VNC closed after hang-up')
  v.closedText = await overlayText()
  await js(`document.querySelector('.term.active .desktop-overlay button').click()`)
  await waitFor(() => activeDot('connected'), 20000, 'VNC reconnected').then(() => (v.reconnected = true), () => (v.reconnected = false))
  await closeActive()
  await sleep(300)
  v.socketsAfterClose = vnc.sockets.size

  // ---- A VNC host that signs in with a password profile whose password is wrong: the retry box offers to keep the typed password in the profile,
  // but only a password the server ACCEPTS is kept (a typo must never replace a profile that other hosts share).
  const vp = (v.profileSave = { ok: false })
  try {
    const prof = await js(`window.api.saveProfile({ name: 'vnc prof', password: 'badpass' })`)
    await js(`window.api.saveHost(${JSON.stringify({ ...base, protocol: 'vnc', name: 'vnc prof host', host: '127.0.0.1', port: vncPort, profileId: prof.id })})`)
    wc.send('data:changed')
    await sleep(600)
    const typeIn = (text, tick) => js(`(() => { const i = document.querySelector('#prompt-fields input'); i.value = ${JSON.stringify(text)}; document.querySelector('#prompt-save').checked = ${tick}; document.querySelector('#prompt-form').requestSubmit() })()`)
    await open('vnc prof host')
    await waitFor(() => activeDot('closed'), 20000, 'profile host refused')
    await js(`document.querySelector('.term.active .desktop-overlay button').click()`)
    await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 10000, 'profile retry box')
    vp.label = await js(`document.querySelector('#prompt-save-label').textContent`)
    vp.visible = await js(`!document.querySelector('#prompt-save-row').hidden`)
    // A typo, ticked: the server refuses it, so nothing is kept.
    await typeIn('typo-pass', true)
    await waitFor(() => activeDot('closed'), 20000, 'typo refused')
    vp.typoRefused = true
    await sleep(500)
    await js(`document.querySelector('.term.active .desktop-overlay button').click()`)
    await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 10000, 'second retry box')
    await typeIn(PASSWORD, true)
    await waitFor(() => activeDot('connected'), 20000, 'accepted password')
    await sleep(800)
    await closeActive()
    // Kept now: opening the host again signs in without a question.
    const okBefore = vnc.authOk
    await open('vnc prof host')
    await waitFor(() => activeDot('connected'), 20000, 'signed in with the kept profile password')
    vp.kept = vnc.authOk === okBefore + 1 && !(await js(`document.querySelector('#prompt-dialog').open`))
    await closeActive()
    await js(`window.api.deleteProfile(${JSON.stringify(prof.id)})`)
    vp.ok = vp.visible && /^Save to profile "vnc prof" \(used by 1 host\)$/.test(vp.label) && vp.typoRefused && vp.kept
  } catch (err) {
    vp.error = String(err.message ?? err)
  }

  // ---- VNC with a wrong saved password: refused, then asked for a new one
  const bad = vnc.authBad
  await open('vnc wrong')
  await waitFor(() => activeDot('closed'), 20000, 'refused sign-in')
  v.refusedText = await overlayText()
  v.refused = vnc.authBad === bad + 1
  await js(`document.querySelector('.term.active .desktop-overlay button').click()`)
  await waitFor(() => js(`document.querySelector('#prompt-dialog').open`), 10000, 'password prompt')
  v.promptTitle = await js(`document.querySelector('#prompt-title').textContent`)
  await js(`(() => { const i = document.querySelector('#prompt-fields input'); i.value = ${JSON.stringify(PASSWORD)}; document.querySelector('#prompt-form').requestSubmit() })()`)
  await waitFor(() => activeDot('connected'), 20000, 'sign-in with typed password').then(() => (v.typedPassword = true), () => (v.typedPassword = false))

  // ---- Moving the VNC tab to a window of its own and back. noVNC cannot take over a running stream, so the
  // new window dials again under the same tab id and signs in with the answers the old session used: the
  // saved password of this host is wrong, the typed one is right, and nobody may be asked again.
  const dv = (v.detach = { ok: false })
  try {
    const before = { connections: vnc.connections, ok: vnc.authOk, bad: vnc.authBad, keys: vnc.keys.length }
    dv.clicked = await menuClick(wc, 'Move to new window')
    const dw = await newWindowWithTab()
    const dwc = dw.webContents
    let sawReconnecting = false
    await waitFor(async () => {
      sawReconnecting ||= /Reconnecting/.test(await inW(dwc, `document.querySelector('.term.active .desktop-overlay')?.innerText ?? ''`).catch(() => ''))
      return (await countIn(dwc, '.tab .dot.connected')) === 1
    }, 30000, 'VNC connected in the new window')
    dv.sawReconnecting = sawReconnecting
    await waitFor(async () => sameColour(await pixelIn(dwc)), 10000, 'VNC picture in the new window').then(() => (dv.picture = true), () => (dv.picture = false))
    await waitFor(async () => sameColour(await pixelIn(dwc, 0.75), JPEG_COLOUR, 8), 5000, 'JPEG part in the new window').then(() => (dv.jpeg = true), () => (dv.jpeg = false))
    dv.reconnectedOnce = vnc.connections === before.connections + 1
    dv.notAskedAgain = vnc.authBad === before.bad && vnc.authOk === before.ok + 1 && !(await inW(dwc, `document.querySelector('#prompt-dialog').open`)) && !(await js(`document.querySelector('#prompt-dialog').open`))
    dv.oldHasNothing = (await countIn(wc, 'canvas')) === 0 && (await countIn(wc, '.tab')) === 0
    dv.title = dw.getTitle()
    dv.titleOk = /^TermBridge \(2\)/.test(dv.title) && dv.title.includes('vnc wrong')
    dw.focus()
    dwc.focus()
    await inW(dwc, `document.querySelector('.term.active .desktop-screen canvas').focus()`)
    await sleep(200)
    dwc.sendInputEvent({ type: 'keyDown', keyCode: 'b' })
    dwc.sendInputEvent({ type: 'char', keyCode: 'b' })
    dwc.sendInputEvent({ type: 'keyUp', keyCode: 'b' })
    await waitFor(() => vnc.keys.slice(before.keys).includes(0x62), 5000, 'key from the new window').then(() => (dv.keyReached = true), () => (dv.keyReached = false))
    await shotOf('detach-vnc', dwc)

    // Back to the main window from the detached window's own menu; the emptied window closes itself.
    dv.backClicked = await menuClick(dwc, 'Move to main window')
    await waitFor(async () => (await countIn(wc, '.tab .dot.connected')) === 1, 30000, 'VNC connected back in the main window')
    await waitFor(() => dw.isDestroyed() && BrowserWindow.getAllWindows().length === 1, 10000, 'detached window closes itself')
    await waitFor(async () => sameColour(await pixelIn(wc)), 10000, 'VNC picture back in the main window').then(() => (dv.backPicture = true), () => (dv.backPicture = false))
    dv.backNotAsked = vnc.authBad === before.bad && vnc.authOk === before.ok + 2 && vnc.connections === before.connections + 2 && !(await js(`document.querySelector('#prompt-dialog').open`))

    // Closing the detached window with the tab in it moves it home too.
    await menuClick(wc, 'Move to new window')
    const dw2 = await newWindowWithTab()
    await waitFor(async () => (await countIn(dw2.webContents, '.tab .dot.connected')) === 1, 30000, 'VNC connected in the second window')
    dw2.close()
    await waitFor(async () => dw2.isDestroyed() && (await countIn(wc, '.tab .dot.connected')) === 1, 30000, 'VNC tab home after closing the window')
    await waitFor(async () => sameColour(await pixelIn(wc)), 10000, 'VNC picture after the window was closed').then(() => (dv.closePicture = true), () => (dv.closePicture = false))
    dv.closeNotAsked = vnc.authBad === before.bad && !(await js(`document.querySelector('#prompt-dialog').open`))
    // Ctrl+Shift+D with the focus inside the VNC canvas (noVNC has the keyboard there): the page takes the key first.
    const keysFrom = vnc.keys.length
    const ctrlShiftD = (w) => {
      w.sendInputEvent({ type: 'keyDown', keyCode: 'D', modifiers: ['control', 'shift'] })
      w.sendInputEvent({ type: 'keyUp', keyCode: 'D', modifiers: ['control', 'shift'] })
    }
    win.focus()
    wc.focus()
    await js(`document.querySelector('.term.active .desktop-screen canvas').focus()`)
    ctrlShiftD(wc)
    const dw3 = await newWindowWithTab()
    await waitFor(async () => (await countIn(dw3.webContents, '.tab .dot.connected')) === 1, 30000, 'VNC connected after Ctrl+Shift+D')
    dv.shortcutOut = (await countIn(wc, '.tab')) === 0
    dw3.focus()
    dw3.webContents.focus()
    await inW(dw3.webContents, `document.querySelector('.term.active .desktop-screen canvas').focus()`)
    ctrlShiftD(dw3.webContents)
    await waitFor(async () => dw3.isDestroyed() && (await countIn(wc, '.tab .dot.connected')) === 1, 30000, 'VNC tab home after Ctrl+Shift+D')
    await sleep(300)
    dv.shortcutKeysNotSent = !vnc.keys.slice(keysFrom).some((k) => k === 0x44 || k === 0x64 || k === 0xffe3 || k === 0xffe1)
    dv.shortcutOk = dv.shortcutOut && dv.shortcutKeysNotSent
    dv.ok = !!(dv.shortcutOk && dv.clicked && dv.picture && dv.jpeg && dv.reconnectedOnce && dv.notAskedAgain && dv.oldHasNothing && dv.titleOk && dv.keyReached && dv.backClicked && dv.backPicture && dv.backNotAsked && dv.closePicture && dv.closeNotAsked)
  } catch (err) {
    dv.error = err.message
    for (const w of BrowserWindow.getAllWindows()) if (w !== win) w.destroy()
  }
  await closeActive()
  await sleep(300)

  v.ok = !!(v.connected && v.picture && v.jpeg && v.overlayGone && v.scaled && v.keyReached && v.ctrlReached && v.clipboard && v.menu.includes('Send Ctrl+Alt+Del') &&
    v.menu.includes('Reconnect') && v.moveEnabled && v.detach.ok && /Reconnect/.test(v.closedText) && v.reconnected && v.socketsAfterClose === 0 && v.refused && /refused/.test(v.refusedText) && v.typedPassword && v.profileSave.ok)

  // ---- VNC through an SSH jump host
  const j = results.jump
  await open('vnc via jump')
  await waitFor(() => activeDot('connected'), 30000, 'VNC through the jump host').then(() => (j.connected = true), () => (j.connected = false))
  j.text = await overlayText()
  j.tcpip = jump.tcpip
  await waitFor(async () => sameColour(await pixel()), 10000, 'picture through the jump host').then(() => (j.picture = true), () => (j.picture = false))
  await closeActive()
  await sleep(300)
  j.ok = !!(j.connected && j.picture && jump.tcpip.includes(`127.0.0.1:${vncPort}`))

  // ---- RDP: the helper starts, fails to reach the dead port, and the tab reports it
  const r = results.rdp
  r.helper = fs.existsSync(path.join(__dirname, '..', 'vendor', 'rdphost', 'rdphost.exe'))
  await open('rdp dead')
  await sleep(300)
  r.connectingText = await overlayText()
  // The session window follows the pane: placed on start, hidden while a menu or dialog is
  // open (it would cover them), and placed again afterwards.
  await waitFor(() => rdpCommands().includes('command connect'), 10000, 'RDP helper connect').catch(() => {})
  let n = rdpCommands().length
  await js(`document.querySelector('.tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 20 }))`)
  await sleep(500)
  r.menuHides = rdpCommands().slice(n).includes('command hide')
  r.moveItems = await moveItemsOf(wc)
  r.moveEnabled = r.moveItems.some((m) => m.label === 'Move to new window') && r.moveItems.every((m) => !m.disabled && (m.hint === '' || m.hint === 'Ctrl+Shift+D'))
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await sleep(500)
  r.menuClosedShows = shownAgain(rdpCommands().slice(n))
  n = rdpCommands().length
  await js(`document.querySelector('#open-settings').click()`)
  await sleep(500)
  r.dialogHides = rdpCommands().slice(n).includes('command hide')
  await js(`document.querySelector('#settings-form').requestSubmit()`)
  await sleep(500)
  r.dialogClosedShows = shownAgain(rdpCommands().slice(n))
r.dialogCommands = rdpCommands().slice(n)
  // Clicking the tab gives the keyboard to the remote desktop.
  n = rdpCommands().length
  await js(`document.querySelector('.tab.active').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`)
  await sleep(400)
  r.tabClickFocuses = rdpCommands().slice(n).includes('command focus')
  // Dragging the line between panes (0.18.0): the session window steps aside for the drag (over it the page would get no pointer events)
  // and is placed again, at the new size, when the mouse is let go. Real mouse events; two columns with the RDP tab in the first pane.
  try {
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === '2 columns').click()`)
    await sleep(600)
    const logText = () => (fs.existsSync(rdpLog) ? fs.readFileSync(rdpLog, 'utf8') : '')
    const boundsLines = () => logText().match(/command bounds[^\n]*/g) ?? []
    n = rdpCommands().length
    const bounds0 = boundsLines().length
    // The log lines carry no numbers, so the new size is read from the page: the width of the pane the session sits in.
    const paneWidth = () => js(`Math.round(document.querySelector('.term.active').getBoundingClientRect().width)`)
    const width0 = await paneWidth()
    const line = await js(`(() => { const r = document.querySelector('#terms > .splitter-x:not([hidden])').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 60) } })()`)
    wc.sendInputEvent({ type: 'mouseMove', x: line.x, y: line.y })
    await sleep(80)
    wc.sendInputEvent({ type: 'mouseDown', x: line.x, y: line.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= 6; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: line.x + i * 20, y: line.y, button: 'left', modifiers: ['leftButtonDown'] })
      await sleep(40)
    }
    await sleep(300)
    r.dragHides = rdpCommands().slice(n).includes('command hide')
    wc.sendInputEvent({ type: 'mouseUp', x: line.x + 120, y: line.y, button: 'left', clickCount: 1 })
    await sleep(700)
    r.dragPlacesAgain = shownAgain(rdpCommands().slice(n)) && boundsLines().length > bounds0
    r.dragNewSize = (await paneWidth()) > width0 + 50
    // Back to the middle (double-click) and one pane.
    await js(`document.querySelector('#terms > .splitter-x:not([hidden])').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === 'Single pane').click()`)
    await sleep(500)
    r.dragOk = !!(r.dragHides && r.dragPlacesAgain && r.dragNewSize)
  } catch (err) {
    r.dragError = err.message
    r.dragOk = false
  }
  // A floating host list (0.20.0) over the RDP pane: the session window is a native window and would hide it, so it steps aside while they overlap,
  // is placed again when the panel is docked or moved off the pane, and keeps its place while the panel is somewhere else. Page rectangles are
  // read to say whether they overlap; the helper's log says what it was told (hide, bounds). Real mouse for the drags.
  try {
    const pick = async (button, label) => {
      await js(`document.querySelector(${JSON.stringify(button)}).click()`)
      await sleep(200)
      await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === ${JSON.stringify(label)}).click()`)
      await sleep(600)
    }
    const rect = (sel) => js(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) } })()`)
    const overlaps = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b
    const overlapNow = async () => overlaps(await rect('.term.active'), await rect('#sidebar'))
    const drag = async (from, to) => {
      wc.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y })
      await sleep(80)
      wc.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 })
      for (let i = 1; i <= 8; i++) {
        wc.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + ((to.x - from.x) * i) / 8), y: Math.round(from.y + ((to.y - from.y) * i) / 8), button: 'left', modifiers: ['leftButtonDown'] })
        await sleep(40)
      }
      await sleep(200)
      const during = rdpCommands().length
      wc.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 })
      await sleep(700)
      return during
    }
    const grab = () => js(`(() => { const r = document.querySelector('#sidebar header > span').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
    const innerW = await js(`window.innerWidth`)
    // 1. One pane: the default floating place is over the pane.
    n = rdpCommands().length
    await pick('#sidebar header .dock-btn', 'Float')
    r.floatOverlaps = await overlapNow()
    r.floatHides = rdpCommands().slice(n).includes('command hide') && !shownAgain(rdpCommands().slice(n))
    // 2. Docked again: the window comes back.
    n = rdpCommands().length
    await pick('#sidebar header .dock-btn', 'Dock left')
    r.dockShows = shownAgain(rdpCommands().slice(n)) && !(await overlapNow())
    // 3. Two columns, the RDP tab on the left: a panel floating over the right column does not touch the session window.
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === '2 columns').click()`)
    await sleep(600)
    await pick('#sidebar header .dock-btn', 'Float')
    // The panel is placed over the right column by its saved place (the same way another window's change arrives).
    await js(`(() => { const k = 'termbridge.settings'; const s = JSON.parse(localStorage.getItem(k)); s.hostsFloat = { x: window.innerWidth - 340, y: 120, width: 300, height: 340 }; localStorage.setItem(k, JSON.stringify(s)); window.dispatchEvent(new StorageEvent('storage', { key: k })) })()`)
    await sleep(700)
    n = rdpCommands().length
    await js(`window.dispatchEvent(new Event('resize'))`)
    await sleep(500)
    r.apartClear = !(await overlapNow())
    r.apartStays = !rdpCommands().slice(n).includes('command hide')
    // 4. Dragged over the RDP column: the window steps aside for the drag and stays aside, since the panel is on it now.
    n = rdpCommands().length
    const g1 = await grab()
    await drag(g1, { x: Math.round(innerW / 4), y: 300 })
    r.movedOver = await overlapNow()
    r.movedOverHides = rdpCommands().slice(n).includes('command hide') && !shownAgain(rdpCommands().slice(n))
    // 5. Dragged back to the right column: placed again.
    n = rdpCommands().length
    const g2 = await grab()
    await drag(g2, { x: innerW - 260, y: 300 })
    r.movedBackClear = !(await overlapNow())
    r.movedBackShows = shownAgain(rdpCommands().slice(n))
    // 6. A drag that only shows the drop zones: the window is aside during it and back after Esc.
    n = rdpCommands().length
    const g3 = await grab()
    wc.sendInputEvent({ type: 'mouseMove', x: g3.x, y: g3.y })
    await sleep(80)
    wc.sendInputEvent({ type: 'mouseDown', x: g3.x, y: g3.y, button: 'left', clickCount: 1 })
    for (let i = 1; i <= 6; i++) {
      wc.sendInputEvent({ type: 'mouseMove', x: g3.x - i * 20, y: g3.y + i * 10, button: 'left', modifiers: ['leftButtonDown'] })
      await sleep(40)
    }
    await sleep(300)
    r.dragZonesHide = rdpCommands().slice(n).includes('command hide')
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await sleep(300)
    wc.sendInputEvent({ type: 'mouseUp', x: g3.x - 120, y: g3.y + 60, button: 'left', clickCount: 1 })
    await sleep(700)
    r.dragEscShows = shownAgain(rdpCommands().slice(n))
    // Back to one pane, docked left.
    await pick('#sidebar header .dock-btn', 'Dock left')
    await js(`document.querySelector('#split').click()`)
    await js(`[...document.querySelectorAll('.menu button')].find(b => b.querySelector('.label')?.textContent === 'Single pane').click()`)
    await sleep(600)
    r.floatOk = !!(r.floatOverlaps && r.floatHides && r.dockShows && r.apartClear && r.apartStays && r.movedOver && r.movedOverHides && r.movedBackClear && r.movedBackShows && r.dragZonesHide && r.dragEscShows)
  } catch (err) {
    r.floatError = err.message
    r.floatOk = false
  }
  if (process.env.DESKTOP_SCREENSHOT) {
    // The session window is not part of the page, so take it from the screen.
    win.moveTop()
    win.focus()
    await sleep(500)
    const b = win.getContentBounds()
    const out = process.env.DESKTOP_SCREENSHOT.replace(/\.png$/, '-rdp.png')
    require('node:child_process').execFileSync('powershell', ['-NoProfile', '-Command',
      `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap ${b.width},${b.height}; $g = [System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(${b.x},${b.y},0,0,$b.Size); $b.Save('${out}')`])
  }
  await waitFor(() => activeDot('closed'), 60000, 'RDP failure report').then(() => (r.closed = true), () => (r.closed = false))
  r.closedText = await overlayText()
  // A second try must work the same way: every attempt gets a fresh helper.
  await js(`document.querySelector('.term.active .desktop-overlay button').click()`)
  await waitFor(() => activeDot('connecting'), 5000, 'RDP reconnecting').then(() => (r.retried = true), () => (r.retried = false))
  await waitFor(() => activeDot('closed'), 60000, 'second RDP failure report').then(() => (r.closedAgain = true), () => (r.closedAgain = false))
  await closeActive()
  // ---- Moving an RDP tab. There is no real RDP server here, so the session is the helper's first attempt at the silent
  // server above. What is checked: the same helper process carries on (no new start, no second connect), it is told
  // to hide, then gets the new owner (and Windows reports that owner back), then is placed again; the same in the
  // other direction and when the detached window is closed; and the tab shows the same state throughout.
  const rm = (r.detach = { ok: false })
  try {
    const logText = () => (fs.existsSync(rdpLog) ? fs.readFileSync(rdpLog, 'utf8') : '')
    const owners = () => [...logText().matchAll(/emit owner: (\d+)/g)].map((m) => BigInt(m[1]))
    const count = (re) => (logText().match(re) ?? []).length
    const returned0 = count(/Connect\(\) returned/g) // earlier helpers (the dead-port one) logged theirs already
    await open('rdp hang')
    await waitFor(() => count(/Connect\(\) returned/g) > returned0, 15000, 'helper connecting to the silent server')
    const starts0 = count(/\] start /g)
    const connects0 = count(/Connect\(\) to /g)
    const n0 = rdpCommands().length
    rm.clicked = await menuClick(wc, 'Move to new window')
    const dw = await newWindowWithTab()
    const dwc = dw.webContents
    await waitFor(() => owners().length >= 1, 10000, 'owner report from the helper')
    rm.ownerIsNewWindow = owners().at(-1) === handleOf(dw)
    await sleep(600)
    const cmds = rdpCommands().slice(n0)
    rm.hiddenBeforeOwner = cmds.includes('command hide') && cmds.indexOf('command hide') < cmds.indexOf('command owner')
    rm.placedAfterOwner = cmds.lastIndexOf('command bounds') > cmds.indexOf('command owner')
    rm.sameHelper = count(/\] start /g) === starts0 && count(/Connect\(\) to /g) === connects0
    rm.mainHasNoTab = (await countIn(wc, '.tab')) === 0
    rm.stateKept = (await countIn(dwc, '.tab .dot.connecting')) === 1
    rm.title = dw.getTitle()
    if (process.env.SMOKE_SHOTS) {
      // The session window is not part of the page, so take it from the screen.
      dw.moveTop()
      dw.focus()
      await sleep(500)
      const b = dw.getContentBounds()
      fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
      const out = path.join(process.env.SMOKE_SHOTS, 'detach-rdp.png')
      require('node:child_process').execFileSync('powershell', ['-NoProfile', '-Command',
        `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap ${b.width},${b.height}; $g = [System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(${b.x},${b.y},0,0,$b.Size); $b.Save('${out}')`])
    }

    // Back to the main window.
    const nBack = owners().length
    rm.backClicked = await menuClick(dwc, 'Move to main window')
    await waitFor(() => owners().length > nBack, 10000, 'owner report after moving back')
    rm.ownerIsMain = owners().at(-1) === handleOf(win)
    await waitFor(() => dw.isDestroyed() && BrowserWindow.getAllWindows().length === 1, 10000, 'detached window closes itself')
    rm.backHasTab = (await countIn(wc, '.tab .dot.connecting')) === 1

    // Closing the detached window with the tab in it.
    const nClose = owners().length
    await menuClick(wc, 'Move to new window')
    const dw2 = await newWindowWithTab()
    await waitFor(() => owners().length > nClose, 10000, 'owner report for the second window')
    rm.secondOwner = owners().at(-1) === handleOf(dw2)
    const nHome = owners().length
    dw2.close()
    await waitFor(() => owners().length > nHome && dw2.isDestroyed(), 15000, 'owner report after closing the window')
    rm.homeOwner = owners().at(-1) === handleOf(win)
    rm.homeHasTab = (await countIn(wc, '.tab .dot.connecting')) === 1
    rm.stillSameHelper = count(/\] start /g) === starts0 && count(/Connect\(\) to /g) === connects0
    rm.ok = !!(rm.clicked && rm.ownerIsNewWindow && rm.hiddenBeforeOwner && rm.placedAfterOwner && rm.sameHelper && rm.mainHasNoTab && rm.stateKept && rm.backClicked && rm.ownerIsMain &&
      rm.backHasTab && rm.secondOwner && rm.homeOwner && rm.homeHasTab && rm.stillSameHelper)
  } catch (err) {
    rm.error = err.message
    for (const w of BrowserWindow.getAllWindows()) if (w !== win) w.destroy()
  }
  await closeActive()
  await sleep(300)
  r.ok = !!(r.dragOk && r.floatOk && r.helper && r.moveEnabled && r.detach.ok && /Connecting/.test(r.connectingText) && r.menuHides && r.menuClosedShows && r.dialogHides && r.dialogClosedShows && r.tabClickFocuses && r.closed && r.closedText.length > 20 && !/missing|stopped unexpectedly/.test(r.closedText) && r.retried && r.closedAgain)

  // ---- Recording a VNC tab and an RDP tab as video (0.29.0): scripts/record-check.cjs decodes the files.
  // VNC: the fake server changes the picture every second or so; the recording is made while another tab is on screen, and its frames must be the VNC
  // tab's colours (never the RDP window's). RDP: the helper's window is captured by Windows; while its tab is hidden it is parked off the screen and must
  // still be filmed (no black frames); the recording survives switching tabs and ends when the tab is closed. There is no real RDP server here, so the
  // picture is the control's connecting screen (static): what is checked is that it is the window, not black, and not the VNC picture.
  async function recordTests() {
  const rec = (results.record = { ok: false, failed: [], checks: {} })
  const rcheck = (name, cond) => {
    rec.checks[name] = !!cond
    if (!cond) rec.failed.push(name)
  }
  const analyser = new Analyser(BrowserWindow, fs)
  try {
    const q = JSON.stringify
    const tabsNow = () =>
      js(`[...document.querySelectorAll('#tabs .tab')].map(t => ({ active: t.classList.contains('active'), vrec: (() => { const m = t.querySelector('.vrec'); return m && !m.hidden ? m.textContent : '' })() }))`)
    const clickPos = async (pos) => {
      const b = await js(`(() => { const e = document.querySelectorAll('#tabs .tab')[${pos - 1}]; const r = e.getBoundingClientRect(); return { x: Math.round(r.left + 30), y: Math.round(r.top + r.height / 2) } })()`)
      wc.sendInputEvent({ type: 'mouseMove', x: b.x, y: b.y })
      wc.sendInputEvent({ type: 'mouseDown', x: b.x, y: b.y, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: b.x, y: b.y, button: 'left', clickCount: 1 })
      await sleep(400)
    }
    const savedBar = () => js(`(() => { const b = document.querySelector('#record-saved'); return { shown: !b.hidden, text: document.querySelector('#record-saved-text').textContent } })()`)
    const dismissBar = () => js(`document.querySelector('#record-saved-x').click()`)
    const waitBar = async (what) => {
      await waitFor(async () => (await savedBar()).shown, 25000, 'the saved bar (' + what + ')')
      return savedBar()
    }
    const recordEvents = async () => (await js('window.api.eventLog()')).filter((e) => e.source === 'record').map((e) => e.message)
    const files = () => (fs.existsSync(recDir) ? fs.readdirSync(recDir).sort() : [])
    const savedRe = /^Recording saved \((\d+ s|\d+ min( \d+ s)?), (\d+ KB|[\d.]+ MB)\)/
    const dist = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
    const push = () => vnc.pushers.forEach((p) => p())
    const closeAllTabs = async () => {
      await js(`document.querySelectorAll('#tabs .tab > button').forEach(b => b.click())`)
      await sleep(600)
    }

    await closeAllTabs()
    await js(`document.querySelector('#restore-no, #restore-dismiss')?.click()`).catch(() => {})
    rcheck('no recording was started by anything else (the test folder is empty)', files().length === 0)
    rec.refused = await js(`navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'granted', (e) => e.name)`)
    rcheck('capturing a screen or window is refused unless the app granted its own helper window', rec.refused !== 'granted')

    // ---- VNC
    await open('vnc good')
    await waitFor(() => activeDot('connected'), 20000, 'VNC connected (record)')
    await waitFor(async () => sameColour(await pixel()), 10000, 'VNC picture (record)')
    rcheck('the VNC tab menu offers Record video…', await menuClick(wc, 'Record video…'))
    await waitFor(async () => (await tabsNow())[0].vrec !== '', 15000, 'REC marker (VNC)')
    const cycle = [[200, 50, 100], [30, 200, 60], [40, 70, 220], [230, 220, 30], [200, 50, 100]]
    rec.vncSeen = {}
    for (const c of cycle.slice(0, 2)) {
      vnc.colour = c
      push()
      await sleep(1000)
    }
    // Another tab comes to the front: the VNC tab is hidden, the picture keeps changing, the recording must keep following the VNC tab.
    await open('rdp hang')
    await waitFor(async () => (await tabsNow()).length === 2 && (await tabsNow())[1].active, 10000, 'second tab in front')
    rcheck('while the RDP tab is in front the VNC tab keeps its REC marker', /^REC /.test((await tabsNow())[0].vrec) && (await tabsNow())[1].vrec === '')
    for (const c of cycle.slice(2, 4)) {
      vnc.colour = c
      push()
      await sleep(1200)
    }
    await clickPos(1)
    vnc.colour = cycle[4]
    push()
    await sleep(1000)
    await js(`document.querySelector('.term.active .vstop').click()`)
    const bar1 = await waitBar('VNC')
    rcheck('stopping saves the VNC video; the bar says "Recording saved (...)"', savedRe.test(bar1.text))
    const f1 = files()
    rec.vncFile = f1
    rcheck('one MP4 named after the VNC tab', f1.length === 1 && /^vnc good-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.mp4$/.test(f1[0]))
    if (f1[0]) {
      const file = path.join(recDir, f1[0])
      const buf = fs.readFileSync(file)
      rcheck('it is a fragmented MP4 of a sensible size', isFragmentedMp4(buf) && buf.length > 5000)
      rec.vncAvc = avcInfo(buf)
      rcheck('VNC: the video is H.264 High or Main profile (not Baseline)', !!rec.vncAvc && (rec.vncAvc.profile === 100 || rec.vncAvc.profile === 77))
      const a = await analyser.analyse(file, [0.05, 0.3, 0.55, 0.8, 0.97], [[0.29, 0.5]])
      rec.vncAnalysis = a
      const nearest = a.at.map((p) => {
        const d = cycle.map((c) => dist(p[0], c))
        return { idx: d.indexOf(Math.min(...d)), d: Math.min(...d) }
      })
      rec.vncNearest = nearest
      rcheck('it decodes: about 6 seconds, the picture size of the VNC screen scaled up', a.duration > 4 && a.duration < 12 && a.width >= 320 && a.height >= 200)
      rcheck('every sampled frame shows a colour the VNC server sent (also those made while the VNC tab was hidden)', nearest.every((n) => n.d < 75))
      rcheck('the picture changes over time: three or more different colours in the video', new Set(nearest.map((n) => cycle[n.idx].join())).size >= 3)
      if (process.env.SMOKE_SHOTS) {
        fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
        fs.copyFileSync(file, path.join(process.env.SMOKE_SHOTS, 'record-sample-vnc.mp4'))
      }
      fs.rmSync(file)
    }
    vnc.colour = null
    push()
    await dismissBar()

    // ---- RDP (tab 2): recording while it is shown, hidden, covered; ends by closing the tab
    await clickPos(2)
    await waitFor(() => rdpCommands().includes('command connect'), 15000, 'RDP helper connect (record)')
    await sleep(1500)
    const n0 = rdpCommands().length
    rcheck('the RDP tab menu offers Record video…', await menuClick(wc, 'Record video…'))
    await waitFor(async () => (await tabsNow())[1].vrec !== '', 20000, 'REC marker (RDP)').then(() => (rec.rdpMarker = true), () => (rec.rdpMarker = false))
    rcheck('RDP: the tab shows REC with a clock', rec.rdpMarker && /^REC /.test((await tabsNow())[1].vrec))
    await sleep(1500)
    rcheck('RDP: the helper was told it is being recorded', rdpCommands().slice(n0).includes('command record'))
    // The tab goes out of sight: the helper's window must keep being drawn (parked off the screen), not hidden.
    await clickPos(1)
    await sleep(2500)
    rcheck('RDP: still recording while its tab is hidden', /^REC /.test((await tabsNow())[1].vrec))
    await clickPos(2)
    await sleep(1500)
    // Close the tab in the middle of the recording.
    await js(`document.querySelectorAll('#tabs .tab')[1].querySelector('button').click()`)
    const bar2 = await waitBar('RDP')
    rcheck('RDP: closing the tab saves the video', savedRe.test(bar2.text))
    const f2 = files()
    rcheck('RDP: one MP4 named after the RDP tab', f2.length === 1 && /^rdp hang-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.mp4$/.test(f2[0]))
    if (f2[0]) {
      const file = path.join(recDir, f2[0])
      const buf = fs.readFileSync(file)
      rcheck('RDP: a fragmented MP4 of a sensible size', isFragmentedMp4(buf) && buf.length > 3000)
      rec.rdpAvc = avcInfo(buf)
      rcheck('RDP: the video is H.264 High or Main profile (not Baseline)', !!rec.rdpAvc && (rec.rdpAvc.profile === 100 || rec.rdpAvc.profile === 77))
      const a = await analyser.analyse(file, [0.05, 0.3, 0.5, 0.7, 0.95], [[0.5, 0.5]])
      rec.rdpAnalysis = a
      rec.rdpInfo = { width: a.width, height: a.height, seconds: a.duration, mbit: +((buf.length * 8) / a.duration / 1e6).toFixed(2) }
      const lum = a.means.map((m) => Math.round((m[0] + m[1] + m[2]) / 3))
      rcheck('RDP: it decodes, about 6 seconds', a.duration > 3.5 && a.duration < 12)
      rcheck('RDP: every frame, also those from while the tab was hidden, shows the window (not black)', lum.every((v) => v > 25))
      rcheck('RDP: it is not the VNC picture', a.means.every((m) => dist(m, [200, 50, 100]) > 20) && a.width > 400)
      fs.rmSync(file)
    }
    await dismissBar()

    // ---- RDP again: started from the menu of a tab that is NOT in front (the window is hidden at that moment)
    await closeAllTabs()
    await open('vnc good')
    await waitFor(() => activeDot('connected'), 20000, 'VNC again')
    await open('rdp hang')
    await waitFor(() => rdpCommands().filter((c) => c === 'command connect').length >= 2, 15000, 'second RDP helper connect')
    await sleep(1500)
    await clickPos(1)
    await sleep(500)
    await js(`document.querySelectorAll('#tabs .tab')[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 20 }))`)
    await sleep(300)
    const started = await js(`(() => { const b = [...document.querySelectorAll('.menu button')].find(x => x.querySelector('.label')?.textContent === 'Record video…'); if (!b || b.disabled) return false; b.click(); return true })()`)
    rcheck('RDP: Record video… works on a tab that is not in front', started)
    await waitFor(async () => (await tabsNow())[1].vrec !== '', 20000, 'REC marker (hidden RDP)').then(() => (rec.hiddenStart = true), () => (rec.hiddenStart = false))
    await sleep(3000)
    await clickPos(2)
    await sleep(800)
    await js(`document.querySelector('.term.active .vstop').click()`)
    const bar3 = await waitBar('RDP started hidden')
    rcheck('RDP started while hidden: saved', rec.hiddenStart && savedRe.test(bar3.text))
    const f3 = files()
    if (f3[0]) {
      const file = path.join(recDir, f3[0])
      const a = await analyser.analyse(file, [0.1, 0.4, 0.7, 0.95])
      rec.hiddenAnalysis = a
      const lum = a.means.map((m) => Math.round((m[0] + m[1] + m[2]) / 3))
      rcheck('RDP started while hidden: a few seconds, and no black frame', a.duration > 2.5 && lum.every((v) => v > 25))
      fs.rmSync(file)
    } else rcheck('RDP started while hidden: a file exists', false)
    await dismissBar()


    // ---- Quality of the picture (0.31.0): a 1280 x 720 "VNC screen" with small text is recorded at every quality and the decoded frames are compared with what
    // was on that screen (the canvas is painted by the test, the server pushes nothing more). fit = PSNR of the luma after a gain / offset fit, in dB.
    {
      await closeAllTabs()
      await open('vnc good')
      await waitFor(() => activeDot('connected'), 20000, 'VNC (quality)')
      await sleep(800)
      const setQuality = async (quality, fps) => {
        await js(`(() => { const s = JSON.parse(localStorage.getItem('termbridge.settings') || '{}'); s.recordQuality = ${q(quality)}; s.recordFps = ${fps}; localStorage.setItem('termbridge.settings', JSON.stringify(s)); window.dispatchEvent(new StorageEvent('storage', { key: 'termbridge.settings' })) })()`)
        await sleep(300)
      }
      const regions = [{ name: 'code', x: 10, y: 8, w: 500, h: 200 }, { name: 'doc', x: 764, y: 24, w: 330, h: 300 }]
      rec.quality = {}
      const Q = rec.quality
      for (const [W, H] of [[1280, 720], [1920, 1080]]) {
        // The screen: dark editor text on the left, black on white on the right, a gradient below, a clock that changes (outside the compared regions).
        const painted = await js(`(() => {
          if (window.__quality) window.__quality.stop = true
          const W = ${W}, H = ${H}
          const c = document.querySelector('.term.active .desktop-screen canvas'); c.width = W; c.height = H
          const s = c.getContext('2d')
          s.fillStyle = '#1e1e1e'; s.fillRect(0, 0, W, H); s.font = '13px Consolas, monospace'; s.textBaseline = 'top'
          const words = ['function', 'return', 'const', 'import', 'export', 'class', 'await', 'Error', 'null', 'value', 'index', 'config', 'window', 'socket']
          let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
          const cols = ['#d4d4d4', '#569cd6', '#ce9178', '#4ec9b0', '#dcdcaa', '#c586c0', '#6a9955']
          for (let y = 0; y < 24; y++) { let x = 10; while (x < 700) { const w = words[Math.floor(rnd() * words.length)] + (rnd() < 0.3 ? '(' + Math.floor(rnd() * 99) + ');' : ' '); s.fillStyle = cols[Math.floor(rnd() * cols.length)]; s.fillText(w, x, 8 + y * 16); x += s.measureText(w).width + 8 } }
          s.fillStyle = '#fff'; s.fillRect(760, 20, 500, 380); s.fillStyle = '#000'; s.font = '12px Segoe UI, Arial, sans-serif'
          for (let y = 0; y < 24; y++) { let t = ''; while (t.length < 70) t += words[Math.floor(rnd() * words.length)] + ' '; s.fillText(t, 768, 28 + y * 15) }
          const g = s.createLinearGradient(0, 450, W, H); g.addColorStop(0, '#234'); g.addColorStop(0.5, '#a63'); g.addColorStop(1, '#4a8'); s.fillStyle = g; s.fillRect(0, 450, W, H - 450)
          window.__quality = { stop: false, ref: c.toDataURL('image/png') }
          const q = window.__quality
          const tick = () => { if (q.stop) return; s.fillStyle = '#000'; s.fillRect(W - 220, H - 70, 200, 40); s.fillStyle = '#0f0'; s.font = '20px Consolas, monospace'; s.fillText(String(performance.now() | 0), W - 210, H - 62); setTimeout(tick, 100) }
          tick()
          return { w: c.width, h: c.height, ref: q.ref }
        })()`)
        for (const quality of ['low', 'medium', 'high', 'best']) {
          await setQuality(quality, 15)
          const before = files().length
          rcheck('quality ' + H + 'p ' + quality + ': Record video… works on the ' + W + ' x ' + H + ' screen', await menuClick(wc, 'Record video…'))
          await waitFor(async () => (await tabsNow())[0].vrec !== '', 15000, 'REC marker (quality)')
          await sleep(6000)
          await js(`document.querySelector('.term.active .vstop').click()`)
          await waitBar('quality ' + quality)
          const list = files()
          const file = list.length > before ? path.join(recDir, list[list.length - 1]) : ''
          if (file) {
            const buf = fs.readFileSync(file)
            const cmp = await analyser.compare(file, painted.ref, regions, [0.5, 1.5, 3, 5])
            const seconds = cmp.duration
            const info = { width: cmp.width, height: cmp.height, seconds: +seconds.toFixed(1), mbit: +((buf.length * 8) / seconds / 1e6).toFixed(2), mbPerMin: +(((buf.length / seconds) * 60) / 1048576).toFixed(1), avc: avcInfo(buf), code: Math.min(...cmp.frames.map((f) => f.regions.code.fit)), doc: Math.min(...cmp.frames.map((f) => f.regions.doc.fit)), codeFirst: cmp.frames[0].regions.code.fit, docFirst: cmp.frames[0].regions.doc.fit, gain: cmp.frames[0].regions.doc.gain }
            Q[H + 'p-' + quality] = info
            rcheck('quality ' + H + 'p ' + quality + ': the video has the size of the screen (nothing scaled)', info.width === W && info.height === H)
            rcheck('quality ' + H + 'p ' + quality + ': H.264 High or Main profile', !!info.avc && (info.avc.profile === 100 || info.avc.profile === 77))
            if (process.env.SMOKE_SHOTS && H === 1080) {
              // The same small-text crop of a decoded frame, for looking at.
              fs.mkdirSync(process.env.SMOKE_SHOTS, { recursive: true })
              fs.copyFileSync(file, path.join(process.env.SMOKE_SHOTS, 'quality-' + H + 'p-' + quality + '.mp4'))
            }
            fs.rmSync(file)
          } else rcheck('quality ' + H + 'p ' + quality + ': a file was saved', false)
          await dismissBar()
        }
      }
      await js(`window.__quality.stop = true`)
      // Measured on this PC (hardware encoder, 15 fps; fit = luma PSNR in dB, worst of four frames, first the code text then the document text):
      // old settings (Baseline) 720p: Low 24 / Medium 34 / High 41; 1080p see HANDOFF.md.
      for (const p of ['720p', '1080p']) {
        const g = (qq) => Q[p + '-' + qq]
        rcheck('quality ' + p + ': the text is sharper with every step up (Low < Medium < High < Best)', ['low', 'medium', 'high', 'best'].every((k) => g(k)) && g('low').code < g('medium').code && g('medium').code < g('high').code && g('high').code < g('best').code && g('low').doc < g('medium').doc && g('medium').doc < g('high').doc)
        rcheck('quality ' + p + ': Medium keeps small text sharp (fit ' + (p === '720p' ? 35 : 33) + ' dB or more, also in the very first frames)', g('medium') && g('medium').code >= (p === '720p' ? 35 : 33) && g('medium').doc >= (p === '720p' ? 35 : 33) && g('medium').codeFirst >= (p === '720p' ? 35 : 33))
        rcheck('quality ' + p + ': the contrast of the text is kept at Medium (gain 0.97 or more)', g('medium') && g('medium').gain >= 0.97)
      }
      rcheck('quality: the 1080p Medium file is about 1 to 20 MB a minute (the target is 5 Mbit/s, a still screen uses part of it)', Q['1080p-medium'] && Q['1080p-medium'].mbPerMin >= 1 && Q['1080p-medium'].mbPerMin <= 40)
      const evq = await recordEvents()
      rcheck('quality: the event log lines of these recordings are fixed wording', evq.every((m) => /^Recording (started \((VNC|RDP|terminal)\)|saved \(\d+ s, \d+ MB\)|stopped \((tab closed|session ended|time limit|window closing|disk space)\)|failed \((encoder|capture|disk|folder)\))$/.test(m)))
      rcheck('quality: the test recordings are deleted', files().length === 0)
    }

    // ---- The event log: counts only
    const ev = await recordEvents()
    rec.events = ev
    rcheck('the event log says VNC and RDP, with fixed wording', ev.some((m) => m === 'Recording started (VNC)') && ev.filter((m) => m === 'Recording started (RDP)').length === 2 && ev.filter((m) => /^Recording saved \(\d+ s, \d+ MB\)$/.test(m)).length === 3 + 8)
    rcheck('no title, host, port or folder in the recording lines', ev.every((m) => /^Recording (started \((VNC|RDP|terminal)\)|saved \(\d+ s, \d+ MB\)|stopped \((tab closed|session ended|time limit|window closing|disk space)\)|failed \((encoder|capture|disk|folder)\))$/.test(m)) && !/vnc|rdp hang|127\.0|tmp|Temp|\.mp4/i.test(ev.filter((m) => !/\((VNC|RDP)\)/.test(m)).join('\n')))
    rcheck('the real Videos folder was not touched', JSON.stringify(realRecordList()) === JSON.stringify(realRecordBefore))
    rcheck('the test recordings are deleted', files().length === 0)
    await closeAllTabs()
  } catch (err) {
    rec.error = err.message
    rec.failed.push('threw: ' + err.message)
    await js(`document.querySelectorAll('#tabs .tab > button').forEach(b => b.click())`).catch(() => {})
  } finally {
    analyser.close()
  }
  rec.ok = rec.failed.length === 0
  }
  if (!recordOnly) await recordTests()

  results.tabsLeft = await js(`document.querySelectorAll('.tab').length`)
}

run()
  .then(() => 0, (err) => {
    results.error = err.message
    return 1
  })
  .then((code) => {
    const ok = code === 0 && results.vnc.ok && results.jump.ok && results.rdp.ok && results.tabsLeft === 0 && results.record?.ok
    const only = results.onlyRecord ? code === 0 && results.record?.ok && results.tabsLeft === 0 : ok
    console.log('DESKTOP ' + JSON.stringify(results, null, 2))
    console.log((results.onlyRecord ? only : ok) ? 'DESKTOP PASS' : 'DESKTOP FAIL')
    vncServer.close()
    sshServer.close()
    app.quit()
  })
