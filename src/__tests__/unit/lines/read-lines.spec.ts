import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { WORKFLOW_SKILL_DIR } from '../../../installers/workflow-skill.installer'
import type { MilestoneSource } from '../../../lines/milestones'
import { readLines, workingBranchOf, type LinesReport } from '../../../lines/resolve'
import { linesRepo, milestone, milestoneSource, milestonesRead, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1433 (FR-LINES-002) — the lines of a real repository: its branches from git, its milestones through the source of its
// ticket tool, its settings from the manifest.

const TRAIN = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'))
const MANIFEST = { version: '1.6.0', structure: 'cli', projectName: 'p', workflow: { tool: 'github-projects', workingBranch: 'develop', branchNaming: { release: 'rc-{version}' } } }

let fixture: LinesRepo

beforeEach(() => {
  fixture = linesRepo()
})
afterEach(() => fixture.cleanup())

const read = async (over: Partial<Parameters<typeof readLines>[0]> = {}): Promise<LinesReport> => {
  const result = await readLines({ projectRoot: fixture.dir, manifest: MANIFEST, milestoneSource: milestoneSource(TRAIN), env: fixture.env, ...over })
  if (!result.ok) throw new Error(result.error)
  return result.report
}
const shape = (report: LinesReport) => report.lines.map((line) => `${line.order ?? '-'} ${line.kind} ${line.branch}${line.milestone === null ? '' : ` ${line.milestone.version}`}`)

describe('readLines on a repository', () => {
  it('AC-1: finds the release line, the working branch, then 1.7.0 and 1.8.0 in that order', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.8.0', 'milestone/1.7.0')

    const report = await read()

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop', '2 milestone milestone/1.7.0 1.7.0', '3 milestone milestone/1.8.0 1.8.0'])
    expect(report.issues).toEqual([])
    expect(report.sources).toEqual({ branches: { remote: 'origin' }, milestones: 'read' })
    expect(report.lines.map((line) => line.where)).toEqual([
      ['local', 'origin'],
      ['local', 'origin'],
      ['local', 'origin'],
      ['local', 'origin']
    ])
  })

  it('reads no history for a caller that asks for no distances: ahead and behind stay null (#1436)', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.7.0')

    const measured = await read()
    const bare = await read({ distances: false })

    expect(measured.lines.slice(1).map((line) => [line.ahead, line.behind])).toEqual([
      [0, 0],
      [0, 0]
    ])
    expect(bare.lines.map((line) => [line.ahead, line.behind])).toEqual([
      [null, null],
      [null, null],
      [null, null]
    ])
    expect(shape(bare)).toEqual(shape(measured))
  })

  it('says where each branch is: here, on origin, or both', async () => {
    fixture.pushed('rc-1.6.0')
    fixture.localOnly('milestone/1.7.0')
    fixture.remoteOnly('milestone/1.8.0')

    const report = await read()

    expect(report.lines.map((line) => [line.branch, line.where])).toEqual([
      ['rc-1.6.0', ['local', 'origin']],
      ['develop', ['local', 'origin']],
      ['milestone/1.7.0', ['local']],
      ['milestone/1.8.0', ['origin']]
    ])
  })

  it('does not fetch: a release branch pushed by someone else is a line only with fetch', async () => {
    fixture.repo.git(['branch', 'rc-1.6.0', 'develop'], fixture.repo.originDir)

    expect(shape(await read())).toEqual(['0 working develop 1.6.0'])
    const fetched = await read({ fetch: true })
    expect(shape(fetched)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.7.0'])
    expect(fetched.lines[0].where).toEqual(['origin'])
  })

  it('reports a failed fetch and still resolves what the clone has', async () => {
    fixture.pushed('rc-1.6.0')
    fixture.repo.git(['remote', 'set-url', 'origin', path.join(fixture.dir, 'no-such-repository.git')])

    const report = await read({ fetch: true })

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.7.0'])
    expect(report.issues.map((entry) => entry.code)).toEqual(['fetch-failed'])
  })

  it('reads the release pattern of the manifest', async () => {
    fixture.pushed('release/1.6.0', 'rc-1.6.0')
    const manifest = { ...MANIFEST, workflow: { ...MANIFEST.workflow, branchNaming: { release: 'release/{version}' } } }

    const report = await read({ manifest })

    expect(shape(report)).toEqual(['0 release release/1.6.0 1.6.0', '1 working develop 1.7.0'])
    // rc-1.6.0 matches no pattern any more
    expect(report.issues).toEqual([])
  })

  it('reads the milestone pattern and the streams of the manifest', async () => {
    fixture.pushed('ms/1.7.0', 'work-skylode')
    const manifest = {
      ...MANIFEST,
      workflow: { ...MANIFEST.workflow, branchNaming: { release: 'rc-{version}', milestone: 'ms/{version}', stream: 'work-{name}' }, lines: { streams: [{ name: 'skylode', label: 'Skylode' }] } }
    }

    expect(shape(await read({ manifest }))).toEqual(['0 working develop 1.6.0', '1 milestone ms/1.7.0 1.7.0', '- stream work-skylode'])
  })

  it('says a setting of the manifest did not hold and uses its default', async () => {
    fixture.pushed('rc-1.6.0')
    const manifest = { ...MANIFEST, workflow: { ...MANIFEST.workflow, branchNaming: { release: 'rc-version', milestone: 'milestone/{version}/{version}' } } }

    const report = await read({ manifest })

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.7.0'])
    expect(report.issues.map((entry) => [entry.code, entry.reason])).toEqual([
      ['setting-invalid', 'workflow.branchNaming.milestone'],
      ['setting-invalid', 'workflow.branchNaming.release']
    ])
  })

  it('names the working branch of the manifest', async () => {
    fixture.pushed('rc-1.6.0', 'main')

    const report = await read({ manifest: { ...MANIFEST, workflow: { ...MANIFEST.workflow, workingBranch: 'main' } } })

    expect(report.workingBranch).toBe('main')
    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working main 1.7.0'])
  })

  it('resolves a project with no workflow block: develop is the working branch', async () => {
    const report = await read({ manifest: { version: '1.6.0', structure: 'cli', projectName: 'p' } })

    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
  })

  it('reads a repository with no origin', async () => {
    fixture.repo.git(['remote', 'remove', 'origin'])
    fixture.localOnly('rc-1.6.0')

    const report = await read()

    expect(report.sources.branches.remote).toBeNull()
    expect(report.lines.map((line) => line.where)).toEqual([['local'], ['local']])
    expect(report.issues.map((entry) => entry.code)).toEqual(['no-remote'])
  })

  it('fails, and says why, outside a git working tree', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'sf-lines-read-no-git-'))
    try {
      const result = await readLines({ projectRoot: elsewhere, manifest: MANIFEST, milestoneSource: milestoneSource(TRAIN), env: fixture.env })
      expect(result).toEqual({ ok: false, error: expect.stringContaining('is not inside a git working tree') })
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})

describe('readLines and the milestones', () => {
  it('does not ask for the milestones at all with network false: the lines are deduced from the branch names', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.7.0')
    const asked: string[] = []
    const source: MilestoneSource = { list: async () => (asked.push('asked'), milestonesRead()) }

    const report = await read({ network: false, milestoneSource: source })

    expect(asked).toEqual([])
    expect(shape(report)).toEqual(['0 release rc-1.6.0', '1 working develop', '2 milestone milestone/1.7.0'])
    expect(report.sources.milestones).toBe('offline')
    expect(report.lines.every((line) => !line.confirmed)).toBe(true)
    expect(report.issues.map((entry) => entry.code)).toEqual(['milestones-unavailable'])
  })

  it('asks for the open milestones first, and for the closed ones only when a branch names a version that has no open milestone', async () => {
    const milestones = milestonesRead(milestone('v1.5.0', '2026-11-27', 'closed'), milestone('v1.6.0', '2026-12-31'))

    fixture.pushed('rc-1.6.0')
    const quiet = milestoneSource(milestones)
    await read({ milestoneSource: quiet })
    expect(quiet.asked).toEqual(['open'])

    fixture.pushed('rc-1.5.0')
    const curious = milestoneSource(milestones)
    const report = await read({ milestoneSource: curious })
    expect(curious.asked).toEqual(['open', 'closed'])
    expect(report.issues.map((entry) => [entry.reason, entry.branches[0]])).toEqual([['milestone-closed', 'rc-1.5.0']])
  })

  it('does not ask for the closed milestones for a branch that is no release or milestone line: the working branch, a ticket branch', async () => {
    fixture.pushed('feature/1433-something', 'rc-feature')
    const source = milestoneSource(TRAIN)

    await read({ milestoneSource: source })

    // rc-feature is no version: nothing a closed milestone could explain
    expect(source.asked).toEqual(['open'])
  })

  it('reads a source that fails as a warning, never as an error of the command', async () => {
    fixture.pushed('rc-1.6.0')
    const source = milestoneSource({ ok: false, reason: 'failed', detail: 'HTTP 403: rate limit exceeded' })

    const report = await read({ milestoneSource: source })

    expect(report.sources.milestones).toBe('failed')
    expect(shape(report)).toEqual(['0 release rc-1.6.0', '1 working develop'])
  })

  describe('through the workflow CLI of the project, which is the default source', () => {
    /** A workflow skill whose workflow-cli.sh is `body`; the sandbox keeps `.claude/` out of the repository. */
    const withCli = (body: string): void => {
      const file = path.join(fixture.dir, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`)
      chmodSync(file, 0o755)
    }
    const readWithCli = async (): Promise<LinesReport> => {
      const result = await readLines({ projectRoot: fixture.dir, manifest: MANIFEST, env: fixture.env })
      if (!result.ok) throw new Error(result.error)
      return result.report
    }

    const TRAIN_JSON = JSON.stringify(TRAIN.ok ? TRAIN.milestones.map(({ title, dueOn }) => ({ id: title, title, state: 'open', dueOn })) : [])
    const CLOSED_JSON = JSON.stringify([{ id: 'v1.5.0', title: 'v1.5.0', state: 'closed', dueOn: '2026-11-27' }])

    it('asks it for the open milestones and resolves them', async () => {
      fixture.pushed('rc-1.6.0', 'milestone/1.7.0')
      withCli(`[ "$*" = "milestone list --state open --json" ] || exit 9
printf '%s' '${TRAIN_JSON}'`)

      const report = await readWithCli()

      expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.8.0', '2 milestone milestone/1.7.0 1.7.0'])
      expect(report.sources.milestones).toBe('read')
    })

    it('asks for the closed milestones only when a branch names a version no open milestone has', async () => {
      fixture.pushed('rc-1.5.0', 'rc-1.6.0')
      const log = path.join(fixture.dir, 'asked.log')
      withCli(`echo "$*" >> '${log}'
case "$*" in
  "milestone list --state open --json") printf '%s' '${TRAIN_JSON}' ;;
  "milestone list --state closed --json") printf '%s' '${CLOSED_JSON}' ;;
  *) exit 9 ;;
esac`)

      const report = await readWithCli()

      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['milestone list --state open --json', 'milestone list --state closed --json'])
      // rc-1.5.0 is a release that shipped: its milestone is closed, so the branch is stray for that reason and not for a missing milestone
      expect(report.issues.map((entry) => [entry.code, entry.reason, entry.branches[0]])).toEqual([['stray-branch', 'milestone-closed', 'rc-1.5.0']])
    })

    it('does not ask for the closed milestones when every branch version has an open one', async () => {
      fixture.pushed('rc-1.6.0', 'milestone/1.7.0')
      const log = path.join(fixture.dir, 'asked.log')
      withCli(`echo "$*" >> '${log}'
[ "$*" = "milestone list --state open --json" ] || exit 9
printf '%s' '${TRAIN_JSON}'`)

      await readWithCli()

      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['milestone list --state open --json'])
    })

    it('does not ask for the closed milestones when there is no branch to explain', async () => {
      const log = path.join(fixture.dir, 'asked.log')
      withCli(`echo "$*" >> '${log}'
[ "$*" = "milestone list --state open --json" ] || exit 9
printf '%s' '${TRAIN_JSON}'`)

      await readWithCli()

      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['milestone list --state open --json'])
    })

    it('fails the whole read when the call for the closed milestones fails: half of the milestones would be confirmed on a guess', async () => {
      fixture.pushed('rc-1.5.0')
      withCli(`case "$*" in
  "milestone list --state open --json") printf '%s' '${TRAIN_JSON}' ;;
  *) echo "HTTP 403: rate limit exceeded" >&2; exit 1 ;;
esac`)

      const report = await readWithCli()

      expect(report.sources.milestones).toBe('failed')
      // the open milestones that were read are not used: the lines are the ones the branch names give, unconfirmed
      expect(shape(report)).toEqual(['0 release rc-1.5.0', '1 working develop'])
      expect(report.lines.every((line) => !line.confirmed)).toBe(true)
      expect(report.issues.map((entry) => [entry.code, entry.reason])).toContainEqual(['milestones-unavailable', 'failed'])
    })

    it('bounds each call of the default source by milestoneTimeoutMs, and says so', async () => {
      fixture.pushed('rc-1.6.0')
      withCli('exec sleep 30')

      const started = Date.now()
      const result = await readLines({ projectRoot: fixture.dir, manifest: MANIFEST, env: fixture.env, milestoneTimeoutMs: 300 })
      if (!result.ok) throw new Error(result.error)

      expect(Date.now() - started).toBeLessThan(10_000)
      expect(result.report.sources.milestones).toBe('failed')
      const issue = result.report.issues.find((entry) => entry.code === 'milestones-unavailable')
      expect(issue?.message).toContain('the call did not answer within 0.3 s')
      expect(issue?.remediation).toContain('--timeout <seconds>')
    })

    it('reads a ticket tool with no milestones (the CLI refuses with exit 2) as unsupported', async () => {
      fixture.pushed('rc-1.6.0')
      withCli(`echo "The 'jira' adapter does not implement milestones yet." >&2
exit 2`)

      const report = await readWithCli()

      expect(report.sources.milestones).toBe('unsupported')
      expect(shape(report)).toEqual(['0 release rc-1.6.0', '1 working develop'])
    })

    it('reads a project with no workflow skill as unsupported', async () => {
      fixture.pushed('rc-1.6.0')

      expect((await readWithCli()).sources.milestones).toBe('unsupported')
    })
  })
})

describe('workingBranchOf', () => {
  it.each([
    [MANIFEST, 'develop'],
    [{ workflow: { workingBranch: 'main' } }, 'main'],
    [{ workflow: {} }, 'develop'],
    [{ workflow: { workingBranch: '' } }, 'develop'],
    [{ workflow: { workingBranch: 7 } }, 'develop'],
    [{}, 'develop'],
    [null, 'develop'],
    ['cli', 'develop']
  ])('reads %j as %s', (manifest, expected) => {
    expect(workingBranchOf(manifest)).toBe(expected)
  })
})
