import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatchBackupSync, resetDispatchDebounce } from '../src/github-dispatch.js'

const env = { GITHUB_DISPATCH_TOKEN: 'test-token', GITHUB_DISPATCH_REPO: 'owner/backup' }

test('no-ops silently when not configured', async () => {
  resetDispatchDebounce()
  let called = false
  const fetchImpl = async () => { called = true }
  assert.deepEqual(await dispatchBackupSync({}, fetchImpl), { skipped: 'not configured' })
  assert.deepEqual(
    await dispatchBackupSync({ GITHUB_DISPATCH_TOKEN: 'x' }, fetchImpl),
    { skipped: 'not configured' }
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
  assert.deepEqual(await dispatchBackupSync(env, fetchImpl, 1_000_000), { ok: true })
  assert.equal(seen.url, 'https://api.github.com/repos/owner/backup/dispatches')
  assert.equal(seen.init.headers.Authorization, 'Bearer test-token')
  assert.deepEqual(JSON.parse(seen.init.body), { event_type: 'opengym-sync' })
})

test('debounces bursts within 60s', async () => {
  resetDispatchDebounce()
  let calls = 0
  const fetchImpl = async () => { calls++; return { ok: true, status: 204 } }
  await dispatchBackupSync(env, fetchImpl, 1_000_000)
  assert.deepEqual(
    await dispatchBackupSync(env, fetchImpl, 1_030_000),
    { skipped: 'debounced' }
  )
  await dispatchBackupSync(env, fetchImpl, 1_061_000)
  assert.equal(calls, 2)
})

test('failure never throws', async () => {
  resetDispatchDebounce()
  const bad = async () => ({ ok: false, status: 401 })
  assert.deepEqual(await dispatchBackupSync(env, bad, 2_000_000), { ok: false, status: 401 })
  resetDispatchDebounce()
  const boom = async () => { throw new Error('network') }
  assert.deepEqual(await dispatchBackupSync(env, boom, 3_000_000), { ok: false })
})
