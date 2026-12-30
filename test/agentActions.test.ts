import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as agent from '../src/agentActions.ts'
import { saveConfig } from '../src/config.ts'
import { parseTtl } from '../src/commands/dns.ts'
import { ValidationError } from '../src/errors.ts'

// What's under test is how raw CLI strings are turned into the values sent to
// OVH. A --dry-run "add" needs no OVH call at all; "update" reads the record
// first, answered from `responses` (path → body). Nothing reaches the network:
// a path that isn't there fails the test.

const responses = new Map<string, unknown>()

const dir = mkdtempSync(path.join(tmpdir(), 'ovhtool-agent-'))
const previousConfig = process.env.OVHTOOL_CONFIG
const previousRequest = https.request

before(() => {
  process.env.OVHTOOL_CONFIG = path.join(dir, 'config.json')
  saveConfig({ profiles: { t: { endpoint: 'ovh-eu', appKey: 'k', appSecret: 's', consumerKey: 'c' } }, domainCache: {}, tableCache: {} })
  https.request = ((options: { method: string; path: string }, onResponse: (response: EventEmitter) => void) => {
    const path = options.path.replace('/1.0', '')
    const body = path === '/auth/time' ? Math.floor(Date.now() / 1000) : responses.get(path)
    if (options.method !== 'GET' || body === undefined) throw new Error(`Unexpected network call: ${options.method} ${path}`)
    const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} })
    const end = () =>
      setImmediate(() => {
        onResponse(response)
        response.emit('data', JSON.stringify(body))
        response.emit('end')
      })
    return Object.assign(new EventEmitter(), { write: () => {}, setTimeout: () => {}, end })
  }) as unknown as typeof https.request
})

after(() => {
  https.request = previousRequest
  if (previousConfig === undefined) delete process.env.OVHTOOL_CONFIG
  else process.env.OVHTOOL_CONFIG = previousConfig
  rmSync(dir, { recursive: true, force: true })
})

type Outcome = { applied: boolean; diff: { changes: { field: string; after: unknown }[] }; warnings?: string[] }

function capture(): { out: agent.Output; written: Outcome[] } {
  const written: Outcome[] = []
  return { written, out: { json: true, write: (data) => written.push(data as Outcome), log: () => {}, warn: () => {} } }
}

const fields = (outcome: Outcome) => Object.fromEntries(outcome.diff.changes.map((c) => [c.field, c.after]))

test('parseTtl turns the CLI string into the integer OVH expects', () => {
  assert.equal(parseTtl('60'), 60)
  assert.equal(parseTtl('0'), 0)
  for (const invalid of ['', '1h', '60.5', '-1']) {
    assert.throws(() => parseTtl(invalid), (e: unknown) => e instanceof ValidationError && e.code === 'invalid_ttl')
  }
})

test('dns add --ttl sends a number, not the raw string', async () => {
  const { out, written } = capture()
  await agent.dnsAdd(out, 'example.com', { account: 't', subdomain: 'x', type: 'A', value: '1.2.3.4', ttl: '60', dryRun: true })
  assert.strictEqual(fields(written[0]!).ttl, 60)
})

test('dns update --ttl sends a number, and an unchanged one is a no-op', async () => {
  responses.set('/domain/zone/example.com/record/1', { id: 1, zone: 'example.com', fieldType: 'A', subDomain: 'x', target: '1.2.3.4', ttl: 0 })
  const { out, written } = capture()
  await agent.dnsUpdate(out, 'example.com', { account: 't', id: '1', ttl: '60', dryRun: true })
  assert.deepEqual(written[0]!.diff.changes, [{ field: 'ttl', before: 0, after: 60 }])
  await agent.dnsUpdate(out, 'example.com', { account: 't', id: '1', ttl: '0', dryRun: true })
  assert.deepEqual(written[1]!.diff.changes, [])
})

test('dns add / update reject an invalid --ttl before calling OVH', async () => {
  const invalid = (e: unknown) => e instanceof ValidationError && e.code === 'invalid_ttl'
  await assert.rejects(agent.dnsAdd(capture().out, 'example.com', { account: 't', subdomain: 'x', type: 'A', value: '1.2.3.4', ttl: '1h', dryRun: true }), invalid)
  await assert.rejects(agent.dnsUpdate(capture().out, 'example.com', { account: 't', id: '1', ttl: '1h', dryRun: true }), invalid)
})

test('hosting domain-add --dry-run previews folder and SSL, and warns about DNS', async () => {
  const { out, written } = capture()
  await agent.hostingDomainAdd(out, 'h', { account: 't', domain: 'forum.example.com', path: 'www', ssl: true, dryRun: true })
  assert.equal(written[0]!.applied, false)
  assert.deepEqual(fields(written[0]!), { domain: 'forum.example.com', path: 'www', ssl: true, cdn: 'none' })
  assert.equal(written[0]!.warnings?.length, 2)
})
