import { randomInt } from 'node:crypto'

const PASSWORD_ALPHABETS = ['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789']

/** Random password (default 30 chars) with at least one lowercase letter, uppercase letter and digit. */
export function generatePassword(length = 30): string {
  const all = PASSWORD_ALPHABETS.join('')
  const chars = [...PASSWORD_ALPHABETS.map((a) => a[randomInt(a.length)]!), ...Array.from({ length: length - PASSWORD_ALPHABETS.length }, () => all[randomInt(all.length)]!)]
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j]!, chars[i]!]
  }
  return chars.join('')
}
