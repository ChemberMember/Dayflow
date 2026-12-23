import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import {
  normalizeIcon,
  occurrenceId,
  suggestionTaskId,
  uuidV5,
  verdictSig,
  type SyncChange,
} from '../src/shared'
import { api, cardChange, devLogin, mockOdoo, pullAll, pushAs, setup, uuid, type Device, type MockOdoo, type TestEnv } from './helpers'

let t: TestEnv
let a1: Device // owner@example.com, PC 1
let a2: Device // owner@example.com, PC 2
let b: Device // someone else

before(async () => {
  t = await setup()
  a1 = await devLogin(t, 'owner@example.com', 'PC 1')
  a2 = await devLogin(t, 'owner@example.com', 'PC 2')
  b = await devLogin(t, 'other@example.com', 'Laptop')
})
after(() => t.close())

const task = (over: Record<string, unknown> = {}) => ({
  title: 'Call Ivan',
  icon: 'phone',
  color: '#5b8def',
  day: '2026-11-02',
  startMin: 900,
  durationMin: 30,
  rank: 1,
  done: false,
  fixed: false,
  category: null,
  notes: '',
  source: 'manual',
  seriesId: null,
  seriesDay: null,
  verdict: null,
  verdictFor: '',
  createdAt: 1,
  ...over,
})

const series = (over: Record<string, unknown> = {}) => ({
  title: 'Standup',
  icon: 'users',
  color: '#3fb6a8',
  startMin: 600,
  durationMin: 15,
  fixed: false,
  category: null,
  notes: '',
  startDay: '2026-11-02',
  rule: { freq: 'daily', interval: 1, weekdays: [], until: null },
  skipDays: [],
  ...over,
})

const suggestion = (over: Record<string, unknown> = {}) => ({
  title: 'Conference',
  icon: 'calendar',
  kind: 'event',
  day: '2026-11-05',
  startMin: 600,
  durationMin: 60,
  fixed: true,
  needsResearch: true,
  optional: true,
  source: 'mail',
  createdAt: 1,
  ...over,
})

const card = (over: Record<string, unknown> = {}) => ({
  title: 'Fix the report',
  status: 'waiting',
  needsMe: true,
  waitingKind: 'question',
  plannerTaskId: null,
  updatedAt: t.clock.now,
  ...over,
})

async function push(d: Device, entity: string, id: string, data: Record<string, unknown> | undefined, extra: Partial<SyncChange> = {}) {
  const r = await pushAs(t, d, [{ entity: entity as SyncChange['entity'], id, hlc: d.hlc(), data, ...extra }])
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as { accepted: number; rejected: { id: string; reason: string }[] }
}
const ok = async (...args: Parameters<typeof push>) => assert.deepEqual((await push(...args)).rejected, [])
const refused = async (reason: string, ...args: Parameters<typeof push>) =>
  assert.deepEqual((await push(...args)).rejected.map((x) => x.reason), [reason])

const pulled = async (id: string, d: Device = a2) => (await pullAll(t, d)).changes.filter((c) => c.id === id).at(-1) as any
const get = async (url: string, d: Device | null = a1) => (await api(t, d, 'GET', url)).body
const dayView = (day: string, d: Device = a1) => get(`/api/planner/day?day=${day}`, d)
const allOf = (v: any) => [...v.scheduled, ...v.inbox]

describe('shared helpers', () => {
  test('uuid v5 matches RFC 9562 and ids are stable', () => {
    assert.equal(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com'), '2ed6657d-e927-568b-95e1-2665a8aea6a2')
    const s: string = uuid()
    assert.equal(occurrenceId(s, '2026-11-02'), occurrenceId(s.toUpperCase(), '2026-11-02'))
    assert.notEqual(occurrenceId(s, '2026-11-02'), occurrenceId(s, '2026-11-03'))
    assert.notEqual(suggestionTaskId(s), s)
  })

  test('emoji icons map with and without the variation selector', () => {
    assert.equal(normalizeIcon('✏️'), 'pencil')
    assert.equal(normalizeIcon('✏'), 'pencil')
    assert.equal(normalizeIcon('🗓'), 'calendar')
  })
})

describe('push / pull', () => {
  test('/api/me announces planner sync', async () => {
    assert.deepEqual((await get('/api/me')).features, ['planner/1'])
  })

  test('every entity round-trips to the user’s other PC and to nobody else', async () => {
    const ids = { task: uuid(), series: uuid(), suggestion: uuid(), board: uuid() }
    await ok(a1, 'planner_task', ids.task, task())
    await ok(a1, 'planner_series', ids.series, series())
    await ok(a1, 'planner_suggestion', ids.suggestion, suggestion())
    await ok(a1, 'board_card', ids.board, card())

    const got = await pulled(ids.task)
    assert.equal(got.entity, 'planner_task')
    assert.deepEqual(got.data, { userId: a1.userId, ...task() })
    assert.equal(got.fieldHlc.slot, got.hlc)
    assert.deepEqual((await pulled(ids.series)).data.rule, series().rule)
    assert.equal((await pulled(ids.suggestion)).data.kind, 'event')
    const bc = await pulled(ids.board)
    assert.equal(bc.data.deviceName, 'PC 1')
    assert.equal(bc.data.id, ids.board)

    const theirs = (await pullAll(t, b)).changes
    assert.ok(!theirs.some((c) => Object.values<string>(ids).includes(c.id)))
  })

  test('only=planner leaves out everything else; without it all entities come', async () => {
    const cardId = uuid()
    const taskId = uuid()
    await pushAs(t, a1, [cardChange(a1, cardId, {}), { entity: 'planner_task', id: taskId, hlc: a1.hlc(), data: task() }])
    const all = (await pullAll(t, a2)).changes
    assert.ok(all.some((c) => c.id === cardId) && all.some((c) => c.id === taskId))
    const only = (await get('/api/sync/pull?cursor=0&only=planner', a2)).changes as SyncChange[]
    assert.ok(only.some((c) => c.id === taskId))
    assert.ok(only.every((c) => c.entity.startsWith('planner_') || c.entity === 'board_card'))
    // pages over planner entities only are complete
    let cursor = 0
    let n = 0
    for (;;) {
      const page = await get(`/api/sync/pull?cursor=${cursor}&limit=2&only=planner`, a2)
      n += page.changes.length
      cursor = page.cursor
      if (!page.more) break
    }
    assert.equal(n, only.length)
    assert.equal((await api(t, a2, 'GET', '/api/sync/pull?only=cards')).status, 400)
  })

  test('foreign records and user ids are refused', async () => {
    const id = uuid()
    await ok(a1, 'planner_task', id, task())
    await refused('not_owner', b, 'planner_task', id, task({ title: 'mine now' }))
    await refused('not_owner', b, 'planner_task', id, undefined, { deleted: true })
    await refused('user_mismatch', b, 'planner_task', uuid(), task({ userId: a1.userId }))
    assert.equal((await pulled(id)).data.title, 'Call Ivan')
  })

  test('strict schemas and size limits', async () => {
    const bad: [string, Record<string, unknown>][] = [
      ['planner_task', task({ sourceRef: 'Boss — Salary' })],
      ['planner_task', task({ mail: { from: 'x' } })],
      ['planner_task', task({ verdictReason: 'watched a film' })],
      ['planner_task', task({ title: 'x'.repeat(201) })],
      ['planner_task', task({ notes: 'x'.repeat(4001) })],
      ['planner_task', task({ durationMin: 4 })],
      ['planner_task', task({ durationMin: 481 })],
      ['planner_task', task({ startMin: 1681 })],
      ['planner_task', task({ day: '2026-02-30' })],
      ['planner_task', task({ color: 'red' })],
      ['planner_task', task({ seriesId: uuid() })],
      ['planner_suggestion', suggestion({ reason: 'the email says…' })],
      ['planner_suggestion', suggestion({ sourceRef: 'Boss — Salary' })],
      ['board_card', card({ brief: 'secret' })],
      ['board_card', card({ lastText: 'secret' })],
      ['board_card', card({ cwd: 'C:/secret' })],
      ['board_card', card({ waitingKind: 'the password is hunter2' })],
    ]
    for (const [entity, data] of bad) await refused('invalid_data', a1, entity, uuid(), data)
    await refused('too_large', a1, 'planner_task', uuid(), task({ notes: 'x'.repeat(20_000) }))
    await refused('invalid_data', a1, 'planner_task', uuid(), task(), { fieldHlc: { nonsense: a1.hlc() } })
    await refused('invalid_id', a1, 'planner_task', 'not-a-uuid', task())
    // unknown icons fall back instead of failing
    const id = uuid()
    await ok(a1, 'planner_task', id, task({ icon: '🦄' }))
    assert.equal((await pulled(id)).data.icon, 'pencil')
  })
})

describe('merge by field groups', () => {
  test('rename on one PC and move on another both survive; the later clock wins a group', async () => {
    const id = uuid()
    await ok(a1, 'planner_task', id, task())
    const base = (await pulled(id)).fieldHlc
    const rename = a1.hlc(1000)
    const move = a2.hlc(500)
    await ok(a1, 'planner_task', id, task({ title: 'Call Petr' }), { hlc: rename, fieldHlc: { ...base, title: rename } })
    await ok(a2, 'planner_task', id, task({ startMin: 960 }), { hlc: move, fieldHlc: { ...base, slot: move } })
    let got = await pulled(id, a1)
    assert.deepEqual([got.data.title, got.data.startMin], ['Call Petr', 960])

    const stale = a2.hlc(-5000)
    await ok(a2, 'planner_task', id, task({ startMin: 100 }), { hlc: stale, fieldHlc: { slot: stale } })
    got = await pulled(id, a1)
    assert.equal(got.data.startMin, 960)

    // the slot is atomic: day and time come from the same writer
    const later = a1.hlc(2000)
    await ok(a1, 'planner_task', id, task({ day: '2026-11-03', startMin: 480 }), { hlc: later, fieldHlc: { slot: later } })
    got = await pulled(id)
    assert.deepEqual([got.data.day, got.data.startMin, got.data.title], ['2026-11-03', 480, 'Call Petr'])
  })

  test('deletion beats a later edit and keeps no content', async () => {
    const id = uuid()
    await ok(a1, 'planner_task', id, task({ notes: 'private note' }))
    await ok(a1, 'planner_task', id, undefined, { deleted: true })
    await ok(a2, 'planner_task', id, task({ title: 'Back again' }), { hlc: a2.hlc(60_000) })
    const got = await pulled(id)
    assert.equal(got.deleted, true)
    assert.deepEqual([got.data.title, got.data.notes], ['', ''])
    const row = (await t.db.query(`SELECT title, notes FROM planner_tasks WHERE id = $1`, [id])).rows[0]
    assert.deepEqual(row, { title: '', notes: '' })
  })

  test('a deletion that arrives first is remembered', async () => {
    const id = uuid()
    await ok(a1, 'planner_task', id, undefined, { deleted: true })
    await ok(a2, 'planner_task', id, task())
    assert.equal((await pulled(id)).deleted, true)
  })

  test('skip days of both sides are united', async () => {
    const id = uuid()
    await ok(a1, 'planner_series', id, series({ skipDays: ['2026-11-04'] }))
    const old = a2.hlc(-10_000)
    await ok(a2, 'planner_series', id, series({ skipDays: ['2026-11-03'] }), { hlc: old })
    assert.deepEqual((await pulled(id)).data.skipDays, ['2026-11-03', '2026-11-04'])
  })

  test('two ids for one occurrence are refused; one id merges', async () => {
    const s = uuid()
    await ok(a1, 'planner_series', s, series())
    const id = occurrenceId(s, '2026-11-02')
    const occ = task({ title: 'Standup', seriesId: s, seriesDay: '2026-11-02' })
    await ok(a1, 'planner_task', id, occ)
    await ok(a2, 'planner_task', id, { ...occ, done: true }, { hlc: a2.hlc(1000) })
    await refused('duplicate_occurrence', a2, 'planner_task', uuid(), occ)
    const rows = await t.db.query(`SELECT done FROM planner_tasks WHERE series_id = $1`, [s])
    assert.deepEqual(rows.rows, [{ done: true }])
  })

  test('a phone or browser may not write a verdict; a PC may', async () => {
    const web = await devLogin(t, 'owner@example.com', 'Browser')
    await t.db.query(`UPDATE devices SET platform = 'web-phone' WHERE id = $1`, [web.deviceId])
    const id = uuid()
    await ok(a1, 'planner_task', id, task())
    await refused('forbidden_field', web, 'planner_task', id, task({ verdict: 'done', verdictFor: 'x' }))
    await ok(a1, 'planner_task', id, task({ verdict: 'done', verdictFor: verdictSig(task()) }))
    assert.equal((await pulled(id)).data.verdict, 'done')
    await refused('forbidden', web, 'board_card', uuid(), card())
  })

  test('a board card belongs to the PC that made it', async () => {
    const id = uuid()
    await ok(a1, 'board_card', id, card())
    await refused('not_owner', a2, 'board_card', id, card({ title: 'other PC' }))
    await ok(a1, 'board_card', id, card({ status: 'review', needsMe: false, waitingKind: null }))
    assert.equal((await pulled(id)).data.status, 'review')
  })
})

describe('phone API', () => {
  const at = (day: string) => `/api/planner/day?day=${day}`
  const post = (url: string, body?: unknown, d: Device = a1) => api(t, d, 'POST', url, body)

  test('needs authentication and works with a cookie session from the same origin only', async () => {
    assert.equal((await api(t, null, 'GET', at('2026-11-02'))).status, 401)
    const link = (await post('/api/auth/web-link')).body.url as string
    const opened = await t.app.inject({ url: new URL(link).pathname })
    const cookie = String(opened.headers['set-cookie']).split(';')[0]
    assert.equal((await t.app.inject({ url: at('2026-11-02'), headers: { cookie } })).statusCode, 200)
    const made = await t.app.inject({ method: 'POST', url: '/api/planner/tasks', headers: { cookie }, payload: { changes: { title: 'From browser' } } })
    assert.equal(made.statusCode, 200, made.body)
    const foreign = await t.app.inject({
      method: 'DELETE',
      url: '/api/planner',
      headers: { cookie, origin: 'https://evil.example' },
    })
    assert.equal(foreign.statusCode, 403)
  })

  test('create, change, delete: ordinary sync changes with server clocks', async () => {
    const id = uuid()
    const made = await post('/api/planner/tasks', { id, changes: { title: 'Buy flowers', day: '2026-11-09', startMin: 600 } })
    assert.equal(made.status, 200, JSON.stringify(made.body))
    assert.deepEqual([made.body.source, made.body.startMin, made.body.virtual], ['phone', 600, false])
    assert.equal((await post('/api/planner/tasks', { id, changes: { title: 'again' } })).body.title, 'Buy flowers')

    // a PC running 4 minutes ahead renamed it; the phone's later edit still wins
    const ahead = a1.hlc(4 * 60_000)
    await ok(a1, 'planner_task', id, task({ title: 'Buy tulips', day: '2026-11-09', startMin: 600 }), { hlc: ahead, fieldHlc: { title: ahead } })
    const patched = await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { title: 'Buy roses', done: true } })
    assert.deepEqual([patched.body.title, patched.body.done, patched.body.startMin], ['Buy roses', true, 600])
    assert.equal((await pulled(id)).data.title, 'Buy roses')

    assert.equal((await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { verdict: 'done' } })).status, 403)
    assert.equal((await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { sourceRef: 'x' } })).status, 400)
    assert.equal((await api(t, b, 'PATCH', `/api/planner/tasks/${id}`, { changes: { title: 'x' } })).status, 403)
    assert.equal((await api(t, b, 'DELETE', `/api/planner/tasks/${id}`)).status, 403)
    assert.equal((await post('/api/planner/tasks', { id, changes: { title: 'x' } }, b)).status, 403)

    assert.equal((await api(t, a1, 'DELETE', `/api/planner/tasks/${id}`)).status, 200)
    assert.equal((await pulled(id)).deleted, true)
    assert.equal((await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { done: false } })).status, 404)
    assert.ok(!allOf(await dayView('2026-11-09')).some((x: any) => x.id === id))
  })

  test('a fixed task keeps its slot unless unlocked in the same request', async () => {
    const id = uuid()
    await post('/api/planner/tasks', { id, changes: { title: 'Dentist', day: '2026-11-10', startMin: 540, fixed: true } })
    const moved = await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { startMin: 600 } })
    assert.deepEqual([moved.status, moved.body.error], [409, 'fixed_locked'])
    const unlocked = await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { startMin: 600, fixed: false } })
    assert.deepEqual([unlocked.status, unlocked.body.startMin], [200, 600])
  })

  test('the verdict is shown only for the slot it was given for, and never against a tick', async () => {
    const id = uuid()
    const slot = task({ day: '2026-11-11' })
    await ok(a1, 'planner_task', id, { ...slot, verdict: 'missed', verdictFor: verdictSig(slot) })
    const find = async () => allOf(await dayView('2026-11-11')).find((x: any) => x.id === id)
    assert.equal((await find()).verdict, 'missed')
    await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { done: true } })
    assert.equal((await find()).verdict, null)
    await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { done: false, startMin: 960 } })
    assert.equal((await find()).verdict, null)
  })

  test('series are unfolded, and an occurrence is stored only when changed', async () => {
    await api(t, a1, 'DELETE', '/api/planner')
    const s = uuid()
    await ok(a1, 'planner_series', s, series({ startDay: '2026-11-02', skipDays: ['2026-11-04'] }))
    const range = await get('/api/planner/range?from=2026-11-01&to=2026-11-06')
    assert.deepEqual(range.tasks.map((x: any) => [x.day, x.virtual]), [
      ['2026-11-02', true],
      ['2026-11-03', true],
      ['2026-11-05', true],
      ['2026-11-06', true],
    ])
    assert.equal(range.tasks[0].id, occurrenceId(s, '2026-11-02'))

    const id = occurrenceId(s, '2026-11-03')
    const where = { seriesId: s, seriesDay: '2026-11-03' }
    assert.equal((await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { done: true } })).status, 404)
    const same = await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { title: 'Standup' }, ...where })
    assert.deepEqual([same.status, same.body.virtual], [200, true], 'a change of nothing stores nothing')
    const done = await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { done: true }, ...where })
    assert.deepEqual([done.status, done.body.done, done.body.virtual], [200, true, false])
    const got = await pulled(id)
    assert.deepEqual(Object.keys(got.fieldHlc), ['done'], 'only what differs from the series has a clock')

    // moved away: it does not reappear on its old day
    await api(t, a1, 'PATCH', `/api/planner/tasks/${id}`, { changes: { day: '2026-11-07' } })
    assert.deepEqual(allOf(await dayView('2026-11-03')), [])
    assert.equal(allOf(await dayView('2026-11-07')).length, 2)

    // delete one occurrence that was never stored
    const five = occurrenceId(s, '2026-11-05')
    assert.equal((await api(t, a1, 'DELETE', `/api/planner/tasks/${five}?seriesId=${s}&seriesDay=2026-11-05`)).status, 200)
    assert.deepEqual(allOf(await dayView('2026-11-05')), [])
    assert.deepEqual((await pulled(s)).data.skipDays, ['2026-11-04', '2026-11-05'])
    const tomb = await pulled(five)
    assert.deepEqual([tomb.deleted, tomb.data.seriesId, tomb.data.seriesDay], [true, s, '2026-11-05'])

    // this and following: the rule ends, later changed occurrences go
    const nine = occurrenceId(s, '2026-11-09')
    await api(t, a1, 'PATCH', `/api/planner/tasks/${nine}`, { changes: { title: 'Long standup' }, seriesId: s, seriesDay: '2026-11-09' })
    const six = occurrenceId(s, '2026-11-06')
    assert.equal((await api(t, a1, 'DELETE', `/api/planner/tasks/${six}?scope=future&seriesId=${s}&seriesDay=2026-11-06`)).status, 200)
    assert.equal((await pulled(s)).data.rule.until, '2026-11-05')
    assert.equal((await pulled(nine)).deleted, true)
    const rest = (await get('/api/planner/range?from=2026-11-06&to=2026-11-12')).tasks
    assert.deepEqual(rest.map((x: any) => x.id), [id], 'the one moved to the 7th was before the cut')

    // from the first day on: the series goes
    const two = occurrenceId(s, '2026-11-02')
    await api(t, a1, 'DELETE', `/api/planner/tasks/${two}?scope=future&seriesId=${s}&seriesDay=2026-11-02`)
    assert.equal((await pulled(s)).deleted, true)
    assert.equal((await api(t, a1, 'GET', '/api/planner/range?from=2026-11-01&to=2027-01-31')).status, 400)
  })

  test('accepting a suggestion makes one task, however often it is asked', async () => {
    const id = uuid()
    await ok(a1, 'planner_suggestion', id, suggestion())
    assert.equal((await dayView('2026-11-05')).suggestions.filter((x: any) => x.id === id).length, 1)
    assert.equal((await post(`/api/planner/suggestions/${id}/accept`, undefined, b)).status, 403)
    const first = await post(`/api/planner/suggestions/${id}/accept`)
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.deepEqual(
      [first.body.id, first.body.day, first.body.startMin, first.body.fixed, first.body.source, first.body.notes],
      [suggestionTaskId(id), '2026-11-05', 600, true, 'mail', 'Needs research before deciding.'],
    )
    assert.equal((await post(`/api/planner/suggestions/${id}/accept`)).body.id, first.body.id)
    assert.equal((await pulled(id)).deleted, true)

    const no = uuid()
    await ok(a1, 'planner_suggestion', no, suggestion())
    assert.equal((await post(`/api/planner/suggestions/${no}/dismiss`)).status, 200)
    assert.equal((await post(`/api/planner/suggestions/${no}/accept`)).status, 404)
  })

  const capture = (text: string, d: Device = a1) =>
    post('/api/planner/capture', { text, clientNow: '2026-11-02T02:30:00+02:00', tzOffsetMin: -120 }, d)

  test('capture: one PC claims it and reports the result', async () => {
    t.clock.now += 120_000
    const made = await capture('call Ivan on Thursday at 3')
    assert.equal(made.status, 200, JSON.stringify(made.body))
    assert.deepEqual([made.body.status, made.body.localDay], ['new', '2026-11-01'], 'before 4 AM it is still yesterday')
    const id = made.body.id as string
    const claim = (d: Device) => post(`/api/planner/capture/${id}/claim`, undefined, d)

    assert.equal((await claim(b)).status, 403)
    const both = await Promise.all([claim(a1), claim(a2)])
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409])
    const winner = both[0].status === 200 ? a1 : a2
    const loser = winner === a1 ? a2 : a1

    const result = { taskIds: [uuid()], suggestionIds: [], note: 'ok' }
    await refused('not_claimed', loser, 'planner_capture', id, { status: 'done', result })
    await ok(winner, 'planner_capture', id, { status: 'done', result })
    const got = await pulled(id)
    assert.deepEqual([got.data.status, got.data.result, got.data.text], ['done', result, 'call Ivan on Thursday at 3'])
    assert.equal((await claim(loser)).status, 409, 'finished captures are never taken again')
    assert.deepEqual((await dayView('2026-11-02')).captures.find((c: any) => c.id === id).status, 'done')
    await refused('unknown_capture', a1, 'planner_capture', uuid(), { status: 'done' })
  })

  test('a claim expires after 10 minutes', async () => {
    t.clock.now += 120_000
    const id = (await capture('buy flowers')).body.id
    assert.equal((await post(`/api/planner/capture/${id}/claim`, undefined, a1)).status, 200)
    t.clock.now += 9 * 60_000
    assert.equal((await post(`/api/planner/capture/${id}/claim`, undefined, a2)).status, 409)
    t.clock.now += 2 * 60_000
    assert.equal((await post(`/api/planner/capture/${id}/claim`, undefined, a2)).status, 200)
    await refused('not_claimed', a1, 'planner_capture', id, { status: 'failed' })
  })

  test('captures are limited to 10 a minute and 30 a day per user', async () => {
    const u = await devLogin(t, 'chatty@example.com')
    for (let minute = 0; minute < 3; minute++) {
      for (let i = 0; i < 10; i++) assert.equal((await capture('x', u)).status, 200)
      assert.equal((await capture('one too many', u)).status, 429)
      t.clock.now += 61_000
    }
    assert.equal((await capture('31st of the day', u)).status, 429)
    t.clock.now += 86_400_000
    assert.equal((await capture('next day', u)).status, 200)
    assert.equal((await capture('y'.repeat(2001), u)).status, 400)
  })

  test('board shows open cards with the PC’s name; old finished ones are hidden', async () => {
    await api(t, a1, 'DELETE', '/api/planner')
    const open = uuid()
    await ok(a1, 'board_card', open, card())
    await ok(a1, 'board_card', uuid(), card({ status: 'done', needsMe: false, waitingKind: null, updatedAt: t.clock.now - 25 * 3600_000 }))
    const cards = (await get('/api/planner/board')).cards
    assert.deepEqual(cards, [{ id: open, ...card(), deviceName: 'PC 1' }])
    assert.deepEqual((await get('/api/planner/board', b)).cards, [])
  })

  test('DELETE /api/planner removes the caller’s rows and nobody else’s', async () => {
    const theirs = uuid()
    await ok(b, 'planner_task', theirs, task())
    await ok(a1, 'planner_task', uuid(), task())
    assert.equal((await api(t, a1, 'DELETE', '/api/planner')).status, 200)
    for (const table of ['planner_tasks', 'planner_series', 'planner_suggestions', 'planner_captures', 'board_cards']) {
      const n = await t.db.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [a1.userId])
      assert.equal(n.rows[0].n, 0, table)
    }
    assert.equal((await pulled(theirs, b)).data.title, 'Call Ivan')
  })
})

describe('isolation: the planner is never in team views', () => {
  const CANARY = 'CANARY-7f3a91'
  let odoo: MockOdoo
  before(async () => {
    odoo = await mockOdoo()
  })
  after(() => odoo.close())

  test('a member’s planner shows up in no route an owner or admin can call', async () => {
    const join = async (email: string, role: string) => {
      const d = await devLogin(t, email)
      const inv = await api(t, a1, 'POST', `/api/workspaces/${ws}/invites`, { email, role })
      assert.equal((await api(t, d, 'POST', `/api/invites/${inv.body.token}/accept`)).status, 200)
      return d
    }
    const ws = (await get('/api/me')).workspaces[0].id
    const member = await join('member@example.com', 'member')
    const admin = await join('admin@example.com', 'admin')
    const project = (await api(t, a1, 'POST', `/api/workspaces/${ws}/projects`, { name: 'Website', defaultShare: 'detailed' })).body.id

    // ordinary project work, so that the reports below are not empty
    const cardId = uuid()
    await pushAs(t, member, [
      cardChange(member, cardId, { title: 'Shared work' }),
      { entity: 'card_project', id: `${cardId}:${project}`, hlc: member.hlc(), data: { cardId, projectId: project, confirmed: true } },
    ])

    const s = uuid()
    const sg = uuid()
    await ok(member, 'planner_task', uuid(), task({ title: CANARY, notes: CANARY, category: CANARY }))
    await ok(member, 'planner_series', s, series({ title: CANARY, notes: CANARY }))
    await ok(member, 'planner_suggestion', sg, suggestion({ title: CANARY }))
    await ok(member, 'board_card', uuid(), card({ title: CANARY }))
    t.clock.now += 120_000
    const captured = await api(t, member, 'POST', '/api/planner/capture', { text: CANARY, clientNow: '2026-11-02T10:00:00Z', tzOffsetMin: 0 })
    assert.equal(captured.status, 200)
    // the member does see it
    assert.ok(JSON.stringify(await dayView('2026-11-02', member)).includes(CANARY))

    assert.equal(
      (await api(t, a1, 'PUT', `/api/workspaces/${ws}/odoo`, { url: odoo.url, db: 'odoo15', login: 'bot@example.com', apiKey: 'odoo-api-key-123' })).status,
      200,
    )

    const range = 'from=2026-11-01&to=2026-11-07'
    const urls = [
      '/api/me',
      `/api/me/timeline?${range}`,
      '/api/me/timeline-views',
      '/api/workspaces',
      `/api/workspaces/${ws}`,
      `/api/workspaces/${ws}/members`,
      `/api/workspaces/${ws}/invites`,
      `/api/workspaces/${ws}/projects?includeArchived=1`,
      `/api/workspaces/${ws}/report?${range}`,
      `/api/workspaces/${ws}/users?${range}`,
      `/api/workspaces/${ws}/members/${member.userId}/timeline?${range}`,
      `/api/projects/${project}`,
      `/api/projects/${project}/members`,
      `/api/projects/${project}/feed?${range}`,
      `/api/projects/${project}/report?${range}`,
      `/api/projects/${project}/standup?day=2026-11-02`,
      `/api/timesheets/proposals?workspaceId=${ws}&${range}`,
      `/api/timesheets/exports?workspaceId=${ws}&${range}`,
      `/api/workspaces/${ws}/odoo`,
      `/api/workspaces/${ws}/odoo/employee-map`,
      `/api/workspaces/${ws}/odoo/employees`,
      `/api/workspaces/${ws}/odoo/projects`,
      `/api/workspaces/${ws}/odoo/tasks?projectId=5`,
      // the planner routes are only ever the caller's own
      '/api/planner/day?day=2026-11-02',
      '/api/planner/range?from=2026-11-01&to=2026-11-07',
      '/api/planner/board',
      '/api/sync/pull?cursor=0',
      '/api/sync/pull?cursor=0&only=planner',
    ]
    let sawMemberWork = false
    for (const viewer of [a1, admin]) {
      for (const url of urls) {
        const r = await api(t, viewer, 'GET', url)
        const body = JSON.stringify(r.body)
        assert.ok(!body.includes(CANARY), `${viewer.email} ${url}`)
        assert.ok(r.status < 500, `${url}: ${r.status}`)
        if (body.includes('Shared work')) sawMemberWork = true
      }
    }
    assert.ok(sawMemberWork, 'the views above do show the member’s project work')
    assert.ok(!JSON.stringify(odoo.calls).includes(CANARY))
    assert.ok(!JSON.stringify((await t.db.query('SELECT * FROM project_entries')).rows).includes(CANARY))
    assert.equal((await api(t, a1, 'POST', `/api/planner/suggestions/${sg}/accept`)).status, 403)
  })

  test('no team code mentions the planner tables', () => {
    const src = new URL('../src/', import.meta.url)
    const files = [
      'routes/team.ts',
      'routes/workspaces.ts',
      'routes/timesheets.ts',
      'routes/odoo-admin.ts',
      'sync/projection.ts',
      ...readdirSync(new URL('odoo/', src)).map((f) => `odoo/${f}`),
    ]
    for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, src), 'utf8'), /planner_|board_cards/, f)
  })
})
