import { execFile } from 'child_process'
import { mkdtempSync, readFileSync } from 'fs'
import { mkdir, rm, writeFile, chmod } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

import { type BoardContract, declaredContract, stubDeclares } from '../../helpers/board-contract'

// #1057 — `workflow-cli.sh` routes `get-ticket`, `edit-ticket` and `comment` to the board CLI, and refuses them,
// exit 2, for an adapter that cannot read a ticket back before rewriting it.
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

interface Run {
  stdout: string
  stderr: string
  code: number
}

async function runIn(dir: string, args: string[], input = ''): Promise<Run> {
  const child = execFile(BASH, [CLI, ...args], { cwd: dir })
  const out: string[] = []
  const err: string[] = []
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (c: string) => out.push(c))
  child.stderr?.on('data', (c: string) => err.push(c))
  child.stdin?.end(input)
  const code = await new Promise<number>((resolve) => child.on('close', (c) => resolve(c ?? 0)))
  return { stdout: out.join(''), stderr: err.join(''), code }
}

interface Sandbox {
  dir: string
  toolLog: string
  stdinLog: string
  cleanup: () => Promise<void>
}

/**
 * A project whose workflow tool is `tool`, with a shim CLI that records what it was asked and what it read on stdin. The shim declares
 * `contract` (#1503): the one of the real GitHub adapter unless the spec gives another.
 */
async function sandbox(tool: string, contract?: BoardContract): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-ticket-'))
  const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  const toolLog = path.join(dir, 'tool-calls.log')
  const stdinLog = path.join(dir, 'tool-stdin.log')
  await mkdir(toolDir, { recursive: true })
  await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool, projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' } }))

  const shim = path.join(toolDir, `${tool}-cli.sh`)
  await writeFile(shim, `#!/bin/bash\n${stubDeclares(contract)}printf '%s\\n' "$*" >> '${toolLog}'\ncat >> '${stdinLog}'\nexit 0\n`)
  await chmod(shim, 0o755)

  return { dir, toolLog, stdinLog, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const read = (file: string): string => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

describe('workflow-cli.sh get-ticket, edit-ticket and comment', () => {
  let box: Sandbox

  beforeEach(async () => {
    box = await sandbox('github-projects')
  })
  afterEach(async () => {
    await box.cleanup()
  })

  it.each([
    ['get-ticket', ['get-ticket', '1057', '--json']],
    ['edit-ticket', ['edit-ticket', '1057', '--title', 'FR-A-1: New title', '--body-file', '-']],
    ['comment', ['comment', '1057', '-']]
  ])('routes %s to the board CLI, arguments intact', async (_name, args) => {
    const res = await runIn(box.dir, args, 'body')
    expect(res.code).toBe(0)
    expect(read(box.toolLog).trim()).toBe(args.join(' '))
  })

  it('hands stdin through, so a body is never an argument', async () => {
    await runIn(box.dir, ['edit-ticket', '1057', '--body-file', '-'], '## Objective\n\nA body, with `quotes` and $(nothing).\n')
    expect(read(box.stdinLog)).toBe('## Objective\n\nA body, with `quotes` and $(nothing).\n')
  })

  it('lists them among the available commands and in its usage', async () => {
    const unknown = await runIn(box.dir, ['nonsense'])
    expect(unknown.code).toBe(1)
    expect(unknown.stdout).toContain('get-ticket, edit-ticket, comment')
    const usage = await runIn(box.dir, [])
    expect(usage.stdout).toContain('get-ticket <ticket> [--json]')
    expect(usage.stdout).toContain('edit-ticket <ticket> [--title <t>] [--body-file <f|->]')
  })

  // #1503 — reading a ticket back, rewriting it and commenting are part of the required core of the adapter contract: an adapter whose
  // `capabilities` leave one of them out is refused whole, with exit 2, and is asked nothing but its capabilities
  describe.each(['jira', 'linear', 'notion'])('an adapter that cannot read a ticket back (%s)', (tool) => {
    it.each(['get-ticket', 'edit-ticket', 'comment'])('refuses %s, exit 2, and calls nothing', async (command) => {
      const other = await sandbox(tool, declaredContract({ without: [command] }))
      try {
        const res = await runIn(other.dir, [command, '1057', '-'])
        expect(res.code).toBe(2)
        expect(res.stderr).toContain(`The '${tool}' adapter does not declare ${command}`)
        expect(res.stdout).toBe('')
        expect(read(other.toolLog)).toBe('')
      } finally {
        await other.cleanup()
      }
    })

    it('refuses an adapter that declares no contract at all, the same way', async () => {
      const other = await sandbox(tool, { contract: 1, commands: [], optional: {} })
      try {
        const res = await runIn(other.dir, ['get-ticket', '1057', '-'])
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('does not declare')
        expect(read(other.toolLog)).toBe('')
      } finally {
        await other.cleanup()
      }
    })
  })
})
