import type { Terminal } from '@xterm/xterm'
import { fitSize, letterBox, pickMime, RECORD_KEYFRAME_MS, recordBitrate, recordMaxSize, type RecordKind, type RecordQuality } from '../../shared/record'
import type { Api, RecordEnded } from '../../shared/types'
import { TermPainter } from './term-canvas'

// Video recording of one tab. Every kind of tab is turned into a "picture source" (a canvas or a video that always holds the tab's latest
// picture, whether or not the tab is on screen); a fixed-size canvas copies that picture at the chosen frame rate, with bars at the sides when the
// source changes shape (a remote resize, a resized pane), and MediaRecorder encodes that canvas. The pieces of the file go to the main process as
// they come (a fragmented MP4: it plays even if the app dies).

/** Something that always holds the latest picture of a tab. */
export interface FrameSource {
  readonly kind: RecordKind
  /** Called before each frame: bring the picture up to date. */
  prepare?(): void
  /** The picture and its size, or null while there is none yet. */
  image(): { el: CanvasImageSource; width: number; height: number } | null
  /** Called once when the recording has ended. */
  close(): void
}

/** A canvas that is on the page (noVNC's), looked up each frame because noVNC replaces it on a reconnect. */
export function canvasSource(kind: RecordKind, find: () => HTMLCanvasElement | null | undefined, onClose?: () => void): FrameSource {
  return {
    kind,
    image: () => {
      const c = find()
      return c && c.width > 0 && c.height > 0 ? { el: c, width: c.width, height: c.height } : null
    },
    close: () => onClose?.()
  }
}

/** A terminal, drawn from its buffer (see term-canvas.ts). */
export function terminalSource(term: Terminal): FrameSource {
  const painter = new TermPainter(term)
  let dirty = true
  const mark = (): void => {
    dirty = true
  }
  const subs = [term.onWriteParsed(mark), term.onScroll(mark), term.onResize(mark), term.onCursorMove(mark)]
  // The font or colours may change under the recording: repaint now and then whatever happens.
  let last = 0
  return {
    kind: 'terminal',
    prepare: () => {
      const now = performance.now()
      if (!dirty && now - last < 500) return
      dirty = false
      last = now
      painter.paint()
    },
    image: () => {
      const { width, height } = painter.size()
      return { el: painter.canvas, width, height }
    },
    close: () => subs.forEach((s) => s.dispose())
  }
}

/** The window of an RDP tab's helper program, captured by Windows (it is still drawn while it is parked off the screen). */
export async function rdpSource(api: Api, sessionId: string, fps: number): Promise<FrameSource> {
  if (!(await api.recordRdpSource(sessionId))) throw new Error('This Remote Desktop tab has no window to record yet.')
  api.recordRdpFlag(sessionId, true)
  let stream: MediaStream
  try {
    // No size asked for would let Chromium shrink a big window; the window is captured at its real (physical) pixels, up to 8K.
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: fps, width: { max: 7680 }, height: { max: 4320 } }, audio: false })
  } catch (err) {
    api.recordRdpFlag(sessionId, false)
    throw new Error(`The Remote Desktop window could not be captured (${err instanceof Error ? err.name : 'error'}).`)
  }
  const video = document.createElement('video')
  video.muted = true
  video.srcObject = stream
  try {
    await video.play()
  } catch {
    // A video that cannot play has no picture; the first frame check below says so.
  }
  return {
    kind: 'rdp',
    image: () => (video.videoWidth > 0 && video.readyState >= 2 ? { el: video, width: video.videoWidth, height: video.videoHeight } : null),
    close: () => {
      stream.getTracks().forEach((t) => t.stop())
      video.srcObject = null
      api.recordRdpFlag(sessionId, false)
    }
  }
}

export interface RecordingOptions {
  api: Api
  source: FrameSource
  title: string
  folder: string
  fps: number
  quality: RecordQuality
  /** 0 = no limit. */
  limitMinutes: number
  /** Called about once a second with the time recorded so far. */
  tick(ms: number, paused: boolean): void
  /** The recording ended by itself (time limit, file error, encoder error): the owner should call stop(). */
  broken(why: 'limit' | 'space' | 'encoder' | 'capture'): void
}

export interface RecordingStart {
  recording?: Recording
  /** Why it did not start. */
  error?: string
  /** The disk has little room left. */
  lowDisk?: number
}

export class Recording {
  private readonly canvas = document.createElement('canvas')
  private readonly ctx: CanvasRenderingContext2D
  private recorder?: MediaRecorder
  private track?: CanvasCaptureMediaStreamTrack
  private timer = 0
  private clock = 0
  private started = 0
  private pausedMs = 0
  private pauseAt = 0
  private queue: Promise<void> = Promise.resolve()
  private stopping?: Promise<RecordEnded>
  private failure: 'encoder' | 'capture' | undefined
  private id = ''
  /** The picture has been missing for this many frames. */
  private missing = 0
  readonly mime: string
  /** The encoder's target (bits per second) and the size of the video, for the tests and the log. */
  readonly bitrate: number
  readonly size: { width: number; height: number }

  private constructor(private readonly o: RecordingOptions, mime: string, size: { width: number; height: number }) {
    this.mime = mime
    this.size = size
    this.bitrate = recordBitrate(o.quality, o.fps, size.width, size.height)
    this.canvas.width = size.width
    this.canvas.height = size.height
    this.ctx = this.canvas.getContext('2d', { alpha: false })!
    // Only matters when the picture is scaled (a screen bigger than the video, a letter box): the best filter, not the quick one.
    this.ctx.imageSmoothingEnabled = true
    this.ctx.imageSmoothingQuality = 'high'
  }

  get paused(): boolean {
    return this.pauseAt > 0
  }

  get recordingId(): string {
    return this.id
  }

  /** Recorded time so far in ms, without the time spent paused. */
  elapsed(): number {
    const now = this.pauseAt > 0 ? this.pauseAt : Date.now()
    return Math.max(0, now - this.started - this.pausedMs)
  }

  static async begin(o: RecordingOptions): Promise<RecordingStart> {
    if (typeof MediaRecorder === 'undefined') return { error: 'This version of the app cannot record video.' }
    // Wait (briefly) for the first picture: it gives the size of the video.
    let first = null as ReturnType<FrameSource['image']>
    for (let i = 0; i < 40 && !first; i++) {
      o.source.prepare?.()
      first = o.source.image()
      if (!first) await new Promise((r) => setTimeout(r, 100))
    }
    if (!first) return { error: 'There is no picture to record yet.' }
    const max = recordMaxSize(o.quality)
    const size = fitSize(first.width, first.height, max.width, max.height)
    const mime = pickMime((m) => MediaRecorder.isTypeSupported(m), size.width, size.height)
    const rec = new Recording(o, mime || 'video/webm', size)
    const started = await o.api.recordStart({ kind: o.source.kind, mime: rec.mime, title: o.title, folder: o.folder })
    if (!started.ok || !started.id) return { error: started.message || 'Recording could not start.' }
    rec.id = started.id
    try {
      rec.open()
    } catch {
      await o.api.recordEnd(rec.id, 0, 'user', 'encoder')
      return { error: 'The video could not be made (the encoder failed to start).' }
    }
    return { recording: rec, lowDisk: started.low ? started.freeBytes : undefined }
  }

  private open(): void {
    const stream = this.canvas.captureStream(0)
    this.track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
    // Tells the encoder this is a screen with small text, not a film: it then keeps sharpness before smoothness (text for the terminal, detail for pictures).
    try {
      this.track.contentHint = this.o.source.kind === 'terminal' ? 'text' : 'detail'
    } catch {
      // Older engines have no hint.
    }
    // A full picture every few seconds keeps seeking in a player sane. (Chromium ignores a member it does not know.)
    const options = { mimeType: this.mime, videoBitsPerSecond: this.bitrate, videoKeyFrameIntervalDuration: RECORD_KEYFRAME_MS } as MediaRecorderOptions
    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(stream, options)
    } catch {
      recorder = new MediaRecorder(stream, { mimeType: this.mime, videoBitsPerSecond: this.bitrate })
    }
    this.recorder = recorder
    recorder.ondataavailable = (e) => {
      if (e.data.size === 0) return
      // In order, and one after the other, so the file is the pieces as they were made.
      this.queue = this.queue.then(async () => {
        this.o.api.recordChunk(this.id, new Uint8Array(await e.data.arrayBuffer()))
      })
    }
    recorder.onerror = () => {
      this.failure = 'encoder'
      this.o.broken('encoder')
    }
    this.started = Date.now()
    // A piece every second: little memory, and little lost when something breaks. Started before the first picture, so that one is not lost.
    recorder.start(1000)
    this.frame()
    this.timer = window.setInterval(() => this.frame(), Math.round(1000 / this.o.fps))
    this.clock = window.setInterval(() => this.updateClock(), 500)
    this.updateClock()
  }

  private updateClock(): void {
    const ms = this.elapsed()
    this.o.tick(ms, this.paused)
    const limit = this.o.limitMinutes * 60_000
    if (limit > 0 && ms >= limit && !this.stopping) this.o.broken('limit')
  }

  /** Copies the source's latest picture into the video frame. */
  private frame(): void {
    if (this.paused || this.stopping) return
    const src = this.o.source
    try {
      src.prepare?.()
    } catch {
      // A source that cannot draw this time leaves the last frame as it was.
    }
    const img = src.image()
    const { width, height } = this.canvas
    if (img) {
      this.missing = 0
      const box = letterBox(img.width, img.height, width, height)
      // A picture the size of the video is copied 1:1 (no scaling at all).
      if (box.width !== width || box.height !== height) {
        this.ctx.fillStyle = '#000'
        this.ctx.fillRect(0, 0, width, height)
      }
      try {
        this.ctx.drawImage(img.el, box.x, box.y, box.width, box.height)
      } catch {
        // The picture could not be read this time (a canvas being resized): the last frame stays.
      }
    } else if (++this.missing > this.o.fps * 30) {
      // Thirty seconds without any picture: the capture is gone.
      this.failure = 'capture'
      this.o.broken('capture')
    }
    this.track?.requestFrame()
  }

  pause(): void {
    if (this.paused || this.stopping) return
    this.pauseAt = Date.now()
    if (this.recorder?.state === 'recording') this.recorder.pause()
    this.updateClock()
  }

  resume(): void {
    if (!this.paused || this.stopping) return
    this.pausedMs += Date.now() - this.pauseAt
    this.pauseAt = 0
    if (this.recorder?.state === 'paused') this.recorder.resume()
    this.updateClock()
  }

  /** Ends the recording and closes the file. `reason`: user | limit | session | tab | quit | space. */
  stop(reason: string): Promise<RecordEnded> {
    this.stopping ??= this.finish(reason)
    return this.stopping
  }

  private async finish(reason: string): Promise<RecordEnded> {
    const ms = this.elapsed()
    window.clearInterval(this.timer)
    window.clearInterval(this.clock)
    if (this.recorder && this.recorder.state !== 'inactive') {
      // The last picture is part of the video.
      this.track?.requestFrame()
      await new Promise<void>((resolve) => {
        const r = this.recorder!
        r.onstop = () => resolve()
        try {
          r.stop()
        } catch {
          resolve()
        }
      })
    }
    await this.queue
    this.track?.stop()
    try {
      this.o.source.close()
    } catch {
      // Nothing more to release.
    }
    return this.o.api.recordEnd(this.id, ms, reason, this.failure)
  }

  /** The file could not be written (main process): stop writing to it. */
  failed(why: string): void {
    // A disk that cannot be written is known to the main process already (it said so); the others are told on closing.
    if (why === 'capture') this.failure = 'capture'
    else if (why !== 'disk') this.failure = 'encoder'
    this.o.broken(why === 'disk' ? 'space' : why === 'capture' ? 'capture' : 'encoder')
  }
}
