import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import { linesRepo, milestone, type LinesRepo } from '../helpers/lines-git-fixture'
import { installWorkflowWithPrStub } from '../helpers/pr-script-stub'
import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import type { Milestone } from '../../lines/milestones'

const CLI_ROOT = resolve(__dirname, '../../..')

// #1434 (FR-LINES-003) — `workflow-cli.sh base-branch` and `create-pr` through the real scripts and the compiled CLI, on a real
// repository with a real origin. Only what is outside the repository is a script: the board adapter (it answers the labels and the
// milestone of a ticket and records `create-pr`) and the project's workflow CLI the resolver asks for the milestones. The contract
// between the two sides is what this spec guards: the shell reads the report `sf workflow line list --json` prints, and a field
// that moved there would silently send every pull request to the working branch.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31')]

describe('workflow-cli base-branch and create-pr through the compiled CLI', () => {
  let fixture: LinesRepo
  let data: string
  let workflowCli: string

  beforeEach(async () => {
    fixture = linesRepo()
    data = join(fixture.dir, 'fake-data')
    mkdirSync(data, { recursive: true })
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, { version: '1.6.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow })

    // the board adapter of the project
    const toolDir = join(fixture.dir, '.claude/skills/sf-tool-github-projects')
    mkdirSync(toolDir, { recursive: true })
    writeFileSync(
      join(toolDir, 'github-projects-cli.sh'),
      `#!/bin/bash
echo "$*" >> '${data}/tool-calls.log'
case "$1" in
  get-labels) cat '${data}/labels' 2>/dev/null; exit 0 ;;
  milestone) [ "$2" = "of" ] && cat '${data}/milestone' 2>/dev/null; exit 0 ;;
esac
exit 0
`
    )
    chmodSync(join(toolDir, 'github-projects-cli.sh'), 0o755)

    // the workflow CLI of the project, as the resolver asks it for the milestones
    const workflowDir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(workflowDir, { recursive: true })
    writeFileSync(join(workflowDir, 'open.json'), JSON.stringify(TRAIN))
    writeFileSync(
      join(workflowDir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash
case "$*" in
  "milestone list --state open --json") cat "$(dirname "$0")/open.json" ;;
  "milestone list --state closed --json") echo '[]' ;;
  *) exit 9 ;;
esac
`
    )
    chmodSync(join(workflowDir, 'workflow-cli.sh'), 0o755)

    // the workflow script under test: a copy of the real one, whose pull request commands (#1513) reach a stub, never GitHub. It sits apart,
    // since the project's own `workflow-cli.sh` above is the one the resolver asks.
    ;({ cli: workflowCli } = installWorkflowWithPrStub(fixture.dir, {
      logPath: join(data, 'tool-calls.log'),
      body: 'case "$1" in create-pr) echo "fake create-pr: $*" ;; esac',
      skillDir: join(fixture.dir, 'workflow-under-test/.claude/skills/sf-workflow')
    }))

    // the SaaSFoundryAI CLI of the project: the compiled one of this repository
    mkdirSync(join(fixture.dir, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(fixture.dir, 'node_modules/.bin/saasfoundryai'), `#!/bin/sh\nexec '${process.execPath}' '${join(CLI_ROOT, 'bin/sf.js')}' "$@"\n`)
    chmodSync(join(fixture.dir, 'node_modules/.bin/saasfoundryai'), 0o755)
  })
  afterEach(() => fixture.cleanup())

  // No colour, whatever the runner sets (the local CI sets FORCE_COLOR, beside which Node warns when NO_COLOR is set too)
  const env = (): NodeJS.ProcessEnv => ({ ...fixture.env, PWD: fixture.dir, SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: '1' })
  const workflow = (...args: string[]) => spawnSync('/bin/bash', [workflowCli, ...args], { cwd: fixture.dir, encoding: 'utf8', env: env() })
  const ticket = (milestoneTitle: string, ...labels: string[]): void => {
    writeFileSync(join(data, 'milestone'), `${milestoneTitle}\n`)
    writeFileSync(join(data, 'labels'), labels.map((label) => `${label}\n`).join(''))
  }
  const toolCalls = (): string[] => {
    try {
      return readFileSync(join(data, 'tool-calls.log'), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  it('AC-1: a ticket of milestone 1.7.0, whose line is open, opens its pull request against milestone/1.7.0', () => {
    fixture.pushed('milestone/1.7.0')
    ticket('v1.7.0')

    const base = workflow('base-branch', '1434')
    expect(base.status).toBe(0)
    expect(base.stdout).toBe('milestone/1.7.0\n')

    const pr = workflow('create-pr', '1434', '--draft', '--head', 'feature/1434-line-base-target')
    expect(pr.status).toBe(0)
    expect(toolCalls().filter((call) => call.startsWith('create-pr'))).toEqual(['create-pr 1434 --draft --head feature/1434-line-base-target --base milestone/1.7.0'])
  })

  it('AC-3: a ticket of the active milestone still targets the working branch', () => {
    fixture.pushed('milestone/1.7.0')
    ticket('v1.6.0')

    const base = workflow('base-branch', '1434')
    expect(base.status).toBe(0)
    expect(base.stdout).toBe('develop\n')

    workflow('create-pr', '1434', '--draft', '--head', 'feature/1434-line-base-target')
    expect(toolCalls().filter((call) => call.startsWith('create-pr'))).toEqual(['create-pr 1434 --draft --head feature/1434-line-base-target'])
  })

  it('a milestone whose branch does not exist yet is no line: the working branch', () => {
    ticket('v1.7.0')

    const base = workflow('base-branch', '1434')

    expect(base.status).toBe(0)
    expect(base.stdout).toBe('develop\n')
  })

  it('a ticket of a declared stream starts from the stream branch', async () => {
    fixture.pushed('stream/skylode')
    const { workflow: settings } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, {
      version: '1.6.0',
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'external',
      workflow: { ...settings, lines: { streams: [{ name: 'skylode', label: 'stream: skylode' }] } }
    })
    ticket('', 'stream: skylode')

    const base = workflow('base-branch', '1434')

    expect(base.status).toBe(0)
    expect(base.stdout).toBe('stream/skylode\n')
  })

  it('a ticket of a stream whose branch is not on origin is refused, and no pull request is opened', async () => {
    const { workflow: settings } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, {
      version: '1.6.0',
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'external',
      workflow: { ...settings, lines: { streams: [{ name: 'skylode', label: 'stream: skylode' }] } }
    })
    ticket('', 'stream: skylode')

    const pr = workflow('create-pr', '1434', '--draft')

    expect(pr.status).toBe(2)
    expect(pr.stderr).toContain('whose branch stream/skylode is not on origin')
    expect(toolCalls().filter((call) => call.startsWith('create-pr'))).toEqual([])
  })
})
