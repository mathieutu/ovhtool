import type { OvhClient } from '../ovhClient.ts'
import { toOvhtoolError } from '../errors.ts'
import { formatBytes, listMailAccounts, listMailDomains, type MailAccount } from './mail.ts'
import { listMailRedirections, type MailRedirection } from './mailRedirect.ts'

/**
 * What an address is, as far as OVH's `/email/domain` tells:
 * - `mailbox`: a real mail account (it may also redirect elsewhere);
 * - `alias`: only a redirection, nothing is stored there;
 * - `external`: on a domain none of the loaded accounts manages;
 * - `missing`: on a loaded domain, but neither a mail account nor a redirection;
 * - `unknown`: on a managed domain that isn't loaded (yet, or it failed).
 */
export type MailAddressKind = 'mailbox' | 'alias' | 'external' | 'missing' | 'unknown'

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
}

/** An OVH account and the client to query it. */
export type AccountClient = { account: string; client: OvhClient }

export type MailDomainContents = { accounts: MailAccount[]; redirections: MailRedirection[] }

export type MailDomain = {
  domain: string
  account: string
  /** Absent as long as nothing is known of it; can be from a previous load, always so next to an `error`. */
  contents?: MailDomainContents
  error?: string
}

export type MailGraph = {
  /** `known: false`: not loaded yet, or it failed. */
  domains: { domain: string; account: string; known: boolean; error?: string }[]
  addresses: MailAddress[]
  warnings: string[]
  /** Only while loading: how many domains OVH has answered for, out of how many. */
  progress?: { loaded: number; total: number }
}

const normalize = (email: string) => email.trim().toLowerCase()
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1)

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

export function buildMailGraph(domains: MailDomain[], warnings: string[] = []): MailGraph {
  const mailboxes = new Map<string, MailAccount>()
  const to = new Map<string, Set<string>>()
  const from = new Map<string, Set<string>>()
  const toItself = new Set<string>()
  const link = (edges: Map<string, Set<string>>, a: string, b: string) => edges.set(a, (edges.get(a) ?? new Set()).add(b))

  for (const { contents } of domains) {
    const { accounts, redirections } = contents ?? { accounts: [], redirections: [] }
    for (const account of accounts) mailboxes.set(normalize(account.email), account)
    for (const redirection of redirections) {
      const [source, target] = [normalize(redirection.from), normalize(redirection.to)]
      // OVH lists a local copy as a redirection to itself (and leaves `localCopy` out): not a loop.
      if (redirection.localCopy || source === target) toItself.add(source)
      if (source === target) continue
      link(to, source, target)
      link(from, target, source)
    }
  }

  const managed = new Map(domains.map((d) => [d.domain.toLowerCase(), d]))
  const next = (email: string) => to.get(email) ?? []
  const previous = (email: string) => from.get(email) ?? []
  const keepsCopy = (email: string) => to.has(email) && toItself.has(email) && mailboxes.has(email)

  const kindOf = (email: string): MailAddressKind => {
    if (mailboxes.has(email)) return 'mailbox'
    if (to.has(email) || toItself.has(email)) return 'alias'
    const domain = managed.get(domainOf(email))
    if (!domain) return 'external'
    return domain.contents ? 'missing' : 'unknown'
  }

  const addresses = [...new Set([...mailboxes.keys(), ...toItself, ...to.keys(), ...from.keys()])].sort().map((email): MailAddress => {
    const downstream = reachable(email, next)
    const upstream = reachable(email, previous)
    const mailbox = mailboxes.get(email)
    return {
      email,
      domain: domainOf(email),
      kind: kindOf(email),
      keepsCopy: keepsCopy(email),
      copyWithoutMailbox: toItself.has(email) && !mailbox,
      loop: downstream.has(email),
      to: [...next(email)].sort(),
      from: [...previous(email)].sort(),
      finals: [...new Set([...downstream, email])].filter((e) => keepsCopy(e) || (e !== email && !to.has(e))).sort(),
      roots: [...upstream].filter((e) => !from.has(e)).sort(),
      ...(mailbox ? { size: formatBytes(mailbox.size), description: mailbox.description || undefined } : {}),
    }
  })

  return {
    domains: domains
      .map(({ domain, account, contents, error }) => ({ domain, account, known: contents !== undefined, ...(error === undefined ? {} : { error }) }))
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

  async function begin(): Promise<{ finished: Promise<void> }> {
    loaded = 0
    const { owners, failed } = await listOwners()
    const caches = new Map(clients.map(({ account }) => [account, cached(account)]))
    const known = domains
    failedAccounts = failed
    storeError = undefined

    domains = new Map(
      [...owners].map(([domain, candidates]) => {
        const last = candidates.map(({ account }) => ({ account, contents: caches.get(account)!.get(domain) })).find((c) => c.contents)
        return [domain, { domain, account: candidates[0]!.account, ...last, ...known.get(domain), error: undefined }]
      }),
    )
    // An account that couldn't be listed keeps its domains: without them, chains would seem to stop where they don't.
    for (const [account, error] of failed) {
      const kept = [...[...known.values()].filter((d) => d.account === account), ...[...caches.get(account)!].map(([domain, contents]) => ({ domain, account, contents }))]
      for (const domain of kept) if (!domains.has(domain.domain)) domains.set(domain.domain, { ...domain, error })
    }
    built = undefined

    const finished = Promise.all([...owners].map(loadOne)).then(() => {
      running = undefined
    })
    return { finished }
  }

  async function loadOne([domain, candidates]: [string, AccountClient[]]): Promise<void> {
    const answer = await loadMailDomain(domain, candidates)
    domains.set(domain, 'contents' in answer ? { domain, ...answer } : { ...domains.get(domain)!, error: answer.error })
    if ('contents' in answer) {
      try {
        store(answer.account, domain, answer.contents)
      } catch (e) {
        storeError = toOvhtoolError(e).message
      }
    }
    loaded++
    built = undefined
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
  }
}

async function loadMailDomain(domain: string, candidates: AccountClient[]): Promise<{ account: string; contents: MailDomainContents } | { error: string }> {
  let error = ''
  for (const { account, client } of candidates) {
    try {
      const [accounts, redirections] = await Promise.all([listMailAccounts(client, domain), listMailRedirections(client, domain)])
      return { account, contents: { accounts, redirections } }
    } catch (e) {
      error = toOvhtoolError(e).message
    }
  }
  return { error }
}
