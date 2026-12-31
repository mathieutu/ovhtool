import type { MailAccount } from '../src/commands/mail.ts'
import type { MailResponder } from '../src/commands/mailExtras.ts'
import { ApiError } from '../src/errors.ts'
import type { HttpMethod, OvhClient } from '../src/ovhClient.ts'

export type FakeDomain = {
  accounts?: Record<string, Partial<MailAccount>>
  redirections?: [from: string, to: string][]
  lists?: Record<string, string[]>
  responders?: Record<string, Omit<MailResponder, 'account'>>
  mx?: string[]
}

export type FakeOvh = OvhClient & {
  /** Every write, as "METHOD path", with its body. */
  writes: { call: string; body: unknown }[]
  domains: Record<string, Required<FakeDomain>>
  /** Called before each request: may throw, or change the domains as someone else would. */
  before?: (call: string) => void | Promise<void>
}

/** Stands in for the few calls of OVH's `/email/domain` that ovhtool makes, writes included, on made-up domains. */
export function fakeOvh(contents: Record<string, FakeDomain>): FakeOvh {
  const domains = Object.fromEntries(Object.entries(contents).map(([name, d]) => [name, { accounts: {}, redirections: [], lists: {}, responders: {}, mx: ['mx1.mail.ovh.net'], ...d }]))
  const notFound = () => new ApiError('This service does not exist', 'ovh_http_404')
  const found = <T>(value: T | undefined): T => {
    if (value === undefined) throw notFound()
    return value
  }
  const idOf = ([from, to]: [string, string]) => `${from}>${to}`

  function read(domain: string, [kind, name, sub]: string[]): unknown {
    const d = found(domains[domain])
    if (kind === 'dnsMXRecords') return d.mx
    if (kind === 'account') {
      if (!name) return Object.keys(d.accounts)
      const account = found(d.accounts[name])
      if (sub === 'usage') return { date: '2026-12-01T10:00:00+01:00', emailCount: 1204, quota: 310_000_000 }
      return { accountName: name, domain, email: `${name}@${domain}`, description: '', size: 5_000_000_000, ...account }
    }
    if (kind === 'redirection') {
      if (!name) return d.redirections.map(idOf)
      const [from, to] = found(d.redirections.find((r) => idOf(r) === name))
      return { id: name, from, to }
    }
    if (kind === 'mailingList') return name ? found(d.lists[name]) : Object.keys(d.lists)
    if (kind === 'responder') return name ? { account: name, ...found(d.responders[name]) } : Object.keys(d.responders)
    throw notFound()
  }

  function write(method: HttpMethod, domain: string, [kind, name, sub, target]: string[], body: Record<string, any>): void {
    const d = found(domains[domain])
    if (kind === 'redirection' && method === 'POST') {
      d.redirections.push([body.from, body.to])
      if (body.localCopy) d.redirections.push([body.from, body.from])
    } else if (kind === 'redirection') d.redirections = d.redirections.filter((r) => idOf(r) !== name)
    else if (kind === 'account' && sub === 'changePassword') found(d.accounts[name!])
    else if (kind === 'account' && method === 'POST') d.accounts[body.accountName] = { size: body.size, description: body.description }
    else if (kind === 'account') delete d.accounts[name!]
    else if (kind === 'mailingList' && method === 'POST') d.lists[name!]!.push(body.email)
    else if (kind === 'mailingList') d.lists[name!] = d.lists[name!]!.filter((email) => email !== target)
    else if (kind === 'responder' && method === 'POST') d.responders[body.account] = { copy: body.copy, copyTo: body.copyTo ?? '', content: body.content, from: body.from ?? null, to: body.to ?? null }
    else if (kind === 'responder' && method === 'PUT') Object.assign(found(d.responders[name!]), body)
    else if (kind === 'responder') delete d.responders[name!]
    else throw notFound()
  }

  const fake: FakeOvh = {
    writes: [],
    domains,
    async request<T>(method: HttpMethod, path: string, params: Record<string, unknown> = {}): Promise<T> {
      const call = `${method} ${path}`
      await fake.before?.(call)
      const [domain, ...rest] = path.split('/').slice(3).map(decodeURIComponent)
      if (method === 'GET') return (domain ? read(domain, rest) : Object.keys(domains)) as T
      fake.writes.push({ call, body: params })
      write(method, domain!, rest, params)
      // OVH answers with the task it started, not with what it changes.
      return { id: 1, action: 'task' } as T
    },
  }
  return fake
}
