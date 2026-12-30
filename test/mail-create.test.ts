import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generatePassword } from '../src/password.ts'
import { mbToBytes, parseMailSizeMb } from '../src/commands/mail.ts'

test('generatePassword returns 30 chars mixing lower, upper and digits', () => {
  const pw = generatePassword()
  assert.equal(pw.length, 30)
  assert.match(pw, /[a-z]/)
  assert.match(pw, /[A-Z]/)
  assert.match(pw, /[0-9]/)
  assert.notEqual(pw, generatePassword())
})

test('mbToBytes converts to the bytes OVH expects', () => {
  assert.equal(mbToBytes(2.5), 2_500_000)
  assert.equal(mbToBytes(5000), 5_000_000_000)
})

test('parseMailSizeMb accepts allowed sizes and rejects others', () => {
  assert.equal(parseMailSizeMb('250'), 250)
  assert.throws(() => parseMailSizeMb('42'), /Allowed sizes/)
})
