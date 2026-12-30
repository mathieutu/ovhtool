import type { OvhClient, HttpMethod } from '../ovhClient.ts'
import type { ActionDiff } from '../diff.ts'
import { ApiError } from '../errors.ts'
import { TaskFailedError, explainConflict, waitFor, type MutationResult, type WaitOptions } from './pollUntil.ts'

// What every `/hosting/web` resource shares: the access hint, and mutations
// that start an OVH task.

export function isAccessDenied(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'ovh_http_403'
}

/**
 * Profiles created before hosting support have a `consumerKey` scoped only to
 * `/domain/*` and `/email/*`: OVH answers 403 on `/hosting/*` for them. Reword
 * that into the one action that fixes it, instead of a bare "This call has not
 * been granted". Every other failure passes through unchanged — other 403s
 * included: an offer's own limits ("you have reached your Attached Domains
 * limit") have nothing to do with the key.
 */
export async function withHostingAccessHint<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (error instanceof ApiError && isAccessDenied(error) && /not been granted/i.test(error.message)) {
      throw new ApiError(`${error.message} — this account's credentials may predate hosting support: rerun "ovhtool auth setup --account <name>" to grant access to /hosting/*.`, error.code)
    }
    throw error
  }
}

export type HostingTask = {
  id: number
  status: 'cancelled' | 'doing' | 'done' | 'init' | 'todo'
  function?: string
}

/** Waits for a hosting task to finish. A cancelled task is a failure worth surfacing; a task still running when the attempts run out just returns `false`. */
export async function waitForHostingTask(client: OvhClient, serviceName: string, taskId: number, options?: WaitOptions): Promise<boolean> {
  return waitFor(async () => {
    const task = await client.request<HostingTask>('GET', `/hosting/web/${serviceName}/tasks/${taskId}`)
    if (task.status === 'cancelled') {
      throw new TaskFailedError(`OVH task #${taskId}${task.function ? ` (${task.function})` : ''} was cancelled — check the hosting's tasks in the OVH control panel for the reason.`, 'ovh_task_cancelled')
    }
    return task.status === 'done'
  }, options)
}

/** `wait: false` returns as soon as OVH accepts the change; the rest tunes the polling. */
export type MutationOptions = WaitOptions & { wait?: boolean | undefined }

/** A mutating call, with the errors common to all of them reworded. */
export async function mutateHosting<T>(client: OvhClient, method: HttpMethod, path: string, params?: Record<string, unknown>): Promise<T> {
  return explainConflict(() => withHostingAccessHint(() => client.request<T>(method, path, params)))
}

/** Waits for a mutation to be done: by its task when OVH gave one, otherwise by `isSettled` (when there is a state to look at). */
export async function settle(client: OvhClient, serviceName: string, taskId: number | null | undefined, { wait, ...options }: MutationOptions, isSettled?: () => Promise<boolean>): Promise<MutationResult> {
  const result = taskId === null || taskId === undefined ? {} : { taskId }
  if (wait === false) return { ...result, waited: false }
  if (result.taskId !== undefined) return { ...result, waited: await waitForHostingTask(client, serviceName, result.taskId, options) }
  return { waited: isSettled ? await waitFor(isSettled, { consecutive: 2, ...options }) : false }
}

/** `mutateHosting` for the calls answering with the task they started. */
export async function runHostingTask(client: OvhClient, serviceName: string, method: HttpMethod, path: string, params: Record<string, unknown> | undefined, options: MutationOptions): Promise<MutationResult> {
  const task = await mutateHosting<{ id?: number } | undefined>(client, method, `/hosting/web/${serviceName}${path}`, params)
  return settle(client, serviceName, task?.id, options)
}

/** Dedicated diff for password changes (FTP user and database alike): never a plaintext value, before/after masked. */
export function preparePasswdHosting(): ActionDiff {
  return { action: 'update', changes: [{ field: 'password', before: '••••••••', after: '••••••••' }] }
}
