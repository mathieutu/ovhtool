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
    accessibleBy: ['perso'],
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
    { domain: 'down.fr', account: 'perso', accessibleBy: ['perso'], error: 'timeout' },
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
      if (!(path in responses) && /\/(mailingList|responder|dnsMXRecords)$/.test(path)) return [] as T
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
  const [domain] = (await loadMailGraph(clients, { domainCache: { 'a.fr': 'two' } })).domains
  assert.equal(domain!.account, 'two')
  assert.deepEqual(domain!.accessibleBy.toSorted(), ['one', 'two'])
})

test('buildMailGraph tells what OVH knows of the use of each address', () => {
  const domain = mailDomain('a.fr', ['used', 'idle', 'old'], [['in@a.fr', 'news@a.fr'], ['in@a.fr', 'away@a.fr']])
  const [used, idle] = domain.contents.accounts
  Object.assign(used!, { lastLogin: '2026-12-01T00:00:00Z', isInactive: false, isBlocked: false })
  Object.assign(idle!, { lastLogin: null, isInactive: true, isBlocked: true })
  Object.assign(domain.contents, {
    usages: { used: { date: '2026-11-01T00:00:00Z', emailCount: 3, quota: 1000 } },
    responders: [{ account: 'Away', from: null, to: null, copy: false, copyTo: null }, { account: 'used', from: '2026-01-01T00:00:00Z', to: null, copy: true, copyTo: 'x@b.fr', content: 'Back soon\n' }],
    subscribers: { News: ['Used@a.fr', 'x@b.fr', 'news@a.fr'], empty: [] },
  })
  const graph = buildMailGraph([domain])
  assert.deepEqual(find(graph, 'used@a.fr').activity, { last: '2026-12-01T00:00:00Z', inactive: false, blocked: false })
  assert.deepEqual(find(graph, 'used@a.fr').usage, { date: '2026-11-01T00:00:00Z', messages: 3, bytes: 1000 })
  assert.deepEqual(find(graph, 'used@a.fr').responder, { message: 'Back soon', state: 'on', from: '2026-01-01T00:00:00Z', to: undefined, keepsMail: true, copyTo: 'x@b.fr', passesOn: true })
  assert.deepEqual([find(graph, 'idle@a.fr').activity, find(graph, 'idle@a.fr').usage], [{ last: undefined, inactive: true, blocked: true }, undefined])
  // Cached before activity was looked at: nothing is claimed about it.
  assert.equal(find(graph, 'old@a.fr').activity, undefined)
  assert.deepEqual([find(graph, 'news@a.fr').kind, find(graph, 'news@a.fr').to, find(graph, 'news@a.fr').loop], ['list', ['used@a.fr', 'x@b.fr'], false])
  assert.deepEqual([find(graph, 'empty@a.fr').kind, find(graph, 'empty@a.fr').subscribers], ['list', 0])
  assert.deepEqual([find(graph, 'away@a.fr').kind, find(graph, 'away@a.fr').responder?.keepsMail], ['responder', false])
  assert.deepEqual(find(graph, 'in@a.fr').finals, ['away@a.fr', 'x@b.fr'])
  assert.deepEqual(find(graph, 'x@b.fr').roots, ['in@a.fr'])
})

test('buildMailGraph follows an auto-reply that passes the mail on, only while it is on', () => {
  const domain = mailDomain('a.fr', ['box', 'later', 'over', 'drops', 'self'], [['in@a.fr', 'box@a.fr']])
  const responder = { from: null, to: null, copy: true, copyTo: 'X@b.fr' }
  domain.contents.responders = [
    { ...responder, account: 'box', from: '2026-01-01T00:00:00Z', to: '2026-12-31T00:00:00Z' },
    { ...responder, account: 'only' },
    { ...responder, account: 'later', from: '2026-09-01T00:00:00Z' },
    { ...responder, account: 'over', to: '2026-02-01T00:00:00Z' },
    { ...responder, account: 'drops', copy: false },
    { ...responder, account: 'self', copyTo: 'self@a.fr' },
  ]
  const graph = buildMailGraph([domain], [], Date.parse('2026-06-01T00:00:00Z'))
  assert.deepEqual(find(graph, 'x@b.fr').from, ['box@a.fr', 'only@a.fr'])
  assert.deepEqual(find(graph, 'in@a.fr').finals, ['x@b.fr'])
  assert.deepEqual([find(graph, 'only@a.fr').kind, find(graph, 'only@a.fr').finals], ['responder', ['x@b.fr']])
  assert.deepEqual(['later', 'over', 'drops', 'self'].map((name) => find(graph, `${name}@a.fr`).to), [[], [], [], []])
  assert.deepEqual(['box', 'only', 'later', 'over'].map((name) => find(graph, `${name}@a.fr`).responder?.state), ['on', 'on', 'upcoming', 'over'])
})

test('buildMailGraph repairs auto-replies OVH returns badly encoded, and leaves the others alone', () => {
  const texts = { broken: 'Ã\u00a0 bientÃ´t, dÃ©solÃ©', fine: 'À bientôt, désolé', wide: 'désolé… Ã©', ascii: 'See you' }
  const domain = mailDomain('a.fr', [], [])
  domain.contents.responders = Object.entries(texts).map(([account, content]) => ({ account, content, copy: true }))
  const graph = buildMailGraph([domain])
  assert.deepEqual(Object.keys(texts).map((name) => find(graph, `${name}@a.fr`).responder!.message), ['à bientôt, désolé', texts.fine, texts.wide, texts.ascii])
})

test('buildMailGraph calls unknown addresses external on a domain whose mail OVH does not handle', () => {
  const kindWith = (mxHosts: string[] | undefined) => {
    const domain = mailDomain('a.fr', [], [])
    domain.contents.mxHosts = mxHosts
    const graph = buildMailGraph([domain, mailDomain('b.fr', [], [['in@b.fr', 'other@a.fr']])])
    return [find(graph, 'other@a.fr').kind, graph.domains[0]!.mailElsewhere]
  }
  assert.deepEqual(kindWith(['1 ASPMX.L.google.com.', '5 alt1.aspmx.l.google.com.']), ['external', 'aspmx.l.google.com'])
  assert.deepEqual(kindWith(['mx1.notovh.net']), ['external', 'mx1.notovh.net'])
  assert.deepEqual(kindWith(['mx.example.com', 'mx1.mail.ovh.net.']), ['missing', undefined])
  assert.deepEqual(kindWith([]), ['missing', undefined])
  assert.deepEqual(kindWith(undefined), ['missing', undefined])
})

test('buildMailGraph stops at addresses set up at OVH whose mail goes elsewhere', () => {
  const gone = mailDomain('gone.fr', ['box'], [['contact@gone.fr', 'bob@a.fr'], ['contact@gone.fr', 'contact@gone.fr'], ['box@gone.fr', 'x@b.fr']])
  Object.assign(gone.contents, { mxHosts: ['aspmx.l.google.com'], subscribers: { news: ['bob@a.fr'] }, responders: [{ account: 'away', copy: true, copyTo: 'bob@a.fr' }] })
  const graph = buildMailGraph([mailDomain('a.fr', ['bob'], [['info@a.fr', 'contact@gone.fr']]), gone])
  for (const name of ['contact', 'box', 'news', 'away']) {
    const { kind, to, unused, copyWithoutMailbox } = find(graph, `${name}@gone.fr`)
    assert.deepEqual([kind, to, unused, copyWithoutMailbox], ['bypassed', [], [name === 'box' ? 'x@b.fr' : 'bob@a.fr'], false])
  }
  assert.equal(find(graph, 'away@gone.fr').responder?.passesOn, false)
  assert.deepEqual(find(graph, 'info@a.fr').finals, ['contact@gone.fr'])
  assert.deepEqual(find(graph, 'bob@a.fr').from, [])
})

test('a load goes on without the lists, auto-replies or usages it cannot read, keeping what was last known', async () => {
  const base = '/email/domain/a.fr'
  const responses: Record<string, unknown> = {
    '/email/domain': ['a.fr'],
    [`${base}/account`]: ['box', 'new'],
    [`${base}/account/box`]: { accountName: 'box', email: 'box@a.fr', size: 1, description: '' },
    [`${base}/account/new`]: { accountName: 'new', email: 'new@a.fr', size: 1, description: '' },
    [`${base}/account/box/usage`]: { date: '2026-11-01T00:00:00Z', emailCount: 3, quota: 1000 },
    [`${base}/account/new/usage`]: { date: null, emailCount: null, quota: null },
    [`${base}/redirection`]: [],
    [`${base}/mailingList`]: ['news'],
    [`${base}/mailingList/news/subscriber`]: ['x@b.fr'],
  }
  const stored: MailDomainContents[] = []
  const loader = createMailGraphLoader([{ account: 'one', client: fakeClient(responses) }], { store: (_account, _domain, contents) => stored.push(contents) })
  await (await loader.start()).finished
  assert.deepEqual(loader.graph().warnings, [])
  assert.deepEqual([stored[0]!.subscribers, stored[0]!.responders, Object.keys(stored[0]!.usages!)], [{ news: ['x@b.fr'] }, [], ['box']])

  delete responses[`${base}/mailingList/news/subscriber`]
  // The only one measured fails while the other answers.
  delete responses[`${base}/account/box/usage`]
  await (await loader.start()).finished
  assert.equal(find(loader.graph(), 'news@a.fr').kind, 'list')
  assert.equal(find(loader.graph(), 'box@a.fr').usage?.messages, 3)
  assert.deepEqual(loader.graph().warnings, ['Domain "a.fr": could not read its mailing lists, space used. What is shown of it may be incomplete or out of date.'])
  assert.deepEqual([stored[1]!.subscribers, stored[1]!.usages], [stored[0]!.subscribers, stored[0]!.usages])
})

test('an account that can no longer be listed keeps its access to the domains it shares', async () => {
  let isDown = false
  const shared = fakeClient({ '/email/domain': ['a.fr'], '/email/domain/a.fr/account': [], '/email/domain/a.fr/redirection': [] })
  const second: OvhClient = { request: (method, path, params) => (isDown ? Promise.reject(new ApiError('down')) : shared.request(method, path, params)) }
  const loader = createMailGraphLoader([{ account: 'one', client: shared }, { account: 'two', client: second }])
  await (await loader.start()).finished
  isDown = true
  await (await loader.start()).finished
  const { domains, warnings } = loader.graph()
  assert.deepEqual([domains[0]!.account, domains[0]!.accessibleBy, domains[0]!.error], ['one', ['one', 'two'], undefined])
  assert.equal(warnings.length, 1)
})

test('a load shows each domain as it comes, over what was last known, and stores only what OVH answered', async () => {
  const gates = new Map<string, { open: (contents: string[]) => void; fail: () => void }>()
  let domains = ['a.fr', 'b.fr']
  const client: OvhClient = {
    request: <T>(_method: string, path: string) => {
      if (path === '/email/domain') return Promise.resolve(domains as T)
      const [, , , domain, table, name] = path.split('/')
      if (name) return Promise.resolve({ accountName: name, domain, description: '', size: 5_000_000, email: `${name}@${domain}` } as T)
      if (table !== 'account') return Promise.resolve([] as T)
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
    ownerOf: () => undefined,
    reload: async () => {},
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
