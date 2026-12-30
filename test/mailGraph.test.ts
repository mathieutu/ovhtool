import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { buildMailGraph, createMailGraphLoader, type AccountClient, type MailDomain, type MailDomainContents, type MailGraph, type MailGraphLoaderOptions } from '../src/commands/mailGraph.ts'
import { isOwnHost, serveMailGraph } from '../src/web/mailGraphServer.ts'
import { limitConcurrency, type OvhClient } from '../src/ovhClient.ts'
import { ApiError, ValidationError } from '../src/errors.ts'

function mailDomain(domain: string, mailboxes: string[], redirections: [string, string][]): MailDomain & { contents: MailDomainContents } {
  return {
    domain,
    account: 'perso',
    contents: {
      accounts: mailboxes.map((accountName) => ({ accountName, domain, description: '', size: 5_000_000_000, email: `${accountName}@${domain}` })),
      redirections: redirections.map(([from, to], i) => ({ id: String(i), domain, from, to, localCopy: false })),
    },
  }
}

const find = (graph: MailGraph, email: string) => graph.addresses.find((a) => a.email === email)!

test('buildMailGraph follows a chain across domains, down to the finals and up to the roots', () => {
  const graph = buildMailGraph([
    mailDomain('a.fr', [], [['info@a.fr', 'team@a.fr'], ['sales@a.fr', 'team@a.fr'], ['team@a.fr', 'bob@b.fr'], ['team@a.fr', 'x@gmail.com']]),
    mailDomain('b.fr', ['bob'], []),
  ])
  const info = find(graph, 'info@a.fr')
  assert.deepEqual([info.to, info.finals, info.roots], [['team@a.fr'], ['bob@b.fr', 'x@gmail.com'], []])
  const bob = find(graph, 'bob@b.fr')
  assert.deepEqual([bob.from, bob.finals, bob.roots], [['team@a.fr'], [], ['info@a.fr', 'sales@a.fr']])
})

test('buildMailGraph tells mailboxes, aliases, external, missing and unknown addresses apart', () => {
  const graph = buildMailGraph([
    mailDomain('a.fr', ['box'], [['alias@a.fr', 'box@a.fr'], ['alias@a.fr', 'gone@a.fr'], ['alias@a.fr', 'x@gmail.com'], ['alias@a.fr', 'y@down.fr'], ['box@a.fr', 'x@gmail.com']]),
    { domain: 'down.fr', account: 'perso', error: 'timeout' },
  ])
  assert.deepEqual(Object.fromEntries(graph.addresses.map((a) => [a.email, a.kind])), {
    'alias@a.fr': 'alias',
    'box@a.fr': 'mailbox',
    'gone@a.fr': 'missing',
    'x@gmail.com': 'external',
    'y@down.fr': 'unknown',
  })
})

test('buildMailGraph survives loops, and flags only the addresses inside them', () => {
  const graph = buildMailGraph([mailDomain('a.fr', [], [['in@a.fr', 'x@a.fr'], ['x@a.fr', 'y@a.fr'], ['y@a.fr', 'x@a.fr']])])
  assert.deepEqual(graph.addresses.map((a) => [a.email, a.loop]), [['in@a.fr', false], ['x@a.fr', true], ['y@a.fr', true]])
  assert.deepEqual(find(graph, 'in@a.fr').finals, [])
  assert.deepEqual(find(graph, 'x@a.fr').roots, ['in@a.fr'])
})

test('buildMailGraph reads a redirection to itself as a local copy, which makes it a final too', () => {
  const graph = buildMailGraph([mailDomain('a.fr', ['box'], [['in@a.fr', 'box@a.fr'], ['box@a.fr', 'box@a.fr'], ['box@a.fr', 'x@gmail.com']])])
  const box = find(graph, 'box@a.fr')
  assert.deepEqual([box.keepsCopy, box.loop, box.to], [true, false, ['x@gmail.com']])
  assert.deepEqual(find(graph, 'in@a.fr').finals, ['box@a.fr', 'x@gmail.com'])
  assert.deepEqual(box.finals, ['box@a.fr', 'x@gmail.com'])
})

test('buildMailGraph: in a loop, the mailbox keeping a copy is where mail ends up, from itself too', () => {
  const graph = buildMailGraph([mailDomain('a.fr', ['x'], [['x@a.fr', 'x@a.fr'], ['x@a.fr', 'y@a.fr'], ['y@a.fr', 'x@a.fr']])])
  assert.deepEqual(graph.addresses.map((a) => [a.email, a.loop, a.finals]), [['x@a.fr', true, ['x@a.fr']], ['y@a.fr', true, ['x@a.fr']]])
})

test('buildMailGraph flags a redirection to itself with no mailbox behind it, rather than calling it missing or a copy', () => {
  const graph = buildMailGraph([mailDomain('a.fr', ['box'], [['s@a.fr', 's@a.fr'], ['t@a.fr', 't@a.fr'], ['t@a.fr', 'box@a.fr']])])
  for (const email of ['s@a.fr', 't@a.fr']) {
    const { kind, keepsCopy, copyWithoutMailbox } = find(graph, email)
    assert.deepEqual([kind, keepsCopy, copyWithoutMailbox], ['alias', false, true])
  }
  assert.deepEqual(find(graph, 't@a.fr').finals, ['box@a.fr'])
  assert.equal(find(graph, 'box@a.fr').copyWithoutMailbox, false)
})

test('buildMailGraph matches addresses whatever their case', () => {
  const graph = buildMailGraph([mailDomain('a.fr', ['Box'], [['In@a.fr', 'BOX@a.fr']])])
  assert.deepEqual(graph.addresses.map((a) => a.email), ['box@a.fr', 'in@a.fr'])
})

function fakeClient(responses: Record<string, unknown>): OvhClient {
  return {
    request: async <T>(_method: string, path: string) => {
      if (!(path in responses)) throw new ApiError(`No answer for ${path}`)
      return responses[path] as T
    },
  }
}

async function loadMailGraph(clients: AccountClient[], options?: MailGraphLoaderOptions): Promise<MailGraph> {
  const loader = createMailGraphLoader(clients, options)
  await (await loader.start()).finished
  return loader.graph()
}

test('a load keeps what loads, falls back to another account, and warns about the rest', async () => {
  const empty = { '/email/domain/shared.fr/account': [], '/email/domain/shared.fr/redirection': [] }
  const graph = await loadMailGraph([
    { account: 'one', client: fakeClient({ '/email/domain': ['shared.fr', 'broken.fr'] }) },
    { account: 'two', client: fakeClient({ '/email/domain': ['shared.fr'], ...empty }) },
    { account: 'three', client: fakeClient({}) },
  ])
  assert.deepEqual(graph.domains.map((d) => [d.domain, d.account, d.error !== undefined]), [['broken.fr', 'one', true], ['shared.fr', 'two', false]])
  assert.equal(graph.warnings.length, 2)
  await assert.rejects(loadMailGraph([{ account: 'three', client: fakeClient({}) }]), ApiError)
})

test('a load asks the cached account first for a domain several can access', async () => {
  const responses = { '/email/domain': ['a.fr'], '/email/domain/a.fr/account': [], '/email/domain/a.fr/redirection': [] }
  const clients = ['one', 'two'].map((account) => ({ account, client: fakeClient(responses) }))
  assert.equal((await loadMailGraph(clients)).domains[0]!.account, 'one')
  assert.equal((await loadMailGraph(clients, { domainCache: { 'a.fr': 'two' } })).domains[0]!.account, 'two')
})

test('a load shows each domain as it comes, over what was last known, and stores only what OVH answered', async () => {
  const gates = new Map<string, { open: (contents: string[]) => void; fail: () => void }>()
  let domains = ['a.fr', 'b.fr']
  const client: OvhClient = {
    request: <T>(_method: string, path: string) => {
      if (path === '/email/domain') return Promise.resolve(domains as T)
      const [, , , domain, table, name] = path.split('/')
      if (name) return Promise.resolve({ accountName: name, domain, description: '', size: 5_000_000, email: `${name}@${domain}` } as T)
      if (table === 'redirection') return Promise.resolve([] as T)
      return new Promise<T>((resolve, reject) => gates.set(domain!, { open: (names) => resolve(names as T), fail: () => reject(new ApiError('down')) }))
    },
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const stored: string[] = []
  const loader = createMailGraphLoader([{ account: 'one', client }], {
    cached: () => new Map([['a.fr', mailDomain('a.fr', ['old'], []).contents]]),
    store: (_account, domain) => stored.push(domain),
  })
  const emails = () => loader.graph().addresses.map((a) => a.email)

  const { finished } = await loader.start()
  assert.deepEqual(emails(), ['old@a.fr'])
  assert.deepEqual(loader.graph().progress, { loaded: 0, total: 2 })
  assert.deepEqual(loader.graph().domains.map((d) => d.known), [true, false])
  // Asking again meanwhile joins the load in progress.
  assert.equal((await loader.start()).finished, finished)

  gates.get('b.fr')!.open(['box'])
  await settle()
  assert.deepEqual(emails(), ['box@b.fr', 'old@a.fr'])
  assert.deepEqual(loader.graph().progress, { loaded: 1, total: 2 })
  // Stored as it comes: stopping midway keeps what was read.
  assert.deepEqual(stored, ['b.fr'])
  gates.get('a.fr')!.open(['new'])
  await finished
  assert.deepEqual(emails(), ['box@b.fr', 'new@a.fr'])
  assert.equal(loader.graph().progress, undefined)

  // Second load: what's on screen stays until replaced, even if OVH fails for it.
  domains = ['a.fr', 'b.fr', 'c.fr']
  const starting = loader.start()
  // Someone opening the page before the domains are listed must know a load is running.
  assert.deepEqual(loader.graph().progress, { loaded: 0, total: 2 })
  const second = await starting
  assert.deepEqual(emails(), ['box@b.fr', 'new@a.fr'])
  gates.get('a.fr')!.fail()
  gates.get('b.fr')!.open([])
  gates.get('c.fr')!.open([])
  await second.finished
  assert.deepEqual(emails(), ['new@a.fr'])
  assert.match(loader.graph().warnings.join(), /"a\.fr" could not be loaded, showing what was last known/)
  assert.deepEqual(stored, ['b.fr', 'a.fr', 'b.fr', 'c.fr'])
})

test('a load that cannot list any account rejects, keeps the graph, and can be retried', async () => {
  let up = true
  const client = fakeClient({ '/email/domain': ['a.fr'], '/email/domain/a.fr/account': [], '/email/domain/a.fr/redirection': [] })
  const loader = createMailGraphLoader([{ account: 'one', client: { request: (...args) => (up ? client.request(...args) : Promise.reject(new ApiError('down'))) } }])
  await (await loader.start()).finished
  up = false
  await assert.rejects(loader.start(), ApiError)
  assert.equal(loader.graph().domains.length, 1)
  up = true
  await (await loader.start()).finished
})

test('an account that cannot be listed keeps its domains, from this session or the cache, so chains stay whole', async () => {
  const one = fakeClient({ '/email/domain': ['a.fr'], '/email/domain/a.fr/account': [], '/email/domain/a.fr/redirection': ['1'], '/email/domain/a.fr/redirection/1': { id: '1', from: 'in@a.fr', to: 'team@b.fr' } })
  const two = fakeClient({ '/email/domain': ['b.fr'], '/email/domain/b.fr/account': [], '/email/domain/b.fr/redirection': ['2'], '/email/domain/b.fr/redirection/2': { id: '2', from: 'team@b.fr', to: 'x@c.fr' } })
  let up = true
  const flaky: OvhClient = { request: (...args) => (up ? two.request(...args) : Promise.reject(new ApiError('down'))) }
  const clients = [{ account: 'one', client: one }, { account: 'two', client: flaky }]
  const check = (graph: MailGraph) => {
    assert.deepEqual(find(graph, 'in@a.fr').finals, ['x@c.fr'])
    assert.deepEqual(graph.warnings, ['Account "two" could not be read, showing what was last known: down'])
  }

  const loader = createMailGraphLoader(clients)
  await (await loader.start()).finished
  up = false
  await (await loader.start()).finished
  check(loader.graph())

  const stored: string[] = []
  const cached = (account: string) => new Map(account === 'two' ? [['b.fr', mailDomain('b.fr', [], [['team@b.fr', 'x@c.fr']]).contents]] : [])
  check(await loadMailGraph(clients, { cached, store: (_account, domain) => stored.push(domain) }))
  assert.deepEqual(stored, ['a.fr'])
})

test('failing to save what was read is a warning, not a failed load', async () => {
  const client = fakeClient({ '/email/domain': ['a.fr'], '/email/domain/a.fr/account': [], '/email/domain/a.fr/redirection': [] })
  const graph = await loadMailGraph([{ account: 'one', client }], { store: () => { throw new Error('disk full') } })
  assert.equal(graph.domains[0]!.known, true)
  assert.deepEqual(graph.warnings, ['The addresses could not be saved for next time: disk full'])
})

test('isOwnHost accepts a missing port only on port 80', () => {
  assert.equal(isOwnHost('127.0.0.1:4000', 4000), true)
  assert.equal(isOwnHost('localhost', 80), true)
  assert.equal(isOwnHost('localhost', 4000), false)
  assert.equal(isOwnHost('evil.example', 80), false)
  assert.equal(isOwnHost(undefined, 80), false)
})

test('limitConcurrency never exceeds its limit, and frees the slot of a failed request', async () => {
  let active = 0
  let peak = 0
  const client = limitConcurrency(
    {
      request: async <T>(_method: string, path: string) => {
        peak = Math.max(peak, ++active)
        await new Promise((resolve) => setTimeout(resolve, 1))
        active--
        if (path === '/0') throw new Error('failed')
        return path as T
      },
    },
    2,
  )
  const results = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => client.request('GET', `/${i}`)))
  assert.equal(peak, 2)
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 6)
})

test('serveMailGraph serves the page and the graph, refreshes, and refuses a foreign Host or Origin', async (t) => {
  const before = buildMailGraph([])
  const after = buildMailGraph([mailDomain('a.fr', ['box'], [])])
  let fail = false
  let graph = before
  const loader = {
    graph: () => graph,
    start: async () => {
      if (fail) throw new ApiError('OVH is down')
      graph = after
      return { finished: Promise.resolve() }
    },
  }
  const { server, url } = await serveMailGraph(loader)
  t.after(() => server.close())

  assert.match(await (await fetch(url)).text(), /<!doctype html>/i)
  assert.deepEqual(await (await fetch(`${url}api/graph`)).json(), before)
  assert.equal(((await (await fetch(`${url}api/refresh`, { method: 'POST' })).json()) as MailGraph).addresses.length, 1)
  assert.equal(((await (await fetch(`${url}api/graph`)).json()) as MailGraph).addresses.length, 1)

  fail = true
  const failed = await fetch(`${url}api/refresh`, { method: 'POST' })
  assert.deepEqual([failed.status, await failed.json()], [502, { error: 'OVH is down' }])
  assert.equal((await fetch(`${url}nope`)).status, 404)

  assert.equal((await fetch(`${url}api/refresh`, { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403)
  assert.equal((await fetch(`${url}api/refresh`, { method: 'POST', headers: { origin: new URL(url).origin } })).status, 502)

  // fetch() doesn't let the Host header be set.
  const status = await new Promise((resolve, reject) => http.get(`${url}api/graph`, { headers: { host: 'evil.example' } }, (r) => resolve(r.resume().statusCode)).on('error', reject))
  assert.equal(status, 403)

  await assert.rejects(serveMailGraph(loader, Number(new URL(url).port)), ValidationError)
})
