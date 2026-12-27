/* Read-only training export for an unattended consumer (a scheduled backup job).

   Kept out of the route table in index.js on purpose: this path authenticates with its own bearer
   token instead of the session cookie, exports exactly one configured account, and returns a fixed
   field whitelist — no account fields, no sessions, no push state. Every branch below is a refusal
   unless the endpoint has been switched on explicitly.

   A stored field whose type this endpoint does not expect is a refusal (422), never an empty
   container: silently exporting `workouts: []` for a state whose workouts is a string would look
   exactly like "this profile never trained" and could replace a good backup with nothing.

   Imported by index.js, which hands it the request before the generic /api/ handler so the
   request Origin is never reflected back as CORS. */

import crypto from 'node:crypto'
import { config } from './runtime.js'
import { Store } from './store.js'
import { EXERCISE_EQ } from './exercise-eq.js'

function exportJson(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  })
}

function exportTokenMatches(candidate, expected) {
  if (!candidate || !expected) return false
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)
}

// The training fields this endpoint exports as containers, and the shape each one has to have.
// Membership here is what makes a wrong type a refusal instead of a silent empty value.
const ARRAY_FIELDS = ['workouts', 'routines', 'bodyweight', 'customEx', 'equipProfiles', 'measurements', 'bodyMeasurements', 'customMeasurements']
const OBJECT_FIELDS = [
  'dayPlan',
  'exWeights',
  'barWeights',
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
  'exUnit'
]

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

// Two different cases, deliberately not treated the same:
//   - absent (undefined): an older state that never carried the field — falls back to the empty
//     container the app itself defaults to, which is not a lie about the data;
//   - present with another type: the blob is not the shape this endpoint claims to export, so the
//     whole export is refused. `null` counts as present, because the app's own defaults are [] and
//     {}, so a null is already a state nobody wrote.
function stateProblems(state) {
  const problems = []
  for (const key of ARRAY_FIELDS) {
    if (state[key] === undefined) continue
    if (!Array.isArray(state[key])) {
      problems.push(`${key} is ${typeName(state[key])}, expected array`)
    }
  }
  for (const key of OBJECT_FIELDS) {
    const value = state[key]
    if (value === undefined) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      problems.push(`${key} is ${typeName(value)}, expected object`)
    }
  }
  // Nullable in the app's own defaults: measurementEnabled/rateGoal start as null
  // (nothing chosen yet) and body is a plain string ('male'/'female').
  if (state.measurementEnabled !== undefined && state.measurementEnabled !== null && !Array.isArray(state.measurementEnabled)) {
    problems.push(`measurementEnabled is ${typeName(state.measurementEnabled)}, expected array or null`)
  }
  if (state.rateGoal !== undefined && state.rateGoal !== null && (typeof state.rateGoal !== 'object' || Array.isArray(state.rateGoal))) {
    problems.push(`rateGoal is ${typeName(state.rateGoal)}, expected object or null`)
  }
  if (state.body !== undefined && state.body !== null && typeof state.body !== 'string') {
    problems.push(`body is ${typeName(state.body)}, expected string or null`)
  }
  return problems
}

// Equipment (`eq`) for the exercises this state actually uses, keyed by exercise id.
// The app only stores a loadKind entry when the user overrode the default; the default
// itself is derived from `eq` (barbell-class = per side, sled/weighted = single stack,
// band = none, everything else = plain weight), so a consumer needs `eq` to reproduce
// what the app displays. Built-in ids resolve through the generated catalogue table;
// custom exercises carry their own `eq` in customEx and win over the table. Ids with
// no known equipment are omitted rather than guessed.
function exerciseEqFor(state) {
  const customEq = {}
  for (const ex of state.customEx ?? []) {
    if (ex && typeof ex.id === 'string' && typeof ex.eq === 'string' && ex.eq) {
      customEq[ex.id] = ex.eq
    }
  }
  const used = new Set()
  const add = id => {
    if (Array.isArray(id)) {
      for (const item of id) add(item)
    } else if (typeof id === 'string' && id) {
      used.add(id)
    }
  }
  for (const routine of state.routines ?? []) {
    for (const ex of routine?.ex ?? []) {
      add(ex?.id)
      for (const sub of ex?.subs ?? []) add(sub)
    }
  }
  for (const workout of state.workouts ?? []) {
    for (const entry of workout?.entries ?? []) {
      add(entry?.id)
      add(entry?.swapFrom)
    }
  }
  const out = {}
  for (const id of [...used].sort()) {
    const eq = customEq[id] ?? EXERCISE_EQ[id]
    if (eq) out[id] = eq
  }
  return out
}

// Only reached with a valid token and an existing, enabled account, so it cannot be used to fill
// the log. Counts, never contents; no token, no ip, no training data. Never throws: a log that
// cannot be written must not fail the export.
function auditExport(env, ctx, store, uid, payload) {
  if (!ctx || typeof ctx.waitUntil !== 'function') return
  if (!config(env).AUDIT_ON) return
  const rec = {
    ts: Date.now(),
    ev: 'export',
    ok: true,
    uid,
    msg: `${payload.workouts.length} workouts, ${payload.routines.length} routines`
  }
  try {
    ctx.waitUntil(store.audit(rec).catch(e => console.error('audit write failed', e.message)))
  } catch (e) {
    console.error('audit scheduling failed', e.message)
  }
}

export async function handleTrainingExport(request, env, ctx) {
  if (request.method !== 'GET') {
    return exportJson(405, { error: 'method not allowed' }, { Allow: 'GET' })
  }

  const expectedToken = String(env.OPENGYM_EXPORT_TOKEN || '')
  const exportUid = String(env.OPENGYM_EXPORT_UID || '').trim()

  // Enabled only when both the dedicated token and the single target uid are configured.
  if (expectedToken.length < 32 || !/^[A-Za-z0-9_-]{8,64}$/.test(exportUid)) {
    return exportJson(503, { error: 'training export is not configured' })
  }

  const authorization = request.headers.get('Authorization') || ''
  const match = authorization.match(/^Bearer\s+(.+)$/i)
  const suppliedToken = match ? match[1].trim() : ''

  if (!exportTokenMatches(suppliedToken, expectedToken)) {
    return exportJson(401, { error: 'unauthorized' })
  }

  try {
    const store = new Store(env.DB)
    const user = await store.getUser(exportUid)

    // A missing or disabled account exports nothing at all.
    if (!user || user.disabled) {
      return exportJson(404, { error: 'profile not found' })
    }

    // No state at all is not the same as an empty state: a profile that never synced (or a read
    // that came back empty) must not look like "zero workouts", or a backup would overwrite a good
    // snapshot with nothing. 409 says "try again later", not "here is your data".
    const state = await store.readState(exportUid)
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      return exportJson(409, { error: 'no state for this profile yet' })
    }

    // Wrong type = refuse, not "export nothing for this field". 422 is deliberately not 500: the
    // server did its part, the stored data is what does not match, and the body names the fields
    // (types only, never values, and never the token) so the failure is actionable in the job log.
    const problems = stateProblems(state)
    if (problems.length) {
      console.error('training export refused:', problems.join('; '))
      return exportJson(422, { error: 'training state failed validation', problems })
    }

    // Only fields this state never carried at all can still be empty here; everything present has
    // just been checked against its shape above.
    const payload = {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      // Passed through as stored: OpenGym only ever writes 'kg' or 'lb', so an unfamiliar value is
      // a signal the consumer must reject rather than a number to silently re-label.
      unit: state.unit ?? null,
      workouts: state.workouts ?? [],
      routines: state.routines ?? [],
      // `week` can be an array in real app state; preserve its original shape.
      week: state.week ?? [],
      dayPlan: state.dayPlan ?? {},
      bodyweight: state.bodyweight ?? [],
      customEx: state.customEx ?? [],
      exWeights: state.exWeights ?? {},
      effort: state.effort ?? null,
      equipProfiles: state.equipProfiles ?? [],
      // Body measurements may be stored under either key depending on app version.
      measurements: state.measurements ?? state.bodyMeasurements ?? [],
      targetW: state.targetW ?? null,
      barWeights: state.barWeights ?? {},
      // A note on a day you did not train (upstream v1.4.0, S.dayNotes) and per-exercise
      // standing notes (S.exNotes): objects keyed by date / exercise id.
      dayNotes: state.dayNotes ?? {},
      exNotes: state.exNotes ?? {},
      // Daily check-in (sleep/energy/soreness/stress, keyed by date) and equipment
      // settings the app writes: dumbbell rack, machine stack weights, dumbbell load
      // meaning, muscle-group targets, per-gym notes. All objects; absent = {}.
      dayForm: state.dayForm ?? {},
      dumbbells: state.dumbbells ?? {},
      stackWeights: state.stackWeights ?? {},
      dbLoad: state.dbLoad ?? {},
      muscleTargets: state.muscleTargets ?? {},
      gymNotes: state.gymNotes ?? {},
      // How each exercise's load is counted (per side / total / no bar) and the
      // default bar weight per bar type, as set in the app. Objects; absent = {}.
      loadKind: state.loadKind ?? {},
      barDefaults: state.barDefaults ?? {},
      // Non-gym activities and recovery sessions (keyed by id), plate inventory and
      // per-exercise weight unit: objects; absent = {}.
      activities: state.activities ?? {},
      recoverySessions: state.recoverySessions ?? {},
      plates: state.plates ?? {},
      exUnit: state.exUnit ?? {},
      // Custom measurement definitions decode measurements[].other; the enabled list
      // and the weekly weight-rate goal are null until chosen in the app.
      customMeasurements: state.customMeasurements ?? [],
      measurementEnabled: state.measurementEnabled ?? null,
      rateGoal: state.rateGoal ?? null,
      body: state.body ?? null,
      // Derived, not stored: equipment for every exercise used in routines/workouts,
      // so loadKind defaults can be reproduced consumer-side. See exerciseEqFor.
      exerciseEq: exerciseEqFor(state)
    }

    auditExport(env, ctx, store, exportUid, payload)
    return exportJson(200, payload)
  } catch (error) {
    // Neither the token nor any state is logged — only the server-side error message.
    console.error('training export failed:', error?.message || String(error))
    return exportJson(500, { error: 'training export failed' })
  }
}
