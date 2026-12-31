import type { OvhClient } from '../ovhClient.ts'
import { toOvhtoolError } from '../errors.ts'
import { formatBytes, listMailAccounts, listMailDomains, type MailAccount } from './mail.ts'
import { loadMailExtras, type MailExtras, type MailResponder, type MailUsage } from './mailExtras.ts'
import { listMailRedirections, type MailRedirection } from './mailRedirect.ts'

/**
 * What an address is, as far as OVH's `/email/domain` tells:
 * - `mailbox`: a real mail account (it may also redirect elsewhere);
 * - `alias`: only a redirection, nothing is stored there;
 * - `list`: a mailing list, which passes its mail on to its subscribers;
 * - `responder`: only answers automatically;
 * - `bypassed`: set up at OVH, but the mail of its domain goes elsewhere, so nothing of it applies;
 * - `external`: on a domain none of the loaded accounts manages, or whose mail isn't handled by OVH;
 * - `missing`: on a loaded domain, but none of the above;
 * - `unknown`: on a managed domain that isn't loaded (yet, or it failed).
 */
export type MailAddressKind = 'mailbox' | 'alias' | 'list' | 'responder' | 'bypassed' | 'external' | 'missing' | 'unknown'

export type MailAddress = {
  email: string
  domain: string
  kind: MailAddressKind
  /** A mailbox that redirects elsewhere but also keeps the mail it gets. */
  keepsCopy: boolean
  /** Redirects to itself, as a mailbox keeping a copy does, but no mailbox is listed. */
  copyWithoutMailbox: boolean
  /** Can reach itself by following redirections. */
  loop: boolean
  /** Direct destinations. */
  to: string[]
  /** Direct sources. */
  from: string[]
  /** Where its mail ends up once every redirection is followed: itself included if it keeps a copy. */
  finals: string[]
  /** Where the chains leading to it start. */
  roots: string[]
  /** Human-readable, e.g. "5 GB". */
  size?: string
  description?: string
  /** Mailboxes only. `last` is absent when OVH knows of no activity. */
  activity?: { last?: string; inactive: boolean; blocked: boolean }
  /** What the mailbox held on `date`, OVH's last measure. */
  usage?: { date: string; messages: number; bytes: number }
  responder?: { message?: string; /** From its dates, which are optional, when the graph was built. */ state: 'upcoming' | 'on' | 'over'; from?: string; to?: string; keepsMail: boolean; copyTo?: string; /** Its mail goes to `copyTo` now, which is then in `to`. */ passesOn: boolean }
  /** Has redirections of its own, whether they apply or not: `to` and `unused` also hold subscribers and where auto-replies pass the mail on. */
  redirects: boolean
  /** Bypassed addresses only: where OVH would redirect its mail, if it got any. */
  unused?: string[]
  /** Mailing lists only. */
  subscribers?: number
}

/** An OVH account and the client to query it. */
export type AccountClient = { account: string; client: OvhClient }

export type MailDomainContents = { accounts: MailAccount[]; redirections: MailRedirection[] } & MailExtras

export type MailDomain = {
  domain: string
  /** The account it is read from. */
  account: string
  /** Every account that can access it. */
  accessibleBy: string[]
  /** Absent as long as nothing is known of it; can be from a previous load, always so next to an `error`. */
  contents?: MailDomainContents
  /** What couldn't be read besides accounts and redirections. */
  unread?: string[]
  error?: string
}

export type MailGraph = {
  /**
   * `known: false`: not loaded yet, or it failed.
   * `mailElsewhere`: the server its mail goes to, when it isn't one of OVH's. What is set at OVH then doesn't apply to it.
   */
  domains: { domain: string; account: string; accessibleBy: string[]; known: boolean; error?: string; mailElsewhere?: string }[]
  addresses: MailAddress[]
  warnings: string[]
  /** Only while loading: how many domains OVH has answered for, out of how many. */
  progress?: { loaded: number; total: number }
}

export const normalize = (email: string) => email.trim().toLowerCase()
export const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1)

/** OVH returns some texts with their UTF-8 bytes read as Latin-1 ("Ã©" for "é"): undone when, and only when, it all decodes. */
export function repairEncoding(text: string): string {
  if (/[^\u0000-\u00ff]/.test(text)) return text
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'latin1'))
  } catch {
    return text
  }
}

/** The main server handling a domain's mail when none of them is OVH's. Without any MX, there is no "elsewhere" either. */
function mailElsewhere(contents: MailDomainContents | undefined): string | undefined {
  const hosts = (contents?.mxHosts ?? []).map((host) => host.trim().split(/\s+/).at(-1)!.replace(/\.$/, '').toLowerCase())
  return hosts.some((host) => /(^|\.)(ovh\.(net|com|ca)|ovhcloud\.com)$/.test(host)) ? undefined : hosts[0]
}

/** Every address reachable from `start` through `next`. Contains `start` itself only if a loop leads back to it. */
function reachable(start: string, next: (email: string) => Iterable<string>): Set<string> {
  const seen = new Set<string>()
  const queue = [...next(start)]
  while (queue.length > 0) {
    const email = queue.pop()!
    if (seen.has(email)) continue
    seen.add(email)
    queue.push(...next(email))
  }
  return seen
}

function responderState({ from, to }: MailResponder, now: number): 'upcoming' | 'on' | 'over' {
  if (from && Date.parse(from) > now) return 'upcoming'
  return to && Date.parse(to) < now ? 'over' : 'on'
}

/** Gathers what each domain holds by address, all normalized, and the edges between them. */
function readContents(domains: MailDomain[], now: number) {
  const mailboxes = new Map<string, MailAccount>()
  const to = new Map<string, Set<string>>()
  const from = new Map<string, Set<string>>()
  const toItself = new Set<string>()
  /** How many subscribers each has. */
  const lists = new Map<string, number>()
  const responders = new Map<string, MailResponder>()
  const passingOn = new Set<string>()
  const redirected = new Set<string>()
  const usages = new Map<string, MailUsage>()
  const bypassed = new Map<string, Set<string>>()
  const add = (edges: Map<string, Set<string>>, a: string, b: string) => edges.set(a, (edges.get(a) ?? new Set()).add(b))
  const link = (source: string, target: string) => {
    const unused = bypassed.get(source)
    if (unused) unused.add(target)
    else {
      add(to, source, target)
      add(from, target, source)
    }
  }

  for (const { domain, contents } of domains) {
    if (!contents) continue
    const { accounts, redirections } = contents
    if (mailElsewhere(contents)) {
      const names = [...Object.keys(contents.subscribers ?? {}), ...(contents.responders ?? []).map((r) => r.account)].map((name) => `${name}@${domain}`)
      for (const email of [...accounts.map((a) => a.email), ...redirections.map((r) => r.from), ...names]) bypassed.set(normalize(email), new Set())
    }
    for (const account of accounts) {
      mailboxes.set(normalize(account.email), account)
      const usage = contents.usages?.[account.accountName]
      if (usage) usages.set(normalize(account.email), usage)
    }
    for (const [name, subscribers] of Object.entries(contents.subscribers ?? {})) {
      const email = normalize(`${name}@${domain}`)
      lists.set(email, subscribers.length)
      for (const subscriber of subscribers.map(normalize)) {
        if (subscriber === email) continue
        link(email, subscriber)
      }
    }
    for (const responder of contents.responders ?? []) {
      const email = normalize(`${responder.account}@${domain}`)
      responders.set(email, responder)
      const target = normalize(responder.copyTo ?? '')
      // While it answers, OVH delivers the mail to that address instead of the mailbox: a redirection in all but name.
      if (responderState(responder, now) !== 'on' || !responder.copy || !target || target === email) continue
      if (!bypassed.has(email)) passingOn.add(email)
      link(email, target)
    }
    for (const redirection of redirections) {
      const [source, target] = [normalize(redirection.from), normalize(redirection.to)]
      // OVH lists a local copy as a redirection to itself (and leaves `localCopy` out): not a loop.
      if (redirection.localCopy || source === target) toItself.add(source)
      if (source === target) continue
      redirected.add(source)
      link(source, target)
    }
  }
  return { mailboxes, to, from, toItself, lists, responders, passingOn, redirected, usages, bypassed }
}

export function buildMailGraph(domains: MailDomain[], warnings: string[] = [], now = Date.now()): MailGraph {
  const { mailboxes, to, from, toItself, lists, responders, passingOn, redirected, usages, bypassed } = readContents(domains, now)
  const managed = new Map(domains.map((d) => [d.domain.toLowerCase(), d]))
  const next = (email: string) => to.get(email) ?? []
  const previous = (email: string) => from.get(email) ?? []
  const keepsCopy = (email: string) => to.has(email) && toItself.has(email) && mailboxes.has(email)

  const kindOf = (email: string): MailAddressKind => {
    if (bypassed.has(email)) return 'bypassed'
    if (mailboxes.has(email)) return 'mailbox'
    if (redirected.has(email) || toItself.has(email)) return 'alias'
    if (lists.has(email)) return 'list'
    if (responders.has(email)) return 'responder'
    const domain = managed.get(domainOf(email))
    if (!domain || mailElsewhere(domain.contents)) return 'external'
    return domain.contents ? 'missing' : 'unknown'
  }

  const addresses = [...new Set([...bypassed.keys(), ...mailboxes.keys(), ...lists.keys(), ...responders.keys(), ...toItself, ...to.keys(), ...from.keys()])].sort().map((email): MailAddress => {
    const downstream = reachable(email, next)
    const upstream = reachable(email, previous)
    const mailbox = mailboxes.get(email)
    const usage = usages.get(email)
    const responder = responders.get(email)
    const subscribers = lists.get(email)
    return {
      email,
      domain: domainOf(email),
      kind: kindOf(email),
      redirects: redirected.has(email),
      keepsCopy: keepsCopy(email),
      copyWithoutMailbox: toItself.has(email) && !mailbox && !bypassed.has(email),
      loop: downstream.has(email),
      to: [...next(email)].sort(),
      from: [...previous(email)].sort(),
      finals: [...new Set([...downstream, email])].filter((e) => keepsCopy(e) || (e !== email && !to.has(e))).sort(),
      roots: [...upstream].filter((e) => !from.has(e)).sort(),
      ...(mailbox ? { size: formatBytes(mailbox.size), description: mailbox.description || undefined } : {}),
      ...(mailbox?.isInactive === undefined ? {} : { activity: { last: mailbox.lastLogin ?? undefined, inactive: mailbox.isInactive, blocked: mailbox.isBlocked ?? false } }),
      ...(usage ? { usage: { date: usage.date, messages: usage.emailCount, bytes: usage.quota } } : {}),
      ...(responder ? { responder: { message: repairEncoding(responder.content ?? '').trim() || undefined, state: responderState(responder, now), from: responder.from ?? undefined, to: responder.to ?? undefined, keepsMail: responder.copy, copyTo: responder.copyTo ? normalize(responder.copyTo) : undefined, passesOn: passingOn.has(email) } } : {}),
      ...(bypassed.has(email) ? { unused: [...bypassed.get(email)!].sort() } : {}),
      ...(subscribers === undefined ? {} : { subscribers }),
    }
  })

  return {
    domains: domains
      .map(({ domain, account, accessibleBy, contents, error }) => {
        const elsewhere = mailElsewhere(contents)
        return { domain, account, accessibleBy, known: contents !== undefined, ...(error === undefined ? {} : { error }), ...(elsewhere ? { mailElsewhere: elsewhere } : {}) }
      })
      .sort((a, b) => a.domain.localeCompare(b.domain)),
    addresses,
    warnings,
  }
}

export type MailGraphLoader = {
  /** What is known so far. */
  graph: () => MailGraph
  /**
   * Reads everything (again) from OVH. Resolves once the domains are listed;
   * their contents then keep coming, domain by domain, until `finished`
   * (which never rejects: failures are warnings in the graph).
   * Rejects, leaving the graph as it was, when no account can be listed.
   * While a load is running, returns that one instead of starting another.
   */
  start: () => Promise<{ finished: Promise<void> }>
  /** The account a domain is read from, in lower case, and so changed through. */
  ownerOf: (domain: string) => AccountClient | undefined
  /** Reads a single domain again, from the same account. Never rejects either. */
  reload: (domain: string) => Promise<void>
}

export type MailGraphLoaderOptions = {
  /** Domain → account: which one to ask first for a domain several can access. */
  domainCache?: Record<string, string>
  /** What each domain of an account held last time, shown until OVH answers. */
  cached?: (account: string) => Map<string, MailDomainContents>
  /** Called with each domain OVH has just answered for. */
  store?: (account: string, domain: string, contents: MailDomainContents) => void
}

const lastKnown = (contents: MailDomainContents | undefined) => (contents ? ', showing what was last known' : '')

/** Loads every mail domain of the given OVH accounts. One account or domain failing only yields a warning, and what was last known of it stays. */
export function createMailGraphLoader(clients: AccountClient[], { domainCache = {}, cached = () => new Map(), store = () => {} }: MailGraphLoaderOptions = {}): MailGraphLoader {
  let domains = new Map<string, MailDomain>()
  let failedAccounts = new Map<string, string>()
  let storeError: string | undefined
  let built: MailGraph | undefined
  let running: Promise<{ finished: Promise<void> }> | undefined
  let loaded = 0
  /** The last read started for each domain: an older one that ends after it would bring back what has changed since. */
  const lastRead = new Map<string, symbol>()

  async function begin(): Promise<{ finished: Promise<void> }> {
    loaded = 0
    const { owners, failed } = await listOwners()
    const caches = new Map(clients.map(({ account }) => [account, cached(account)]))
    const known = domains
    failedAccounts = failed
    storeError = undefined
    // An account that couldn't be listed still has access to what it had access to.
    const stillAccessible = (domain: string) => [...failed.keys()].filter((account) => known.get(domain)?.accessibleBy.includes(account) || caches.get(account)!.has(domain))

    domains = new Map(
      [...owners].map(([domain, candidates]) => {
        const last = candidates.map(({ account }) => ({ account, contents: caches.get(account)!.get(domain) })).find((c) => c.contents)
        return [domain, { domain, account: candidates[0]!.account, ...last, ...known.get(domain), accessibleBy: [...candidates.map((c) => c.account), ...stillAccessible(domain)], error: undefined, unread: undefined }]
      }),
    )
    // Its domains stay too: without them, chains would seem to stop where they don't.
    for (const [account, error] of failed) {
      const kept = [...[...known.values()].filter((d) => d.accessibleBy.includes(account)), ...[...caches.get(account)!].map(([domain, contents]) => ({ domain, contents }))]
      for (const domain of kept) if (!domains.has(domain.domain)) domains.set(domain.domain, { ...domain, account, accessibleBy: stillAccessible(domain.domain), unread: undefined, error })
    }
    built = undefined

    const finished = Promise.all([...owners].map(loadOne)).then(() => {
      running = undefined
    })
    return { finished }
  }

  async function loadOne([domain, candidates]: [string, AccountClient[]]): Promise<void> {
    await readDomain(domain, candidates)
    loaded++
    built = undefined
  }

  async function readDomain(domain: string, candidates: AccountClient[]): Promise<void> {
    const read = Symbol()
    lastRead.set(domain, read)
    const last = { ...domains.get(domain)!, error: undefined, unread: undefined }
    const answer = await loadMailDomain(domain, candidates, last.contents)
    if (lastRead.get(domain) !== read) return
    domains.set(domain, { ...last, ...answer })
    built = undefined
    if ('error' in answer) return
    try {
      store(answer.account, domain, answer.contents)
    } catch (e) {
      storeError = toOvhtoolError(e).message
    }
  }

  const findDomain = (name: string) => [...domains.values()].find(({ domain }) => domain.toLowerCase() === name)
  function ownerOf(name: string): AccountClient | undefined {
    const domain = findDomain(name)
    return domain && clients.find(({ account }) => account === domain.account)
  }

  async function listOwners(): Promise<{ owners: Map<string, AccountClient[]>; failed: Map<string, string> }> {
    const listings = await Promise.allSettled(clients.map(({ client }) => listMailDomains(client)))
    const failure = listings.find((l) => l.status === 'rejected')
    if (failure && listings.every((l) => l.status === 'rejected')) throw failure.reason

    // Several accounts can have access to the same domain: it's loaded once.
    const owners = new Map<string, AccountClient[]>()
    const failed = new Map<string, string>()
    listings.forEach((listing, i) => {
      const owner = clients[i]!
      if (listing.status === 'rejected') failed.set(owner.account, toOvhtoolError(listing.reason).message)
      else for (const domain of listing.value) owners.set(domain, [...(owners.get(domain) ?? []), owner])
    })
    for (const [domain, candidates] of owners) {
      const isPreferred = (c: AccountClient) => c.account === domainCache[domain]
      owners.set(domain, [...candidates.filter(isPreferred), ...candidates.filter((c) => !isPreferred(c))])
    }
    return { owners, failed }
  }

  function warnings(): string[] {
    const all = [...domains.values()]
    return [
      ...[...failedAccounts].map(([account, error]) => `Account "${account}" could not be read${lastKnown(all.find((d) => d.account === account)?.contents)}: ${error}`),
      ...all.filter((d) => d.error !== undefined && !failedAccounts.has(d.account)).map((d) => `Domain "${d.domain}" could not be loaded${lastKnown(d.contents)}: ${d.error}`),
      ...all.filter((d) => d.unread?.length).map((d) => `Domain "${d.domain}": could not read its ${d.unread!.join(', ')}. What is shown of it may be incomplete or out of date.`),
      ...(storeError === undefined ? [] : [`The addresses could not be saved for next time: ${storeError}`]),
    ]
  }

  return {
    graph: () => {
      built ??= buildMailGraph([...domains.values()], warnings())
      // Domains of a failed account aren't being read.
      const total = [...domains.values()].filter((d) => !failedAccounts.has(d.account)).length
      return running ? { ...built, progress: { loaded, total } } : built
    },
    start: () => {
      running ??= begin().catch((error: unknown) => {
        running = undefined
        throw error
      })
      return running
    },
    ownerOf,
    reload: async (name) => {
      const owner = ownerOf(name)
      if (owner) await readDomain(findDomain(name)!.domain, [owner])
    },
  }
}

async function loadMailDomain(domain: string, candidates: AccountClient[], last?: MailDomainContents): Promise<{ account: string; contents: MailDomainContents; unread: string[] } | { error: string }> {
  let error = ''
  for (const { account, client } of candidates) {
    try {
      const [accounts, redirections] = await Promise.all([listMailAccounts(client, domain), listMailRedirections(client, domain)])
      const { extras, unread } = await loadMailExtras(client, domain, accounts, last)
      return { account, contents: { accounts, redirections, ...extras }, unread }
    } catch (e) {
      error = toOvhtoolError(e).message
    }
  }
  return { error }
}
