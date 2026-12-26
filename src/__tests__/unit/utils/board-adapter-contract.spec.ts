import { execFileSync } from '../../helpers/bounded-child'
import { hermeticPath } from '../../helpers/hermetic-path'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  adapterDeclaresContract,
  boardAdapterStanding,
  boardToolRefusal,
  boardToolShipsContract,
  installedAdapterPath,
  judgeInstalledAdapter,
  LEGACY_UNDECLARED_TOOL,
  readContractReader,
  staticDeclarationOf,
  supportedBoardTools,
  templateAdapterPath
} from '../../../utils/board-adapter-contract'
import { toolsByCategory } from '../../../tools/catalogue'
import { skillsTemplatesPath } from '../../../types'

const BASE_ENV = { PATH: hermeticPath('/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin'), HOME: os.tmpdir() }

/** Does the adapter answer `capabilities --json` with a JSON object? What workflow-cli.sh asks, without its other guards. */
function declaresAtRuntime(adapter: string): boolean {
  try {
    const out = execFileSync('/bin/bash', [adapter, 'capabilities', '--json'], { encoding: 'utf8', env: BASE_ENV, stdio: ['ignore', 'pipe', 'ignore'] })
    const parsed: unknown = JSON.parse(out)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

describe('the board adapter contract, seen from the CLI (#1503)', () => {
  describe('adapterDeclaresContract', () => {
    it('reads a `capabilities` case in the command router of an adapter', () => {
      expect(adapterDeclaresContract('case "$COMMAND" in\n  capabilities)       cmd_capabilities "$@" ;;\nesac\n')).toBe(true)
      expect(adapterDeclaresContract('case "$1" in\n\tcapabilities )  echo ok ;;\nesac\n')).toBe(true)
    })

    it('does not take a mention of the word for a declaration', () => {
      expect(adapterDeclaresContract('# TODO: add a capabilities command\necho "capabilities"\n')).toBe(false)
      expect(adapterDeclaresContract('case "$COMMAND" in\n  create-ticket) cmd_create_ticket ;;\nesac\n')).toBe(false)
      expect(adapterDeclaresContract('')).toBe(false)
    })
  })

  // The CLI reads the adapters as text because `sf status` runs at every session start and must not run a script. That is only
  // sound while the text and the behaviour agree.
  describe('the static reading agrees with running the adapter', () => {
    const trackers = toolsByCategory('tracker').map((tool) => tool.name)

    it.each(trackers)('%s', (tool) => {
      const adapter = templateAdapterPath(tool)
      expect(fs.existsSync(adapter)).toBe(true)
      expect(boardToolShipsContract(tool)).toBe(declaresAtRuntime(adapter))
    })

    it('ships the contract with github-projects only, for now: jira, notion and linear answer "Unknown command"', () => {
      expect(trackers.filter(boardToolShipsContract)).toEqual(['github-projects'])
      expect(supportedBoardTools()).toEqual(['github-projects'])
    })
  })

  describe('boardToolRefusal', () => {
    it.each(['jira', 'notion', 'linear'])('refuses %s and names the tools that can be used', (tool) => {
      const refusal = boardToolRefusal(tool)
      expect(refusal).toContain(`The ${tool} adapter declares no contract`)
      expect(refusal).toContain('capabilities')
      expect(refusal).toContain('Supported today: github-projects')
    })

    it('lets github-projects, none and no tool through', () => {
      expect(boardToolRefusal('github-projects')).toBeUndefined()
      expect(boardToolRefusal('none')).toBeUndefined()
      expect(boardToolRefusal(undefined)).toBeUndefined()
    })

    // #1577: a tool written with a capital passed the refusal, and then every check that reads its name
    it.each(['Jira', 'GitHub-Projects', 'trello', 'https://your-domain.atlassian.net', ''])('refuses %j, which the catalogue does not know, with the known names', (tool) => {
      const refusal = boardToolRefusal(tool)
      expect(refusal).toContain('The known names are github-projects, jira')
      expect(refusal).toContain('none, written like this')
      expect(refusal).not.toContain('your-domain')
    })
  })

  describe('boardAdapterStanding', () => {
    let project: string
    beforeEach(() => {
      project = fs.mkdtempSync(path.join(os.tmpdir(), 'standing-'))
    })
    afterEach(() => fs.rmSync(project, { recursive: true, force: true }))

    function install(tool: string, source: string): void {
      const file = installedAdapterPath(project, tool)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, source)
    }

    /** An adapter whose `cmd_capabilities` prints `declaration` the way the shipped ones do, and that answers `capabilities` in its router. */
    const adapterDeclaring = (declaration: string): string => `#!/bin/bash\ncmd_capabilities() {\n  cat <<'JSON'\n${declaration}\nJSON\n}\ncase "$1" in\n  capabilities) cmd_capabilities ;;\nesac\n`

    const CORE = ['status', 'update-status', 'get-labels', 'get-issue-type', 'get-parent', 'list-incomplete-children']

    it('is unsupported for a tool whose adapter, in the project and in this CLI, declares nothing', () => {
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'unsupported' })
      install('jira', '#!/bin/bash\ncase "$1" in\n  create-ticket) echo ok ;;\nesac\n')
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'unsupported' })
    })

    it('is ok for the adapter this CLI ships, installed or not installed yet: its declaration is read from its text and is complete', () => {
      expect(boardAdapterStanding(project, 'github-projects')).toEqual({ state: 'ok' })
      install('github-projects', fs.readFileSync(templateAdapterPath('github-projects'), 'utf8'))
      expect(boardAdapterStanding(project, 'github-projects')).toEqual({ state: 'ok' })
    })

    it('is ok for an adapter whose declaration, read from its text, has the version and every core command', () => {
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE, optional: { ticket: ['create-ticket'] } })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'ok' })
    })

    // The workflow script takes the core commands from where they are declared, optional capabilities included: a command is declared or not
    it('counts a core command declared under an optional capability as declared, as the script does', () => {
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE.slice(1), optional: { board: ['status'] } })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'ok' })
    })

    it('is unverified, and claims nothing more, when the text declares a contract without saying what it declares', () => {
      install('jira', '#!/bin/bash\ncase "$1" in\n  capabilities) echo "{}" ;;\nesac\n')
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'unverified' })
      install('jira', '#!/bin/bash\ncase "$1" in\n  capabilities) jq -n "$(build_contract)" ;;\nesac\n')
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'unverified' })
    })

    it('is invalid when the declaration the text holds is one the workflow script refuses whole: another version, no version, a shape it cannot read, no JSON', () => {
      install('jira', adapterDeclaring(JSON.stringify({ contract: 2, commands: CORE })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'invalid', why: 'contract 2 is declared, and the workflow script reads contract 1' })
      install('jira', adapterDeclaring(JSON.stringify({ commands: CORE })))
      expect(boardAdapterStanding(project, 'jira')).toMatchObject({ state: 'invalid', why: expect.stringContaining('no contract version') })
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: 'status' })))
      expect(boardAdapterStanding(project, 'jira')).toMatchObject({ state: 'invalid', why: expect.stringContaining('`commands`') })
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE, optional: { ui: 'set-ui' } })))
      expect(boardAdapterStanding(project, 'jira')).toMatchObject({ state: 'invalid', why: expect.stringContaining('`optional`') })
      install('jira', adapterDeclaring('{}'))
      expect(boardAdapterStanding(project, 'jira')).toMatchObject({ state: 'invalid' })
      install('jira', adapterDeclaring('not json at all'))
      expect(boardAdapterStanding(project, 'jira')).toMatchObject({ state: 'invalid', why: 'what it declares is not a JSON object' })
    })

    it('is incomplete, naming the commands, when the declaration lacks a core command', () => {
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE.filter((command) => command !== 'get-labels' && command !== 'get-parent') })))
      expect(boardAdapterStanding(project, 'jira')).toMatchObject({ state: 'incomplete', missing: ['get-labels', 'get-parent'] })
    })

    // A move of a ticket reads the status, the labels and the update itself whatever its target (#1503): without one of them no ticket can move
    it('says which of the missing commands every move of a ticket reads, and none when the missing ones are read by some moves only', () => {
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE.filter((command) => command !== 'get-labels' && command !== 'get-parent') })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'incomplete', missing: ['get-labels', 'get-parent'], blocking: ['get-labels'] })
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE.filter((command) => !['get-issue-type', 'get-parent', 'list-incomplete-children'].includes(command)) })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'incomplete', missing: ['get-issue-type', 'get-parent', 'list-incomplete-children'], blocking: [] })
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE.filter((command) => !['status', 'update-status'].includes(command)) })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'incomplete', missing: ['status', 'update-status'], blocking: ['status', 'update-status'] })
    })

    // The reader is the workflow script of the project: a script that asks for more is the reader of an adapter that declares less
    it('reads the version and the core from the workflow script of the project, and from this CLI when the project has none that reads a contract', () => {
      const script = path.join(project, '.claude', 'skills', 'sf-workflow', 'workflow-cli.sh')
      fs.mkdirSync(path.dirname(script), { recursive: true })
      fs.writeFileSync(script, 'WF_CONTRACT_VERSION=7\nWF_CORE_COMMANDS=(status comment)\nWF_EVERY_MOVE_COMMANDS=(status)\n')
      install('jira', adapterDeclaring(JSON.stringify({ contract: 7, commands: ['status'] })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'incomplete', missing: ['comment'], blocking: [] })

      // a script of the same version that has no list of the commands every move reads claims no move to be impossible
      fs.writeFileSync(script, 'WF_CONTRACT_VERSION=7\nWF_CORE_COMMANDS=(status comment)\n')
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'incomplete', missing: ['comment'], blocking: [] })
      fs.writeFileSync(script, 'WF_CONTRACT_VERSION=7\nWF_CORE_COMMANDS=(status comment)\nWF_EVERY_MOVE_COMMANDS=(status comment)\n')
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'incomplete', missing: ['comment'], blocking: ['comment'] })

      fs.writeFileSync(script, '#!/bin/bash\n# written before the contract\n')
      install('jira', adapterDeclaring(JSON.stringify({ contract: 1, commands: CORE })))
      expect(boardAdapterStanding(project, 'jira')).toEqual({ state: 'ok' })
    })

    // Only the GitHub adapter is let through without a declaration: the script refuses any other, so status must not say it keeps working
    it('is legacy for the GitHub adapter that predates the contract: the scripts keep working with it', () => {
      install('github-projects', '#!/bin/bash\ncase "$1" in\n  create-ticket) echo ok ;;\nesac\n')
      expect(boardAdapterStanding(project, 'github-projects')).toEqual({ state: 'legacy' })
    })

    // No other tool ships a declaration yet, so the case is built with the disk left out: the day one does, a stale copy of its adapter is refused
    it('is outdated, not legacy, for another installed adapter without a declaration once this CLI ships one for the tool', () => {
      const reader = { version: 1, core: CORE, everyMove: ['update-status', 'status', 'get-labels'] }
      const old = '#!/bin/bash\ncase "$1" in\n  create-ticket) echo ok ;;\nesac\n'
      expect(judgeInstalledAdapter('jira', old, true, reader)).toEqual({ state: 'outdated' })
      expect(judgeInstalledAdapter('github-projects', old, true, reader)).toEqual({ state: 'legacy' })
      expect(judgeInstalledAdapter('jira', old, false, reader)).toEqual({ state: 'unsupported' })
      expect(LEGACY_UNDECLARED_TOOL).toBe('github-projects')
    })
  })

  describe('the reader and the declaration of the shipped adapters', () => {
    it('reads the version and the core out of the workflow script this CLI ships', () => {
      const reader = readContractReader(fs.readFileSync(path.join(skillsTemplatesPath, 'workflow', 'workflow-cli.sh'), 'utf8'))
      expect(reader).toEqual({
        version: 1,
        core: ['status', 'update-status', 'get-labels', 'get-issue-type', 'get-parent', 'list-incomplete-children'],
        everyMove: ['update-status', 'status', 'get-labels']
      })
    })

    it('reads from its text exactly what github-projects declares when it runs', () => {
      const source = fs.readFileSync(templateAdapterPath('github-projects'), 'utf8')
      const ran = JSON.parse(execFileSync('/bin/bash', [templateAdapterPath('github-projects'), 'capabilities', '--json'], { encoding: 'utf8', env: BASE_ENV }))
      expect(staticDeclarationOf(source)).toEqual(ran)
    })

    it('has no declaration to read in an adapter that ships none', () => {
      expect(staticDeclarationOf(fs.readFileSync(templateAdapterPath('jira'), 'utf8'))).toBeUndefined()
    })
  })
})
