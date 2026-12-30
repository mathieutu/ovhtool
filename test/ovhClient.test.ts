import assert from 'node:assert/strict'
import { test } from 'node:test'
import { wrapOvhClient } from '../src/ovhClient.ts'

/** Fails with each of `failures` in turn, the way the `ovh` package does, then answers. */
function failing(...failures: unknown[]) {
  const calls: string[] = []
  const client = wrapOvhClient({
    requestPromised: async (method) => {
      calls.push(method)
      if (failures.length > 0) throw failures.shift()
      return 'answer'
    },
  }, { retryDelays: [0, 0] })
  return { client, calls }
}
const RESET = { error: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), message: undefined }

test('a read cut short is tried again', async () => {
  const { client, calls } = failing(RESET, { error: 503, message: null })
  assert.equal(await client.request('GET', '/me'), 'answer')
  assert.equal(calls.length, 3)
})

test('a read that keeps failing ends with the reason', async () => {
  const { client, calls } = failing(RESET, RESET, RESET)
  await assert.rejects(client.request('GET', '/me'), { message: 'No usable answer from OVH: socket hang up', code: 'ovh_unreachable' })
  assert.equal(calls.length, 3)
})

test('a write is never sent twice', async () => {
  for (const method of ['POST', 'PUT', 'DELETE'] as const) {
    const { client, calls } = failing(RESET)
    await assert.rejects(client.request(method, '/me'), { code: 'ovh_unreachable' })
    assert.equal(calls.length, 1)
  }
})

test('what OVH refuses is not asked again', async () => {
  const { client, calls } = failing({ error: 403, message: 'This call has not been granted' })
  await assert.rejects(client.request('GET', '/me'), { message: 'This call has not been granted', code: 'ovh_http_403' })
  assert.equal(calls.length, 1)
})

test('every kind of failure is told in words', async () => {
  const messageOf = (failure: unknown) => failing(failure).client.request('POST', '/me').then(() => '', (e: Error) => e.message)
  assert.equal(await messageOf({ error: 500, message: undefined }), 'OVH answered with HTTP status 500')
  assert.equal(await messageOf({ error: '[OVH] Unable to parse JSON reponse', message: undefined }), 'No usable answer from OVH: Unable to parse JSON reponse')
  assert.equal(await messageOf({}), 'No usable answer from OVH: unknown error')
  // System error numbers differ between platforms.
  const { errno } = (await import('node:os')).constants
  const number = process.platform === 'win32' ? -4077 : -errno.ECONNRESET
  assert.match(await messageOf({ error: number, message: undefined }), /connection reset by peer \(ECONNRESET\)$/)
})

test('a read OVH never answers is given up, then tried again; a write is waited for', async () => {
  let calls = 0
  const silentAtFirst = { requestPromised: () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve('answer')) }
  assert.equal(await wrapOvhClient(silentAtFirst, { retryDelays: [0], readTimeout: 5 }).request('GET', '/me'), 'answer')
  assert.equal(calls, 2)
  const silent = { requestPromised: () => new Promise(() => {}) }
  await assert.rejects(wrapOvhClient(silent, { retryDelays: [], readTimeout: 5 }).request('GET', '/me'), { message: 'No usable answer from OVH: nothing came within 0.005 s', code: 'ovh_unreachable' })
  const slow = { requestPromised: () => new Promise((resolve) => { setTimeout(resolve, 30, 'done') }) }
  assert.equal(await wrapOvhClient(slow, { readTimeout: 5 }).request('POST', '/me'), 'done')
})
