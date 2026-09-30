import { randomInt } from 'node:crypto'
import type { OvhClient } from '../ovhClient.ts'
import { diffCreate, diffDelete, type ActionDiff } from '../diff.ts'
import { explainConflict, waitUntilReflected } from './pollUntil.ts'
import { ApiError, ValidationError } from '../errors.ts'

export type MailAccount = {
  accountName: string
  domain: string
  description: string
  size: number
  email: string
}

/** Mail domains the account has access to — used to let the user pick one instead of typing it blind (also reused by mail-redirect). */
export async function listMailDomains(client: OvhClient): Promise<string[]> {
  return client.request<string[]>('GET', '/email/domain')
}

export async function listMailAccounts(client: OvhClient, domain: string): Promise<MailAccount[]> {
  const accountNames = await client.request<string[]>('GET', `/email/domain/${domain}/account`)
  return Promise.all(
    accountNames.map((accountName) =>
      client.request<MailAccount>('GET', `/email/domain/${domain}/account/${accountName}`),
    ),
  )
}

export async function fetchMailAccount(client: OvhClient, domain: string, accountName: string): Promise<MailAccount> {
  return client.request<MailAccount>('GET', `/email/domain/${domain}/account/${accountName}`)
}

/** Mailbox sizes OVH accepts, in MB (the API itself takes bytes). */
export const MAIL_SIZES_MB = [2.5, 5, 25, 50, 100, 250, 500, 1000, 1500, 2000, 5000]

/** Human-readable size from MB: 2.5 MB, 500 MB, 1 GB, 1.5 GB... */
export const formatMb = (mb: number) => (mb >= 1000 ? `${mb / 1000} GB` : `${mb} MB`)

/** Human-readable size from the bytes OVH returns. */
export const formatBytes = (bytes: number) => formatMb(bytes / 1_000_000)

export const mbToBytes = (mb: number) => Math.round(mb * 1_000_000)

/** Parses a size given in MB, rejecting any value OVH would refuse. */
export function parseMailSizeMb(raw: string | number): number {
  const mb = Number(raw)
  if (!MAIL_SIZES_MB.includes(mb)) {
    throw new ValidationError(`Invalid size: ${raw}. Allowed sizes (MB): ${MAIL_SIZES_MB.join(', ')}`, 'invalid_size')
  }
  return mb
}

const PASSWORD_ALPHABETS = ['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789']

/** Random password (default 30 chars) with at least one lowercase letter, uppercase letter and digit. */
export function generatePassword(length = 30): string {
  const all = PASSWORD_ALPHABETS.join('')
  const chars = [...PASSWORD_ALPHABETS.map((a) => a[randomInt(a.length)]!), ...Array.from({ length: length - PASSWORD_ALPHABETS.length }, () => all[randomInt(all.length)]!)]
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j]!, chars[i]!]
  }
  return chars.join('')
}

export type CreateMailAccountParams = {
  domain: string
  accountName: string
  password: string
  size?: number
  description?: string
}

export function prepareCreateMailAccount(params: CreateMailAccountParams): ActionDiff {
  return diffCreate({
    accountName: params.accountName,
    size: params.size === undefined ? null : formatMb(params.size),
    description: params.description ?? null,
  })
}

export async function applyCreateMailAccount(client: OvhClient, params: CreateMailAccountParams): Promise<MailAccount> {
  // Like mail-redirect's create, OVH's POST here kicks off an async
  // provisioning task and its response shouldn't be trusted as the account —
  // `accountName` is caller-supplied (not server-assigned) though, so the
  // real account can just be fetched back once OVH lists it.
  await explainConflict(() =>
    client.request('POST', `/email/domain/${params.domain}/account`, {
      accountName: params.accountName,
      password: params.password,
      size: params.size === undefined ? undefined : mbToBytes(params.size),
      description: params.description,
    }),
  )
  let created: MailAccount | undefined
  await waitUntilReflected(async () => {
    const accountNames = await client.request<string[]>('GET', `/email/domain/${params.domain}/account`)
    if (!accountNames.includes(params.accountName)) return false
    created = await fetchMailAccount(client, params.domain, params.accountName)
    return true
  })
  if (!created) throw new ApiError(`Account ${params.accountName} was created but OVH hasn't listed it yet — check "mail list" shortly.`, 'ovh_not_yet_listed')
  return created
}

export function prepareDeleteMailAccount(before: MailAccount): ActionDiff {
  return diffDelete({
    accountName: before.accountName,
    description: before.description,
    size: before.size,
  })
}

export async function applyDeleteMailAccount(client: OvhClient, domain: string, accountName: string): Promise<void> {
  await explainConflict(() => client.request('DELETE', `/email/domain/${domain}/account/${accountName}`))
}

export type ChangeMailPasswordParams = {
  domain: string
  accountName: string
  password: string
}

/** Dedicated diff for password changes: never a plaintext value, before/after masked. */
export function preparePasswdMailAccount(): ActionDiff {
  return { action: 'update', changes: [{ field: 'password', before: '••••••••', after: '••••••••' }] }
}

export async function applyChangeMailPassword(client: OvhClient, params: ChangeMailPasswordParams): Promise<void> {
  await explainConflict(() =>
    client.request('POST', `/email/domain/${params.domain}/account/${params.accountName}/changePassword`, {
      password: params.password,
    }),
  )
}
