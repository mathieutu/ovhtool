import { createHash } from 'node:crypto'
import type { OvhClient } from '../ovhClient.ts'
import { normalizeTargets } from '../cliPure.ts'
import { diffCreate, diffDelete, diffUpdate, isNoop, type DiffAction, type FieldChange } from '../diff.ts'
import { ValidationError, nullIfNotFound, toOvhtoolError } from '../errors.ts'
import { applyChangeMailPassword, applyCreateMailAccount, applyDeleteMailAccount, fetchMailAccount, formatBytes, formatMb, MAIL_SIZES_MB, parseMailSizeMb, preparePasswdMailAccount } from './mail.ts'
import { applyAddSubscriber, applyCreateResponder, applyDeleteResponder, applyRemoveSubscriber, applyUpdateResponder, fetchMailingList, fetchResponder } from './mailExtras.ts'
import { domainOf, normalize, repairEncoding, type MailGraph, type MailGraphLoader } from './mailGraph.ts'
import { applyAddMailRedirection, applyRemoveMailRedirection, compareRecipients, listMailRedirections } from './mailRedirect.ts'
import { retryWhileProcessing, waitFor, type WaitOptions } from './pollUntil.ts'

/** What an auto-reply says, when, and what becomes of the mail it answers. */
export type ResponderSettings = {
  message: string
  from?: string
  to?: string
  /** If false, OVH drops the mail once answered. */
  keepsMail: boolean
  /** Where the mail kept is delivered, instead of the mailbox. */
  copyTo?: string
}

/** All that can be changed of an address, as OVH holds it right now. Absent parts don't exist. */
export type AddressState = {
  /** Without the redirection to itself that stands for a local copy, whose ids are in `copies`. */
  recipients: { id: string; to: string }[]
  copies: string[]
  mailbox?: { size: number; description: string }
  /** A mailing list, its name written as OVH does. */
  list?: { name: string; subscribers: string[] }
  /** `isRepaired`: OVH returned the message badly encoded. */
  responder?: ResponderSettings & { isRepaired: boolean }
}

/** A change asked for on one address, given as what is wanted in the end. Passwords are kept out of it, so it can be shown. */
export type MailChange =
  | { type: 'recipients'; recipients: string[]; keepsCopy: boolean }
  | { type: 'subscribers'; subscribers: string[] }
  | { type: 'create-mailbox'; size: number; description?: string }
  | { type: 'delete-mailbox' }
  | { type: 'password' }
  | ({ type: 'responder' } & ResponderSettings)
  | { type: 'delete-responder' }

/** One call to OVH. `changes` details what its label doesn't say. */
export type ChangeStep = { label: string; action: DiffAction; changes: FieldChange[]; run: (client: OvhClient, password: string) => Promise<unknown> }

export type ChangePreview = { account: string; steps: Omit<ChangeStep, 'run'>[]; warnings: string[] }

export type ChangeOutcome = {
  /** Labels of the steps OVH accepted, and of those not even tried. */
  done: string[]
  left: string[]
  /** `reason`: OVH said no, it broke down before answering so that step may have been applied or not, or nothing was sent for it. */
  failure?: { step: string; message: string; reason: 'refused' | 'unknown' | 'not-sent' }
  /** Whether OVH already shows the change: it works in the background. */
  isConfirmed: boolean
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const nameOf = (email: string) => email.slice(0, email.lastIndexOf('@'))
/** The one way dates are written here, so that two of them compare. */
const isoDate = (date: string) => new Date(date).toISOString().replace(/\.\d{3}Z$/, '+00:00')
const cleanText = (text: string) => text.replace(/\r\n?/g, '\n').trim()

export async function readAddressState(client: OvhClient, email: string): Promise<AddressState> {
  const [name, domain] = [nameOf(email), domainOf(email)]
  const [redirections, mailbox, list, responder] = await Promise.all([
    listMailRedirections(client, domain, email),
    nullIfNotFound(() => fetchMailAccount(client, domain, name)),
    fetchMailingList(client, domain, name),
    nullIfNotFound(() => fetchResponder(client, domain, name)),
  ])
  const own = redirections.filter(({ from }) => normalize(from) === email).sort((a, b) => a.id.localeCompare(b.id))
  const content = responder?.content ?? ''
  // Passed on to itself, the mail is simply delivered.
  const copyTo = normalize(responder?.copyTo ?? '').replace(email, '')
  return {
    recipients: own.filter(({ to }) => normalize(to) !== email).map(({ id, to }) => ({ id, to })),
    copies: own.filter(({ to }) => normalize(to) === email).map(({ id }) => id),
    ...(mailbox ? { mailbox: { size: mailbox.size, description: mailbox.description ?? '' } } : {}),
    ...(list ? { list: { name: list.name, subscribers: list.subscribers.toSorted() } } : {}),
    ...(responder
      ? {
          responder: {
            message: cleanText(repairEncoding(content)),
            ...(responder.from ? { from: isoDate(responder.from) } : {}),
            ...(responder.to ? { to: isoDate(responder.to) } : {}),
            keepsMail: responder.copy,
            ...(responder.copy && copyTo ? { copyTo } : {}),
            isRepaired: repairEncoding(content) !== content,
          },
        }
      : {}),
  }
}

/** Tells two states apart without sending one back and forth. */
const versionOf = (state: AddressState) => createHash('sha256').update(JSON.stringify(state)).digest('hex')

// ---------------------------------------------------------------------------
// What the page asks for
// ---------------------------------------------------------------------------

/** Kept narrow, since the name goes into the path of the calls. */
export function parseManagedAddress(raw: unknown): string {
  const email = typeof raw === 'string' ? normalize(raw) : ''
  if (!/^[a-z0-9._+-]+@[^\s@/]+$/.test(email) || /^\.+@/.test(email)) throw new ValidationError(`Not an address that can be set up: "${email}". Use letters, digits, ".", "_", "+" and "-".`, 'invalid_address')
  return email
}

/** A name without a domain gets the one of `source`, as in the CLI. */
function parseTargets(raw: unknown, source: string): string[] {
  if (!Array.isArray(raw) || !raw.every((target) => typeof target === 'string')) throw new ValidationError('A list of addresses is expected.', 'invalid_address')
  const targets = normalizeTargets(raw.map(normalize), source)
  const wrong = targets.find((target) => !/^[^\s@/<>()"]+@[^\s@/<>()"]+\.[^\s@/<>()"]+$/.test(target))
  if (wrong !== undefined) throw new ValidationError(`Not an email address: "${wrong}".`, 'invalid_address')
  return targets
}

function parseDate(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) throw new ValidationError('Not a date.', 'invalid_date')
  return isoDate(raw)
}

export function parseMailChange(raw: unknown, email: string): MailChange {
  const asked = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  switch (asked.type) {
    case 'recipients': {
      const recipients = parseTargets(asked.recipients, email)
      if (recipients.includes(email)) throw new ValidationError(`${email} can't be its own recipient. To keep its mail, choose to keep a copy.`, 'invalid_address')
      return { type: 'recipients', recipients, keepsCopy: asked.keepsCopy === true }
    }
    case 'subscribers': {
      const subscribers = parseTargets(asked.subscribers, email)
      if (subscribers.includes(email)) throw new ValidationError(`${email} can't subscribe to itself.`, 'invalid_address')
      return { type: 'subscribers', subscribers }
    }
    case 'create-mailbox': {
      const description = typeof asked.description === 'string' ? asked.description.trim() : ''
      return { type: 'create-mailbox', size: parseMailSizeMb(Number(asked.size)), ...(description ? { description } : {}) }
    }
    case 'responder': {
      const message = typeof asked.message === 'string' ? cleanText(asked.message) : ''
      if (!message) throw new ValidationError('The auto-reply needs a message.', 'missing_message')
      const [from, to] = [parseDate(asked.from), parseDate(asked.to)]
      if (from && to && Date.parse(to) <= Date.parse(from)) throw new ValidationError('The auto-reply must end after it starts.', 'invalid_date')
      const keepsMail = asked.keepsMail === true
      const [copyTo] = keepsMail && asked.copyTo ? parseTargets([asked.copyTo], email) : []
      if (copyTo === email) throw new ValidationError('To deliver the mail to this very address, choose its mailbox.', 'invalid_address')
      return { type: 'responder', message, ...(from ? { from } : {}), ...(to ? { to } : {}), keepsMail, ...(copyTo ? { copyTo } : {}) }
    }
    case 'delete-mailbox':
    case 'password':
    case 'delete-responder':
      return { type: asked.type }
    default:
      throw new ValidationError('Unknown change.', 'invalid_change')
  }
}

// ---------------------------------------------------------------------------
// From what is to what is wanted
// ---------------------------------------------------------------------------

const describeResponder = ({ message, from, to, keepsMail, copyTo }: ResponderSettings) => ({
  message,
  starts: from,
  ends: to,
  'mail answered': keepsMail ? (copyTo ? `passed on to ${copyTo}` : 'delivered to the mailbox') : 'not kept',
})
const isSameDelivery = (a: ResponderSettings, b: ResponderSettings) => a.keepsMail === b.keepsMail && a.copyTo === b.copyTo

/**
 * The calls that turn `state` into what `change` asks for; none if it's already so.
 * What is added goes first: stopping halfway then leaves mail reaching too many people rather than nobody.
 */
export function planChange(email: string, state: AddressState, change: MailChange): ChangeStep[] {
  const [name, domain] = [nameOf(email), domainOf(email)]
  const missing = (what: string) => new ValidationError(`${email} has no ${what}.`, 'not_found')

  switch (change.type) {
    case 'recipients': {
      const { added, removed } = compareRecipients(state.recipients, ({ to }) => to, change.recipients)
      // Without any recipient, a mailbox gets its mail anyway: there is no copy to add.
      const addsCopy = change.keepsCopy && state.copies.length === 0 && change.recipients.length > 0
      const add = (to: string, localCopy: boolean) => (client: OvhClient) => applyAddMailRedirection(client, { domain, from: email, to, localCopy })
      const remove = (id: string) => (client: OvhClient) => applyRemoveMailRedirection(client, domain, id)
      return [
        ...added.map((to, i): ChangeStep => ({ label: `Redirect ${email} to ${to}${addsCopy && i === 0 ? ', and keep a copy' : ''}`, action: 'create', changes: [], run: add(to, addsCopy && i === 0) })),
        // OVH lists a local copy as a redirection to itself.
        ...(addsCopy && added.length === 0 ? [{ label: `Keep a copy in ${email}`, action: 'create' as const, changes: [], run: add(email, false) }] : []),
        ...removed.map(({ id, to }): ChangeStep => ({ label: `Stop redirecting ${email} to ${to}`, action: 'delete', changes: [], run: remove(id) })),
        ...(change.keepsCopy ? [] : state.copies).map((id): ChangeStep => ({ label: `Stop keeping a copy in ${email}`, action: 'delete', changes: [], run: remove(id) })),
      ]
    }
    case 'subscribers': {
      if (!state.list) throw missing('mailing list')
      const list = state.list.name
      const { added, removed } = compareRecipients(state.list.subscribers, (subscriber) => subscriber, change.subscribers)
      return [
        ...added.map((subscriber): ChangeStep => ({ label: `Subscribe ${subscriber} to ${email}`, action: 'create', changes: [], run: (client) => applyAddSubscriber(client, domain, list, subscriber) })),
        ...removed.map((subscriber): ChangeStep => ({ label: `Unsubscribe ${subscriber} from ${email}`, action: 'delete', changes: [], run: (client) => applyRemoveSubscriber(client, domain, list, subscriber) })),
      ]
    }
    case 'create-mailbox': {
      if (state.mailbox) throw new ValidationError(`${email} already has a mailbox.`, 'already_exists')
      const { size, description } = change
      const run = (client: OvhClient, password: string) => applyCreateMailAccount(client, { domain, accountName: name, password, size, description })
      return [{ label: `Create the mailbox ${email}`, ...diffCreate({ size: formatMb(size), ...(description ? { description } : {}) }), run }]
    }
    case 'delete-mailbox': {
      if (!state.mailbox) throw missing('mailbox')
      const { size, description } = state.mailbox
      return [{ label: `Delete the mailbox ${email} and all its messages`, ...diffDelete({ size: formatBytes(size), ...(description ? { description } : {}) }), run: (client) => applyDeleteMailAccount(client, domain, name) }]
    }
    case 'password': {
      if (!state.mailbox) throw missing('mailbox')
      return [{ label: `Change the password of ${email}`, ...preparePasswdMailAccount(), run: (client, password) => applyChangeMailPassword(client, { domain, accountName: name, password }) }]
    }
    case 'responder': {
      const { type: _, ...wanted } = change
      const { message, from, to, keepsMail, copyTo } = wanted
      const create = (client: OvhClient) => applyCreateResponder(client, domain, { account: name, content: message, copy: keepsMail, copyTo, from, to })
      if (!state.responder) return [{ label: `Create the auto-reply of ${email}`, ...diffCreate(definedOnly(describeResponder(wanted))), run: create }]
      const diff = diffUpdate(describeResponder(state.responder), describeResponder(wanted))
      if (isNoop(diff)) return []
      if (isSameDelivery(state.responder, wanted)) return [{ label: `Change the auto-reply of ${email}`, ...diff, run: (client) => applyUpdateResponder(client, domain, name, { content: message, from, to }) }]
      return [
        { label: `Delete the auto-reply of ${email}`, action: 'delete', changes: [], run: (client) => applyDeleteResponder(client, domain, name) },
        { label: 'Create it again, changed', action: 'create', changes: diff.changes, run: create },
      ]
    }
    case 'delete-responder': {
      if (!state.responder) throw missing('auto-reply')
      return [{ label: `Delete the auto-reply of ${email}`, ...diffDelete(definedOnly(describeResponder(state.responder))), run: (client) => applyDeleteResponder(client, domain, name) }]
    }
  }
}

const definedOnly = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))

/** Whether what `change` asked for shows in `state`. A password never does. */
function isReflected(email: string, state: AddressState, change: MailChange): boolean {
  switch (change.type) {
    case 'create-mailbox':
      return state.mailbox !== undefined
    case 'delete-mailbox':
      return state.mailbox === undefined
    case 'delete-responder':
      return state.responder === undefined
    case 'password':
      return true
    default:
      return planChange(email, state, change).length === 0
  }
}

// ---------------------------------------------------------------------------
// What a change implies beyond its own diff
// ---------------------------------------------------------------------------

function warningsOf(email: string, state: AddressState, change: MailChange, graph: MailGraph): string[] {
  const byEmail = new Map(graph.addresses.map((address) => [address.email, address]))
  const domainNamed = (name: string) => graph.domains.find(({ domain }) => domain.toLowerCase() === name)
  const isMissing = (target: string) => {
    const [address, domain] = [byEmail.get(target), domainNamed(domainOf(target))]
    return address ? address.kind === 'missing' : Boolean(domain?.known && !domain.mailElsewhere)
  }
  const leadsBack = (target: string) => {
    const seen = new Set([target])
    for (const next of seen) for (const other of byEmail.get(next)?.to ?? []) seen.add(other)
    return seen.has(email)
  }
  const aboutTargets = (targets: string[]) => [
    ...targets.filter(isMissing).map((target) => `${target} is not set up on its domain: mail sent there may be lost.`),
    ...targets.filter(leadsBack).map((target) => `${target} already sends its mail back to ${email}: this makes a loop.`),
  ]
  const sources = byEmail.get(email)?.from ?? []
  const lostSources = sources.length ? [`Still sending mail here: ${sources.slice(0, 5).join(', ')}${sources.length > 5 ? ` and ${sources.length - 5} more` : ''}.`] : []
  const elsewhere = domainNamed(domainOf(email))?.mailElsewhere

  const own = (): string[] => {
    switch (change.type) {
      case 'recipients': {
        const isGone = change.recipients.length === 0 && !state.mailbox && !state.list && !state.responder && !(change.keepsCopy && state.copies.length)
        return [
          ...(isGone ? [`Nothing will be left of ${email}: mail sent to it will be lost.`, ...lostSources] : []),
          ...(state.mailbox && change.recipients.length > 0 && !change.keepsCopy ? ['No copy is kept: new mail only goes to the recipients, not to the mailbox.'] : []),
          ...aboutTargets(compareRecipients(state.recipients, ({ to }) => to, change.recipients).added),
        ]
      }
      case 'subscribers':
        return aboutTargets(compareRecipients(state.list?.subscribers ?? [], (subscriber) => subscriber, change.subscribers).added)
      case 'create-mailbox':
        return state.recipients.length > 0 && state.copies.length === 0 ? [`${email} already redirects its mail without keeping a copy: the mailbox may stay empty.`] : []
      case 'delete-mailbox': {
        const messages = byEmail.get(email)?.usage?.messages
        return [
          `Its messages${messages ? ` (${messages.toLocaleString('en')} when OVH last counted)` : ''} are erased for good. OVH has no way to get them back.`,
          ...(state.recipients.length || state.responder ? ['Its redirections and auto-reply are not part of this change: check what is left of them afterwards.'] : []),
          ...lostSources,
        ]
      }
      case 'responder':
        return [
          ...(change.keepsMail ? [] : ['Mail received while it answers is not kept: nobody will be able to read it.']),
          ...(state.responder && !isSameDelivery(state.responder, change) ? ['OVH cannot change what becomes of the mail answered, so the auto-reply is deleted, then created again. Nothing is answered in between.'] : []),
          ...(state.responder?.isRepaired ? ['OVH returns the current message with broken accents. They are repaired here, and sent back repaired.'] : []),
          ...(change.copyTo ? aboutTargets([change.copyTo]) : []),
        ]
      default:
        return []
    }
  }
  return [...(elsewhere ? [`The mail of this domain goes to ${elsewhere}, not to OVH: this has no effect on it for now.`] : []), ...own()]
}

// ---------------------------------------------------------------------------
// Read, preview, apply
// ---------------------------------------------------------------------------

/** Same client, telling whether a write went out and whether OVH accepted it: the calls around it can fail too. */
function trackWrite(client: OvhClient): { client: OvhClient; isSent: () => boolean; isAccepted: () => boolean } {
  let [isSent, isAccepted] = [false, false]
  return {
    isSent: () => isSent,
    isAccepted: () => isAccepted,
    client: {
      async request(method, path, params) {
        if (method === 'GET') return client.request(method, path, params)
        isSent = true
        const answer = await client.request<any>(method, path, params)
        isAccepted = true
        return answer
      },
    },
  }
}

/** The address isn't as it was when the change was prepared. Nothing was sent. */
export class StaleStateError extends ValidationError {
  constructor(email: string) {
    super(`${email} has changed at OVH in the meantime. Nothing was applied.`, 'stale_state')
  }
}

export type MailEditor = {
  read: (email: unknown) => Promise<{ email: string; account: string; state: AddressState; version: string; mailboxSizes: { mb: number; label: string }[] }>
  /** What `change` would do, sending nothing. `version`: the state it was prepared from, as given by `read`. */
  preview: (email: unknown, change: unknown, version: unknown) => Promise<ChangePreview>
  /**
   * Applies it, then loads its domain again. Rejects only if nothing was sent.
   * `typed`: what goes with the change without being part of it. Deleting a mailbox takes its address as `confirmation`.
   */
  apply: (email: unknown, change: unknown, version: unknown, typed?: { password?: unknown; confirmation?: unknown }) => Promise<ChangeOutcome>
}

const CONFIRMATION_WAIT: WaitOptions = { attempts: 10, delayMs: 1500 }

/** Changes the addresses `loader` knows of, through the account each domain is read from. One change at a time. */
export function createMailEditor(loader: MailGraphLoader, wait: WaitOptions = CONFIRMATION_WAIT): MailEditor {
  let isApplying = false

  function locate(raw: unknown) {
    const email = parseManagedAddress(raw)
    const owner = loader.ownerOf(domainOf(email))
    if (!owner) throw new ValidationError(`No loaded account manages ${domainOf(email)}.`, 'no_account_found')
    return { email, ...owner }
  }

  /** Always from what OVH holds now, never from what the page or the graph believes. */
  async function prepare(rawEmail: unknown, rawChange: unknown, version: unknown) {
    const located = locate(rawEmail)
    const change = parseMailChange(rawChange, located.email)
    const state = await readAddressState(located.client, located.email)
    if (versionOf(state) !== version) throw new StaleStateError(located.email)
    return { ...located, change, state, steps: planChange(located.email, state, change) }
  }

  async function run(steps: ChangeStep[], client: OvhClient, password: string): Promise<Omit<ChangeOutcome, 'isConfirmed'>> {
    const labels = steps.map(({ label }) => label)
    for (const [i, step] of steps.entries()) {
      const tracked = trackWrite(client)
      try {
        await retryWhileProcessing(() => step.run(tracked.client, password))
      } catch (error) {
        // Only looking at the result failed: whether it shows is checked at the end anyway.
        if (tracked.isAccepted()) continue
        const { message, code } = toOvhtoolError(error)
        const isBreakdown = code === 'ovh_unreachable' || code.startsWith('ovh_http_5')
        return { done: labels.slice(0, i), left: labels.slice(i + 1), failure: { step: step.label, message, reason: !tracked.isSent() ? 'not-sent' : isBreakdown ? 'unknown' : 'refused' } }
      }
    }
    return { done: labels, left: [] }
  }

  return {
    async read(raw) {
      const { email, account, client } = locate(raw)
      const state = await readAddressState(client, email)
      return { email, account, state, version: versionOf(state), mailboxSizes: MAIL_SIZES_MB.map((mb) => ({ mb, label: formatMb(mb) })) }
    },
    async preview(rawEmail, rawChange, version) {
      const { email, account, change, state, steps } = await prepare(rawEmail, rawChange, version)
      return { account, steps: steps.map(({ label, action, changes }) => ({ label, action, changes })), warnings: steps.length ? warningsOf(email, state, change, loader.graph()) : [] }
    },
    async apply(rawEmail, rawChange, version, { password, confirmation } = {}) {
      if (isApplying) throw new ValidationError('Another change is being applied. Try again once it is done.', 'busy')
      isApplying = true
      try {
        const { email, client, change, steps } = await prepare(rawEmail, rawChange, version)
        const needsPassword = change.type === 'create-mailbox' || change.type === 'password'
        if (needsPassword && !(typeof password === 'string' && password.trim())) throw new ValidationError('A password is required.', 'missing_password')
        if (change.type === 'delete-mailbox' && !(typeof confirmation === 'string' && normalize(confirmation) === email)) throw new ValidationError(`To delete this mailbox, type its address: ${email}.`, 'confirmation_required')
        const outcome = await run(steps, client, needsPassword ? (password as string) : '')
        const isConfirmed = !outcome.failure && (await waitFor(async () => isReflected(email, await readAddressState(client, email), change), wait))
        await loader.reload(domainOf(email))
        return { ...outcome, isConfirmed }
      } finally {
        isApplying = false
      }
    },
  }
}
