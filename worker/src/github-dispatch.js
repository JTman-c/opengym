/* Event-driven backup trigger.

   After a successful PUT /api/data, notify the private backup repository so its sync
   workflow runs within seconds instead of waiting for the next scheduled poll.

   Opt-in by configuration: without GITHUB_DISPATCH_TOKEN (a Worker secret) this is a
   silent no-op, so the generic deploy and every existing instance behave exactly as
   before. GITHUB_DISPATCH_REPO ("owner/repo") is a plain var naming the target.
   The fine-grained token in production expires 2027-12-28; when it does, dispatch
   starts failing with 401 (visible in /api/health) and the schedule fallback covers
   sync until the token is rotated.

   Best-effort by design: a failed dispatch must never fail or delay the sync that
   triggered it, and the backup repo keeps a low-frequency schedule as a safety net.
   The token is only ever sent to api.github.com and never logged. */

// 20s collapses save bursts while keeping the trailing wait (below) inside what
// ctx.waitUntil will reliably keep alive after the response.
const DEBOUNCE_MS = 20_000
const RETRY_DELAY_MS = 2_000
let lastDispatchAt = 0
let lastResult = null
let trailingPending = false

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function postDispatch(env, fetchImpl) {
  return fetchImpl(`https://api.github.com/repos/${env.GITHUB_DISPATCH_REPO}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'opengym-worker'
    },
    body: JSON.stringify({ event_type: 'opengym-sync' })
  })
}

export async function dispatchBackupSync(env, fetchImpl = fetch, now = Date.now(), sleep = defaultSleep) {
  if (!env?.GITHUB_DISPATCH_TOKEN || !env?.GITHUB_DISPATCH_REPO) {
    lastResult = { at: now, skipped: 'not configured' }
    return lastResult
  }
  // Workers are stateless across isolates, so this only collapses bursts that land on
  // the same isolate. The backup workflow already skips no-change commits, so an
  // occasional extra dispatch costs one short run, never bad data.
  const waitMs = DEBOUNCE_MS - (now - lastDispatchAt)
  if (waitMs > 0) {
    // Trailing edge: the last save of a burst must still dispatch, otherwise the
    // backup stays stale until the schedule fallback. One trailing dispatch covers
    // the whole burst; further saves in the window just ride along.
    if (trailingPending) { lastResult = { at: now, skipped: 'debounced' }; return lastResult }
    trailingPending = true
    try {
      await sleep(waitMs)
    } finally {
      trailingPending = false
    }
    return dispatchBackupSync(env, fetchImpl, now + waitMs, sleep)
  }
  lastDispatchAt = now
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await postDispatch(env, fetchImpl)
      if (res.ok) {
        lastResult = { at: now, ok: true, status: res.status }
        return lastResult
      }
      // 4xx (expired/revoked token, wrong repo) will not heal in 2s; only 5xx retries.
      if (res.status < 500 || attempt === 1) {
        console.error('backup dispatch failed', res.status)
        lastDispatchAt = 0 // let the next save retry immediately instead of debouncing
        lastResult = { at: now, ok: false, status: res.status }
        return lastResult
      }
    } catch (e) {
      if (attempt === 1) {
        console.error('backup dispatch failed', e.message)
        lastDispatchAt = 0
        lastResult = { at: now, ok: false }
        return lastResult
      }
    }
    await sleep(RETRY_DELAY_MS)
  }
}

// Test hook: module state would otherwise leak between cases.
export function resetDispatchDebounce() {
  lastDispatchAt = 0
  trailingPending = false
}

// Diagnostics for /api/health: configured flag and last outcome only. No token,
// no repo name, no error text — enough to spot an expired token (401) at a glance.
export function dispatchStatus(env) {
  return {
    configured: !!(env?.GITHUB_DISPATCH_TOKEN && env?.GITHUB_DISPATCH_REPO),
    last: lastResult
  }
}
