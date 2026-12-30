import type { OvhClient } from '../ovhClient.ts'
import { diffCreate, diffDelete, type ActionDiff } from '../diff.ts'
import { ValidationError } from '../errors.ts'
import { type MutationResult } from './pollUntil.ts'
import { runHostingTask, withHostingAccessHint, type MutationOptions } from './hostingTask.ts'
import { type UnitAndValue } from './hosting.ts'

export type HostingDatabase = {
  name: string
  type: string
  version?: string
  user: string
  quotaSize?: UnitAndValue
  quotaUsed?: UnitAndValue
  status?: string
}

export async function listDatabases(client: OvhClient, serviceName: string): Promise<HostingDatabase[]> {
  const names = await withHostingAccessHint(() => client.request<string[]>('GET', `/hosting/web/${serviceName}/database`))
  return Promise.all(names.map((name) => fetchDatabase(client, serviceName, name)))
}

export async function fetchDatabase(client: OvhClient, serviceName: string, name: string): Promise<HostingDatabase> {
  return withHostingAccessHint(() => client.request<HostingDatabase>('GET', `/hosting/web/${serviceName}/database/${name}`))
}

/** One way to create a database on this hosting (`hosting.web.database.CreationDatabaseCapabilities`): which engines, and how many more of that kind the offer still allows. */
export type DatabaseCapability = {
  type: string
  engines: string[]
  available: number
  quota?: UnitAndValue
}

/** What the offer allows, from OVH itself rather than a hardcoded list: engines differ per offer, and `available: 0` means the offer's quota for that kind is used up. */
export async function listDatabaseCapabilities(client: OvhClient, serviceName: string): Promise<DatabaseCapability[]> {
  return withHostingAccessHint(() => client.request<DatabaseCapability[]>('GET', `/hosting/web/${serviceName}/databaseCreationCapabilities`))
}

export function usableCapabilities(capabilities: DatabaseCapability[]): DatabaseCapability[] {
  return capabilities.filter((c) => c.available > 0)
}

export const DEFAULT_DATABASE_TYPE = 'mysql'

/**
 * Picks the `capabilitie` to create under: the explicit one if given (and
 * usable), otherwise the first usable kind offering `type`. OVH requires it
 * on every creation but it isn't something a human reasons about, so it's
 * derived rather than asked for unless there's a real choice to make.
 */
export function pickCapability(capabilities: DatabaseCapability[], type: string, explicit?: string): DatabaseCapability {
  const usable = usableCapabilities(capabilities)
  const exhausted = "(none: the offer's database quota is used up)"
  if (explicit) {
    const found = usable.find((c) => c.type === explicit)
    if (!found) {
      throw new ValidationError(`Database capability "${explicit}" isn't available on this hosting. Available: ${usable.map((c) => c.type).join(', ') || exhausted}`, 'invalid_capability')
    }
    return found
  }
  const found = usable.find((c) => c.engines.includes(type))
  if (!found) {
    const engines = [...new Set(usable.flatMap((c) => c.engines))]
    throw new ValidationError(`No database of type "${type}" can be created on this hosting. Available: ${engines.join(', ') || exhausted}`, 'invalid_database_type')
  }
  return found
}

export type CreateDatabaseParams = {
  serviceName: string
  user: string
  password: string
  type: string
  capabilitie: string
  version?: string | undefined
  quota?: string | undefined
}

export function prepareCreateDatabase(params: CreateDatabaseParams): ActionDiff {
  return diffCreate({
    user: params.user,
    type: params.type,
    version: params.version ?? null,
    capabilitie: params.capabilitie,
    quota: params.quota ?? null,
  })
}

export async function applyCreateDatabase(client: OvhClient, { serviceName, ...body }: CreateDatabaseParams, options: MutationOptions = {}): Promise<MutationResult> {
  return runHostingTask(client, serviceName, 'POST', '/database', body, options)
}

export function prepareDeleteDatabase(before: HostingDatabase): ActionDiff {
  return diffDelete({ name: before.name, type: before.type, version: before.version ?? null, user: before.user })
}

export async function applyDeleteDatabase(client: OvhClient, serviceName: string, name: string, options: MutationOptions = {}): Promise<MutationResult> {
  return runHostingTask(client, serviceName, 'DELETE', `/database/${name}`, undefined, options)
}

export async function applyChangeDatabasePassword(client: OvhClient, serviceName: string, name: string, password: string, options: MutationOptions = {}): Promise<MutationResult> {
  return runHostingTask(client, serviceName, 'POST', `/database/${name}/changePassword`, { password }, options)
}
