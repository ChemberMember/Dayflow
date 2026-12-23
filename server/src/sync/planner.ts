// Planner records: one merge by field groups for tasks, series and suggestions; captures follow their
// status; board cards belong to the PC that made them. Personal data: everything here is per user.
import { nextSeq } from '../db'
import { PLANNER_FIELD_GROUPS, type SyncChange, type SyncEntity } from '../shared'
import { checkUserField, parseData, Reject, UUID_RE, type ApplyCtx } from './apply-common'
import { maxHlc } from './hlc'
import {
  BoardCardDataZ,
  PlannerCaptureDataZ,
  PlannerSeriesDataZ,
  PlannerSuggestionDataZ,
  PlannerTaskDataZ,
} from './schemas'

export type PlannerEntity = 'planner_task' | 'planner_series' | 'planner_suggestion' | 'planner_capture' | 'board_card'
export type GroupedEntity = keyof typeof PLANNER_FIELD_GROUPS

type Data = Record<string, unknown>
export type Row = Record<string, any>

interface Table {
  table: string
  /** data key → column */
  columns: Record<string, string>
  /** what a deleted record keeps none of */
  blank: Record<string, unknown>
}

export const TABLES: Record<PlannerEntity, Table> = {
  planner_task: {
    table: 'planner_tasks',
    columns: {
      title: 'title',
      icon: 'icon',
      color: 'color',
      day: 'day',
      startMin: 'start_min',
      durationMin: 'duration_min',
      rank: 'rank',
      done: 'done',
      fixed: 'fixed',
      category: 'category',
      notes: 'notes',
      source: 'source',
      seriesId: 'series_id',
      seriesDay: 'series_day',
      verdict: 'verdict',
      verdictFor: 'verdict_for',
      createdAt: 'created_ms',
    },
    blank: { title: '', notes: '', category: null },
  },
  planner_series: {
    table: 'planner_series',
    columns: {
      title: 'title',
      icon: 'icon',
      color: 'color',
      startMin: 'start_min',
      durationMin: 'duration_min',
      fixed: 'fixed',
      category: 'category',
      notes: 'notes',
      startDay: 'start_day',
      rule: 'rule',
      skipDays: 'skip_days',
    },
    blank: { title: '', notes: '', category: null },
  },
  planner_suggestion: {
    table: 'planner_suggestions',
    columns: {
      title: 'title',
      icon: 'icon',
      kind: 'kind',
      day: 'day',
      startMin: 'start_min',
      durationMin: 'duration_min',
      fixed: 'fixed',
      needsResearch: 'needs_research',
      optional: 'optional',
      source: 'source',
      createdAt: 'created_ms',
    },
    blank: { title: '' },
  },
  planner_capture: {
    table: 'planner_captures',
    columns: {
      text: 'text',
      createdAt: 'created_ms',
      clientNow: 'client_now',
      tzOffsetMin: 'tz_offset_min',
      localDay: 'local_day',
      status: 'status',
      claimedBy: 'claimed_by',
      claimedAt: 'claimed_ms',
      result: 'result',
    },
    blank: { text: '', result: null },
  },
  board_card: {
    table: 'board_cards',
    columns: {
      title: 'title',
      status: 'status',
      needsMe: 'needs_me',
      waitingKind: 'waiting_kind',
      plannerTaskId: 'planner_task_id',
      updatedAt: 'updated_ms',
    },
    blank: { title: '' },
  },
}

const SCHEMAS = {
  planner_task: PlannerTaskDataZ,
  planner_series: PlannerSeriesDataZ,
  planner_suggestion: PlannerSuggestionDataZ,
}

/** The record's data as clients see it; optional fields that are empty are left out. */
export function rowData(entity: PlannerEntity, r: Row): Data {
  const d: Data = {}
  for (const [key, col] of Object.entries(TABLES[entity].columns)) d[key] = r[col]
  if (entity === 'planner_capture') {
    for (const k of ['claimedBy', 'claimedAt', 'result']) if (d[k] == null) delete d[k]
  }
  return d
}

const MAX_BYTES: Record<PlannerEntity, number> = {
  planner_task: 16 * 1024,
  planner_series: 32 * 1024,
  planner_suggestion: 16 * 1024,
  planner_capture: 32 * 1024,
  board_card: 16 * 1024,
}

/** Checks shared by every planner entity, then the stored row (locked), which must be the caller's. */
async function load(c: ApplyCtx, entity: PlannerEntity, ch: SyncChange): Promise<Row | undefined> {
  if (!UUID_RE.test(ch.id)) throw new Reject('invalid_id')
  checkUserField(c, ch.data)
  if (ch.data && Buffer.byteLength(JSON.stringify(ch.data)) > MAX_BYTES[entity]) throw new Reject('too_large')
  const cur = (await c.tx.query(`SELECT * FROM ${TABLES[entity].table} WHERE id = $1 FOR UPDATE`, [ch.id])).rows[0]
  if (cur && cur.user_id !== c.auth.userId) throw new Reject('not_owner')
  return cur
}

/** Inserts or updates a row, giving it a new server_seq. `values` is keyed by data key. */
async function write(
  c: ApplyCtx,
  entity: PlannerEntity,
  id: string,
  cur: Row | undefined,
  values: Data,
  meta: { hlc: string; fieldHlc: Record<string, string>; deleted: boolean; deviceId: string },
): Promise<void> {
  const t = TABLES[entity]
  const cols: string[] = []
  const vals: unknown[] = []
  const set = (col: string, v: unknown) => {
    cols.push(col)
    vals.push(v)
  }
  for (const [key, v] of Object.entries(values)) {
    const col = t.columns[key]
    if (!col || v === undefined) continue
    set(col, v !== null && typeof v === 'object' ? JSON.stringify(v) : v)
  }
  set('field_hlc', JSON.stringify(meta.fieldHlc))
  set('hlc', meta.hlc)
  set('deleted', meta.deleted)
  set('device_id', meta.deviceId)
  set('server_seq', await nextSeq(c.tx))
  if (cur) {
    const sets = cols.map((col, i) => `${col} = $${i + 2}`).join(', ')
    await c.tx.query(`UPDATE ${t.table} SET ${sets}, updated_at = now() WHERE id = $1`, [id, ...vals])
  } else {
    const all = ['id', 'user_id', ...cols]
    await c.tx.query(`INSERT INTO ${t.table}(${all.join(', ')}) VALUES (${all.map((_, i) => `$${i + 1}`).join(', ')})`, [
      id,
      c.auth.userId,
      ...vals,
    ])
  }
  c.fx.notifyUsers.add(c.auth.userId)
}

async function fromPhone(c: ApplyCtx): Promise<boolean> {
  if (c.phone === undefined) {
    const r = await c.tx.query<{ platform: string }>(`SELECT platform FROM devices WHERE id = $1`, [c.auth.deviceId])
    c.phone = r.rows[0]?.platform === 'web' || r.rows[0]?.platform === 'web-phone'
  }
  return c.phone
}

/** A deleted record keeps its id (and a task its place in a series) but none of its content. */
async function writeTombstone(c: ApplyCtx, entity: PlannerEntity, ch: SyncChange, cur: Row | undefined, keep: Data): Promise<void> {
  const clock = ch.fieldHlc?.deleted ?? ch.hlc
  await write(c, entity, ch.id, cur, { ...keep, ...TABLES[entity].blank }, {
    hlc: maxHlc(cur?.hlc, ch.hlc, clock),
    fieldHlc: { ...cur?.field_hlc, deleted: clock },
    deleted: true,
    deviceId: ch.deviceId,
  })
}

// ---- tasks, series, suggestions: per group of fields, the later clock wins ----

export async function applyGrouped(c: ApplyCtx, entity: GroupedEntity, ch: SyncChange): Promise<void> {
  const groups: Record<string, readonly string[]> = PLANNER_FIELD_GROUPS[entity]
  for (const g of Object.keys(ch.fieldHlc ?? {})) if (g !== 'deleted' && !(g in groups)) throw new Reject('invalid_data')
  const cur = await load(c, entity, ch)

  if (ch.deleted) {
    const data: Data = parseData<Data>(SCHEMAS[entity].partial(), ch.data)
    if (cur?.deleted) return // deletion is final; a repeat has nothing to add
    const keep: Data = {}
    // a deleted occurrence must still hide the one its series would make
    if (entity === 'planner_task' && !cur?.series_id && data.seriesId && data.seriesDay) {
      keep.seriesId = data.seriesId
      keep.seriesDay = data.seriesDay
    }
    await writeTombstone(c, entity, ch, cur, keep)
    return
  }

  const data: Data = parseData<Data>(SCHEMAS[entity], ch.data)
  if (entity === 'planner_task' && (data.seriesId === null) !== (data.seriesDay === null)) throw new Reject('invalid_data')
  if (cur?.deleted) return // deletion beats any edit: accepted, nothing comes back

  // Without fieldHlc every group carries the record's clock; with it, a group not listed has none.
  const clockOf = (g: string) => (ch.fieldHlc ? (ch.fieldHlc[g] ?? '') : ch.hlc)
  if (entity === 'planner_task' && (await fromPhone(c))) {
    if (ch.fieldHlc ? ch.fieldHlc.verdict : data.verdict !== null) throw new Reject('forbidden_field')
  }

  if (!cur) {
    if (entity === 'planner_task' && data.seriesId) {
      const taken = await c.tx.query(
        `SELECT 1 FROM planner_tasks WHERE user_id = $1 AND series_id = $2 AND series_day = $3 AND NOT deleted`,
        [c.auth.userId, data.seriesId, data.seriesDay],
      )
      if (taken.rowCount) throw new Reject('duplicate_occurrence')
    }
    const fieldHlc: Record<string, string> = {}
    for (const g of Object.keys(groups)) if (clockOf(g)) fieldHlc[g] = clockOf(g)
    await write(c, entity, ch.id, undefined, data, {
      hlc: maxHlc(ch.hlc, ...Object.values(fieldHlc)),
      fieldHlc,
      deleted: false,
      deviceId: ch.deviceId,
    })
    return
  }

  const stored = rowData(entity, cur)
  const fieldHlc: Record<string, string> = { ...cur.field_hlc }
  const values: Data = {}
  const applied: string[] = []
  for (const [g, keys] of Object.entries(groups)) {
    const clock = clockOf(g)
    const newer = clock !== '' && clock > (fieldHlc[g] ?? '')
    if (g === 'skips') {
      // skipped days only ever accumulate, whichever clock is later
      const union = [...new Set([...(stored.skipDays as string[]), ...(data.skipDays as string[])])].sort()
      if (union.length > 1000) throw new Reject('too_large')
      if (union.length !== (stored.skipDays as string[]).length) {
        values.skipDays = union
        applied.push(ch.hlc)
      }
      if (newer) {
        fieldHlc[g] = clock
        applied.push(clock)
      }
      continue
    }
    if (!newer) continue
    if (g === 'slot' && entity === 'planner_task' && cur.fixed && (await fromPhone(c))) {
      const moved = keys.some((k) => data[k] !== stored[k])
      const unlocking = data.fixed === false && clockOf('fixed') > (fieldHlc.fixed ?? '')
      if (moved && !unlocking) throw new Reject('fixed_locked')
    }
    for (const k of keys) values[k] = data[k]
    fieldHlc[g] = clock
    applied.push(clock)
  }
  if (applied.length === 0) return // stale or duplicate
  await write(c, entity, ch.id, cur, values, {
    hlc: maxHlc(cur.hlc, ...applied),
    fieldHlc,
    deleted: false,
    deviceId: ch.deviceId,
  })
}

// ---- captures: made by the phone, claimed by one PC, which reports the outcome ----

const FINAL = new Set(['done', 'failed', 'discarded'])

export async function applyCapture(c: ApplyCtx, ch: SyncChange): Promise<void> {
  const cur = await load(c, 'planner_capture', ch)
  if (ch.deleted) {
    if (!cur || cur.deleted) return
    await writeTombstone(c, 'planner_capture', ch, cur, {})
    return
  }
  const data = parseData(PlannerCaptureDataZ, ch.data)
  // captures are created by POST /api/planner/capture only
  if (!cur) throw new Reject('unknown_capture')
  if (cur.deleted || data.status === cur.status || FINAL.has(cur.status)) return
  const mine = cur.status === 'claimed' && cur.claimed_by === c.auth.deviceId
  if (cur.status === 'claimed' && !mine) throw new Reject('not_claimed')
  const allowed = data.status === 'discarded' || (mine && (data.status === 'done' || data.status === 'failed' || data.status === 'new'))
  if (!allowed) throw new Reject('not_claimed')
  const release = data.status === 'new'
  await write(
    c,
    'planner_capture',
    ch.id,
    cur,
    { status: data.status, result: data.result, ...(release ? { claimedBy: null, claimedAt: null } : {}) },
    { hlc: maxHlc(cur.hlc, ch.hlc), fieldHlc: cur.field_hlc, deleted: false, deviceId: ch.deviceId },
  )
}

// ---- board cards: a mirror of one PC's card; last write of that PC wins ----

export async function applyBoardCard(c: ApplyCtx, ch: SyncChange): Promise<void> {
  const cur = await load(c, 'board_card', ch)
  if (cur && cur.device_id !== c.auth.deviceId) throw new Reject('not_owner')
  if (await fromPhone(c)) throw new Reject('forbidden')
  const data = ch.deleted ? undefined : parseData(BoardCardDataZ, ch.data)
  if (data?.id && data.id !== ch.id) throw new Reject('invalid_data')
  if (cur && ch.hlc <= cur.hlc) return
  if (!data) {
    await writeTombstone(c, 'board_card', ch, cur, {})
    return
  }
  await write(c, 'board_card', ch.id, cur, data, { hlc: ch.hlc, fieldHlc: {}, deleted: false, deviceId: ch.deviceId })
}

// ---- pull ----

const change =
  (entity: PlannerEntity) =>
  (r: Row): SyncChange => ({
    entity: entity as SyncEntity,
    id: r.id,
    deviceId: r.device_id,
    hlc: r.hlc,
    deleted: r.deleted,
    data: {
      userId: r.user_id,
      ...rowData(entity, r),
      ...(entity === 'board_card' ? { id: r.id, deviceName: r.device_name ?? '' } : {}),
    },
    ...(entity in PLANNER_FIELD_GROUPS ? { fieldHlc: r.field_hlc } : {}),
  })

export const PLANNER_SOURCES = (Object.keys(TABLES) as PlannerEntity[]).map((entity) => ({
  planner: true,
  sql:
    entity === 'board_card'
      ? `SELECT b.*, d.name AS device_name FROM board_cards b LEFT JOIN devices d ON d.id = b.device_id
          WHERE b.user_id = $1 AND b.server_seq > $2 ORDER BY b.server_seq LIMIT $3`
      : `SELECT * FROM ${TABLES[entity].table} WHERE user_id = $1 AND server_seq > $2 ORDER BY server_seq LIMIT $3`,
  map: change(entity),
}))
