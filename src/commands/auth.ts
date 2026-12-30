import type { Config, Endpoint, Profile } from '../config.ts'
import type { OvhClient } from '../ovhClient.ts'

export const CREATE_APP_URLS: Record<Endpoint, string> = {
  'ovh-eu': 'https://eu.api.ovh.com/createApp/',
  'ovh-ca': 'https://ca.api.ovh.com/createApp/',
  'ovh-us': 'https://api.us.ovhcloud.com/createApp/',
}

/** Least-privilege principle: only DNS, email and web hosting, read/write. */
export const ACCESS_RULES = [
  { method: 'GET', path: '/domain/*' },
  { method: 'POST', path: '/domain/*' },
  { method: 'PUT', path: '/domain/*' },
  { method: 'DELETE', path: '/domain/*' },
  { method: 'GET', path: '/email/*' },
  { method: 'POST', path: '/email/*' },
  { method: 'PUT', path: '/email/*' },
  { method: 'DELETE', path: '/email/*' },
  { method: 'GET', path: '/hosting/*' },
  { method: 'POST', path: '/hosting/*' },
  { method: 'PUT', path: '/hosting/*' },
  { method: 'DELETE', path: '/hosting/*' },
] as const

export type CredentialRequest = {
  validationUrl: string
  consumerKey: string
  state: string
}

export async function requestCredential(bootstrapClient: OvhClient): Promise<CredentialRequest> {
  return bootstrapClient.request<CredentialRequest>('POST', '/auth/credential', { accessRules: ACCESS_RULES })
}

export function buildProfile(endpoint: Endpoint, appKey: string, appSecret: string, consumerKey: string): Profile {
  return { endpoint, appKey, appSecret, consumerKey }
}

export type AppCredentials = { endpoint: Endpoint; appKey: string; appSecret: string }

/**
 * Re-running `auth setup` for a profile that already exists (to grant a new
 * scope, say) doesn't need a new OVH application: its Application Key/Secret
 * are still valid, only the `consumerKey` is reissued. Returns what to reuse
 * when `account` is a known profile and no key/secret was given explicitly,
 * `undefined` when a new application is genuinely needed.
 */
export function reusableAppCredentials(config: Config, account: string, given: { appKey?: string | undefined; appSecret?: string | undefined }): AppCredentials | undefined {
  if (given.appKey?.trim() || given.appSecret?.trim()) return undefined
  const existing = config.profiles[account.trim()]
  if (!existing?.appKey || !existing.appSecret) return undefined
  return { endpoint: existing.endpoint, appKey: existing.appKey, appSecret: existing.appSecret }
}
