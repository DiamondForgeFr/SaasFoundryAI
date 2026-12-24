import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { HARNESS_ALLOWED_COMMANDS, HARNESS_ASK_COMMANDS } from '../../../harness/harness-settings'

// #1415 (FR-CIP-001) — the harness pre-approves the two commands that only read the manifest (`sf ci placement`, `sf ci resources list`) and asks
// before the one that writes it (`sf ci policy set`), by every way a project runs its CLI. No pattern is wide enough to cover a command a later
// ticket adds under `sf ci placement` or `sf ci resources`.

/** The glob of a permission pattern, `*` standing for any text: `Bash(sf ci placement --json*)`. */
const matches = (pattern: string, command: string): boolean => {
  const inner = /^Bash\((.*)\)$/.exec(pattern)?.[1]
  if (inner === undefined) return false
  return new RegExp(
    `^${inner
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`
  ).test(command)
}
const allowed = (command: string) => HARNESS_ALLOWED_COMMANDS.some((pattern) => matches(pattern, command))
const asks = (command: string) => HARNESS_ASK_COMMANDS.some((pattern) => matches(pattern, command))

describe('the permission rules of the CI placement', () => {
  it('allows reading the placement and the resources, with or without --json', () => {
    for (const command of ['sf ci placement', 'sf ci placement --json', 'sf ci resources list', 'sf ci resources list --json']) {
      expect(allowed(command)).toBe(true)
      expect(asks(command)).toBe(false)
    }
  })

  it('names the four patterns, and no wider one, so that a command added under them is not pre-approved', () => {
    expect(HARNESS_ALLOWED_COMMANDS.filter((pattern) => /^Bash\(sf ci (placement|resources)/.test(pattern))).toEqual([
      'Bash(sf ci placement)',
      'Bash(sf ci placement --json*)',
      'Bash(sf ci resources list)',
      'Bash(sf ci resources list *)'
    ])
    for (const command of ['sf ci placement set', 'sf ci placement --yes', 'sf ci resources add mac-mini', 'sf ci resources remove mac-mini', 'sf ci resources']) {
      expect(allowed(command)).toBe(false)
    }
  })

  it('never allows a policy to be set: it asks, whatever the flags', () => {
    for (const command of ['sf ci policy set fixed github', 'sf ci policy set fixed github --yes', 'sf ci policy set fixed github --dry-run', 'sf ci policy set --yes fixed local']) {
      expect(allowed(command)).toBe(false)
      expect(asks(command)).toBe(true)
    }
    expect(HARNESS_ALLOWED_COMMANDS.filter((pattern) => pattern.includes('policy'))).toEqual([])
  })

  it.each(['sf', 'saasfoundryai', 'npx saasfoundryai', 'node bin/sf.js'])('asks for the policy through %s, the way the project runs its CLI', (entry) => {
    expect(asks(`${entry} ci policy set fixed github --yes`)).toBe(true)
    expect(HARNESS_ASK_COMMANDS).toContain(`Bash(${entry} ci policy set*)`)
  })

  // #1425 — `sf ci policy set-needs` is named under `policy set` so that the rule already installed in every project covers it, without an update
  it.each(['sf', 'saasfoundryai', 'npx saasfoundryai', 'node bin/sf.js'])('asks for the needs through %s by the same rule', (entry) => {
    expect(asks(`${entry} ci policy set-needs release --secrets --yes`)).toBe(true)
    expect(allowed(`${entry} ci policy set-needs release --secrets --yes`)).toBe(false)
  })

  // #1419 — `sf ci generate` rewrites the GitHub workflow from the placement: it asks too, whatever its flags
  it('never allows the definitions to be generated: it asks, whatever the flags', () => {
    for (const command of ['sf ci generate', 'sf ci generate --dry-run', 'sf ci generate --json', 'sf ci generate --dry-run --json']) {
      expect(allowed(command)).toBe(false)
      expect(asks(command)).toBe(true)
    }
    expect(HARNESS_ALLOWED_COMMANDS.filter((pattern) => pattern.includes('generate'))).toEqual([])
  })

  it.each(['sf', 'saasfoundryai', 'npx saasfoundryai', 'node bin/sf.js'])('asks for the definitions through %s, the way the project runs its CLI', (entry) => {
    expect(asks(`${entry} ci generate`)).toBe(true)
    expect(HARNESS_ASK_COMMANDS).toContain(`Bash(${entry} ci generate*)`)
  })

  // #1420 — a machine the developer lends: `sf ci machine analyze` logs in to it over SSH, `sf ci machine commit` records what its owner commits of it
  it('never allows a lent machine to be analysed or recorded: each asks, whatever the flags, dry runs included', () => {
    for (const command of [
      'sf ci machine analyze mac-mini',
      'sf ci machine analyze mac-mini --ssh builder --yes',
      'sf ci machine analyze mac-mini --dry-run',
      'sf ci machine commit mac-mini --from-analysis',
      'sf ci machine commit mac-mini --max-cores 2 --yes',
      'sf ci machine commit mac-mini --dry-run --json'
    ]) {
      expect(allowed(command)).toBe(false)
      expect(asks(command)).toBe(true)
    }
    expect(HARNESS_ALLOWED_COMMANDS.filter((pattern) => pattern.includes('machine'))).toEqual([])
  })

  it.each(['sf', 'saasfoundryai', 'npx saasfoundryai', 'node bin/sf.js'])('asks for the analysis and the commitment of a machine through %s, the way the project runs its CLI', (entry) => {
    expect(asks(`${entry} ci machine analyze mac-mini --yes`)).toBe(true)
    expect(asks(`${entry} ci machine commit mac-mini --yes`)).toBe(true)
    expect(HARNESS_ASK_COMMANDS).toEqual(expect.arrayContaining([`Bash(${entry} ci machine analyze*)`, `Bash(${entry} ci machine commit*)`]))
  })

  // #1423 — `sf ci events` only reads the manifest and the journal of the clone, and tells what an executor recorded: an agent may run it without asking, with any of its options
  it('allows reading the events of an executor, with or without its options, and no other command under `sf ci events`', () => {
    for (const command of ['sf ci events', 'sf ci events --json', 'sf ci events --machine mac-mini', 'sf ci events --machine mac-mini --since 2026-12-01 --limit 50 --json']) {
      expect(allowed(command)).toBe(true)
      expect(asks(command)).toBe(false)
    }
    expect(HARNESS_ALLOWED_COMMANDS.filter((pattern) => pattern.includes('events'))).toEqual(['Bash(sf ci events)', 'Bash(sf ci events *)'])
    // the report reads GitHub: it is not pre-approved because the events are
    expect(allowed('sf ci report')).toBe(false)
    expect(allowed('sf ci eventsx')).toBe(false)
  })

  it('leaves the rules of the queue as they were', () => {
    expect(HARNESS_ALLOWED_COMMANDS).toEqual(expect.arrayContaining(['Bash(sf ci queue status)', 'Bash(sf ci queue status *)']))
    expect(HARNESS_ASK_COMMANDS).toEqual(expect.arrayContaining(['Bash(sf ci queue limit*)', 'Bash(sf ci queue limit *)']))
    expect(allowed('sf ci queue run -- npm test')).toBe(false)
  })

  it('is what the scaffold templates and this repository carry', () => {
    const files = [
      '.claude/settings.json',
      'scaffolds/blueprints/api/.claude/settings.json',
      'scaffolds/blueprints/web/.claude/settings.json',
      'scaffolds/overlays/monorepo/root/.claude/settings.json'
    ]
    for (const file of files) {
      const settings = JSON.parse(readFileSync(join(__dirname, '../../../..', file), 'utf8')) as { permissions?: { allow?: string[]; ask?: string[] } }
      expect(settings.permissions?.allow).toEqual(expect.arrayContaining(['Bash(sf ci placement)', 'Bash(sf ci placement --json*)', 'Bash(sf ci resources list)', 'Bash(sf ci resources list *)']))
      expect(settings.permissions?.allow).toEqual(expect.arrayContaining(['Bash(sf ci events)', 'Bash(sf ci events *)']))
      expect(settings.permissions?.allow).not.toContain('Bash(sf ci report)')
      expect(settings.permissions?.ask).toEqual(
        expect.arrayContaining(['Bash(sf ci policy set*)', 'Bash(saasfoundryai ci policy set*)', 'Bash(npx saasfoundryai ci policy set*)', 'Bash(node bin/sf.js ci policy set*)'])
      )
      expect(settings.permissions?.ask).toEqual(
        expect.arrayContaining(['Bash(sf ci generate*)', 'Bash(saasfoundryai ci generate*)', 'Bash(npx saasfoundryai ci generate*)', 'Bash(node bin/sf.js ci generate*)'])
      )
      expect(settings.permissions?.ask).toEqual(
        expect.arrayContaining(['sf', 'saasfoundryai', 'npx saasfoundryai', 'node bin/sf.js'].flatMap((entry) => [`Bash(${entry} ci machine analyze*)`, `Bash(${entry} ci machine commit*)`]))
      )
    }
  })
})
