/* Event-driven backup trigger.

   After a successful PUT /api/data, notify the private backup repository so its sync
   workflow runs within seconds instead of waiting for the next scheduled poll.

   Opt-in by configuration: without GITHUB_DISPATCH_TOKEN (a Worker secret) this is a
   silent no-op, so the generic deploy and every existing instance behave exactly as
   before. GITHUB_DISPATCH_REPO ("owner/repo") is a plain var naming the target.

   Best-effort by design: a failed dispatch must never fail or delay the sync that
   triggered it, and the backup repo keeps a low-frequency schedule as a safety net.
   The token is only ever sent to api.github.com and never logged. */

const DEBOUNCE_MS = 60_000
let lastDispatchAt = 0

export async function dispatchBackupSync(env, fetchImpl = fetch, now = Date.now()) {
  const token = env?.GITHUB_DISPATCH_TOKEN
  const repo = env?.GITHUB_DISPATCH_REPO
  if (!token || !repo) return { skipped: 'not configured' }
  // Workers are stateless across isolates, so this only collapses bursts that land on
  // the same isolate. The backup workflow already skips no-change commits, so an
  // occasional extra dispatch costs one short run, never bad data.
  if (now - lastDispatchAt < DEBOUNCE_MS) return { skipped: 'debounced' }
  lastDispatchAt = now
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'opengym-worker'
      },
      body: JSON.stringify({ event_type: 'opengym-sync' })
    })
    if (!res.ok) {
      console.error('backup dispatch failed', res.status)
      return { ok: false, status: res.status }
    }
    return { ok: true }
  } catch (e) {
    console.error('backup dispatch failed', e.message)
    return { ok: false }
  }
}

// Test hook: module state would otherwise leak between cases.
export function resetDispatchDebounce() {
  lastDispatchAt = 0
}
