import assert from 'node:assert/strict'
import { test } from 'node:test'

import { sleep, TimeoutError, withTimeout } from '../lib/util.js'

test('withTimeout passes a settled result through', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), 1000, 'late'), 'ok')
})

test('withTimeout passes a rejection through', async () => {
  await assert.rejects(withTimeout(Promise.reject(new Error('boom')), 1000, 'late'), /boom/)
})

test('withTimeout rejects a stalled promise with TimeoutError', async () => {
  await assert.rejects(
    withTimeout(sleep(500), 30, 'слишком долго'),
    (error) => error instanceof TimeoutError && /слишком долго/.test(error.message),
  )
})

test('a non-positive bound disables the guard', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), 0, 'late'), 'ok')
})
