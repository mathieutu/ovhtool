import React, { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { Panel } from './Panel.tsx'
import { Form, type FormField } from './Form.tsx'
import { Diff } from './Diff.tsx'
import { ConfirmInput } from './primitives/ConfirmInput.tsx'
import { Spinner } from './primitives/Spinner.tsx'
import { Alert } from './primitives/Alert.tsx'
import { type SelectOption } from './primitives/Select.tsx'
import { copyToClipboard } from '../../clipboard.ts'
import { toOvhtoolError } from '../../errors.ts'
import { type ActionDiff } from '../../diff.ts'
import { isNameConfirmed } from '../../cliPure.ts'
import { isStillProcessing, type MutationResult } from '../../commands/pollUntil.ts'

/** The done message, plus a hint when the change isn't known to be finished (it outlasted the wait, or `--no-wait`). */
export function doneMessage(message: string, result: MutationResult): string {
  return isStillProcessing(result) ? `${message} (OVH is still processing it — refresh shortly)` : message
}

export type FormSpec = {
  name: string
  label: string
  kind: 'text' | 'password' | 'select'
  options?: SelectOption[]
  initial?: string
}

/** What a form's values turn into once submitted: a diff to confirm and the call applying it — or the validation message to show instead. */
export type BuiltMutation =
  | { diff: ActionDiff; run: () => Promise<MutationResult>; doneMessage: string; warning?: string; revealPassword?: string }
  | { error: string }

export type MutationPanelCallbacks = {
  onDone: (message: string, revealedPassword?: string) => void
  onError: (message: string | undefined) => void
  error?: string | undefined
}

/**
 * Form → diff → `y/N` → apply (ADR-0003), the same three steps every create /
 * edit panel of the hosting screen goes through: the screen only describes the
 * fields and how to validate them into a `BuiltMutation`.
 */
export function FormPanel({ title, specs, initialValues, build, onDone, onError, error }: MutationPanelCallbacks & { title: string; specs: FormSpec[]; initialValues?: Record<string, string | undefined> | undefined; build: (values: Record<string, string>) => BuiltMutation }) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(specs.map((s) => [s.name, initialValues?.[s.name] ?? s.initial ?? ''])))
  const [built, setBuilt] = useState<Exclude<BuiltMutation, { error: string }> | null>(null)
  const [applying, setApplying] = useState(false)

  const fields: FormField[] = specs.map((s) => ({
    name: s.name,
    label: s.label,
    kind: s.kind,
    ...(s.options ? { options: s.options } : {}),
    value: values[s.name] ?? '',
    onChange: (value: string) => setValues((current) => ({ ...current, [s.name]: value })),
  }))

  function submit() {
    const result = build(values)
    if ('error' in result) {
      onError(result.error)
      return
    }
    onError(undefined)
    setBuilt(result)
  }

  async function confirm() {
    if (!built) return
    setApplying(true)
    try {
      const result = await built.run()
      onDone(doneMessage(built.doneMessage, result), built.revealPassword)
    } catch (err) {
      setApplying(false)
      onError(toOvhtoolError(err).message)
      setBuilt(null)
    }
  }

  return (
    <Panel title={title}>
      {error ? <Alert message={error} /> : null}
      {built ? (
        applying ? (
          <Spinner label="Applying… (waiting for OVH to finish)" />
        ) : (
          <Box flexDirection="column">
            <Diff diff={built.diff} />
            {built.warning ? <Text color="yellow">⚠ {built.warning}</Text> : null}
            <ConfirmInput onConfirm={confirm} onCancel={() => setBuilt(null)} />
          </Box>
        )
      ) : (
        <Form fields={fields} onSubmit={submit} />
      )}
    </Panel>
  )
}

/**
 * Delete confirmation. A plain `y/N` by default; with `confirmName`, the
 * irreversible kind (a database and all its data) instead asks for that exact
 * name to be typed back — Enter on anything else does nothing.
 */
export function DeletePanel({ title, diff, run, doneMessage: message, confirmName, warning, onDone, onCancel, onError, error }: MutationPanelCallbacks & { title: string; diff: ActionDiff; run: () => Promise<MutationResult>; doneMessage: string; confirmName?: string; warning?: string; onCancel: () => void }) {
  const [typed, setTyped] = useState('')
  const [applying, setApplying] = useState(false)

  async function apply() {
    setApplying(true)
    try {
      onDone(doneMessage(message, await run()))
    } catch (err) {
      setApplying(false)
      onError(toOvhtoolError(err).message)
    }
  }

  return (
    <Panel title={title}>
      {error ? <Alert message={error} /> : null}
      {applying ? (
        <Spinner label="Applying… (waiting for OVH to finish)" />
      ) : (
        <Box flexDirection="column">
          <Diff diff={diff} />
          {warning ? <Text color="yellow">⚠ {warning}</Text> : null}
          {confirmName === undefined ? (
            <ConfirmInput onConfirm={apply} onCancel={onCancel} />
          ) : (
            <Form
              fields={[{ name: 'confirm', label: 'Type its name', kind: 'text', value: typed, onChange: setTyped }]}
              onSubmit={() => {
                if (isNameConfirmed(typed, confirmName)) void apply()
                else onError(`Type "${confirmName}" exactly to confirm, or Esc to cancel.`)
              }}
            />
          )}
        </Box>
      )}
    </Panel>
  )
}

/** Shown once after a generated password was set: the only moment it's visible, with an offer to copy it. */
export function CreatedPasswordPanel({ title, password, onDone }: { title: string; password: string; onDone: (message?: string) => void }) {
  useInput((input) => {
    const lower = input.toLowerCase()
    if (lower === 'y') {
      copyToClipboard(password).then(
        () => onDone('✔ Password copied to clipboard'),
        (err) => onDone(toOvhtoolError(err).message),
      )
    } else if (lower === 'n') onDone()
  })

  return (
    <Panel title={title}>
      <Text>Password: {password}</Text>
      <Text>Copy it to the clipboard? (y/n)</Text>
    </Panel>
  )
}
