// Day planner (Plan tab): tasks laid out on a visual timeline, plus an Inbox of unscheduled
// tasks ranked by priority. Shared between the main process and the renderer.

/** The email a task or suggestion came from. Foreign data: show as plain text only. */
export interface MailSource {
  from: string
  subject: string
  /** Unix ms. */
  date: number
  /** Message-ID header without angle brackets; '' when the email had none. */
  messageId: string
  /** Start of the email text. */
  snippet: string
}

export interface PlannerTask {
  id: string
  title: string
  /** One emoji shown in the task's pill. */
  icon: string
  /** Pill colour, #rrggbb. */
  color: string
  /** Logical day (YYYY-MM-DD) the task is planned for; null while it sits in the Inbox. */
  day: string | null
  /** Minutes after midnight of `day` (may run past 24:00 up to the 4 AM day boundary); null = no time yet. */
  startMin: number | null
  durationMin: number
  /** Inbox order: lower comes first. */
  rank: number
  done: boolean
  /**
   * Fixed (locked) time: a meeting, call or appointment set by others. It cannot be dragged,
   * resized, auto-planned over or replanned; unlock it first to change its time.
   */
  fixed: boolean
  /** Dayflow category this task should be spent on; recorded cards of it count as "actual". */
  category: string | null
  notes: string
  /**
   * The AI's verdict once the task's time has passed, from what Dayflow recorded then: did the
   * person do it? null = still ahead, or not judged yet. `done` follows it ('done' → true).
   */
  verdict: PlannerVerdict | null
  /** One line from the AI explaining the verdict. */
  verdictReason: string
  /** Where the task came from: typed in, picked out of an email or a list by the AI, or sent from the phone. */
  source: 'manual' | 'mail' | 'list' | 'phone'
  /** For mail tasks: "Sender — Subject"; for list tasks: the text the AI took it from. */
  sourceRef: string
  /** For mail tasks: the email itself; null for tasks made before it was kept. */
  mail: MailSource | null
  /** Repeating task: the series this occurrence belongs to; null for a one-off task. */
  seriesId: string | null
  /** The date the series put this occurrence on (it stays even if the occurrence is moved). */
  seriesDay: string | null
  /** The series' rule, for showing and editing; null for a one-off task. */
  repeat: PlannerRepeat | null
  createdAt: number
  updatedAt: number
}

/**
 * How a task repeats. Occurrences fall on `startDay` of the series and then:
 * - daily:   every `interval` days;
 * - weekly:  on the given `weekdays` (0 = Monday … 6 = Sunday) of every `interval`-th week;
 * - monthly: on the same day of the month, every `interval` months (months without it are skipped).
 */
export interface PlannerRepeat {
  freq: 'daily' | 'weekly' | 'monthly'
  interval: number
  weekdays: number[]
  /** Last day an occurrence may fall on (YYYY-MM-DD), or null = forever. */
  until: string | null
}

/** Which occurrences of a repeating task an edit or delete applies to. */
export type RepeatScope = 'one' | 'future'

/** Something the AI found in the mail that is optional or needs research first; the user decides. */
export interface PlannerSuggestion {
  id: string
  title: string
  icon: string
  /** Why the AI suggests it, in one line. */
  reason: string
  kind: 'task' | 'event'
  day: string | null
  startMin: number | null
  durationMin: number
  fixed: boolean
  needsResearch: boolean
  optional: boolean
  sourceRef: string
  /** Where it came from; a missing value means 'mail'. */
  source?: 'mail' | 'list'
  mail: MailSource | null
  createdAt: number
}

/** What extracting tasks from a pasted to-do list did. */
export interface ListExtractResult {
  added: number
  suggested: number
  /** Repeats of earlier input, and pieces of text that held no task. */
  skipped: number
}

export interface MailConfig {
  enabled: boolean
  host: string
  port: number
  user: string
  folder: string
  /** Minutes between automatic checks. */
  intervalMin: number
  /** On the first check, how many days back to read. */
  lookbackDays: number
}

export interface MailConfigView extends MailConfig {
  hasPassword: boolean
}

export interface MailState {
  running: boolean
  lastRunAt: number | null
  lastError: string | null
  /** Result of the last finished check. */
  lastEmails: number
  lastAdded: number
  lastSuggested: number
}

export const DEFAULT_MAIL_CONFIG: MailConfig = {
  enabled: false,
  host: 'imap.gmail.com',
  port: 993,
  user: '',
  folder: 'INBOX',
  intervalMin: 30,
  lookbackDays: 3,
}

export type PlannerVerdict = 'done' | 'partial' | 'missed'

/** Fields a caller may set; the verdict is the AI's alone. */
export type PlannerTaskInput = Partial<Omit<PlannerTask, 'id' | 'createdAt' | 'updatedAt' | 'verdict' | 'verdictReason' | 'seriesId' | 'seriesDay'>> & {
  id?: string
  /**
   * For a task of a series: 'one' (default) changes only this occurrence; 'future' also makes its
   * fields the series' template from this occurrence on. Setting `repeat` always acts on 'future'.
   */
  scope?: RepeatScope
}

export interface PlannerDay {
  day: string
  /** Tasks of this day that have a time, ordered by start. */
  scheduled: PlannerTask[]
  /** Unscheduled tasks: the Inbox plus tasks of this day that have no time yet, by rank. */
  inbox: PlannerTask[]
  /** Unfinished, movable tasks of earlier days, offered to the Replan button. */
  overdue: number
  /** Open AI suggestions from the mail. */
  suggestions: PlannerSuggestion[]
}

export const PLANNER_COLORS = ['#f3854b', '#e86a8a', '#9b7bea', '#5b8def', '#3fb6a8', '#7cbf5a', '#e0b23a', '#8d8d8d']

/**
 * Task icons: ids of the line icons drawn by the renderer (PlannerIcon). Work first, then life.
 * Older tasks stored an emoji; normalizeIcon (planner-logic) maps those onto these ids.
 */
export const PLANNER_ICONS = [
  'pencil',
  'laptop',
  'code',
  'mail',
  'chat',
  'phone',
  'video',
  'users',
  'calendar',
  'briefcase',
  'chart',
  'bulb',
  'target',
  'book',
  'coffee',
  'food',
  'dumbbell',
  'pulse',
  'leaf',
  'heart',
  'home',
  'cart',
  'car',
  'moon',
] as const

export type PlannerIconId = (typeof PLANNER_ICONS)[number]

/** The emoji the planner used before line icons, and the icon that replaces each. */
export const LEGACY_ICON_EMOJI: Record<string, PlannerIconId> = {
  '✏️': 'pencil',
  '📝': 'pencil',
  '💻': 'laptop',
  '📞': 'phone',
  '📧': 'mail',
  '✉️': 'mail',
  '🤝': 'users',
  '👥': 'users',
  '📚': 'book',
  '📖': 'book',
  '🏃': 'pulse',
  '🍽️': 'food',
  '☕': 'coffee',
  '🧘': 'leaf',
  '🛒': 'cart',
  '🧹': 'home',
  '🏠': 'home',
  '🚗': 'car',
  '💡': 'bulb',
  '🎯': 'target',
  '😴': 'moon',
  '📅': 'calendar',
  '🗓️': 'calendar',
  '🎥': 'video',
  '💼': 'briefcase',
  '📊': 'chart',
  '💬': 'chat',
  '🏋️': 'dumbbell',
  '❤️': 'heart',
}

export const DURATION_PRESETS = [15, 30, 45, 60, 90, 120]

/** Minutes a task may last. */
export const MIN_DURATION = 5
export const MAX_DURATION = 8 * 60
/** Start of the planning window and the latest a task may end (4 AM next day = day boundary). */
export const DAY_END_LIMIT = 28 * 60
