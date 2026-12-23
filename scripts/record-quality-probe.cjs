// Development probe for the video quality of recordings (0.31.0). Run: `npx electron scripts/record-quality-probe.cjs`
// Records the same picture (small text, a clock that changes) with several encoder settings in a plain hidden window, decodes a frame of each file and
// compares it with the source picture: mean absolute error per colour channel and PSNR on a text region, plus the size per minute and the H.264
// profile and level in the file. Nothing of the app or of the user's profile is touched; the videos are kept in memory only.
//   PROBE_SECONDS (default 8), PROBE_W / PROBE_H (default 1920 x 1012), PROBE_ONLY=<name part>, PROBE_SHOTS=<folder> (saves crops as PNG)
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'termbridge-probe-')))
if (process.env.PROBE_SWITCH) app.commandLine.appendSwitch(process.env.PROBE_SWITCH)
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
const q = JSON.stringify
const SECONDS = Number(process.env.PROBE_SECONDS || 8)
const W = Number(process.env.PROBE_W || 1920)
const H = Number(process.env.PROBE_H || 1012)
const FPS = Number(process.env.PROBE_FPS || 15)
const MP = (W * H * FPS) / 1e6

// name, mime, bits per second, content hint, extra MediaRecorder options
const BASE = [
  ['old-low', 'video/mp4;codecs=avc1.42E01E', 600_000, ''],
  ['old-medium', 'video/mp4;codecs=avc1.42E01E', 1_500_000, ''],
  ['old-high', 'video/mp4;codecs=avc1.42E01E', 4_000_000, '']
]
const bpp = (name, mime, rate, hint, opt = {}) => [name, mime, Math.round(rate * 1e6), hint, opt]
const configs = (process.env.PROBE_CONFIGS ? JSON.parse(process.env.PROBE_CONFIGS) : BASE.map((c) => [...c, {}])).filter((c) => !process.env.PROBE_ONLY || c[0].includes(process.env.PROBE_ONLY))
module.exports = { bpp }

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
  await win.loadURL('about:blank')
  const info = await win.webContents.executeJavaScript(`(() => ({ supported: ${q([
    'video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1.4D401E', 'video/mp4;codecs=avc1.4D4028', 'video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.640033',
    'video/mp4;codecs=avc1.640034', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8'
  ])}.map((m) => [m, MediaRecorder.isTypeSupported(m)]) }))()`)
  console.log('supported:', q(info.supported)); console.log('gpu video_encode:', q(app.getGPUFeatureStatus().video_encode), 'motion:', !!process.env.PROBE_MOTION)
  const out = []
  for (const [name, mime, bps, hint, opt] of configs) {
    const r = await win.webContents.executeJavaScript(`(async () => {
      const W = ${W}, H = ${H}, FPS = ${FPS}, SECONDS = ${SECONDS}
      // The source: dark window with a terminal-like text block, a light window with small text, a clock region that changes every frame.
      const src = document.createElement('canvas'); src.width = W; src.height = H
      const s = src.getContext('2d', { alpha: false })
      s.fillStyle = '#1e1e1e'; s.fillRect(0, 0, W, H)
      s.font = '13px Consolas, monospace'; s.textBaseline = 'top'
      const words = ['function', 'return', 'const', 'import', 'export', 'class', 'await', 'Error', 'null', 'value', 'index', 'config', 'window', 'socket']
      let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
      const cols = ['#d4d4d4', '#569cd6', '#ce9178', '#4ec9b0', '#dcdcaa', '#c586c0', '#6a9955']
      for (let y = 0; y < Math.floor(H * 0.55 / 16); y++) {
        let x = 10
        while (x < W * 0.6) { const w = words[Math.floor(rnd() * words.length)] + (rnd() < 0.3 ? '(' + Math.floor(rnd() * 99) + ');' : ' '); s.fillStyle = cols[Math.floor(rnd() * cols.length)]; s.fillText(w, x, 8 + y * 16); x += s.measureText(w).width + 8 }
      }
      // A light "document" window: black text on white, 12 px sans-serif.
      s.fillStyle = '#ffffff'; s.fillRect(Math.floor(W * 0.62), 40, Math.floor(W * 0.35), Math.floor(H * 0.5))
      s.fillStyle = '#000'; s.font = '12px Segoe UI, Arial, sans-serif'
      for (let y = 0; y < Math.floor(H * 0.5 / 15) - 1; y++) { let t = ''; while (t.length < 70) t += words[Math.floor(rnd() * words.length)] + ' '; s.fillText(t, Math.floor(W * 0.62) + 8, 48 + y * 15) }
      // Photo-like gradient area at the bottom (a wallpaper / picture): smooth, noisy.
      const g = s.createLinearGradient(0, H * 0.7, W, H); g.addColorStop(0, '#234'); g.addColorStop(0.5, '#a63'); g.addColorStop(1, '#4a8'); s.fillStyle = g; s.fillRect(0, Math.floor(H * 0.7), W, H - Math.floor(H * 0.7))
      const TEXT = { x: 10, y: 8, w: 640, h: 240 }          // dark terminal text
      const DOC = { x: Math.floor(W * 0.62) + 4, y: 44, w: 360, h: 240 }   // black on white text
      const clock = () => { s.fillStyle = '#000'; s.fillRect(W - 200, H - 60, 190, 40); s.fillStyle = '#0f0'; s.font = '20px Consolas, monospace'; s.fillText(String(performance.now() | 0), W - 190, H - 52) }
      const rec = document.createElement('canvas'); rec.width = W; rec.height = H
      const c = rec.getContext('2d', { alpha: false })
      const stream = rec.captureStream(0)
      const track = stream.getVideoTracks()[0]
      ${hint ? `track.contentHint = ${q(hint)}` : ''}
      const mr = new MediaRecorder(stream, Object.assign({ mimeType: ${q(mime)}, videoBitsPerSecond: ${bps} }, ${q(opt)}))
      const chunks = []
      mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
      const t0 = performance.now()
      const stopped = new Promise((r) => (mr.onstop = r))
      mr.start(1000)
      let n = 0
      const frame = () => { clock(); n++; c.drawImage(src, 0, 0); if (${process.env.PROBE_MOTION ? 'true' : 'false'}) { const k = (n * 3) % 200; c.drawImage(src, 0, k, Math.floor(W * 0.6), Math.floor(H * 0.55), 0, 0, Math.floor(W * 0.6), Math.floor(H * 0.55)); c.fillStyle = 'hsl(' + (n * 7 % 360) + ',60%,40%)'; c.fillRect(Math.floor(W * 0.62), Math.floor(H * 0.6), 500, 300) } track.requestFrame() }
      frame()
      const timer = setInterval(frame, Math.round(1000 / FPS))
      await new Promise((r) => setTimeout(r, SECONDS * 1000))
      clearInterval(timer)
      // The picture the last frame was made from: keep it for comparison (clock excluded).
      track.requestFrame(); mr.stop(); await stopped
      const blob = new Blob(chunks, { type: ${q(mime)} })
      const buf = new Uint8Array(await blob.arrayBuffer())
      // avcC: configurationVersion, profile_idc, compatibility, level_idc
      let avc = null
      for (let i = 0; i < Math.min(buf.length - 8, 4000); i++) if (buf[i] === 0x61 && buf[i + 1] === 0x76 && buf[i + 2] === 0x63 && buf[i + 3] === 0x43) { avc = { profile: buf[i + 5], level: buf[i + 7] }; break }
      const v = document.createElement('video'); v.muted = true
      v.src = URL.createObjectURL(blob)
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('video error')); setTimeout(() => rej(new Error('timeout')), 15000) })
      if (!isFinite(v.duration)) { v.currentTime = 1e7; await new Promise((r) => { v.ontimeupdate = r; setTimeout(r, 3000) }); v.currentTime = 0 }
      const errs = []
      const test = document.createElement('canvas'); test.width = W; test.height = H
      const tx = test.getContext('2d', { willReadFrequently: true })
      const sx = src.getContext('2d', { willReadFrequently: true })
      // Per region: plain error, and the error after a gain/offset fit on luma (removes a colour range / matrix mismatch, so it measures blur and blocks).
      const region = (R, name) => {
        const a = sx.getImageData(R.x, R.y, R.w, R.h).data, b = tx.getImageData(R.x, R.y, R.w, R.h).data
        let bias = [0,0,0], abs = 0, sq = 0, sa = 0, sb = 0, saa = 0, sab = 0, n = 0
        for (let i = 0; i < a.length; i += 4) {
          for (let k = 0; k < 3; k++) { const d = a[i + k] - b[i + k]; abs += Math.abs(d); sq += d * d; bias[k] += d }
          const ya = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2], yb = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2]
          sa += ya; sb += yb; saa += ya * ya; sab += ya * yb; n++
        }
        const m = n * 3, mse = sq / m
        const gain = (n * sab - sa * sb) / (n * saa - sa * sa), off = (sb - gain * sa) / n
        let rs = 0
        for (let i = 0; i < a.length; i += 4) {
          const ya = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2], yb = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2]
          const d = yb - (gain * ya + off); rs += d * d
        }
        const fmse = rs / n
        return { bias: bias.map((x) => +(x / n).toFixed(1)).join(','), mae: +(abs / m).toFixed(2), psnr: mse === 0 ? 99 : +(10 * Math.log10(255 * 255 / mse)).toFixed(1), fit: fmse === 0 ? 99 : +(10 * Math.log10(255 * 255 / fmse)).toFixed(1), gain: +gain.toFixed(3), off: +off.toFixed(1) }
      }
      const dd = isFinite(v.duration) ? v.duration : SECONDS
      const times = [1.0, Math.min(2.5, dd - 0.5), dd - 0.5]
      const per = []
      let crops = {}
      for (const tm of times) {
        v.currentTime = tm
        await new Promise((r) => { v.onseeked = r; setTimeout(r, 4000) })
        tx.drawImage(v, 0, 0, W, H)
        per.push({ t: +tm.toFixed(1), text: region(TEXT, 't'), doc: region(DOC, 'd') })
        if (tm === times[0]) {
          const crop = (R, sz) => { const o = document.createElement('canvas'); o.width = sz.w * 3; o.height = sz.h * 3; const ox = o.getContext('2d'); ox.imageSmoothingEnabled = false; ox.drawImage(test, R.x, R.y, sz.w, sz.h, 0, 0, sz.w * 3, sz.h * 3); return o.toDataURL('image/png') }
          crops = { video: crop({ x: DOC.x, y: DOC.y }, { w: 300, h: 80 }), videoText: crop({ x: TEXT.x, y: TEXT.y }, { w: 300, h: 80 }) }
        }
      }
      const srcCrop = (R, sz) => { const o = document.createElement('canvas'); o.width = sz.w * 3; o.height = sz.h * 3; const ox = o.getContext('2d'); ox.imageSmoothingEnabled = false; ox.drawImage(src, R.x, R.y, sz.w, sz.h, 0, 0, sz.w * 3, sz.h * 3); return o.toDataURL('image/png') }
      crops.source = srcCrop({ x: DOC.x, y: DOC.y }, { w: 300, h: 80 }); crops.sourceText = srcCrop({ x: TEXT.x, y: TEXT.y }, { w: 300, h: 80 })
      const dur = (performance.now() - t0) / 1000
      return { bytes: buf.length, seconds: dur, avc, duration: v.duration, per, crops, blobB64: ${process.env.PROBE_SAVE_VIDEO ? 'await new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result.split(",")[1]); f.readAsDataURL(blob) })' : 'null'} }
    })()`).catch((e) => ({ error: String(e.message || e) }))
    if (r.error) { console.log(name, 'ERROR', r.error); continue }
    const mbit = (r.bytes * 8) / r.seconds / 1e6
    const perMin = (r.bytes / r.seconds) * 60 / 1048576
    const lvl = r.avc ? `${r.avc.profile.toString(16)}/${r.avc.level.toString(16)}` : 'n/a(webm)'
    const worst = (k, f) => Math.max(...r.per.map((p) => p[k][f]))
    const minP = (k) => Math.min(...r.per.map((p) => p[k].psnr))
    const row = { name, mime, target: +(bps / 1e6).toFixed(2), actualMbit: +mbit.toFixed(2), mbPerMin: +perMin.toFixed(1), profileLevel: lvl, textMAE: worst('text', 'mae'), textPSNR: minP('text'), textFit: Math.min(...r.per.map((p) => p.text.fit)), docFit: Math.min(...r.per.map((p) => p.doc.fit)), bias: r.per[0].doc.bias, gain: r.per[0].doc.gain, off: r.per[0].doc.off, docMAE: worst('doc', 'mae'), docPSNR: minP('doc') }
    out.push(row)
    console.log(q(row))
    if (process.env.PROBE_SHOTS) {
      fs.mkdirSync(process.env.PROBE_SHOTS, { recursive: true })
      const save = (n, d) => fs.writeFileSync(path.join(process.env.PROBE_SHOTS, n + '.png'), Buffer.from(d.split(',')[1], 'base64'))
      save(`${name}-doc`, r.crops.video); save(`${name}-term`, r.crops.videoText); save('source-doc', r.crops.source); save('source-term', r.crops.sourceText)
      if (r.blobB64) fs.writeFileSync(path.join(process.env.PROBE_SHOTS, `${name}.${mime.startsWith('video/mp4') ? 'mp4' : 'webm'}`), Buffer.from(r.blobB64, 'base64'))
    }
  }
  console.log('PROBE DONE', MP.toFixed(1), 'Mpixel*fps')
  app.quit()
})
