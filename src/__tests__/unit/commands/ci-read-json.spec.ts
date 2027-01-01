import { CI_CHANGES, CI_MACHINE_READS, CI_READS, CI_WITHOUT_JSON, ciLeafCommands } from '../../helpers/ci-command-tree'

// #1425 (FR-CIP-010, AC-3) — every `sf ci` read command has a `--json` an interface shows without deriving anything. The commands are enumerated from the tree the CLI
// registers: a new one must be classified in the helper, and, unless it is one of the two exceptions, must take `--json`. That each read prints a versioned object is checked
// through the compiled CLI by the walk of `e2e/ci-flow.spec.ts`, which fails too when a read of the helper is not walked.
describe('the `sf ci` command tree (#1425)', () => {
  const leaves = ciLeafCommands()
  const paths = leaves.map((leaf) => leaf.path)
  const classified: string[] = [...CI_READS, ...CI_MACHINE_READS, ...CI_CHANGES, ...Object.keys(CI_WITHOUT_JSON)]

  it('has every command classified: a new one is a read, a change or a stated exception', () => {
    expect([...paths].sort()).toEqual([...classified].sort())
  })

  it('takes --json on every command but the stated exceptions', () => {
    const without = leaves.filter((leaf) => !leaf.options.includes('--json')).map((leaf) => leaf.path)
    expect(without.sort()).toEqual(Object.keys(CI_WITHOUT_JSON).sort())
  })

  it('keeps no read command among the exceptions', () => {
    for (const read of [...CI_READS, ...CI_MACHINE_READS]) expect(Object.keys(CI_WITHOUT_JSON)).not.toContain(read)
  })
})
