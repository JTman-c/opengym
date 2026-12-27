/* Read-only training export (/api/export/training).

   The endpoint is a separate authentication path from the session cookie routes, so it gets its
   own tests: every refusal branch (wrong method, missing token, wrong token, not configured,
   unknown or disabled account), the field whitelist, and the two properties a backup job depends
   on — `week` keeping whatever shape the app stored, and no secret or account field ever leaving.

   The handler lives in its own module so it can be exercised without workerd: index.js wires it
   in ahead of the generic /api/ handler, which worker/test/smoke.mjs covers end to end.

   No D1 here either: `Store` only needs a `prepare().bind().first()/all()` surface, so the tests
   stand in a tiny stub that answers the two statements the export path issues. */

import test from 'node:test'
import assert from 'node:assert/strict'
import { handleTrainingExport } from '../src/training-export.js'

const UID = 'testuid000001'
const TOKEN = 'export-token-0123456789abcdef0123456789abcdef'
const ENDPOINT = 'https://gym.example.com/api/export/training'

const userRow = (over = {}) => ({
  id: UID,
  name: 'tester',
  created: '2026-01-01T00:00:00.000Z',
  sv: 1,
  admin: 0,
  disabled: 0,
  invited_by: null,
  last_reminder: null,
  reminder_on: 1,
  reminder_time: '07:30',
  reminder_tz: 'Asia/Shanghai',
  lang: 'pt-BR',
  last_sync: '2026-12-01T00:00:00.000Z',
  workouts: 3,
  last_workout: '2026-11-30',
  ...over
})

// 64 KB is the store's chunk size; one chunk is enough for these fixtures, but the split loop keeps
// the stub honest if a fixture grows.
function chunksFor(value) {
  if (!value) return []
  const text = JSON.stringify(value)
  const out = []
  for (let i = 0; i < text.length; i += 64 * 1024) out.push({ body: text.slice(i, i + 64 * 1024) })
  return out
}

function stubDb({ user = userRow(), state = null } = {}) {
  // Audit inserts are recorded the way the real store issues them, so tests can assert on what
  // actually reached the log rather than on the promise the handler hands to waitUntil.
  const auditRows = []
  return {
    auditRows,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (!sql.startsWith('SELECT * FROM users WHERE id = ?')) return null
              return user && args[0] === user.id ? user : null
            },
            async all() {
              if (!sql.startsWith('SELECT body FROM state_chunks')) return { results: [] }
              return { results: args[0] === UID ? chunksFor(state) : [] }
            },
            async run() {
              if (sql.startsWith('INSERT INTO audit')) auditRows.push(args)
              return { success: true }
            }
          }
        }
      }
    }
  }
}

const envFor = (over = {}) => ({
  DB: stubDb(),
  OPENGYM_EXPORT_TOKEN: TOKEN,
  OPENGYM_EXPORT_UID: UID,
  SESSION_SECRET: 'session-secret-for-routing-tests',
  ...over
})

const call = (opts = {}) => {
  const { method = 'GET', headers = {}, env = envFor(), url = ENDPOINT, ctx = recorder() } = opts
  return handleTrainingExport(new Request(url, { method, headers }), env, ctx)
}

// Stands in for the Worker's ExecutionContext: waitUntil collects the promises the handler hands
// off, so a test can await them and see whether anything was written to the audit log.
const recorder = () => {
  const pending = []
  return {
    pending,
    waitUntil(p) {
      pending.push(p)
    }
  }
}

const settle = async ctx => {
  await Promise.allSettled(ctx.pending)
  return ctx.pending
}

const authorized = (extra = {}) => ({ Authorization: `Bearer ${TOKEN}`, ...extra })

const WHITELIST = [
  'activities',
  'barDefaults',
  'barWeights',
  'body',
  'bodyweight',
  'customEx',
  'customMeasurements',
  'dayForm',
  'dayNotes',
  'dayPlan',
  'dbLoad',
  'dumbbells',
  'effort',
  'equipProfiles',
  'exNotes',
  'exUnit',
  'exWeights',
  'exerciseEq',
  'exportedAt',
  'gymNotes',
  'loadKind',
  'measurementEnabled',
  'measurements',
  'muscleTargets',
  'plates',
  'rateGoal',
  'recoverySessions',
  'routines',
  'schemaVersion',
  'stackWeights',
  'targetW',
  'unit',
  'week',
  'workouts'
]

test('refuses anything but GET', async () => {
  const r = await call({ method: 'POST', headers: authorized() })
  assert.equal(r.status, 405)
  assert.equal(r.headers.get('Allow'), 'GET')
  assert.deepEqual(await r.json(), { error: 'method not allowed' })
})

test('rejects a request with no Authorization header', async () => {
  const r = await call()
  assert.equal(r.status, 401)
  assert.deepEqual(await r.json(), { error: 'unauthorized' })
})

test('rejects a wrong token, including a near miss that changes the length', async () => {
  for (const bearer of ['Bearer wrong-token', `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`]) {
    const r = await call({ headers: { Authorization: bearer } })
    assert.equal(r.status, 401, bearer)
  }
  // Same length, different bytes: the timing-safe compare must still refuse, not throw.
  const flipped = TOKEN.slice(0, -1) + (TOKEN.endsWith('a') ? 'b' : 'a')
  const r = await call({ headers: { Authorization: `Bearer ${flipped}` } })
  assert.equal(r.status, 401)
})

test('rejects a non-Bearer scheme and a bare token', async () => {
  for (const bearer of [`Basic ${TOKEN}`, TOKEN]) {
    const r = await call({ headers: { Authorization: bearer } })
    assert.equal(r.status, 401, bearer)
  }
})

test('returns 503 until the token and the single uid are configured', async () => {
  const unconfigured = [
    { OPENGYM_EXPORT_TOKEN: '' },
    { OPENGYM_EXPORT_TOKEN: 'too-short' },
    { OPENGYM_EXPORT_UID: '' },
    { OPENGYM_EXPORT_UID: 'not a uid' },
    { OPENGYM_EXPORT_UID: 'a'.repeat(65) }
  ]
  for (const over of unconfigured) {
    const r = await call({ headers: authorized(), env: envFor(over) })
    assert.equal(r.status, 503, JSON.stringify(over))
    assert.deepEqual(await r.json(), { error: 'training export is not configured' })
  }
})

test('exports exactly the whitelisted fields for the configured account', async () => {
  const state = {
    unit: 'lb',
    workouts: [{ id: 'w1', d: '2026-12-01', entries: [{ id: '0739' }, { id: '5451' }, { id: 'c1' }, { id: 'unknown-ex' }] }],
    routines: [{ id: 'r1', name: 'Push', ex: [{ id: '6406', subs: ['3593'] }] }],
    week: [{ day: 1, routineId: 'r1' }],
    dayPlan: { '2026-12-02': 'r1' },
    bodyweight: [{ d: '2026-12-01', kg: 60 }],
    customEx: [{ id: 'c1', name: 'Cable fly', eq: 'cable' }],
    exWeights: { bench: 60 },
    effort: 'normal',
    equipProfiles: [{ id: 'e1' }],
    measurements: [{ d: '2026-12-01', waist: 70 }],
    targetW: 65,
    barWeights: { squat: 20 },
    dayNotes: { '2026-11-01': { tag: 'sick', text: 'Flu', _ts: 1 } },
    exNotes: { bench: 'Seat height 3' },
    dayForm: { '2026-12-01': { sleep: 4, energy: 3, sore: 2, stress: 2, _ts: 1 } },
    dumbbells: { kg: { weights: [2, 4, 6, 8, 10], _ts: 1 } },
    stackWeights: { legPress: [10, 20, 30] },
    dbLoad: { lateralRaise: 'each' },
    muscleTargets: { lats: [10, 16] },
    gymNotes: { main: 'Seat height 3' },
    loadKind: { preacherCurl: 'perSide' },
    barDefaults: { ez: 10 },
    activities: { a1: { d: '2026-12-01', sport: 'run', min: 30, _ts: 1 } },
    recoverySessions: { r1: { d: '2026-12-01', kind: 'sauna', min: 15, _ts: 1 } },
    plates: { kg: { 20: 2, 10: 1, _ts: 1 } },
    exUnit: { bench: { unit: 'lb', _ts: 1 } },
    customMeasurements: [{ id: 'cm1', name: 'Forearm pump' }],
    measurementEnabled: ['waist', 'chest'],
    rateGoal: { min: 0.1, max: 0.3 },
    body: 'male'
  }
  const r = await call({ headers: authorized(), env: envFor({ DB: stubDb({ state }) }) })

  assert.equal(r.status, 200)
  assert.match(r.headers.get('Content-Type'), /application\/json/)
  assert.equal(r.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(r.headers.get('X-Content-Type-Options'), 'nosniff')

  const body = await r.json()
  assert.deepEqual(Object.keys(body).sort(), WHITELIST)
  assert.equal(body.schemaVersion, 2)
  assert.equal(body.unit, 'lb')
  assert.deepEqual(body.workouts, state.workouts)
  assert.deepEqual(body.routines, state.routines)
  assert.deepEqual(body.week, state.week)
  assert.deepEqual(body.dayPlan, state.dayPlan)
  assert.deepEqual(body.bodyweight, state.bodyweight)
  assert.deepEqual(body.customEx, state.customEx)
  assert.deepEqual(body.exWeights, state.exWeights)
  assert.equal(body.effort, 'normal')
  assert.deepEqual(body.equipProfiles, state.equipProfiles)
  assert.deepEqual(body.measurements, state.measurements)
  assert.equal(body.targetW, 65)
  assert.deepEqual(body.barWeights, state.barWeights)
  assert.deepEqual(body.dayNotes, state.dayNotes)
  assert.deepEqual(body.exNotes, state.exNotes)
  assert.deepEqual(body.dayForm, state.dayForm)
  assert.deepEqual(body.dumbbells, state.dumbbells)
  assert.deepEqual(body.stackWeights, state.stackWeights)
  assert.deepEqual(body.dbLoad, state.dbLoad)
  assert.deepEqual(body.muscleTargets, state.muscleTargets)
  assert.deepEqual(body.gymNotes, state.gymNotes)
  assert.deepEqual(body.loadKind, state.loadKind)
  assert.deepEqual(body.barDefaults, state.barDefaults)
  assert.deepEqual(body.activities, state.activities)
  assert.deepEqual(body.recoverySessions, state.recoverySessions)
  assert.deepEqual(body.plates, state.plates)
  assert.deepEqual(body.exUnit, state.exUnit)
  assert.deepEqual(body.customMeasurements, state.customMeasurements)
  assert.deepEqual(body.measurementEnabled, state.measurementEnabled)
  assert.deepEqual(body.rateGoal, state.rateGoal)
  assert.equal(body.body, 'male')
  // Derived from the catalogue table (0739 sled, 5451/3593 barbell, 6406 ez barbell)
  // plus customEx eq (c1 cable); unknown ids are omitted, never guessed.
  assert.deepEqual(body.exerciseEq, {
    '0739': 'sled machine',
    '3593': 'barbell',
    '5451': 'barbell',
    '6406': 'ez barbell',
    c1: 'cable'
  })
  assert.ok(Number.isFinite(Date.parse(body.exportedAt)))
})

test('never reflects CORS headers, even when an Origin is sent', async () => {
  const r = await call({
    headers: authorized({ Origin: 'https://evil.example' }),
    env: envFor({ DB: stubDb({ state: { workouts: [] } }) })
  })
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null)
  assert.equal(r.headers.get('Vary'), null)
})

test('keeps `week` in whatever shape the app stored', async () => {
  const asArray = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { week: [1, 2] } }) })
  })
  assert.deepEqual((await asArray.json()).week, [1, 2])

  const asObject = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { week: { start: 1, plan: {} } } }) })
  })
  assert.deepEqual((await asObject.json()).week, { start: 1, plan: {} })

  const missing = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: {} }) })
  })
  assert.deepEqual((await missing.json()).week, [])
})

// A field that is present but has the wrong type is a refusal, not an empty container: exporting
// `workouts: []` for a state whose workouts is a string would be indistinguishable from "never
// trained", and a backup could overwrite good history with it.
test('rejects a state whose training fields have the wrong type', async () => {
  const r = await call({
    headers: authorized(),
    env: envFor({
      DB: stubDb({
        state: {
          workouts: 'nope',
          routines: {},
          dayPlan: [],
          bodyweight: null,
          customEx: 7,
          exWeights: [],
          equipProfiles: false
        }
      })
    })
  })

  assert.equal(r.status, 422)
  assert.equal(r.headers.get('Cache-Control'), 'private, no-store')
  const body = await r.json()
  assert.equal(body.error, 'training state failed validation')
  for (const field of [
    'workouts',
    'routines',
    'dayPlan',
    'bodyweight',
    'customEx',
    'exWeights',
    'equipProfiles'
  ]) {
    assert.ok(
      body.problems.some(p => p.startsWith(field)),
      `problems should name ${field}: ${body.problems.join('; ')}`
    )
  }
  // The refusal carries no training fields at all, so nothing can be mistaken for an empty export.
  for (const key of ['workouts', 'routines', 'bodyweight', 'customEx', 'equipProfiles']) {
    assert.equal(Object.hasOwn(body, key), false, key)
  }
})

test('refuses the whole export when one field has the wrong type', async () => {
  const r = await call({
    headers: authorized(),
    env: envFor({
      DB: stubDb({
        state: {
          workouts: [{ id: 'w1', d: '2026-12-01', ex: [{ id: 'bench' }] }],
          routines: { r1: 'Push' }
        }
      })
    })
  })
  assert.equal(r.status, 422)
  const text = await r.text()
  assert.deepEqual(JSON.parse(text).problems, ['routines is object, expected array'])
  // No partial export: the valid workouts do not ride along with the refusal.
  for (const leaked of ['"w1"', 'bench', '2026-12-01']) {
    assert.equal(text.includes(leaked), false, leaked)
  }
})

test('treats a present null as a wrong type, not as an empty container', async () => {
  for (const field of [
    'workouts',
    'routines',
    'bodyweight',
    'customEx',
    'equipProfiles',
    'dayPlan',
    'exWeights',
    'dayNotes',
    'exNotes',
    'dayForm',
    'dumbbells',
    'stackWeights',
    'dbLoad',
    'muscleTargets',
    'gymNotes',
    'loadKind',
    'barDefaults',
    'activities',
    'recoverySessions',
    'plates',
    'exUnit',
    'customMeasurements'
  ]) {
    const r = await call({
      headers: authorized(),
      env: envFor({ DB: stubDb({ state: { [field]: null } }) })
    })
    assert.equal(r.status, 422, field)
    const { problems } = await r.json()
    assert.deepEqual(problems, [
      `${field} is null, expected ${['dayPlan', 'exWeights', 'dayNotes', 'exNotes', 'dayForm', 'dumbbells', 'stackWeights', 'dbLoad', 'muscleTargets', 'gymNotes', 'loadKind', 'barDefaults', 'activities', 'recoverySessions', 'plates', 'exUnit'].includes(field) ? 'object' : 'array'}`
    ])
  }
})

test('names the wrong type without echoing the stored values', async () => {
  const r = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { dayPlan: ['leg-day-secret', 'push-secret'] } }) })
  })
  const text = await r.text()
  assert.equal(r.status, 422)
  assert.match(text, /dayPlan is array, expected object/)
  for (const leaked of ['leg-day-secret', 'push-secret', TOKEN]) {
    assert.equal(text.includes(leaked), false, leaked)
  }
})

test('exports a state that never carried these fields at all', async () => {
  const r = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { unit: 'kg' } }) })
  })
  const body = await r.json()
  assert.equal(r.status, 200)
  assert.deepEqual(Object.keys(body).sort(), WHITELIST)
  // Absent is not the same as wrong: the app's own defaults are what an old state falls back to.
  assert.deepEqual(body.workouts, [])
  assert.deepEqual(body.routines, [])
  assert.deepEqual(body.bodyweight, [])
  assert.deepEqual(body.customEx, [])
  assert.deepEqual(body.equipProfiles, [])
  assert.deepEqual(body.dayPlan, {})
  assert.deepEqual(body.exWeights, {})
  assert.equal(body.effort, null)
  assert.deepEqual(body.measurements, [])
  assert.equal(body.targetW, null)
  assert.deepEqual(body.barWeights, {})
  assert.deepEqual(body.dayNotes, {})
  assert.deepEqual(body.exNotes, {})
  assert.deepEqual(body.dayForm, {})
  assert.deepEqual(body.dumbbells, {})
  assert.deepEqual(body.stackWeights, {})
  assert.deepEqual(body.dbLoad, {})
  assert.deepEqual(body.muscleTargets, {})
  assert.deepEqual(body.gymNotes, {})
  assert.deepEqual(body.loadKind, {})
  assert.deepEqual(body.barDefaults, {})
  assert.deepEqual(body.activities, {})
  assert.deepEqual(body.recoverySessions, {})
  assert.deepEqual(body.plates, {})
  assert.deepEqual(body.exUnit, {})
  assert.deepEqual(body.customMeasurements, [])
  assert.equal(body.measurementEnabled, null)
  assert.equal(body.rateGoal, null)
  assert.equal(body.body, null)
  assert.deepEqual(body.exerciseEq, {})
})

test('keeps genuinely empty arrays and objects as stored', async () => {
  const r = await call({
    headers: authorized(),
    env: envFor({
      DB: stubDb({
        state: {
          unit: 'lb',
          workouts: [],
          routines: [],
          bodyweight: [],
          customEx: [],
          equipProfiles: [],
          dayPlan: {},
          exWeights: {},
          effort: 'rir'
        }
      })
    })
  })
  const body = await r.json()
  assert.equal(r.status, 200)
  assert.deepEqual(body.workouts, [])
  assert.deepEqual(body.dayPlan, {})
  assert.deepEqual(body.exWeights, {})
  assert.equal(body.unit, 'lb')
  assert.equal(body.effort, 'rir')
})

test('writes no audit record when the state shape is refused', async () => {
  const ctx = recorder()
  const r = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { workouts: 'nope' } }) }),
    ctx
  })
  assert.equal(r.status, 422)
  assert.equal(ctx.pending.length, 0)
})

test('still passes an unfamiliar unit through when the shapes are fine', async () => {
  // Unchanged behaviour from the previous round: the unit is not re-labelled here, the backup
  // script is what refuses an unknown one.
  const r = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { unit: 'stone', workouts: [] } }) })
  })
  assert.equal((await r.json()).unit, 'stone')
})

test('exports nothing for an unknown or disabled account', async () => {
  const unknown = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ user: null, state: { workouts: [] } }) })
  })
  assert.equal(unknown.status, 404)
  assert.deepEqual(await unknown.json(), { error: 'profile not found' })

  const disabled = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ user: userRow({ disabled: 1 }), state: { workouts: [] } }) })
  })
  assert.equal(disabled.status, 404)
  assert.deepEqual(await disabled.json(), { error: 'profile not found' })
})

test('keeps account fields, sessions and push state out of the payload', async () => {
  const state = {
    workouts: [],
    routines: [],
    // Shapes a full state blob carries that this endpoint must not copy.
    reminder: { on: true, time: '07:30', tz: 'Asia/Shanghai' },
    lang: 'pt-BR',
    admin: true,
    sessionToken: 'should-not-appear',
    vapid: { publicKey: 'pub', privateKey: 'priv' },
    pushSubs: [{ endpoint: 'https://push.example/1', keys: { p256dh: 'x', auth: 'y' } }],
    inviteCode: 'ABC123'
  }
  const r = await call({ headers: authorized(), env: envFor({ DB: stubDb({ state }) }) })
  const text = await r.text()

  assert.equal(r.status, 200)
  for (const leaked of ['should-not-appear', 'push.example', 'p256dh', 'priv', 'ABC123', 'pt-BR']) {
    assert.equal(text.includes(leaked), false, leaked)
  }
  for (const key of ['reminder', 'sessionToken', 'pushSubs', 'vapid', 'inviteCode', 'admin']) {
    assert.equal(Object.hasOwn(JSON.parse(text), key), false, key)
  }
  assert.equal(text.includes(TOKEN), false)
})

test('does not record the token when a server error happens', async () => {
  const failing = {
    prepare() {
      throw new Error('D1 exploded')
    }
  }
  const r = await call({ headers: authorized(), env: envFor({ DB: failing }) })
  assert.equal(r.status, 500)
  const text = await r.text()
  assert.deepEqual(JSON.parse(text), { error: 'training export failed' })
  assert.equal(text.includes(TOKEN), false)
})

test('ignores query parameters, so the uid cannot be switched from the URL', async () => {
  const env = envFor({ DB: stubDb({ state: { workouts: [{ id: 'w1' }] } }) })
  const r = await call({
    url: `${ENDPOINT}?uid=someoneelse&user=another`,
    headers: authorized(),
    env
  })
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.equal(body.workouts.length, 1)
})

test('answers 409 when there is no stored state at all', async () => {
  // `state: null` means the account exists but no chunk was ever written for it — the case a
  // backup must never interpret as "zero workouts".
  const r = await call({ headers: authorized(), env: envFor({ DB: stubDb({ state: null }) }) })
  assert.equal(r.status, 409)
  assert.deepEqual(await r.json(), { error: 'no state for this profile yet' })
})

test('still exports a genuinely empty state object', async () => {
  const r = await call({ headers: authorized(), env: envFor({ DB: stubDb({ state: {} }) }) })
  const body = await r.json()
  assert.equal(r.status, 200)
  assert.deepEqual(Object.keys(body).sort(), WHITELIST)
  assert.deepEqual(body.workouts, [])
  assert.deepEqual(body.routines, [])
  assert.deepEqual(body.week, [])
})

test('never answers 200 with empty arrays in place of a missing state', async () => {
  const r = await call({ headers: authorized(), env: envFor({ DB: stubDb({ state: null }) }) })
  const text = await r.text()
  for (const key of ['workouts', 'routines', 'bodyweight', 'customEx', 'equipProfiles']) {
    assert.equal(text.includes(key), false, key)
  }
})

test('passes the stored unit through untouched, including unit it does not recognize', async () => {
  for (const unit of ['kg', 'lb', 'lbs', 'LB']) {
    const r = await call({
      headers: authorized(),
      env: envFor({ DB: stubDb({ state: { unit, workouts: [] } }) })
    })
    assert.equal((await r.json()).unit, unit, unit)
  }
  // A state with no unit at all stays null rather than claiming kilograms.
  const missing = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { workouts: [] } }) })
  })
  assert.equal((await missing.json()).unit, null)
})

test('audits a successful export: event, uid and counts only', async () => {
  const ctx = recorder()
  const db = stubDb({
    state: {
      unit: 'kg',
      workouts: [{ id: 'w1', d: '2026-12-01', ex: [{ id: 'bench', sets: [{ w: 60, r: 8 }] }] }],
      routines: [{ id: 'r1', name: 'Push' }]
    }
  })
  const r = await call({ headers: authorized(), env: envFor({ DB: db }), ctx })
  assert.equal(r.status, 200)

  const pending = await settle(ctx)
  assert.equal(pending.length, 1)
  assert.equal(db.auditRows.length, 1)

  const [ts, ev, ok, uid, name, tgt, tname, msg, ip] = db.auditRows[0]
  assert.ok(Number.isFinite(ts))
  assert.equal(ev, 'export')
  assert.equal(ok, 1)
  assert.equal(uid, UID)
  assert.equal(msg, '1 workouts, 1 routines')
  // Nothing else: no display name, no target, no ip, and above all no token.
  assert.equal(name, null)
  assert.equal(tgt, null)
  assert.equal(tname, null)
  assert.equal(ip, null)

  const text = JSON.stringify(db.auditRows)
  assert.equal(text.includes(TOKEN), false)
  for (const leaked of ['bench', 'w1', 'r1', 'Push', '60']) {
    assert.equal(text.includes(leaked), false, leaked)
  }
})

test('a broken audit log does not fail the export', async () => {
  const rejecting = {
    prepare(sql) {
      return stubDb({ state: { workouts: [] } }).prepare(sql)
    },
    audit() {
      return Promise.reject(new Error('audit insert failed'))
    }
  }
  const ctx = recorder()
  const r = await call({
    headers: authorized(),
    env: envFor({ DB: rejecting, AUDIT_LOG: '1' }),
    ctx
  })
  assert.equal(r.status, 200)
  const pending = await settle(ctx)
  assert.equal(pending.length, 1)
  assert.equal((await r.json()).schemaVersion, 2)
})

test('an audit method that throws synchronously also leaves the export intact', async () => {
  const throwing = {
    prepare(sql) {
      return stubDb({ state: { workouts: [] } }).prepare(sql)
    },
    audit() {
      throw new Error('audit exploded')
    }
  }
  const ctx = recorder()
  const r = await call({ headers: authorized(), env: envFor({ DB: throwing }), ctx })
  assert.equal(r.status, 200)
})

test('writes no audit record for an unauthorized request', async () => {
  const ctx = recorder()
  const r = await call({ headers: { Authorization: 'Bearer nope' }, ctx })
  assert.equal(r.status, 401)
  assert.equal(ctx.pending.length, 0)
})

test('writes no audit record when auditing is switched off', async () => {
  const ctx = recorder()
  const r = await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: { workouts: [] } }), AUDIT_LOG: '0' }),
    ctx
  })
  assert.equal(r.status, 200)
  assert.equal(ctx.pending.length, 0)
})

test('writes no audit record for a missing profile or a 409', async () => {
  const missing = recorder()
  await call({ headers: authorized(), env: envFor({ DB: stubDb({ user: null }) }), ctx: missing })
  assert.equal(missing.pending.length, 0)

  const noState = recorder()
  await call({
    headers: authorized(),
    env: envFor({ DB: stubDb({ state: null }) }),
    ctx: noState
  })
  assert.equal(noState.pending.length, 0)
})
