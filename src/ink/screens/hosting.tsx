import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text } from 'ink'
import { Header } from '../components/Header.tsx'
import { Footer } from '../components/Footer.tsx'
import { ScreenLayout } from '../components/ScreenLayout.tsx'
import { Table, useTableSelection, useTerminalSize, visibleTableRows, type TableColumn } from '../components/Table.tsx'
import { FormPanel, DeletePanel, CreatedPasswordPanel, doneMessage, type BuiltMutation, type MutationPanelCallbacks } from '../components/MutationPanels.tsx'
import { DomainContextGate } from '../components/DomainContextGate.tsx'
import { Panel } from '../components/Panel.tsx'
import { Diff } from '../components/Diff.tsx'
import { ConfirmInput } from '../components/primitives/ConfirmInput.tsx'
import { Spinner } from '../components/primitives/Spinner.tsx'
import { Alert } from '../components/primitives/Alert.tsx'
import { useKeymap } from '../hooks/useKeymap.ts'
import { useAsyncData } from '../hooks/useAsyncData.ts'
import { useDomainContext, type DomainListing } from '../hooks/useDomainContext.ts'
import { useTheme } from '../theme.ts'
import { toMarkdownTable, yesNo } from '../../cliPure.ts'
import { type Profile } from '../../config.ts'
import { createOvhClient, type OvhClient } from '../../ovhClient.ts'
import { copyToClipboard } from '../../clipboard.ts'
import { toOvhtoolError } from '../../errors.ts'
import { generatePassword } from '../../password.ts'
import { type MutationResult } from '../../commands/pollUntil.ts'
import { preparePasswdHosting, type MutationOptions } from '../../commands/hostingTask.ts'
import {
  SSL_DNS_WARNING,
  checkHostingAccess,
  domainWarnings,
  listHostings,
  listHostingNamesForDomain,
  formatUsage,
  listAttachedDomains,
  prepareAttachDomain,
  applyAttachDomain,
  prepareUpdateAttachedDomain,
  applyUpdateAttachedDomain,
  prepareDetachDomain,
  applyDetachDomain,
  type AttachedDomain,
} from '../../commands/hosting.ts'
import {
  fetchSslStatus,
  prepareCreateCertificate,
  prepareRegenerateCertificate,
  applyCreateCertificate,
  applyRegenerateCertificate,
  describeCertificate,
  dnsStatusRows,
  sslReportRows,
  type SslStatus,
} from '../../commands/hostingSsl.ts'
import { SSH_STATES, listFtpUsers, prepareCreateFtpUser, applyCreateFtpUser, prepareDeleteFtpUser, applyDeleteFtpUser, applyChangeFtpPassword, parseSshState, type FtpUser } from '../../commands/hostingFtp.ts'
import {
  DEFAULT_DATABASE_TYPE,
  listDatabases,
  listDatabaseCapabilities,
  usableCapabilities,
  pickCapability,
  prepareCreateDatabase,
  applyCreateDatabase,
  prepareDeleteDatabase,
  applyDeleteDatabase,
  applyChangeDatabasePassword,
  type HostingDatabase,
  type DatabaseCapability,
} from '../../commands/hostingDatabase.ts'

export type HostingTab = 'domains' | 'ftp' | 'databases'

const TABS: { tab: HostingTab; label: string }[] = [
  { tab: 'domains', label: 'Domains' },
  { tab: 'ftp', label: 'FTP' },
  { tab: 'databases', label: 'Databases' },
]

/** A CLI shortcut (`ovhtool hosting ftp-create …`) opening straight onto one tab — and, with a `kind`, its panel — prefilled (same idea as `EmailInitialPanel`). `edit` is whatever Enter does on that tab: a domain's settings, or a password. */
export type HostingInitialPanel = { tab: HostingTab; kind?: 'add' | 'edit' | 'delete' | 'ssl' | undefined; id?: string | undefined; values?: CliValues; wait?: boolean | undefined }

/** Flags given on the command line, by form field name. */
type CliValues = Record<string, string | undefined> | undefined

export type HostingScreenProps = {
  initialFilter?: string | undefined
  /** A hosting `serviceName` named upfront (`ovhtool hosting <serviceName>`), skipping the picker. */
  initialService?: string | undefined
  initialAccount?: string | undefined
  initialPanel?: HostingInitialPanel | undefined
  /** Session-pinned domain (`ovhtool <domain> hosting`) or `hosting list --domain`: not a hosting itself, so it narrows the picker to the hostings it's attached to. */
  attachedDomain?: string | undefined
  onHome: () => void
}

const META_COLUMNS = [
  { header: 'offer', key: 'offer', width: 22 },
  { header: 'datacenter', key: 'datacenter', width: 12 },
  { header: 'state', key: 'state', width: 10 },
  { header: 'usage', key: 'usage', width: null },
]

export function HostingScreen({ initialService, initialAccount, initialPanel, initialFilter, attachedDomain, onHome }: HostingScreenProps) {
  // The picker lists hostings instead of domains: every account's hostings in
  // one table (ADR-0008), narrowed to the ones the pinned domain is attached to.
  const listEntries = async (client: OvhClient): Promise<DomainListing[]> => {
    const all = await listHostings(client)
    const names = attachedDomain && !initialService ? new Set(await listHostingNamesForDomain(client, attachedDomain)) : undefined
    return all
      .filter((h) => !names || names.has(h.serviceName))
      .map((h) => ({ name: h.serviceName, meta: { offer: h.offer, datacenter: h.datacenter, state: h.state, usage: formatUsage(h.quotaUsed, h.quotaSize) } }))
  }
  const domainContext = useDomainContext(initialService, initialAccount, listEntries, { checkAccess: checkHostingAccess })
  const { phase, pickDomain, revealDomainPicker, goBack } = domainContext

  // A domain attached to exactly one hosting has nothing to choose:
  // open it directly — once, so stepping back (Escape) shows the picker
  // instead of re-opening the same hosting forever.
  const autoPicked = useRef(false)
  useEffect(() => {
    if (autoPicked.current || !attachedDomain || initialService || phase.kind !== 'pick-domain' || phase.options.length !== 1) return
    autoPicked.current = true
    pickDomain(phase.options[0]!)
  }, [phase, attachedDomain, initialService, pickDomain])

  if (phase.kind !== 'ready') {
    return <DomainContextGate domainLabel="hosting" domainContext={domainContext} onHome={onHome} metaColumns={META_COLUMNS} />
  }

  return (
    <HostingDashboard
      serviceName={phase.domain}
      accountName={phase.account}
      profile={phase.profile}
      initialPanel={initialPanel}
      initialFilter={initialFilter}
      onBack={goBack}
      onRevealPicker={revealDomainPicker}
    />
  )
}

// ---------------------------------------------------------------------------
// One hosting: a tab per resource
// ---------------------------------------------------------------------------

/** `cliValues`/`options`: what the command line gave, for the one panel it opened (empty for any later one). */
type PanelCallbacks = MutationPanelCallbacks & { onCancel: () => void; cliValues: CliValues; options: MutationOptions }

/**
 * Everything a tab is, beyond the table/panel mechanics `TabView` shares:
 * how to load its rows, what a row looks like, and the panel behind each
 * action (Ctrl+N add, Enter, Del).
 */
type TabSpec<T> = {
  load: () => Promise<T[]>
  cacheSuffix: string
  columns: TableColumn<T>[]
  searchFields: (row: T) => (string | number)[]
  idOf: (row: T) => string
  emptyLabel: string
  add: { label: string; panel: (cb: PanelCallbacks) => React.ReactNode }
  enter: { label: string; panel: (row: T, cb: PanelCallbacks) => React.ReactNode }
  remove: { panel: (row: T, cb: PanelCallbacks) => React.ReactNode }
  /** Ctrl+S, on the one tab whose rows have a certificate. */
  ssl?: { panel: (row: T, cb: PanelCallbacks) => React.ReactNode }
}

type DashboardProps = {
  serviceName: string
  accountName: string
  profile: Profile
  initialPanel: HostingInitialPanel | undefined
  initialFilter: string | undefined
  onBack: () => boolean
  onRevealPicker: () => void
}

function HostingDashboard({ serviceName, accountName, profile, initialPanel, initialFilter, onBack, onRevealPicker }: DashboardProps) {
  const client = useMemo(() => createOvhClient(profile), [profile])
  const [tab, setTab] = useState<HostingTab>(initialPanel?.tab ?? 'domains')
  const shift = (delta: number) => setTab((current) => TABS[(TABS.findIndex((t) => t.tab === current) + delta + TABS.length) % TABS.length]!.tab)
  const cachePrefix = `hosting:${accountName}:${serviceName}`
  const common = { serviceName, cachePrefix, tab, shift, initialFilter, onBack, onRevealPicker }

  // Each tab is its own `TabView` (own data, cache key and panel state),
  // remounted on switch: a tab never fetches until it's opened.
  if (tab === 'domains') return <TabView key={tab} {...common} spec={domainsSpec(client, serviceName)} initialPanel={initialPanel?.tab === tab ? initialPanel : undefined} />
  if (tab === 'ftp') return <TabView key={tab} {...common} spec={ftpSpec(client, serviceName)} initialPanel={initialPanel?.tab === tab ? initialPanel : undefined} />
  return <TabView key={tab} {...common} spec={databasesSpec(client, serviceName)} initialPanel={initialPanel?.tab === tab ? initialPanel : undefined} />
}

type PanelState<T> = { kind: 'add' } | { kind: 'edit'; row: T } | { kind: 'delete'; row: T } | { kind: 'ssl'; row: T } | { kind: 'password'; password: string }

function TabView<T>({
  spec,
  serviceName,
  cachePrefix,
  tab,
  shift,
  initialPanel,
  initialFilter,
  onBack,
  onRevealPicker,
}: {
  spec: TabSpec<T>
  serviceName: string
  cachePrefix: string
  tab: HostingTab
  shift: (delta: number) => void
  initialPanel: HostingInitialPanel | undefined
  initialFilter: string | undefined
  onBack: () => boolean
  onRevealPicker: () => void
}) {
  const { color } = useTheme()
  const { rows: terminalRows } = useTerminalSize()
  const { status, data, error: loadError, revalidating, reload } = useAsyncData(spec.load, [serviceName], `${cachePrefix}:${spec.cacheSuffix}`)
  const rows = data ?? []

  const { filter, setFilter, selectedIndex, setSelectedIndex } = useTableSelection(initialFilter ?? '')
  const filtered = visibleTableRows(rows, spec.columns, filter, spec.searchFields)
  const selected = filtered[selectedIndex]

  const [panel, setPanel] = useState<PanelState<T> | null>(initialPanel?.kind === 'add' ? { kind: 'add' } : null)
  const [panelError, setPanelError] = useState<string | undefined>()
  const [statusMessage, setStatusMessage] = useState<string | undefined>()

  const [cliPanel, setCliPanel] = useState(initialPanel)
  const initialPanelRef = useRef(initialPanel)
  useEffect(() => {
    const target = initialPanelRef.current
    if (!target || status !== 'ready') return
    initialPanelRef.current = undefined
    if (target.kind === undefined || target.kind === 'add') return
    const row = rows.find((r) => spec.idOf(r) === target.id)
    setPanel(row ? { kind: target.kind, row } : null)
    if (!row) setCliPanel(undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status])

  function closePanel() {
    setCliPanel(undefined)
    setPanel(null)
    setPanelError(undefined)
  }

  const callbacks: PanelCallbacks = {
    onDone: (message, revealedPassword) => {
      setPanelError(undefined)
      setCliPanel(undefined)
      reload()
      if (revealedPassword) setPanel({ kind: 'password', password: revealedPassword })
      else {
        setPanel(null)
        setStatusMessage(`✔ ${message.replace(/^✔ /, '')}`)
      }
    },
    onError: setPanelError,
    error: panelError,
    onCancel: closePanel,
    cliValues: cliPanel?.values,
    options: { wait: cliPanel?.wait },
  }

  async function copyMarkdown() {
    try {
      await copyToClipboard(toMarkdownTable(spec.columns.map((c) => c.header), filtered.map((row) => spec.columns.map((c) => c.render(row)))))
      setStatusMessage(`✔ ${filtered.length} row(s) copied`)
    } catch (err) {
      setPanelError(toOvhtoolError(err).message)
    }
  }

  const idle = panel === null
  const { bindings } = useKeymap([
    { key: 'tab', label: 'next tab', when: idle, onTrigger: () => shift(1) },
    { key: 'tab', shift: true, label: 'previous tab', when: idle, onTrigger: () => shift(-1) },
    { key: 'return', label: spec.enter.label, when: idle && Boolean(selected), onTrigger: () => selected && setPanel({ kind: 'edit', row: selected }) },
    { key: 'delete', label: 'delete', when: idle && Boolean(selected), onTrigger: () => selected && setPanel({ kind: 'delete', row: selected }) },
    { ctrl: 's', label: 'SSL certificate', when: idle && Boolean(selected) && Boolean(spec.ssl), onTrigger: () => selected && setPanel({ kind: 'ssl', row: selected }) },
    { ctrl: 'n', label: spec.add.label, when: idle, onTrigger: () => setPanel({ kind: 'add' }) },
    { ctrl: 'y', label: 'copy', when: idle, onTrigger: () => void copyMarkdown() },
    { ctrl: 'r', label: 'refresh', when: idle, onTrigger: reload },
    {
      key: 'escape',
      label: 'back',
      onTrigger: () => {
        if (panel !== null) closePanel()
        else if (filter !== '') setFilter('')
        else if (!onBack()) onRevealPicker()
      },
    },
  ])

  const tabBar = (
    <Box paddingX={1}>
      {TABS.map((t, i) => (
        <React.Fragment key={t.tab}>
          {i > 0 ? <Text dimColor> · </Text> : null}
          <Text color={t.tab === tab ? color : undefined} inverse={t.tab === tab} dimColor={t.tab !== tab}>{` ${t.label} `}</Text>
        </React.Fragment>
      ))}
    </Box>
  )

  return (
    <ScreenLayout header={<Header context={serviceName} revalidating={revalidating && data !== null} />} footer={<Footer bindings={bindings} status={statusMessage} />}>
      {tabBar}
      {status === 'loading' && data === null ? (
        <Spinner label="Loading…" />
      ) : loadError && data === null ? (
        <Alert message={toOvhtoolError(loadError).message} />
      ) : panel === null ? (
        <Table
          columns={spec.columns}
          rows={rows}
          searchFields={spec.searchFields}
          filter={filter}
          onFilterChange={setFilter}
          selectedIndex={selectedIndex}
          onSelectedIndexChange={setSelectedIndex}
          emptyLabel={spec.emptyLabel}
          maxVisibleRows={Math.max(terminalRows - 11, 3)}
        />
      ) : panel.kind === 'add' ? (
        spec.add.panel(callbacks)
      ) : panel.kind === 'edit' ? (
        spec.enter.panel(panel.row, callbacks)
      ) : panel.kind === 'delete' ? (
        spec.remove.panel(panel.row, callbacks)
      ) : panel.kind === 'ssl' ? (
        spec.ssl?.panel(panel.row, callbacks)
      ) : (
        <CreatedPasswordPanel
          title="Password"
          password={panel.password}
          onDone={(message) => {
            closePanel()
            if (message) setStatusMessage(message)
          }}
        />
      )}
    </ScreenLayout>
  )
}

// ---------------------------------------------------------------------------
// Tab specs
// ---------------------------------------------------------------------------

const YES_NO = [
  { label: 'no', value: 'no' },
  { label: 'yes', value: 'yes' },
]

/** What Enter opens on a row whose only editable thing is its password (FTP user, database). */
function passwordPanel(cb: PanelCallbacks, name: string, change: (password: string) => Promise<MutationResult>) {
  return (
    <FormPanel
      {...cb}
      title={`Change password for ${name}`}
      specs={[{ name: 'password', label: 'New password', kind: 'text', initial: generatePassword() }]}
      build={(v): BuiltMutation => {
        const password = v.password
        if (!password?.trim()) return { error: 'Password is required.' }
        return { diff: preparePasswdHosting(), run: () => change(password), doneMessage: 'Password changed', revealPassword: password }
      }}
    />
  )
}

function domainsSpec(client: OvhClient, serviceName: string): TabSpec<AttachedDomain> {
  return {
    load: () => listAttachedDomains(client, serviceName),
    cacheSuffix: 'domains',
    columns: [
      { header: 'domain', render: (d) => d.domain, width: 36, href: (d) => `https://${d.domain}` },
      { header: 'path', render: (d) => d.path, width: 24 },
      { header: 'ssl', render: (d) => yesNo(d.ssl), width: 4 },
      { header: 'cdn', render: (d) => yesNo(d.cdn === 'active'), width: 4 },
      { header: 'status', render: (d) => d.status ?? '', width: null },
    ],
    searchFields: (d) => [d.domain, d.path],
    idOf: (d) => d.domain,
    emptyLabel: 'No attached domain.',
    add: {
      label: 'attach domain',
      panel: (cb) => (
        <FormPanel
          {...cb}
          title="Attach a domain"
          initialValues={cb.cliValues}
          specs={[
            { name: 'domain', label: 'Domain', kind: 'text' },
            { name: 'path', label: 'Folder', kind: 'text', initial: 'www' },
            { name: 'ssl', label: 'SSL', kind: 'select', options: YES_NO, initial: 'no' },
            { name: 'cdn', label: 'CDN', kind: 'select', options: YES_NO, initial: 'no' },
            { name: 'dns', label: 'Update DNS', kind: 'select', options: YES_NO, initial: 'yes' },
          ]}
          build={(v): BuiltMutation => {
            if (!v.domain?.trim()) return { error: 'Domain is required.' }
            if (!v.path?.trim()) return { error: 'Folder is required.' }
            const params = { serviceName, domain: v.domain.trim(), path: v.path.trim(), ssl: v.ssl === 'yes', cdn: v.cdn === 'yes', dns: v.dns !== 'no' }
            const warning = domainWarnings(params).join(' ')
            return {
              diff: prepareAttachDomain(params),
              run: () => applyAttachDomain(client, params, cb.options),
              doneMessage: 'Domain attached',
              ...(warning ? { warning } : {}),
            }
          }}
        />
      ),
    },
    enter: {
      label: 'edit',
      panel: (row, cb) => (
        <FormPanel
          {...cb}
          title={`Edit ${row.domain}`}
          initialValues={cb.cliValues}
          specs={[
            { name: 'path', label: 'Folder', kind: 'text', initial: row.path },
            { name: 'ssl', label: 'SSL', kind: 'select', options: YES_NO, initial: yesNo(row.ssl) },
            { name: 'cdn', label: 'CDN', kind: 'select', options: YES_NO, initial: yesNo(row.cdn === 'active') },
            { name: 'dns', label: 'Update DNS', kind: 'select', options: YES_NO, initial: 'yes' },
          ]}
          build={(v): BuiltMutation => {
            if (!v.path?.trim()) return { error: 'Folder is required.' }
            const params = { serviceName, domain: row.domain, path: v.path.trim(), ssl: v.ssl === 'yes', cdn: v.cdn === 'yes', dns: v.dns !== 'no' }
            const diff = prepareUpdateAttachedDomain(row, params)
            if (diff.changes.length === 0) return { error: 'No changes to apply.' }
            const warning = domainWarnings({ ssl: params.ssl && !row.ssl, dns: params.dns }).join(' ')
            return {
              diff,
              run: () => applyUpdateAttachedDomain(client, params, cb.options),
              doneMessage: 'Domain updated',
              ...(warning ? { warning } : {}),
            }
          }}
        />
      ),
    },
    remove: {
      panel: (row, cb) => {
        const dns = cb.cliValues?.dns !== 'no'
        const warning = domainWarnings({ dns }).join(' ')
        return (
          <DeletePanel
            {...cb}
            title={`Detach ${row.domain}`}
            diff={prepareDetachDomain(row)}
            run={() => applyDetachDomain(client, { serviceName, domain: row.domain, dns }, cb.options)}
            doneMessage="Domain detached"
            {...(warning ? { warning } : {})}
          />
        )
      },
    },
    ssl: {
      panel: (row, cb) => <SslPanel {...cb} client={client} serviceName={serviceName} domain={row.domain} />,
    },
  }
}

/** An attached domain's certificate and DNS check, with the one action its state allows (create or regenerate) behind the usual diff → `y/N`. */
function SslPanel({ client, serviceName, domain, options, onDone, onCancel, onError, error }: PanelCallbacks & { client: OvhClient; serviceName: string; domain: string }) {
  const [status, setStatus] = useState<SslStatus | null>(null)
  const [applying, setApplying] = useState(false)

  useEffect(() => {
    fetchSslStatus(client, serviceName, domain).then(setStatus, (err) => onError(toOvhtoolError(err).message))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, serviceName, domain])

  const title = `SSL certificate of ${domain}`
  if (!status) return <Panel title={title}>{error ? <Alert message={error} /> : <Spinner label="Loading…" />}</Panel>

  const exists = status.certificate !== null
  let diff
  try {
    diff = exists ? prepareRegenerateCertificate(status) : prepareCreateCertificate(status)
  } catch {
    diff = undefined // Not regenerable: nothing to offer, the state below says it all.
  }

  async function apply() {
    setApplying(true)
    onError(undefined)
    try {
      const result = await (exists ? applyRegenerateCertificate : applyCreateCertificate)(client, serviceName, domain, options)
      onDone(doneMessage(`Certificate ${exists ? 'regenerated' : 'requested'}`, result))
    } catch (err) {
      setApplying(false)
      onError(toOvhtoolError(err).message)
    }
  }

  return (
    <Panel title={title}>
      {error ? <Alert message={error} /> : null}
      <Text>SSL enabled: {yesNo(status.ssl)}</Text>
      <Text>Certificate: {describeCertificate(status.certificate)}</Text>
      {dnsStatusRows(status.dns).map(([value, type, configured]) => (
        <Text key={`${type} ${value}`}>
          DNS {type} {value}: {configured === 'yes' ? 'configured' : 'not configured'}
        </Text>
      ))}
      {sslReportRows(status.report).map(([step, state]) => (
        <Text key={step}>
          {step}: {state}
        </Text>
      ))}
      {applying ? (
        <Spinner label="Applying… (waiting for OVH to finish)" />
      ) : diff && diff.changes.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>{exists ? 'Regenerate the certificate:' : 'Request a free certificate:'}</Text>
          <Diff diff={diff} />
          <Text color="yellow">⚠ {SSL_DNS_WARNING}</Text>
          <ConfirmInput onConfirm={apply} onCancel={onCancel} />
        </Box>
      ) : null}
    </Panel>
  )
}

function ftpSpec(client: OvhClient, serviceName: string): TabSpec<FtpUser> {
  return {
    load: () => listFtpUsers(client, serviceName),
    cacheSuffix: 'ftp',
    columns: [
      { header: 'login', render: (u) => u.login, width: 28 },
      { header: 'home', render: (u) => u.home, width: 28 },
      { header: 'ssh', render: (u) => u.sshState, width: 8 },
      { header: 'status', render: (u) => u.status ?? '', width: null },
    ],
    searchFields: (u) => [u.login, u.home],
    idOf: (u) => u.login,
    emptyLabel: 'No FTP user.',
    add: {
      label: 'add user',
      panel: (cb) => (
        <FormPanel
          {...cb}
          title="Create an FTP/SSH user"
          initialValues={cb.cliValues}
          specs={[
            { name: 'login', label: 'Login', kind: 'text' },
            { name: 'password', label: 'Password', kind: 'text', initial: generatePassword() },
            { name: 'home', label: 'Home folder', kind: 'text', initial: 'www' },
            { name: 'ssh', label: 'SSH', kind: 'select', options: SSH_STATES.map((s) => ({ label: s, value: s })), initial: 'none' },
          ]}
          build={(v): BuiltMutation => {
            if (!v.login?.trim()) return { error: 'Login is required.' }
            if (!v.password?.trim()) return { error: 'Password is required.' }
            if (!v.home?.trim()) return { error: 'Home folder is required.' }
            let sshState
            try {
              sshState = parseSshState(v.ssh ?? 'none')
            } catch (err) {
              return { error: toOvhtoolError(err).message }
            }
            const params = { serviceName, login: v.login.trim(), password: v.password, home: v.home.trim(), sshState }
            return { diff: prepareCreateFtpUser(params), run: () => applyCreateFtpUser(client, params, cb.options), doneMessage: 'FTP user created', revealPassword: v.password }
          }}
        />
      ),
    },
    enter: {
      label: 'change password',
      panel: (row, cb) => passwordPanel(cb, row.login, (password) => applyChangeFtpPassword(client, serviceName, row.login, password, cb.options)),
    },
    remove: {
      panel: (row, cb) => <DeletePanel {...cb} title={`Delete ${row.login}`} diff={prepareDeleteFtpUser(row)} run={() => applyDeleteFtpUser(client, serviceName, row.login, cb.options)} doneMessage="FTP user deleted" />,
    },
  }
}

function databasesSpec(client: OvhClient, serviceName: string): TabSpec<HostingDatabase> {
  return {
    load: () => listDatabases(client, serviceName),
    cacheSuffix: 'databases',
    columns: [
      { header: 'name', render: (d) => d.name, width: 28 },
      { header: 'type', render: (d) => d.type, width: 10 },
      { header: 'version', render: (d) => d.version ?? '', width: 8 },
      { header: 'user', render: (d) => d.user, width: 20 },
      { header: 'usage', render: (d) => formatUsage(d.quotaUsed, d.quotaSize), width: 16 },
      { header: 'status', render: (d) => d.status ?? '', width: null },
    ],
    searchFields: (d) => [d.name, d.type, d.user],
    idOf: (d) => d.name,
    emptyLabel: 'No database.',
    add: {
      label: 'add database',
      panel: (cb) => <CreateDatabasePanel client={client} serviceName={serviceName} cb={cb} />,
    },
    enter: {
      label: 'change password',
      panel: (row, cb) => passwordPanel(cb, row.name, (password) => applyChangeDatabasePassword(client, serviceName, row.name, password, cb.options)),
    },
    remove: {
      // The one irreversible delete (the data goes with it): the name has to be typed back.
      panel: (row, cb) => <DeletePanel {...cb} title={`Delete ${row.name}`} diff={prepareDeleteDatabase(row)} run={() => applyDeleteDatabase(client, serviceName, row.name, cb.options)} doneMessage="Database deleted" confirmName={row.name} />,
    },
  }
}

/** What the offer allows is OVH's to say (engines differ per offer, and a used-up quota means nothing can be created), so the form is offered only once that's loaded. */
function CreateDatabasePanel({ client, serviceName, cb }: { client: OvhClient; serviceName: string; cb: PanelCallbacks }) {
  const [capabilities, setCapabilities] = useState<DatabaseCapability[] | null>(null)
  const [loadError, setLoadError] = useState<string | undefined>()

  useEffect(() => {
    listDatabaseCapabilities(client, serviceName).then(setCapabilities, (err) => setLoadError(toOvhtoolError(err).message))
  }, [client, serviceName])

  if (loadError) return <Alert message={loadError} />
  if (!capabilities) return <Spinner label="Loading what this hosting allows…" />

  const engines = [...new Set(usableCapabilities(capabilities).flatMap((c) => c.engines))]
  if (engines.length === 0) {
    return (
      <Panel title="Create a database">
        <Alert message="This hosting's offer can't hold another database (its quota is used up)." />
      </Panel>
    )
  }

  return (
    <FormPanel
      {...cb}
      title="Create a database"
      initialValues={cb.cliValues}
      specs={[
        { name: 'user', label: 'User', kind: 'text' },
        { name: 'password', label: 'Password', kind: 'text', initial: generatePassword() },
        { name: 'type', label: 'Type', kind: 'select', options: engines.map((e) => ({ label: e, value: e })), initial: engines.includes(DEFAULT_DATABASE_TYPE) ? DEFAULT_DATABASE_TYPE : engines[0]! },
        { name: 'version', label: 'Version', kind: 'text' },
        { name: 'quota', label: 'Quota (MB)', kind: 'text' },
      ]}
      build={(v): BuiltMutation => {
        if (!v.user?.trim()) return { error: 'User is required.' }
        if (!v.password?.trim()) return { error: 'Password is required.' }
        try {
          const capability = pickCapability(capabilities, v.type ?? DEFAULT_DATABASE_TYPE, cb.cliValues?.capability)
          const params = { serviceName, user: v.user.trim(), password: v.password, type: v.type ?? DEFAULT_DATABASE_TYPE, capabilitie: capability.type, version: v.version?.trim() || undefined, quota: v.quota?.trim() || undefined }
          return { diff: prepareCreateDatabase(params), run: () => applyCreateDatabase(client, params, cb.options), doneMessage: 'Database created', revealPassword: v.password }
        } catch (err) {
          return { error: toOvhtoolError(err).message }
        }
      }}
    />
  )
}
