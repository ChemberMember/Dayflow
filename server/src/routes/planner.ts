// The phone's planner API: a thin layer that turns a request into an ordinary sync change (clocks set
// here, so a phone's wrong clock does not matter) and applies it with the same merge as push.
// Cookie session or device token; every query is limited to auth.userId. Nothing here is team data.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { authenticate } from '../auth/auth'
import type { Auth, Ctx } from '../context'
import { nextSeq, type Db } from '../db'
import { badRequest, DayRange, HttpError, IdParam, notFound, parse, Uuid } from '../http'
import {
  clampStart,
  dayBefore,
  Hlc,
  occurrenceId,
  occurrencesBetween,
  PLANNER_COLORS,
  PLANNER_FIELD_GROUPS,
  repeatMatches,
  suggestionTaskId,
  verdictSig,
  type BoardCardPublic,
  type PlannerBoardResponse,
  type PlannerCaptureView,
  type PlannerDayResponse,
  type PlannerRangeResponse,
  type PlannerSuggestionView,
  type PlannerTaskData,
  type PlannerTaskView,
  type SyncChange,
} from '../shared'
import { Reject, type ApplyCtx } from '../sync/apply-common'
import { serverWrite } from '../sync/engine'
import { publishEffects } from '../sync/notify'
import { applyGrouped, rowData, TABLES, type GroupedEntity, type Row } from '../sync/planner'
import {
  PlanCategory,
  PlanColor,
  PlanDay,
  PlanDuration,
  PlanIcon,
  PlanNotes,
  PlanRank,
  PlanStart,
  PlanTitle,
} from '../sync/schemas'

export const CAPTURES_PER_DAY = 30
export const CAPTURES_PER_MINUTE = 10
export const CLAIM_TTL_MS = 10 * 60_000
const DONE_CARD_VISIBLE_MS = 24 * 3600_000

const ChangesZ = z.strictObject({
  title: PlanTitle.optional(),
  icon: PlanIcon.optional(),
  color: PlanColor.optional(),
  day: PlanDay.nullable().optional(),
  startMin: PlanStart.nullable().optional(),
  durationMin: PlanDuration.optional(),
  rank: PlanRank.optional(),
  done: z.boolean().optional(),
  fixed: z.boolean().optional(),
  category: PlanCategory.optional(),
  notes: PlanNotes.optional(),
  // accepted only to answer "forbidden_field": the verdict is the PC's
  verdict: z.unknown().optional(),
  verdictFor: z.unknown().optional(),
})
type Changes = z.infer<typeof ChangesZ>

/** Which occurrence this is, for one that is not stored yet. */
const Occurrence = { seriesId: Uuid.optional(), seriesDay: PlanDay.optional() }
const CreateZ = z.strictObject({ id: Uuid.optional(), changes: ChangesZ })
const PatchZ = z.strictObject({ changes: ChangesZ, ...Occurrence })
const DeleteQueryZ = z.object({ scope: z.enum(['one', 'future']).default('one'), ...Occurrence })
const CaptureZ = z.strictObject({
  text: z.string().trim().min(1).max(2000),
  clientNow: z.iso.datetime({ offset: true }),
  tzOffsetMin: z.number().int().min(-840).max(840),
})

const STATUS: Record<string, number> = {
  not_owner: 403,
  forbidden_field: 403,
  fixed_locked: 409,
  duplicate_occurrence: 409,
}

// ---- reading ----

function taskView(id: string, d: PlannerTaskData, virtual: boolean): PlannerTaskView {
  const { userId: _, ...task } = d
  // a verdict given for another slot or title is out of date; "missed" never contradicts a ticked task
  if (task.verdict && (task.verdictFor !== verdictSig(task) || (task.done && task.verdict === 'missed'))) {
    task.verdict = null
    task.verdictFor = ''
  }
  return { id, ...task, virtual }
}

const storedView = (r: Row) => taskView(r.id, rowData('planner_task', r) as unknown as PlannerTaskData, false)

/** The task a series makes for `day`, as it is before anyone touches it. */
function occurrenceData(s: Row, day: string, rank: number, createdAt: number): PlannerTaskData {
  return {
    userId: s.user_id,
    title: s.title,
    icon: s.icon,
    color: s.color,
    day,
    startMin: s.start_min,
    durationMin: s.duration_min,
    rank,
    done: false,
    fixed: s.fixed,
    category: s.category,
    notes: s.notes,
    source: 'manual',
    seriesId: s.id,
    seriesDay: day,
    verdict: null,
    verdictFor: '',
    createdAt,
  }
}

/** Occurrences in [from, to] that no stored record (moved, changed or deleted) stands for. */
async function virtualOccurrences(db: Db, userId: string, from: string, to: string): Promise<PlannerTaskView[]> {
  const series = (await db.query(`SELECT * FROM planner_series WHERE user_id = $1 AND NOT deleted`, [userId])).rows
  const wanted = series.flatMap((s) =>
    occurrencesBetween(s.rule, s.start_day, from, to)
      .filter((day) => !(s.skip_days as string[]).includes(day))
      .map((day) => ({ s, day, id: occurrenceId(s.id, day) })),
  )
  if (!wanted.length) return []
  const stored = (
    await db.query(
      `SELECT id, series_id, series_day FROM planner_tasks WHERE user_id = $1 AND (id = ANY($2::uuid[]) OR series_day BETWEEN $3 AND $4)`,
      [userId, wanted.map((w) => w.id), from, to],
    )
  ).rows
  const taken = new Set(stored.flatMap((r) => [r.id, `${r.series_id}:${r.series_day}`]))
  return wanted
    .filter((w) => !taken.has(w.id) && !taken.has(`${w.s.id}:${w.day}`))
    .map((w) => taskView(w.id, occurrenceData(w.s, w.day, 0, 0), true))
}

const byRank = (a: PlannerTaskView, b: PlannerTaskView) => a.rank - b.rank || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
const byStart = (a: PlannerTaskView, b: PlannerTaskView) =>
  (a.day ?? '').localeCompare(b.day ?? '') || (a.startMin ?? -1) - (b.startMin ?? -1) || byRank(a, b)

const captureView = (r: Row): PlannerCaptureView => ({
  id: r.id,
  text: r.text,
  createdAt: r.created_ms,
  localDay: r.local_day,
  status: r.status,
  result: r.result,
})

// ---- writing ----

/** Turns "set these fields" into a change: the whole record, with clocks on the groups that differ. */
async function save(c: ApplyCtx, entity: GroupedEntity, id: string, cur: Row | undefined, base: object, patch: object): Promise<void> {
  const before = base as Record<string, unknown>
  const data: Record<string, unknown> = { ...before, ...patch, userId: c.auth.userId }
  const groups: Record<string, readonly string[]> = PLANNER_FIELD_GROUPS[entity]
  const clock = serverClock(c, cur)
  const fieldHlc: Record<string, string> = {}
  for (const [g, keys] of Object.entries(groups)) {
    // a new record, from the phone or from a series, has no verdict to stamp
    if (g === 'verdict') continue
    const changed = keys.some((k) => JSON.stringify(data[k]) !== JSON.stringify(before[k]))
    if (changed) fieldHlc[g] = clock
  }
  // nothing differs: an occurrence that was not stored stays unstored
  if (!Object.keys(fieldHlc).length) return
  await applyGrouped(c, entity, { entity, id, deviceId: c.auth.deviceId, hlc: clock, data, fieldHlc })
}

/** Later than everything already stored on the record, even if a PC's clock runs ahead. */
function serverClock(c: ApplyCtx, cur: Row | undefined): string {
  const hlc = new Hlc(c.auth.deviceId, () => c.now)
  if (cur) for (const h of [cur.hlc, ...Object.values<string>(cur.field_hlc)]) hlc.observe(h)
  return hlc.tick()
}

async function remove(c: ApplyCtx, entity: GroupedEntity, id: string, cur: Row | undefined, data?: Record<string, unknown>): Promise<void> {
  const change: SyncChange = { entity, id, deviceId: c.auth.deviceId, hlc: serverClock(c, cur), deleted: true, data }
  await applyGrouped(c, entity, change)
}

async function findRow(c: ApplyCtx, table: string, id: string): Promise<Row | undefined> {
  const r = (await c.tx.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id])).rows[0]
  if (r && r.user_id !== c.auth.userId) throw new Reject('not_owner')
  return r
}

async function nextRank(c: ApplyCtx): Promise<number> {
  const r = await c.tx.query(`SELECT max(rank) AS m FROM planner_tasks WHERE user_id = $1 AND NOT deleted`, [c.auth.userId])
  return (r.rows[0].m ?? 0) + 1
}

/** A phone edit, with the rules the PC's planner applies at the point of input. */
function edited(base: PlannerTaskData, changes: Changes): PlannerTaskData {
  if (changes.verdict !== undefined || changes.verdictFor !== undefined) throw new Reject('forbidden_field')
  const next = { ...base, ...(changes as Partial<PlannerTaskData>) }
  if (changes.title !== undefined) next.title = changes.title.trim()
  if (!next.title) throw badRequest('a task needs a title')
  if (next.day === null) next.startMin = null
  if (next.startMin !== null) next.startMin = clampStart(next.startMin, next.durationMin)
  const slotTouched = changes.day !== undefined || changes.startMin !== undefined || changes.fixed !== undefined
  if (slotTouched && next.fixed && next.startMin === null) throw badRequest('a fixed task needs a day and a time')
  return next
}

/** The stored task, or the series and day of an occurrence that exists only as a rule. */
async function findTask(c: ApplyCtx, id: string, at: { seriesId?: string; seriesDay?: string }) {
  const cur = await findRow(c, 'planner_tasks', id)
  if (cur) {
    if (cur.deleted) throw notFound('task not found')
    return { cur, data: { ...rowData('planner_task', cur), userId: cur.user_id } as unknown as PlannerTaskData }
  }
  const { seriesId, seriesDay } = at
  if (!seriesId || !seriesDay || occurrenceId(seriesId, seriesDay) !== id.toLowerCase()) throw notFound('task not found')
  const s = await findRow(c, 'planner_series', seriesId)
  if (!s || s.deleted || !repeatMatches(s.rule, s.start_day, seriesDay) || (s.skip_days as string[]).includes(seriesDay))
    throw notFound('task not found')
  return { cur: undefined, data: occurrenceData(s, seriesDay, await nextRank(c), c.now) }
}

async function taskById(c: ApplyCtx, id: string): Promise<PlannerTaskView> {
  return storedView((await findRow(c, 'planner_tasks', id))!)
}

/** Deletes one occurrence (the series will not make it again) or ends the series before it. */
async function deleteTask(c: ApplyCtx, id: string, scope: 'one' | 'future', at: { seriesId?: string; seriesDay?: string }): Promise<void> {
  const stored = await findRow(c, 'planner_tasks', id)
  if (stored?.deleted) return
  const { cur, data } = await findTask(c, id, at)
  const series = data.seriesId ? await findRow(c, 'planner_series', data.seriesId) : undefined
  const day = data.seriesDay
  if (!series || series.deleted || !day) {
    await remove(c, 'planner_task', id, cur)
    return
  }
  const seriesData = { ...rowData('planner_series', series), userId: series.user_id }
  if (scope === 'one') {
    const skipDays = [...new Set([...(series.skip_days as string[]), day])].sort()
    await save(c, 'planner_series', series.id, series, seriesData, { skipDays })
    await remove(c, 'planner_task', id, cur, { seriesId: series.id, seriesDay: day })
    return
  }
  if (day <= series.start_day) await remove(c, 'planner_series', series.id, series)
  else {
    const until = dayBefore(day)
    const rule = { ...series.rule, until: series.rule.until && series.rule.until < until ? series.rule.until : until }
    await save(c, 'planner_series', series.id, series, seriesData, { rule })
  }
  const later = (
    await c.tx.query(`SELECT * FROM planner_tasks WHERE user_id = $1 AND series_id = $2 AND series_day >= $3 AND NOT deleted`, [
      c.auth.userId,
      series.id,
      day,
    ])
  ).rows
  for (const r of later) await remove(c, 'planner_task', r.id, r)
}

export async function plannerRoutes(app: FastifyInstance, ctx: Ctx) {
  /** Runs a write for the caller, turns a refused change into an HTTP error and wakes the devices. */
  async function write<T>(auth: Auth, fn: (c: ApplyCtx) => Promise<T>): Promise<T> {
    try {
      const { result, effects } = await serverWrite(ctx.db, auth, ctx.now(), fn)
      await publishEffects(ctx, effects)
      return result
    } catch (err) {
      if (err instanceof Reject) throw new HttpError(STATUS[err.reason] ?? 400, err.reason)
      throw err
    }
  }

  app.get('/api/planner/day', async (req): Promise<PlannerDayResponse> => {
    const auth = await authenticate(ctx, req)
    const { day } = parse(z.object({ day: PlanDay }), req.query)
    const [tasks, virtual, suggestions, captures] = await Promise.all([
      ctx.db.query(
        `SELECT * FROM planner_tasks WHERE user_id = $1 AND NOT deleted AND (day = $2 OR day IS NULL)`,
        [auth.userId, day],
      ),
      virtualOccurrences(ctx.db, auth.userId, day, day),
      ctx.db.query(`SELECT * FROM planner_suggestions WHERE user_id = $1 AND NOT deleted ORDER BY created_ms DESC`, [auth.userId]),
      ctx.db.query(
        `SELECT * FROM planner_captures WHERE user_id = $1 AND NOT deleted AND (status IN ('new','claimed') OR created_ms > $2)
          ORDER BY created_ms DESC LIMIT 50`,
        [auth.userId, ctx.now() - 7 * 86_400_000],
      ),
    ])
    const all = [...tasks.rows.map(storedView), ...virtual]
    return {
      day,
      scheduled: all.filter((t) => t.day === day && t.startMin !== null).sort(byStart),
      inbox: all.filter((t) => t.startMin === null).sort(byRank),
      suggestions: suggestions.rows.map((r) => ({ id: r.id, ...rowData('planner_suggestion', r) }) as unknown as PlannerSuggestionView),
      captures: captures.rows.map(captureView),
    }
  })

  app.get('/api/planner/range', async (req): Promise<PlannerRangeResponse> => {
    const auth = await authenticate(ctx, req)
    const { from, to } = parse(DayRange(62), req.query)
    parse(z.object({ from: PlanDay, to: PlanDay }), req.query)
    const [tasks, virtual] = await Promise.all([
      ctx.db.query(`SELECT * FROM planner_tasks WHERE user_id = $1 AND NOT deleted AND day BETWEEN $2 AND $3`, [auth.userId, from, to]),
      virtualOccurrences(ctx.db, auth.userId, from, to),
    ])
    return { from, to, tasks: [...tasks.rows.map(storedView), ...virtual].sort(byStart) }
  })

  app.post('/api/planner/tasks', async (req) => {
    const auth = await authenticate(ctx, req)
    const { id = crypto.randomUUID(), changes } = parse(CreateZ, req.body)
    return write(auth, async (c) => {
      // a repeated request (the phone lost the answer) creates nothing twice
      const cur = await findRow(c, 'planner_tasks', id)
      if (cur?.deleted) throw notFound('task not found')
      if (cur) return storedView(cur)
      const empty: PlannerTaskData = {
        userId: auth.userId,
        title: '',
        icon: 'pencil',
        color: PLANNER_COLORS[0],
        day: null,
        startMin: null,
        durationMin: 30,
        rank: await nextRank(c),
        done: false,
        fixed: false,
        category: null,
        notes: '',
        source: 'phone',
        seriesId: null,
        seriesDay: null,
        verdict: null,
        verdictFor: '',
        createdAt: c.now,
      }
      await save(c, 'planner_task', id, undefined, {}, edited(empty, changes))
      return taskById(c, id)
    })
  })

  app.patch('/api/planner/tasks/:id', async (req) => {
    const auth = await authenticate(ctx, req)
    const { id } = parse(IdParam, req.params)
    const body = parse(PatchZ, req.body)
    return write(auth, async (c) => {
      const { cur, data } = await findTask(c, id, body)
      const next = edited(data, body.changes)
      // an occurrence stored for the first time: only what differs from the series gets a clock
      await save(c, 'planner_task', id, cur, data, next)
      const row = await findRow(c, 'planner_tasks', id)
      return row ? storedView(row) : taskView(id, data, true)
    })
  })

  app.delete('/api/planner/tasks/:id', async (req) => {
    const auth = await authenticate(ctx, req)
    const { id } = parse(IdParam, req.params)
    const q = parse(DeleteQueryZ, req.query)
    await write(auth, (c) => deleteTask(c, id, q.scope, q))
    return { ok: true }
  })

  app.post('/api/planner/suggestions/:id/accept', async (req) => {
    const auth = await authenticate(ctx, req)
    const { id } = parse(IdParam, req.params)
    return write(auth, async (c) => {
      const s = await findRow(c, 'planner_suggestions', id)
      if (!s) throw notFound('suggestion not found')
      const taskId = suggestionTaskId(id)
      const existing = await findRow(c, 'planner_tasks', taskId)
      if (existing && !existing.deleted) {
        if (!s.deleted) await remove(c, 'planner_suggestion', id, s)
        return storedView(existing)
      }
      // answered already, or its task was made and then deleted
      if (s.deleted || existing?.deleted) throw notFound('suggestion not found')
      // as PlannerStore.acceptSuggestion on the PC
      const timed = s.day !== null && s.start_min !== null
      const keepDay = timed || (s.source === 'list' && s.day !== null)
      const task: PlannerTaskData = {
        userId: auth.userId,
        title: s.title,
        icon: s.icon,
        color: PLANNER_COLORS[s.kind === 'event' ? 3 : 2],
        day: keepDay ? s.day : null,
        startMin: timed ? clampStart(s.start_min, s.duration_min) : null,
        durationMin: s.duration_min,
        rank: await nextRank(c),
        done: false,
        fixed: timed && s.fixed,
        category: null,
        notes: s.needs_research ? 'Needs research before deciding.' : '',
        source: s.source,
        seriesId: null,
        seriesDay: null,
        verdict: null,
        verdictFor: '',
        createdAt: c.now,
      }
      await save(c, 'planner_task', taskId, undefined, {}, task)
      await remove(c, 'planner_suggestion', id, s)
      return taskById(c, taskId)
    })
  })

  app.post('/api/planner/suggestions/:id/dismiss', async (req) => {
    const auth = await authenticate(ctx, req)
    const { id } = parse(IdParam, req.params)
    await write(auth, async (c) => {
      const s = await findRow(c, 'planner_suggestions', id)
      if (!s) throw notFound('suggestion not found')
      await remove(c, 'planner_suggestion', id, s)
    })
    return { ok: true }
  })

  app.post('/api/planner/capture', async (req) => {
    const auth = await authenticate(ctx, req)
    const body = parse(CaptureZ, req.body)
    return write(auth, async (c) => {
      // deleted ones count too; the advisory lock of the transaction makes the count exact
      const n = (
        await c.tx.query(
          `SELECT count(*) FILTER (WHERE created_ms > $2)::int AS day, count(*) FILTER (WHERE created_ms > $3)::int AS minute
             FROM planner_captures WHERE user_id = $1`,
          [auth.userId, c.now - 86_400_000, c.now - 60_000],
        )
      ).rows[0]
      if (n.day >= CAPTURES_PER_DAY || n.minute >= CAPTURES_PER_MINUTE)
        throw new HttpError(429, 'capture_limit', 'too many captures, try again later')
      const local = Date.parse(body.clientNow) - body.tzOffsetMin * 60_000
      const localDay = new Date(local - 4 * 3600_000).toISOString().slice(0, 10)
      const id = crypto.randomUUID()
      const r = await c.tx.query(
        `INSERT INTO ${TABLES.planner_capture.table}(id, user_id, device_id, text, created_ms, client_now, tz_offset_min, local_day, hlc, server_seq)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [id, auth.userId, auth.deviceId, body.text, c.now, body.clientNow, body.tzOffsetMin, localDay, serverClock(c, undefined), await nextSeq(c.tx)],
      )
      c.fx.notifyUsers.add(auth.userId)
      return captureView(r.rows[0])
    })
  })

  // Only one PC may parse a text: it takes it first. A PC that went silent loses it after 10 minutes.
  app.post('/api/planner/capture/:id/claim', async (req) => {
    const auth = await authenticate(ctx, req, { deviceOnly: true })
    const { id } = parse(IdParam, req.params)
    return write(auth, async (c) => {
      const cur = await findRow(c, 'planner_captures', id)
      if (!cur || cur.deleted) throw notFound('capture not found')
      const platform = (await c.tx.query(`SELECT platform FROM devices WHERE id = $1`, [auth.deviceId])).rows[0]?.platform
      if (platform === 'web' || platform === 'web-phone') throw new HttpError(403, 'forbidden', 'only a computer can claim')
      const r = await c.tx.query(
        `UPDATE planner_captures SET status = 'claimed', claimed_by = $2, claimed_ms = $3, device_id = $2, hlc = $4, server_seq = $5,
                updated_at = now()
          WHERE id = $1 AND (status = 'new' OR (status = 'claimed' AND claimed_ms < $6)) RETURNING *`,
        [id, auth.deviceId, c.now, serverClock(c, cur), await nextSeq(c.tx), c.now - CLAIM_TTL_MS],
      )
      if (!r.rowCount) throw new HttpError(409, 'already_claimed', 'another computer has it')
      c.fx.notifyUsers.add(auth.userId)
      const row = r.rows[0]
      return { id, hlc: row.hlc as string, data: { userId: row.user_id, ...rowData('planner_capture', row) } }
    })
  })

  app.get('/api/planner/board', async (req): Promise<PlannerBoardResponse> => {
    const auth = await authenticate(ctx, req)
    const r = await ctx.db.query(
      `SELECT b.*, d.name AS device_name FROM board_cards b JOIN devices d ON d.id = b.device_id AND d.revoked_at IS NULL
        WHERE b.user_id = $1 AND NOT b.deleted AND (b.status <> 'done' OR b.updated_ms > $2)
        ORDER BY b.updated_ms DESC`,
      [auth.userId, ctx.now() - DONE_CARD_VISIBLE_MS],
    )
    return {
      cards: r.rows.map(
        (row): BoardCardPublic => ({
          id: row.id,
          title: row.title,
          status: row.status,
          needsMe: row.needs_me,
          waitingKind: row.waiting_kind,
          plannerTaskId: row.planner_task_id,
          deviceName: row.device_name,
          updatedAt: row.updated_ms,
        }),
      ),
    }
  })

  // "Delete my planner from the server": rows are removed, not marked. The PCs keep their own data.
  app.delete('/api/planner', async (req) => {
    const auth = await authenticate(ctx, req)
    await write(auth, async (c) => {
      for (const { table } of Object.values(TABLES)) await c.tx.query(`DELETE FROM ${table} WHERE user_id = $1`, [auth.userId])
      c.fx.notifyUsers.add(auth.userId)
    })
    return { ok: true }
  })
}
