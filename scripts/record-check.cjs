// Checks of a recorded video file, shared by scripts/record-section.cjs (smoke) and scripts/desktop-test.cjs (VNC and RDP).
// The file is decoded in a hidden window of its own (the app's page does not allow blob: videos, and should not).
const q = JSON.stringify

/** The box names at the top level of an MP4 file: ftyp, moov, then moof/mdat pieces (a fragmented file plays up to the last piece even if the app dies). */
function boxes(buf) {
  const out = []
  let p = 0
  while (p + 8 <= buf.length && out.length < 400) {
    const size = buf.readUInt32BE(p)
    out.push(buf.toString('latin1', p + 4, p + 8))
    if (size < 8) break
    p += size
  }
  return out
}

/** True for a fragmented MP4 with at least one piece. */
const isFragmentedMp4 = (buf) => {
  const b = boxes(buf)
  return b[0] === 'ftyp' && b.includes('moov') && b.includes('moof') && b.includes('mdat')
}

/** The H.264 profile_idc and level_idc from the avcC box of an MP4 file (66 / 77 / 100 = Baseline / Main / High), or null (WebM, no avcC). */
function avcInfo(buf) {
  const end = Math.min(buf.length - 8, 8000)
  for (let i = 0; i < end; i++) if (buf[i] === 0x61 && buf[i + 1] === 0x76 && buf[i + 2] === 0x63 && buf[i + 3] === 0x43) return { profile: buf[i + 5], level: buf[i + 7] }
  return null
}

/**
 * `new Analyser(BrowserWindow, fs)`; `analyse(file, fractions, points)` returns the duration, the picture size and, for each fraction of the duration,
 * the mean colour (`means`), how many pixels differ from the first sample (`changed`) and the colour at each point (`at`: [x, y] as fractions of the picture).
 */
class Analyser {
  constructor(BrowserWindow, fs) {
    this.BrowserWindow = BrowserWindow
    this.fs = fs
    this.win = undefined
  }

  async analyse(file, fractions, points = []) {
    if (!this.win || this.win.isDestroyed()) {
      this.win = new this.BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
      await this.win.loadURL('about:blank')
    }
    const b64 = this.fs.readFileSync(file).toString('base64')
    return this.win.webContents.executeJavaScript(`(async () => {
      const bin = atob(${q(b64)}); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
      const v = document.createElement('video'); v.muted = true; v.preload = 'auto'
      v.src = URL.createObjectURL(new Blob([u], { type: ${q(file.endsWith('.mp4') ? 'video/mp4' : 'video/webm')} }))
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('video error ' + (v.error && v.error.code))); setTimeout(() => rej(new Error('metadata timeout')), 10000) })
      const out = { duration: v.duration, width: v.videoWidth, height: v.videoHeight, means: [], changed: [], at: [] }
      const W = 320, H = 180
      const c = document.createElement('canvas'); c.width = W; c.height = H
      const x = c.getContext('2d', { willReadFrequently: true })
      let first = null
      for (const f of ${q(fractions)}) {
        v.currentTime = Math.max(Math.min(0.3, v.duration / 3), Math.min(v.duration * f, v.duration - 0.08))
        await new Promise((r) => { v.onseeked = r; setTimeout(r, 4000) })
        x.drawImage(v, 0, 0, W, H)
        const d = x.getImageData(0, 0, W, H).data
        let r = 0, g = 0, b = 0
        for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2] }
        const n = d.length / 4
        out.means.push([Math.round(r / n), Math.round(g / n), Math.round(b / n)])
        if (!first) first = d
        let changed = 0
        for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - first[i]) + Math.abs(d[i + 1] - first[i + 1]) + Math.abs(d[i + 2] - first[i + 2]) > 90) changed++
        out.changed.push(changed)
        out.at.push(${q(points)}.map(([px, py]) => { const o = (Math.floor(H * py) * W + Math.floor(W * px)) * 4; return [d[o], d[o + 1], d[o + 2]] }))
      }
      URL.revokeObjectURL(v.src)
      return out
    })()`)
  }

  /**
   * Compares frames of the video with a reference picture (a PNG data URL of what was on screen, still): for each time (seconds) and region
   * {name, x, y, w, h} (reference pixels) the mean absolute error over R, G, B (`mae`) and the PSNR of the luma after a gain / offset fit (`fit`, in dB:
   * it measures blur and blocks, not a colour range difference). A video frame is scaled to the reference's size first.
   */
  async compare(file, refUrl, regions, times) {
    if (!this.win || this.win.isDestroyed()) {
      this.win = new this.BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
      await this.win.loadURL('about:blank')
    }
    const b64 = this.fs.readFileSync(file).toString('base64')
    return this.win.webContents.executeJavaScript(`(async () => {
      const bin = atob(${q(b64)}); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
      const v = document.createElement('video'); v.muted = true; v.preload = 'auto'
      v.src = URL.createObjectURL(new Blob([u], { type: ${q(file.endsWith('.mp4') ? 'video/mp4' : 'video/webm')} }))
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('video error ' + (v.error && v.error.code))); setTimeout(() => rej(new Error('metadata timeout')), 10000) })
      const img = new Image(); img.src = ${q(refUrl)}; await img.decode()
      const W = img.naturalWidth, H = img.naturalHeight
      const ref = document.createElement('canvas'); ref.width = W; ref.height = H
      const rx = ref.getContext('2d', { willReadFrequently: true }); rx.drawImage(img, 0, 0)
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H
      const cx = cv.getContext('2d', { willReadFrequently: true })
      const out = { width: v.videoWidth, height: v.videoHeight, duration: v.duration, frames: [] }
      for (const t of ${q(times)}) {
        v.currentTime = Math.min(t, v.duration - 0.1)
        await new Promise((r) => { v.onseeked = r; setTimeout(r, 4000) })
        cx.drawImage(v, 0, 0, W, H)
        const row = { t, regions: {} }
        for (const R of ${q(regions)}) {
          const a = rx.getImageData(R.x, R.y, R.w, R.h).data, b = cx.getImageData(R.x, R.y, R.w, R.h).data
          let abs = 0, sa = 0, sb = 0, saa = 0, sab = 0, n = 0
          const Y = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]
          for (let i = 0; i < a.length; i += 4) {
            abs += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
            const ya = Y(a, i), yb = Y(b, i); sa += ya; sb += yb; saa += ya * ya; sab += ya * yb; n++
          }
          const gain = (n * sab - sa * sb) / (n * saa - sa * sa || 1), off = (sb - gain * sa) / n
          let rs = 0
          for (let i = 0; i < a.length; i += 4) { const d = Y(b, i) - (gain * Y(a, i) + off); rs += d * d }
          const mse = rs / n
          row.regions[R.name] = { mae: +(abs / (n * 3)).toFixed(2), fit: mse === 0 ? 99 : +(10 * Math.log10(255 * 255 / mse)).toFixed(1), gain: +gain.toFixed(3) }
        }
        out.frames.push(row)
      }
      URL.revokeObjectURL(v.src)
      return out
    })()`)
  }

  /**
   * For a picture with no reference (a terminal drawn by the app): per time (seconds) the size of the video and how sharp the text is, on the
   * whole frame: `peak` = the 99.9th percentile of the luma (small text that went soft never reaches the colour it was drawn in) and `edge` = the mean
   * absolute horizontal luma step (blur lowers it).
   */
  async sharpness(file, times) {
    if (!this.win || this.win.isDestroyed()) {
      this.win = new this.BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
      await this.win.loadURL('about:blank')
    }
    const b64 = this.fs.readFileSync(file).toString('base64')
    return this.win.webContents.executeJavaScript(`(async () => {
      const bin = atob(${q(b64)}); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
      const v = document.createElement('video'); v.muted = true; v.preload = 'auto'
      v.src = URL.createObjectURL(new Blob([u], { type: ${q(file.endsWith('.mp4') ? 'video/mp4' : 'video/webm')} }))
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('video error ' + (v.error && v.error.code))); setTimeout(() => rej(new Error('metadata timeout')), 10000) })
      const W = v.videoWidth, H = v.videoHeight
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H
      const cx = cv.getContext('2d', { willReadFrequently: true })
      const out = { width: W, height: H, duration: v.duration, frames: [] }
      for (const t of ${q(times)}) {
        v.currentTime = Math.min(t, v.duration - 0.1)
        await new Promise((r) => { v.onseeked = r; setTimeout(r, 4000) })
        cx.drawImage(v, 0, 0, W, H)
        const d = cx.getImageData(0, 0, W, H).data
        const hist = new Uint32Array(256); let edge = 0, n = 0
        for (let y = 0; y < H; y += 1) {
          let prev = -1
          for (let x = 0; x < W; x++) {
            const i = (y * W + x) * 4, l = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2])
            hist[l]++
            if (prev >= 0) edge += Math.abs(l - prev)
            prev = l; n++
          }
        }
        let acc = 0, peak = 255
        for (let l = 255; l >= 0; l--) { acc += hist[l]; if (acc >= n * 0.001) { peak = l; break } }
        out.frames.push({ t, peak, edge: +(edge / n).toFixed(3) })
      }
      URL.revokeObjectURL(v.src)
      return out
    })()`)
  }

  close() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
  }
}

module.exports = { boxes, isFragmentedMp4, avcInfo, Analyser }
