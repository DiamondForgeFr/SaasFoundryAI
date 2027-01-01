import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { HARNESS_ALLOWED_COMMANDS } from '../../../harness/harness-settings'
import { hermeticPath } from '../../helpers/hermetic-path'

const exec = promisify(execFile)
const ROOT = path.resolve(__dirname, '../../../..')
const TEMPLATE_CLI = path.join(ROOT, 'scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh')
const DOGFOOD_CLI = path.join(ROOT, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')

type Run = { code: number; stdout: string; stderr: string }

async function run(cli: string, cwd: string, args: string[]): Promise<Run> {
  try {
    const { stdout, stderr } = await exec('/bin/bash', [cli, ...args], { cwd, env: { ...process.env, PATH: hermeticPath('/usr/bin:/bin') } })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }
}

/**
 * #1316 — `help`, `--help` and `-h` print the usage block and exit 0, like `workflow-cli.sh help`;
 * the bare call keeps its error and exit 1. Help reaches neither gh nor the board.
 */
describe.each([
  ['template', TEMPLATE_CLI],
  ['dogfood copy', DOGFOOD_CLI]
])('github-projects-cli.sh help (%s)', (_label, cli) => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-board-help-'))
  })

  afterEach(async () => rm(dir, { recursive: true, force: true }))

  it.each(['help', '--help', '-h'])('prints the usage block and exits 0 for %s', async (flag) => {
    const res = await run(cli, dir, [flag])
    expect(res.code).toBe(0)
    expect(res.stdout).toContain('Usage: ')
    expect(res.stdout).toContain('Available commands:')
    expect(res.stdout).toContain('create-subtask <parent> <title>')
    expect(res.stdout).not.toContain('Unknown command')
    expect(res.stdout).not.toContain('No command specified')
  })

  it('keeps exit 1 and the same usage block for the bare call', async () => {
    const bare = await run(cli, dir, [])
    const help = await run(cli, dir, ['help'])
    expect(bare.code).toBe(1)
    expect(bare.stdout).toContain('No command specified')
    expect(bare.stdout).toContain(help.stdout)
  })
})

describe('the harness allow list (#1316)', () => {
  it('pre-approves the board CLI help next to the workflow CLI help', () => {
    const workflowHelp = HARNESS_ALLOWED_COMMANDS.indexOf('Bash(.claude/skills/sf-workflow/workflow-cli.sh help)')
    expect(workflowHelp).toBeGreaterThanOrEqual(0)
    expect(HARNESS_ALLOWED_COMMANDS[workflowHelp + 1]).toBe('Bash(.claude/skills/sf-tool-github-projects/github-projects-cli.sh help)')
  })
})
