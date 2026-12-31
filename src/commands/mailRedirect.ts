import type { OvhClient } from '../ovhClient.ts'
import { diffCreate, diffDelete, type ActionDiff } from '../diff.ts'
import { waitUntilReflected, explainConflict, retryWhileProcessing } from './pollUntil.ts'
import { ApiError } from '../errors.ts'

export type MailRedirection = {
  id: string
  domain: string
  from: string
  to: string
  localCopy: boolean
}

export async function listMailRedirections(client: OvhClient, domain: string, from?: string): Promise<MailRedirection[]> {
  const ids = await client.request<string[]>('GET', `/email/domain/${domain}/redirection`, from ? { from } : undefined)
  return Promise.all(
    ids.map((id) => client.request<MailRedirection>('GET', `/email/domain/${domain}/redirection/${id}`)),
  )
}

export async function fetchMailRedirection(client: OvhClient, domain: string, id: string): Promise<MailRedirection> {
  return client.request<MailRedirection>('GET', `/email/domain/${domain}/redirection/${id}`)
}

export type AddMailRedirectionParams = {
  domain: string
  from: string
  to: string
  /** Also has OVH add a redirection of the address to itself, so that its mailbox still gets the mail. */
  localCopy?: boolean
}

export function prepareAddMailRedirection(params: AddMailRedirectionParams): ActionDiff {
  return diffCreate({ from: params.from, to: params.to })
}

export async function applyAddMailRedirection(client: OvhClient, params: AddMailRedirectionParams): Promise<MailRedirection> {
  // OVH's POST here kicks off an async task and responds with *that task*
  // (an `{ id, action, type, … }` shape), not the redirection — the
  // redirection's own id only shows up once the listing catches up, so it's
  // found by diffing the id list rather than trusted from the POST response.
  const idsBefore = await client.request<string[]>('GET', `/email/domain/${params.domain}/redirection`)
  await explainConflict(() =>
    client.request('POST', `/email/domain/${params.domain}/redirection`, {
      from: params.from,
      to: params.to,
      localCopy: params.localCopy ?? false,
    }),
  )
  let createdId: string | undefined
  await waitUntilReflected(async () => {
    const ids = await client.request<string[]>('GET', `/email/domain/${params.domain}/redirection`)
    createdId = ids.find((id) => !idsBefore.includes(id))
    return createdId !== undefined
  })
  if (!createdId) throw new ApiError(`Redirection for ${params.from} was created but OVH hasn't listed it yet — check "mail-redirect list" shortly.`, 'ovh_not_yet_listed')
  return fetchMailRedirection(client, params.domain, createdId)
}

export function prepareRemoveMailRedirection(before: MailRedirection): ActionDiff {
  return diffDelete({ from: before.from, to: before.to })
}

export async function applyRemoveMailRedirection(client: OvhClient, domain: string, id: string): Promise<void> {
  await explainConflict(() => client.request('DELETE', `/email/domain/${domain}/redirection/${id}`))
  await waitUntilReflected(async () => {
    const ids = await client.request<string[]>('GET', `/email/domain/${domain}/redirection`)
    return !ids.includes(id)
  })
}

/** All redirections sharing one `from` address — OVH itself has no such grouping (one id per from/to pair), but the UI treats them as a single "who does this address forward to" entry. */
export type RedirectionGroup = {
  from: string
  redirections: MailRedirection[]
}

export function groupRedirectionsByFrom(redirections: MailRedirection[]): RedirectionGroup[] {
  const byFrom = new Map<string, MailRedirection[]>()
  for (const redirection of redirections) {
    const group = byFrom.get(redirection.from)
    if (group) group.push(redirection)
    else byFrom.set(redirection.from, [redirection])
  }
  return [...byFrom.entries()].map(([from, group]) => ({ from, redirections: group }))
}

/**
 * OVH has no endpoint to change a redirection's `to` in place — editing a
 * group of redirections that share a `from` means deleting the ones whose
 * destination is no longer wanted and creating the newly added ones.
 * Existing destinations left untouched in `desiredTos` are neither deleted
 * nor recreated.
 */
export function planRedirectionRecipients(existing: MailRedirection[], desiredTos: string[]): { toDelete: MailRedirection[]; toCreate: string[] } {
  const { added, removed } = compareRecipients(existing, ({ to }) => to, desiredTos)
  return { toDelete: removed, toCreate: added }
}

/** What sets the recipients there are apart from those wanted, whatever their case. */
export function compareRecipients<T>(current: T[], emailOf: (item: T) => string, wanted: string[]): { added: string[]; removed: T[] } {
  const currentEmails = new Set(current.map((item) => emailOf(item).toLowerCase()))
  const wantedEmails = new Set(wanted.map((email) => email.toLowerCase()))
  return { added: wanted.filter((email) => !currentEmails.has(email.toLowerCase())), removed: current.filter((item) => !wantedEmails.has(emailOf(item).toLowerCase())) }
}

export type RedirectionChangeParams = {
  domain: string
  from: string
  toDelete: MailRedirection[]
  toCreate: string[]
}

export function prepareRedirectionChanges({ from, toDelete, toCreate }: RedirectionChangeParams): ActionDiff[] {
  return [...toDelete.map((r) => diffDelete({ from: r.from, to: r.to })), ...toCreate.map((to) => diffCreate({ from, to }))]
}

export async function applyRedirectionChanges(client: OvhClient, { domain, from, toDelete, toCreate }: RedirectionChangeParams): Promise<void> {
  // Re-read what OVH holds right now so a re-run after a partial failure
  // doesn't try to recreate (or re-delete) what already went through.
  const current = await listMailRedirections(client, domain, from)
  const currentIds = new Set(current.map((r) => r.id))
  const currentTos = new Set(current.map((r) => r.to))
  for (const redirection of toDelete.filter((r) => currentIds.has(r.id))) {
    await retryWhileProcessing(() => applyRemoveMailRedirection(client, domain, redirection.id))
  }
  for (const to of toCreate.filter((to) => !currentTos.has(to))) {
    await retryWhileProcessing(() => applyAddMailRedirection(client, { domain, from, to }))
  }
}
