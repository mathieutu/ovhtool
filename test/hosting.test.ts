import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { OvhClient, HttpMethod } from '../src/ovhClient.ts'
import { ApiError, ValidationError } from '../src/errors.ts'
import { TaskFailedError, isStillProcessing, waitFor } from '../src/commands/pollUntil.ts'
import { preparePasswdHosting, waitForHostingTask, withHostingAccessHint } from '../src/commands/hostingTask.ts'
import {
  DNS_UPDATE_WARNING,
  SSL_DNS_WARNING,
  applyAttachDomain,
  applyDetachDomain,
  applyUpdateAttachedDomain,
  checkHostingAccess,
  domainBelongsTo,
  domainWarnings,
  formatUsage,
  listHostingNamesForDomain,
  prepareAttachDomain,
  prepareUpdateAttachedDomain,
  type AttachedDomain,
} from '../src/commands/hosting.ts'
import {
  applyCreateCertificate,
  applyRegenerateCertificate,
  fetchSslStatus,
  prepareCreateCertificate,
  prepareRegenerateCertificate,
  sslReportRows,
  type SslCertificate,
  type SslStatus,
} from '../src/commands/hostingSsl.ts'
import { parseSshState } from '../src/commands/hostingFtp.ts'
import { applyCreateDatabase, pickCapability, prepareCreateDatabase, prepareDeleteDatabase, type DatabaseCapability } from '../src/commands/hostingDatabase.ts'

type Call = { method: HttpMethod; path: string; params?: Record<string, unknown> | undefined }

/** A scripted stand-in for the OVH API: `respond` answers every request, `calls` records them. */
function fakeClient(respond: (call: Call) => unknown): OvhClient & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    async request<T>(method: HttpMethod, path: string, params?: Record<string, unknown>): Promise<T> {
      const call = { method, path, params }
      calls.push(call)
      return respond(call) as T
    },
  }
}

const domain: AttachedDomain = { domain: 'www.bar.fr', path: 'www', ssl: false, cdn: 'none', status: 'created' }

test('domainBelongsTo matches the domain itself and its subdomains only', () => {
  assert.equal(domainBelongsTo('bar.fr', 'bar.fr'), true)
  assert.equal(domainBelongsTo('www.bar.fr', 'bar.fr'), true)
  assert.equal(domainBelongsTo('foobar.fr', 'bar.fr'), false)
  assert.equal(domainBelongsTo('bar.fr.evil.com', 'bar.fr'), false)
})

test('formatUsage renders used / size, tolerating a missing half', () => {
  assert.equal(formatUsage({ unit: 'GB', value: 1.234 }, { unit: 'GB', value: 100 }), '1.23 GB / 100 GB')
  assert.equal(formatUsage(undefined, { unit: 'GB', value: 100 }), '? / 100 GB')
  assert.equal(formatUsage(undefined, undefined), '')
})

test('parseSshState accepts OVH states and rejects others', () => {
  assert.equal(parseSshState('sftponly'), 'sftponly')
  assert.throws(() => parseSshState('yes'), (e: unknown) => e instanceof ValidationError && /none, sftponly, active/.test(e.message))
})

test('prepareAttachDomain defaults SSL and CDN to off', () => {
  const diff = prepareAttachDomain({ serviceName: 'h', domain: 'bar.fr', path: 'www' })
  assert.deepEqual(diff.changes.map((c) => [c.field, c.after]), [['domain', 'bar.fr'], ['path', 'www'], ['ssl', false], ['cdn', 'none']])
})

test('prepareUpdateAttachedDomain only diffs the fields that were provided', () => {
  const diff = prepareUpdateAttachedDomain(domain, { serviceName: 'h', domain: domain.domain, ssl: true })
  assert.deepEqual(diff.changes, [{ field: 'ssl', before: false, after: true }])
})

test('prepareUpdateAttachedDomain is a no-op when nothing changes', () => {
  const diff = prepareUpdateAttachedDomain(domain, { serviceName: 'h', domain: domain.domain, path: 'www', cdn: false })
  assert.deepEqual(diff.changes, [])
})

test('preparePasswdHosting never leaks the password value', () => {
  assert.deepEqual(preparePasswdHosting().changes, [{ field: 'password', before: '••••••••', after: '••••••••' }])
})

test('prepareCreateDatabase and prepareDeleteDatabase never include a password', () => {
  const create = prepareCreateDatabase({ serviceName: 'h', user: 'u', password: 'secret', type: 'mysql', capabilitie: 'sqlPerso' })
  assert.equal(JSON.stringify(create).includes('secret'), false)
  const del = prepareDeleteDatabase({ name: 'db1', type: 'mysql', user: 'u' })
  assert.equal(del.action, 'delete')
})

const capabilities: DatabaseCapability[] = [
  { type: 'sqlPerso', engines: ['mysql', 'mariadb'], available: 0 },
  { type: 'extraSqlPerso', engines: ['mysql', 'postgresql'], available: 3 },
  { type: 'privateDatabase', engines: ['redis'], available: 1 },
]

test('pickCapability skips kinds whose quota is used up', () => {
  assert.equal(pickCapability(capabilities, 'mysql').type, 'extraSqlPerso')
  assert.equal(pickCapability(capabilities, 'redis').type, 'privateDatabase')
})

test('pickCapability honors an explicit capability only when usable', () => {
  assert.equal(pickCapability(capabilities, 'mysql', 'privateDatabase').type, 'privateDatabase')
  assert.throws(() => pickCapability(capabilities, 'mysql', 'sqlPerso'), /isn't available/)
})

test('pickCapability names what is available when the type is not', () => {
  assert.throws(() => pickCapability(capabilities, 'mongodb'), (e: unknown) => e instanceof ValidationError && /mysql, postgresql, redis/.test(e.message))
  assert.throws(() => pickCapability([], 'mysql'), /quota is used up/)
})

test('withHostingAccessHint points a 403 at `auth setup`, and leaves other errors alone', async () => {
  await assert.rejects(
    withHostingAccessHint(async () => {
      throw new ApiError('This call has not been granted', 'ovh_http_403')
    }),
    (e: unknown) => e instanceof ApiError && /auth setup/.test(e.message) && e.code === 'ovh_http_403',
  )
  const other = new ApiError('nope', 'ovh_http_404')
  await assert.rejects(withHostingAccessHint(async () => { throw other }), (e: unknown) => e === other)
})

test("an offer's own limits reach the user exactly as OVH words them, whatever the HTTP status", async () => {
  const messages = ['hosting-free-100m: the attached domain must be bar.fr or www.bar.fr', "can't delete domain of start hosting", 'you have reached your Attached Domains limit']
  for (const message of messages) {
    for (const code of ['ovh_http_400', 'ovh_http_403', 'ovh_http_409']) {
      const client = fakeClient(() => { throw new ApiError(message, code) })
      const untouched = (e: unknown) => e instanceof ApiError && e.message === message && e.code === code
      await assert.rejects(applyAttachDomain(client, { serviceName: 'h', domain: 'forum.bar.fr', path: 'www' }), untouched)
      await assert.rejects(applyDetachDomain(client, { serviceName: 'h', domain: 'www.bar.fr' }), untouched)
    }
  }
})

test('waitFor resolves true as soon as the check passes, false when attempts run out', async () => {
  let n = 0
  assert.equal(await waitFor(async () => ++n === 3, { attempts: 5, delayMs: 0 }), true)
  assert.equal(n, 3)
  assert.equal(await waitFor(async () => false, { attempts: 2, delayMs: 0 }), false)
})

test('waitForHostingTask polls until done, and turns a cancelled task into an error', async () => {
  const statuses = ['todo', 'doing', 'done']
  const client = fakeClient(() => ({ id: 7, status: statuses.shift() }))
  assert.equal(await waitForHostingTask(client, 'h', 7, { attempts: 5, delayMs: 0 }), true)
  assert.equal(client.calls.length, 3)
  assert.equal(client.calls[0]!.path, '/hosting/web/h/tasks/7')

  const cancelled = fakeClient(() => ({ id: 8, status: 'cancelled', function: 'attachedDomain/create' }))
  await assert.rejects(waitForHostingTask(cancelled, 'h', 8, { attempts: 2, delayMs: 0 }), (e: unknown) => e instanceof ApiError && e.code === 'ovh_task_cancelled' && /attachedDomain\/create/.test(e.message))
})

test('listHostingNamesForDomain keeps the hostings the domain (or a subdomain) is attached to', async () => {
  const client = fakeClient(({ path }) => {
    if (path === '/hosting/web') return ['h1', 'h2', 'h3']
    if (path === '/hosting/web/h1/attachedDomain') return ['bar.fr']
    if (path === '/hosting/web/h2/attachedDomain') return ['www.bar.fr', 'other.com']
    return ['foobar.fr']
  })
  assert.deepEqual(await listHostingNamesForDomain(client, 'bar.fr'), ['h1', 'h2'])
})

test('applyAttachDomain posts the body and, with wait: false, returns the task id without polling', async () => {
  const client = fakeClient(() => ({ id: 42, status: 'todo' }))
  const result = await applyAttachDomain(client, { serviceName: 'h', domain: 'bar.fr', path: 'www', ssl: true, cdn: true }, { wait: false })
  assert.deepEqual(result, { taskId: 42, waited: false })
  assert.deepEqual(client.calls, [{ method: 'POST', path: '/hosting/web/h/attachedDomain', params: { domain: 'bar.fr', path: 'www', ssl: true, cdn: 'active' } }])
})

test('applyCreateDatabase sends the capabilitie OVH requires', async () => {
  const client = fakeClient(() => ({ id: 1, status: 'done' }))
  await applyCreateDatabase(client, { serviceName: 'h', user: 'u', password: 'pw', type: 'mysql', capabilitie: 'extraSqlPerso' }, { wait: false })
  assert.equal(client.calls[0]!.params?.capabilitie, 'extraSqlPerso')
  assert.equal(client.calls[0]!.params?.type, 'mysql')
})

test('applyUpdateAttachedDomain (a PUT with no task) waits for the domain to be settled with its new values', async () => {
  const reads: Partial<AttachedDomain>[] = [
    { status: 'created', ssl: false }, // OVH hasn't started yet: still the previous settled state
    { status: 'updating', ssl: true },
    { status: 'created', ssl: true },
    { status: 'created', ssl: true },
  ]
  const client = fakeClient(({ method }) => (method === 'PUT' ? undefined : { ...domain, ...reads.shift() }))
  const result = await applyUpdateAttachedDomain(client, { serviceName: 'h', domain: domain.domain, ssl: true, path: './www/' }, { delayMs: 0 })
  assert.equal(result.waited, true)
  assert.equal(reads.length, 0)
  assert.deepEqual(client.calls[0], { method: 'PUT', path: '/hosting/web/h/attachedDomain/www.bar.fr', params: { path: './www/', ssl: true, cdn: undefined } })
})

test('a change OVH never confirms is reported as still processing, not as done', async () => {
  const client = fakeClient(({ method }) => (method === 'PUT' ? undefined : domain))
  const result = await applyUpdateAttachedDomain(client, { serviceName: 'h', domain: domain.domain, ssl: true }, { attempts: 2, delayMs: 0 })
  assert.equal(isStillProcessing(result), true)
  assert.equal(isStillProcessing({ waited: true }), false)
  assert.equal(isStillProcessing(undefined), false)
})

test('waitFor: failed reads are not a failed change, a failed task is', async () => {
  let n = 0
  const flaky = async () => {
    if (++n < 3) throw new Error('ECONNRESET')
    return true
  }
  assert.equal(await waitFor(flaky, { delayMs: 0 }), true)
  let reads = 0
  assert.equal(await waitFor(async () => { reads++; throw new Error('down') }, { delayMs: 0 }), false)
  assert.equal(reads, 3)
  await assert.rejects(waitFor(async () => { throw new TaskFailedError('cancelled') }, { delayMs: 0 }), /cancelled/)
})

test('fetchSslStatus reads the validation report only for a certificate that has one', async () => {
  const report = { providerOrderId: '1', domainControlValidationStatus: 'completed' }
  const answer = (isReportable: boolean) =>
    fakeClient(({ path }) => {
      if (path.endsWith('/ssl/report')) return report
      if (path.endsWith('/ssl')) return { ...certificate, isReportable }
      return path.endsWith('/digStatus') ? null : domain
    })
  const status = await fetchSslStatus(answer(true), 'h', 'www.bar.fr')
  assert.deepEqual(sslReportRows(status.report), [['domainControlValidation', 'completed']])
  const without = answer(false)
  assert.equal((await fetchSslStatus(without, 'h', 'www.bar.fr')).report, null)
  assert.equal(without.calls.some((c) => c.path.endsWith('/report')), false)
})

test('leaving the DNS zone alone is sent to OVH only when asked for', async () => {
  const client = fakeClient(() => ({ id: 1, status: 'todo' }))
  await applyAttachDomain(client, { serviceName: 'h', domain: 'bar.fr', path: 'www', dns: false }, { wait: false })
  assert.equal(client.calls[0]!.params?.bypassDNSConfiguration, true)
  await applyDetachDomain(client, { serviceName: 'h', domain: 'bar.fr', dns: false }, { wait: false })
  assert.deepEqual(client.calls[1]!.params, { bypassDNSConfiguration: true })
  await applyDetachDomain(client, { serviceName: 'h', domain: 'bar.fr' }, { wait: false })
  assert.deepEqual(client.calls[2]!.params, {})
})

test('domainWarnings says OVH touches the DNS zone, unless told not to', () => {
  assert.deepEqual(domainWarnings({ ssl: true }), [SSL_DNS_WARNING, DNS_UPDATE_WARNING])
  assert.deepEqual(domainWarnings({ ssl: false, dns: false }), [])
})

test('checkHostingAccess: not found is a "no", a missing grant is an error', async () => {
  const failing = (code: string) => fakeClient(() => { throw new ApiError('This call has not been granted', code) })
  assert.equal(await checkHostingAccess(failing('ovh_http_404'), 'h'), false)
  await assert.rejects(checkHostingAccess(failing('ovh_http_403'), 'h'), /auth setup/)
})

const certificate: SslCertificate = { provider: 'LETSENCRYPT', type: 'DV', status: 'created', regenerable: true, isReportable: false }
const sslStatus = (cert: SslCertificate | null): SslStatus => ({ domain: 'www.bar.fr', ssl: true, certificate: cert, report: null, dns: null })

test('fetchSslStatus reads "no certificate" from a 404, but still fails on an unknown domain', async () => {
  const dns = { domain: 'www.bar.fr', recommendedIps: {}, records: {} }
  const client = fakeClient(({ path }) => {
    if (path.endsWith('/ssl')) throw new ApiError('no ssl', 'ovh_http_404')
    return path.endsWith('/digStatus') ? dns : domain
  })
  assert.deepEqual(await fetchSslStatus(client, 'h', 'www.bar.fr'), { domain: 'www.bar.fr', ssl: false, certificate: null, report: null, dns })

  const unknown = fakeClient(() => { throw new ApiError('no domain', 'ovh_http_404') })
  await assert.rejects(fetchSslStatus(unknown, 'h', 'nope.fr'), /no domain/)
})

test('a certificate is created only when there is none, regenerated only when there is one OVH allows it for', () => {
  const code = (expected: string) => (e: unknown) => e instanceof ValidationError && e.code === expected
  assert.equal(prepareCreateCertificate(sslStatus(null)).action, 'create')
  assert.throws(() => prepareCreateCertificate(sslStatus(certificate)), code('ssl_already_exists'))
  assert.deepEqual(prepareRegenerateCertificate(sslStatus(certificate)).changes, [{ field: 'certificate', before: 'created', after: 'regenerating' }])
  assert.throws(() => prepareRegenerateCertificate(sslStatus(null)), code('ssl_not_found'))
  assert.throws(() => prepareRegenerateCertificate(sslStatus({ ...certificate, regenerable: false })), code('ssl_not_regenerable'))
  assert.deepEqual(prepareRegenerateCertificate(sslStatus({ ...certificate, regenerable: false, status: 'regenerating' })).changes, [])
})

test('applyRegenerateCertificate waits for the task OVH returns', async () => {
  const client = fakeClient(({ method }) => (method === 'POST' ? { ...certificate, status: 'regenerating', taskId: 9 } : { id: 9, status: 'done' }))
  assert.deepEqual(await applyRegenerateCertificate(client, 'h', 'www.bar.fr'), { taskId: 9, waited: true })
  assert.deepEqual(client.calls.map((c) => `${c.method} ${c.path}`), ['POST /hosting/web/h/attachedDomain/www.bar.fr/ssl/regenerate', 'GET /hosting/web/h/tasks/9'])
})

test('applyCreateCertificate without a task waits for the certificate itself', async () => {
  const statuses = ['creating', 'created', 'created']
  const client = fakeClient(({ method }) => ({ ...certificate, status: method === 'POST' ? 'creating' : statuses.shift(), taskId: null }))
  assert.deepEqual(await applyCreateCertificate(client, 'h', 'www.bar.fr', { delayMs: 0 }), { waited: true })
  assert.equal(client.calls[0]!.path, '/hosting/web/h/attachedDomain/www.bar.fr/ssl')
  assert.equal(client.calls.length, 4)
})
