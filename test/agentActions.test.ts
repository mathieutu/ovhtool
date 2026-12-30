import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as agent from '../src/agentActions.ts'
import { loadConfig, saveConfig } from '../src/config.ts'
import { parseTtl } from '../src/commands/dns.ts'
import { ApiError, ValidationError } from '../src/errors.ts'
import type { MailGraph } from '../src/commands/mailGraph.ts'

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
  https.request = ((options: { method: string; path: string; headers: Record<string, unknown> }, onResponse: (response: EventEmitter) => void) => {
    const path = options.path.replace('/1.0', '')
    const body = path === '/auth/time' ? Math.floor(Date.now() / 1000) : responses.get(path)
    if (options.method !== 'GET' || body === undefined) throw new Error(`Unexpected network call: ${options.method} ${path}`)
    const isDown = options.headers['X-Ovh-Application'] === 'down' && path !== '/auth/time'
    const response = Object.assign(new EventEmitter(), { statusCode: isDown ? 500 : 200, headers: {} })
    const end = () =>
      setImmediate(() => {
        onResponse(response)
        response.emit('data', JSON.stringify(isDown ? { message: 'OVH is down' } : body))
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

const noBrowser = async () => assert.fail('--json must not open a browser')

test('mail graph --json prints the graph, narrowed to the domain given', async () => {
  for (const [domain, name] of [['a.fr', 'info'], ['b.fr', 'bob']] as const) {
    responses.set(`/email/domain/${domain}/account`, [name])
    responses.set(`/email/domain/${domain}/account/${name}`, { accountName: name, domain, description: '', size: 5_000_000_000, email: `${name}@${domain}` })
    responses.set(`/email/domain/${domain}/redirection`, [])
  }
  responses.set('/email/domain/a.fr/redirection', ['1'])
  responses.set('/email/domain/a.fr/redirection/1', { id: '1', from: 'info@a.fr', to: 'bob@b.fr' })
  responses.set('/email/domain', ['a.fr', 'b.fr'])

  const { out, written } = capture()
  await agent.mailGraph(out, undefined, {}, noBrowser)
  await agent.mailGraph(out, 'A.fr', {}, noBrowser)
  const [all, scoped] = written as unknown as MailGraph[]
  assert.deepEqual(all!.addresses.map((a) => a.email), ['bob@b.fr', 'info@a.fr'])
  assert.deepEqual(scoped!.domains.map((d) => d.domain), ['a.fr'])
  // The chain is still followed out of the domain.
  assert.deepEqual(scoped!.addresses.map((a) => [a.email, a.finals]), [['info@a.fr', ['bob@b.fr']]])
})

test('mail graph rejects a domain no account manages, and an invalid --port before calling OVH', async () => {
  responses.set('/email/domain', [])
  const code = (expected: string) => (e: unknown) => e instanceof ValidationError && e.code === expected
  await assert.rejects(agent.mailGraph(capture().out, 'nope.fr', {}, noBrowser), code('no_account_found'))
  responses.delete('/email/domain')
  for (const port of ['abc', '-1', '65536', '80.5', '']) {
    await assert.rejects(agent.mailGraph(capture().out, undefined, { port }, noBrowser), code('invalid_option'))
  }
})

test('mail graph blames the account that did not answer rather than an unknown domain', async () => {
  const config = loadConfig()
  saveConfig({ ...config, profiles: { ...config.profiles, broken: { endpoint: 'ovh-eu', appKey: 'down', appSecret: 's', consumerKey: 'c' } } })
  responses.set('/email/domain', [])
  try {
    await assert.rejects(agent.mailGraph(capture().out, 'bar.fr', {}, noBrowser), (e: unknown) => e instanceof ApiError && /"broken" could not be read: OVH is down/.test(e.message))
  } finally {
    saveConfig(config)
    responses.delete('/email/domain')
  }
})
