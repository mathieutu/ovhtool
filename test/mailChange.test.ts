import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMailEditor, parseMailChange, planChange, readAddressState, type AddressState } from '../src/commands/mailChange.ts'
import { createMailGraphLoader, type MailDomainContents } from '../src/commands/mailGraph.ts'
import { serveMailGraph } from '../src/web/mailGraphServer.ts'
import { ApiError, ValidationError } from '../src/errors.ts'
import { fakeOvh, type FakeDomain, type FakeOvh } from './fakeOvh.ts'

const EMAIL = 'info@a.test'
const empty: AddressState = { recipients: [], copies: [] }
const labels = (steps: { label: string }[]) => steps.map((s) => s.label)

async function editorOn(contents: Record<string, FakeDomain>) {
  const ovh = fakeOvh(contents)
  const stored: [string, MailDomainContents][] = []
  const loader = createMailGraphLoader([{ account: 'perso', client: ovh }], { store: (_, domain, c) => stored.push([domain, c]) })
  await (await loader.start()).finished
  stored.length = 0
  const editor = createMailEditor(loader, { attempts: 2, delayMs: 1 })
  /** Reads, then applies, as the page does. */
  const change = async (email: string, wanted: Record<string, unknown>, typed?: { password?: string; confirmation?: string }) => editor.apply(email, wanted, (await editor.read(email)).version, typed)
  return { ovh, loader, editor, stored, change }
}

const calls = (ovh: FakeOvh) => ovh.writes.map((w) => w.call.replace('/email/domain/', ''))

test('planChange adds recipients before it removes any, and leaves the local copy alone', () => {
  const state: AddressState = { ...empty, recipients: [{ id: '1', to: 'Old@x.test' }, { id: '2', to: 'Kept@x.test' }], copies: ['3'], mailbox: { size: 1, description: '' } }
  const wanted = parseMailChange({ type: 'recipients', recipients: ['kept@x.test', ' new@x.test ', 'bob', 'new@x.test'], keepsCopy: true }, EMAIL)
  assert.deepEqual(labels(planChange(EMAIL, state, wanted)), [`Redirect ${EMAIL} to new@x.test`, `Redirect ${EMAIL} to bob@a.test`, `Stop redirecting ${EMAIL} to Old@x.test`])
  assert.deepEqual(labels(planChange(EMAIL, state, { type: 'recipients', recipients: ['old@x.test', 'kept@x.test'], keepsCopy: false })), [`Stop keeping a copy in ${EMAIL}`])
})

test('planChange only adds a copy next to a recipient', () => {
  const state: AddressState = { ...empty, mailbox: { size: 1, description: '' } }
  assert.deepEqual(planChange(EMAIL, state, { type: 'recipients', recipients: [], keepsCopy: true }), [])
  assert.deepEqual(labels(planChange(EMAIL, state, { type: 'recipients', recipients: ['b@x.test', 'c@x.test'], keepsCopy: true })), [`Redirect ${EMAIL} to b@x.test, and keep a copy`, `Redirect ${EMAIL} to c@x.test`])
  assert.deepEqual(labels(planChange(EMAIL, { ...state, recipients: [{ id: '1', to: 'b@x.test' }] }, { type: 'recipients', recipients: ['b@x.test'], keepsCopy: true })), [`Keep a copy in ${EMAIL}`])
})

test('parseMailChange refuses what OVH should never be sent', () => {
  for (const change of [
    null,
    { type: 'nope' },
    { type: 'recipients', recipients: 'b@x.test' },
    { type: 'recipients', recipients: ['b@x'] },
    { type: 'recipients', recipients: ['../x@x.test/..'] },
    { type: 'recipients', recipients: [EMAIL] },
    { type: 'create-mailbox', size: 42 },
    { type: 'responder', message: ' ' },
    { type: 'responder', message: 'Away', from: '2027-02-01', to: '2027-01-01' },
    { type: 'responder', message: 'Away', keepsMail: true, copyTo: EMAIL },
  ]) assert.throws(() => parseMailChange(change, EMAIL), ValidationError, JSON.stringify(change))
})

test('changing recipients goes through OVH, then loads and saves that domain only', async () => {
  const { ovh, loader, change, stored } = await editorOn({ 'a.test': { accounts: { info: {} }, redirections: [[EMAIL, 'old@x.test'], ['other@a.test', EMAIL]] }, 'b.test': {} })
  const outcome = await change(EMAIL, { type: 'recipients', recipients: ['new@x.test'], keepsCopy: true })
  assert.deepEqual([outcome.failure, outcome.isConfirmed, outcome.done.length], [undefined, true, 2])
  assert.deepEqual(ovh.writes[0]!.body, { from: EMAIL, to: 'new@x.test', localCopy: true })
  assert.deepEqual(ovh.domains['a.test']!.redirections, [['other@a.test', EMAIL], [EMAIL, 'new@x.test'], [EMAIL, EMAIL]])
  const info = loader.graph().addresses.find((a) => a.email === EMAIL)!
  assert.deepEqual([info.to, info.keepsCopy], [['new@x.test'], true])
  assert.deepEqual(stored.map(([domain]) => domain), ['a.test'])
})

test('nothing is sent when the address has changed since it was read', async () => {
  const { ovh, editor } = await editorOn({ 'a.test': { redirections: [[EMAIL, 'b@x.test']] } })
  const { version } = await editor.read(EMAIL)
  const change = { type: 'recipients', recipients: [], keepsCopy: false }
  assert.equal((await editor.preview(EMAIL, change, version)).steps.length, 1)
  ovh.domains['a.test']!.redirections.push([EMAIL, 'someone@x.test'])
  for (const attempt of [editor.preview, editor.apply]) await assert.rejects(attempt(EMAIL, change, version), { code: 'stale_state' })
  assert.deepEqual(ovh.writes, [])
})

test('a change stopped halfway tells what was applied, what failed and what was not tried', async () => {
  const { ovh, loader, change } = await editorOn({ 'a.test': { redirections: [[EMAIL, 'old@x.test']] } })
  ovh.before = (call) => {
    if (call.startsWith('POST') && ovh.writes.length === 1) throw new ApiError('Quota reached', 'ovh_http_403')
  }
  const outcome = await change(EMAIL, { type: 'recipients', recipients: ['b@x.test', 'c@x.test'], keepsCopy: false })
  assert.deepEqual(outcome, {
    done: [`Redirect ${EMAIL} to b@x.test`],
    left: [`Stop redirecting ${EMAIL} to old@x.test`],
    failure: { step: `Redirect ${EMAIL} to c@x.test`, message: 'Quota reached', reason: 'refused' },
    isConfirmed: false,
  })
  assert.deepEqual(loader.graph().addresses.find((a) => a.email === EMAIL)!.to, ['b@x.test', 'old@x.test'])
})

test('a connection lost while writing leaves the outcome unknown, and the write is not repeated', async () => {
  const { ovh, change } = await editorOn({ 'a.test': { lists: { info: [] } } })
  let attempts = 0
  ovh.before = (call) => {
    if (!call.startsWith('POST')) return
    attempts++
    throw new ApiError('No usable answer from OVH', 'ovh_unreachable')
  }
  const { failure } = await change(EMAIL, { type: 'subscribers', subscribers: ['b@x.test'] })
  assert.deepEqual([failure?.reason, attempts], ['unknown', 1])
})

test('only one change is applied at a time', async () => {
  const { editor } = await editorOn({ 'a.test': { accounts: { info: {} } } })
  const { version } = await editor.read(EMAIL)
  const first = editor.apply(EMAIL, { type: 'delete-mailbox' }, version, { confirmation: EMAIL })
  await assert.rejects(editor.apply(EMAIL, { type: 'delete-mailbox' }, version), { code: 'busy' })
  assert.equal((await first).isConfirmed, true)
})

test('mailboxes are created, given a password and deleted, and the password shows nowhere', async () => {
  const { ovh, editor, loader, change } = await editorOn({ 'a.test': {} })
  const wanted = { type: 'create-mailbox', size: '1000', description: 'Front desk' }
  const { version } = await editor.read(EMAIL)
  await assert.rejects(editor.apply(EMAIL, wanted, version), { code: 'missing_password' })
  assert.equal(ovh.writes.length, 0)

  const created = await change(EMAIL, wanted, { password: 'S3cret-one' })
  assert.deepEqual(ovh.writes[0]!.body, { accountName: 'info', password: 'S3cret-one', size: 1_000_000_000, description: 'Front desk' })
  await assert.rejects(change(EMAIL, wanted, { password: 'x' }), { code: 'already_exists' })
  const preview = await editor.preview(EMAIL, { type: 'password', password: 'S3cret-two' }, (await editor.read(EMAIL)).version)
  const changed = await change(EMAIL, { type: 'password' }, { password: 'S3cret-two' })
  assert.deepEqual(ovh.writes[1], { call: 'POST /email/domain/a.test/account/info/changePassword', body: { password: 'S3cret-two' } })
  assert.doesNotMatch(JSON.stringify([created, preview, changed, loader.graph()]), /S3cret/)

  const writes = ovh.writes.length
  for (const confirmation of [undefined, 'inf@a.test']) await assert.rejects(change(EMAIL, { type: 'delete-mailbox' }, { confirmation }), { code: 'confirmation_required' })
  assert.equal(ovh.writes.length, writes)
  assert.equal((await change(EMAIL, { type: 'delete-mailbox' }, { confirmation: ' Info@a.test' })).isConfirmed, true)
  assert.deepEqual(loader.graph().addresses, [])
})

test('subscribers are added and removed one call each', async () => {
  const { ovh, change } = await editorOn({ 'a.test': { lists: { info: ['b@x.test', 'c@x.test'] } } })
  await change(EMAIL, { type: 'subscribers', subscribers: ['c@x.test', 'd+e@x.test'] })
  assert.deepEqual(calls(ovh), ['POST a.test/mailingList/info/subscriber', 'DELETE a.test/mailingList/info/subscriber/b%40x.test'])
  await assert.rejects(change('nolist@a.test', { type: 'subscribers', subscribers: [] }), { code: 'not_found' })
})

test('an auto-reply is updated in place, unless what becomes of the mail changes', async () => {
  const { ovh, editor, change } = await editorOn({ 'a.test': { accounts: { info: {} } } })
  const away = { type: 'responder', message: 'Away', keepsMail: true, from: '2027-01-01T00:00:00Z' }
  await change(EMAIL, away)
  await change(EMAIL, { ...away, message: 'Back soon', from: '' })
  assert.deepEqual(ovh.writes[1]!.body, { content: 'Back soon', from: null, to: null })
  const dropped = { type: 'responder', message: 'Back soon', keepsMail: false }
  const { steps, warnings } = await editor.preview(EMAIL, dropped, (await editor.read(EMAIL)).version)
  assert.deepEqual(steps.map((s) => s.action), ['delete', 'create'])
  assert.equal(warnings.length, 2)
  await change(EMAIL, dropped)
  await change(EMAIL, { type: 'delete-responder' })
  assert.deepEqual(calls(ovh), ['POST a.test/responder', 'PUT a.test/responder/info', 'DELETE a.test/responder/info', 'POST a.test/responder', 'DELETE a.test/responder/info'])
})

test('a badly encoded auto-reply is sent back repaired', async () => {
  const content = Buffer.from('Fermé cet été', 'utf8').toString('latin1')
  const { ovh, editor, change } = await editorOn({ 'a.test': { accounts: { info: {} }, responders: { info: { copy: true, copyTo: '', content } } } })
  const { state } = await editor.read(EMAIL)
  assert.deepEqual(state.responder, { message: 'Fermé cet été', keepsMail: true, isRepaired: true })
  await change(EMAIL, { type: 'responder', message: 'Fermé cet été', keepsMail: true, to: '2027-01-01T00:00:00Z' })
  assert.deepEqual(ovh.writes[0]!.body, { content: 'Fermé cet été', from: null, to: '2027-01-01T00:00:00+00:00' })
})

test('the preview warns about what the change implies', async () => {
  const { editor } = await editorOn({ 'a.test': { accounts: { info: {} }, redirections: [['back@a.test', EMAIL], ['x@a.test', 'y@x.test']] }, 'moved.test': { redirections: [['old@moved.test', 'b@x.test']], mx: ['mx.elsewhere.test'] } })
  const warn = async (email: string, change: unknown) => (await editor.preview(email, change, (await editor.read(email)).version)).warnings.join('\n')
  const risky = await warn(EMAIL, { type: 'recipients', recipients: ['typo@a.test', 'back@a.test'], keepsCopy: false })
  assert.match(risky, /typo@a\.test is not set up/)
  assert.match(risky, /back@a\.test already sends its mail back/)
  assert.match(risky, /No copy is kept/)
  assert.match(await warn(EMAIL, { type: 'delete-mailbox' }), /erased for good[\s\S]*back@a\.test/)
  assert.match(await warn('x@a.test', { type: 'recipients', recipients: [], keepsCopy: false }), /Nothing will be left/)
  assert.match(await warn('old@moved.test', { type: 'recipients', recipients: [], keepsCopy: false }), /mx\.elsewhere\.test/)
})

test('readAddressState finds nothing for an unknown address, but reports a failure', async () => {
  const ovh = fakeOvh({ 'a.test': {} })
  assert.deepEqual(await readAddressState(ovh, EMAIL), empty)
  ovh.before = () => { throw new ApiError('Down', 'ovh_http_500') }
  await assert.rejects(readAddressState(ovh, EMAIL), ApiError)
})

test('a load started before a change does not bring back what it changed', async () => {
  const { ovh, loader, change } = await editorOn({ 'a.test': { redirections: [[EMAIL, 'b@x.test']] } })
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let isFirst = true
  ovh.before = (call) => {
    if (call !== 'GET /email/domain/a.test/dnsMXRecords' || !isFirst) return
    isFirst = false
    return held
  }
  const { finished } = await loader.start()
  await change(EMAIL, { type: 'recipients', recipients: ['c@x.test'], keepsCopy: false })
  release()
  await finished
  assert.deepEqual(loader.graph().addresses.find((a) => a.email === EMAIL)!.to, ['c@x.test'])
})

test('the server only lets a page with the token, from its own origin, read or change an address', async (t) => {
  const { ovh, loader, editor } = await editorOn({ 'a.test': { redirections: [[EMAIL, 'b@x.test']] } })
  const { server, url, token } = await serveMailGraph(loader, 0, editor)
  t.after(() => server.close())
  const post = (path: string, body: unknown, headers: Record<string, string> = { 'x-ovhtool-token': token }) => fetch(`${url}api/${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const read = { email: EMAIL }

  const { version } = (await (await post('address', read)).json()) as { version: string }
  const apply = { email: EMAIL, version, change: { type: 'recipients', recipients: [], keepsCopy: false } }
  for (const headers of [{}, { 'x-ovhtool-token': 'wrong' }, { 'x-ovhtool-token': `${token}x` }]) for (const path of ['address', 'preview', 'apply']) assert.equal((await post(path, apply, headers as Record<string, string>)).status, 403)
  assert.equal((await post('apply', apply, { 'x-ovhtool-token': token, origin: 'https://evil.example' })).status, 403)
  assert.equal((await fetch(`${url}api/apply`)).status, 404)
  assert.ok(!(await (await fetch(url)).text()).includes(token))
  assert.deepEqual(ovh.writes, [])

  assert.equal((await post('address', 'nope')).status, 400)
  assert.equal((await post('address', { email: 'x'.repeat(300_000) })).status, 400)
  assert.equal((await post('address', { email: 'me@unknown.test' })).status, 400)
  assert.equal((await post('address', { email: '../me@a.test' })).status, 400)
  const stale = await post('apply', { ...apply, version: 'older' })
  assert.deepEqual([stale.status, ((await stale.json()) as { code: string }).code], [409, 'stale_state'])
  assert.deepEqual(ovh.writes, [])

  const applied = (await (await post('apply', apply)).json()) as { isConfirmed: boolean; graph: { addresses: unknown[] } }
  assert.deepEqual([applied.isConfirmed, applied.graph.addresses], [true, []])
})

test('a step OVH accepted counts as done even if looking at its result fails', async () => {
  const { ovh, change } = await editorOn({ 'a.test': { redirections: [[EMAIL, 'old@x.test']] } })
  let failures = 1
  ovh.before = (call) => {
    if (call === 'GET /email/domain/a.test/redirection' && ovh.writes.length === 1 && failures-- > 0) throw new ApiError('Broken', 'ovh_http_500')
  }
  const outcome = await change(EMAIL, { type: 'recipients', recipients: ['new@x.test'], keepsCopy: false })
  assert.deepEqual([outcome.failure, outcome.done.length, outcome.isConfirmed], [undefined, 2, true])
  assert.deepEqual(ovh.domains['a.test']!.redirections, [[EMAIL, 'new@x.test']])
})

test('a failure tells a write OVH may have applied from one that never left', async () => {
  const wanted = { type: 'recipients', recipients: ['new@x.test'], keepsCopy: false }
  const reasonWhen = async (failing: (call: string, reads: number) => boolean) => {
    const { ovh, editor } = await editorOn({ 'a.test': {} })
    const { version } = await editor.read(EMAIL)
    let reads = 0
    ovh.before = (call) => {
      if (call === 'GET /email/domain/a.test/redirection') reads++
      if (failing(call, reads)) throw new ApiError('Bad gateway', 'ovh_http_502')
    }
    return (await editor.apply(EMAIL, wanted, version)).failure?.reason
  }
  assert.equal(await reasonWhen((call) => call.startsWith('POST')), 'unknown')
  // The first read checks the address, the second one is the step's own.
  assert.equal(await reasonWhen((call, reads) => call.startsWith('GET') && reads === 2), 'not-sent')
})

test('an auto-reply delivering to its own address can be changed in place', async () => {
  const { ovh, editor, change } = await editorOn({ 'a.test': { accounts: { info: {} }, responders: { info: { copy: true, copyTo: EMAIL, content: 'Away' } } } })
  assert.equal((await editor.read(EMAIL)).state.responder?.copyTo, undefined)
  await change(EMAIL, { type: 'responder', message: 'Back soon', keepsMail: true })
  assert.deepEqual(calls(ovh), ['PUT a.test/responder/info'])
})

test('a mailing list is changed under the name OVH gives it, whatever its case', async () => {
  const { ovh, change } = await editorOn({ 'a.test': { lists: { Info: [] } } })
  await change(EMAIL, { type: 'subscribers', subscribers: ['b@x.test'] })
  assert.deepEqual(calls(ovh), ['POST a.test/mailingList/Info/subscriber'])
})

test('the graph tells the redirections of a bypassed address from its subscribers', async () => {
  const { loader } = await editorOn({ 'a.test': { lists: { news: ['b@x.test'] }, redirections: [[EMAIL, 'b@x.test']], mx: ['mx.elsewhere.test'] } })
  assert.deepEqual(loader.graph().addresses.filter((a) => a.kind === 'bypassed').map((a) => [a.email, a.redirects, a.unused]), [[EMAIL, true, ['b@x.test']], ['news@a.test', false, ['b@x.test']]])
})
