import type { OvhClient } from '../ovhClient.ts'
import { diffCreate, diffDelete, type ActionDiff } from '../diff.ts'
import { ValidationError } from '../errors.ts'
import { type MutationResult } from './pollUntil.ts'
import { runHostingTask, withHostingAccessHint, type MutationOptions } from './hostingTask.ts'

export const SSH_STATES = ['none', 'sftponly', 'active'] as const
export type SshState = (typeof SSH_STATES)[number]

export function parseSshState(raw: string): SshState {
  if ((SSH_STATES as readonly string[]).includes(raw)) return raw as SshState
  throw new ValidationError(`Invalid SSH state: ${raw}. Possible values: ${SSH_STATES.join(', ')}`, 'invalid_ssh_state')
}

export type FtpUser = {
  login: string
  home: string
  sshState: SshState
  isPrimaryAccount?: boolean
  status?: string
}

export async function listFtpUsers(client: OvhClient, serviceName: string): Promise<FtpUser[]> {
  const logins = await withHostingAccessHint(() => client.request<string[]>('GET', `/hosting/web/${serviceName}/user`))
  return Promise.all(logins.map((login) => fetchFtpUser(client, serviceName, login)))
}

export async function fetchFtpUser(client: OvhClient, serviceName: string, login: string): Promise<FtpUser> {
  return withHostingAccessHint(() => client.request<FtpUser>('GET', `/hosting/web/${serviceName}/user/${login}`))
}

export type CreateFtpUserParams = {
  serviceName: string
  login: string
  password: string
  home: string
  sshState?: SshState | undefined
}

export function prepareCreateFtpUser(params: CreateFtpUserParams): ActionDiff {
  return diffCreate({ login: params.login, home: params.home, sshState: params.sshState ?? 'none' })
}

export async function applyCreateFtpUser(client: OvhClient, params: CreateFtpUserParams, options: MutationOptions = {}): Promise<MutationResult> {
  const body = { login: params.login, password: params.password, home: params.home, sshState: params.sshState ?? 'none' }
  return runHostingTask(client, params.serviceName, 'POST', '/user', body, options)
}

export function prepareDeleteFtpUser(before: FtpUser): ActionDiff {
  return diffDelete({ login: before.login, home: before.home, sshState: before.sshState })
}

export async function applyDeleteFtpUser(client: OvhClient, serviceName: string, login: string, options: MutationOptions = {}): Promise<MutationResult> {
  return runHostingTask(client, serviceName, 'DELETE', `/user/${login}`, undefined, options)
}

export async function applyChangeFtpPassword(client: OvhClient, serviceName: string, login: string, password: string, options: MutationOptions = {}): Promise<MutationResult> {
  return runHostingTask(client, serviceName, 'POST', `/user/${login}/changePassword`, { password }, options)
}
