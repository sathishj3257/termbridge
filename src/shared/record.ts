// Recording a tab as a video (0.29.0): the pure parts (file names, format choice, wording, sizes, settings), shared by the page and the main process.

/** Ctrl+Alt+R starts or stops recording the current tab (Ctrl+Shift+R is macro recording). */
export const RECORD_KEY = 'Ctrl+Alt+R'

export type RecordQuality = 'low' | 'medium' | 'high' | 'best'
export const RECORD_QUALITIES: readonly RecordQuality[] = ['low', 'medium', 'high', 'best']
export const RECORD_FPS: readonly number[] = [10, 15, 30]
/** Maximum length in minutes; 0 = no limit. */
export const RECORD_LIMITS: readonly number[] = [0, 15, 30, 60, 120, 240]
export const RECORD_DEFAULTS = { quality: 'medium' as RecordQuality, fps: 15, limitMinutes: 120 }

/**
 * Bits per pixel at 15 frames a second: the target bit rate of the encoder is this times the pixels per second. Screen content (small text) needs far more
 * than film does, and the encoder in this Chromium (hardware, Media Foundation) spends only about 40 % of its target on a mostly still screen, so the
 * targets are high: measured at 1920 x 1012, 15 fps (scripts/record-quality-probe.cjs) Medium gives about 1.4 Mbit/s on a still desktop and 2.3 on a
 * scrolling one. Low 2.5, Medium 5, High 10 and Best 18.6 Mbit/s at 1920 x 1080.
 */
const BITS_PER_PIXEL: Record<RecordQuality, number> = { low: 0.08, medium: 0.16, high: 0.32, best: 0.6 }
/** The lowest and highest target (bits per second). */
export const RECORD_MIN_BITRATE = 1_000_000
export const RECORD_MAX_BITRATE = 40_000_000

/** The largest video size for a quality: Low stays at 1080p (small files), the others keep up to 1440p / 4K so a big screen is not shrunk. */
export function recordMaxSize(quality: RecordQuality): { width: number; height: number } {
  const q = tidyRecordQuality(quality)
  return q === 'low' ? { width: 1920, height: 1080 } : q === 'medium' ? { width: 2560, height: 1440 } : { width: 3840, height: 2160 }
}

export function isRecordQuality(v: unknown): v is RecordQuality {
  return typeof v === 'string' && (RECORD_QUALITIES as readonly string[]).includes(v)
}

export function tidyRecordQuality(v: unknown): RecordQuality {
  return isRecordQuality(v) ? v : RECORD_DEFAULTS.quality
}

export function tidyRecordFps(v: unknown): number {
  return typeof v === 'number' && RECORD_FPS.includes(v) ? v : RECORD_DEFAULTS.fps
}

export function tidyRecordLimit(v: unknown): number {
  // The list in Settings is the choice offered; any length from a few seconds to a day is kept if it is in the saved settings (the tests use a few seconds).
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1440 ? v : RECORD_DEFAULTS.limitMinutes
}

/** The encoder's target in bits per second: pixels x frames per second x bits per pixel, with a floor and a ceiling. More frames a second cost less than twice as much (a screen mostly stays still). */
export function recordBitrate(quality: RecordQuality, fps: number, width = 1920, height = 1080): number {
  const w = Number.isFinite(width) && width > 0 ? width : 1920
  const h = Number.isFinite(height) && height > 0 ? height : 1080
  const rate = (Number.isFinite(fps) && fps > 0 ? fps : 15) / 15
  const bits = w * h * 15 * Math.pow(rate, 0.75) * BITS_PER_PIXEL[tidyRecordQuality(quality)]
  return Math.max(RECORD_MIN_BITRATE, Math.min(RECORD_MAX_BITRATE, Math.round(bits)))
}

/** The most a minute of video can take, in megabytes, at the target (a still screen takes much less; Settings says "up to"). */
export function recordMegabytesPerMinute(quality: RecordQuality, fps: number, width = 1920, height = 1080): number {
  return Math.round((recordBitrate(quality, fps, width, height) / 8) * 60 / (1024 * 1024))
}

/** The key frame interval in ms: a seek in a player lands at most this far from a full picture. */
export const RECORD_KEYFRAME_MS = 5000

/** H.264 level number for a video size: 4.0 up to 1080p, 5.0 up to 1440p, 5.1 above (hex byte of the avc1 string). The encoder picks the level it needs anyway. */
export function h264Level(width: number, height: number): string {
  const px = width * height
  return px <= 1920 * 1088 ? '28' : px <= 2560 * 1440 ? '32' : '33'
}

/**
 * The formats to try, best first, for a video of this size. MP4 (H.264) plays everywhere (Teams, WhatsApp, e-mail); the High profile (0x64) codes text
 * best, then Main (0x4D), then Baseline (0x42, the old choice: level 3.0 for pictures up to 720 x 576). WebM (VP9 is good for screen content) is the fallback.
 */
export function recordMimes(width = 1920, height = 1080): string[] {
  const lv = h264Level(width, height)
  return [
    `video/mp4;codecs=avc1.6400${lv}`,
    `video/mp4;codecs=avc1.4D40${lv}`,
    `video/mp4;codecs=avc1.42E0${lv}`,
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm'
  ]
}
export const RECORD_MIMES: readonly string[] = recordMimes()

/** The first format the browser can record, or '' when none (the caller then lets the browser choose). */
export function pickMime(supported: (mime: string) => boolean, width = 1920, height = 1080): string {
  for (const m of recordMimes(width, height)) {
    try {
      if (supported(m)) return m
    } catch {
      // Treated as not supported.
    }
  }
  return ''
}

/** The H.264 profile of a mime: 'high' | 'main' | 'baseline', or '' (WebM or no profile named). */
export function mimeProfile(mime: string): 'high' | 'main' | 'baseline' | '' {
  const m = /avc1\.([0-9a-f]{2})/i.exec(mime)
  const p = m ? m[1].toLowerCase() : ''
  return p === '64' ? 'high' : p === '4d' ? 'main' : p === '42' ? 'baseline' : ''
}

export function extensionOf(mime: string): 'mp4' | 'webm' {
  return mime.startsWith('video/mp4') ? 'mp4' : 'webm'
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i

/** A tab title as a file name: no characters Windows refuses, no control characters, no reserved names, not too long, never empty. */
export function safeFileName(title: string, fallback = 'Recording'): string {
  let name = String(title ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // A name may not end in a dot or space, and may not start with a dot (a hidden file).
  name = name.replace(/^[.\s]+|[.\s]+$/g, '')
  if (name.length > 60) name = name.slice(0, 60).replace(/[.\s]+$/g, '')
  if (!name || WINDOWS_RESERVED.test(name)) return fallback
  return name
}

const two = (n: number): string => String(n).padStart(2, '0')

/** "2026-12-18_14-05-33" in local time. */
export function stampOf(d: Date): string {
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`
}

/** `<tab title>-2026-12-18_14-05-33.mp4` */
export function recordFileName(title: string, when: Date, mime: string): string {
  return `${safeFileName(title)}-${stampOf(when)}.${extensionOf(mime)}`
}

/** The clock on the indicator: "0:42", "12:05", "1:02:03". */
export function clockText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

/** "72 s" -> "1 min 12 s"; "8 s"; "1 h 2 min". */
export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return s % 60 === 0 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 60)} min ${s % 60} s`
  const m = Math.floor((s % 3600) / 60)
  return m === 0 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 3600)} h ${m} min`
}

/** "8.4 MB", "312 KB", "1.2 GB". */
export function sizeText(bytes: number): string {
  const b = Math.max(0, bytes)
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`
  return `${(b / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/** "Recording saved (1 min 12 s, 8.4 MB)" */
export function savedText(ms: number, bytes: number): string {
  return `Recording saved (${durationText(ms)}, ${sizeText(bytes)})`
}

/** The event log's wording: counts only, never a name, path or host. "Recording saved (72 s, 8 MB)". */
export function savedLogText(ms: number, bytes: number): string {
  return `Recording saved (${Math.max(0, Math.round(ms / 1000))} s, ${Math.max(0, Math.round(bytes / (1024 * 1024)))} MB)`
}

export type RecordKind = 'vnc' | 'rdp' | 'terminal'

export function kindLogName(kind: RecordKind): string {
  return kind === 'vnc' ? 'VNC' : kind === 'rdp' ? 'RDP' : 'terminal'
}

export function isRecordKind(v: unknown): v is RecordKind {
  return v === 'vnc' || v === 'rdp' || v === 'terminal'
}

export type RecordFailure = 'encoder' | 'capture' | 'disk' | 'folder'

export function failureLogText(why: RecordFailure): string {
  return `Recording failed (${why})`
}

/** The size of the video: the source's size, shrunk to fit the maximum (default 1920 x 1080; recordMaxSize has the one for each quality), even numbers, at least 320 x 200. */
export function fitSize(w: number, h: number, maxW = 1920, maxH = 1080): { width: number; height: number } {
  let width = Number.isFinite(w) && w > 0 ? w : 1280
  let height = Number.isFinite(h) && h > 0 ? h : 720
  const k = Math.min(1, maxW / width, maxH / height)
  width = Math.round(width * k)
  height = Math.round(height * k)
  const even = (n: number, min: number): number => Math.max(min, n - (n % 2))
  return { width: even(width, 320), height: even(height, 200) }
}

/** Where a picture of size (sw, sh) goes in a frame of (w, h), keeping its shape (a letter box). */
export function letterBox(sw: number, sh: number, w: number, h: number): { x: number; y: number; width: number; height: number } {
  if (!(sw > 0) || !(sh > 0)) return { x: 0, y: 0, width: w, height: h }
  const k = Math.min(w / sw, h / sh)
  const width = Math.max(1, Math.round(sw * k))
  const height = Math.max(1, Math.round(sh * k))
  return { x: Math.round((w - width) / 2), y: Math.round((h - height) / 2), width, height }
}

/** Free disk space (bytes) below which the user is warned before recording. */
export const LOW_DISK_BYTES = 1024 * 1024 * 1024

export function lowDiskText(freeBytes: number): string {
  return `Only ${sizeText(freeBytes)} is free on the disk that holds the recordings. A long recording may not fit.`
}

/** "● REC 0:42" (paused: "❚❚ PAUSED 0:42"), for the tab and the pane. */
export function indicatorText(ms: number, paused: boolean): string {
  return paused ? `PAUSED ${clockText(ms)}` : `REC ${clockText(ms)}`
}
