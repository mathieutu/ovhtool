import type { OvhClient } from '../ovhClient.ts'
import { diffCreate, diffDelete, diffUpdate, type ActionDiff } from '../diff.ts'
import { type MutationResult } from './pollUntil.ts'
import { isAccessDenied, mutateHosting, runHostingTask, settle, withHostingAccessHint, type MutationOptions } from './hostingTask.ts'

// ---------------------------------------------------------------------------
// Hostings
// ---------------------------------------------------------------------------

export type UnitAndValue = { unit: string; value: number }

export type HostingService = {
  serviceName: string
  displayName?: string
  offer: string
  datacenter: string
  state: string
  quotaSize?: UnitAndValue
  quotaUsed?: UnitAndValue
}

export async function listHostingNames(client: OvhClient): Promise<string[]> {
  return withHostingAccessHint(() => client.request<string[]>('GET', '/hosting/web'))
}

export async function fetchHosting(client: OvhClient, serviceName: string): Promise<HostingService> {
  return withHostingAccessHint(() => client.request<HostingService>('GET', `/hosting/web/${serviceName}`))
}

export async function listHostings(client: OvhClient): Promise<HostingService[]> {
  const names = await listHostingNames(client)
  return Promise.all(names.map((name) => fetchHosting(client, name)))
}

export function formatQuota(value: UnitAndValue | undefined): string {
  return value ? `${Number(value.value.toFixed(2))} ${value.unit}` : ''
}

/** "1.2 GB / 100 GB", or whichever half OVH gave. */
export function formatUsage(used: UnitAndValue | undefined, size: UnitAndValue | undefined): string {
  if (!used && !size) return ''
  return `${formatQuota(used) || '?'} / ${formatQuota(size) || '?'}`
}

/** True if `attached` is `domain` itself or one of its subdomains (an attached `www.bar.fr` belongs to the pinned `bar.fr`). */
export function domainBelongsTo(attached: string, domain: string): boolean {
  return attached === domain || attached.endsWith(`.${domain}`)
}

/** Names of the hostings `domain` (or a subdomain of it) is attached to. */
export async function listHostingNamesForDomain(client: OvhClient, domain: string): Promise<string[]> {
  const names = await listHostingNames(client)
  const matches = await Promise.all(
    names.map(async (name) => {
      const attached = await withHostingAccessHint(() => client.request<string[]>('GET', `/hosting/web/${name}/attachedDomain`))
      return attached.some((a) => domainBelongsTo(a, domain)) ? name : undefined
    }),
  )
  return matches.filter((name): name is string => name !== undefined)
}

/**
 * Whether `client`'s account owns the hosting `serviceName` — used to resolve
 * which account manages it. A 403 is thrown rather than read as "no": the key
 * isn't granted `/hosting/*`, so the account may well own it.
 */
export async function checkHostingAccess(client: OvhClient, serviceName: string): Promise<boolean> {
  try {
    await fetchHosting(client, serviceName)
    return true
  } catch (error) {
    if (isAccessDenied(error)) throw error
    return false
  }
}

// ---------------------------------------------------------------------------
// Attached domains
// ---------------------------------------------------------------------------

export type AttachedDomain = {
  domain: string
  path: string
  ssl: boolean
  cdn: 'active' | 'none'
  status?: string
}

const cdnState = (enabled: boolean | undefined): AttachedDomain['cdn'] => (enabled ? 'active' : 'none')

export async function listAttachedDomains(client: OvhClient, serviceName: string): Promise<AttachedDomain[]> {
  const domains = await withHostingAccessHint(() => client.request<string[]>('GET', `/hosting/web/${serviceName}/attachedDomain`))
  return Promise.all(domains.map((domain) => fetchAttachedDomain(client, serviceName, domain)))
}

export async function fetchAttachedDomain(client: OvhClient, serviceName: string, domain: string): Promise<AttachedDomain> {
  return withHostingAccessHint(() => client.request<AttachedDomain>('GET', `/hosting/web/${serviceName}/attachedDomain/${domain}`))
}

export type AttachDomainParams = {
  serviceName: string
  domain: string
  path: string
  ssl?: boolean | undefined
  cdn?: boolean | undefined
  /** `false` leaves the domain's DNS zone alone; otherwise OVH updates it too (its own default). */
  dns?: boolean | undefined
}

export const DNS_UPDATE_WARNING = "OVH also updates the domain's DNS zone to match when it manages it, unless told to leave the zone alone (--no-dns)."

/** The body/query field only sent when the zone must be left alone, so OVH's own default applies otherwise. */
const dnsBypass = (dns: boolean | undefined) => (dns === false ? { bypassDNSConfiguration: true } : {})

/** What applying a change to an attached domain implies beyond its diff. */
export function domainWarnings(params: { ssl?: boolean | undefined; dns?: boolean | undefined }): string[] {
  return [...(params.ssl ? [SSL_DNS_WARNING] : []), ...(params.dns === false ? [] : [DNS_UPDATE_WARNING])]
}

export const SSL_DNS_WARNING = "SSL is issued by Let's Encrypt and fails unless the domain's DNS already points at this hosting."

export function prepareAttachDomain(params: AttachDomainParams): ActionDiff {
  return diffCreate({
    domain: params.domain,
    path: params.path,
    ssl: params.ssl ?? false,
    cdn: cdnState(params.cdn),
  })
}

export async function applyAttachDomain(client: OvhClient, params: AttachDomainParams, options: MutationOptions = {}): Promise<MutationResult> {
  const body = { domain: params.domain, path: params.path, ssl: params.ssl ?? false, cdn: cdnState(params.cdn), ...dnsBypass(params.dns) }
  return runHostingTask(client, params.serviceName, 'POST', '/attachedDomain', body, options)
}

export type UpdateAttachedDomainParams = {
  serviceName: string
  domain: string
  path?: string | undefined
  ssl?: boolean | undefined
  cdn?: boolean | undefined
  /** Same as when attaching: `false` leaves the domain's DNS zone alone. */
  dns?: boolean | undefined
}

/** Only the fields that were provided take part in the diff (an omitted one is "leave as is", not "reset"). */
export function prepareUpdateAttachedDomain(before: AttachedDomain, params: UpdateAttachedDomainParams): ActionDiff {
  const beforeFields: Record<string, unknown> = {}
  const afterFields: Record<string, unknown> = {}
  if (params.path !== undefined) {
    beforeFields.path = before.path
    afterFields.path = params.path
  }
  if (params.ssl !== undefined) {
    beforeFields.ssl = before.ssl
    afterFields.ssl = params.ssl
  }
  if (params.cdn !== undefined) {
    beforeFields.cdn = before.cdn
    afterFields.cdn = cdnState(params.cdn)
  }
  return diffUpdate(beforeFields, afterFields)
}

/** `./www/` and `www` are the same folder: OVH may echo one for the other. */
const normalizeFolder = (path: string) => path.replace(/^(\.?\/)+/, '').replace(/\/+$/, '')

export async function applyUpdateAttachedDomain(client: OvhClient, params: UpdateAttachedDomainParams, options: MutationOptions = {}): Promise<MutationResult> {
  const { serviceName, domain, path, ssl } = params
  const cdn = params.cdn === undefined ? undefined : cdnState(params.cdn)
  await mutateHosting(client, 'PUT', `/hosting/web/${serviceName}/attachedDomain/${domain}`, { path, ssl, cdn, ...dnsBypass(params.dns) })
  // A PUT answers with no task: the domain itself has to be back to "created", with the new values.
  return settle(client, serviceName, undefined, options, async () => {
    const current = await fetchAttachedDomain(client, serviceName, domain)
    return current.status === 'created' && (path === undefined || normalizeFolder(current.path) === normalizeFolder(path)) && (ssl === undefined || current.ssl === ssl) && (cdn === undefined || current.cdn === cdn)
  })
}

export function prepareDetachDomain(before: AttachedDomain): ActionDiff {
  return diffDelete({ domain: before.domain, path: before.path, ssl: before.ssl, cdn: before.cdn })
}

export async function applyDetachDomain(client: OvhClient, params: { serviceName: string; domain: string; dns?: boolean | undefined }, options: MutationOptions = {}): Promise<MutationResult> {
  return runHostingTask(client, params.serviceName, 'DELETE', `/attachedDomain/${params.domain}`, dnsBypass(params.dns), options)
}
