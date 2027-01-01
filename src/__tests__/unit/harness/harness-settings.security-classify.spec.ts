import { readFileSync } from 'node:fs'
import path from 'node:path'

import { HARNESS_ALLOWED_COMMANDS, HARNESS_ASK_COMMANDS } from '../../../harness/harness-settings'

// #1523, review of 72fafce9 — `sf security classify` only reads (the report of a run, the diff of a pull request: it writes no ticket, no file, no comment), like
// `sf security status` that is allowed already, so an agent that asks which advisories a pull request brings is not stopped for a permission. `sf security ticket`
// writes tickets: it stays outside the allow list, and so it asks.

const ROOT = path.resolve(__dirname, '../../../..')
const SETTINGS = ['.claude/settings.json', 'scaffolds/blueprints/api/.claude/settings.json', 'scaffolds/blueprints/web/.claude/settings.json', 'scaffolds/overlays/monorepo/root/.claude/settings.json']

const allowOf = (file: string): string[] => (JSON.parse(readFileSync(path.join(ROOT, file), 'utf8')) as { permissions: { allow: string[] } }).permissions.allow

describe('the permission to read what a pull request brings (#1523)', () => {
  it('allows sf security classify, with its options, in the harness settings', () => {
    expect(HARNESS_ALLOWED_COMMANDS).toContain('Bash(sf security classify)')
    expect(HARNESS_ALLOWED_COMMANDS).toContain('Bash(sf security classify *)')
  })

  it.each(SETTINGS)('allows it in %s, next to sf security status', (file) => {
    const allow = allowOf(file)
    expect(allow).toContain('Bash(sf security classify)')
    expect(allow).toContain('Bash(sf security classify *)')
    expect(allow.indexOf('Bash(sf security classify *)')).toBeGreaterThan(allow.indexOf('Bash(sf security status *)'))
  })

  it('allows it only as a read: the writing commands of the same family are in no allow list', () => {
    for (const rule of ['Bash(sf security *)', 'Bash(sf security ticket *)', 'Bash(sf security ticket)', 'Bash(sf security declare *)', 'Bash(sf security scan keep *)']) {
      expect(HARNESS_ALLOWED_COMMANDS).not.toContain(rule)
    }
  })

  it('keeps the settings of this repository and the templates the same list as the harness writes, for the rule', () => {
    for (const file of SETTINGS) expect(allowOf(file).filter((rule) => rule.includes('security'))).toEqual(HARNESS_ALLOWED_COMMANDS.filter((rule) => rule.includes('security')))
  })

  it('never allows sf security ticket: it writes tickets, so it asks', () => {
    for (const rule of HARNESS_ALLOWED_COMMANDS) expect(rule).not.toMatch(/security (ticket|\*)/)
    for (const file of SETTINGS) for (const rule of allowOf(file)) expect(rule).not.toMatch(/security (ticket|\*)/)
    // nothing allows it, so the host asks: it is not in the list of the commands that ask on purpose either, which are the ones a pattern allowed would swallow
    expect(HARNESS_ASK_COMMANDS.some((rule) => /security classify/.test(rule))).toBe(false)
  })
})
