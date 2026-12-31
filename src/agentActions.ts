// Agent-mode command orchestration: flag-driven, never prompts, no Ink/React
// involvement whatsoever — this is what runs under --json or off a TTY (and,
// for `mail graph` only, on one too: ADR-0015).

import { assertNotConflictingFlags, filterRows, toMarkdownTable, yesNo } from './cliPure.ts'
import { fullDomain, ensureEmailDomain } from './cliPure.ts'
import { copyToClipboard } from './clipboard.ts'
import type { MailExtras } from './commands/mailExtras.ts'
import { ENDPOINTS, type Config, type Endpoint, loadConfig, saveConfig, requireProfile, withCachedAccount, getCachedTable, withCachedTable, mailTableKeys } from './config.ts'
import { createOvhClient, createBootstrapOvhClient, limitConcurrency, type OvhClient } from './ovhClient.ts'
import { resolveAccount, type ResolvedAccount } from './accountResolver.ts'
import { ApiError, ValidationError, toOvhtoolError } from './errors.ts'
import { type ActionDiff, isNoop } from './diff.ts'

import {
  DNS_RECORD_TYPES,
  type DnsRecord,
  type DnsRecordType,
  type AddDnsRecordParams,
  type UpdateDnsRecordParams,
  assertValidRecordType,
  parseTtl,
  listDnsRecords,
  fetchDnsRecord,
  prepareAddDnsRecord,
  applyAddDnsRecord,
  prepareUpdateDnsRecord,
  applyUpdateDnsRecord,
  prepareDeleteDnsRecord,
  applyDeleteDnsRecord,
} from './commands/dns.ts'

import {
  type MailAccount,
  type CreateMailAccountParams,
  listMailAccounts,
  fetchMailAccount,
  prepareCreateMailAccount,
  applyCreateMailAccount,
  prepareDeleteMailAccount,
  applyDeleteMailAccount,
  preparePasswdMailAccount,
  applyChangeMailPassword,
  parseMailSizeMb,
  formatBytes,
} from './commands/mail.ts'

import {
  type MailRedirection,
  type AddMailRedirectionParams,
  listMailRedirections,
  fetchMailRedirection,
  prepareAddMailRedirection,
  applyAddMailRedirection,
  prepareRemoveMailRedirection,
  applyRemoveMailRedirection,
} from './commands/mailRedirect.ts'

import { type MailDomainContents, type MailGraph, createMailGraphLoader } from './commands/mailGraph.ts'
import { serveMailGraph } from './web/mailGraphServer.ts'

import { isStillProcessing } from './commands/pollUntil.ts'
import { type MutationOptions, isAccessDenied, preparePasswdHosting } from './commands/hostingTask.ts'

import {
  type AttachDomainParams,
  type UpdateAttachedDomainParams,
  SSL_DNS_WARNING,
  domainWarnings,
  checkHostingAccess,
  listHostings,
  listHostingNamesForDomain,
  formatUsage,
  listAttachedDomains,
  fetchAttachedDomain,
  prepareAttachDomain,
  applyAttachDomain,
  prepareUpdateAttachedDomain,
  applyUpdateAttachedDomain,
  prepareDetachDomain,
  applyDetachDomain,
} from './commands/hosting.ts'

import {
  fetchSslStatus,
  prepareCreateCertificate,
  prepareRegenerateCertificate,
  applyCreateCertificate,
  applyRegenerateCertificate,
  describeCertificate,
  dnsStatusRows,
  sslReportRows,
} from './commands/hostingSsl.ts'

import {
  type CreateFtpUserParams,
  parseSshState,
  listFtpUsers,
  fetchFtpUser,
  prepareCreateFtpUser,
  applyCreateFtpUser,
  prepareDeleteFtpUser,
  applyDeleteFtpUser,
  applyChangeFtpPassword,
} from './commands/hostingFtp.ts'

import {
  type CreateDatabaseParams,
  DEFAULT_DATABASE_TYPE,
  listDatabases,
  fetchDatabase,
  listDatabaseCapabilities,
  pickCapability,
  prepareCreateDatabase,
  applyCreateDatabase,
  prepareDeleteDatabase,
  applyDeleteDatabase,
  applyChangeDatabasePassword,
} from './commands/hostingDatabase.ts'

import { type AccountSummary, listAccounts, setDefaultAccount, removeAccount, forgetDomain, checkDomainAccess, whoami } from './commands/accounts.ts'

import { requestCredential, buildProfile, reusableAppCredentials } from './commands/auth.ts'

export type Opts = Record<string, any>

export type Output = { json: boolean; write: (data: unknown) => void; log: (text: string) => void; /** Out-of-band (stderr), so it never corrupts --json output. */ warn: (text: string) => void }

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function requireValue(value: string | undefined, flagName: string): string {
  if (value !== undefined && value !== '') return value
  throw new ValidationError(`${flagName} is required.`, 'missing_option')
}

function requireArg(value: string | undefined, argLabel: string): string {
  if (value !== undefined && value !== '') return value
  throw new ValidationError(`The <${argLabel}> argument is required.`, 'missing_argument')
}

function parseRequiredInt(value: string, flagName: string): number {
  const parsed = parseInt(value, 10)
  if (Number.isNaN(parsed)) {
    throw new ValidationError(`${flagName} must be a number, got "${value}".`, 'invalid_option')
  }
  return parsed
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
}

async function acquirePassword(passwordStdin: boolean): Promise<string> {
  if (!passwordStdin) {
    throw new ValidationError('Password required: use --password-stdin in agent mode.', 'password_required')
  }
  return readStdin()
}

function resolveRecordType(optionType: string | undefined): DnsRecordType {
  if (!optionType) {
    throw new ValidationError(`--type is required (possible values: ${DNS_RECORD_TYPES.join(', ')})`, 'missing_type')
  }
  assertValidRecordType(optionType)
  return optionType
}

type Picked = { target: string; resolved: ResolvedAccount; client: OvhClient }

/** Resolves which account manages `value` (explicit --account > cache > probing every profile), caching a single match. */
async function pickTarget(value: string | undefined, argLabel: string, explicitAccount: string | undefined, checkAccess: (client: OvhClient, target: string) => Promise<boolean>): Promise<Picked> {
  const config = loadConfig()
  const target = requireArg(value, argLabel)
  const resolved = await resolveAccount({
    config,
    domain: target,
    explicitAccount,
    mode: 'agent',
    checkAccess: (name) => checkAccess(createOvhClient(requireProfile(config, name)), target),
    promptSelect: () => {
      throw new ValidationError('Unreachable in agent mode.', 'unreachable')
    },
  })
  if (resolved.shouldCache) {
    saveConfig(withCachedAccount(config, target, resolved.name))
  }
  return { target, resolved, client: createOvhClient(resolved.profile) }
}

async function pickDomainArg(value: string | undefined, argLabel: string, explicitAccount: string | undefined): Promise<{ domain: string; resolved: ResolvedAccount; client: OvhClient }> {
  const { target, ...picked } = await pickTarget(value, argLabel, explicitAccount, checkDomainAccess)
  return { domain: target, ...picked }
}

async function resolveDnsRecord(client: OvhClient, zone: string, value: string | undefined): Promise<DnsRecord> {
  return fetchDnsRecord(client, zone, parseRequiredInt(requireValue(value, '--id'), '--id'))
}

async function resolveMailAccountName(value: string | undefined): Promise<string> {
  return requireValue(value, '--account-name')
}

async function resolveMailRedirection(client: OvhClient, domain: string, value: string | undefined): Promise<MailRedirection> {
  return fetchMailRedirection(client, domain, requireValue(value, '--id'))
}

// ---------------------------------------------------------------------------
// Diff / confirmation (agent mode: --yes or --dry-run only, never a prompt)
// ---------------------------------------------------------------------------

type ActionOutcome<T> = { applied: boolean; cancelled: boolean; diff: ActionDiff; result?: T }

async function confirmAndApply<T>(flags: { yes: boolean; dryRun: boolean }, diff: ActionDiff, apply: () => Promise<T>): Promise<ActionOutcome<T>> {
  assertNotConflictingFlags(flags.yes, flags.dryRun)

  if (isNoop(diff)) return { applied: false, cancelled: false, diff }
  if (flags.dryRun) return { applied: false, cancelled: false, diff }
  if (flags.yes) {
    const result = await apply()
    return { applied: true, cancelled: false, diff, result }
  }
  throw new ValidationError(
    'Confirmation required before applying this change: add --dry-run to preview the diff first (recommended), or --yes to apply it directly.',
    'confirmation_required',
  )
}

/** `warnings`: what the change implies beyond its diff — in --json they're a field of the result, only there when there is something to say. */
function outputActionOutcome(out: Output, accountName: string, outcome: ActionOutcome<unknown>, warnings: string[] = []): void {
  if (out.json) {
    out.write({ account: accountName, applied: outcome.applied, cancelled: outcome.cancelled, diff: outcome.diff, ...(warnings.length > 0 ? { warnings } : {}), result: outcome.result })
    return
  }
  if (isNoop(outcome.diff)) out.log('No change.')
  else if (outcome.applied && isStillProcessing(outcome.result)) out.log(`Accepted, but OVH is still processing it${outcome.result.taskId === undefined ? '' : ` (task #${outcome.result.taskId})`}.`)
  else if (outcome.applied) out.log('Applied.')
  else out.log('(dry-run) No change applied.')
}

// ---------------------------------------------------------------------------
// List presentation (json / --copy / plain Markdown table — never the interactive table)
// ---------------------------------------------------------------------------

type ListPresentation<T> = {
  header: string[]
  row: (item: T) => (string | number)[]
  searchFields: (item: T) => (string | number)[]
}

async function presentList<T>(out: Output, items: T[], o: Opts, presentation: ListPresentation<T>): Promise<void> {
  const filtered = filterRows(items, o.search, presentation.searchFields)

  if (out.json) {
    out.write(filtered)
    return
  }
  if (o.copy) {
    await copyToClipboard(toMarkdownTable(presentation.header, filtered.map(presentation.row)))
    out.log(`(${filtered.length} row(s) copied to clipboard)`)
    return
  }
  out.log(toMarkdownTable(presentation.header, filtered.map(presentation.row)))
}

// ---------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------

export async function dnsList(out: Output, zone: string | undefined, o: Opts): Promise<void> {
  if (o.type) assertValidRecordType(o.type)
  const picked = await pickDomainArg(zone, 'zone', o.account)
  const { client } = picked
  const records = await listDnsRecords(client, picked.domain, o.type as DnsRecordType | undefined)

  await presentList(out, records, o, {
    header: ['id', 'type', 'domain', 'target', 'ttl'],
    row: (r) => [r.id, r.fieldType, fullDomain(picked.domain, r.subDomain), r.target, r.ttl],
    searchFields: (r) => [r.id, r.fieldType, fullDomain(picked.domain, r.subDomain), r.target],
  })
}

export async function dnsAdd(out: Output, zone: string | undefined, o: Opts): Promise<void> {
  const ttl = o.ttl === undefined ? undefined : parseTtl(o.ttl)
  const picked = await pickDomainArg(zone, 'zone', o.account)
  const { client } = picked
  const fieldType = resolveRecordType(o.type)
  const subDomain = requireValue(o.subdomain, '--subdomain')
  const target = requireValue(o.value, '--value')
  const params: AddDnsRecordParams = { zone: picked.domain, subDomain, target, fieldType, ttl }
  const diff = prepareAddDnsRecord(params)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun: Boolean(o.dryRun) }, diff, () => applyAddDnsRecord(client, params))
  outputActionOutcome(out, picked.resolved.name, outcome)
}

export async function dnsUpdate(out: Output, zone: string | undefined, o: Opts): Promise<void> {
  if (o.value === undefined && o.subdomain === undefined && o.ttl === undefined) {
    throw new ValidationError('At least one of --value, --subdomain or --ttl is required.', 'nothing_to_update')
  }
  const ttl = o.ttl === undefined ? undefined : parseTtl(o.ttl)
  const picked = await pickDomainArg(zone, 'zone', o.account)
  const { client } = picked
  const before = await resolveDnsRecord(client, picked.domain, o.id)
  const params: UpdateDnsRecordParams = { zone: picked.domain, id: before.id, subDomain: o.subdomain, target: o.value, ttl }
  const diff = prepareUpdateDnsRecord(before, params)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun: Boolean(o.dryRun) }, diff, () => applyUpdateDnsRecord(client, params))
  outputActionOutcome(out, picked.resolved.name, outcome)
}

export async function dnsDelete(out: Output, zone: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(zone, 'zone', o.account)
  const { client } = picked
  const before = await resolveDnsRecord(client, picked.domain, o.id)
  const diff = prepareDeleteDnsRecord(before)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun: Boolean(o.dryRun) }, diff, () => applyDeleteDnsRecord(client, picked.domain, before.id))
  outputActionOutcome(out, picked.resolved.name, outcome)
}

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------

export async function mailList(out: Output, domain: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(domain, 'domain', o.account)
  const { client } = picked
  const accounts = await listMailAccounts(client, picked.domain)

  await presentList(out, accounts, o, {
    header: ['accountName', 'email', 'size', 'description'],
    row: (a) => [a.accountName, a.email, formatBytes(a.size), a.description || ''],
    searchFields: (a) => [a.accountName, a.email, a.description || ''],
  })
}

/**
 * `mail graph`: every mail domain of every account (or of --account), since a
 * chain of redirections can cross domains and accounts. --json prints the
 * complete graph and returns; otherwise it is served to a browser until
 * Ctrl+C, starting from the table cache (ADR-0009) while OVH answers.
 */
export async function mailGraph(out: Output, domain: string | undefined, o: Opts, openUrl: (url: string) => Promise<unknown>): Promise<void> {
  const port = o.port === undefined ? undefined : parsePort(o.port)
  const config = loadConfig()
  const accountNames = o.account ? [o.account as string] : Object.keys(config.profiles)
  if (accountNames.length === 0) {
    throw new ValidationError('No account configured. Run "ovhtool auth setup --account <name>".', 'no_account_configured')
  }
  const clients = accountNames.map((account) => ({ account, client: limitConcurrency(createOvhClient(requireProfile(config, account)), 40) }))
  const loader = createMailGraphLoader(clients, { domainCache: config.domainCache, ...(out.json ? {} : { cached: (account) => cachedMailDomains(loadConfig(), account), store: cacheMailDomain }) })

  const { finished } = await loader.start()
  const selected = domain?.toLowerCase()
  if (selected !== undefined && !loader.graph().domains.some((d) => d.domain.toLowerCase() === selected)) {
    // An account that didn't answer may well be the one managing it.
    const { warnings } = loader.graph()
    if (warnings.length > 0) throw new ApiError(`Mail domain "${domain}" not found.\n${warnings.join('\n')}`, 'account_unavailable')
    throw new ValidationError(`No known account has access to mail domain "${domain}".`, 'no_account_found')
  }

  if (out.json) {
    await finished
    const graph = loader.graph()
    for (const warning of graph.warnings) out.warn(warning)
    const scoped: MailGraph = selected === undefined ? graph : { ...graph, domains: graph.domains.filter((d) => d.domain.toLowerCase() === selected), addresses: graph.addresses.filter((a) => a.domain === selected) }
    out.write(scoped)
    return
  }

  const served = await serveMailGraph(loader, port)
  // In the fragment, the token never reaches a server log or a Referer. The page takes it off the address bar at once.
  const url = `${served.url}#${new URLSearchParams({ ...(selected === undefined ? {} : { domain: selected }), token: served.token })}`
  out.log(`Mail graph: ${url}\nThe page fills in while OVH answers. This link allows changes: keep it to yourself. Press Ctrl+C to stop.`)
  if (o.open !== false) await openUrl(url).catch(() => {})

  await finished
  const { domains, warnings } = loader.graph()
  for (const warning of warnings) out.warn(warning)
  out.log(`${domains.filter((d) => d.error === undefined).length} of ${domains.length} domain(s) loaded.`)
}

function cachedMailDomains(config: Config, account: string): Map<string, MailDomainContents> {
  const prefix = mailTableKeys(account, '').accounts
  const domains = Object.keys(config.tableCache).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
  return new Map(
    domains.flatMap((domain): [string, MailDomainContents][] => {
      const keys = mailTableKeys(account, domain)
      const accounts = getCachedTable<MailAccount[]>(config, keys.accounts)
      const redirections = getCachedTable<MailRedirection[]>(config, keys.redirections)
      return accounts && redirections ? [[domain, { accounts, redirections, ...getCachedTable<MailExtras>(config, keys.extras) }]] : []
    }),
  )
}

function cacheMailDomain(account: string, domain: string, { accounts, redirections, ...extras }: MailDomainContents): void {
  const keys = mailTableKeys(account, domain)
  // Read again each time: another ovhtool may have changed the config meanwhile.
  const withContents = withCachedTable(withCachedTable(loadConfig(), keys.accounts, accounts), keys.redirections, redirections)
  saveConfig(withCachedTable(withContents, keys.extras, extras))
}

function parsePort(raw: string): number {
  const port = Number(raw)
  if (!/^\d+$/.test(raw) || port > 65535) throw new ValidationError(`--port must be between 0 and 65535, got "${raw}".`, 'invalid_option')
  return port
}

export async function mailCreate(out: Output, domain: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(domain, 'domain', o.account)
  const { client } = picked
  const accountName = requireValue(o.accountName, '--account-name')
  const dryRun = Boolean(o.dryRun)
  const password = dryRun ? '' : await acquirePassword(Boolean(o.passwordStdin))
  const params: CreateMailAccountParams = { domain: picked.domain, accountName, password, size: o.size === undefined ? undefined : parseMailSizeMb(o.size), description: o.description }
  const diff = prepareCreateMailAccount(params)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun }, diff, () => applyCreateMailAccount(client, params))
  outputActionOutcome(out, picked.resolved.name, outcome)
}

export async function mailDelete(out: Output, domain: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(domain, 'domain', o.account)
  const { client } = picked
  const accountName = await resolveMailAccountName(o.accountName)
  const before = await fetchMailAccount(client, picked.domain, accountName)
  const diff = prepareDeleteMailAccount(before)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun: Boolean(o.dryRun) }, diff, () => applyDeleteMailAccount(client, picked.domain, accountName))
  outputActionOutcome(out, picked.resolved.name, outcome)
}

export async function mailPasswd(out: Output, domain: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(domain, 'domain', o.account)
  const { client } = picked
  const accountName = await resolveMailAccountName(o.accountName)
  const dryRun = Boolean(o.dryRun)
  const newPassword = dryRun ? '' : await acquirePassword(Boolean(o.passwordStdin))
  const diff = preparePasswdMailAccount()
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun }, diff, () =>
    applyChangeMailPassword(client, { domain: picked.domain, accountName, password: newPassword }),
  )
  outputActionOutcome(out, picked.resolved.name, outcome)
}

// ---------------------------------------------------------------------------
// Mail redirections
// ---------------------------------------------------------------------------

export async function mailRedirectList(out: Output, domain: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(domain, 'domain', o.account)
  const { client } = picked
  const redirections = await listMailRedirections(client, picked.domain, o.from)

  await presentList(out, redirections, o, {
    header: ['id', 'from', 'to'],
    row: (r) => [r.id, r.from, r.to],
    searchFields: (r) => [r.id, r.from, r.to],
  })
}

export async function mailRedirectAdd(out: Output, domain: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(domain, 'domain', o.account)
  const { client } = picked
  const from = ensureEmailDomain(requireValue(o.from, '--from'), picked.domain)
  const to = ensureEmailDomain(requireValue(o.to, '--to'), from.slice(from.lastIndexOf('@') + 1))
  const params: AddMailRedirectionParams = { domain: picked.domain, from, to }
  const diff = prepareAddMailRedirection(params)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun: Boolean(o.dryRun) }, diff, () => applyAddMailRedirection(client, params))
  outputActionOutcome(out, picked.resolved.name, outcome)
}

export async function mailRedirectRemove(out: Output, domain: string | undefined, o: Opts): Promise<void> {
  const picked = await pickDomainArg(domain, 'domain', o.account)
  const { client } = picked
  const before = await resolveMailRedirection(client, picked.domain, o.id)
  const diff = prepareRemoveMailRedirection(before)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun: Boolean(o.dryRun) }, diff, () =>
    applyRemoveMailRedirection(client, picked.domain, before.id),
  )
  outputActionOutcome(out, picked.resolved.name, outcome)
}

// ---------------------------------------------------------------------------
// Hosting
// ---------------------------------------------------------------------------

async function pickHostingArg(value: string | undefined, explicitAccount: string | undefined): Promise<{ serviceName: string; account: string; client: OvhClient }> {
  const { target, resolved, client } = await pickTarget(value, 'serviceName', explicitAccount, checkHostingAccess)
  return { serviceName: target, account: resolved.name, client }
}

function logWarnings(out: Output, warnings: string[]): void {
  if (!out.json) for (const warning of warnings) out.log(`Warning: ${warning}`)
}

/** Waiting is the default; commander turns `--no-wait` into `wait: false`. */
const mutationOptions = (o: Opts): MutationOptions => ({ wait: o.wait !== false })

/** The confirm → apply → report tail every hosting mutation shares. */
async function runHostingMutation(out: Output, o: Opts, account: string, diff: ActionDiff, warnings: string[], apply: (options: MutationOptions) => Promise<unknown>): Promise<void> {
  const relevant = isNoop(diff) ? [] : warnings
  logWarnings(out, relevant)
  const outcome = await confirmAndApply({ yes: Boolean(o.yes), dryRun: Boolean(o.dryRun) }, diff, () => apply(mutationOptions(o)))
  outputActionOutcome(out, account, outcome, relevant)
}

export async function hostingList(out: Output, o: Opts): Promise<void> {
  const config = loadConfig()
  const accountNames = o.account ? [o.account] : Object.keys(config.profiles)
  if (accountNames.length === 0) {
    throw new ValidationError('No account configured. Run "ovhtool auth setup --account <name>".', 'no_account_configured')
  }
  const perAccount = await Promise.allSettled(
    accountNames.map(async (account) => {
      const client = createOvhClient(requireProfile(config, account))
      if (o.domain) {
        const names = await listHostingNamesForDomain(client, o.domain)
        const all = await listHostings(client)
        return all.filter((h) => names.includes(h.serviceName)).map((h) => ({ account, ...h }))
      }
      return (await listHostings(client)).map((h) => ({ account, ...h }))
    }),
  )

  // One account whose key isn't granted `/hosting/*` yet mustn't hide the others' hostings; anything else, or no account at all getting through, is a real failure.
  const failures = perAccount.flatMap((r, i) => (r.status === 'rejected' ? [{ account: accountNames[i]!, reason: r.reason as unknown }] : []))
  const blocking = failures.find((f) => !isAccessDenied(f.reason)) ?? (failures.length === accountNames.length ? failures[0] : undefined)
  if (blocking) throw blocking.reason
  for (const f of failures) out.warn(`Account "${f.account}" skipped: ${toOvhtoolError(f.reason).message}`)

  await presentList(out, perAccount.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])), o, {
    header: ['account', 'serviceName', 'offer', 'datacenter', 'state', 'usage'],
    row: (h) => [h.account, h.serviceName, h.offer, h.datacenter, h.state, formatUsage(h.quotaUsed, h.quotaSize)],
    searchFields: (h) => [h.account, h.serviceName, h.offer, h.datacenter, h.state],
  })
}

export async function hostingDomainList(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, client } = await pickHostingArg(service, o.account)
  const domains = await listAttachedDomains(client, serviceName)

  await presentList(out, domains, o, {
    header: ['domain', 'path', 'ssl', 'cdn', 'status'],
    row: (d) => [d.domain, d.path, yesNo(d.ssl), d.cdn, d.status ?? ''],
    searchFields: (d) => [d.domain, d.path],
  })
}

export async function hostingDomainAdd(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const params: AttachDomainParams = { serviceName, domain: requireValue(o.domain, '--domain'), path: requireValue(o.path, '--path'), ssl: o.ssl, cdn: o.cdn, dns: o.dns }
  const diff = prepareAttachDomain(params)
  await runHostingMutation(out, o, account, diff, domainWarnings(params), (options) => applyAttachDomain(client, params, options))
}

export async function hostingDomainUpdate(out: Output, service: string | undefined, o: Opts): Promise<void> {
  if (o.path === undefined && o.ssl === undefined && o.cdn === undefined) {
    throw new ValidationError('At least one of --path, --ssl/--no-ssl or --cdn/--no-cdn is required.', 'nothing_to_update')
  }
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const before = await fetchAttachedDomain(client, serviceName, requireValue(o.domain, '--domain'))
  const params: UpdateAttachedDomainParams = { serviceName, domain: before.domain, path: o.path, ssl: o.ssl, cdn: o.cdn, dns: o.dns }
  const diff = prepareUpdateAttachedDomain(before, params)
  await runHostingMutation(out, o, account, diff, domainWarnings({ ssl: params.ssl && !before.ssl, dns: params.dns }), (options) => applyUpdateAttachedDomain(client, params, options))
}

export async function hostingDomainRemove(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const before = await fetchAttachedDomain(client, serviceName, requireValue(o.domain, '--domain'))
  const diff = prepareDetachDomain(before)
  await runHostingMutation(out, o, account, diff, domainWarnings({ dns: o.dns }), (options) => applyDetachDomain(client, { serviceName, domain: before.domain, dns: o.dns }, options))
}

export async function hostingSslStatus(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const status = await fetchSslStatus(client, serviceName, requireValue(o.domain, '--domain'))
  if (out.json) {
    out.write({ account, ...status })
    return
  }
  out.log(`SSL enabled: ${yesNo(status.ssl)}`)
  out.log(`Certificate: ${describeCertificate(status.certificate)}`)
  out.log(toMarkdownTable(['record', 'type', 'configured', 'OVH IP'], dnsStatusRows(status.dns)))
  if (status.report) out.log(toMarkdownTable(['validation step', 'status'], sslReportRows(status.report)))
}

export async function hostingSslCreate(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const status = await fetchSslStatus(client, serviceName, requireValue(o.domain, '--domain'))
  const diff = prepareCreateCertificate(status)
  await runHostingMutation(out, o, account, diff, [SSL_DNS_WARNING], (options) => applyCreateCertificate(client, serviceName, status.domain, options))
}

export async function hostingSslRegenerate(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const status = await fetchSslStatus(client, serviceName, requireValue(o.domain, '--domain'))
  const diff = prepareRegenerateCertificate(status)
  await runHostingMutation(out, o, account, diff, [SSL_DNS_WARNING], (options) => applyRegenerateCertificate(client, serviceName, status.domain, options))
}

export async function hostingFtpList(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, client } = await pickHostingArg(service, o.account)
  const users = await listFtpUsers(client, serviceName)

  await presentList(out, users, o, {
    header: ['login', 'home', 'ssh', 'status'],
    row: (u) => [u.login, u.home, u.sshState, u.status ?? ''],
    searchFields: (u) => [u.login, u.home],
  })
}

export async function hostingFtpCreate(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const dryRun = Boolean(o.dryRun)
  const login = requireValue(o.login, '--login')
  const home = requireValue(o.home, '--home')
  const sshState = o.ssh === undefined ? undefined : parseSshState(o.ssh)
  const password = dryRun ? '' : await acquirePassword(Boolean(o.passwordStdin))
  const params: CreateFtpUserParams = { serviceName, login, password, home, sshState }
  const diff = prepareCreateFtpUser(params)
  await runHostingMutation(out, o, account, diff, [], (options) => applyCreateFtpUser(client, params, options))
}

export async function hostingFtpPasswd(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const login = requireValue(o.login, '--login')
  await fetchFtpUser(client, serviceName, login)
  const dryRun = Boolean(o.dryRun)
  const password = dryRun ? '' : await acquirePassword(Boolean(o.passwordStdin))
  await runHostingMutation(out, o, account, preparePasswdHosting(), [], (options) => applyChangeFtpPassword(client, serviceName, login, password, options))
}

export async function hostingFtpDelete(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const before = await fetchFtpUser(client, serviceName, requireValue(o.login, '--login'))
  const diff = prepareDeleteFtpUser(before)
  await runHostingMutation(out, o, account, diff, [], (options) => applyDeleteFtpUser(client, serviceName, before.login, options))
}

export async function hostingDbList(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, client } = await pickHostingArg(service, o.account)
  const databases = await listDatabases(client, serviceName)

  await presentList(out, databases, o, {
    header: ['name', 'type', 'version', 'user', 'usage', 'status'],
    row: (d) => [d.name, d.type, d.version ?? '', d.user, formatUsage(d.quotaUsed, d.quotaSize), d.status ?? ''],
    searchFields: (d) => [d.name, d.type, d.user],
  })
}

export async function hostingDbCreate(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const dryRun = Boolean(o.dryRun)
  const user = requireValue(o.user, '--user')
  const type = o.type ?? DEFAULT_DATABASE_TYPE
  const capability = pickCapability(await listDatabaseCapabilities(client, serviceName), type, o.capability)
  const password = dryRun ? '' : await acquirePassword(Boolean(o.passwordStdin))
  const params: CreateDatabaseParams = { serviceName, user, password, type, capabilitie: capability.type, version: o.dbVersion, quota: o.quota }
  const diff = prepareCreateDatabase(params)
  await runHostingMutation(out, o, account, diff, [], (options) => applyCreateDatabase(client, params, options))
}

export async function hostingDbPasswd(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const name = requireValue(o.name, '--name')
  await fetchDatabase(client, serviceName, name)
  const dryRun = Boolean(o.dryRun)
  const password = dryRun ? '' : await acquirePassword(Boolean(o.passwordStdin))
  await runHostingMutation(out, o, account, preparePasswdHosting(), [], (options) => applyChangeDatabasePassword(client, serviceName, name, password, options))
}

export async function hostingDbDelete(out: Output, service: string | undefined, o: Opts): Promise<void> {
  const { serviceName, account, client } = await pickHostingArg(service, o.account)
  const before = await fetchDatabase(client, serviceName, requireValue(o.name, '--name'))
  const diff = prepareDeleteDatabase(before)
  await runHostingMutation(out, o, account, diff, [], (options) => applyDeleteDatabase(client, serviceName, before.name, options))
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export async function accountsListCmd(out: Output, o: Opts = {}): Promise<void> {
  const config = loadConfig()
  const accounts = listAccounts(config)
  await presentList(out, accounts, o, {
    header: ['name', 'endpoint', 'default'],
    row: (a: AccountSummary) => [a.name, a.endpoint, a.isDefault ? 'yes' : 'no'],
    searchFields: (a: AccountSummary) => [a.name, a.endpoint],
  })
}

export async function accountsSetDefault(out: Output, name: string | undefined): Promise<void> {
  const config = loadConfig()
  const chosen = requireArg(name, 'name')
  saveConfig(setDefaultAccount(config, chosen))
  if (out.json) out.write({ default: chosen })
  else out.log(`Default account: ${chosen}`)
}

export async function accountsRemoveCmd(out: Output, name: string | undefined): Promise<void> {
  const config = loadConfig()
  const chosen = requireArg(name, 'name')
  saveConfig(removeAccount(config, chosen))
  if (out.json) out.write({ removed: chosen })
  else out.log(`Account "${chosen}" removed.`)
}

export async function accountsWhoamiCmd(out: Output, domain: string | undefined): Promise<void> {
  const config = loadConfig()
  const chosen = requireArg(domain, 'domain')
  const { result, updatedConfig } = await whoami(config, chosen, (name) => createOvhClient(requireProfile(config, name)))
  if (updatedConfig !== config) saveConfig(updatedConfig)

  if (out.json) {
    out.write(result)
    return
  }
  if (result.candidates.length === 0) {
    out.log(`No account has access to "${chosen}".`)
  } else {
    out.log(`Accounts with access to "${chosen}": ${result.candidates.join(', ')}`)
    if (result.cached) out.log(`(cached: ${result.candidates[0]})`)
  }
}

export async function accountsForgetCmd(out: Output, domain: string | undefined): Promise<void> {
  const config = loadConfig()
  const chosen = requireArg(domain, 'domain')
  saveConfig(forgetDomain(config, chosen))
  if (out.json) out.write({ forgotten: chosen })
  else out.log(`"${chosen}" removed from the cache.`)
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export async function authSetup(out: Output, o: Opts): Promise<void> {
  const accountName = requireValue(o.account, '--account')
  const config = loadConfig()
  // An existing profile keeps its OVH application: only its consumerKey is reissued.
  const reused = reusableAppCredentials(config, accountName, { appKey: o.appKey, appSecret: o.appSecret })

  if (!reused && !ENDPOINTS.includes(o.endpoint as Endpoint)) {
    throw new ValidationError(`Invalid endpoint: "${o.endpoint}". Possible values: ${ENDPOINTS.join(', ')}`, 'invalid_endpoint')
  }
  const endpoint = reused?.endpoint ?? (o.endpoint as Endpoint)
  const appKey = reused?.appKey ?? o.appKey
  const appSecret = reused?.appSecret ?? o.appSecret

  if (!appKey || !appSecret) {
    throw new ValidationError('--app-key and --app-secret are required in agent mode (unless --account names an existing profile, whose application is reused).', 'missing_credentials')
  }

  const bootstrapClient = createBootstrapOvhClient({ endpoint, appKey, appSecret })
  const credential = await requestCredential(bootstrapClient)

  if (!out.json) out.log(`Validate this authorization at: ${credential.validationUrl}`)

  const profile = buildProfile(endpoint, appKey, appSecret, credential.consumerKey)
  saveConfig({ ...config, profiles: { ...config.profiles, [accountName]: profile } })

  if (out.json) {
    out.write({ account: accountName, endpoint, validationUrl: credential.validationUrl, state: credential.state })
  } else {
    out.log(`Profile "${accountName}" saved (${endpoint}).`)
  }
}

