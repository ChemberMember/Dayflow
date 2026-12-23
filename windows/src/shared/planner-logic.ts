// Pure planner logic, used by both the main process (auto-plan) and the renderer (free time,
// plan vs. actual). No Electron or DOM here, so tests can import it directly.

import {
  DAY_END_LIMIT,
  LEGACY_ICON_EMOJI,
  MAX_DURATION,
  MIN_DURATION,
  PLANNER_ICONS,
  type PlannerIconId,
  type PlannerRepeat,
  type PlannerTask,
} from './planner-types.ts'

/** An icon id for anything stored or sent as an icon: a known id, an old emoji, or the fallback. */
export function normalizeIcon(raw: unknown, fallback: PlannerIconId = 'pencil'): PlannerIconId {
  if (typeof raw !== 'string') return fallback
  const s = raw.trim()
  if ((PLANNER_ICONS as readonly string[]).includes(s)) return s as PlannerIconId
  // Emoji may come with or without the variation selector (U+FE0F).
  return LEGACY_ICON_EMOJI[s] ?? LEGACY_ICON_EMOJI[s.replace(/\uFE0F/g, '')] ?? LEGACY_ICON_EMOJI[`${s}\uFE0F`] ?? fallback
}

export interface Interval {
  start: number
  end: number
}

/** Rounds to the nearest `step` minutes. */
export function snap(min: number, step = 5): number {
  return Math.round(min / step) * step
}

export function clampDuration(min: number): number {
  return Math.min(MAX_DURATION, Math.max(MIN_DURATION, Math.round(min)))
}

/** Keeps a task inside its day: it may not start before 00:00 or end after the 4 AM boundary. */
export function clampStart(startMin: number, durationMin: number): number {
  return Math.min(DAY_END_LIMIT - durationMin, Math.max(0, Math.round(startMin)))
}

export function taskInterval(t: Pick<PlannerTask, 'startMin' | 'durationMin'>): Interval | null {
  if (t.startMin == null) return null
  return { start: t.startMin, end: t.startMin + t.durationMin }
}

/** Unix seconds of local midnight of a calendar day (YYYY-MM-DD). */
export function dayMidnight(day: string): number {
  const [y, m, d] = day.split('-').map(Number)
  return Math.floor(new Date(y, m - 1, d, 0).getTime() / 1000)
}

/** Busy intervals of the given tasks, merged and sorted. */
export function busy(tasks: Pick<PlannerTask, 'startMin' | 'durationMin'>[]): Interval[] {
  const iv = tasks
    .map(taskInterval)
    .filter((x): x is Interval => x !== null)
    .sort((a, b) => a.start - b.start)
  const out: Interval[] = []
  for (const i of iv) {
    const last = out[out.length - 1]
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end)
    else out.push({ ...i })
  }
  return out
}

/** Free windows between `from` and `to` that are at least `minGap` minutes long. */
export function freeGaps(
  tasks: Pick<PlannerTask, 'startMin' | 'durationMin'>[],
  from: number,
  to: number,
  minGap = 15,
): Interval[] {
  const gaps: Interval[] = []
  let cursor = from
  for (const b of busy(tasks)) {
    if (b.end <= cursor) continue
    if (b.start >= to) break
    if (b.start - cursor >= minGap) gaps.push({ start: cursor, end: Math.min(b.start, to) })
    cursor = Math.max(cursor, b.end)
  }
  if (to - cursor >= minGap) gaps.push({ start: cursor, end: to })
  return gaps
}

export interface Placement {
  id: string
  startMin: number
}

/**
 * Places Inbox tasks, highest rank first, into the earliest free window between `from` and `to`
 * that fits them, leaving `breakMin` minutes after each placed task. A task that fits nowhere is
 * skipped and the next one is tried, so a long task never blocks shorter ones behind it.
 */
export function autoPlan(
  inbox: Pick<PlannerTask, 'id' | 'durationMin' | 'rank'>[],
  scheduled: Pick<PlannerTask, 'startMin' | 'durationMin'>[],
  from: number,
  to: number,
  breakMin = 5,
): Placement[] {
  const taken: { startMin: number; durationMin: number }[] = scheduled
    .filter((t) => t.startMin != null)
    .map((t) => ({ startMin: t.startMin as number, durationMin: t.durationMin }))
  const placed: Placement[] = []
  const start = Math.ceil(from / 5) * 5
  for (const t of [...inbox].sort((a, b) => a.rank - b.rank)) {
    // Each placed task reserves its break, so the next one starts after a short pause.
    const gap = freeGaps(taken, start, to, 1).find((g) => g.end - g.start >= t.durationMin)
    if (!gap) continue
    placed.push({ id: t.id, startMin: gap.start })
    taken.push({ startMin: gap.start, durationMin: t.durationMin + breakMin })
  }
  return placed
}

export interface PillBox {
  /** Height of the pill, px. */
  height: number
  /** Room for the text beside it: px down to the next pill (Infinity for the last one). */
  room: number
  /** It starts while an earlier task is still running: drawn stacked on top of that one. */
  stacked: boolean
}

/**
 * Where a day's pills go on the timeline. A pill is drawn at least `minPx` tall so its icon fits,
 * but that would run into a task that starts right after a short one; then the pill shrinks to the
 * space left before the next pill (never below its true length, so real overlaps stay visible).
 */
export function pillLayout(
  tasks: Pick<PlannerTask, 'id' | 'startMin' | 'durationMin'>[],
  pxPerMin: number,
  minPx: number,
  gapPx = 3,
): Map<string, PillBox> {
  const timed = tasks.filter((t) => t.startMin != null).sort((a, b) => (a.startMin as number) - (b.startMin as number))
  const out = new Map<string, PillBox>()
  let runningUntil = -Infinity
  timed.forEach((t, i) => {
    const start = t.startMin as number
    const stacked = start < runningUntil
    runningUntil = Math.max(runningUntil, start + t.durationMin)
    const next = timed.slice(i + 1).find((n) => (n.startMin as number) > start)
    const room = next ? ((next.startMin as number) - start) * pxPerMin - gapPx : Infinity
    const natural = Math.max(minPx, t.durationMin * pxPerMin - 4)
    const truth = Math.max(6, t.durationMin * pxPerMin - 4)
    out.set(t.id, { height: Math.min(natural, Math.max(room, truth)), room: Math.max(0, room), stacked })
  })
  return out
}

export interface CardLike {
  startTs: number
  endTs: number
  category: string
}

/**
 * Minutes the user actually spent during a planned task, from Dayflow's recorded cards.
 * With a category, only cards of that category count; without one, any non-idle card counts.
 */
export function actualMinutes(
  task: Pick<PlannerTask, 'day' | 'startMin' | 'durationMin' | 'category'>,
  cards: CardLike[],
  idleCategories: string[] = [],
): number {
  if (!task.day || task.startMin == null) return 0
  const base = dayMidnight(task.day)
  const s = base + task.startMin * 60
  const e = s + task.durationMin * 60
  const idle = new Set(idleCategories.map((c) => c.toLowerCase()))
  const want = task.category?.toLowerCase() ?? null
  const spans: Interval[] = []
  for (const c of cards) {
    const cat = c.category.toLowerCase()
    if (want ? cat !== want : idle.has(cat)) continue
    const a = Math.max(s, c.startTs)
    const b = Math.min(e, c.endTs)
    if (b > a) spans.push({ start: a, end: b })
  }
  // Cards from two devices can overlap; count each second once.
  spans.sort((x, y) => x.start - y.start)
  let total = 0
  let cursor = -Infinity
  for (const sp of spans) {
    const a = Math.max(sp.start, cursor)
    if (sp.end > a) total += sp.end - a
    cursor = Math.max(cursor, sp.end)
  }
  return Math.round(total / 60)
}

/** "09:05" for minutes after midnight; past 24:00 wraps to the next morning. */
export function fmtClock(min: number): string {
  const m = ((Math.round(min) % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

export function fmtMinutes(min: number): string {
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const r = min % 60
  return r ? `${h} h ${r} min` : `${h} h`
}

// ---- Repeating tasks ----

const REPEAT_DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Days since the epoch for a calendar day; UTC, so daylight saving never shifts it. */
function dayNumber(day: string): number {
  const [y, m, d] = day.split('-').map(Number)
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000)
}

function dayFromNumber(n: number): string {
  return new Date(n * 86_400_000).toISOString().slice(0, 10)
}

/** 0 = Monday … 6 = Sunday. */
export function weekdayOf(day: string): number {
  return (dayNumber(day) + 3) % 7 // 1970-01-01 was a Thursday
}

/** The day before `day` (YYYY-MM-DD). */
export function dayBefore(day: string): string {
  return dayFromNumber(dayNumber(day) - 1)
}

/** Checks and tidies a rule from outside (the renderer, the database); null when it is not one. */
export function normalizeRepeat(raw: unknown): PlannerRepeat | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o.freq !== 'daily' && o.freq !== 'weekly' && o.freq !== 'monthly') return null
  const n = Number(o.interval)
  const interval = Number.isFinite(n) ? Math.min(99, Math.max(1, Math.round(n))) : 1
  const weekdays = Array.isArray(o.weekdays)
    ? [...new Set(o.weekdays.filter((x): x is number => Number.isInteger(x) && x >= 0 && x <= 6))].sort((a, b) => a - b)
    : []
  const until = typeof o.until === 'string' && REPEAT_DAY_RE.test(o.until) ? o.until : null
  return { freq: o.freq, interval, weekdays: o.freq === 'weekly' ? weekdays : [], until }
}

/** Whether a series that starts on `startDay` with rule `r` has an occurrence on `day`. */
export function repeatMatches(r: PlannerRepeat, startDay: string, day: string): boolean {
  if (day < startDay) return false
  if (r.until && day > r.until) return false
  const interval = Math.max(1, r.interval)
  const a = dayNumber(startDay)
  const b = dayNumber(day)
  if (r.freq === 'daily') return (b - a) % interval === 0
  if (r.freq === 'weekly') {
    const days = r.weekdays.length > 0 ? r.weekdays : [weekdayOf(startDay)]
    if (!days.includes(weekdayOf(day))) return false
    // Whole weeks between the Mondays of both days.
    const weeks = Math.round((b - weekdayOf(day) - (a - weekdayOf(startDay))) / 7)
    return weeks % interval === 0
  }
  const [sy, sm, sd] = startDay.split('-').map(Number)
  const [y, m, d] = day.split('-').map(Number)
  if (d !== sd) return false
  return ((y - sy) * 12 + (m - sm)) % interval === 0
}

/** Days of `[from, to]` (inclusive) on which the series has an occurrence. */
export function occurrencesBetween(r: PlannerRepeat, startDay: string, from: string, to: string): string[] {
  const out: string[] = []
  const b = dayNumber(to)
  for (let n = Math.max(dayNumber(from), dayNumber(startDay)); n <= b && out.length < 1000; n++) {
    const day = dayFromNumber(n)
    if (repeatMatches(r, startDay, day)) out.push(day)
  }
  return out
}

const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

function ordinal(n: number): string {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${tail}`
}

/** "Every weekday", "Every 2 weeks on Mon, Thu", "Every month on the 13th, until 2027-03-01". */
export function describeRepeat(r: PlannerRepeat, startDay: string): string {
  const every = (one: string, many: string) => (r.interval === 1 ? `Every ${one}` : `Every ${r.interval} ${many}`)
  let s: string
  if (r.freq === 'daily') s = every('day', 'days')
  else if (r.freq === 'weekly') {
    const days = r.weekdays.length > 0 ? r.weekdays : [weekdayOf(startDay)]
    if (r.interval === 1 && days.join() === '0,1,2,3,4') s = 'Every weekday'
    else if (r.interval === 1 && days.length === 7) s = 'Every day'
    else s = `${every('week', 'weeks')} on ${days.map((d) => WEEKDAY_SHORT[d]).join(', ')}`
  } else s = `${every('month', 'months')} on the ${ordinal(Number(startDay.slice(8, 10)))}`
  return r.until ? `${s}, until ${r.until}` : s
}

// ---- Sync: ids and signatures every device (and the server) must compute the same way ----

/** Namespace of the planner's name-based ids. Never change it: ids would stop matching. */
const PLANNER_ID_NAMESPACE = '6f1d9a52-3c47-4b8e-9a0d-5e2b7c81f4a3'

function sha1(bytes: Uint8Array): Uint8Array {
  const length = (((bytes.length + 8) >> 6) + 1) << 6
  const data = new Uint8Array(length)
  data.set(bytes)
  data[bytes.length] = 0x80
  const view = new DataView(data.buffer)
  view.setUint32(length - 8, Math.floor(bytes.length / 0x20000000))
  view.setUint32(length - 4, (bytes.length << 3) >>> 0)
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
  const w = new Uint32Array(80)
  const rol = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0
  for (let block = 0; block < length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4)
    for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    let [a, b, c, d, e] = h
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 || i >= 60 ? b ^ c ^ d : (b & c) | (b & d) | (c & d)
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6
      const t = (rol(a, 5) + (f >>> 0) + e + k + w[i]) >>> 0
      e = d
      d = c
      c = rol(b, 30)
      b = a
      a = t
    }
    ;[a, b, c, d, e].forEach((x, i) => (h[i] = (h[i] + x) >>> 0))
  }
  const out = new Uint8Array(20)
  h.forEach((x, i) => new DataView(out.buffer).setUint32(i * 4, x))
  return out
}

/** RFC 9562 name-based UUID (version 5). */
export function uuidV5(namespace: string, name: string): string {
  const ns = namespace.replace(/-/g, '')
  const head = Uint8Array.from({ length: 16 }, (_, i) => parseInt(ns.slice(i * 2, i * 2 + 2), 16))
  const tail = new TextEncoder().encode(name)
  const input = new Uint8Array(16 + tail.length)
  input.set(head)
  input.set(tail, 16)
  const b = sha1(input).slice(0, 16)
  b[6] = (b[6] & 0x0f) | 0x50
  b[8] = (b[8] & 0x3f) | 0x80
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The id of the occurrence a series puts on `seriesDay`: the same on every device. */
export function occurrenceId(seriesId: string, seriesDay: string): string {
  return uuidV5(PLANNER_ID_NAMESPACE, `${seriesId.toLowerCase()}:${seriesDay}`)
}

/** The id of the task made from a suggestion: accepting it twice makes one task. */
export function suggestionTaskId(suggestionId: string): string {
  return uuidV5(PLANNER_ID_NAMESPACE, `sugg:${suggestionId.toLowerCase()}`)
}

/** What a verdict was given for. A verdict whose `verdictFor` differs is out of date and not shown. */
export function verdictSig(t: Pick<PlannerTask, 'day' | 'startMin' | 'durationMin' | 'title'>): string {
  let h = 0x811c9dc5
  for (const byte of new TextEncoder().encode(JSON.stringify([t.day, t.startMin, t.durationMin, t.title]))) {
    h = Math.imul(h ^ byte, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}
