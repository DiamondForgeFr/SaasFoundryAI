import { execFileSync } from '../../helpers/bounded-child'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  adapterDeclaresContract,
  boardAdapterStanding,
  boardToolRefusal,
  boardToolShipsContract,
  installedAdapterPath,
  supportedBoardTools,
  templateAdapterPath
} from '../../../utils/board-adapter-contract'
import { toolsByCategory } from '../../../tools/catalogue'

const BASE_ENV = { PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: os.tmpdir() }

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

    it('lets github-projects and none through, and leaves an unknown name to the caller that knows the catalogue', () => {
      expect(boardToolRefusal('github-projects')).toBeUndefined()
      expect(boardToolRefusal('none')).toBeUndefined()
      expect(boardToolRefusal(undefined)).toBeUndefined()
      expect(boardToolRefusal('trello')).toBeUndefined()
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

    it('is unsupported for a tool whose adapter, in the project and in this CLI, declares nothing', () => {
      expect(boardAdapterStanding(project, 'jira')).toBe('unsupported')
      install('jira', '#!/bin/bash\ncase "$1" in\n  create-ticket) echo ok ;;\nesac\n')
      expect(boardAdapterStanding(project, 'jira')).toBe('unsupported')
    })

    it('is ok for an installed adapter that declares one, whoever wrote it, and for a tool not installed yet that this CLI ships one for', () => {
      expect(boardAdapterStanding(project, 'github-projects')).toBe('ok')
      install('github-projects', fs.readFileSync(templateAdapterPath('github-projects'), 'utf8'))
      expect(boardAdapterStanding(project, 'github-projects')).toBe('ok')
      install('jira', '#!/bin/bash\ncase "$1" in\n  capabilities) echo "{}" ;;\nesac\n')
      expect(boardAdapterStanding(project, 'jira')).toBe('ok')
    })

    it('is stale for an installed adapter that predates the contract although this CLI ships a newer one', () => {
      install('github-projects', '#!/bin/bash\ncase "$1" in\n  create-ticket) echo ok ;;\nesac\n')
      expect(boardAdapterStanding(project, 'github-projects')).toBe('stale')
    })
  })
})
