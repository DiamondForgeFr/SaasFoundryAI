import { execFileSync } from 'node:child_process'
import path from 'node:path'

/**
 * The board adapter contract, as a stub adapter declares it (#1503).
 *
 * `workflow-cli.sh` asks an adapter for `capabilities --json` once and refuses, with exit 2, any adapter that does not answer it, and any
 * command the adapter does not declare. A stub that stands in for a board tool in a spec therefore declares a contract of its own: the one of
 * the real GitHub adapter (read from it, so a command added to the contract reaches every spec), less what the spec leaves out.
 */
const REPO_ROOT = path.resolve(__dirname, '../../..')
export const GITHUB_ADAPTER = path.join(REPO_ROOT, 'scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh')

export interface BoardContract {
  contract: number
  commands: string[]
  optional: Record<string, string[]>
}

let github: BoardContract | undefined

/** What the GitHub Projects adapter declares: `github-projects-cli.sh capabilities --json`. */
export function githubContract(): BoardContract {
  if (!github) {
    const out = execFileSync('/bin/bash', [GITHUB_ADAPTER, 'capabilities', '--json'], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin' }
    })
    github = JSON.parse(out) as BoardContract
  }
  return github
}

/** The contract of an adapter that implements the required commands and the optional capabilities named, and nothing else. */
export function declaredContract({ keep = [], without = [], contract }: { keep?: string[]; without?: string[]; contract?: number } = {}): BoardContract {
  const real = githubContract()
  return {
    contract: contract ?? real.contract,
    commands: real.commands.filter((command) => !without.includes(command)),
    optional: Object.fromEntries(Object.entries(real.optional).filter(([capability]) => keep.includes(capability)))
  }
}

/**
 * The first lines of a stub board adapter (bash) that answers `capabilities` with a contract, before the stub logs or answers anything: the
 * stub declares what the real adapter declares (all of it, by default) and the question stays out of its call log. A stub that did not would
 * be the poorer double of the two, and `workflow-cli.sh` would take it for an adapter that predates the contract.
 */
export function stubDeclares(contract: BoardContract = githubContract()): string {
  return `[ "\${1:-}" = capabilities ] && { printf '%s\\n' '${JSON.stringify(contract)}'; exit 0; }\n`
}
