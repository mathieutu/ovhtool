import type { OvhClient } from '../ovhClient.ts'
import { diffCreate, diffUpdate, type ActionDiff } from '../diff.ts'
import { ApiError, ValidationError } from '../errors.ts'
import { yesNo } from '../cliPure.ts'
import { type MutationResult } from './pollUntil.ts'
import { mutateHosting, settle, withHostingAccessHint, type MutationOptions } from './hostingTask.ts'
import { fetchAttachedDomain } from './hosting.ts'

// SSL certificate of an attached domain.

export type SslCertificate = {
  provider: string
  type: string
  status: 'created' | 'creating' | 'deleting' | 'importing' | 'regenerating'
  regenerable: boolean
  isReportable: boolean
  taskId?: number | null
}

/** OVH's own check of what the domain resolves to, against what this hosting expects. */
export type DigStatus = {
  domain: string
  recommendedIps: { recommendedIpV4?: string[]; recommendedIpV6?: string[] }
  records: Record<string, { type: 'A' | 'AAAA' | 'CAA'; dnsConfigured: boolean; isOvhIp: boolean }>
}

/** The certification authority's own validation steps — only for the paid certificates OVH flags `isReportable`. */
export type SslReport = {
  providerOrderId: string
  certificateSigningRequestStatus: string
  domainControlValidationStatus: string
  organizationValidationStatus: string
  phoneCallApprovalStatus: string
  termsAndConditionsAcceptanceStatus: string
  tradeNameVerificationStatus: string
}

export type SslStatus = {
  domain: string
  /** The attached domain's own SSL switch (`--ssl`), as opposed to the certificate it leads to. */
  ssl: boolean
  certificate: SslCertificate | null
  /** `null` unless the certificate has one (`isReportable`). */
  report: SslReport | null
  dns: DigStatus | null
}

async function nullIfNotFound<T>(action: () => Promise<T>): Promise<T | null> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof ApiError && error.code === 'ovh_http_404') return null
    throw error
  }
}

const sslPath = (serviceName: string, domain: string) => `/hosting/web/${serviceName}/attachedDomain/${domain}/ssl`

/** `null` when the domain has no certificate (OVH answers 404). */
export async function fetchCertificate(client: OvhClient, serviceName: string, domain: string): Promise<SslCertificate | null> {
  return withHostingAccessHint(() => nullIfNotFound(() => client.request<SslCertificate>('GET', sslPath(serviceName, domain))))
}

export async function fetchSslStatus(client: OvhClient, serviceName: string, domain: string): Promise<SslStatus> {
  // First and alone: an unknown domain must fail as such, not read as "no certificate".
  const attached = await fetchAttachedDomain(client, serviceName, domain)
  const [certificate, dns] = await Promise.all([
    fetchCertificate(client, serviceName, domain),
    withHostingAccessHint(() => nullIfNotFound(() => client.request<DigStatus>('GET', `/hosting/web/${serviceName}/attachedDomain/${domain}/digStatus`))),
  ])
  const report = certificate?.isReportable ? await withHostingAccessHint(() => nullIfNotFound(() => client.request<SslReport>('GET', `${sslPath(serviceName, domain)}/report`))) : null
  return { domain: attached.domain, ssl: attached.ssl, certificate, report, dns }
}

export function prepareCreateCertificate(status: SslStatus): ActionDiff {
  if (status.certificate) {
    throw new ValidationError(`"${status.domain}" already has a certificate (${status.certificate.provider}, ${status.certificate.status}): regenerate it instead ("hosting ssl-regenerate").`, 'ssl_already_exists')
  }
  return diffCreate({ domain: status.domain, certificate: 'free SSL certificate' })
}

export function prepareRegenerateCertificate(status: SslStatus): ActionDiff {
  if (!status.certificate) {
    throw new ValidationError(`"${status.domain}" has no certificate to regenerate: create one first ("hosting ssl-create").`, 'ssl_not_found')
  }
  if (!status.certificate.regenerable && status.certificate.status !== 'regenerating') {
    throw new ValidationError(`OVH doesn't allow regenerating the certificate of "${status.domain}" (${status.certificate.provider}, ${status.certificate.status}).`, 'ssl_not_regenerable')
  }
  return diffUpdate({ certificate: status.certificate.status }, { certificate: 'regenerating' })
}

async function applyCertificate(client: OvhClient, serviceName: string, domain: string, action: '' | '/regenerate', options: MutationOptions): Promise<MutationResult> {
  const certificate = await mutateHosting<SslCertificate | undefined>(client, 'POST', `${sslPath(serviceName, domain)}${action}`)
  return settle(client, serviceName, certificate?.taskId, options, async () => (await fetchCertificate(client, serviceName, domain))?.status === 'created')
}

export async function applyCreateCertificate(client: OvhClient, serviceName: string, domain: string, options: MutationOptions = {}): Promise<MutationResult> {
  return applyCertificate(client, serviceName, domain, '', options)
}

export async function applyRegenerateCertificate(client: OvhClient, serviceName: string, domain: string, options: MutationOptions = {}): Promise<MutationResult> {
  return applyCertificate(client, serviceName, domain, '/regenerate', options)
}

export function describeCertificate(certificate: SslCertificate | null): string {
  return certificate ? `${certificate.status} (${certificate.provider}, ${certificate.type}${certificate.regenerable ? ', can be regenerated' : ''})` : 'none'
}

/** One row per DNS record OVH found: value, type, whether it's the one this hosting expects. */
export function dnsStatusRows(dns: DigStatus | null): string[][] {
  return Object.entries(dns?.records ?? {}).map(([value, r]) => [value, r.type, yesNo(r.dnsConfigured), yesNo(r.isOvhIp)])
}


/** One `[step, status]` row per validation step of the report. */
export function sslReportRows(report: SslReport | null): string[][] {
  return Object.entries(report ?? {})
    .filter(([step]) => step.endsWith('Status'))
    .map(([step, status]) => [step.replace(/Status$/, ''), status])
}
