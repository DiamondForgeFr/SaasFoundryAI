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
/** U+202E, which reorders the text after it: written as a code point, so that the source holds none. */
const RLO = String.fromCodePoint(0x202e)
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

  /**
   * The workflow CLI of the project: answers `milestone list --state open|closed --json` with the milestones of that state, and
   * writes down every call. `script` runs first, before the answer: a failure, or a call that does not end.
   */
  const withMilestones = (milestones: Milestone[], script = ''): void => {
    const dir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'open.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'open')))
    writeFileSync(join(dir, 'closed.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'closed')))
    writeFileSync(
      join(dir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash
echo "$*" >> "$(dirname "$0")/asked.log"
${script}
case "$*" in
  "milestone list --state open --json") cat "$(dirname "$0")/open.json" ;;
  "milestone list --state closed --json") cat "$(dirname "$0")/closed.json" ;;
  *) exit 9 ;;
esac
`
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
        // the first line has no line before it to be measured against
        ahead: null,
        behind: null
      })
      // the others are measured against the line before them, by content (#1442): every branch is at develop here
      expect(report.lines.slice(1).map((line) => [line.ahead, line.behind])).toEqual([
        [0, 0],
        [0, 0],
        [0, 0]
      ])
      expect(report.issues).toEqual([])
      expect(validate(report)).toBe(true)
    })

    it('asks the project workflow CLI for the open milestones, once', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN)

      sf('list', '--json')

      expect(asked()).toBe('milestone list --state open --json\n')
    })

    it('asks for the closed milestones too when a branch names a version no open milestone has, and says it is a release that shipped', () => {
      fixture.pushed('rc-1.5.0', 'rc-1.6.0')
      withMilestones([...TRAIN, milestone('v1.5.0', '2026-11-27', 'closed')])

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(0)
      expect(asked()).toBe('milestone list --state open --json\nmilestone list --state closed --json\n')
      expect(report.issues.map((entry) => [entry.code, entry.reason, entry.branches[0]])).toEqual([['stray-branch', 'milestone-closed', 'rc-1.5.0']])
      expect(validate(report)).toBe(true)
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

    it('AC-3: exits 2 for two release lines open at once, the JSON still on stdout and both named, neither of them a line', () => {
      fixture.pushed('rc-1.6.0', 'rc-1.7.0')
      withMilestones(TRAIN)

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(2)
      expect(report.issues).toEqual([expect.objectContaining({ code: 'release-line-conflict', severity: 'error', branches: ['rc-1.6.0', 'rc-1.7.0'] })])
      expect(shape(report)).toEqual(['0 working develop 1.8.0'])
      expect(validate(report)).toBe(true)
    })

    it('exits 2 for two open milestones of one version, which stands for no line, and 0 when one of them is closed', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones([milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15'), milestone('v1.7.0', '2027-01-31')])

      const twice = sf('list', '--json')
      expect(twice.status).toBe(2)
      expect(shape(json(twice.stdout))).toEqual(['0 working develop 1.7.0'])
      expect(json(twice.stdout).issues.map((entry) => [entry.code, entry.severity, entry.reason, entry.branches[0] ?? null])).toEqual([
        ['milestone-duplicate-version', 'error', null, null],
        ['stray-branch', 'warning', 'milestone-duplicate', 'rc-1.6.0']
      ])

      // the closed milestones are asked when a branch needs them (rc-1.5.0 shipped): the open one then stands for the version
      fixture.pushed('rc-1.5.0')
      withMilestones([milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2026-10-01', 'closed'), milestone('v1.5.0', '2026-11-27', 'closed'), milestone('v1.7.0', '2027-01-31')])
      const once = sf('list', '--json')
      expect(once.status).toBe(0)
      expect(shape(json(once.stdout))).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.7.0'])
      expect(json(once.stdout).issues.map((entry) => [entry.code, entry.severity])).toEqual([
        ['milestone-duplicate-version', 'warning'],
        ['stray-branch', 'warning']
      ])
    })

    it('gives a version to one line: the milestone branch of a release is stray, two milestone branches are no line', () => {
      fixture.pushed('rc-1.6.0', 'milestone/1.6.0', 'milestone/1.7.0', 'milestone/v1.7.0')
      withMilestones(TRAIN)

      const run = sf('list', '--json')
      const report = json(run.stdout)

      expect(run.status).toBe(0)
      // 1.7.0 has two branches and so is named: the working branch takes the next milestone
      expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.8.0'])
      expect(report.issues.map((entry) => [entry.code, entry.reason, entry.branches.join(' ')])).toEqual([
        ['stray-branch', 'version-taken', 'milestone/1.6.0'],
        ['milestone-line-conflict', null, 'milestone/1.7.0 milestone/v1.7.0']
      ])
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

    it('an adapter that predates `milestone list --json` is unsupported, with `sf update` as the way out', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN, `echo "milestone list: unknown flag --json" >&2\nexit 1`)

      const report = json(sf('list', '--json').stdout)

      expect(report.sources.milestones).toBe('unsupported')
      expect(report.issues[0]).toMatchObject({ code: 'milestones-unavailable', reason: 'unsupported' })
      expect(report.issues[0].remediation).toContain('sf update')
    })

    it('a call that does not answer within --timeout is failed after that many seconds, and a warning', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN, 'exec sleep 60')

      const started = Date.now()
      const run = sf('list', '--json', '--timeout', '1')
      const report = json(run.stdout)

      expect(Date.now() - started).toBeLessThan(30_000)
      expect(run.status).toBe(0)
      expect(report.sources.milestones).toBe('failed')
      expect(report.issues[0]).toMatchObject({ code: 'milestones-unavailable', severity: 'warning', reason: 'failed' })
      expect(report.issues[0].message).toContain('the call did not answer within 1 s')
      expect(report.issues[0].remediation).toContain('--timeout <seconds>')
      expect(shape(report)).toEqual(['0 release rc-1.6.0', '1 working develop'])
    })

    it('takes --timeout=<s> as well, and a call that answers in time is read', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN)

      const report = json(sf('list', '--json', '--timeout=30').stdout)

      expect(report.sources.milestones).toBe('read')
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
      // neither release branch is a line: the table holds the working branch alone
      expect(run.stdout).toContain('  0  working  develop  v1.8.0     2027-02-28  local, origin')
      expect(run.stdout).not.toContain('  release  ')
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

    it('prints a branch name with a bidirectional control in it as a ?, so that the table reads as it is', () => {
      // git allows the character in a ref name; a terminal would use it to reorder what follows
      fixture.pushed('rc-1.6.0', `milestone/${RLO}gpj.txt`)
      withMilestones(TRAIN)

      const run = sf('list')

      expect(run.stdout).toContain('milestone/?gpj.txt')
      expect(run.stdout).not.toContain(RLO)
      expect(run.stdout).not.toContain('\u001b')
      // the JSON is for a machine: the name is the one of the branch
      expect(json(sf('list', '--json').stdout).issues.map((entry) => entry.branches[0])).toContain(`milestone/${RLO}gpj.txt`)
    })

    it('prints a timeout in the same words as the JSON does', () => {
      fixture.pushed('rc-1.6.0')
      withMilestones(TRAIN, 'exec sleep 60')

      const run = sf('list', '--timeout', '1')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('milestones-unavailable')
      expect(run.stdout).toContain('the call did not answer within 1 s')
      expect(run.stdout).toContain('--timeout <seconds>')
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
        expect(run.stdout).toContain('Usage: sf workflow line list [--json] [--no-network] [--fetch] [--timeout <s>]')
        expect(run.stdout).toContain('--timeout    Seconds each call to the ticket tool may take, 1 to 600 (default 15)')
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

    it.each([
      [['list', '--timeout'], 'got nothing'],
      [['list', '--timeout', '0'], 'got "0"'],
      [['list', '--timeout', '601'], 'got "601"'],
      [['list', '--timeout', 'abc'], 'got "abc"'],
      [['list', '--timeout', '1.5'], 'got "1.5"'],
      [['list', '--timeout=-1'], 'got "-1"'],
      [['list', '--timeout='], 'got ""'],
      [['list', '--timeout', '--json'], 'got "--json"']
    ])('refuses %j with exit 1: %s', (args, got) => {
      const run = sf(...args)

      expect(run.status).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('--timeout takes a whole number of seconds from 1 to 600')
      expect(run.stderr).toContain(got)
    })

    it('prints an argument it refuses without the control characters it holds', () => {
      const run = sf('list', `--${RLO}yaml`)

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('Unknown option for `sf workflow line list`: --?yaml')
      expect(run.stderr).not.toContain(RLO)
    })

    it('is listed in `sf workflow help`', () => {
      const run = spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'help'], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })

      expect(run.stdout).toContain('line list')
    })
  })
})
