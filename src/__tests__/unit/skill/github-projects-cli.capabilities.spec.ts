import { execFileSync, spawnSync } from '../../helpers/bounded-child'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { type BoardContract, GITHUB_ADAPTER, githubContract } from '../../helpers/board-contract'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const WORKFLOW_CLI = path.join(REPO_ROOT, 'scaffolds/skills-templates/workflow/workflow-cli.sh')
const BASE_ENV = { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: os.tmpdir() }

/** The words of `WF_REQUIRED_COMMANDS=(...)` in workflow-cli.sh. */
function requiredByWorkflowCli(): string[] {
  const match = /^WF_REQUIRED_COMMANDS=\(([^)]*)\)/m.exec(fs.readFileSync(WORKFLOW_CLI, 'utf8'))
  if (!match) throw new Error('WF_REQUIRED_COMMANDS not found in workflow-cli.sh')
  return match[1].trim().split(/\s+/)
}

/** The commands workflow-cli.sh sends to the adapter under a literal name: `route_to_tool "$WORKFLOW_TOOL" <command>`. */
function literalRoutedCommands(): string[] {
  const source = fs.readFileSync(WORKFLOW_CLI, 'utf8')
  return [...new Set([...source.matchAll(/route_to_tool "\$WORKFLOW_TOOL" "?([a-z][a-z-]*)"?/g)].map((match) => match[1]))].sort()
}

function declaredByAdapter(contract: BoardContract): string[] {
  return [...contract.commands, ...Object.values(contract.optional).flat()]
}

describe('github-projects-cli.sh capabilities (#1503)', () => {
  const contract = githubContract()

  it('prints the contract as JSON: its version, the required commands, the optional capabilities each with its commands', () => {
    expect(contract.contract).toBe(1)
    expect(Array.isArray(contract.commands)).toBe(true)
    expect(contract.commands.length).toBeGreaterThan(0)
    expect(Object.keys(contract.optional).sort()).toEqual(['issue-types', 'label', 'milestone', 'pull-request', 'ui'])
    for (const commands of Object.values(contract.optional)) {
      expect(commands.every((command) => typeof command === 'string')).toBe(true)
    }
  })

  it('answers with or without --json, and refuses another argument', () => {
    const bare = execFileSync('/bin/bash', [GITHUB_ADAPTER, 'capabilities'], { encoding: 'utf8', env: BASE_ENV })
    expect(JSON.parse(bare)).toEqual(contract)

    const other = spawnSync('/bin/bash', [GITHUB_ADAPTER, 'capabilities', '--yaml'], { encoding: 'utf8', env: BASE_ENV })
    expect(other.status).toBe(1)
    expect(other.stderr).toContain('unknown argument --yaml')
  })

  // The declaration is local on purpose: being offline, or in a folder with no manifest, must never read as "no contract"
  it('needs no project, no manifest, no gh and no network', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'caps-'))
    try {
      const res = spawnSync('/bin/bash', [GITHUB_ADAPTER, 'capabilities', '--json'], { encoding: 'utf8', cwd: empty, env: { PATH: '/usr/bin:/bin', HOME: empty } })
      expect(res.status).toBe(0)
      expect(JSON.parse(res.stdout)).toEqual(contract)
    } finally {
      fs.rmSync(empty, { recursive: true, force: true })
    }
  })

  it('declares no command twice', () => {
    const all = declaredByAdapter(contract)
    expect(all.filter((command, index) => all.indexOf(command) !== index)).toEqual([])
  })

  it('implements every command it declares: each has a case in its router', () => {
    const source = fs.readFileSync(GITHUB_ADAPTER, 'utf8')
    const missing = declaredByAdapter(contract).filter((command) => !new RegExp(`^\\s*(?:[a-z-]+ \\| )*${command}(?: \\| [a-z-]+)*\\)`, 'm').test(source))
    expect(missing).toEqual([])
  })

  it('lists every declared command in its usage', () => {
    const usage = execFileSync('/bin/bash', [GITHUB_ADAPTER, 'help'], { encoding: 'utf8', env: BASE_ENV })
    const unlisted = declaredByAdapter(contract).filter((command) => !new RegExp(`(^|\\s)${command}(\\s|$)`, 'm').test(usage))
    expect(unlisted).toEqual([])
    expect(usage).toContain('capabilities')
  })

  describe('against workflow-cli.sh', () => {
    it('declares exactly the commands workflow-cli.sh requires', () => {
      expect([...contract.commands].sort()).toEqual([...requiredByWorkflowCli()].sort())
    })

    it('declares every command workflow-cli.sh sends under a literal name, as required or as an optional capability', () => {
      const declared = new Set(declaredByAdapter(contract))
      expect(literalRoutedCommands().filter((command) => !declared.has(command))).toEqual([])
    })

    it('reads the contract version this adapter declares', () => {
      const source = fs.readFileSync(WORKFLOW_CLI, 'utf8')
      expect(source).toContain(`WF_CONTRACT_VERSION=${contract.contract}`)
    })
  })
})
