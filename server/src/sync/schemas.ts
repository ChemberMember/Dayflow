import { z } from 'zod'
import { Day, Uuid } from '../http'
import { normalizeIcon } from '../shared'

export const ShareLevelZ = z.enum(['time', 'cards', 'detailed'])
export const RoleZ = z.enum(['owner', 'admin', 'member', 'viewer'])

export const ENTITIES = ['card', 'card_project', 'observation', 'standup', 'day_goal', 'user_doc', 'project', 'project_member',
  'planner_task', 'planner_series', 'planner_suggestion', 'planner_capture', 'board_card'] as const

export const ChangeZ = z.object({
  entity: z.enum(ENTITIES),
  id: z.string().min(1).max(200),
  deviceId: z.string().min(1).max(100),
  hlc: z.string().min(1).max(200),
  deleted: z.boolean().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  fieldHlc: z.record(z.string(), z.string().max(200)).optional(),
})

export const PushZ = z.object({ changes: z.array(z.unknown()).max(1000) })

const ts = z.number().int().min(0).max(8_640_000_000_000)
const text = (max: number) => z.string().max(max)
const jsonObject = (maxBytes: number) =>
  z
    .record(z.string(), z.unknown())
    .refine((v) => JSON.stringify(v).length <= maxBytes, `object larger than ${maxBytes} bytes`)

export const CardDataZ = z
  .object({
    userId: Uuid.optional(),
    startTs: ts.optional(),
    endTs: ts.optional(),
    day: Day.optional(),
    title: text(2_000).optional(),
    summary: text(20_000).optional(),
    detailedSummary: text(100_000).optional(),
    category: text(200).optional(),
    subcategory: text(200).optional(),
    metadata: jsonObject(512_000).optional(),
    isError: z.boolean().optional(),
  })
  .loose()

export const CardProjectDataZ = z
  .object({
    cardId: Uuid,
    projectId: Uuid,
    share: z.number().min(0).max(1).default(1),
    source: z.enum(['manual', 'rule', 'llm']).default('manual'),
    confidence: z.number().min(0).max(1).default(1),
    confirmed: z.boolean().default(false),
  })
  .loose()

export const ObservationDataZ = z
  .object({ userId: Uuid.optional(), startTs: ts, endTs: ts, text: text(50_000) })
  .loose()

/** standup / day_goal: payload is the whole data object minus userId/day. */
export const DayDocDataZ = z.object({ userId: Uuid.optional(), day: Day.optional() }).loose()
export const UserDocDataZ = z.object({ userId: Uuid.optional(), kind: z.string().min(1).max(64).optional() }).loose()

export const ProjectRulesZ = z
  .object({
    apps: z.array(z.string().max(200)).max(200).optional(),
    domains: z.array(z.string().max(200)).max(200).optional(),
    titleKeywords: z.array(z.string().max(200)).max(200).optional(),
    repos: z.array(z.string().max(300)).max(200).optional(),
  })
  .loose()

export const OdooMappingZ = z.object({
  projectId: z.number().int().positive().optional(),
  taskId: z.number().int().positive().optional(),
  projectName: z.string().max(300).optional(),
  taskName: z.string().max(300).optional(),
})

export const ProjectDataZ = z.object({
  workspaceId: Uuid,
  name: z.string().min(1).max(200),
  color: z.string().max(32).default(''),
  icon: z.string().max(16).optional(),
  description: z.string().max(5_000).default(''),
  rules: ProjectRulesZ.default({}),
  defaultShare: ShareLevelZ.default('time'),
  odoo: OdooMappingZ.nullish(),
  archived: z.boolean().default(false),
})

export const ProjectMemberDataZ = z.object({
  projectId: Uuid,
  userId: Uuid,
  shareLevel: ShareLevelZ.nullable().default(null),
})

// ---- planner: strict, so nothing outside the contract (mail, verdict reasons, board logs) is ever accepted ----

/** A calendar day that exists. */
export const PlanDay = Day.refine((d) => {
  const t = Date.parse(`${d}T00:00:00Z`)
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d
}, 'no such day')

export const PlanColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'expected #rrggbb')
export const PlanIcon = z.string().max(32).transform((v) => normalizeIcon(v))
export const PlanStart = z.number().int().min(0).max(1680)
export const PlanDuration = z.number().int().min(5).max(480)
export const PlanRank = z.number().min(-1e12).max(1e12)
export const PlanTitle = text(200)
export const PlanNotes = text(4_000)
export const PlanCategory = text(200).nullable()

export const PlannerTaskDataZ = z.strictObject({
  userId: Uuid.optional(),
  title: PlanTitle,
  icon: PlanIcon,
  color: PlanColor,
  day: PlanDay.nullable(),
  startMin: PlanStart.nullable(),
  durationMin: PlanDuration,
  rank: PlanRank,
  done: z.boolean(),
  fixed: z.boolean(),
  category: PlanCategory,
  notes: PlanNotes,
  source: z.enum(['manual', 'mail', 'list', 'phone']),
  seriesId: Uuid.nullable(),
  seriesDay: PlanDay.nullable(),
  verdict: z.enum(['done', 'partial', 'missed']).nullable(),
  verdictFor: text(32),
  createdAt: ts,
})

export const PlanRuleZ = z.strictObject({
  freq: z.enum(['daily', 'weekly', 'monthly']),
  interval: z.number().int().min(1).max(99),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7),
  until: PlanDay.nullable(),
})

export const PlannerSeriesDataZ = z.strictObject({
  userId: Uuid.optional(),
  title: PlanTitle,
  icon: PlanIcon,
  color: PlanColor,
  startMin: PlanStart,
  durationMin: PlanDuration,
  fixed: z.boolean(),
  category: PlanCategory,
  notes: PlanNotes,
  startDay: PlanDay,
  rule: PlanRuleZ,
  skipDays: z.array(PlanDay).max(1000),
})

export const PlannerSuggestionDataZ = z.strictObject({
  userId: Uuid.optional(),
  title: PlanTitle,
  icon: PlanIcon,
  kind: z.enum(['task', 'event']),
  day: PlanDay.nullable(),
  startMin: PlanStart.nullable(),
  durationMin: PlanDuration,
  fixed: z.boolean(),
  needsResearch: z.boolean(),
  optional: z.boolean(),
  source: z.enum(['mail', 'list']),
  createdAt: ts,
})

/** A PC only reports the outcome; the rest of the record is the server's and is ignored if sent back. */
export const PlannerCaptureDataZ = z.strictObject({
  userId: Uuid.optional(),
  text: text(2_000).optional(),
  createdAt: ts.optional(),
  clientNow: text(40).optional(),
  tzOffsetMin: z.number().int().optional(),
  localDay: PlanDay.optional(),
  status: z.enum(['new', 'claimed', 'done', 'failed', 'discarded']),
  claimedBy: Uuid.optional(),
  claimedAt: ts.optional(),
  result: z.strictObject({ taskIds: z.array(Uuid).max(100), suggestionIds: z.array(Uuid).max(100), note: text(200) }).optional(),
})

export const BoardCardDataZ = z.strictObject({
  userId: Uuid.optional(),
  id: Uuid.optional(),
  title: PlanTitle,
  status: z.enum(['queue', 'working', 'waiting', 'review', 'done']),
  needsMe: z.boolean(),
  waitingKind: z.enum(['question', 'permission', 'error', 'stopped']).nullable(),
  plannerTaskId: Uuid.nullable(),
  deviceName: text(100).optional(),
  updatedAt: ts,
})
