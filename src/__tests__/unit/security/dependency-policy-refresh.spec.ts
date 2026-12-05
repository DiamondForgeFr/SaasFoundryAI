import { comparableTemplateHashes, computeFileUpdates } from '../../../commands/update'

const POLICY = 'security/dependencies.json'
const APP_POLICY = 'apps/demo-api/security/dependencies.json'

/** The comparison a template refresh makes for one path: what it would do with it. */
function updatesFor(base: Record<string, string>, current: Record<string, string>, target: Record<string, string>) {
  const comparable = comparableTemplateHashes(base, current, target)
  return computeFileUpdates(comparable.baseHashes, comparable.currentHashes, comparable.targetHashes)
}

// The policy of the dependency security scan is a template of a generated project, and the project's own from then on: its `reviewed`
// entries are what the team accepted, and `sf update` writes it when absent and never rewrites it.
describe('the template refresh and the policy of the dependency security scan', () => {
  it.each([POLICY, APP_POLICY])('does not touch %s once the project has it, edited or not, whatever the strategy', (path) => {
    // base = what the CLI once generated, current = what the team edited (reviewed entries), target = the CLI's new default
    const updates = updatesFor({ [path]: 'generated' }, { [path]: 'edited by the team' }, { [path]: 'new default' })
    expect(updates).toEqual([])
  })

  it('does not leave a proposal of the new default for a policy nobody edited either', () => {
    expect(updatesFor({ [POLICY]: 'generated' }, { [POLICY]: 'generated' }, { [POLICY]: 'new default' })).toEqual([])
  })

  it('does not remove it when the CLI stops generating it', () => {
    expect(updatesFor({ [POLICY]: 'generated' }, { [POLICY]: 'generated' }, {})).toEqual([])
  })

  it('still adds it to a generated project that has none', () => {
    expect(updatesFor({}, {}, { [POLICY]: 'default', [APP_POLICY]: 'default' })).toEqual([
      { path: POLICY, action: 'add' },
      { path: APP_POLICY, action: 'add' }
    ])
  })

  it('keeps refreshing the other files of the scan, and any other template file', () => {
    const script = 'scripts/saasfoundry/dependency-scan.cjs'
    const updates = updatesFor({ [script]: 'a', [POLICY]: 'p', 'src/other.ts': 'x' }, { [script]: 'a', [POLICY]: 'edited', 'src/other.ts': 'x' }, { [script]: 'b', [POLICY]: 'q', 'src/other.ts': 'y' })
    expect(updates.map((update) => [update.path, update.action])).toEqual([
      [script, 'update'],
      ['src/other.ts', 'update']
    ])
  })

  it('reads a policy path with the separators of Windows', () => {
    const path = 'apps\\demo-api\\security\\dependencies.json'
    expect(updatesFor({ [path]: 'generated' }, { [path]: 'edited' }, { [path]: 'new default' })).toEqual([])
  })
})
