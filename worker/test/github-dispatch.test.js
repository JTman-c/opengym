import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatchBackupSync, dispatchStatus, resetDispatchDebounce } from '../src/github-dispatch.js'

const env = { GITHUB_DISPATCH_TOKEN: 'test-token', GITHUB_DISPATCH_REPO: 'owner/backup' }
const noSleep = async () => {}

test('no-ops silently when not configured', async () => {
  resetDispatchDebounce()
  let called = false
  const fetchImpl = async () => { called = true }
  assert.deepEqual(await dispatchBackupSync({}, fetchImpl, 1000, noSleep), { at: 1000, skipped: 'not configured' })
  assert.deepEqual(
    await dispatchBackupSync({ GITHUB_DISPATCH_TOKEN: 'x' }, fetchImpl, 1000, noSleep),
    { at: 1000, skipped: 'not configured' }
  )
  assert.equal(called, false)
})

test('posts repository_dispatch to the configured repo', async () => {
  resetDispatchDebounce()
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return { ok: true, status: 204 }
  }
  assert.deepEqual(await dispatchBackupSync(env, fetchImpl, 1_000_000, noSleep), { at: 1_000_000, ok: true, status: 204 })
  assert.equal(seen.url, 'https://api.github.com/repos/owner/backup/dispatches')
  assert.equal(seen.init.headers.Authorization, 'Bearer test-token')
  assert.deepEqual(JSON.parse(seen.init.body), { event_type: 'opengym-sync' })
})

test('trailing edge: last save of a burst still dispatches after the window', async () => {
  resetDispatchDebounce()
  let calls = 0
  const fetchImpl = async () => { calls++; return { ok: true, status: 204 } }
  const t0 = Date.now()
  await dispatchBackupSync(env, fetchImpl, t0, noSleep)
  // Save 5s later, inside the 20s window: waits out the window, then dispatches.
  const result = await dispatchBackupSync(env, fetchImpl, t0 + 5_000, noSleep)
  assert.equal(result.ok, true)
  assert.equal(calls, 2)
})

test('retries once on 5xx and network errors, never on 4xx', async () => {
  resetDispatchDebounce()
  let calls = 0
  const flaky = async () => { calls++; return calls === 1 ? { ok: false, status: 502 } : { ok: true, status: 204 } }
  assert.equal((await dispatchBackupSync(env, flaky, 2_000_000, noSleep)).ok, true)
  assert.equal(calls, 2)

  resetDispatchDebounce()
  calls = 0
  const unauthorized = async () => { calls++; return { ok: false, status: 401 } }
  assert.deepEqual(await dispatchBackupSync(env, unauthorized, 3_000_000, noSleep), { at: 3_000_000, ok: false, status: 401 })
  assert.equal(calls, 1)
  // Failure clears the debounce so the next save retries immediately.
  const ok = async () => ({ ok: true, status: 204 })
  assert.equal((await dispatchBackupSync(env, ok, 3_001_000, noSleep)).ok, true)
})

test('failure never throws', async () => {
  resetDispatchDebounce()
  const boom = async () => { throw new Error('network') }
  assert.deepEqual(await dispatchBackupSync(env, boom, 4_000_000, noSleep), { at: 4_000_000, ok: false })
})

test('dispatchStatus exposes no token, repo or error text', async () => {
  resetDispatchDebounce()
  const status = dispatchStatus(env)
  assert.equal(status.configured, true)
  assert.equal('hasToken' in status, false)
  assert.equal('hasRepo' in status, false)
  assert.equal(dispatchStatus({}).configured, false)
})
