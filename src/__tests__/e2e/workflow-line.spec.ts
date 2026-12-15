import Ajv from 'ajv'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import { linesRepo, milestone, type LinesRepo } from '../helpers/lines-git-fixture'
import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import type { Milestone } from '../../lines/milestones'
import type { LinesReport } from '../../lines/resolve'

const CLI_ROOT = resolve(__dirname, '../../..')
const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(readFileSync(join(CLI_ROOT, 'schemas/lines.schema.json'), 'utf8')))

// #1433 (FR-LINES-002) — `sf workflow line list` through the compiled CLI, on a real repository with a real origin: the lines
// from the branches, the milestones from the workflow CLI of the project (a script here, as the adapter of a ticket tool is
// outside the repository), and the exit codes a guard reads.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]

describe('sf workflow line list through the compiled CLI', () => {
  let fixture: LinesRepo

  beforeEach(async () => {
    fixture = linesRepo()
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, { version: '1.6.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow })
  })
  afterEach(() => fixture.cleanup())

  /** The workflow CLI of the project: answers `milestone list --state all --json` with `milestones`, and writes down that it was asked. */
  const withMilestones = (milestones: Milestone[], script = ''): void => {
    const dir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'milestones.json'), JSON.stringify(milestones))
    writeFileSync(
      join(dir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash\necho "$*" >> "$(dirname "$0")/asked.log"\n${script}\n[ "$*" = "milestone list --state all --json" ] || exit 9\ncat "$(dirname "$0")/milestones.json"\n`
    )
    chmodSync(join(dir, 'workflow-cli.sh'), 0o755)
  }
  const asked = (): string => {
    try {
      return readFileSync(join(fixture.dir, '.claude/skills/sf-workflow/asked.log'), 'utf8')
    } catch {
      return ''
    }
  }

  /**
   * The environment of the compiled CLI: no colour, whatever the runner sets. The local CI sets FORCE_COLOR, which chalk honours
   * (escape codes inside the text the specs read) and beside which Node warns on stderr when NO_COLOR is set too.
   */
  const cliEnv = (): NodeJS.ProcessEnv => ({ ...fixture.env, SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: undefined })

  const sf = (...args: string[]) =>
    spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', ...args], {
      cwd: fixture.dir,
      encoding: 'utf8',
      env: cliEnv()
    })
  const json = (stdout: string): LinesReport => JSON.parse(stdout) as LinesReport
  const shape = (report: LinesReport) => report.lines.map((line) => `${line.order ?? '-'} ${line.kind} ${line.branch}${line.milestone === null ? '' : ` ${line.milestone.version}`}`)

  describe('list --json', () => {
    it('AC-1: prints the release line, the working branch, then 1.7.0 and 1.8.0, as the JSON of the contract', () => {
      fixture.pushed('rc-1.6.0', 'milestone/1.8.0', 'milestone/1.7.0')
      withMilestones(TRAIN)

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(0)
      expect(run.stderr).toBe('')
      expect(Object.keys(report)).toEqual(['schemaVersion', 'workingBranch', 'sources', 'lines', 'issues'])
      expect(report.schemaVersion).toBe(1)
      expect(report.workingBranch).toBe('develop')
      expect(report.sources).toEqual({ branches: { remote: 'origin' }, milestones: 'read' })
      expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop', '2 milestone milestone/1.7.0 1.7.0', '3 milestone milestone/1.8.0 1.8.0'])
      expect(report.lines[0]).toEqual({
        kind: 'release',
        branch: 'rc-1.6.0',
        where: ['local', 'origin'],
        order: 0,
        confirmed: true,
        milestone: { title: 'v1.6.0', version: '1.6.0', dueOn: '2026-12-31' },
        stream: null,
        ahead: null,
        behind: null
      })
      expect(report.issues).toEqual([])
      expect(validate(report)).toBe(true)
    })

    it('asks the project workflow CLI for every milestone, once', () => {
      withMilestones(TRAIN)

      sf('list', '--json')

      expect(asked()).toBe('milestone list --state all --json\n')
    })

    it('AC-2: reports a due date that contradicts the version order, with the two orders', () => {
      fixture.pushed('rc-1.6.0', 'milestone/1.7.0', 'milestone/1.8.0')
      withMilestones([milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-03-01'), milestone('v1.8.0', '2027-02-01')])

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(0)
      expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop', '2 milestone milestone/1.8.0 1.8.0', '3 milestone milestone/1.7.0 1.7.0'])
      expect(report.issues).toEqual([expect.objectContaining({ code: 'order-disagreement', severity: 'warning', byDueDate: ['1.6.0', '1.8.0', '1.7.0'], byVersion: ['1.6.0', '1.7.0', '1.8.0'] })])
      expect(validate(report)).toBe(true)
    })

    it('AC-3: exits 2 for two release lines open at once, the JSON still on stdout and both named', () => {
      fixture.pushed('rc-1.6.0', 'rc-1.7.0')
      withMilestones(TRAIN)

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(2)
      expect(report.issues).toEqual([expect.objectContaining({ code: 'release-line-conflict', severity: 'error', branches: ['rc-1.6.0', 'rc-1.7.0'] })])
      expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 release rc-1.7.0 1.7.0', '2 working develop 1.8.0'])
      expect(validate(report)).toBe(true)
    })

    it('AC-4: reports a branch with no open milestone as stray, and does not make it a line', () => {
      fixture.pushed('milestone/1.9.0', 'milestone/next')
      withMilestones(TRAIN)

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(0)
      expect(shape(report)).toEqual(['0 working develop 1.6.0'])
      expect(report.issues.map((entry) => [entry.code, entry.reason, entry.branches[0]])).toEqual([
        ['stray-branch', 'milestone-missing', 'milestone/1.9.0'],
        ['stray-branch', 'not-a-version', 'milestone/next']
      ])
      expect(validate(report)).toBe(true)
    })

    it('exits 2 for any error, and 0 for warnings alone', () => {
      fixture.pushed('milestone/next')
      withMilestones([milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15')])

      expect(sf('list', '--json').status).toBe(2)
      withMilestones(TRAIN)
      expect(sf('list', '--json').status).toBe(0)
    })

    it('reads the streams, the milestone patterns and the working branch of the manifest', async () => {
      fixture.pushed('main', 'work/1.7.0', 'stream/skylode')
      withMilestones(TRAIN)
      const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
      await writeManifest(fixture.dir, {
        workflow: {
          ...workflow,
          workingBranch: 'main',
          branchNaming: { ...workflow.branchNaming, milestone: 'work/{version}' },
          lines: { streams: [{ name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] }] }
        }
      })

      const report = json(sf('list', '--json').stdout)

      expect(report.workingBranch).toBe('main')
      expect(shape(report)).toEqual(['0 working main 1.6.0', '1 milestone work/1.7.0 1.7.0', '- stream stream/skylode'])
      expect(report.lines[2].stream).toEqual({ name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] })
    })
  })

  describe('the milestones that cannot be had', () => {
    it('--no-network deduces the lines from the branch names, asks nothing, and is unconfirmed', () => {
      fixture.pushed('rc-1.6.0', 'milestone/1.7.0')
      withMilestones(TRAIN)

      const run = sf('list', '--json', '--no-network')
      const report = json(run.stdout)

      expect(run.status).toBe(0)
      expect(asked()).toBe('')
      expect(report.sources.milestones).toBe('offline')
      expect(shape(report)).toEqual(['0 release rc-1.6.0', '1 working develop', '2 milestone milestone/1.7.0'])
      expect(report.lines.every((line) => !line.confirmed && line.milestone === null)).toBe(true)
      expect(report.issues).toEqual([expect.objectContaining({ code: 'milestones-unavailable', severity: 'warning', reason: 'offline' })])
      expect(validate(report)).toBe(true)
    })

    it('a ticket tool with no milestones (the CLI refuses with exit 2) is unsupported, and a warning, not an error', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN, `echo "The 'jira' adapter does not implement milestones yet." >&2\nexit 2`)

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(0)
      expect(report.sources.milestones).toBe('unsupported')
      expect(report.issues[0]).toMatchObject({ code: 'milestones-unavailable', reason: 'unsupported' })
      expect(report.issues[0].message).toContain("The 'jira' adapter does not implement milestones yet.")
    })

    it('a call that fails is failed, and a warning', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN, `echo "HTTP 403: rate limit exceeded" >&2\nexit 1`)

      const report = json(sf('list', '--json').stdout)

      expect(report.sources.milestones).toBe('failed')
      expect(report.issues[0].message).toContain('HTTP 403: rate limit exceeded')
    })

    it('a project with no workflow skill is unsupported', () => {
      fixture.pushed('rc-1.6.0')

      expect(json(sf('list', '--json').stdout).sources.milestones).toBe('unsupported')
    })
  })

  describe('--fetch', () => {
    it('never fetches by default: a branch pushed by someone else is not seen', () => {
      fixture.repo.git(['branch', 'rc-1.6.0', 'develop'], fixture.repo.originDir)
      withMilestones(TRAIN)

      expect(shape(json(sf('list', '--json').stdout))).toEqual(['0 working develop 1.6.0'])
    })

    it('runs git fetch --prune origin first, and then sees it', () => {
      fixture.repo.git(['branch', 'rc-1.6.0', 'develop'], fixture.repo.originDir)
      withMilestones(TRAIN)

      const report = json(sf('list', '--json', '--fetch').stdout)

      expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.7.0'])
      expect(report.lines[0].where).toEqual(['origin'])
    })

    it('says a fetch failed, and still prints the lines it has', () => {
      fixture.pushed('rc-1.6.0')
      fixture.repo.git(['remote', 'set-url', 'origin', join(fixture.dir, 'no-such-repository.git')])
      withMilestones(TRAIN)

      const run = sf('list', '--json', '--fetch')

      expect(run.status).toBe(0)
      expect(json(run.stdout).issues.map((entry) => entry.code)).toEqual(['fetch-failed'])
    })

    it('refuses --fetch with --no-network: one reaches the network and the other forbids it', () => {
      const run = sf('list', '--fetch', '--no-network')

      expect(run.status).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('--fetch reaches the network and --no-network forbids it')
    })
  })

  describe('list, for a person', () => {
    it('prints the table and the issues, with what to do about each', () => {
      fixture.pushed('rc-1.6.0', 'rc-1.7.0', 'milestone/next')
      withMilestones(TRAIN)

      const run = sf('list')

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Lines (working branch: develop)')
      expect(run.stdout).toContain('  0  release  rc-1.6.0  v1.6.0     2026-12-31  local, origin')
      expect(run.stdout).toContain('Errors (1)')
      expect(run.stdout).toContain('release-line-conflict')
      expect(run.stdout).toContain('→ Ship or abandon one of them')
      expect(run.stdout).toContain('Warnings (1)')
      expect(() => JSON.parse(run.stdout)).toThrow()
    })

    it('says so when there is nothing to report', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN)

      const run = sf('list')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('No issue.')
    })
  })

  describe('what is not a list of lines', () => {
    it('exits 1 with nothing on stdout outside a git repository', async () => {
      const elsewhere = mkdtempSync(join(tmpdir(), 'sf-workflow-line-no-git-'))
      try {
        await writeManifest(elsewhere, { version: '1.6.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external' })
        const run = spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', 'list', '--json'], {
          cwd: elsewhere,
          encoding: 'utf8',
          env: cliEnv()
        })

        expect(run.status).toBe(1)
        expect(run.stdout).toBe('')
        expect(run.stderr).toContain('Cannot read the lines')
        expect(run.stderr).toContain('is not inside a git working tree')
      } finally {
        rmSync(elsewhere, { recursive: true, force: true })
      }
    })

    it('prints its usage for `line` and `line help`, and exits 0', () => {
      for (const args of [[], ['help']]) {
        const run = sf(...args)
        expect(run.status).toBe(0)
        expect(run.stdout).toContain('Usage: sf workflow line list [--json] [--no-network] [--fetch]')
      }
    })

    it.each([
      [['frobnicate'], 'Unknown subcommand for `sf workflow line`: frobnicate'],
      [['list', '--yaml'], 'Unknown option for `sf workflow line list`: --yaml'],
      [['list', 'extra'], 'Unexpected argument for `sf workflow line list`: extra']
    ])('refuses %j with exit 1 and its usage', (args, message) => {
      const run = sf(...args)

      expect(run.status).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain(message)
      expect(run.stderr).toContain('Usage: sf workflow line list')
    })

    it('is listed in `sf workflow help`', () => {
      const run = spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'help'], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })

      expect(run.stdout).toContain('line list')
    })
  })
})
