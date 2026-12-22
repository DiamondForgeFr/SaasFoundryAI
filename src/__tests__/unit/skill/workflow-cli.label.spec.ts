import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { type BoardContract, declaredContract, stubDeclares } from '../../helpers/board-contract'

const execFileP = promisify(execFile)

const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

interface Sandbox {
  dir: string
  env: NodeJS.ProcessEnv
  toolLogPath: string
  cleanup: () => Promise<void>
}

/** A project whose board tool logs what it is asked and answers `ensure-label` with FAKE_ENSURE_LABEL (default `created`). */
async function buildSandbox(tool: string, contract?: BoardContract): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-label-'))
  const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  const toolLogPath = path.join(dir, 'tool-calls.log')
  await mkdir(toolDir, { recursive: true })
  await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool, projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' } }))
  const toolPath = path.join(toolDir, `${tool}-cli.sh`)
  writeFileSync(
    toolPath,
    `#!/bin/bash
${stubDeclares(contract)}printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  ensure-label) echo "\${FAKE_ENSURE_LABEL:-created}"; exit "\${FAKE_ENSURE_EXIT:-0}" ;;
  *) exit 0 ;;
esac
`
  )
  chmodSync(toolPath, 0o755)
  return { dir, env: { ...process.env, PWD: dir }, toolLogPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function runCli(args: string[], sandbox: Sandbox, env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP(BASH, [CLI, ...args], { cwd: sandbox.dir, env: { ...sandbox.env, ...env } })
    return { stdout, stderr, code: 0 }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
  }
}

const readLog = (logPath: string): string[] => {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

// #1437 — `label ensure` makes sure the label a stream line's tickets carry exists, through the board adapter, and an adapter that
// cannot create labels is refused with exit 2 instead of being asked
describe('workflow-cli.sh label ensure (#1437)', () => {
  let sandbox: Sandbox
  afterEach(async () => {
    await sandbox.cleanup()
  })

  describe('an adapter that creates labels', () => {
    beforeEach(async () => {
      sandbox = await buildSandbox('github-projects')
    })

    it('reaches the board tool as ensure-label, with the name and the description', async () => {
      const res = await runCli(['label', 'ensure', 'stream:skylode', '--description', 'Tickets of the skylode stream'], sandbox)

      expect(res.code).toBe(0)
      expect(res.stdout.trim()).toBe('created')
      expect(readLog(sandbox.toolLogPath)).toEqual(['ensure-label stream:skylode --description Tickets of the skylode stream'])
    })

    it('passes the answer of the tool through: a label that exists is "already"', async () => {
      const res = await runCli(['label', 'ensure', 'stream:skylode'], sandbox, { FAKE_ENSURE_LABEL: 'already' })

      expect(res.code).toBe(0)
      expect(res.stdout.trim()).toBe('already')
    })

    it('passes the failure of the tool through', async () => {
      const res = await runCli(['label', 'ensure', 'stream:skylode'], sandbox, { FAKE_ENSURE_EXIT: '1' })

      expect(res.code).toBe(1)
    })

    it.each([[['label']], [['label', 'ensure']], [['label', 'ensure', '--description', 'x']], [['label', 'ensure', '-n']], [['label', 'create', 'stream:skylode']], [['label', 'help']]])(
      'refuses %j with its usage, and asks the tool nothing',
      async (args) => {
        const res = await runCli(args, sandbox)

        expect(res.code).toBe(1)
        expect(res.stderr).toContain('Usage: workflow-cli.sh label ensure <name> [--description <text>]')
        expect(readLog(sandbox.toolLogPath)).toEqual([])
      }
    )

    it('is described in the usage of the CLI and named by an unknown command', async () => {
      const usage = await runCli([], sandbox)
      const unknown = await runCli(['nope'], sandbox)

      expect(usage.stdout).toContain('label ensure <name> [--description <text>]')
      expect(unknown.stdout).toContain(', label,')
    })
  })

  describe('an adapter that cannot create labels', () => {
    beforeEach(async () => {
      // an adapter that declares the required core and no `label` capability
      sandbox = await buildSandbox('jira', declaredContract())
    })

    it('refuses with exit 2, naming the adapter and the command its capabilities leave out, and asks the tool nothing', async () => {
      const res = await runCli(['label', 'ensure', 'stream:skylode'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter does not implement labels yet")
      expect(res.stderr).toContain("do not declare 'ensure-label'")
      expect(readLog(sandbox.toolLogPath)).toEqual([])
    })
  })
})
