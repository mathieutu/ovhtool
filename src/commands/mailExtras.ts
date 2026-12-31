import type { OvhClient } from '../ovhClient.ts'
import type { MailAccount } from './mail.ts'
import { explainConflict } from './pollUntil.ts'

/** What a mailbox held when OVH last measured it, which can be years ago. `quota` is OVH's name for the bytes used, not a limit. */
export type MailUsage = { date: string; emailCount: number; quota: number }

export type MailResponder = {
  /** The part before the `@`. */
  account: string
  from?: string | null
  to?: string | null
  /** If false, OVH drops the mail once answered. */
  copy: boolean
  copyTo?: string | null
  /** The message sent. */
  content?: string | null
}

/** What OVH knows of a domain's addresses besides accounts and redirections. A part that was never read is absent. */
export type MailExtras = {
  /** By account name. A mailbox OVH never measured is absent. */
  usages?: Record<string, MailUsage>
  responders?: MailResponder[]
  /** By name of mailing list. */
  subscribers?: Record<string, string[]>
  /** The servers mail to the domain is sent to, whoever runs them. */
  mxHosts?: string[]
}

/** Reads `path/<name>` and what follows, for each name listed at `path`. */
async function readAll<T>(client: OvhClient, path: string, suffix = ''): Promise<[string, T][]> {
  const names = await client.request<string[]>('GET', path)
  return Promise.all(names.map(async (name): Promise<[string, T]> => [name, await client.request<T>('GET', `${path}/${encodeURIComponent(name)}${suffix}`)]))
}

/** Never rejects: what can't be read is named in `unread`, and stays as in `last`. */
export async function loadMailExtras(client: OvhClient, domain: string, accounts: MailAccount[], last: MailExtras = {}): Promise<{ extras: MailExtras; unread: string[] }> {
  const base = `/email/domain/${domain}`
  const [lists, responders, mx, ...usages] = await Promise.allSettled([
    readAll<string[]>(client, `${base}/mailingList`, '/subscriber'),
    readAll<MailResponder>(client, `${base}/responder`),
    client.request<string[]>('GET', `${base}/dnsMXRecords`),
    ...accounts.map(({ accountName }) => client.request<Partial<MailUsage>>('GET', `${base}/account/${encodeURIComponent(accountName)}/usage`)),
  ])
  const isMeasured = (usage: Partial<MailUsage>): usage is MailUsage => Boolean(usage.date) && usage.emailCount != null && usage.quota != null
  const usagesByAccount = accounts.flatMap(({ accountName }, i): [string, MailUsage][] => {
    const answer = usages[i]!
    const usage = answer.status === 'fulfilled' ? answer.value : last.usages?.[accountName]
    return usage && isMeasured(usage) ? [[accountName, { date: usage.date, emailCount: usage.emailCount, quota: usage.quota }]] : []
  })

  return {
    // Only what is used is kept: this ends up in the cache on disk.
    extras: {
      usages: Object.fromEntries(usagesByAccount),
      subscribers: lists.status === 'fulfilled' ? Object.fromEntries(lists.value) : last.subscribers,
      responders: responders.status === 'fulfilled' ? responders.value.map(([, { account, from, to, copy, copyTo, content }]) => ({ account, from, to, copy, copyTo, content })) : last.responders,
      mxHosts: mx.status === 'fulfilled' ? mx.value : last.mxHosts,
    },
    unread: [
      ...(lists.status === 'rejected' ? ['mailing lists'] : []),
      ...(responders.status === 'rejected' ? ['auto-replies'] : []),
      ...(mx.status === 'rejected' ? ['MX records'] : []),
      ...(usages.some((usage) => usage.status === 'rejected') ? ['space used'] : []),
    ],
  }
}

const listPath = (domain: string, list: string) => `/email/domain/${domain}/mailingList/${encodeURIComponent(list)}`
const responderPath = (domain: string, account: string) => `/email/domain/${domain}/responder/${encodeURIComponent(account)}`

/** A mailing list, found whatever the case of its name, which is returned as OVH writes it. */
export async function fetchMailingList(client: OvhClient, domain: string, list: string): Promise<{ name: string; subscribers: string[] } | undefined> {
  const names = await client.request<string[]>('GET', `/email/domain/${domain}/mailingList`)
  const name = names.find((n) => n.toLowerCase() === list.toLowerCase())
  return name === undefined ? undefined : { name, subscribers: await client.request<string[]>('GET', `${listPath(domain, name)}/subscriber`) }
}

export async function applyAddSubscriber(client: OvhClient, domain: string, list: string, email: string): Promise<void> {
  await explainConflict(() => client.request('POST', `${listPath(domain, list)}/subscriber`, { email }))
}

export async function applyRemoveSubscriber(client: OvhClient, domain: string, list: string, email: string): Promise<void> {
  await explainConflict(() => client.request('DELETE', `${listPath(domain, list)}/subscriber/${encodeURIComponent(email)}`))
}

export async function fetchResponder(client: OvhClient, domain: string, account: string): Promise<MailResponder> {
  return client.request<MailResponder>('GET', responderPath(domain, account))
}

export async function applyCreateResponder(client: OvhClient, domain: string, { account, content, copy, copyTo, from, to }: MailResponder): Promise<void> {
  const dates = { ...(from ? { from } : {}), ...(to ? { to } : {}) }
  await explainConflict(() => client.request('POST', `/email/domain/${domain}/responder`, { account, content, copy, ...(copyTo ? { copyTo } : {}), ...dates }))
}

/** OVH only lets the text and the dates of an auto-reply change: `copy` and `copyTo` are read-only. */
export async function applyUpdateResponder(client: OvhClient, domain: string, account: string, { content, from = null, to = null }: Pick<MailResponder, 'content' | 'from' | 'to'>): Promise<void> {
  await explainConflict(() => client.request('PUT', responderPath(domain, account), { content, from, to }))
}

export async function applyDeleteResponder(client: OvhClient, domain: string, account: string): Promise<void> {
  await explainConflict(() => client.request('DELETE', responderPath(domain, account)))
}
