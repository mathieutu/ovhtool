import React, { useEffect, useState } from 'react'
import { Box, Text } from 'ink'
import open from 'open'
import { Panel } from './Panel.tsx'
import { Form, type FormField } from './Form.tsx'
import { Spinner } from './primitives/Spinner.tsx'
import { Alert } from './primitives/Alert.tsx'
import { useKeymap } from '../hooks/useKeymap.ts'
import { ENDPOINTS, loadConfig, saveConfig, type Endpoint } from '../../config.ts'
import { createBootstrapOvhClient } from '../../ovhClient.ts'
import { toOvhtoolError } from '../../errors.ts'
import { requestCredential, buildProfile, reusableAppCredentials, CREATE_APP_URLS, type CredentialRequest } from '../../commands/auth.ts'

export type AuthSetupValues = {
  account?: string
  endpoint?: string
  appKey?: string
  appSecret?: string
}

export type AuthSetupPanelProps = {
  initial?: AuthSetupValues
  /** Called once the profile is saved. */
  onDone: (message: string) => void
}

type Step = 'form' | 'requesting' | 'validate' | 'saving' | 'done'

/**
 * `auth setup`'s flow (create/update an OVH profile): a necessarily linear
 * sequence (open the OVH app-creation page, collect Application Key/Secret
 * on one form, request the consumerKey, open the validation URL, wait for
 * confirmation, save). This is the panel content only — Escape-to-cancel is
 * handled by whichever screen mounts it (the `accounts` dashboard's own
 * Ctrl+N action on its profiles table), same convention as every other
 * mutation panel.
 */
export function AuthSetupPanel({ initial, onDone }: AuthSetupPanelProps) {
  // A profile named upfront (`auth setup --account perso`) that already has an
  // OVH application keeps it: only its consumerKey is reissued.
  const reused = initial?.account ? reusableAppCredentials(loadConfig(), initial.account, initial) : undefined
  const [account, setAccount] = useState(initial?.account ?? '')
  const [endpoint, setEndpoint] = useState<Endpoint>(reused?.endpoint ?? (initial?.endpoint as Endpoint) ?? 'ovh-eu')
  const [appKey, setAppKey] = useState(reused?.appKey ?? initial?.appKey ?? '')
  const [appSecret, setAppSecret] = useState(reused?.appSecret ?? initial?.appSecret ?? '')
  const [step, setStep] = useState<Step>('form')
  const [credential, setCredential] = useState<CredentialRequest | null>(null)
  const [error, setError] = useState<string | undefined>()
  const [openedAppPage, setOpenedAppPage] = useState(false)

  // Opening the application-creation page on its own only makes sense for the
  // very first profile; once one exists, a new application is the exception
  // (a profile for another OVH account), so it stays one keypress away (Ctrl+O).
  const hasProfiles = Object.keys(loadConfig().profiles).length > 0
  useEffect(() => {
    if (step === 'form' && !appKey && !hasProfiles && !openedAppPage) {
      setOpenedAppPage(true)
      void open(CREATE_APP_URLS[endpoint]).catch(() => {})
    }
  }, [step, endpoint, appKey, hasProfiles, openedAppPage])

  const fields: FormField[] = [
    { name: 'account', label: 'Profile name', kind: 'text', value: account, onChange: setAccount },
    {
      name: 'endpoint',
      label: 'Endpoint',
      kind: 'select',
      options: ENDPOINTS.map((e) => ({ label: e, value: e })),
      value: endpoint,
      onChange: (v) => setEndpoint(v as Endpoint),
    },
    { name: 'appKey', label: 'Application Key', kind: 'text', value: appKey, onChange: setAppKey },
    { name: 'appSecret', label: 'Application Secret', kind: 'password', value: appSecret, onChange: setAppSecret },
  ]

  async function submitForm() {
    if (!account.trim()) {
      setError('Profile name is required.')
      return
    }
    // Typing the name of an existing profile with the key fields left empty = "renew it".
    const existing = reusableAppCredentials(loadConfig(), account, { appKey, appSecret })
    const credentials = existing ?? { endpoint, appKey: appKey.trim(), appSecret: appSecret.trim() }
    if (!credentials.appKey || !credentials.appSecret) {
      setError('Application Key and Application Secret are required — Ctrl+O opens the OVH page to create them (not needed when renewing an existing profile).')
      return
    }
    setError(undefined)
    setStep('requesting')
    try {
      setEndpoint(credentials.endpoint)
      setAppKey(credentials.appKey)
      setAppSecret(credentials.appSecret)
      const bootstrapClient = createBootstrapOvhClient(credentials)
      const result = await requestCredential(bootstrapClient)
      setCredential(result)
      setStep('validate')
      void open(result.validationUrl).catch(() => {})
    } catch (err) {
      setError(toOvhtoolError(err).message)
      setStep('form')
    }
  }

  async function confirmValidated() {
    if (!credential) return
    setStep('saving')
    try {
      const config = loadConfig()
      const profile = buildProfile(endpoint, appKey, appSecret, credential.consumerKey)
      saveConfig({ ...config, profiles: { ...config.profiles, [account]: profile } })
      setStep('done')
    } catch (err) {
      setError(toOvhtoolError(err).message)
      setStep('validate')
    }
  }

  useKeymap([
    { ctrl: 'o', label: 'open OVH app page', when: step === 'form', onTrigger: () => void open(CREATE_APP_URLS[endpoint]).catch(() => {}) },
    { key: 'return', label: 'confirm', when: step === 'validate', onTrigger: confirmValidated },
    { key: 'return', label: 'finish', when: step === 'done', onTrigger: () => onDone(`✔ Profile "${account}" saved (${endpoint}).`) },
  ])

  return (
    <Panel title="OVH Authentication">
      {error ? <Alert message={error} /> : null}
      {step === 'form' && (
        <Box flexDirection="column">
          <Text dimColor>{reused ? `Reusing the OVH application of "${account}" — only a new consumerKey is requested.` : `Application-creation page: ${CREATE_APP_URLS[endpoint]} (Ctrl+O to open; leave the keys empty to renew an existing profile)`}</Text>
          <Form fields={fields} onSubmit={submitForm} />
        </Box>
      )}
      {step === 'requesting' && <Spinner label="Requesting consumerKey…" />}
      {step === 'validate' && credential && (
        <Box flexDirection="column">
          <Text>Validate this authorization in your browser: {credential.validationUrl}</Text>
          <Text dimColor>Once validated, press Enter.</Text>
        </Box>
      )}
      {step === 'saving' && <Spinner label="Saving profile…" />}
      {step === 'done' && <Alert variant="success" message={`Profile "${account}" saved (${endpoint}). Press Enter to continue.`} />}
    </Panel>
  )
}
