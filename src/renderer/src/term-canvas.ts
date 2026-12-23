import type { IBufferCell, ITheme, Terminal } from '@xterm/xterm'

// Draws a terminal's screen on a canvas of its own, from xterm's buffer (not from the page): that is what a video recording of a terminal tab
// films. The buffer is kept up to date whether or not the tab is on screen, so the recording keeps going when the user looks at another tab.
// It is a close copy of what the terminal shows (text, colours, bold, italic, underline, the cursor), not a screenshot: ligatures, the selection
// highlight and the blinking cursor are not drawn.

const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const
const FALLBACK_ANSI = ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5', '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff']

/** The colour of palette entry `n` (0-255): the theme's 16, then the 6x6x6 cube and the grey ramp. */
export function paletteColor(n: number, theme: ITheme): string {
  if (n < 16) {
    const key = n < 8 ? ANSI_NAMES[n] : (`bright${ANSI_NAMES[n - 8][0].toUpperCase()}${ANSI_NAMES[n - 8].slice(1)}` as keyof ITheme)
    return (theme[key as keyof ITheme] as string | undefined) ?? FALLBACK_ANSI[n]
  }
  if (n >= 232) {
    const g = 8 + (n - 232) * 10
    return `rgb(${g},${g},${g})`
  }
  const i = n - 16
  const level = (v: number): number => (v === 0 ? 0 : 55 + v * 40)
  return `rgb(${level(Math.floor(i / 36))},${level(Math.floor(i / 6) % 6)},${level(i % 6)})`
}

const hex = (n: number): string => `rgb(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255})`

export class TermPainter {
  readonly canvas = document.createElement('canvas')
  // Not an opaque canvas: Chromium draws text on those with coloured (LCD) fringes, which a video encoder (colour at half resolution) smears. Grey smoothing codes sharper. The background is painted over the whole canvas anyway.
  private readonly ctx = this.canvas.getContext('2d')!
  private readonly cell: IBufferCell | undefined
  private scale = 1
  private cw = 8
  private ch = 16
  private baseline = 12
  private fontKey = ''
  /** The font the cell size was measured for: the user can change it while the recording runs. */
  private measured = ''

  constructor(private readonly term: Terminal) {
    this.cell = term.buffer.active.getNullCell()
    this.measure()
    // Drawn twice as large when the terminal is small or the screen is a high-DPI one, so the text is crisp and readable in the video (a big terminal at 2x would be over 4K: then 1x).
    if ((term.cols * this.cw < 960 || (window.devicePixelRatio || 1) > 1) && term.cols * this.cw * 2 <= 3840 && term.rows * this.ch * 2 <= 2160) {
      this.scale = 2
      this.measure()
    }
    this.canvas.width = Math.max(1, term.cols * this.cw)
    this.canvas.height = Math.max(1, term.rows * this.ch)
  }

  private font(bold: boolean, italic: boolean): string {
    const o = this.term.options
    return `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}${(o.fontSize ?? 14) * this.scale}px ${o.fontFamily ?? 'monospace'}`
  }

  private fontNow(): string {
    const o = this.term.options
    return `${o.fontSize}|${o.fontFamily}|${o.lineHeight}`
  }

  private measure(): void {
    const o = this.term.options
    this.measured = this.fontNow()
    this.ctx.font = this.font(false, false)
    const m = this.ctx.measureText('M')
    this.cw = Math.max(1, Math.round(m.width))
    const ascent = m.fontBoundingBoxAscent ?? (o.fontSize ?? 14) * this.scale * 0.95
    const descent = m.fontBoundingBoxDescent ?? (o.fontSize ?? 14) * this.scale * 0.25
    this.ch = Math.max(1, Math.ceil((ascent + descent) * (o.lineHeight ?? 1)))
    this.baseline = Math.round((this.ch - (ascent + descent)) / 2 + ascent)
    this.fontKey = ''
  }

  /** The size of the picture in pixels (the terminal's columns and rows times the cell). */
  size(): { width: number; height: number } {
    if (this.measured !== this.fontNow()) this.measure()
    return { width: Math.max(1, this.term.cols * this.cw), height: Math.max(1, this.term.rows * this.ch) }
  }

  paint(): void {
    const t = this.term
    const theme: ITheme = t.options.theme ?? {}
    const buf = t.buffer.active
    const { width, height } = this.size()
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
      this.fontKey = ''
    }
    const ctx = this.ctx
    const defBg = theme.background ?? '#000000'
    const defFg = theme.foreground ?? '#e5e5e5'
    ctx.fillStyle = defBg
    ctx.fillRect(0, 0, width, height)
    ctx.textBaseline = 'alphabetic'
    const boldBright = !!t.options.drawBoldTextInBrightColors
    const cell = this.cell!
    let fillKey = ''
    const setFill = (c: string): void => {
      if (c !== fillKey) {
        ctx.fillStyle = c
        fillKey = c
      }
    }
    for (let y = 0; y < t.rows; y++) {
      const line = buf.getLine(buf.viewportY + y)
      if (!line) continue
      for (let x = 0; x < t.cols; x++) {
        const c = line.getCell(x, cell)
        if (!c) break
        const w = c.getWidth()
        if (w === 0) continue
        const bold = !!c.isBold()
        let fg: string
        if (c.isFgRGB()) fg = hex(c.getFgColor())
        else if (c.isFgPalette()) {
          let n = c.getFgColor()
          if (bold && boldBright && n < 8) n += 8
          fg = paletteColor(n, theme)
        } else fg = defFg
        let bg: string
        if (c.isBgRGB()) bg = hex(c.getBgColor())
        else if (c.isBgPalette()) bg = paletteColor(c.getBgColor(), theme)
        else bg = defBg
        if (c.isInverse()) [fg, bg] = [bg, fg]
        if (bg !== defBg) {
          setFill(bg)
          ctx.fillRect(x * this.cw, y * this.ch, w * this.cw, this.ch)
        }
        const chars = c.getChars()
        if (!chars || chars === ' ' || c.isInvisible()) continue
        const italic = !!c.isItalic()
        const key = `${bold}${italic}`
        if (key !== this.fontKey) {
          ctx.font = this.font(bold, italic)
          this.fontKey = key
        }
        ctx.globalAlpha = c.isDim() ? 0.6 : 1
        setFill(fg)
        ctx.fillText(chars, x * this.cw, y * this.ch + this.baseline)
        if (c.isUnderline()) ctx.fillRect(x * this.cw, y * this.ch + this.ch - Math.max(1, this.scale), w * this.cw, Math.max(1, this.scale))
        if (c.isStrikethrough()) ctx.fillRect(x * this.cw, y * this.ch + Math.round(this.ch / 2), w * this.cw, Math.max(1, this.scale))
        ctx.globalAlpha = 1
      }
    }
    // The cursor, as a block, bar or underline, only while the view is at the bottom.
    if (buf.viewportY === buf.baseY && buf.cursorY >= 0 && buf.cursorY < t.rows) {
      ctx.globalAlpha = 0.55
      setFill(theme.cursor ?? defFg)
      const style = t.options.cursorStyle ?? 'block'
      const cx = buf.cursorX * this.cw
      const cy = buf.cursorY * this.ch
      if (style === 'bar') ctx.fillRect(cx, cy, Math.max(1, this.scale * 2), this.ch)
      else if (style === 'underline') ctx.fillRect(cx, cy + this.ch - Math.max(1, this.scale * 2), this.cw, Math.max(1, this.scale * 2))
      else ctx.fillRect(cx, cy, this.cw, this.ch)
      ctx.globalAlpha = 1
    }
  }
}
