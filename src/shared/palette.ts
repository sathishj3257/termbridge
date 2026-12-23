// The command palette's matcher and ranking: pure, so the quick test can check them.
//
// A query is split at spaces into words; every word must appear in the text as a subsequence (letters in order, gaps allowed),
// in any position relative to the other words. The best alignment of a word scores higher for letters that start a word
// (after a space, / \ > - _ . : @ or a lower->upper change), for letters that follow each other, and for starting early.

export type PaletteKind = 'host' | 'tab' | 'snippet' | 'macro' | 'command' | 'shell' | 'connect'

export interface PaletteEntry {
  /** Stable id (never a typed text): used for the usage counts. */
  id: string
  kind: PaletteKind
  /** What is shown, and what the first part of the match runs over. */
  title: string
  /** Searched too, but worth less and not highlighted (user@host, the folder of a snippet, key words). */
  extra?: string
  /** Shown at the right: a shortcut, or "user@host". */
  hint?: string
  disabled?: boolean
}

export interface UsageEntry {
  id: string
  /** How many times it was run. */
  n: number
  /** When it was last run (ms since 1970). */
  t: number
}

export interface Ranked {
  entry: PaletteEntry
  score: number
  /** Indexes in `entry.title` to highlight. */
  positions: number[]
}

const SEPARATORS = ' /\\>›-_.:@,()[]'
const LEAD_PENALTY = 0.15
const GAP_PENALTY = 0.3
const CONSECUTIVE_BONUS = 5
const WORD_START_BONUS = 8
const BASE = 1

function isSeparator(ch: string): boolean {
  return SEPARATORS.includes(ch)
}

function startBonus(text: string, i: number): number {
  if (i === 0) return WORD_START_BONUS
  const prev = text[i - 1]!
  if (isSeparator(prev)) return WORD_START_BONUS
  const cur = text[i]!
  // camelCase: a capital after a lower-case letter.
  if (cur !== cur.toLowerCase() && prev === prev.toLowerCase() && prev !== prev.toUpperCase()) return WORD_START_BONUS - 2
  return 0
}

/** Whether `word` is a subsequence of `text` (both lower case). */
function isSubsequence(word: string, text: string): boolean {
  let j = 0
  for (let i = 0; i < text.length && j < word.length; i++) if (text[i] === word[j]) j++
  return j === word.length
}

/** The best alignment of one word (no spaces) in `text`: its score and the matched indexes, or null. */
export function matchWord(word: string, text: string): { score: number; positions: number[] } | null {
  const w = word.toLowerCase()
  const t = text.toLowerCase()
  if (!w) return { score: 0, positions: [] }
  if (!isSubsequence(w, t)) return null
  const m = w.length
  const n = t.length
  const NEG = -1e9
  // best[i][j]: best score with w[i] matched at t[j]; from[i][j]: where w[i-1] was matched.
  const best: number[][] = []
  const from: number[][] = []
  for (let i = 0; i < m; i++) {
    best.push(new Array<number>(n).fill(NEG))
    from.push(new Array<number>(n).fill(-1))
  }
  for (let j = 0; j < n; j++) if (t[j] === w[0]) best[0]![j] = BASE + startBonus(text, j) - LEAD_PENALTY * j
  for (let i = 1; i < m; i++) {
    // Running best of (best[i-1][k] + GAP*k) over k <= j-2, so a gap of g letters costs GAP*g.
    let runBest = NEG
    let runFrom = -1
    for (let j = 0; j < n; j++) {
      const k = j - 2
      if (k >= 0 && best[i - 1]![k]! > NEG / 2) {
        const v = best[i - 1]![k]! + GAP_PENALTY * k
        if (v > runBest) {
          runBest = v
          runFrom = k
        }
      }
      if (t[j] !== w[i]) continue
      let bestHere = NEG
      let bestFrom = -1
      if (j >= 1 && best[i - 1]![j - 1]! > NEG / 2) {
        bestHere = best[i - 1]![j - 1]! + CONSECUTIVE_BONUS
        bestFrom = j - 1
      }
      if (runFrom >= 0 && runBest - GAP_PENALTY * (j - 1) > bestHere) {
        bestHere = runBest - GAP_PENALTY * (j - 1)
        bestFrom = runFrom
      }
      if (bestFrom < 0) continue
      best[i]![j] = bestHere + BASE + startBonus(text, j)
      from[i]![j] = bestFrom
    }
  }
  let end = -1
  let score = NEG
  for (let j = 0; j < n; j++) if (best[m - 1]![j]! > score) {
    score = best[m - 1]![j]!
    end = j
  }
  if (end < 0) return null
  const positions: number[] = new Array<number>(m)
  let j = end
  for (let i = m - 1; i >= 0; i--) {
    positions[i] = j
    j = from[i]![j]!
  }
  return { score, positions }
}

/** Splits a query into its words (blanks separate them). */
export function queryWords(query: string): string[] {
  return query.trim().split(/\s+/).filter(Boolean)
}

/** Scores one entry against a query, or null when a word does not match. Words are looked for in the title first, then in the extra text (worth half). */
export function matchEntry(entry: PaletteEntry, query: string): { score: number; positions: number[] } | null {
  const words = queryWords(query)
  if (!words.length) return { score: 0, positions: [] }
  let score = 0
  const positions = new Set<number>()
  for (const word of words) {
    const inTitle = matchWord(word, entry.title)
    const inExtra = entry.extra ? matchWord(word, entry.extra) : null
    if (inTitle && (!inExtra || inTitle.score >= inExtra.score / 2)) {
      score += inTitle.score
      for (const p of inTitle.positions) positions.add(p)
    } else if (inExtra) {
      score += inExtra.score / 2
    } else {
      return null
    }
  }
  const lower = entry.title.toLowerCase()
  const whole = words.join(' ').toLowerCase()
  if (lower === whole) score += 40
  else if (lower.startsWith(whole)) score += 20
  // Shorter titles beat longer ones that match the same way.
  score -= entry.title.length * 0.05
  return { score, positions: [...positions].sort((a, b) => a - b) }
}

/** How much a thing run before is worth: grows slowly with the count, and a little more when it was run lately. */
export function usageBoost(u: UsageEntry | undefined, now: number): number {
  if (!u) return 0
  const days = Math.max(0, (now - u.t) / 86_400_000)
  return 4 * Math.log2(1 + u.n) + (days < 7 ? 3 : days < 30 ? 1 : 0)
}

/**
 * The entries that match, best first. With an empty query everything is listed, the used ones first (most used and most recent),
 * then the rest in the order they came. Enabled entries come before disabled ones of the same standing.
 */
export function rankEntries(entries: PaletteEntry[], query: string, usage: UsageEntry[], now: number): Ranked[] {
  const used = new Map(usage.map((u) => [u.id, u]))
  const out: Ranked[] = []
  entries.forEach((entry, index) => {
    const m = matchEntry(entry, query)
    if (!m) return
    const boost = usageBoost(used.get(entry.id), now)
    // The order they came in breaks ties, and keeps the empty-query list stable.
    out.push({ entry, score: m.score + boost - index * 0.0001 - (entry.disabled ? 1000 : 0), positions: m.positions })
  })
  return out.sort((a, b) => b.score - a.score)
}

export const USAGE_MAX = 100

/** Counts one more run of `id`; the list is kept short, dropping the least used and oldest. */
export function bumpUsage(list: UsageEntry[], id: string, now: number): UsageEntry[] {
  const next = list.filter((u) => u.id !== id)
  const old = list.find((u) => u.id === id)
  next.push({ id, n: Math.min(1000, (old?.n ?? 0) + 1), t: now })
  next.sort((a, b) => usageBoost(b, now) - usageBoost(a, now))
  return next.slice(0, USAGE_MAX)
}

/** A saved usage list read back from outside: ids (short text), counts and times as numbers; anything else is dropped. */
export function tidyUsage(raw: unknown): UsageEntry[] {
  if (!Array.isArray(raw)) return []
  const out: UsageEntry[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const { id, n, t } = r as Record<string, unknown>
    if (typeof id !== 'string' || !id || id.length > 120) continue
    if (typeof n !== 'number' || !Number.isFinite(n) || typeof t !== 'number' || !Number.isFinite(t)) continue
    out.push({ id, n: Math.min(1000, Math.max(1, Math.round(n))), t: Math.max(0, Math.round(t)) })
    if (out.length >= USAGE_MAX) break
  }
  return out
}
