import { execFileSync, spawnSync } from '../../helpers/bounded-child'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { type BoardContract, GITHUB_ADAPTER, githubContract } from '../../helpers/board-contract'
import { hermeticPath } from '../../helpers/hermetic-path'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const WORKFLOW_CLI = path.join(REPO_ROOT, 'scaffolds/skills-templates/workflow/workflow-cli.sh')
const BASE_ENV = { PATH: hermeticPath('/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin'), HOME: os.tmpdir() }

/** Sent only to an adapter that declares it, for what GitHub does not do: it gives every text back as it was written, so it has no `normal-text` (#1579). */
const NOT_FOR_GITHUB = ['normal-text']

/** The words of `WF_CORE_COMMANDS=(...)` in workflow-cli.sh. */
function coreOfWorkflowCli(): string[] {
  const match = /^WF_CORE_COMMANDS=\(([^)]*)\)/m.exec(fs.readFileSync(WORKFLOW_CLI, 'utf8'))
  if (!match) throw new Error('WF_CORE_COMMANDS not found in workflow-cli.sh')
  return match[1].trim().split(/\s+/)
}

/** The commands workflow-cli.sh sends to the adapter under a literal name: `route_to_tool "$WORKFLOW_TOOL" <command>`. */
function literalRoutedCommands(): string[] {
  const source = fs.readFileSync(WORKFLOW_CLI, 'utf8')
  return [...new Set([...source.matchAll(/route_to_tool "\$WORKFLOW_TOOL" "?([a-z][a-z-]*)"?/g)].map((match) => match[1]))].sort()
}

/** The commands workflow-cli.sh asks for before its guards run: the words after the first argument of every `require_adapter_commands`. */
function commandsRequiredByCallSites(): string[] {
  const source = fs.readFileSync(WORKFLOW_CLI, 'utf8')
  const words = [...source.matchAll(/require_adapter_commands "[^"]+"((?: [a-z][a-z-]*)+)/g)].flatMap((match) => match[1].trim().split(/\s+/))
  // The move of a ticket adds some by target, through a list it builds before the call
  const built = [...source.matchAll(/UPDATE_STATUS_READS(?:=\(|\+=\()([^)]*)\)/g)].flatMap((match) => match[1].trim().split(/\s+/))
  return [...new Set([...words, ...built])].filter((word) => /^[a-z][a-z-]*$/.test(word)).sort()
}

function declaredByAdapter(contract: BoardContract): string[] {
  return [...contract.commands, ...Object.values(contract.optional).flat()]
}

describe('github-projects-cli.sh capabilities (#1503)', () => {
  const contract = githubContract()

  it('prints the contract as JSON: its version, the core commands, the optional capabilities each with its commands', () => {
    expect(contract.contract).toBe(1)
    expect(Array.isArray(contract.commands)).toBe(true)
    expect(contract.commands.length).toBeGreaterThan(0)
    expect(Object.keys(contract.optional).sort()).toEqual(['close', 'complexity', 'find-or-create', 'hierarchy', 'issue-types', 'label', 'milestone', 'pull-request', 'srs', 'ticket', 'ui'])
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
      const res = spawnSync('/bin/bash', [GITHUB_ADAPTER, 'capabilities', '--json'], { encoding: 'utf8', cwd: empty, env: { PATH: hermeticPath('/usr/bin:/bin'), HOME: empty } })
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
    it('declares as its core exactly the commands of WF_CORE_COMMANDS', () => {
      expect([...contract.commands].sort()).toEqual([...coreOfWorkflowCli()].sort())
    })

    // A command a guard reads through but that is not in the core would be asked for nowhere: its guard would be skipped when the adapter lacks it
    it('keeps every command asked for before a guard runs inside the core, and declared', () => {
      const core = new Set(coreOfWorkflowCli())
      const asked = commandsRequiredByCallSites()
      expect(asked.length).toBeGreaterThan(0)
      expect(asked.filter((command) => !core.has(command))).toEqual([])
      expect(asked.filter((command) => !contract.commands.includes(command))).toEqual([])
    })

    it('declares every command workflow-cli.sh sends under a literal name, as core or as an optional capability', () => {
      const declared = new Set(declaredByAdapter(contract))
      expect(literalRoutedCommands().filter((command) => !declared.has(command) && !NOT_FOR_GITHUB.includes(command))).toEqual([])
    })

    it.each(NOT_FOR_GITHUB)('leaves %s undeclared, and workflow-cli.sh sends it only right after asking whether the adapter declares it', (command) => {
      expect(declaredByAdapter(contract)).not.toContain(command)
      const lines = fs.readFileSync(WORKFLOW_CLI, 'utf8').split('\n')
      const sent = lines.flatMap((line, index) => (new RegExp(`route_to_tool "\\$WORKFLOW_TOOL" "?${command}\\b`).test(line) ? [index] : []))
      expect(sent.length).toBeGreaterThan(0)
      expect(sent.filter((index) => !lines[index - 1].trim().startsWith(`if adapter_declares "$WORKFLOW_TOOL" ${command} `))).toEqual([])
    })

    // The board CLI's own commands that the skills and the harness call directly are declared too, so that an adapter that lacks one says so
    it('declares get-complexity, the exit check of Backlog that the skills call on the adapter directly', () => {
      expect(contract.optional.complexity).toEqual(expect.arrayContaining(['set-complexity', 'get-complexity']))
    })

    it('reads the contract version this adapter declares', () => {
      const source = fs.readFileSync(WORKFLOW_CLI, 'utf8')
      expect(source).toContain(`WF_CONTRACT_VERSION=${contract.contract}`)
    })
  })
})
