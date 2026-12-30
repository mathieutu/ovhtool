import type { OvhClient } from '../ovhClient.ts'
import type { MailAccount } from './mail.ts'

/** What a mailbox held when OVH last measured it, which can be years ago. */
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
async function readAll<T>(client: OvhClient, path: string, then = ''): Promise<[string, T][]> {
  const names = await client.request<string[]>('GET', path)
  return Promise.all(names.map(async (name): Promise<[string, T]> => [name, await client.request<T>('GET', `${path}/${encodeURIComponent(name)}${then}`)]))
}

/** Never rejects: what can't be read is named in `unread`, and the rest is still returned. */
export async function loadMailExtras(client: OvhClient, domain: string, accounts: MailAccount[]): Promise<{ extras: MailExtras; unread: string[] }> {
  const base = `/email/domain/${domain}`
  const [lists, responders, mx, ...usages] = await Promise.allSettled([
    readAll<string[]>(client, `${base}/mailingList`, '/subscriber'),
    readAll<MailResponder>(client, `${base}/responder`),
    client.request<string[]>('GET', `${base}/dnsMXRecords`),
    ...accounts.map(async ({ accountName }) => ({ accountName, usage: await client.request<Partial<MailUsage>>('GET', `${base}/account/${encodeURIComponent(accountName)}/usage`) })),
  ])
  const read = usages.flatMap((u) => (u.status === 'fulfilled' ? [u.value] : []))
  const isMeasured = (usage: Partial<MailUsage>): usage is MailUsage => Boolean(usage.date) && usage.emailCount != null && usage.quota != null

  return {
    extras: {
      // Only what is used is kept: this ends up in the cache on disk.
      ...(lists.status === 'fulfilled' ? { subscribers: Object.fromEntries(lists.value) } : {}),
      ...(responders.status === 'fulfilled' ? { responders: responders.value.map(([, { account, from, to, copy, copyTo, content }]) => ({ account, from, to, copy, copyTo, content })) } : {}),
      ...(mx.status === 'fulfilled' ? { mxHosts: mx.value } : {}),
      ...(read.length > 0 || usages.length === 0
        ? { usages: Object.fromEntries(read.flatMap(({ accountName, usage }) => (isMeasured(usage) ? [[accountName, { date: usage.date, emailCount: usage.emailCount, quota: usage.quota }]] : []))) }
        : {}),
    },
    unread: [
      ...(lists.status === 'rejected' ? ['mailing lists'] : []),
      ...(responders.status === 'rejected' ? ['auto-replies'] : []),
      ...(mx.status === 'rejected' ? ['MX records'] : []),
      ...(read.length < usages.length ? ['space used'] : []),
    ],
  }
}
