import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

// #1439 — `milestone assign` moves the ticket and nothing else. When the ticket has an open pull request that goes into the line of its old milestone, the command
// says so on stderr and names `sf workflow line move`, which moves the two together. It is best effort: what it cannot read stays unsaid, and the assignment, which is
// done, keeps its exit code. The adapter, `gh` and the CLI of the lines are shims.

interface Fixture {
  /** The base branch of the open pull request of ticket 42; no open pull request when absent. */
  base?: string
  /** What `sf workflow line list --json` says of v1.8.0: its line, `working` for the active milestone, `none` for a milestone with no line, `unavailable` for a CLI that fails. */
  line?: 'milestone/1.8.0' | 'working' | 'none' | 'unavailable'
  assignExit?: number
}

interface Sandbox {
  dir: string
  env: NodeJS.ProcessEnv
  toolLog: string
  cleanup: () => Promise<void>
}

async function sandbox(fixture: Fixture): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-assign-'))
  const toolDir = path.join(dir, '.claude/skills/sf-tool-github-projects')
  const binDir = path.join(dir, 'bin')
  const sfDir = path.join(dir, 'node_modules/.bin')
  await mkdir(toolDir, { recursive: true })
  await mkdir(binDir, { recursive: true })
  await mkdir(sfDir, { recursive: true })
  const toolLog = path.join(dir, 'tool-calls.log')
  writeFileSync(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({ workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: 'master' } })
  )
  writeFileSync(path.join(toolDir, 'github-projects-cli.sh'), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${toolLog}'\nexit ${fixture.assignExit ?? 0}\n`)
  chmodSync(path.join(toolDir, 'github-projects-cli.sh'), 0o755)

  const pulls =
    fixture.base === undefined
      ? []
      : [
          {
            number: 60,
            title: 'feat(#42): thing',
            headRefName: 'feature/42-thing',
            headRefOid: 'a'.repeat(40),
            headRepository: { name: 'lines' },
            headRepositoryOwner: { login: 'example' },
            isCrossRepository: false,
            baseRefName: fixture.base,
            body: 'Resolves #42',
            mergedAt: null,
            mergeCommit: null,
            closingIssuesReferences: []
          }
        ]
  writeFileSync(path.join(dir, 'pulls.json'), JSON.stringify(pulls))
  writeFileSync(path.join(binDir, 'gh'), `#!/bin/bash\ncase "$1 $2" in\n  "pr list") cat '${path.join(dir, 'pulls.json')}' ;;\n  "pr view") echo '${fixture.base ?? ''}' ;;\n  *) exit 9 ;;\nesac\n`)
  chmodSync(path.join(binDir, 'gh'), 0o755)

  const lines =
    fixture.line === 'milestone/1.8.0' || fixture.line === undefined
      ? [{ kind: 'milestone', branch: 'milestone/1.8.0', where: ['local', 'origin'], milestone: { title: 'v1.8.0' } }]
      : fixture.line === 'working'
        ? [{ kind: 'working', branch: 'develop', where: ['local', 'origin'], milestone: { title: 'v1.8.0' } }]
        : []
  const report = JSON.stringify({ schemaVersion: 1, sources: { milestones: 'read' }, lines })
  writeFileSync(
    path.join(sfDir, 'saasfoundryai'),
    fixture.line === 'unavailable' ? '#!/bin/bash\nexit 1\n' : `#!/bin/bash\n[ "$*" = "workflow line list --json" ] || exit 9\ncat <<'JSON'\n${report}\nJSON\n`
  )
  chmodSync(path.join(sfDir, 'saasfoundryai'), 0o755)

  return { dir, toolLog, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, SF_SKILL_NO_WARN: '1', NO_COLOR: '1' }, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const assign = (box: Sandbox, ticket = '42', milestone = 'v1.8.0'): Promise<{ stdout: string; stderr: string; code: number }> =>
  new Promise((resolve) => {
    execFile(BASH, [CLI, 'milestone', 'assign', ticket, milestone], { cwd: box.dir, env: box.env }, (error, stdout, stderr) =>
      resolve({ stdout, stderr, code: error ? Number((error as NodeJS.ErrnoException).code) || 1 : 0 })
    )
  })

describe('workflow-cli.sh milestone assign warns when it leaves the work behind (#1439)', () => {
  let box: Sandbox
  afterEach(async () => {
    await box.cleanup()
  })

  it('names the line the pull request should go into and the command that moves both', async () => {
    box = await sandbox({ base: 'milestone/1.7.0' })
    const res = await assign(box)
    expect(res.code).toBe(0)
    expect(readFileSync(box.toolLog, 'utf8')).toContain('milestone assign 42 v1.8.0')
    expect(res.stderr).toContain('#42 is now in v1.8.0, whose line is milestone/1.8.0, and its open pull request #60 still goes into milestone/1.7.0')
    expect(res.stderr).toContain('sf workflow line move 42 v1.8.0')
  })

  it('names the working branch when the milestone is the active one', async () => {
    box = await sandbox({ base: 'milestone/1.7.0', line: 'working' })
    const res = await assign(box)
    expect(res.code).toBe(0)
    expect(res.stderr).toContain('whose line is develop')
  })

  it('stays silent when the pull request goes into the line of the milestone already', async () => {
    box = await sandbox({ base: 'milestone/1.8.0' })
    const res = await assign(box)
    expect(res.code).toBe(0)
    expect(res.stderr).not.toContain('line move')
  })

  it('stays silent for a ticket with no open pull request, and for a milestone with no line or lines that cannot be read', async () => {
    box = await sandbox({})
    expect((await assign(box)).stderr).not.toContain('line move')
    await box.cleanup()
    box = await sandbox({ base: 'milestone/1.7.0', line: 'none' })
    expect((await assign(box)).stderr).not.toContain('line move')
    await box.cleanup()
    box = await sandbox({ base: 'milestone/1.7.0', line: 'unavailable' })
    const res = await assign(box)
    expect(res.code).toBe(0)
    expect(res.stderr).not.toContain('line move')
  })

  it('stays silent when sf workflow line move is the caller: it says what it did itself', async () => {
    box = await sandbox({ base: 'milestone/1.7.0' })
    box.env.SF_WORKFLOW_LINE_MOVE = '1'
    const res = await assign(box)
    expect(res.code).toBe(0)
    expect(res.stderr).not.toContain('line move')
  })

  it('keeps the exit code of the adapter, and says nothing when the assignment failed', async () => {
    box = await sandbox({ base: 'milestone/1.7.0', assignExit: 3 })
    const res = await assign(box)
    expect(res.code).toBe(3)
    expect(res.stderr).not.toContain('line move')
  })
})
