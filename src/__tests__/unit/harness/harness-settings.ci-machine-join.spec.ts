import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { HARNESS_ALLOWED_COMMANDS, HARNESS_ASK_COMMANDS } from '../../../harness/harness-settings'

// #1420 (FR-CIP-006) — `sf ci machine join` renders the kit that registers a lent machine as a runner and records how the machine takes part in the CI: it
// asks, whatever its flags, by every way a project runs its CLI, and no pre-approved pattern is wide enough to cover it. The permissions are mirrored by hand in
// the settings of this repository and of the three scaffold templates: they carry the same entries as the code.

const ENTRIES = ['sf', 'saasfoundryai', 'npx saasfoundryai', 'node bin/sf.js']

/** The glob of a permission pattern, `*` standing for any text: `Bash(sf ci machine join*)`. */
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

describe('the permission rules of sf ci machine join (#1420)', () => {
  it('never allows a machine to join: it asks, whatever the flags, dry runs and help included', () => {
    for (const command of [
      'sf ci machine join mac-mini --as runner',
      'sf ci machine join mac-mini --as runner --yes',
      'sf ci machine join mac-mini --as executor --yes',
      'sf ci machine join mac-mini --as runner --dry-run',
      'sf ci machine join mac-mini --as runner --dry-run --json'
    ]) {
      expect(allowed(command)).toBe(false)
      expect(asks(command)).toBe(true)
    }
    expect(HARNESS_ALLOWED_COMMANDS.filter((pattern) => pattern.includes('machine'))).toEqual([])
  })

  it.each(ENTRIES)('asks for it through %s, the way the project runs its CLI', (entry) => {
    expect(asks(`${entry} ci machine join mac-mini --as runner --yes`)).toBe(true)
    expect(HARNESS_ASK_COMMANDS).toContain(`Bash(${entry} ci machine join*)`)
  })

  it('keeps the analysis and the commitment asking as before', () => {
    for (const entry of ENTRIES) expect(HARNESS_ASK_COMMANDS).toEqual(expect.arrayContaining([`Bash(${entry} ci machine analyze*)`, `Bash(${entry} ci machine commit*)`]))
  })

  // #1423: `sf ci machine verify` logs in to the machine over SSH to read the service of its runner, so it asks on the same terms as the analysis, by every way a project
  // runs its CLI, and it is never pre-approved
  it.each(ENTRIES)('asks for the verification through %s, never allowed, whatever the flags', (entry) => {
    expect(HARNESS_ASK_COMMANDS).toContain(`Bash(${entry} ci machine verify*)`)
    for (const flags of ['', ' --yes', ' --dry-run', ' --ssh builder --yes --json']) {
      expect(asks(`${entry} ci machine verify build-box${flags}`)).toBe(true)
      expect(allowed(`${entry} ci machine verify build-box${flags}`)).toBe(false)
    }
  })

  // #1421: `sf ci machine remove` takes a machine out of the manifest and moves the work that ran on it, so it asks on the same terms, by every way a project runs its CLI,
  // whatever its flags, and is never pre-approved: the guard hook refuses a real run to a delegated agent and lets `--dry-run` through
  it.each(ENTRIES)('asks for the removal through %s, never allowed, whatever the flags', (entry) => {
    expect(HARNESS_ASK_COMMANDS).toContain(`Bash(${entry} ci machine remove*)`)
    for (const flags of ['', ' --yes', ' --dry-run', ' --move nightly=local --yes --json']) {
      expect(asks(`${entry} ci machine remove build-box${flags}`)).toBe(true)
      expect(allowed(`${entry} ci machine remove build-box${flags}`)).toBe(false)
    }
  })

  it('is what the settings of this repository and of the scaffold templates carry, entry for entry', () => {
    const files = [
      '.claude/settings.json',
      'scaffolds/blueprints/api/.claude/settings.json',
      'scaffolds/blueprints/web/.claude/settings.json',
      'scaffolds/overlays/monorepo/root/.claude/settings.json'
    ]
    const expected = ENTRIES.flatMap((entry) => [`Bash(${entry} ci machine join*)`, `Bash(${entry} ci machine verify*)`, `Bash(${entry} ci machine remove*)`])
    for (const file of files) {
      const settings = JSON.parse(readFileSync(join(__dirname, '../../../..', file), 'utf8')) as { permissions?: { allow?: string[]; ask?: string[] } }
      expect(settings.permissions?.ask).toEqual(expect.arrayContaining(expected))
      expect(settings.permissions?.allow?.filter((pattern) => pattern.includes('ci machine'))).toEqual([])
      // the order the code generates, so that a regeneration changes nothing
      const asked = (settings.permissions?.ask ?? []).filter((pattern) => pattern.includes('ci machine'))
      expect(asked).toEqual(HARNESS_ASK_COMMANDS.filter((pattern) => pattern.includes('ci machine')))
    }
  })
})
