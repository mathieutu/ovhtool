import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ACCESS_RULES, reusableAppCredentials } from '../src/commands/auth.ts'
import type { Config } from '../src/config.ts'

test('consumerKey access rules cover /hosting/* for every verb', () => {
  const hosting = ACCESS_RULES.filter((r) => r.path === '/hosting/*').map((r) => r.method)
  assert.deepEqual(hosting.sort(), ['DELETE', 'GET', 'POST', 'PUT'])
})

// Renewing an existing profile reuses its OVH application.

const authConfig: Config = {
  profiles: { perso: { endpoint: 'ovh-ca', appKey: 'AK', appSecret: 'AS', consumerKey: 'CK' } },
  domainCache: {},
  tableCache: {},
}

test('reusableAppCredentials reuses the application of an existing profile, with its endpoint', () => {
  assert.deepEqual(reusableAppCredentials(authConfig, 'perso', {}), { endpoint: 'ovh-ca', appKey: 'AK', appSecret: 'AS' })
  assert.deepEqual(reusableAppCredentials(authConfig, ' perso ', { appKey: '', appSecret: undefined }), { endpoint: 'ovh-ca', appKey: 'AK', appSecret: 'AS' })
})

test('reusableAppCredentials needs a new application for an unknown profile or explicit keys', () => {
  assert.equal(reusableAppCredentials(authConfig, 'client-x', {}), undefined)
  assert.equal(reusableAppCredentials(authConfig, 'perso', { appKey: 'NEW' }), undefined)
  assert.equal(reusableAppCredentials(authConfig, '', {}), undefined)
})
